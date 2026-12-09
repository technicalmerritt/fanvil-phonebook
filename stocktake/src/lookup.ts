/**
 * Barcode database lookups (swappable provider) and AI reading of a box photo.
 */
import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { z } from "zod";
import type { Config } from "./config.js";

export interface BarcodeInfo {
  provider: string;
  name: string;
  description?: string;
  brand?: string;
  mpn?: string;
  category?: string;
  imageUrl?: string;
}

export interface BarcodeProvider {
  name: string;
  lookup(code: string): Promise<BarcodeInfo | null>;
}

const clean = (s: unknown) => (typeof s === "string" && s.trim() ? s.trim() : undefined);

async function getJson(url: string, headers: Record<string, string> = {}): Promise<any | null> {
  const res = await fetch(url, { headers: { Accept: "application/json", ...headers } });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Barcode lookup HTTP ${res.status}`);
  return res.json();
}

/** barcodelookup.com (paid, key required). */
export const barcodeLookupCom = (key: string): BarcodeProvider => ({
  name: "barcodelookup.com",
  async lookup(code) {
    const j = await getJson(`https://api.barcodelookup.com/v3/products?barcode=${encodeURIComponent(code)}&formatted=y&key=${encodeURIComponent(key)}`);
    const p = j?.products?.[0];
    if (!p) return null;
    return {
      provider: this.name,
      name: clean(p.title) ?? clean(p.product_name) ?? code,
      description: clean(p.description),
      brand: clean(p.brand) ?? clean(p.manufacturer),
      mpn: clean(p.mpn) ?? clean(p.model),
      category: clean(p.category),
      imageUrl: clean(p.images?.[0]),
    };
  },
});

/** upcitemdb.com: free trial (no key, ~100/day) or paid with a key. */
export const upcItemDb = (key: string): BarcodeProvider => ({
  name: "upcitemdb.com",
  async lookup(code) {
    const url = key
      ? `https://api.upcitemdb.com/prod/v1/lookup?upc=${encodeURIComponent(code)}`
      : `https://api.upcitemdb.com/prod/trial/lookup?upc=${encodeURIComponent(code)}`;
    const j = await getJson(url, key ? { user_key: key, key_type: "3scale" } : {});
    const p = j?.items?.[0];
    if (!p) return null;
    return {
      provider: this.name,
      name: clean(p.title) ?? code,
      description: clean(p.description),
      brand: clean(p.brand),
      mpn: clean(p.model) ?? clean(p.mpn),
      category: clean(p.category),
      imageUrl: clean(p.images?.[0]),
    };
  },
});

/** go-upc.com (paid, key required). */
export const goUpc = (key: string): BarcodeProvider => ({
  name: "go-upc.com",
  async lookup(code) {
    const j = await getJson(`https://go-upc.com/api/v1/code/${encodeURIComponent(code)}`, { Authorization: `Bearer ${key}` });
    const p = j?.product;
    if (!p?.name) return null;
    return {
      provider: this.name,
      name: p.name,
      description: clean(p.description),
      brand: clean(p.brand),
      category: clean(p.category),
      imageUrl: clean(p.imageUrl),
    };
  },
});

export function barcodeProvider(c: Config["barcode"]): BarcodeProvider | null {
  switch (c.provider) {
    case "barcodelookup":
      return c.apiKey ? barcodeLookupCom(c.apiKey) : null;
    case "upcitemdb":
      return upcItemDb(c.apiKey);
    case "goupc":
      return c.apiKey ? goUpc(c.apiKey) : null;
    default:
      return null;
  }
}

// ---------------- box photo ----------------

export const BoxReadSchema = z.object({
  brand: z.string().describe("Brand / manufacturer as printed, or empty"),
  model: z.string().describe("Model name or number as printed, or empty"),
  part_code: z.string().describe("Manufacturer part code / MPN / SKU if printed (often near the barcode), or empty"),
  barcode_digits: z.string().describe("Digits of any EAN/UPC barcode visible, or empty"),
  syncro_name: z.string().describe("Short product name for a till/POS list, max 60 characters, e.g. 'Logitech M185 Wireless Mouse Grey'"),
  description: z
    .string()
    .describe(
      "Customer-facing description that appears on the customer's receipt: what the product is and its key specs, e.g. 'Soft OLED replacement screen for iPhone 13'. Max 120 characters. Describe the product itself. Never mention the box, packaging, photo, label, sticker, 'front', 'printed' or what you can or can't see.",
    ),
  category_guess: z.string().describe("One of: Cables, Networking, Memory, Storage, Power Supplies, Laptops, Monitors, Peripherals, Phone Accessories, Phone Parts, Components, Software, Other"),
  unsure: z.array(z.string()).describe("Anything you could not read clearly or had to guess"),
});
export type BoxRead = z.infer<typeof BoxReadSchema>;

const SYSTEM = `You read product packaging photos for a small UK computer and phone repair shop doing a stock take.
Report only what is printed on the packaging. Never invent model numbers, part codes or specs.
If something is unreadable, leave it empty and say so in "unsure". UK English.
The name and description go on customer receipts and invoices: write them about the product, never about the photo or packaging.
Notes about what you could or couldn't read belong only in "unsure".`;

export async function readBoxPhoto(cfg: Config["ai"], image: { base64: string; mediaType: string }): Promise<BoxRead> {
  if (!cfg.apiKey) throw new Error("No AI key set (ANTHROPIC_API_KEY)");
  const client = new Anthropic({ apiKey: cfg.apiKey });
  const response = await client.beta.messages.parse({
    model: cfg.model,
    max_tokens: 4000,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    output_config: { effort: "low", format: betaZodOutputFormat(BoxReadSchema) },
    system: SYSTEM,
    messages: [
      {
        role: "user",
        content: [
          { type: "image", source: { type: "base64", media_type: image.mediaType as "image/jpeg", data: image.base64 } },
          { type: "text", text: "Read this product box and fill in the fields." },
        ],
      },
    ],
  });
  if (response.stop_reason === "refusal") throw new Error("The AI declined to read this photo");
  if (!response.parsed_output) throw new Error(`Couldn't read the photo (stop_reason ${response.stop_reason})`);
  const out = response.parsed_output;
  return { ...out, syncro_name: out.syncro_name.slice(0, 60) };
}
