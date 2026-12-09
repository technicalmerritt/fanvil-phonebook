/**
 * Stock take rules.
 *
 *  - The owner starts a session. It stays open across days and devices until he finishes it.
 *  - First save for a product in a session SETS its Syncro quantity to the count.
 *    Every later save for the same product in that session ADDS to it.
 *  - Nothing is written to Syncro except in response to a tap. Every write is logged with the
 *    old and new value so it can be undone.
 */
import type { Config } from "./config.js";
import { type DB, logChange, now, tx } from "./db.js";
import {
  barcodeKey,
  cleanBarcode,
  duplicateCandidates,
  findByBarcode,
  findTargetLocal,
  findTargetRemote,
  getProduct,
  refreshProduct,
  upsertProduct,
  type ProductRow,
  type TargetRow,
} from "./catalog.js";
import type { SyncroClient } from "./syncro.js";
import type { TargetClient } from "./target.js";
import type { BarcodeInfo, BarcodeProvider } from "./lookup.js";
import { suggestRetail } from "./pricing.js";
import { generatedCode } from "./labels.js";

export interface Deps {
  db: DB;
  cfg: Config;
  syncro: SyncroClient;
  target: TargetClient;
  barcode: BarcodeProvider | null;
}

/** Supplier key from SUPPLIERS, e.g. "target", "techpoint", "mobilesentrix", "other". */
export type Supplier = string;

export interface Session {
  id: number;
  name: string;
  status: string;
  started_at: string;
  finished_at: string | null;
  last_location: string;
}

// ---------------- sessions ----------------

export function openSession(db: DB): Session | undefined {
  return db.prepare("SELECT * FROM sessions WHERE status = 'open' ORDER BY id DESC LIMIT 1").get() as Session | undefined;
}

export function startSession(db: DB, name?: string): Session {
  const existing = openSession(db);
  if (existing) return existing;
  const label = name?.trim() || `Stock take ${new Date().toLocaleDateString("en-GB")}`;
  const r = db.prepare("INSERT INTO sessions (name, started_at) VALUES (?, ?)").run(label, now());
  return db.prepare("SELECT * FROM sessions WHERE id = ?").get(Number(r.lastInsertRowid)) as unknown as Session;
}

/** The area being counted right now ("iPhone drawer 3"). Shared by phone and PC, kept until changed. */
/** Supplier names typed in under "Other", most used first, for quick picking next time. */
export function otherSupplierNames(db: DB): string[] {
  return (db.prepare("SELECT name FROM other_suppliers GROUP BY lower(name) ORDER BY COUNT(*) DESC, max(at) DESC LIMIT 30").all() as { name: string }[]).map((r) => r.name);
}

export function setArea(db: DB, sessionId: number, area: string) {
  requireSession(db, sessionId);
  const a = area.trim().slice(0, 100);
  const areas = sessionAreas(db, sessionId);
  if (a && !areas.some((x) => x.toLowerCase() === a.toLowerCase())) areas.push(a);
  db.prepare("UPDATE sessions SET last_location = ?, areas = ? WHERE id = ?").run(a, JSON.stringify(areas), sessionId);
}

export function sessionAreas(db: DB, sessionId: number): string[] {
  const r = db.prepare("SELECT areas FROM sessions WHERE id = ?").get(sessionId) as { areas: string } | undefined;
  try {
    return JSON.parse(r?.areas || "[]");
  } catch {
    return [];
  }
}

export function finishSession(db: DB, id: number) {
  db.prepare("UPDATE sessions SET status = 'finished', finished_at = ? WHERE id = ?").run(now(), id);
}

function requireSession(db: DB, id: number): Session {
  const s = db.prepare("SELECT * FROM sessions WHERE id = ?").get(id) as Session | undefined;
  if (!s) throw new Error("Stock take session not found");
  if (s.status !== "open") throw new Error("That stock take has been finished. Start a new one.");
  return s;
}

export function sessionCount(db: DB, sessionId: number, productId: number) {
  return db.prepare("SELECT * FROM counts WHERE session_id = ? AND product_id = ?").get(sessionId, productId) as
    | { counted: number; qty_before: number; created_new: number }
    | undefined;
}

// ---------------- scanning ----------------

export interface ProductView {
  id: number;
  name: string;
  description: string;
  barcode: string;
  quantity: number;
  price_retail: number | null;
  price_cost: number | null;
  serialized: boolean;
  maintain_stock: boolean;
  disabled: boolean;
  photo_url: string | null;
  location: string;
  counted_this_session: number | null;
  extra_barcodes: number;
  reason?: string;
}

export function view(db: DB, p: ProductRow, sessionId?: number | null, reason?: string): ProductView {
  const c = sessionId ? sessionCount(db, sessionId, p.id) : undefined;
  return {
    id: p.id,
    name: p.name,
    description: p.description,
    barcode: p.upc_raw.trim(),
    quantity: p.quantity,
    price_retail: p.price_retail,
    price_cost: p.price_cost,
    serialized: Boolean(p.serialized),
    maintain_stock: Boolean(p.maintain_stock),
    disabled: Boolean(p.disabled),
    photo_url: p.photo_url,
    location: p.physical_location,
    counted_this_session: c ? c.counted : null,
    extra_barcodes: (db.prepare("SELECT COUNT(*) AS n FROM barcode_aliases WHERE product_id = ?").get(p.id) as { n: number }).n,
    ...(reason ? { reason } : {}),
  };
}

export interface Prefill {
  source: "target" | "barcodedb" | "photo" | "manual";
  name: string;
  description: string;
  long_description?: string;
  supplier: Supplier | null;
  cost: number | null;
  retail: number | null;
  image_url: string | null;
  target_stockcode?: string;
  target_stock?: number | null;
  mpc?: string;
  category?: string;
  provider?: string;
}

