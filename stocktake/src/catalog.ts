/**
 * Local catalogue: a cached copy of Syncro products plus Target product data, with the
 * barcode / part-code matching rules used by the scanner and the basket service.
 */
import { log } from "./log.js";
import fs from "node:fs";
import { type DB, now, tx, kvSet } from "./db.js";
import type { SyncroClient, SyncroProduct } from "./syncro.js";
import type { TargetClient, TargetProduct } from "./target.js";

/** Barcode match key: drops all whitespace (incl. non-breaking spaces seen in live data), case, and leading zeros. */
/**
 * What's actually printed on the label. Phone cameras and some USB scanners put a symbology
 * prefix in front of GS1 barcodes ("]C1" for GS1-128, "]E0", "]d2"...) and invisible separator
 * characters inside them. Neither is part of the barcode.
 */
export function cleanBarcode(s: string | null | undefined): string {
  return String(s ?? "")
    .replace(/[\x00-\x1f\x7f]/g, "")
    .trim()
    .replace(/^\][A-Za-z][0-9A-Za-z]/, "")
    .trim();
}

export function barcodeKey(s: string | null | undefined): string {
  const t = cleanBarcode(s)
    .replace(/[\s ​﻿]+/g, "")
    .toUpperCase();
  return /^\d+$/.test(t) ? t.replace(/^0+(?=\d)/, "") : t;
}

/** Part-code match key: letters and digits only, lower case. "Z890 UD-WIFI6E" -> "z890udwifi6e". */
export function codeKey(s: string | null | undefined): string {
  return String(s ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

export interface ProductRow {
  id: number;
  name: string;
  description: string;
  upc_raw: string;
  upc_key: string;
  price_cost: number | null;
  price_retail: number | null;
  maintain_stock: number;
  quantity: number;
  serialized: number;
  disabled: number;
  vendor_ids: string;
  skus: string;
  photo_url: string | null;
  physical_location: string;
  product_category: string | null;
}

export function upsertProduct(db: DB, p: SyncroProduct) {
  const photo = p.photos?.[0]?.thumbnail_url || p.photos?.[0]?.photo_url || null;
  const qty = p.location_quantities?.[0]?.quantity ?? p.quantity ?? 0;
  db.prepare(
    `INSERT INTO products (id, name, description, upc_raw, upc_key, price_cost, price_retail, maintain_stock, quantity, serialized,
       disabled, vendor_ids, skus, photo_url, physical_location, product_category, synced_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET name=excluded.name, description=excluded.description, upc_raw=excluded.upc_raw,
       upc_key=excluded.upc_key, price_cost=excluded.price_cost, price_retail=excluded.price_retail,
       maintain_stock=excluded.maintain_stock, quantity=excluded.quantity, serialized=excluded.serialized,
       disabled=excluded.disabled, vendor_ids=excluded.vendor_ids, skus=excluded.skus, photo_url=excluded.photo_url,
       physical_location=excluded.physical_location, product_category=excluded.product_category, synced_at=excluded.synced_at`,
  ).run(
    p.id,
    p.name ?? "",
    p.description ?? "",
    p.upc_code ?? "",
    barcodeKey(p.upc_code),
    p.price_cost ?? null,
    p.price_retail ?? null,
    p.maintain_stock ? 1 : 0,
    Number(qty) || 0,
    p.serialized ? 1 : 0,
    p.disabled ? 1 : 0,
    JSON.stringify(p.vendor_ids ?? []),
    JSON.stringify((p.product_skus ?? []).map((s) => ({ vendor_name: s.vendor_name ?? "", vendor_id: s.vendor_id ?? null, sku: s.sku }))),
    photo,
    p.physical_location ?? "",
    p.product_category ?? null,
    now(),
  );
}

/** Full refresh from Syncro (~1 minute for 3,500 products). Products deleted in Syncro drop out. */
export async function syncProducts(db: DB, syncro: SyncroClient): Promise<number> {
  const seen = new Set<number>();
  const started = now();
  for await (const page of syncro.allProducts()) {
    tx(db, () => page.forEach((p) => (upsertProduct(db, p), seen.add(p.id))));
  }
  // Products gone from Syncro drop out, but only when the refresh looks whole: if it came back with far fewer
  // products than before (a cut-off download), nothing is removed and the next refresh sorts it out.
  const before = (db.prepare("SELECT count(*) AS n FROM products").get() as { n: number }).n;
  if (seen.size > 0 && (seen.size >= before * 0.9 || before - seen.size <= 3)) db.prepare("DELETE FROM products WHERE synced_at < ?").run(started);
  else if (seen.size > 0) log.warn("products.sync_short", { seen: seen.size, before });
  kvSet(db, "products_synced_at", now());
  return seen.size;
}

/** Re-reads one product from Syncro so writes always start from live numbers. */
export async function refreshProduct(db: DB, syncro: SyncroClient, id: number): Promise<ProductRow> {
  upsertProduct(db, await syncro.getProduct(id));
  return getProduct(db, id)!;
}

export function getProduct(db: DB, id: number): ProductRow | undefined {
  return db.prepare("SELECT * FROM products WHERE id = ?").get(id) as ProductRow | undefined;
}

export function findByBarcode(db: DB, code: string): ProductRow[] {
  const key = barcodeKey(code);
  if (!key) return [];
  return db
    .prepare(
      `SELECT * FROM products WHERE upc_key = ?
       UNION SELECT p.* FROM products p JOIN barcode_aliases a ON a.product_id = p.id WHERE a.barcode_key = ?
       ORDER BY disabled, id`,
    )
    .all(key, key) as unknown as ProductRow[];
}

/** Name / description / part code / barcode / SKU search for the "No barcode" screen. */
export function searchProducts(db: DB, q: string, limit = 25): ProductRow[] {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 6);
  if (!words.length) return [];
  const conds = words.map(() => "(lower(name) LIKE ? OR lower(description) LIKE ? OR upc_key LIKE ? OR lower(skus) LIKE ?)").join(" AND ");
  const args = words.flatMap((w) => [`%${w}%`, `%${w}%`, `%${w.toUpperCase()}%`, `%${w}%`]);
  return db
    .prepare(`SELECT * FROM products WHERE disabled = 0 AND ${conds} ORDER BY (upc_key = '') DESC, length(name) LIMIT ${limit}`)
    .all(...args) as unknown as ProductRow[];
}

const STOP = new Set(["the", "and", "for", "with", "black", "white", "pack", "cable", "new", "usb", "of", "to", "in", "x"]);
const tokens = (s: string) => new Set(s.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 1 && !STOP.has(w)));

