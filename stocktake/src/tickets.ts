/**
 * Shop price tickets (point of sale cards) in A4, A5, A6 and A7.
 * Portrait by default, landscape when asked. Everything prints on plain A4 paper: one A4, two A5, four A6 or
 * eight A7 per sheet, with guillotine cut marks (the A4 sheet itself turns whichever way the tickets fit).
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
  // Every ticket is portrait. A5 and A7 only fit two and eight to a sheet portrait-way-up when the A4
  // sheet is turned on its side, so those sheets print landscape ("sheet").
  a4: { name: "A4 (1 per sheet)", w: 210, h: 297, cols: 1, rows: 1, k: 1, bullets: 8, addons: 3, layout: "tall", sheet: "portrait" },
  a5: { name: "A5 (2 per sheet)", w: 148.5, h: 210, cols: 2, rows: 1, k: 0.74, bullets: 6, addons: 3, layout: "tall", sheet: "landscape" },
  a6: { name: "A6 (4 per sheet)", w: 105, h: 148.5, cols: 2, rows: 2, k: 0.5, bullets: 6, addons: 2, layout: "tall", sheet: "portrait" },
  // Small tag for the label holder on the end of a slatwall hook: name, price, barcode. Its size can be set when printing.
  hook: { name: "Slatwall hook tag", w: 70, h: 40, cols: 2, rows: 7, k: 0.3, bullets: 0, addons: 0, layout: "hook", sheet: "portrait" },
  a7: { name: "A7 (8 per sheet)", w: 74.25, h: 105, cols: 4, rows: 2, k: 0.36, bullets: 4, addons: 1, layout: "tall", sheet: "landscape" },
} as const;
export type TicketSize = keyof typeof TICKET_SIZES;
export const ORIENTATIONS = { portrait: "Portrait (upright)", landscape: "Landscape (on its side)" } as const;
export type Orientation = keyof typeof ORIENTATIONS;

/** A ticket size turned the chosen way: landscape swaps width and height and the rows and columns, and turns the sheet. */
export function sheetLayout(size: TicketSize, orient: Orientation = "portrait") {
  const f = TICKET_SIZES[size] ?? TICKET_SIZES.a5;
  if (orient !== "landscape" || f.layout === "hook") return { ...f };
  return { ...f, w: f.h, h: f.w, cols: f.rows, rows: f.cols, layout: "wide" as const, sheet: f.sheet === "portrait" ? ("landscape" as const) : ("portrait" as const) };
}

// ---------------- brand ----------------

export interface Brand {
  name: string;
  tagline: string;
  contact: string; // phone / web line in the footer
  promise: string; // trust line, e.g. "Set up free in store · Local support"
  extras: string; // the "ask about accessories" bar, on tickets that have it switched on
  primary: string; // header band and price
  accent: string; // flags, ticks, add-on box
  logo: boolean; // show the Syncro account logo
  theme: string; // seasonal theme key from THEMES, "" for none
  themeText: string; // line on the theme band; blank = the theme's own words
  themeUntil: string; // yyyy-mm-dd: the theme switches itself off after this day; blank = until turned off
}
export const DEFAULT_BRAND: Brand = {
  name: "Technical Merritt",
  tagline: "Computer Services",
  contact: "",
  promise: "Checked and set up by us · Local help after you buy",
  extras: "Optional accessories: add a bag, mouse or USB stick – ask about bundle deals",
  primary: "#193660", // navy and orange from the shop logo
  accent: "#ff6600",
  logo: true,
  theme: "",
  themeText: "",
  themeUntil: "",
};
/** Used only until colours have been picked from the logo or typed in. */
const FALLBACK = { primary: "#193660", accent: "#ff6600" };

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
    extras: b.extras !== undefined ? text(b.extras, 110) : cur.extras,
    primary: b.primary !== undefined ? hex(b.primary, "") : cur.primary,
    accent: b.accent !== undefined ? hex(b.accent, "") : cur.accent,
    logo: b.logo !== undefined ? Boolean(b.logo) : cur.logo,
    theme: b.theme !== undefined ? (b.theme in THEMES ? b.theme : "") : cur.theme,
    themeText: b.themeText !== undefined ? text(b.themeText, 40) : cur.themeText,
    themeUntil: b.themeUntil !== undefined ? (/^\d{4}-\d{2}-\d{2}$/.test(String(b.themeUntil)) ? String(b.themeUntil) : "") : cur.themeUntil,
  };
  kvSet(db, "ticket_brand", JSON.stringify(next));
  return next;
}

// ---------------- seasonal themes ----------------

const MOTIFS = {
  snow: '<path d="M12 2v20M3.3 7l17.4 10M3.3 17L20.7 7M9 4l3 3 3-3M9 20l3-3 3 3"/>',
  star: '<path d="M12 2.5l2.9 6 6.6.9-4.8 4.6 1.2 6.5L12 17.4l-5.9 3.1 1.2-6.5L2.5 9.4l6.6-.9z"/>',
  spark: '<path d="M12 2v6M12 16v6M2 12h6M16 12h6M5 5l3.5 3.5M15.5 15.5L19 19M19 5l-3.5 3.5M8.5 15.5L5 19"/>',
  heart: '<path d="M12 20s-7-4.4-7-10a4 4 0 0 1 7-2.6A4 4 0 0 1 19 10c0 5.6-7 10-7 10z"/>',
  egg: '<path d="M12 2.5c-4 0-7 6.5-7 11a7 7 0 0 0 14 0c0-4.5-3-11-7-11z"/><path d="M5.5 12l3-2 3 2 3-2 3 2"/>',
  sun: '<circle cx="12" cy="12" r="4.5"/><path d="M12 1.5v3M12 19.5v3M1.5 12h3M19.5 12h3M4.6 4.6l2.1 2.1M17.3 17.3l2.1 2.1M19.4 4.6l-2.1 2.1M6.7 17.3l-2.1 2.1"/>',
  book: '<path d="M3 5.5C6 4 9 4 12 6c3-2 6-2 9-.5V19c-3-1.5-6-1.5-9 .5-3-2-6-2-9-.5z"/><path d="M12 6v13.5"/>',
  moon: '<path d="M20 14.5A8.5 8.5 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z"/>',
};
/**
 * Seasonal looks. band = the strip across the top of every ticket; accent = flags, add-on box and hook tag
 * band while the theme is on. Every colour is dark or light enough for black or white text at 7:1.
 */
