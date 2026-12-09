/**
 * Shop price tickets (point of sale cards) in A4, A5, A6 and A7.
 * Everything prints on plain A4 paper: one A4, two A5, four A6 or eight A7 per sheet, with cut lines.
 * Product name, price and barcode come from Syncro; selling points start from the Syncro / supplier
 * description and can be edited; add-ons (antivirus, set-up, screen protector...) are Syncro products too,
 * so their prices stay right. Tickets never write anything to Syncro.
 */
import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { z } from "zod";
import type { Config } from "./config.js";
import { kvGet, kvSet, now, type DB } from "./db.js";
import { findTargetLocal, getProduct, type ProductRow } from "./catalog.js";
import { barcodeSvg, generatedCode } from "./labels.js";
import type { SyncroProduct } from "./syncro.js";

// ---------------- sizes ----------------

/** w/h = one ticket in mm. k = text scale against A4. bullets/addons = how many fit. */
export const TICKET_SIZES = {
  a4: { name: "A4 (1 per sheet)", w: 210, h: 297, cols: 1, rows: 1, k: 1, bullets: 6, addons: 3, layout: "tall" },
  a5: { name: "A5 (2 per sheet)", w: 210, h: 148.5, cols: 1, rows: 2, k: 0.74, bullets: 5, addons: 3, layout: "wide" },
  a6: { name: "A6 (4 per sheet)", w: 105, h: 148.5, cols: 2, rows: 2, k: 0.5, bullets: 4, addons: 2, layout: "tall" },
  a7: { name: "A7 (8 per sheet)", w: 105, h: 74.25, cols: 2, rows: 4, k: 0.36, bullets: 2, addons: 1, layout: "wide" },
} as const;
export type TicketSize = keyof typeof TICKET_SIZES;

// ---------------- brand ----------------

export interface Brand {
  name: string;
  tagline: string;
  contact: string; // phone / web line in the footer
  promise: string; // trust line, e.g. "Set up free in store · Local support"
  primary: string; // header band and price
  accent: string; // flags, ticks, add-on box
  logo: boolean; // show the Syncro account logo
}
export const DEFAULT_BRAND: Brand = {
  name: "Technical Merritt",
  tagline: "Computer and phone repairs, sales and support",
  contact: "",
  promise: "Checked and set up by us · Local help after you buy",
  primary: "",
  accent: "",
  logo: true,
};
/** Used only until colours have been picked from the logo or typed in. */
const FALLBACK = { primary: "#1d3557", accent: "#e63946" };

const hex = (s: unknown, d: string) => (typeof s === "string" && /^#[0-9a-f]{6}$/i.test(s.trim()) ? s.trim().toLowerCase() : d);
const text = (s: unknown, max: number) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, max);

export function getBrand(db: DB): Brand {
  let saved: Partial<Brand> = {};
  try { saved = JSON.parse(kvGet(db, "ticket_brand") ?? "{}"); } catch { /* start again from defaults */ }
  return { ...DEFAULT_BRAND, ...saved };
}
export function saveBrand(db: DB, b: Partial<Brand>): Brand {
  const cur = getBrand(db);
  const next: Brand = {
    name: b.name !== undefined ? text(b.name, 40) : cur.name,
    tagline: b.tagline !== undefined ? text(b.tagline, 80) : cur.tagline,
    contact: b.contact !== undefined ? text(b.contact, 80) : cur.contact,
    promise: b.promise !== undefined ? text(b.promise, 90) : cur.promise,
    primary: b.primary !== undefined ? hex(b.primary, "") : cur.primary,
    accent: b.accent !== undefined ? hex(b.accent, "") : cur.accent,
    logo: b.logo !== undefined ? Boolean(b.logo) : cur.logo,
  };
  kvSet(db, "ticket_brand", JSON.stringify(next));
  return next;
}