/**
 * Likely existing Syncro products for something about to be created. Matches on manufacturer
 * part code (the feed stores it as the product name), Target stock code (vendor SKU) and name words.
 */
export function duplicateCandidates(
  db: DB,
  f: { name?: string; description?: string; mpc?: string; stockcode?: string },
  limit = 5,
): (ProductRow & { reason: string })[] {
  const out = new Map<number, ProductRow & { reason: string }>();
  const all = db.prepare("SELECT * FROM products WHERE disabled = 0").all() as unknown as ProductRow[];
  const mpc = codeKey(f.mpc);
  const sc = codeKey(f.stockcode);
  for (const p of all) {
    if (mpc && mpc.length >= 4 && (codeKey(p.name) === mpc || codeKey(p.description).includes(mpc))) out.set(p.id, { ...p, reason: "Same part code" });
    else if (sc && codeKey(p.skus).includes(sc)) out.set(p.id, { ...p, reason: "Same Target code" });
  }
  const want = tokens(`${f.name ?? ""} ${f.description ?? ""}`);
  if (want.size >= 2) {
    const scored = all
      .filter((p) => !out.has(p.id))
      .map((p) => {
        const have = tokens(`${p.name} ${p.description}`);
        let hit = 0;
        want.forEach((w) => have.has(w) && hit++);
        return { p, score: hit / want.size };
      })
      .filter((x) => x.score >= 0.6)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
    scored.forEach((x) => out.set(x.p.id, { ...x.p, reason: "Similar name" }));
  }
  return [...out.values()].sort((a, b) => Number(a.upc_key !== "") - Number(b.upc_key !== "")).slice(0, limit);
}

// ---------------- Target data ----------------

export interface TargetRow {
  stockcode: string;
  manupartcode: string | null;
  ean: string | null;
  description: string | null;
  extendeddescription: string | null;
  manufacturer: string | null;
  category: string | null;
  image_url: string | null;
  stock: number | null;
  cost_ex_vat: number | null;
}