export const THEMES: Record<string, { name: string; band: string; accent: string; text: string; motif: keyof typeof MOTIFS }> = {
  christmas: { name: "Christmas", band: "#a4001b", accent: "#075a30", text: "Merry Christmas", motif: "snow" },
  blackfriday: { name: "Black Friday", band: "#000000", accent: "#ffd400", text: "Black Friday deals", motif: "star" },
  newyear: { name: "New Year sale", band: "#14213d", accent: "#fca311", text: "New Year sale", motif: "spark" },
  valentines: { name: "Valentine's Day", band: "#8a0a1e", accent: "#ffb3c1", text: "Valentine's gifts", motif: "heart" },
  easter: { name: "Easter", band: "#4b1f73", accent: "#ffd23f", text: "Happy Easter", motif: "egg" },
  summer: { name: "Summer", band: "#00505e", accent: "#ffb703", text: "Summer savings", motif: "sun" },
  backtoschool: { name: "Back to school", band: "#22404d", accent: "#e9c46a", text: "Back to school", motif: "book" },
  halloween: { name: "Halloween", band: "#000000", accent: "#ff6600", text: "Happy Halloween", motif: "moon" },
};
/** The theme to print with today, if one is on and its end date hasn't passed. */
export function activeTheme(b: Brand, today = new Date().toISOString().slice(0, 10)) {
  const t = THEMES[b.theme];
  if (!t || (b.themeUntil && today > b.themeUntil)) return undefined;
  return { ...t, text: b.themeText || t.text };
}
const motif = (k: keyof typeof MOTIFS) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${MOTIFS[k]}</svg>`;

/** Deal banners: a deep red strip with white text, never a pale red. */
export const DEAL_RED = "#a4161a";
export const DEAL_PRESETS = ["SALE", "Price drop", "Clearance", "Bundle deal", "Last chance", "Black Friday deal", "Christmas offer"];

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
  code?: string; // maker's part code / model number, printed small under the name
  extras?: boolean; // show the "ask about accessories" bar
  size?: "" | "a4" | "a5" | "a6" | "a7"; // size when printed with a display area ("" = decide from the product)
  banner?: string; // deal banner across the price ("SALE", "Price drop"...), "" for none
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
    code: text(d.code ?? fallback.code ?? "", 30),
    extras: Boolean(d.extras ?? fallback.extras ?? false),
    size: (["a4", "a5", "a6", "a7"] as const).find((x) => x === (d.size ?? fallback.size)) ?? "",
    banner: text(d.banner ?? fallback.banner ?? "", 24),
    addons: (Array.isArray(d.addons) ? d.addons : fallback.addons).map(Number).filter((n) => Number.isInteger(n) && n > 0).slice(0, 6),
  };
}

const COMPUTER = /laptop|notebook|desktop|\bpcs?\b|computer|tower|all-in-one|chromebook|macbook|imac|tablet|ipad/i;
/** The Syncro name is the maker's part code for products that came from the supplier feed ("83A100H9UK"). */
export function partCode(name: string, headline: string): string {
  const n = name.trim();
  return n !== headline.trim() && /^[A-Z0-9][A-Z0-9./-]{3,29}$/i.test(n) && /\d/.test(n) && /[a-z]/i.test(n) ? n.toUpperCase() : "";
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
    code: partCode(p.name, headline),
    extras: COMPUTER.test(` ${p.product_category ?? ""} ${p.name} ${p.description} `),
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

// ---------------- areas ----------------

/**
 * How an area of the shop is ticketed. Areas are Syncro's "physical location" on each product.
 * hook = slatwall hook tags; display = A5 for computers, monitors and anything £100 or more, A6 for the rest
 * (a ticket can be set to A4 by hand); none = out of customers' sight, no tickets.
 */
export const AREA_KINDS = {
  hook: "Hook tags (slatwall)",
  display: "Display: A5 for big items, A6 for the rest",
  a4: "A4 for everything",
  a5: "A5 for everything",
  a6: "A6 for everything",
  a7: "A7 for everything",
  none: "No tickets (not on the shop floor)",
} as const;
export type AreaKind = keyof typeof AREA_KINDS;
export type PrintSize = Exclude<AreaKind, "display" | "none">;

/** A first guess from the area's name, so the usual areas need no setting up. "" = ask. */
export function guessAreaKind(area: string): AreaKind | "" {
  const a = area.toLowerCase();
  if (/draw|counter|behind|behend|back ?room|stock ?room|store ?room|office|workshop|repair/.test(a)) return "none";
  if (/slat|wall|hook|peg|euro/.test(a)) return "hook";
  if (/display|window|table|cabinet|shelf|shelves/.test(a)) return "display";
  return "";
}

const areaKey = (s: string) => s.trim().toLowerCase();
function savedAreas(db: DB): Record<string, AreaKind> {
  try { return JSON.parse(kvGet(db, "ticket_areas") ?? "{}"); } catch { return {}; }
}
export function saveAreaKind(db: DB, area: string, kind: string) {
  if (!area.trim()) throw new Error("Pick an area");
  const all = savedAreas(db);
  if (kind in AREA_KINDS) all[areaKey(area)] = kind as AreaKind;
  else delete all[areaKey(area)];
  kvSet(db, "ticket_areas", JSON.stringify(all));
}

export interface Area { name: string; kind: AreaKind | ""; guessed: boolean; inStock: number }
/** Every location used in Syncro, with how many products there are in stock. */
export function listAreas(db: DB): Area[] {
  const rows = db.prepare(
    `SELECT trim(physical_location) AS name, sum(CASE WHEN quantity > 0 THEN 1 ELSE 0 END) AS inStock
     FROM products WHERE disabled = 0 AND trim(physical_location) <> '' GROUP BY lower(trim(physical_location)) ORDER BY inStock DESC, lower(name)`,
  ).all() as { name: string; inStock: number }[];
  const saved = savedAreas(db);
  return rows.map((r) => {
    const set = saved[areaKey(r.name)];
    return { name: r.name, inStock: r.inStock, kind: set ?? guessAreaKind(r.name), guessed: !set };
  });
}

const BIG = /laptop|notebook|desktop|\bpcs?\b|computer|tower|all-in-one|chromebook|macbook|imac|tablet|ipad|monitor|system build|printer|tv\b|television/i;
/** On a display: A5 for computers, monitors and anything £100 or more, A6 for the rest. */
export function displaySize(p: Pick<ProductRow, "name" | "description" | "product_category" | "price_retail">): "a5" | "a6" {
  return (p.price_retail ?? 0) >= 100 || BIG.test(`${p.product_category ?? ""} ${p.name} ${p.description}`) ? "a5" : "a6";
}

/**
 * Gets every in-stock product in an area ready to print: makes a ticket for any that has none (edits on
 * existing tickets are kept) and sorts them by the size each one prints at.
 */
export function prepareArea(db: DB, area: string): { kind: AreaKind | ""; groups: { size: PrintSize; ids: number[] }[]; added: number } {
  const a = listAreas(db).find((x) => areaKey(x.name) === areaKey(area));
  if (!a) throw new Error("No products in Syncro have that location");
  if (!a.kind) throw new Error(`Choose how "${a.name}" is ticketed first`);
  if (a.kind === "none") return { kind: a.kind, groups: [], added: 0 };
  const products = db.prepare(
    "SELECT * FROM products WHERE disabled = 0 AND quantity > 0 AND lower(trim(physical_location)) = ? ORDER BY name",
  ).all(areaKey(area)) as unknown as ProductRow[];
  const groups = new Map<PrintSize, number[]>();
  let added = 0;
  for (const p of products) {
    let t = getTicket(db, p.id);
    if (!t) { saveTicket(db, p.id, {}, draftTicket(db, p)); t = getTicket(db, p.id)!; added++; }
    const size: PrintSize = a.kind === "display" ? t.data.size || displaySize(p) : a.kind;
    groups.set(size, [...(groups.get(size) ?? []), p.id]);
  }
  const order: PrintSize[] = ["a4", "a5", "a6", "a7", "hook"];
  return { kind: a.kind, added, groups: order.filter((s) => groups.has(s)).map((size) => ({ size, ids: groups.get(size)! })) };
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
  bullets: z.array(z.string()).describe("4 to 6 selling points. Each is a short fact (max 18 characters), then a colon, then what it means for the customer in a few plain words (max 30 characters), e.g. '200Hz: Smooth, blur-free play' or '256GB SSD: Starts in seconds'."),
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
//
// Easy-read rules (many customers are older, so these are fixed, not options):
//  - Text and its background always contrast at least 7:1 (WCAG AAA). Colours that can't manage it are
//    swapped for black or white. White never sits on a light brand colour such as orange.
//  - Nothing a customer reads prints smaller than 12pt, whatever the ticket size. Small tickets show
//    less instead of shrinking the text.
//  - No faded grey text. The name and selling points grow to fill the space, so tickets aren't half empty.

export const TICKET_STYLES = {
  block: "Colour block (main colour behind the name)",
  plain: "Plain (black on white, least ink)",
} as const;
export type TicketStyle = keyof typeof TICKET_STYLES;

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const plain = (v: number) => `£${v.toFixed(2).replace(/\.00$/, "")}`;
const pounds = (v: number) => {
  const [whole, pence] = v.toFixed(2).split(".");
  return `<sup>£</sup>${Number(whole).toLocaleString("en-GB")}${pence === "00" ? "" : `<sup class="pp">.${pence}</sup>`}`;
};

function luminance(colour: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const v = parseInt(colour.slice(i, i + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
/** WCAG contrast ratio between two colours, 1 (none) to 21 (black on white). */
export function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}
/** Black or white text, whichever is easier to read on the colour. */
export const inkOn = (colour: string): "#000000" | "#ffffff" => (contrast(colour, "#000000") >= contrast(colour, "#ffffff") ? "#000000" : "#ffffff");
/** The brand colour if it is dark enough to read as text on white (7:1), otherwise black. */
export const textOnWhite = (colour: string) => (contrast(colour, "#ffffff") >= 7 ? colour : "#000000");

/** Line icons (24 x 24, drawn in the text colour) so a customer can find "screen" or "memory" at a glance. */
const ICONS: [RegExp, string][] = [
  [/warrant|guarantee|antivirus|protect/, '<path d="M12 2l8 3v6c0 5-3.5 9-8 11-4.5-2-8-6-8-11V5z"/><path d="M8.5 12l2.5 2.5 4.5-5"/>'],
  [/battery|mah\b/, '<rect x="2" y="7" width="18" height="10" rx="2"/><path d="M22 11v2M6 10v4M10 10v4"/>'],
  [/rtx|gtx|radeon|graphics|gpu|geforce/, '<rect x="2" y="6" width="20" height="12" rx="1.5"/><circle cx="9" cy="12" r="3"/><path d="M15.5 10h3.5M15.5 14h3.5"/>'],
  [/processor|cpu|intel|ryzen|core i\d|\bi[3579]\b|celeron|pentium|snapdragon|apple m\d|ghz|\bcores?\b/, '<rect x="6" y="6" width="12" height="12" rx="1"/><rect x="9.5" y="9.5" width="5" height="5"/><path d="M9 2v4M15 2v4M9 18v4M15 18v4M2 9h4M2 15h4M18 9h4M18 15h4"/>'],
  [/\bram\b|memory|ddr/, '<rect x="2" y="6" width="20" height="10" rx="1"/><path d="M6 16v3M10 16v3M14 16v3M18 16v3M6 9.5h2v3H6zM11 9.5h2v3h-2zM16 9.5h2v3h-2z"/>'],
  [/ssd|hdd|nvme|emmc|storage|hard drive|\d\s?tb\b/, '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="12" cy="12" r="4.5"/><circle cx="12" cy="12" r="1"/>'],
  [/usb|hdmi|\bports?\b|thunderbolt|displayport|type-c|vga|jack|charg|magsafe/, '<path d="M9 2v5M15 2v5M6 7h12v4a6 6 0 0 1-12 0zM12 17v5"/>'],
  [/display|screen|monitor|inch|\d(?:\.\d)?\s?(?:"|”|in\b)|\d\s?hz|full hd|fhd|\bhd\b|\b[48]k\b|qhd|uhd|\bips\b|oled|resolution|\d{3,4}\s?x\s?\d{3,4}|nits|touch/, '<rect x="2" y="4" width="20" height="13" rx="1.5"/><path d="M8 21h8M12 17v4"/>'],
  [/wi-?fi|wireless|bluetooth|\b[45]g\b|lte|network|ethernet|wlan/, '<path d="M2 9a15 15 0 0 1 20 0M5 12.5a10 10 0 0 1 14 0M8.5 16a5 5 0 0 1 7 0"/><circle cx="12" cy="19.5" r="1"/>'],
  [/windows|macos|chrome ?os|android|\bios\b|linux|office|software/, '<rect x="3" y="3" width="18" height="18" rx="1.5"/><path d="M12 3v18M3 12h18"/>'],
  [/camera|webcam|megapixel|\d\s?mp\b/, '<path d="M3 8h4l2-3h6l2 3h4v11H3z"/><circle cx="12" cy="13" r="3.5"/>'],
  [/speaker|audio|sound|headphone|headset|\bmic|noise/, '<path d="M3 18v-6a9 9 0 0 1 18 0v6"/><rect x="2" y="14" width="5" height="7" rx="1.5"/><rect x="17" y="14" width="5" height="7" rx="1.5"/>'],
];
const TICK = '<circle cx="12" cy="12" r="10"/><path d="M7.5 12.5l3 3 6-6.5"/>';
export const iconFor = (point: string) => ICONS.find(([re]) => re.test(point.toLowerCase()))?.[1] ?? TICK;
const icon = (point: string) => `<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${iconFor(point)}</svg>`;

/** "16GB: Memory" prints as a bold fact with a smaller line under it, beside an icon. */
const point = (b: string) => {
  const m = b.match(/^(.{2,40}?)\s*(?::\s+|\s\|\s)(.+)$/);
  return `<li>${icon(b)}<div class="tx">${m ? `<b>${esc(m[1]!)}</b><span>${esc(m[2]!)}</span>` : `<b>${esc(b)}</b>`}</div></li>`;
};
/** "Optional accessories: add a bag…" prints with the part before the colon in bold. */
const extrasBar = (line: string) => {
  const m = line.match(/^(.{2,40}?):\s+(.+)$/);
  return `<div class="xb">${m ? `<b>${esc(m[1]!)}</b> ${esc(m[2]!)}` : esc(line)}</div>`;
};

function ticketHtml(t: TicketView, size: TicketSize, brand: Brand, style: TicketStyle, theme?: ReturnType<typeof activeTheme>, layout: "tall" | "wide" = "tall"): string {
  const f = TICKET_SIZES[size];
  const addons = t.addons.slice(0, f.addons);
  const saving = t.data.was && t.price && t.data.was > t.price ? t.data.was - t.price : 0;
  // the theme band is always there (empty when no theme) so the rows of the ticket never shift
  return `<div class="cell"><div class="t ${style} ${layout} ${size}">
    <div class="th">${theme ? `${motif(theme.motif)}<span>${esc(theme.text)}</span>${motif(theme.motif)}` : ""}</div>
    <div class="hd">${brand.logo ? `<img class="logo" src="/tickets/logo" alt="" onerror="this.remove()">` : ""}
      <span class="bn">${brand.name ? `<b>${esc(brand.name)}</b>` : ""}${brand.tagline ? `<i>${esc(brand.tagline)}</i>` : ""}</span>
      ${t.data.flag ? `<span class="flag">${esc(t.data.flag)}</span>` : ""}</div>
    <div class="mid"><div class="fit"><h1>${esc(t.data.headline)}</h1>${t.data.code ? `<div class="pc">Model ${esc(t.data.code)}</div>` : ""}
      ${t.data.bullets.length ? `<ul class="specs">${t.data.bullets.slice(0, f.bullets).map(point).join("")}</ul>` : ""}</div></div>
    <div class="buy">${t.data.banner ? `<div class="deal">${esc(t.data.banner)}</div>` : ""}
      <div class="pr">${saving ? `<div class="was">Was <s>${plain(t.data.was!)}</s><em>Save ${plain(saving)}</em></div>` : ""}
        <div class="now">${t.price ? pounds(t.price) : `<small>Ask for price</small>`}</div>${t.price ? `<div class="vat">inc VAT</div>` : ""}</div>
      ${addons.length ? `<div class="ex"><h2>Make it complete</h2>${addons.map((a) => `<div class="row"><span><b>${esc(a.label)}</b>${a.pitch ? `<i>${esc(a.pitch)}</i>` : ""}</span>${a.price ? `<em>+${plain(a.price)}</em>` : ""}</div>`).join("")}</div>` : ""}
    </div>
    ${t.data.extras && brand.extras && size !== "a7" ? extrasBar(brand.extras) : ""}
    <div class="ft"><span class="promise">${esc(brand.promise)}${brand.contact ? `<br>${esc(brand.contact)}` : ""}</span><span class="bc">${barcodeSvg(t.code)}<i>${esc(t.code)}</i></span></div>
  </div></div>`;
}

/**
 * Grows the name and selling points until they fill the space left on each ticket.
 * The facts come first. When they don't all fit at the smallest allowed size (12pt), the ticket gives up
 * other things in this order before it drops a single fact: the smaller line moves up beside its fact,
 * then some of the price size, the add-on heading and the tagline go, then the promise line, then the
 * smaller lines. The print page says so if a fact still had to be left off.
 */
const FIT_SCRIPT = `
function fitTickets(){var cut=[];document.querySelectorAll(".t").forEach(function(t){
  var m=t.querySelector(".mid"),f=t.querySelector(".fit");
  function ok(s){f.style.setProperty("--f",s);var cs=getComputedStyle(m),H=m.clientHeight-parseFloat(cs.paddingTop)-parseFloat(cs.paddingBottom);
    if(f.offsetHeight>H||f.scrollWidth>f.clientWidth+1)return false;
    var els=f.querySelectorAll("li,h1");for(var i=0;i<els.length;i++)if(els[i].scrollWidth>els[i].clientWidth+1)return false;return true}
  /* the whole ticket fits too: on landscape tickets the price column can push the foot off the bottom */
  function all(s){return ok(s)&&t.scrollHeight<=t.clientHeight+1}
  var min=.55,steps=["tight","tighter","tightest","bare"],n=0;
  t.classList.remove("tight","tighter","tightest","bare");
  while(!all(min)&&n<steps.length)t.classList.add(steps[n++]);
  var dropped=Number(t.dataset.dropped||0);
  while(!ok(min)){var li=f.querySelectorAll("li");if(!li.length)break;li[li.length-1].remove();dropped++}
  if(!all(min))cut.push(t.querySelector("h1").textContent+" (too much for this size)");
  t.dataset.dropped=dropped;
  if(dropped)cut.push(t.querySelector("h1").textContent+" ("+dropped+" left off)");
  var lo=min,hi=3.4;for(var i=0;i<14;i++){var mid=(lo+hi)/2;all(mid)?lo=mid:hi=mid}
  f.style.setProperty("--f",lo)});
  document.querySelectorAll(".hk").forEach(function(k){var n=k.querySelector(".hn span"),p=k.querySelector(".hp");
    if(n.scrollHeight>n.clientHeight+4)cut.push(n.textContent+" (name cut short)");
    else if(p&&parseFloat(getComputedStyle(p).fontSize)*.75<14)cut.push(n.textContent+" (price too small to read)")});
  var w=document.getElementById("cut");if(w){w.hidden=!cut.length;w.textContent=cut.length?"Not everything fits at a readable size on: "+cut.filter(function(c,i){return cut.indexOf(c)===i}).join("; ")+". Use a bigger ticket or tag, or shorten the wording.":""}}