export type ScanResult =
  | { kind: "ignored"; barcode: string; reason: string }
  | { kind: "found"; barcode: string; product: ProductView }
  | { kind: "multiple"; barcode: string; products: ProductView[] }
  | { kind: "new"; barcode: string; prefill: Prefill; matches: ProductView[]; lookups: string[] };

function targetPrefill(t: TargetRow, cfg: Config): Prefill {
  // Same shape as the feed's products: name = manufacturer part code, description = Target's description.
  const desc = t.description ?? "";
  return {
    source: "target",
    name: t.manupartcode || desc.slice(0, 60) || t.stockcode,
    description: desc,
    long_description: t.extendeddescription ?? undefined,
    supplier: "target",
    cost: t.cost_ex_vat,
    retail: suggestRetail(t.cost_ex_vat, cfg.pricing),
    image_url: t.image_url,
    target_stockcode: t.stockcode,
    target_stock: t.stock,
    mpc: t.manupartcode ?? undefined,
    category: t.category ?? undefined,
  };
}

function barcodePrefill(b: BarcodeInfo): Prefill {
  const name = [b.brand && !b.name.toLowerCase().includes(b.brand.toLowerCase()) ? b.brand : "", b.name].filter(Boolean).join(" ");
  return {
    source: "barcodedb",
    name: name.slice(0, 60),
    description: b.description?.slice(0, 500) || name,
    supplier: null,
    cost: null,
    retail: null,
    image_url: b.imageUrl ?? null,
    mpc: b.mpn,
    category: b.category,
    provider: b.provider,
  };
}

export async function resolveScan(d: Deps, code: string, sessionId?: number | null): Promise<ScanResult> {
  const barcode = cleanBarcode(code);
  const key = barcodeKey(barcode);
  if (!key) throw new Error("Empty barcode");

  const ign = d.db.prepare("SELECT reason FROM ignored WHERE barcode_key = ?").get(key) as { reason: string } | undefined;
  if (ign) return { kind: "ignored", barcode, reason: ign.reason };

  let hits = findByBarcode(d.db, barcode);
  if (hits.length === 0 && d.syncro.configured) {
    // Maybe added in Syncro since the last sync: ask Syncro directly.
    try {
      const r = await d.syncro.request<{ products: any[] }>("GET", `/products?query=${encodeURIComponent(barcode)}`);
      for (const p of r.products ?? []) upsertProduct(d.db, p);
      hits = findByBarcode(d.db, barcode);
    } catch {
      /* offline or no permission: carry on with the cache */
    }
  }
  const enabled = hits.filter((h) => !h.disabled);
  const use = enabled.length ? enabled : hits;
  if (use.length === 1) {
    const fresh = d.syncro.configured ? await refreshProduct(d.db, d.syncro, use[0].id).catch(() => use[0]) : use[0];
    return { kind: "found", barcode, product: view(d.db, fresh, sessionId) };
  }
  if (use.length > 1) return { kind: "multiple", barcode, products: use.map((p) => view(d.db, p, sessionId)) };

  // Not in Syncro. Target data next, then a barcode database.
  const lookups: string[] = [];
  let prefill: Prefill | null = null;
  let t = findTargetLocal(d.db, barcode);
  if (!t && d.target.configured) {
    try {
      t = await findTargetRemote(d.db, d.target, barcode);
      lookups.push(t ? "Target: found" : "Target: no match");
    } catch (e) {
      lookups.push(`Target search failed: ${(e as Error).message}`);
    }
  }
  if (t) prefill = targetPrefill(t, d.cfg);

  if (!prefill && d.barcode) {
    try {
      const b = await d.barcode.lookup(barcode);
      lookups.push(`${d.barcode.name}: ${b ? "found" : "no match"}`);
      if (b) {
        prefill = barcodePrefill(b);
        // The barcode database often gives the part code, which Target does search on.
        if (b.mpn && d.target.configured) {
          const t2 = findTargetLocal(d.db, b.mpn) ?? (await findTargetRemote(d.db, d.target, b.mpn).catch(() => undefined));
          if (t2) {
            prefill = { ...targetPrefill(t2, d.cfg), image_url: t2.image_url ?? prefill.image_url };
            lookups.push("Target: found by part code");
          }
        }
      }
    } catch (e) {
      lookups.push(`${d.barcode.name} failed: ${(e as Error).message}`);
    }
  }
  prefill ??= { source: "manual", name: "", description: "", supplier: null, cost: null, retail: null, image_url: null };

  const matches = duplicateCandidates(d.db, {
    name: prefill.name,
    description: prefill.description,
    mpc: prefill.mpc,
    stockcode: prefill.target_stockcode,
  }).map((p) => view(d.db, p, sessionId, p.reason));
  return { kind: "new", barcode, prefill, matches, lookups };
}

// ---------------- saving counts ----------------

export interface SaveInput {
  sessionId: number;
  productId: number;
  qty: number; // counted this scan (before multiplier)
  multiplier?: number;
  location?: string; // the area being counted ("iPhone drawer 3")
  replaceLocation?: boolean; // product already has a different location: owner said yes, change it
  serials?: string[];
  key?: string; // made by the screen for each save; sent again unchanged when it retries the same save
  exact?: boolean; // correcting a miscount: qty is the right total for this stock take, not more to add
}

export interface SaveResult {
  product: ProductView;
  oldQty: number;
  newQty: number;
  mode: "set" | "add";
  changeIds: number[];
  warnings: string[];
}