export function upsertTarget(db: DB, p: Partial<TargetProduct> & { stockcode: string; image_url?: string }) {
  db.prepare(
    `INSERT INTO target_products (stockcode, manupartcode, mpc_key, ean, ean_key, description, extendeddescription, manufacturer,
       category, image_url, stock, cost_ex_vat, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(stockcode) DO UPDATE SET
       manupartcode = coalesce(excluded.manupartcode, manupartcode), mpc_key = coalesce(excluded.mpc_key, mpc_key),
       ean = coalesce(excluded.ean, ean), ean_key = coalesce(excluded.ean_key, ean_key),
       description = coalesce(excluded.description, description),
       extendeddescription = coalesce(excluded.extendeddescription, extendeddescription),
       manufacturer = coalesce(excluded.manufacturer, manufacturer), category = coalesce(excluded.category, category),
       image_url = coalesce(excluded.image_url, image_url), stock = coalesce(excluded.stock, stock),
       cost_ex_vat = coalesce(excluded.cost_ex_vat, cost_ex_vat), updated_at = excluded.updated_at`,
  ).run(
    p.stockcode,
    p.manupartcode ?? null,
    p.manupartcode ? codeKey(p.manupartcode) : null,
    p.ean ?? null,
    p.ean ? barcodeKey(p.ean) : null,
    p.description ?? null,
    p.extendeddescription ?? null,
    p.manufacturer ?? null,
    p.category ?? null,
    p.image_url ?? p.largeimageurl ?? p.imageurl ?? null,
    p.stock ?? null,
    p.price || null,
    now(),
  );
}

/** Daily STOCKCHECKALL snapshot: every code with part code, stock and cost (no descriptions or EANs). */
export async function snapshotTarget(db: DB, target: TargetClient): Promise<number> {
  const all = await target.stockCheckAll();
  tx(db, () => all.forEach((p) => upsertTarget(db, p)));
  kvSet(db, "target_snapshot_at", now());
  return all.length;
}

/** Minimal CSV reader (quoted fields, commas or tabs). */
export function parseCsv(text: string): string[][] {
  const delim = (text.split("\n", 1)[0].match(/\t/g)?.length ?? 0) > (text.split("\n", 1)[0].match(/,/g)?.length ?? 0) ? "\t" : ",";
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') (field += '"'), i++;
      else if (c === '"') q = false;
      else field += c;
    } else if (c === '"') q = true;
    else if (c === delim) row.push(field), (field = "");
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field), rows.push(row), (row = []), (field = "");
    } else field += c;
  }
  if (field || row.length) row.push(field), rows.push(row);
  return rows.filter((r) => r.some((x) => x.trim()));
}

const FEED_COLUMNS: Record<string, string[]> = {
  stockcode: ["stockcode", "stock code", "productcode", "product code", "targetcode", "sku", "code"],
  manupartcode: ["manupartcode", "manufacturer part code", "mpn", "manufacturerpartnumber", "part number", "partcode", "mfr part"],
  ean: ["ean", "barcode", "upc", "ean13", "gtin"],
  description: ["description", "name", "title", "productname", "product name"],
  extendeddescription: ["extendeddescription", "extended description", "long description", "longdescription"],
  manufacturer: ["manufacturer", "brand", "vendor"],
  category: ["category", "categoryname"],
  image_url: ["largeimageurl", "imageurl", "image", "image url", "picture"],
  stock: ["stock", "qty", "quantity", "free stock"],
  price: ["price", "cost", "trade price", "tradeprice", "your price"],
};