addEventListener("load",fitTickets);if(document.fonts&&document.fonts.ready)document.fonts.ready.then(fitTickets);`;

/**
 * A hook tag, laid out like the shop's own Eurohook ticket: the name on an orange band, the logo mark
 * sitting on the band's edge, a large price, and the barcode for the till. The first selling point is the
 * smaller line under the name ("USB Stick" under "64GB USB 3.2 Gen 1").
 */
function hookHtml(t: TicketView, style: TicketStyle, showLogo: boolean, wide: boolean): string {
  // A deal label takes the logo's place on bigger tags (the deal matters more). On smaller ones there is no
  // room under the name, so it goes in the name band. "wide" = it goes in the logo's place.
  const deal = t.data.banner ? `<em class="hdeal">${esc(t.data.banner)}</em>` : "";
  const sub = (t.data.bullets[0] ?? "").split(/:\s+/)[0];
  return `<div class="cell"><div class="hk ${style}${t.data.banner ? " hasdeal" : ""}"><div class="hn">${!wide && deal ? deal : ""}<span>${esc(t.data.headline)}</span>${sub ? `<i>${esc(sub)}</i>` : ""}</div>
    <div class="hb"><div class="hl">${wide && deal ? deal : showLogo ? `<img class="hlogo" src="/tickets/logo" alt="" onerror="this.remove()">` : ""}<span class="bc">${barcodeSvg(t.code)}<i>${esc(t.code)}</i></span></div>
      <div class="hp"><span>${t.price ? pounds(t.price) : `<small>Ask</small>`}</span></div></div></div></div>`;
}

/** Narrower hook tags leave the logo off: at that size it crowds the name and price, which are all a customer reads at a hook. */
const HOOK_LOGO_MIN_W = 70;

/** Hook tags default to 70 x 40 mm, the size of the shop's Eurohook tickets. Kept between 30 x 22 mm (the smallest that takes 12pt text) and 100 x 70 mm. */
export function hookSize(w?: number, h?: number): { w: number; h: number; cols: number; rows: number } {
  const clamp = (v: number | undefined, lo: number, hi: number, d: number) => (Number.isFinite(v) ? Math.min(hi, Math.max(lo, Number(v))) : d);
  const size = { w: clamp(w, 30, 100, TICKET_SIZES.hook.w), h: clamp(h, 22, 70, TICKET_SIZES.hook.h) };
  // 5mm is left clear round the edge of the sheet, where most printers can't print
  return { ...size, cols: Math.floor(200 / size.w), rows: Math.floor(287 / size.h) };
}

/**
 * Guillotine marks for one sheet: a thin dashed line along every cut, right across the sheet, with a solid
 * black mark where each cut meets the edge of the paper, so the blade can be lined up from the edge.
 * Cuts run along the white edge round each ticket, so they never cross anything printed.
 */
function cutMarks(sw: number, sh: number, ox: number, oy: number, w: number, h: number, cols: number, rows: number): string {
  const xs = Array.from({ length: cols + 1 }, (_, i) => +(ox + i * w).toFixed(2)).filter((x) => x > 0.5 && x < sw - 0.5);
  const ys = Array.from({ length: rows + 1 }, (_, i) => +(oy + i * h).toFixed(2)).filter((y) => y > 0.5 && y < sh - 0.5);
  const M = 12; // solid mark length in from each edge (printers leave the outer 3-5mm blank)
  const v = xs.map((x) => `<line x1="${x}" y1="0" x2="${x}" y2="${sh}" class="cl"/><line x1="${x}" y1="0" x2="${x}" y2="${M}" class="cm"/><line x1="${x}" y1="${sh - M}" x2="${x}" y2="${sh}" class="cm"/>`);
  const hz = ys.map((y) => `<line x1="0" y1="${y}" x2="${sw}" y2="${y}" class="cl"/><line x1="0" y1="${y}" x2="${M}" y2="${y}" class="cm"/><line x1="${sw - M}" y1="${y}" x2="${sw}" y2="${y}" class="cm"/>`);
  if (!v.length && !hz.length) return "";
  return `<svg class="cuts" viewBox="0 0 ${sw} ${sh}" aria-hidden="true">${v.join("")}${hz.join("")}</svg>`;
}

export function ticketPage(tickets: TicketView[], size: TicketSize, brand: Brand, opts: { copies?: number; style?: TicketStyle; hookW?: number; hookH?: number; orient?: Orientation } = {}): string {
  const orient: Orientation = opts.orient === "landscape" ? "landscape" : "portrait";
  const base = sheetLayout(size in TICKET_SIZES ? size : "a5", orient);
  const isHook = base.layout === "hook";
  const f = isHook ? { ...base, ...hookSize(opts.hookW, opts.hookH) } : base;
  const style: TicketStyle = opts.style && opts.style in TICKET_STYLES ? opts.style : "block";
  const copies = Math.max(1, Math.min(50, Math.floor(opts.copies ?? 1) || 1));
  const list = tickets.flatMap((t) => Array.from({ length: copies }, () => t));
  const per = f.cols * f.rows;
  const sheets: string[] = [];
  const theme = activeTheme(brand);
  const dealInColumn = isHook && f.w >= 55 && f.h >= 36; // room above the barcode for a deal label
  const sw = f.sheet === "landscape" ? 297 : 210, sh = f.sheet === "landscape" ? 210 : 297;
  const gx = isHook ? 5 : 0; // hook tags sit 5mm in from the edge
  for (let i = 0; i < list.length; i += per) {
    const page = list.slice(i, i + per);
    // marks only round the tickets actually on this sheet
    const marks = per > 1 ? cutMarks(sw, sh, gx, gx, f.w, f.h, Math.min(f.cols, page.length), Math.ceil(page.length / f.cols)) : "";
    sheets.push(`<div class="sheet">${page.map((t) => (isHook ? hookHtml(t, style, brand.logo && f.w >= HOOK_LOGO_MIN_W, dealInColumn) : ticketHtml(t, size, brand, style, theme, f.layout === "wide" ? "wide" : "tall"))).join("")}${marks}</div>`);
  }
  const primary = hex(brand.primary, FALLBACK.primary);
  const accent = theme?.accent ?? hex(brand.accent, FALLBACK.accent);
  const pad = isHook ? 1.5 : per === 1 ? 7 : 5; // a white margin so a slightly-off cut never shows
  // Hook tags: the price is as big as the tag allows, sized so the longest price on the page still fits beside the barcode.
  const longest = Math.max(2, ...list.map((t) => (t.price ? Math.floor(t.price).toLocaleString("en-GB").length : 2)));
  const hookWide = f.w >= 55; // room for the logo and barcode beside the price
  const hookRoomMm = f.w - 8 - (hookWide ? 24 : 0); // less the cutting margin and padding
  const hookPricePt = Math.max(16, Math.min((f.h - 16) * 0.6 * 2.835, (hookRoomMm * 2.835) / (0.64 * longest + 1.05)));
  // --u is 1% of the ticket's width, so one design scales to every size.
  // Every size a customer reads is max(12pt, ...): the 12pt floor.
  const css = `
    *{box-sizing:border-box;margin:0;padding:0}
    html{-webkit-print-color-adjust:exact;print-color-adjust:exact}
    body{font-family:Inter,"Segoe UI",system-ui,-apple-system,Roboto,"Helvetica Neue",Arial,sans-serif;color:#000;background:#888}
    @page{size:A4 ${f.sheet};margin:0}
    .noprint{padding:12px 16px;font-size:16px;background:#fff;border-bottom:1px solid #ccc;position:sticky;top:0;z-index:2}
    .noprint button{font-size:17px;padding:8px 18px;margin-left:8px}
    .sheet{width:${sw}mm;height:${sh}mm;position:relative;background:#fff;margin:8mm auto;display:grid;${isHook ? "padding:5mm;align-content:start;" : ""}grid-template-columns:repeat(${f.cols},${f.w}mm);grid-template-rows:repeat(${f.rows},${f.h}mm);page-break-after:always;overflow:hidden}
    .cell{width:${f.w}mm;height:${f.h}mm;padding:${pad}mm}
    .cuts{position:absolute;left:0;top:0;width:100%;height:100%;pointer-events:none}
    .cuts .cl{stroke:#888;stroke-width:.2;stroke-dasharray:1.5 1.2}.cuts .cm{stroke:#000;stroke-width:.35}
    .t{--u:${((f.w - pad * 2) / 100) * (f.layout === "wide" ? 0.5 : 1)}mm;--p:${primary};--pi:${inkOn(primary)};--a:${accent};--ai:${inkOn(accent)};--pt:${textOnWhite(primary)};
      width:100%;height:100%;display:grid;overflow:hidden;background:#fff;color:#000;--r:calc(var(--u)*4);border-radius:var(--r)}
    .t.tall{grid-template:auto auto 1fr auto auto auto/1fr}
    /* landscape: name and points on the left, price on the right */
    .t.wide{grid-template:auto auto 1fr auto auto/1.12fr 1fr}
    .wide .th,.wide .hd,.wide .xb,.wide .ft{grid-column:1/3}.wide .mid{grid-column:1;grid-row:3}.wide .buy{grid-column:2;grid-row:3;justify-content:center}
    .wide .now{font-size:calc(var(--u)*30)}.tighter.wide .now{font-size:calc(var(--u)*24)}
    .wide .ex,.wide .deal{margin-left:calc(var(--u)*3)}.wide .xb{margin-top:calc(var(--u)*3)}
    .block.wide .hd{padding-bottom:calc(var(--u)*3);border-bottom-right-radius:var(--r)}.block.wide .mid{border-radius:0 0 var(--r) 0}
    .plain.wide .pr{border-top:0}.plain.wide .buy{border-left:.6mm solid #000}
    .plain.wide .ex,.plain.wide .deal{margin-left:calc(var(--u)*4);margin-right:calc(var(--u)*4)}.plain.wide .xb{margin-top:calc(var(--u)*1)}
    /* seasonal theme band across the top */
    .th{--tb:${theme?.band ?? "#fff"};--ti:${inkOn(theme?.band ?? "#ffffff")};background:var(--tb);color:var(--ti);display:flex;align-items:center;justify-content:center;gap:calc(var(--u)*2);font-size:max(12pt,calc(var(--u)*3.6));font-weight:800;letter-spacing:.06em;text-transform:uppercase;line-height:1.1;text-align:center}
    .th:not(:empty){padding:calc(var(--u)*1.8) calc(var(--u)*5)}
    .th svg{height:1.3em;width:1.3em;flex:none}
    /* deal banner above the price */
    .deal{margin:calc(var(--u)*3) 0 0;border-radius:var(--r);background:${DEAL_RED};color:${inkOn(DEAL_RED)};text-align:center;font-weight:900;text-transform:uppercase;letter-spacing:.06em;font-size:max(14pt,calc(var(--u)*6.5));line-height:1.05;padding:calc(var(--u)*1.6) calc(var(--u)*4)}
    .plain .deal{margin-left:calc(var(--u)*5);margin-right:calc(var(--u)*5)}
    .tighter .deal{font-size:max(12pt,calc(var(--u)*4.5));padding-top:calc(var(--u)*1);padding-bottom:calc(var(--u)*1);margin-top:calc(var(--u)*2)}
    .tight .th:not(:empty){padding-top:calc(var(--u)*1);padding-bottom:calc(var(--u)*1)}
    .tighter .th{height:0;padding:0!important;overflow:hidden}
    .hd{display:flex;align-items:center;gap:calc(var(--u)*2.5);padding:calc(var(--u)*3) calc(var(--u)*5)}
    .logo{height:max(9mm,calc(var(--u)*9.5));width:auto;max-width:40%;object-fit:contain;flex:none;display:block}
    .bn{flex:1;min-width:0;display:flex;flex-direction:column;line-height:1.12}
    .bn b{font-size:max(13pt,calc(var(--u)*4.4));letter-spacing:-.02em}.bn i{font-style:normal;font-size:max(12pt,calc(var(--u)*3))}
    .flag{font-size:max(12pt,calc(var(--u)*3.2));font-weight:800;text-transform:uppercase;letter-spacing:.05em;padding:calc(var(--u)*1.2) calc(var(--u)*3);border-radius:99px;white-space:nowrap;background:var(--a);color:var(--ai)}
    .mid{min-height:0;min-width:0;overflow:hidden;padding:calc(var(--u)*4) calc(var(--u)*5)}
    .fit{font-size:calc(var(--u)*var(--f,1))}
    h1{font-size:max(16pt,7.4em);line-height:1.02;letter-spacing:-.03em;font-weight:800;text-wrap:balance}
    .specs{list-style:none;margin-top:3.2em;display:grid;grid-template-columns:1fr 1fr;gap:1.8em}
    .specs li{display:flex;align-items:flex-start;gap:.35em;line-height:1.14;min-width:0;font-size:max(12pt,4.1em)}
    .specs .tx{display:flex;flex-direction:column;min-width:0}
    .specs b{letter-spacing:-.015em}.specs span{font-size:max(12pt,.71em);margin-top:.12em}
    .ic{width:1.15em;height:1.15em;flex:none;margin-top:.02em;color:var(--ic)}
    .pc{font-size:max(12pt,3em);font-weight:600;margin-top:.7em;letter-spacing:.02em}
    .xb{margin:0 0 calc(var(--u)*3);border-radius:var(--r);padding:calc(var(--u)*2.4) calc(var(--u)*5);background:var(--a);color:var(--ai);font-size:max(12pt,calc(var(--u)*3.4));line-height:1.25}
    .xb b{text-transform:uppercase;letter-spacing:.04em}
    .buy{display:flex;flex-direction:column;justify-content:flex-end;min-width:0}
    .pr{padding:calc(var(--u)*3) calc(var(--u)*5)}
    .was{font-size:max(12pt,calc(var(--u)*4));display:flex;flex-wrap:wrap;gap:calc(var(--u)*2);align-items:center;margin-bottom:calc(var(--u)*1)}
    .was em{font-style:normal;font-weight:800;padding:calc(var(--u)*.5) calc(var(--u)*2);border-radius:calc(var(--u)*1);background:var(--p);color:var(--pi)}
    .now{font-size:calc(var(--u)*25);font-weight:900;line-height:.86;letter-spacing:-.05em;display:flex;align-items:flex-start;color:var(--pt)}
    .now sup{font-size:.42em;line-height:1;margin-top:.12em;letter-spacing:-.02em}.now .pp{margin-left:.04em}
    .now small{font-size:.32em;letter-spacing:-.02em;line-height:1.1}
    .vat{font-size:max(12pt,calc(var(--u)*3.3));font-weight:600;margin-top:calc(var(--u)*1.2)}
    .ex{margin:0 0 calc(var(--u)*3);padding:calc(var(--u)*2.6) calc(var(--u)*5);border-radius:var(--r);background:var(--a);color:var(--ai)}
    .ex h2{font-size:max(12pt,calc(var(--u)*3));text-transform:uppercase;letter-spacing:.08em;margin-bottom:calc(var(--u)*.6)}
    .ex .row{display:flex;align-items:center;gap:calc(var(--u)*2);padding:calc(var(--u)*1.4) 0}
    .ex .row+.row{border-top:.3mm solid currentColor}
    .ex span{flex:1;display:flex;flex-direction:column;line-height:1.16;min-width:0}
    .ex b{font-size:max(12pt,calc(var(--u)*3.8))}.ex i{font-style:normal;font-size:max(12pt,calc(var(--u)*3))}
    .ex em{font-style:normal;font-weight:900;font-size:max(14pt,calc(var(--u)*4.8));letter-spacing:-.02em;white-space:nowrap}
    .ft{display:flex;justify-content:space-between;align-items:center;gap:calc(var(--u)*3);padding:calc(var(--u)*2.2) calc(var(--u)*5);border-top:.3mm solid #000;font-size:max(12pt,calc(var(--u)*3));font-weight:600;line-height:1.25}
    .promise{flex:1;min-width:0}
    .bc{width:max(30mm,calc(var(--u)*26));flex:none;text-align:center;font-weight:400;font-size:7pt;line-height:1}
    .bc svg{width:100%;height:max(6mm,calc(var(--u)*5.5));display:block}.bc i{font-style:normal;display:block;margin-top:.5mm}
    /* small tickets show less rather than print smaller */
    .a6 .ex i,.a7 .ex i,.a7 .ex h2,.a7 .bn i,.a7 .promise,.a7 .pc,.a6 .hd:has(.flag) .bn i,.a7 .hd:has(.flag) .bn{display:none}
    .a7 .hd:has(.flag){justify-content:space-between}
    .a6 .flag,.a7 .flag{letter-spacing:0;padding-left:calc(var(--u)*2.2);padding-right:calc(var(--u)*2.2)}
    .a7 .ft{justify-content:flex-end;padding:calc(var(--u)*1.5) calc(var(--u)*4);border-top:0}
    .a7 .bc{width:26mm}.a7 .bc svg{height:4.5mm}
    .a7 .hd{padding:calc(var(--u)*2.5) calc(var(--u)*4)}.a7 .logo{height:7mm}
    .a7 .mid{padding:calc(var(--u)*3) calc(var(--u)*4)}.a7 .pr{padding:calc(var(--u)*2) calc(var(--u)*4)}
    .a7 .specs{gap:.8em 1.2em;margin-top:1.8em}
    .a7 .ex{margin:0 0 calc(var(--u)*2);padding:calc(var(--u)*1.2) calc(var(--u)*4)}
    .a7 .now{font-size:calc(var(--u)*27)}
    .a7.wide .ex{display:none} /* a landscape A7 is too small for add-ons as well as the facts */
    /* slatwall hook tag */
    .hk{--a:${accent};--ai:${inkOn(accent)};width:100%;height:100%;display:flex;flex-direction:column;overflow:hidden;background:#fff;color:#000;border-radius:${Math.min(3.5, f.h * 0.08).toFixed(1)}mm}
    .hn{background:var(--a);color:var(--ai);border-radius:0 0 ${Math.min(3.5, f.h * 0.08).toFixed(1)}mm ${Math.min(3.5, f.h * 0.08).toFixed(1)}mm;padding:1.2mm 2.5mm 1.5mm;text-align:right;line-height:1.08;flex:none}
    .hn span{font-size:max(12pt,${(f.h * 0.135).toFixed(2)}mm);font-weight:800;letter-spacing:-.01em;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:3;overflow:hidden}
    .hn i{font-style:normal;font-size:12pt;font-weight:500;display:${f.h >= 36 ? "block" : "none"};margin-left:${brand.logo && f.w >= HOOK_LOGO_MIN_W ? Math.min(13, f.h * 0.3).toFixed(1) : 0}mm;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin-top:.4mm}
    .hk.plain{border:.5mm solid #000}.hk.plain .hn{background:#fff;color:#000;border-bottom:.5mm solid #000}
    .hb{flex:1;min-height:0;container-type:size;display:flex;align-items:stretch;justify-content:space-between;gap:1.5mm;padding:0 2.5mm 1mm}
    .hl{display:${hookWide ? "flex" : "none"};flex-direction:column;justify-content:${brand.logo && f.w >= HOOK_LOGO_MIN_W ? "space-between" : "flex-end"};width:22mm;flex:none}
    .hlogo{height:${Math.min(11, f.h * 0.24).toFixed(1)}mm;width:auto;align-self:flex-start;margin-top:-${Math.min(4, f.h * 0.09).toFixed(1)}mm;background:#fff;border-radius:1.5mm;padding:.5mm}
    .hp{flex:1;font-size:min(${hookPricePt.toFixed(1)}pt,95cqh);font-weight:900;line-height:.9;letter-spacing:-.04em;display:flex;align-items:center;justify-content:flex-end;color:#000;white-space:nowrap}
    .hn .hdeal{float:left;margin:.4mm 1.5mm 0 0;background:#fff;color:${DEAL_RED}}
    .hdeal{font-style:normal;font-size:12pt;font-weight:800;text-transform:uppercase;letter-spacing:.03em;line-height:1.2;background:${DEAL_RED};color:${inkOn(DEAL_RED)};padding:.3mm 1.6mm;border-radius:1mm;white-space:nowrap}
    .hl .hdeal{align-self:flex-start;margin-top:1.5mm;max-width:100%;white-space:normal;line-height:1.1;padding:.6mm 1.6mm}
    .hp>span{line-height:.9}.hp sup{font-size:.45em;line-height:1;vertical-align:top;position:relative;top:.08em}.hp small{font-size:.6em}
    .hk .bc{width:22mm;text-align:center;font-size:6pt;line-height:1}
    .hk .bc svg{width:100%;height:${f.h < 30 ? 3.5 : 4.5}mm;display:block}.hk .bc i{font-style:normal;display:${f.h < 30 ? "none" : "block"}}
    /* making room for the facts, a step at a time (see FIT_SCRIPT) */
    .tight .specs .tx{flex-direction:row;flex-wrap:wrap;column-gap:.9em;align-items:baseline}.tight .specs span{margin-top:0}.tight .ic{width:.95em;height:.95em}.tight .specs{gap:1em 1.6em;margin-top:2em}
    .bare .specs span{display:none}
    .tighter.tall .now{font-size:calc(var(--u)*19)}.tighter .ex h2,.tighter .bn i,.tighter .xb{display:none}
    .tighter .pr{padding-top:calc(var(--u)*2);padding-bottom:calc(var(--u)*2)}.tighter .mid{padding-top:calc(var(--u)*2.5);padding-bottom:calc(var(--u)*2.5)}
    .tighter .ex{padding-top:calc(var(--u)*1.2);padding-bottom:calc(var(--u)*1.2);margin-bottom:calc(var(--u)*2)}
    .tightest .promise,.tightest .pc,.tightest .ic{display:none}.tightest .ft{justify-content:flex-end;padding-top:calc(var(--u)*1.2);padding-bottom:calc(var(--u)*1.2)}
    .tightest .specs{gap:.5em 1.4em;margin-top:1.4em}.tightest h1{font-size:max(14pt,7.4em)}
    #cut{display:block;margin-top:8px;color:#a00000;font-weight:700}#cut[hidden]{display:none}
    /* Colour block: main colour behind the name and points */
    .block .hd,.block .mid{background:var(--p);color:var(--pi)}
    .block .hd{padding-bottom:calc(var(--u)*1)}
    .block.tall .mid{border-radius:0 0 var(--r) var(--r)}
    .block{--ic:${contrast(accent, primary) >= 3 ? accent : inkOn(primary)}}
    .block .ft{border-top-color:#bbb}
    /* Plain: black on white with a black frame */
    .plain{border:.6mm solid #000}
    .plain .hd{border-bottom:.6mm solid #000}
    .plain .now{color:#000}.plain .was em{background:#000;color:#fff}
    .plain .specs{gap:1.2em}.plain .specs li{background:#eceff3;border-radius:.37em;padding:.37em .44em}
    .plain .pr{border-top:.6mm solid #000}
    .plain .ex,.plain .xb{background:#000;color:#fff;margin-left:calc(var(--u)*5);margin-right:calc(var(--u)*5);padding-left:calc(var(--u)*3.5);padding-right:calc(var(--u)*3.5)}
    .plain{--ic:var(--pt)}
    .plain .ft{border-top:.6mm solid #000}
    @media print{body{background:#fff}.noprint{display:none}.sheet{margin:0}}`;
  return `<!doctype html><html lang="en-GB"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Price tickets</title>
  <style>${css}</style></head><body>
  <div class="noprint">${esc(f.name)}${isHook ? ` ${f.w} x ${f.h} mm (${per} per sheet)` : ""} · ${list.length} ticket(s) on ${sheets.length} sheet(s) of A4. Print at 100% (not "fit to page")${f.sheet === "landscape" ? ", with the paper set to landscape" : ""}, with background graphics on.${per > 1 ? " To cut: line the guillotine blade up with the black marks at the edge of the sheet and cut along the dashed lines, the full-length cuts first." : ""}
  <button onclick="print()">Print</button><span id="cut" hidden></span></div>${sheets.join("")}<script>${FIT_SCRIPT}</script></body></html>`;
}