/** The most one save may count. A barcode scanned into the count box is 8+ digits, so this stops it becoming a quantity. */
export const MAX_COUNT = 9999;
function checkCount(counted: number) {
  if (!Number.isFinite(counted) || counted < 0) throw new Error("Count must be 0 or more");
  if (counted > MAX_COUNT) throw new Error(`${counted.toLocaleString("en-GB")} is too many for one count (did a barcode go in the count box?). The most is ${MAX_COUNT.toLocaleString("en-GB")}.`);
}

/**
 * One change at a time per product. The phone and the PC can both save the same product in the same second;
 * without this the two saves read the same starting quantity and one count is lost.
 */
const queues = new Map<number, Promise<unknown>>();
export function oneAtATime<T>(productId: number, fn: () => Promise<T>): Promise<T> {
  const run = (queues.get(productId) ?? Promise.resolve()).catch(() => {}).then(fn);
  const tail = run.catch(() => {});
  queues.set(productId, tail);
  void tail.then(() => {
    if (queues.get(productId) === tail) queues.delete(productId);
  });
  return run;
}

/**
 * Saves the app has started but not finished, by the key the screen sent with them. If the write reached
 * Syncro but the reply was lost, the screen tries again with the same key: the count is then finished from
 * where it stopped rather than added a second time.
 */
const started = new Map<string, { oldQty: number; newQty: number; newCounted: number; mode: "set" | "add"; at: number }>();

export function saveCount(d: Deps, inp: SaveInput): Promise<SaveResult> {
  return oneAtATime(inp.productId, () => saveCountNow(d, inp));
}

async function saveCountNow(d: Deps, inp: SaveInput): Promise<SaveResult> {
  const session = requireSession(d.db, inp.sessionId);
  const mult = Math.max(1, Math.floor(inp.multiplier ?? 1));
  const serials = (inp.serials ?? []).map((s) => s.trim()).filter(Boolean);
  const counted = serials.length ? serials.length : Math.floor(inp.qty) * mult;
  checkCount(counted);
  const p = await refreshProduct(d.db, d.syncro, inp.productId);

  const prev = sessionCount(d.db, session.id, p.id);
  for (const [k, v] of started) if (Date.now() - v.at > 15 * 60_000) started.delete(k);
  const key = inp.key ? `${session.id}:${p.id}:${inp.key}` : "";
  const again = key ? started.get(key) : undefined;
  const mode: "set" | "add" = again?.mode ?? (prev ? "add" : "set");
  const oldQty = again?.oldQty ?? p.quantity;
  // Correcting a count already made: Syncro moves by the difference, so sales since the first count still stand.
  const fix = Boolean(inp.exact && prev && !serials.length);
  const newQty = again?.newQty ?? (fix ? Math.max(0, oldQty + counted - prev!.counted) : mode === "set" ? counted : oldQty + counted);
  const newCounted = again?.newCounted ?? (fix || mode === "set" ? counted : prev!.counted + counted);
  if (key) started.set(key, { oldQty, newQty, newCounted, mode, at: Date.now() });
  const warnings: string[] = [];
  const changeIds: number[] = [];

  if (p.serialized && serials.length) {
    for (const s of serials) {
      try {
        await d.syncro.addSerial(p.id, s, { price_cost: p.price_cost, price_retail: p.price_retail });
        changeIds.push(logChange(d.db, { session_id: session.id, product_id: p.id, kind: "serial", new_value: s }));
      } catch (e) {
        warnings.push(`Serial ${s} not added: ${(e as Error).message}`);
      }
    }
  }

  // Counting something means it's stock: switch Syncro's stock tracking on first, or the quantity won't hold.
  if (!p.maintain_stock) {
    upsertProduct(d.db, await d.syncro.updateProduct(p.id, { maintain_stock: true }));
    changeIds.push(logChange(d.db, { session_id: session.id, product_id: p.id, kind: "tracking", old_value: false, new_value: true }));
    warnings.push("Stock tracking was off for this product in Syncro. It's now switched on.");
  }

  // Serials may already have moved Syncro's count; only set the quantity if it isn't right yet.
  const afterSerials = serials.length ? await refreshProduct(d.db, d.syncro, p.id) : p;
  if (afterSerials.quantity !== newQty) {
    const updated = await d.syncro.setQuantity(p.id, newQty);
    upsertProduct(d.db, updated);
  }
  changeIds.push(
    logChange(d.db, {
      session_id: session.id,
      product_id: p.id,
      kind: "quantity",
      old_value: oldQty,
      new_value: newQty,
      note: JSON.stringify({ mode, counted_before: prev?.counted ?? null, counted_after: newCounted }),
    }),
  );

  tx(d.db, () => {
    if (prev) d.db.prepare("UPDATE counts SET counted = ?, updated_at = ? WHERE session_id = ? AND product_id = ?").run(newCounted, now(), session.id, p.id);
    else d.db.prepare("INSERT INTO counts (session_id, product_id, counted, qty_before, updated_at) VALUES (?, ?, ?, ?, ?)").run(session.id, p.id, newCounted, oldQty, now());
  });
  if (key) started.delete(key);

  const loc = inp.location?.trim();
  if (loc !== undefined) d.db.prepare("UPDATE sessions SET last_location = ? WHERE id = ?").run(loc ?? "", session.id);
  // Fill in the product's location from the area being counted. A location it already has is only changed if the owner said so.
  const had = (p.physical_location ?? "").trim();
  if (loc && loc.toLowerCase() !== had.toLowerCase() && (!had || inp.replaceLocation)) {
    try {
      const u = await d.syncro.updateProduct(p.id, { physical_location: loc });
      upsertProduct(d.db, u);
      changeIds.push(logChange(d.db, { session_id: session.id, product_id: p.id, kind: "location", old_value: p.physical_location, new_value: loc }));
    } catch (e) {
      warnings.push(`Shelf location not saved: ${(e as Error).message}`);
    }
  }

  return { product: view(d.db, getProduct(d.db, p.id)!, session.id), oldQty, newQty, mode, changeIds, warnings };
}