/** Loads the feed project's Target product file, if TARGET_FEED_FILE points at one. Header names are matched loosely. */
export function loadFeedFile(db: DB, file: string): number {
  if (!file || !fs.existsSync(file)) return 0;
  const rows = parseCsv(fs.readFileSync(file, "utf8"));
  if (rows.length < 2) return 0;
  const head = rows[0].map((h) => h.trim().toLowerCase());
  const col: Record<string, number> = {};
  for (const [k, names] of Object.entries(FEED_COLUMNS)) {
    const i = head.findIndex((h) => names.includes(h));
    if (i >= 0) col[k] = i;
  }
  if (col.stockcode === undefined) throw new Error(`Feed file has no stock code column. Headers: ${head.join(", ")}`);
  const val = (r: string[], k: string) => (col[k] !== undefined ? (r[col[k]] ?? "").trim() || undefined : undefined);
  let n = 0;
  tx(db, () => {
    for (const r of rows.slice(1)) {
      const stockcode = val(r, "stockcode");
      if (!stockcode) continue;
      upsertTarget(db, {
        stockcode,
        manupartcode: val(r, "manupartcode"),
        ean: val(r, "ean"),
        description: val(r, "description"),
        extendeddescription: val(r, "extendeddescription"),
        manufacturer: val(r, "manufacturer"),
        category: val(r, "category"),
        image_url: val(r, "image_url"),
        stock: val(r, "stock") !== undefined ? Number(val(r, "stock")) || 0 : undefined,
        price: val(r, "price") !== undefined ? Number(String(val(r, "price")).replace(/[£,]/g, "")) || 0 : undefined,
      });
      n++;
    }
  });
  kvSet(db, "feed_loaded_at", now());
  return n;
}

/** Local Target lookup by EAN, manufacturer part code or Target stock code. */
export function findTargetLocal(db: DB, code: string): TargetRow | undefined {
  const b = barcodeKey(code);
  const c = codeKey(code);
  return (db.prepare("SELECT * FROM target_products WHERE ean_key = ? LIMIT 1").get(b) ??
    db.prepare("SELECT * FROM target_products WHERE upper(stockcode) = upper(?) LIMIT 1").get(code.trim()) ??
    (c.length >= 4 ? db.prepare("SELECT * FROM target_products WHERE mpc_key = ? LIMIT 1").get(c) : undefined)) as TargetRow | undefined;
}

/** STOCKSEARCH fallback, saving what comes back. Only an exact EAN / part code / stock code hit counts. */
export async function findTargetRemote(db: DB, target: TargetClient, code: string): Promise<TargetRow | undefined> {
  if (!target.configured) return undefined;
  const hits = await target.search(code.trim());
  const b = barcodeKey(code);
  const c = codeKey(code);
  const exact = hits.find(
    (h) => (h.ean && barcodeKey(h.ean) === b) || codeKey(h.manupartcode) === c || codeKey(h.stockcode) === c,
  );
  if (!exact) return undefined;
  upsertTarget(db, exact);
  return db.prepare("SELECT * FROM target_products WHERE stockcode = ?").get(exact.stockcode) as TargetRow | undefined;
}

export interface StockcodeMatch {
  stockcode: string | null;
  how: "sku" | "part code" | "ean" | "search" | "none";
  certain: boolean;
}

/**
 * Target stock code for a Syncro product:
 *  1. its Target vendor SKU (certain)
 *  2. the feed's convention: product name = manufacturer part code (certain if exactly one Target code matches)
 *  3. barcode = Target EAN (certain if one match)
 *  4. STOCKSEARCH by part code / barcode (flagged uncertain)
 */
export async function targetStockcodeFor(
  db: DB,
  target: TargetClient | null,
  p: ProductRow,
  targetVendorId: number,
): Promise<StockcodeMatch> {
  const skus = JSON.parse(p.skus || "[]") as { vendor_name: string; vendor_id: number | null; sku: string }[];
  const sku = skus.find((s) => s.vendor_id === targetVendorId || /target/i.test(s.vendor_name ?? ""));
  if (sku?.sku) return { stockcode: sku.sku.trim(), how: "sku", certain: true };
  const nameKey = codeKey(p.name);
  if (nameKey.length >= 4) {
    const rows = db.prepare("SELECT stockcode FROM target_products WHERE mpc_key = ?").all(nameKey) as { stockcode: string }[];
    if (rows.length === 1) return { stockcode: rows[0].stockcode, how: "part code", certain: true };
  }
  if (p.upc_key) {
    const rows = db.prepare("SELECT stockcode FROM target_products WHERE ean_key = ?").all(p.upc_key) as { stockcode: string }[];
    if (rows.length === 1) return { stockcode: rows[0].stockcode, how: "ean", certain: true };
  }
  if (target?.configured) {
    for (const term of [p.name, p.upc_raw].filter((t) => t && t.trim().length >= 4)) {
      try {
        const hit = await findTargetRemote(db, target, term);
        if (hit) return { stockcode: hit.stockcode, how: "search", certain: false };
      } catch {
        /* try the next term */
      }
    }
  }
  return { stockcode: null, how: "none", certain: false };
}