/** Black or white, whichever reads better on the colour (WCAG relative luminance). Light brand colours also get a black price and ticks. */
export function inkOn(colour: string): "#000000" | "#ffffff" {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const v = parseInt(colour.slice(i, i + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return lum > 0.4 ? "#000000" : "#ffffff";
}

// ---------------- add-ons ----------------

/** An add-on offered on tickets. It is a Syncro product, so the price on the ticket is always the till price. */
export interface AddOn {
  id: number; // Syncro product id
  label: string; // what the customer reads
  pitch: string; // one short reason to buy it
  for: string; // words separated by commas; the add-on is suggested when the product matches any. Empty = never suggested, pick by hand.
}

const COMPUTERS = "laptop, notebook, desktop, pc, computer, system build, pre-built, all-in-one, tablet, ipad, chromebook, macbook";
const PHONES = "phone, iphone, galaxy, pixel, phone case";
/** Starting list. Only the ones that exist in Syncro are kept. Edit it on the Price tickets page. */
const SEED_ADDONS: AddOn[] = [
  { id: 15213525, label: "Malwarebytes Premium antivirus, 1 year", pitch: "Installed and running before you leave", for: COMPUTERS },
  { id: 17217964, label: "Emsisoft Anti-Malware, 1 device, 1 year", pitch: "Set up for you before you leave", for: "" },
  { id: 23875048, label: "Set-up and data transfer", pitch: "We move your files, photos and email across", for: COMPUTERS },
  { id: 20431002, label: "ProtectionPro screen protector, fitted", pitch: "Cut to fit and fitted while you wait", for: PHONES },
];

export function getAddOns(db: DB): AddOn[] {
  const saved = kvGet(db, "ticket_addons");
  if (saved) {
    try { return JSON.parse(saved) as AddOn[]; } catch { /* fall through to the seed */ }
  }
  return SEED_ADDONS.filter((a) => getProduct(db, a.id));
}
export function saveAddOns(db: DB, list: unknown): AddOn[] {
  const clean = (Array.isArray(list) ? list : [])
    .map((a: any) => ({ id: Number(a?.id), label: text(a?.label, 60), pitch: text(a?.pitch, 80), for: text(a?.for, 300) }))
    .filter((a) => Number.isInteger(a.id) && a.id > 0 && a.label)
    .slice(0, 40);
  kvSet(db, "ticket_addons", JSON.stringify(clean));
  return clean;
}

const words = (s: string) => s.toLowerCase().split(",").map((w) => w.trim()).filter(Boolean);
/** Add-ons whose "for" words appear in the product's category, name or description. Never the product itself. */
export function suggestAddOns(product: Pick<ProductRow, "id" | "name" | "description" | "product_category">, addons: AddOn[]): number[] {
  const hay = ` ${product.product_category ?? ""} ${product.name} ${product.description} `.toLowerCase().replace(/[^a-z0-9]+/g, " ");
  return addons
    .filter((a) => a.id !== product.id && words(a.for).some((w) => hay.includes(` ${w.replace(/[^a-z0-9]+/g, " ")}`)))
    .map((a) => a.id);
}

// ---------------- tickets ----------------

export interface TicketData {
  headline: string;
  bullets: string[];
  flag: string; // short ribbon: "New in", "Refurbished", "Offer"...
  was: number | null; // old price, shown struck through when higher than the price now
  addons: number[]; // Syncro product ids from the add-on list
}
export interface TicketRow {
  product_id: number;
  data: TicketData;
  printed_price: number | null;
  printed_at: string | null;
}

const strip = (html: string) =>
  html
    .replace(/<br\s*\/?>|<\/p>|<\/li>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/[ \t]+/g, " ");

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/**
 * Turns a spec line ("27 Inch Full HD IPS Gaming Monitor with 200Hz Refresh Rate, 1920 x 1080...") into
 * a headline and short points, without inventing anything: it only cuts up what is already written.
 */
export function splitSpecs(description: string, name: string): { headline: string; bullets: string[] } {
  const flat = strip(description).replace(/\s*\n\s*/g, ", ").replace(/\s+/g, " ").trim();
  if (!flat) return { headline: name.trim(), bullets: [] };
  const parts = flat
    .split(/\s*(?:,|;|\s[-–|]\s|\swith\s|\s&\s(?=[A-Z0-9]))\s*/)
    .map((s) => s.replace(/^and\s+/i, "").replace(/[.\s]+$/, "").trim())
    .filter(Boolean);
  let headline = parts.shift() ?? name.trim();
  if (headline.length > 70) headline = headline.slice(0, 70).replace(/\s+\S*$/, "");
  const seen = new Set<string>();
  const bullets = parts
    .filter((b) => b.length >= 3 && b.length <= 70)
    .filter((b) => (seen.has(b.toLowerCase()) ? false : (seen.add(b.toLowerCase()), true)))
    .slice(0, 6)
    .map(cap);
  return { headline, bullets };
}

function cleanData(d: Partial<TicketData> | undefined, fallback: TicketData): TicketData {
  if (!d) return fallback;
  const was = d.was === null || d.was === undefined || (d.was as unknown) === "" ? null : Number(d.was);
  return {
    headline: text(d.headline ?? fallback.headline, 90) || fallback.headline,
    bullets: (Array.isArray(d.bullets) ? d.bullets : fallback.bullets).map((b) => text(b, 80)).filter(Boolean).slice(0, 8),
    flag: text(d.flag ?? "", 18),
    was: was !== null && Number.isFinite(was) && was > 0 ? was : null,
    addons: (Array.isArray(d.addons) ? d.addons : fallback.addons).map(Number).filter((n) => Number.isInteger(n) && n > 0).slice(0, 6),
  };
}

/** First draft for a product: Syncro's wording first, the supplier's (Target) where Syncro has little. */
export function draftTicket(db: DB, p: ProductRow, live?: SyncroProduct): TicketData {
  const target = p.upc_raw ? findTargetLocal(db, p.upc_raw) : undefined;
  const short = p.description && p.description.trim().length >= 12 ? p.description : target?.description || p.description || p.name;
  let { headline, bullets } = splitSpecs(short, p.name);
  if (bullets.length < 2) {
    const long = String((live as any)?.long_description ?? "") || target?.extendeddescription || "";
    const sentences = strip(long).split(/\n+|(?<=[.!?])\s+/).map((s) => s.replace(/[.\s]+$/, "").trim()).filter((s) => s.length >= 12 && s.length <= 80);
    bullets = [...bullets, ...sentences].slice(0, 6);
  }
  const condition = String((live as any)?.condition ?? "").trim();
  return {
    headline,
    bullets,
    flag: /refurb|used|pre-?owned|grade/i.test(`${condition} ${p.name} ${p.description}`) ? "Refurbished" : "",
    was: null,
    addons: suggestAddOns(p, getAddOns(db)).slice(0, 3),
  };
}

export function getTicket(db: DB, productId: number): TicketRow | undefined {
  const r = db.prepare("SELECT product_id, data, printed_price, printed_at FROM tickets WHERE product_id = ?").get(productId) as any;
  if (!r) return undefined;
  let data: TicketData;
  try { data = JSON.parse(r.data); } catch { return undefined; }
  return { product_id: r.product_id, data, printed_price: r.printed_price, printed_at: r.printed_at };
}

export function saveTicket(db: DB, productId: number, data: Partial<TicketData>, fallback?: TicketData): TicketData {
  const p = getProduct(db, productId);
  if (!p) throw new Error("That product isn't in Syncro any more");
  const base = getTicket(db, productId)?.data ?? fallback ?? draftTicket(db, p);
  const clean = cleanData({ ...base, ...data }, base);
  db.prepare(
    `INSERT INTO tickets (product_id, data, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(product_id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`,
  ).run(productId, JSON.stringify(clean), now());
  return clean;
}

export const removeTicket = (db: DB, productId: number) => void db.prepare("DELETE FROM tickets WHERE product_id = ?").run(productId);

/** Remembers the price each ticket was printed at, so the list can say when one is out of date. */
export function markPrinted(db: DB, ids: number[]) {
  const st = db.prepare("UPDATE tickets SET printed_price = ?, printed_at = ? WHERE product_id = ?");
  for (const id of ids) st.run(getProduct(db, id)?.price_retail ?? null, now(), id);
}

export interface TicketView {
  id: number;
  name: string;
  category: string | null;
  price: number | null;
  quantity: number;
  location: string;
  code: string; // barcode printed on the ticket for the till
  data: TicketData;
  addons: { id: number; label: string; pitch: string; price: number | null }[];
  printedAt: string | null;
  priceChanged: boolean; // price in Syncro is no longer the price on the printed ticket
  gone: boolean; // product deleted or switched off in Syncro
}

export function viewTicket(db: DB, row: TicketRow, addOnList = getAddOns(db)): TicketView {
  const p = getProduct(db, row.product_id);
  const price = p?.price_retail ?? null;
  return {
    id: row.product_id,
    name: p?.name ?? "(not in Syncro any more)",
    category: p?.product_category ?? null,
    price,
    quantity: p?.quantity ?? 0,
    location: p?.physical_location ?? "",
    code: p?.upc_raw.trim() || generatedCode(row.product_id),
    data: row.data,
    addons: row.data.addons
      .map((id) => {
        const a = addOnList.find((x) => x.id === id);
        const ap = getProduct(db, id);
        return a && ap && !ap.disabled ? { id, label: a.label, pitch: a.pitch, price: ap.price_retail } : null;
      })
      .filter((a): a is NonNullable<typeof a> => Boolean(a)),
    printedAt: row.printed_at,
    priceChanged: row.printed_at !== null && row.printed_price !== null && price !== null && Math.abs(row.printed_price - price) > 0.004,
    gone: !p || Boolean(p.disabled),
  };
}

export function listTickets(db: DB): TicketView[] {
  const addOnList = getAddOns(db);
  const rows = db.prepare("SELECT product_id FROM tickets ORDER BY updated_at DESC").all() as { product_id: number }[];
  return rows.map((r) => getTicket(db, r.product_id)).filter((r): r is TicketRow => Boolean(r)).map((r) => viewTicket(db, r, addOnList));
}

// ---------------- AI selling points (optional) ----------------

const PointsSchema = z.object({
  headline: z.string().describe("Product name a shopper understands at a glance, max 60 characters. Brand and what it is, e.g. 'piXL 27\" Full HD Gaming Monitor'. No part codes."),
  bullets: z.array(z.string()).describe("3 to 5 selling points, each max 55 characters. Lead with what it does for the customer, then the spec that proves it, e.g. 'Smooth, blur-free gaming: 200Hz refresh'."),
});

const POINTS_SYSTEM = `You write shelf price tickets for a small UK computer and phone shop.
Use only facts in the product details you are given. Never invent specs, warranties, prices, offers or claims such as "best" or "fastest".
Plain UK English a non-technical shopper understands. No exclamation marks, no emoji, no prices.`;

export async function aiPoints(cfg: Config["ai"], details: string): Promise<{ headline: string; bullets: string[] }> {
  if (!cfg.apiKey) throw new Error("No AI key set (ANTHROPIC_API_KEY)");
  const client = new Anthropic({ apiKey: cfg.apiKey });
  const response = await client.beta.messages.parse({
    model: cfg.model,
    max_tokens: 2000,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    output_config: { effort: "low", format: betaZodOutputFormat(PointsSchema) },
    system: POINTS_SYSTEM,
    messages: [{ role: "user", content: `Write the headline and selling points for this product.\n\n${details.slice(0, 6000)}` }],
  });
  if (!response.parsed_output) throw new Error(`The AI couldn't write these (stop_reason ${response.stop_reason})`);
  return {
    headline: text(response.parsed_output.headline, 90),
    bullets: response.parsed_output.bullets.map((b) => text(b, 80)).filter(Boolean).slice(0, 6),
  };
}

// ---------------- printable page ----------------

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const pounds = (v: number) => {
  const [whole, pence] = v.toFixed(2).split(".");
  return `<span class="cur">£</span>${Number(whole).toLocaleString("en-GB")}${pence === "00" ? "" : `<span class="pence">.${pence}</span>`}`;
};
const plain = (v: number) => `£${v.toFixed(2).replace(/\.00$/, "")}`;

function ticketHtml(t: TicketView, size: TicketSize, brand: Brand): string {
  const f = TICKET_SIZES[size];
  const tiny = size === "a7";
  const bullets = t.data.bullets.slice(0, f.bullets);
  const addons = t.addons.slice(0, f.addons);
  const saving = t.data.was && t.price && t.data.was > t.price ? t.data.was - t.price : 0;
  const head = `
    <div class="head">
      ${brand.logo ? `<img class="logo" src="/tickets/logo" alt="" onerror="this.remove()">` : ""}
      <div class="brand"><b>${esc(brand.name)}</b>${!tiny && brand.tagline ? `<span>${esc(brand.tagline)}</span>` : ""}</div>
      ${t.data.flag ? `<div class="flag">${esc(t.data.flag)}</div>` : ""}
    </div>`;
  const what = `
    <div class="what">
      <h1>${esc(t.data.headline)}</h1>
      ${bullets.length ? `<ul>${bullets.map((b) => `<li>${esc(b)}</li>`).join("")}</ul>` : ""}
    </div>`;
  const price = `
    <div class="price">
      ${saving ? `<div class="was">Was <s>${plain(t.data.was!)}</s> <b>Save ${plain(saving)}</b></div>` : ""}
      <div class="now">${t.price ? pounds(t.price) : "Ask for price"}</div>
      ${t.price ? `<div class="vat">inc VAT</div>` : ""}
    </div>`;
  const extras = addons.length
    ? `<div class="extras">
        <h2>${tiny ? "Add" : "Make it complete"}</h2>
        ${addons
          .map(
            (a) => `<div class="extra"><div><b>${esc(a.label)}</b>${!tiny && a.pitch ? `<span>${esc(a.pitch)}</span>` : ""}</div>${a.price ? `<em>+ ${plain(a.price)}</em>` : ""}</div>`,
          )
          .join("")}
        ${tiny ? "" : `<p>Ask us to add ${addons.length > 1 ? "these" : "this"} today.</p>`}
      </div>`
    : "";
  const foot = `
    <div class="foot">
      <div class="trust">${esc(brand.promise)}${brand.contact && !tiny ? `<span>${esc(brand.contact)}</span>` : ""}</div>
      <div class="bc">${barcodeSvg(t.code)}<span>${esc(t.code)}</span></div>
    </div>`;
  const body = f.layout === "wide"
    ? `<div class="cols"><div class="left">${what}</div><div class="right">${price}${extras}</div></div>`
    : `${what}${price}${extras}`;
  return `<div class="cell"><div class="t ${size} ${f.layout}">${head}${body}${foot}</div></div>`;
}

export function ticketPage(tickets: TicketView[], size: TicketSize, brand: Brand, opts: { copies?: number } = {}): string {
  const f = TICKET_SIZES[size] ?? TICKET_SIZES.a5;
  const copies = Math.max(1, Math.min(50, Math.floor(opts.copies ?? 1) || 1));
  const list = tickets.flatMap((t) => Array.from({ length: copies }, () => t));
  const per = f.cols * f.rows;
  const sheets: string[] = [];
  for (let i = 0; i < list.length; i += per) sheets.push(`<div class="sheet">${list.slice(i, i + per).map((t) => ticketHtml(t, size, brand)).join("")}</div>`);
  const primary = hex(brand.primary, FALLBACK.primary);
  const accent = hex(brand.accent, FALLBACK.accent);
  const css = `
    *{box-sizing:border-box;margin:0;padding:0}
    html{-webkit-print-color-adjust:exact;print-color-adjust:exact}
    body{font-family:"Segoe UI",system-ui,-apple-system,Roboto,Arial,sans-serif;color:#111;background:#888}
    @page{size:A4 portrait;margin:0}
    .noprint{padding:12px 16px;font-size:15px;background:#fff;border-bottom:1px solid #ccc;position:sticky;top:0;z-index:2}
    .noprint button{font-size:16px;padding:8px 18px;margin-left:8px}
    .sheet{width:210mm;height:297mm;background:#fff;margin:8mm auto;display:grid;grid-template-columns:repeat(${f.cols},${f.w}mm);grid-template-rows:repeat(${f.rows},${f.h}mm);page-break-after:always;overflow:hidden}
    .cell{width:${f.w}mm;height:${f.h}mm;padding:${per === 1 ? 7 : 5}mm;${per === 1 ? "" : "outline:.2mm dashed #aaa;outline-offset:-.1mm;"}}
    .t{--k:${f.k};--p:${primary};--pi:${inkOn(primary)};--price:${inkOn(primary) === "#ffffff" ? primary : "#111111"};--tick:${inkOn(accent) === "#ffffff" ? accent : "#111111"};--a:${accent};--ai:${inkOn(accent)};
      width:100%;height:100%;display:flex;flex-direction:column;border:calc(var(--k)*1.2mm) solid var(--p);border-radius:calc(var(--k)*5mm);overflow:hidden;background:#fff}
    .head{background:var(--p);color:var(--pi);display:flex;align-items:center;gap:calc(var(--k)*5mm);padding:calc(var(--k)*5mm) calc(var(--k)*8mm);flex:none}
    .logo{height:calc(var(--k)*18mm);max-width:calc(var(--k)*46mm);object-fit:contain;background:#fff;border-radius:calc(var(--k)*2mm);padding:calc(var(--k)*1.5mm);flex:none}
    .brand{flex:1;min-width:0;display:flex;flex-direction:column;line-height:1.15}
    .brand b{font-size:calc(var(--k)*22pt);letter-spacing:-.01em}
    .brand span{font-size:calc(var(--k)*11pt);opacity:.9}
    .flag{background:var(--a);color:var(--ai);font-weight:800;text-transform:uppercase;letter-spacing:.04em;font-size:calc(var(--k)*13pt);padding:calc(var(--k)*2.5mm) calc(var(--k)*5mm);border-radius:999px;white-space:nowrap;flex:none}
    .what{padding:calc(var(--k)*8mm) calc(var(--k)*10mm) 0;flex:1;min-height:0;overflow:hidden}
    h1{font-size:calc(var(--k)*34pt);line-height:1.08;letter-spacing:-.02em;font-weight:800;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:3;overflow:hidden}
    ul{list-style:none;margin-top:calc(var(--k)*6mm)}
    li{font-size:calc(var(--k)*17pt);line-height:1.25;padding-left:calc(var(--k)*10mm);margin-bottom:calc(var(--k)*3mm);position:relative}
    li::before{content:"✓";position:absolute;left:0;top:0;color:var(--tick);font-weight:900}
    .price{padding:calc(var(--k)*4mm) calc(var(--k)*10mm);flex:none}
    .was{font-size:calc(var(--k)*15pt);color:#444}
    .was b{background:var(--a);color:var(--ai);padding:0 calc(var(--k)*3mm);border-radius:calc(var(--k)*1.5mm);margin-left:calc(var(--k)*2mm)}
    .now{font-size:calc(var(--k)*96pt);font-weight:900;line-height:.95;letter-spacing:-.04em;color:var(--price)}
    .now .cur{font-size:.55em;vertical-align:.5em;margin-right:.03em}
    .now .pence{font-size:.5em;vertical-align:.62em;letter-spacing:-.02em}
    .vat{font-size:calc(var(--k)*11pt);color:#555;margin-top:calc(var(--k)*1mm)}
    .extras{margin:calc(var(--k)*2mm) calc(var(--k)*8mm) calc(var(--k)*5mm);padding:calc(var(--k)*5mm) calc(var(--k)*6mm);border-radius:calc(var(--k)*4mm);background:color-mix(in srgb,var(--a) 11%,#fff);border:calc(var(--k)*.6mm) solid var(--a);flex:none}
    .extras h2{font-size:calc(var(--k)*13pt);text-transform:uppercase;letter-spacing:.06em;margin-bottom:calc(var(--k)*2mm)}
    .extra{display:flex;align-items:center;gap:calc(var(--k)*4mm);padding:calc(var(--k)*2mm) 0;border-top:calc(var(--k)*.3mm) solid rgba(0,0,0,.15)}
    .extra div{flex:1;min-width:0;display:flex;flex-direction:column;line-height:1.2}
    .extra b{font-size:calc(var(--k)*14pt)}
    .extra span{font-size:calc(var(--k)*11pt);color:#333}
    .extra em{font-style:normal;font-weight:800;font-size:calc(var(--k)*17pt);white-space:nowrap}
    .extras p{font-size:calc(var(--k)*11pt);margin-top:calc(var(--k)*2mm);font-weight:600}
    .foot{display:flex;align-items:flex-end;gap:calc(var(--k)*6mm);padding:calc(var(--k)*3mm) calc(var(--k)*10mm) calc(var(--k)*5mm);border-top:calc(var(--k)*.4mm) solid #ddd;flex:none}
    .trust{flex:1;min-width:0;font-size:calc(var(--k)*11pt);font-weight:600;line-height:1.25;display:flex;flex-direction:column}
    .trust span{font-weight:400;color:#444}
    .bc{width:calc(var(--k)*46mm);flex:none;text-align:center;font-size:calc(var(--k)*7pt);color:#333;line-height:1}
    .bc svg{width:100%;height:calc(var(--k)*11mm);display:block}
    .bc span{display:block;margin-top:calc(var(--k)*1mm)}
    /* wide tickets (A5, A7): words on the left, price and add-ons on the right */
    .cols{flex:1;min-height:0;display:flex}
    .cols .left{flex:1.15;min-width:0;display:flex}
    .cols .right{flex:1;min-width:0;display:flex;flex-direction:column;justify-content:center;border-left:calc(var(--k)*.4mm) solid #ddd}
    .wide .what{padding-right:calc(var(--k)*6mm)}
    .wide h1{font-size:calc(var(--k)*30pt)}
    .wide .now{font-size:calc(var(--k)*84pt)}
    .wide .price{padding:calc(var(--k)*3mm) calc(var(--k)*8mm)}
    .wide .extras{margin:calc(var(--k)*2mm) calc(var(--k)*6mm) calc(var(--k)*4mm)}
    /* A7: a shelf-edge card. Name, price, one add-on. Small type is bumped up so it stays readable. */
    .a7 .brand b{font-size:calc(var(--k)*24pt)}
    .a7 .logo{height:calc(var(--k)*16mm)}
    .a7 h1{font-size:calc(var(--k)*30pt);-webkit-line-clamp:3}
    .a7 li{font-size:calc(var(--k)*19pt)}
    .a7 .vat,.a7 .trust{font-size:calc(var(--k)*14pt)}
    .a7 .extras h2{display:inline;font-size:calc(var(--k)*14pt);margin:0}
    .a7 .extras{padding:calc(var(--k)*3mm) calc(var(--k)*5mm)}
    .a7 .extra{border-top:0;padding:calc(var(--k)*1mm) 0 0}
    .a7 .extra b{font-size:calc(var(--k)*16pt)}
    .a7 .extra em{font-size:calc(var(--k)*19pt)}
    .a7 .bc{font-size:calc(var(--k)*10pt)}
    @media print{body{background:#fff}.noprint{display:none}.sheet{margin:0}}`;
  return `<!doctype html><html lang="en-GB"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Price tickets</title>
  <style>${css}</style></head><body>
  <div class="noprint">${esc(f.name)} · ${list.length} ticket(s) on ${sheets.length} sheet(s) of A4. Print at 100% (not "fit to page"), with background graphics on${per > 1 ? ", then cut along the dashed lines" : ""}.
  <button onclick="print()">Print</button></div>${sheets.join("")}</body></html>`;
}