// ---------------- creating / linking products ----------------

export interface CreateInput {
  sessionId: number | null;
  barcode?: string; // blank for "No barcode" items
  name: string;
  description?: string;
  long_description?: string;
  supplier: Supplier;
  supplierName?: string; // who the supplier really is, when "Other" was picked
  cost: number | null;
  retail: number | null;
  qty: number;
  multiplier?: number;
  location?: string;
  image_url?: string | null;
  target_stockcode?: string;
  category?: string;
  serialized?: boolean;
  serials?: string[];
  condition?: string;
}

export function vendorIdFor(cfg: Config, s: Supplier): number | null {
  if (s === "target") return cfg.syncro.targetVendorId;
  return cfg.syncro.suppliers.find((x) => x.key === s)?.vendorId ?? null;
}

export async function createProduct(d: Deps, inp: CreateInput): Promise<SaveResult> {
  const name = inp.name.trim();
  if (!name) throw new Error("Give the product a name");
  if (inp.retail != null && !(inp.retail >= 0)) throw new Error("Retail price must be a number");
  if (inp.cost != null && !(inp.cost >= 0)) throw new Error("Cost must be a number");
  // No price yet is fine: it goes on the review screen's "Needs a price" list, to price in one go later.
  const retail = inp.retail ?? (inp.cost ? suggestRetail(inp.cost, d.cfg.pricing) : null);
  // check the count before anything is made in Syncro, so a bad count can't leave a product behind
  const serialCount = (inp.serials ?? []).filter((x) => x.trim()).length;
  checkCount(serialCount || Math.floor(inp.qty) * Math.max(1, Math.floor(inp.multiplier ?? 1)));
  if (inp.barcode && findByBarcode(d.db, inp.barcode).some((p) => !p.disabled)) {
    throw new Error("That barcode is already on a Syncro product. Scan it again to count it.");
  }
  const vendorId = vendorIdFor(d.cfg, inp.supplier);
  const supplierName = d.cfg.syncro.suppliers.find((x) => x.key === inp.supplier)?.name ?? inp.supplier;
  const fields: Record<string, unknown> = {
    name,
    description: (inp.description?.trim() || name).slice(0, 1000),
    upc_code: cleanBarcode(inp.barcode),
    price_cost: inp.cost != null ? Math.round(inp.cost * 100) / 100 : 0,
    price_retail: retail != null ? Math.round(retail * 100) / 100 : 0,
    maintain_stock: true,
    taxable: true, // shop's normal (default) VAT rate, same as the feed's products
    serialized: Boolean(inp.serialized),
    condition: inp.condition ?? "New",
    ...(inp.location ? { physical_location: inp.location } : {}),
    ...(inp.category ? { product_category: inp.category } : {}),
    ...(inp.long_description ? { long_description: inp.long_description } : {}),
    ...(vendorId ? { vendor_ids: [vendorId] } : {}),
  };
  const created = await d.syncro.createProduct(fields);
  upsertProduct(d.db, created);
  const warnings: string[] = [];
  if (retail == null) warnings.push("No price yet. It's on the Review screen under \"Needs a price\": don't sell it until it's priced.");
  const otherName = inp.supplier === "other" ? (inp.supplierName ?? "").trim().slice(0, 80) : "";
  if (otherName) d.db.prepare("INSERT OR REPLACE INTO other_suppliers (product_id, name, at) VALUES (?, ?, ?)").run(created.id, otherName, now());
  if (!vendorId && inp.supplier !== "other") warnings.push(`${supplierName} has no Syncro vendor id in SUPPLIERS, so the vendor was left blank.`);
  const changeIds = [logChange(d.db, { session_id: inp.sessionId, product_id: created.id, kind: "create", new_value: fields })];

  if (vendorId && inp.target_stockcode) {
    await d.syncro.addSku(created.id, vendorId, inp.target_stockcode).catch((e) => warnings.push(`Target code not stored as a vendor SKU: ${e.message}`));
  }
  if (inp.image_url) {
    await d.syncro.addImageUrl(created.id, inp.image_url).catch((e) => warnings.push(`Photo not attached: ${e.message}`));
  }
  const fresh = await refreshProduct(d.db, d.syncro, created.id);
  if (vendorId && !JSON.parse(fresh.vendor_ids || "[]").includes(vendorId)) {
    warnings.push("Syncro didn't take the vendor. Set it on the product in Syncro.");
  }

  // Count it (a brand new product: the count is its quantity).
  if (inp.sessionId) {
    const r = await saveCount(d, {
      sessionId: inp.sessionId,
      productId: created.id,
      qty: inp.qty,
      multiplier: inp.multiplier,
      location: inp.location,
      serials: inp.serials,
    });
    d.db.prepare("UPDATE counts SET created_new = 1 WHERE session_id = ? AND product_id = ?").run(inp.sessionId, created.id);
    return { ...r, changeIds: [...changeIds, ...r.changeIds], warnings: [...warnings, ...r.warnings] };
  }
  const q = Math.floor(inp.qty) * Math.max(1, Math.floor(inp.multiplier ?? 1));
  if (q > 0) upsertProduct(d.db, await d.syncro.setQuantity(created.id, q));
  return { product: view(d.db, getProduct(d.db, created.id)!, null), oldQty: 0, newQty: q, mode: "set", changeIds, warnings };
}

/** Put a barcode on an existing product (instead of creating a duplicate). */
export async function setBarcode(d: Deps, sessionId: number | null, productId: number, barcode: string): Promise<ProductView> {
  const p = await refreshProduct(d.db, d.syncro, productId);
  const clash = findByBarcode(d.db, barcode).filter((x) => x.id !== productId && !x.disabled);
  if (clash.length) throw new Error(`That barcode is already on "${clash[0].name}"`);
  barcode = cleanBarcode(barcode);
  const u = await d.syncro.updateProduct(productId, { upc_code: barcode });
  upsertProduct(d.db, u);
  logChange(d.db, { session_id: sessionId, product_id: productId, kind: "upc", old_value: p.upc_raw, new_value: barcode });
  return view(d.db, getProduct(d.db, productId)!, sessionId);
}

/**
 * Same part from another supplier (different box barcode): scan it to the same Syncro product.
 * Kept in this app, because Syncro holds one barcode per product.
 */
export function addAliasBarcode(d: Deps, sessionId: number | null, productId: number, barcode: string, supplier?: string): ProductView {
  const p = getProduct(d.db, productId);
  if (!p) throw new Error("Product not found");
  const clash = findByBarcode(d.db, barcode).filter((x) => x.id !== productId && !x.disabled);
  if (clash.length) throw new Error(`That barcode is already on "${clash[0].description || clash[0].name}"`);
  if (!p.upc_raw.trim()) throw new Error("This product has no barcode yet: link it as its main barcode instead");
  d.db
    .prepare("INSERT OR REPLACE INTO barcode_aliases (barcode_key, barcode, product_id, supplier, at) VALUES (?, ?, ?, ?, ?)")
    .run(barcodeKey(barcode), cleanBarcode(barcode), productId, supplier ?? null, now());
  logChange(d.db, { session_id: sessionId, product_id: productId, kind: "alias", new_value: cleanBarcode(barcode), note: supplier });
  return view(d.db, p, sessionId);
}

/** For items with no barcode: give the product a TM<id> code (only if it has none) so its label scans. */
export async function ensureLabelCode(d: Deps, sessionId: number | null, productId: number): Promise<string> {
  const p = await refreshProduct(d.db, d.syncro, productId);
  if (p.upc_raw.trim()) return p.upc_raw.trim();
  const code = generatedCode(productId);
  await setBarcode(d, sessionId, productId, code);
  return code;
}

/** Same barcode on several products: keep one, disable the rest and clear their barcode. */
export async function disableDuplicates(d: Deps, sessionId: number | null, keepId: number, disableIds: number[]) {
  const done: number[] = [];
  for (const id of disableIds.filter((x) => x !== keepId)) {
    const p = await refreshProduct(d.db, d.syncro, id);
    const u = await d.syncro.updateProduct(id, { disabled: true, upc_code: "" });
    upsertProduct(d.db, u);
    logChange(d.db, {
      session_id: sessionId,
      product_id: id,
      kind: "disable",
      old_value: { disabled: Boolean(p.disabled), upc_code: p.upc_raw },
      new_value: { disabled: true, upc_code: "" },
      note: `Duplicate of #${keepId}`,
    });
    done.push(id);
  }
  return done;
}

// ---------------- not stock ----------------

export function ignoreBarcode(db: DB, barcode: string, reason: string) {
  db.prepare("INSERT INTO ignored (barcode_key, barcode, reason, at) VALUES (?, ?, ?, ?) ON CONFLICT(barcode_key) DO UPDATE SET reason = excluded.reason").run(
    barcodeKey(barcode),
    barcode.trim(),
    reason || "Not stock",
    now(),
  );
}
export function unignoreBarcode(db: DB, barcode: string) {
  db.prepare("DELETE FROM ignored WHERE barcode_key = ?").run(barcodeKey(barcode));
}

// ---------------- undo ----------------

export async function undoChange(d: Deps, changeId: number): Promise<string> {
  const pid = (d.db.prepare("SELECT product_id FROM changes WHERE id = ?").get(changeId) as { product_id: number } | undefined)?.product_id;
  return pid ? oneAtATime(pid, () => undoChangeNow(d, changeId)) : undoChangeNow(d, changeId);
}

async function undoChangeNow(d: Deps, changeId: number): Promise<string> {
  const c = d.db.prepare("SELECT * FROM changes WHERE id = ?").get(changeId) as
    | { id: number; kind: string; product_id: number; session_id: number | null; old_value: string | null; new_value: string | null; note: string | null; undone_at: string | null }
    | undefined;
  if (!c) throw new Error("Change not found");
  if (c.undone_at) return "Already undone";
  const parse = (s: string | null) => {
    try {
      return s === null ? null : JSON.parse(s);
    } catch {
      return s;
    }
  };
  let msg: string;
  switch (c.kind) {
    case "quantity": {
      const old = Number(parse(c.old_value));
      // Only the newest count of a product can be undone, and only while Syncro still shows what that count left.
      // Otherwise putting the old number back would wipe out a later count or the sales made since.
      const later = d.db.prepare("SELECT id FROM changes WHERE product_id = ? AND kind = 'quantity' AND undone_at IS NULL AND id > ?").get(c.product_id, c.id);
      if (later) throw new Error("This product has been counted again since. Undo the newest count first.");
      const live = await refreshProduct(d.db, d.syncro, c.product_id);
      const left = Number(parse(c.new_value));
      if (live.quantity !== left) {
        throw new Error(`Syncro now shows ${live.quantity}, not the ${left} this count left, so stock has moved since (a sale or delivery). Not undone: count the product again instead.`);
      }
      upsertProduct(d.db, await d.syncro.setQuantity(c.product_id, old));
      const note = parse(c.note) as { counted_before: number | null } | null;
      if (c.session_id) {
        if (note?.counted_before == null) d.db.prepare("DELETE FROM counts WHERE session_id = ? AND product_id = ? AND created_new = 0").run(c.session_id, c.product_id);
        else d.db.prepare("UPDATE counts SET counted = ? WHERE session_id = ? AND product_id = ?").run(note.counted_before, c.session_id, c.product_id);
      }
      msg = `Quantity put back to ${old}`;
      break;
    }
    case "upc":
      upsertProduct(d.db, await d.syncro.updateProduct(c.product_id, { upc_code: String(parse(c.old_value) ?? "") }));
      msg = "Barcode put back";
      break;
    case "location":
      upsertProduct(d.db, await d.syncro.updateProduct(c.product_id, { physical_location: String(parse(c.old_value) ?? "") }));
      msg = "Shelf location put back";
      break;
    case "disable": {
      const old = parse(c.old_value) as { disabled: boolean; upc_code: string };
      upsertProduct(d.db, await d.syncro.updateProduct(c.product_id, { disabled: old.disabled, upc_code: old.upc_code }));
      msg = "Product re-enabled with its barcode";
      break;
    }
    case "tracking":
      upsertProduct(d.db, await d.syncro.updateProduct(c.product_id, { maintain_stock: Boolean(parse(c.old_value)) }));
      msg = "Stock tracking put back";
      break;
    case "price": {
      const old = parse(c.old_value) as { cost: number | null; retail: number | null };
      upsertProduct(d.db, await d.syncro.updateProduct(c.product_id, { price_cost: old.cost ?? 0, price_retail: old.retail ?? 0 }));
      msg = "Prices put back";
      break;
    }
    case "create":
      // Products with history can't be deleted safely; disable it instead.
      upsertProduct(d.db, await d.syncro.updateProduct(c.product_id, { disabled: true }));
      if (c.session_id) d.db.prepare("DELETE FROM counts WHERE session_id = ? AND product_id = ?").run(c.session_id, c.product_id);
      msg = "New product disabled in Syncro (delete it there if you want it gone)";
      break;
    case "alias":
      d.db.prepare("DELETE FROM barcode_aliases WHERE barcode_key = ?").run(barcodeKey(String(parse(c.new_value) ?? "")));
      msg = "Extra barcode removed";
      break;
    case "serial":
      throw new Error("Serials can't be removed from here. Remove it on the product in Syncro.");
    default:
      throw new Error(`Can't undo a ${c.kind} change from here`);
  }
  d.db.prepare("UPDATE changes SET undone_at = ? WHERE id = ?").run(now(), c.id);
  return msg;
}

// ---------------- review ----------------

/** Per area: how many products are counted and how many Syncro says are there but haven't been scanned yet. */
export function areaSummary(
  counted: { physical_location: string }[],
  unscanned: { physical_location: string }[],
  scope: { wholeShop: boolean; areas: Set<string> },
) {
  const m = new Map<string, { area: string; counted: number; remaining: number; inScope: boolean }>();
  const at = (loc: string) => {
    const area = (loc ?? "").trim();
    const k = area.toLowerCase();
    if (!m.has(k)) m.set(k, { area, counted: 0, remaining: 0, inScope: scope.wholeShop || scope.areas.has(k) });
    return m.get(k)!;
  };
  for (const c of counted) at(c.physical_location).counted++;
  for (const u of unscanned) at(u.physical_location).remaining++;
  return [...m.values()].sort((a, b) => Number(b.inScope) - Number(a.inScope) || (!a.area ? 1 : !b.area ? -1 : a.area.localeCompare(b.area, "en", { numeric: true })));
}

/**
 * The areas this stock take covers: every "Counting in" area chosen during it. Review only offers to zero products
 * in those, so a small stock take of one drawer never touches the rest of the shop. No areas chosen = the whole shop.
 */
export function sessionScope(db: DB, sessionId: number): { wholeShop: boolean; areas: Set<string> } {
  const areas = new Set(sessionAreas(db, sessionId).map((a) => a.trim().toLowerCase()));
  return { wholeShop: areas.size === 0, areas };
}

export function review(db: DB, sessionId: number) {
  const counted = db
    .prepare(
      `SELECT p.id, p.name, p.description, p.quantity, p.physical_location, c.counted, c.qty_before, c.created_new, c.updated_at
       FROM counts c JOIN products p ON p.id = c.product_id WHERE c.session_id = ? ORDER BY c.updated_at DESC`,
    )
    .all(sessionId) as { id: number; name: string; description: string; quantity: number; physical_location: string; counted: number; qty_before: number; created_new: number; updated_at: string }[];
  const scope = sessionScope(db, sessionId);
  const unscannedRows = (
    db
      .prepare(
        `SELECT id, name, description, quantity, physical_location FROM products
         WHERE disabled = 0 AND maintain_stock = 1 AND quantity > 0
           AND id NOT IN (SELECT product_id FROM counts WHERE session_id = ?)
         ORDER BY physical_location = '', physical_location COLLATE NOCASE, name`,
      )
      .all(sessionId) as { id: number; name: string; description: string; quantity: number; physical_location: string }[]
  ).map((p) => ({ ...p, in_scope: scope.wholeShop || scope.areas.has((p.physical_location ?? "").trim().toLowerCase()) }));
  // Areas this stock take covered come first; everything else is listed after, unticked.
  const unscanned = [...unscannedRows.filter((p) => p.in_scope), ...unscannedRows.filter((p) => !p.in_scope)];
  const changes = db
    .prepare(
      `SELECT ch.id, ch.at, ch.kind, ch.product_id, ch.old_value, ch.new_value, ch.undone_at, p.name
       FROM changes ch LEFT JOIN products p ON p.id = ch.product_id WHERE ch.session_id = ? ORDER BY ch.id DESC LIMIT 500`,
    )
    .all(sessionId);
  return {
    unpriced: unpriced(db, sessionId),
    wholeShop: scope.wholeShop,
    areas: areaSummary(counted, unscannedRows, scope),
    counted: counted.filter((c) => !c.created_new),
    created: counted.filter((c) => c.created_new),
    unscanned,
    changes,
  };
}

/** Past and current stock takes, newest first, with how much each one changed. */
export function listSessions(db: DB) {
  return db
    .prepare(
      `SELECT s.id, s.name, s.status, s.started_at, s.finished_at, count(c.product_id) AS products,
              coalesce(sum(c.counted), 0) AS units, coalesce(sum(CASE WHEN c.counted <> c.qty_before THEN 1 ELSE 0 END), 0) AS changed
       FROM sessions s LEFT JOIN counts c ON c.session_id = s.id GROUP BY s.id ORDER BY s.id DESC LIMIT 100`,
    )
    .all();
}

/**
 * One stock take as a spreadsheet (CSV): what Syncro had, what was counted, the difference and what that
 * difference is worth at cost. For the accountant, or to see where stock went missing.
 */
export function sessionCsv(db: DB, sessionId: number): string {
  const rows = db
    .prepare(
      `SELECT c.product_id, p.name, p.description, p.upc_raw, p.physical_location, c.qty_before, c.counted, c.created_new, p.price_cost, p.price_retail, c.updated_at
       FROM counts c LEFT JOIN products p ON p.id = c.product_id WHERE c.session_id = ? ORDER BY lower(coalesce(p.physical_location, '')), lower(coalesce(p.description, p.name, ''))`,
    )
    .all(sessionId) as any[];
  // a cell starting with = + - @ is a formula to a spreadsheet: put a ' in front so product names can't run one
  const cell = (v: unknown) => {
    let t = v === null || v === undefined ? "" : String(v);
    if (typeof v === "string" && /^[=+\-@]/.test(t)) t = `'${t}`;
    return /[",\r\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
  };
  const money = (n: number) => (Math.round(n * 100) / 100).toFixed(2);
  const out = [["Syncro ID", "Name", "Description", "Barcode", "Location", "New product", "In Syncro before", "Counted", "Difference", "Cost each", "Difference at cost", "Counted value at cost", "Retail each", "Last counted"]];
  let diffValue = 0, total = 0;
  for (const r of rows) {
    const diff = r.counted - r.qty_before;
    const cost = Number(r.price_cost) || 0;
    diffValue += diff * cost;
    total += r.counted * cost;
    out.push([r.product_id, r.name ?? "(no longer in Syncro)", r.description ?? "", r.upc_raw ? `${String(r.upc_raw).trim()}` : "", r.physical_location ?? "", r.created_new ? "yes" : "", r.qty_before, r.counted, diff, money(cost), money(diff * cost), money(r.counted * cost), money(Number(r.price_retail) || 0), r.updated_at]);
  }
  out.push([], ["", "Totals", "", "", "", "", "", "", "", "", money(diffValue), money(total)]);
  return "\ufeff" + out.map((line) => line.map(cell).join(",")).join("\r\n") + "\r\n";
}

/** Sets the ticked products to 0. Only ever called from the review screen's button. */
export async function zeroProducts(d: Deps, sessionId: number, ids: number[]) {
  requireSession(d.db, sessionId);
  const ok: number[] = [];
  const failed: { id: number; error: string }[] = [];
  const skipped: number[] = [];
  for (const id of [...new Set(ids)]) {
    try {
      await oneAtATime(id, async () => {
        // counted since the list was shown (on the phone, say): it is not "not found", so leave it alone
        if (sessionCount(d.db, sessionId, id)) {
          skipped.push(id);
          return;
        }
        const p = await refreshProduct(d.db, d.syncro, id);
        if (p.quantity !== 0) upsertProduct(d.db, await d.syncro.setQuantity(id, 0));
        logChange(d.db, { session_id: sessionId, product_id: id, kind: "quantity", old_value: p.quantity, new_value: 0, note: JSON.stringify({ mode: "zero", counted_before: null }) });
        d.db.prepare("INSERT INTO counts (session_id, product_id, counted, qty_before, updated_at) VALUES (?, ?, 0, ?, ?)").run(sessionId, id, p.quantity, now());
        ok.push(id);
      });
    } catch (e) {
      failed.push({ id, error: (e as Error).message });
    }
  }
  return { ok, failed, skipped };
}

// ---------------- pricing afterwards ----------------

/** Products counted or added in this stock take that have no cost or no retail price in Syncro. */
export function unpriced(db: DB, sessionId: number) {
  const rows = db
    .prepare(
      `SELECT p.id, p.name, p.description, p.upc_raw, p.price_cost, p.price_retail, p.vendor_ids, c.created_new, o.name AS other_supplier
       FROM counts c JOIN products p ON p.id = c.product_id LEFT JOIN other_suppliers o ON o.product_id = p.id
       WHERE c.session_id = ? AND p.disabled = 0
         AND (p.price_cost IS NULL OR p.price_cost <= 0 OR p.price_retail IS NULL OR p.price_retail <= 0)
       ORDER BY c.updated_at`,
    )
    .all(sessionId) as { id: number; name: string; description: string; upc_raw: string; price_cost: number | null; price_retail: number | null; vendor_ids: string; created_new: number; other_supplier: string | null }[];
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    description: r.description,
    barcode: r.upc_raw.trim(),
    cost: r.price_cost && r.price_cost > 0 ? r.price_cost : null,
    retail: r.price_retail && r.price_retail > 0 ? r.price_retail : null,
    vendor_ids: JSON.parse(r.vendor_ids || "[]") as number[],
    other_supplier: r.other_supplier ?? "",
    created_new: Boolean(r.created_new),
  }));
}

export interface PriceRow { id: number; name: string; oldCost: number | null; oldRetail: number | null; cost: number | null; retail: number | null; retailSuggested: boolean }

const MONEY = /^£?\s*(\d{1,6}(?:\.\d{1,2})?)$/;
const splitCells = (line: string): string[] => {
  if (line.includes("\t")) return line.split("\t").map((c) => c.trim());
  if (line.includes("|")) return line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
  return line.split(",").map((c) => c.trim());
};

/**
 * Reads a pasted table (from the Chrome side panel, a spreadsheet or typed by hand).
 * Each line needs the product's ID from the copied list, and a cost and/or retail price.
 * Columns are found from a header line ("Cost", "Retail"); without one, one price = cost, two = cost then retail.
 */
export function parsePriceTable(db: DB, cfg: Config, text: string): { rows: PriceRow[]; problems: string[] } {
  const rows: PriceRow[] = [];
  const problems: string[] = [];
  let costCol = -1;
  let retailCol = -1;
  let idCol = -1;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || /^[|\s:-]+$/.test(line)) continue; // blank or markdown separator
    const cells = splitCells(line);
    const lower = cells.map((c) => c.toLowerCase());
    // a header has column names and no prices ("Low Cost HDMI Cable | 4.99" is a product, not a header)
    if (lower.some((c) => /\bcost\b/.test(c) || /\bretail\b/.test(c) || c === "id") && !cells.some((c) => /^#?£?\s*\d+(\.\d{1,2})?$/.test(c))) {
      costCol = lower.findIndex((c) => /\bcost\b/.test(c));
      retailCol = lower.findIndex((c) => /\bretail\b|\bsell\b/.test(c));
      idCol = lower.findIndex((c) => c === "id" || c === "#");
      continue;
    }
    const idIdx = idCol >= 0 ? idCol : cells.findIndex((c) => /^#?\d{1,9}$/.test(c) && getProduct(db, Number(c.replace("#", ""))));
    const id = idIdx >= 0 ? Number(cells[idIdx]?.replace("#", "")) : NaN;
    const p = Number.isFinite(id) ? getProduct(db, id) : undefined;
    if (!p) {
      if (/\d/.test(line)) problems.push(`Couldn't match a product ID in: ${line.slice(0, 80)}`);
      continue;
    }
    const money = (i: number) => {
      const m = i >= 0 ? MONEY.exec(cells[i] ?? "") : null;
      return m ? Number(m[1]) : null;
    };
    let cost: number | null = null;
    let retail: number | null = null;
    if (costCol >= 0 || retailCol >= 0) {
      cost = money(costCol);
      retail = money(retailCol);
    } else {
      const found = cells.map((_, i) => i).filter((i) => i !== idIdx && cells[i] !== p.upc_raw.trim() && MONEY.test(cells[i]) && !/^\d{7,}$/.test(cells[i]));
      cost = found.length ? money(found[0]) : null;
      retail = found.length > 1 ? money(found[1]) : null;
    }
    if (cost == null && retail == null) {
      problems.push(`No price found for ${p.name}`);
      continue;
    }
    const oldCost = p.price_cost && p.price_cost > 0 ? p.price_cost : null;
    const oldRetail = p.price_retail && p.price_retail > 0 ? p.price_retail : null;
    let retailSuggested = false;
    if (retail == null && !oldRetail && cost != null) {
      retail = suggestRetail(cost, cfg.pricing);
      retailSuggested = retail != null;
    }
    // the shop's rule: a retail price already in Syncro is never lowered from here
    if (retail != null && oldRetail && retail < oldRetail) {
      problems.push(`${p.name}: Syncro's price £${oldRetail.toFixed(2)} is higher than £${retail.toFixed(2)}, so it stays at £${oldRetail.toFixed(2)}. Lower it in Syncro if you mean to.`);
      retail = oldRetail;
    }
    rows.push({ id: p.id, name: p.name, oldCost, oldRetail, cost: cost ?? oldCost, retail: retail ?? oldRetail, retailSuggested });
  }
  return { rows, problems };
}

/** Writes the checked prices to Syncro. Each product is one undoable change. */
export async function applyPrices(d: Deps, sessionId: number | null, rows: { id: number; cost: number | null; retail: number | null }[]) {
  const ok: number[] = [];
  const failed: { id: number; error: string }[] = [];
  const kept: { id: number; name: string; retail: number }[] = [];
  for (const r of rows) {
    try {
      const p = await refreshProduct(d.db, d.syncro, r.id);
      const fields: Record<string, number> = {};
      if (r.cost != null && r.cost >= 0) fields.price_cost = Math.round(r.cost * 100) / 100;
      if (r.retail != null && r.retail > 0) fields.price_retail = Math.round(r.retail * 100) / 100;
      // never lower a retail price that is already in Syncro (checked against the live price, not the preview's)
      if (fields.price_retail !== undefined && p.price_retail && fields.price_retail < p.price_retail) {
        kept.push({ id: r.id, name: p.name, retail: p.price_retail });
        delete fields.price_retail;
      }
      if (fields.price_cost === p.price_cost) delete fields.price_cost;
      if (fields.price_retail === p.price_retail) delete fields.price_retail;
      if (!Object.keys(fields).length) continue;
      upsertProduct(d.db, await d.syncro.updateProduct(r.id, fields));
      logChange(d.db, {
        session_id: sessionId,
        product_id: r.id,
        kind: "price",
        old_value: { cost: p.price_cost, retail: p.price_retail },
        new_value: { cost: fields.price_cost ?? p.price_cost, retail: fields.price_retail ?? p.price_retail },
      });
      ok.push(r.id);
    } catch (e) {
      failed.push({ id: r.id, error: (e as Error).message });
    }
  }
  return { ok, failed, kept };
}
