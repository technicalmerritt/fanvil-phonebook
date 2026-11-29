/**
 * Part 2: Syncro PO -> Target basket.
 *
 *  1. Owner makes a PO for Target (status open) and types BASKET in General Notes.
 *  2. Every few minutes: read its lines, map each product to a Target stock code, STOCKCHECK,
 *     then ORDER with orderaction CREATE (basket only - this service never submits).
 *  3. Write the basket reference and any warnings into the PO notes; BASKET becomes BASKET SENT.
 *  4. Email a short summary.
 *  5. When the PO is set to "ordered", ORDERSTATUS is checked a few times a day; when Target
 *     dispatches, the courier and tracking go into Delivery Tracking and the date into the notes.
 *
 * Fallback: import a Target order (placed on the website) into a new Syncro PO.
 */
import type { Config } from "./config.js";
import { type DB, logChange, now } from "./db.js";
import { codeKey, getProduct, refreshProduct, targetStockcodeFor, type ProductRow } from "./catalog.js";
import type { SyncroClient, SyncroPO, SyncroPOLine } from "./syncro.js";
import type { TargetClient } from "./target.js";
import { sendMail } from "./mail.js";
import { log } from "./log.js";

export interface BasketDeps {
  db: DB;
  cfg: Config;
  syncro: SyncroClient;
  target: TargetClient;
}

const ukTime = (d = new Date()) =>
  d.toLocaleString("en-GB", { timeZone: "Europe/London", day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" });

/** BASKET on its own (not already BASKET SENT / BASKET FAILED). */
export function wantsBasket(notes: string | null | undefined, keyword = "BASKET"): boolean {
  return new RegExp(`\\b${keyword}\\b(?!\\s+(SENT|FAILED))`, "i").test(notes ?? "");
}

export function markNotes(notes: string, keyword: string, replacement: string, append: string): string {
  const re = new RegExp(`\\b${keyword}\\b(?!\\s+(SENT|FAILED))`, "i");
  const base = re.test(notes) ? notes.replace(re, replacement) : `${notes}\n${replacement}`;
  return `${base.trimEnd()}\n${append}`.trim();
}

export interface PlannedLine {
  product_id: number;
  name: string;
  quantity: number;
  syncro_cost: number | null;
  stockcode: string | null;
  how: string;
  certain: boolean;
  target_stock?: number;
  target_cost?: number;
}

async function poLines(d: BasketDeps, po: SyncroPO): Promise<SyncroPOLine[]> {
  if (po.line_items?.length) return po.line_items;
  try {
    const r = await d.syncro.request<any>("GET", `/purchase_orders/${po.id}/line_items`);
    return (r.line_items ?? r.purchase_order_line_items ?? []).map((l: any) => ({ ...l, product_id: Number(l.product_id), quantity: Number(l.quantity) }));
  } catch {
    return [];
  }
}

/** Works out what would go in the basket. Read-only: safe to call for a preview. */
export async function planBasket(d: BasketDeps, po: SyncroPO) {
  const lines = await poLines(d, po);
  const planned: PlannedLine[] = [];
  const warnings: string[] = [];
  if (!lines.length) warnings.push("The PO has no line items (or they couldn't be read).");
  for (const l of lines) {
    let p: ProductRow | undefined = getProduct(d.db, l.product_id);
    try {
      p = await refreshProduct(d.db, d.syncro, l.product_id);
    } catch {
      /* use the cache */
    }
    if (!p) {
      warnings.push(`Product #${l.product_id} not found in Syncro: left out.`);
      continue;
    }
    const m = await targetStockcodeFor(d.db, d.target, p, d.cfg.syncro.targetVendorId);
    planned.push({
      product_id: p.id,
      name: p.description || p.name,
      quantity: Math.max(1, Math.round(l.quantity)),
      syncro_cost: l.cost != null && l.cost !== "" ? Number(l.cost) : p.price_cost,
      stockcode: m.stockcode,
      how: m.how,
      certain: m.certain,
    });
  }

  const codes = [...new Set(planned.filter((x) => x.stockcode).map((x) => x.stockcode!))];
  if (codes.length) {
    try {
      const live = await d.target.stockCheck(codes);
      const by = new Map(live.map((x) => [x.stockcode.toUpperCase(), x]));
      for (const l of planned) {
        const t = l.stockcode ? by.get(l.stockcode.toUpperCase()) : undefined;
        if (l.stockcode && !t) {
          warnings.push(`${l.name} (${l.stockcode}): Target didn't recognise this code.`);
          continue;
        }
        if (!t) continue;
        l.target_stock = t.stock;
        l.target_cost = t.price;
      }
    } catch (e) {
      warnings.push(`STOCKCHECK failed: ${(e as Error).message}. Stock and prices weren't checked.`);
    }
  }

  const pct = d.cfg.basket.priceWarnPercent;
  for (const l of planned) {
    if (!l.stockcode) warnings.push(`${l.name}: no Target code found. NOT added to the basket.`);
    else if (!l.certain) warnings.push(`${l.name}: matched to ${l.stockcode} by search. Check it's the right item.`);
    if (l.target_stock !== undefined && l.target_stock < l.quantity) {
      warnings.push(`${l.name}: ${l.target_stock === 0 ? "OUT OF STOCK" : `only ${l.target_stock} in stock`} at Target (want ${l.quantity}).`);
    }
    if (l.target_cost && l.syncro_cost && Math.abs(l.target_cost - l.syncro_cost) / l.syncro_cost > pct / 100) {
      warnings.push(`${l.name}: Target cost now £${l.target_cost.toFixed(2)} vs £${l.syncro_cost.toFixed(2)} on the PO.`);
    }
  }
  return { planned, warnings, toSend: planned.filter((l) => l.stockcode).map((l) => ({ stockcode: l.stockcode!, quantity: l.quantity })) };
}

export async function sendBasket(d: BasketDeps, poId: number) {
  const po = await d.syncro.getPurchaseOrder(poId);
  const { planned, warnings, toSend } = await planBasket(d, po);
  const kw = d.cfg.basket.keyword;
  const ref = String(po.number ?? po.id);
  const base = { po_id: po.id, po_number: po.number ?? null };

  if (!toSend.length) {
    const msg = "Nothing could be matched to a Target code, so no basket was made.";
    await finish(d, po, "failed", null, [msg, ...warnings], null, null);
    return { ok: false, ...base, warnings: [msg, ...warnings], planned };
  }
  let res;
  try {
    res = await d.target.createBasket(ref, toSend, d.cfg.basket.deliveryMethod || undefined);
  } catch (e) {
    const msg = `Target refused the basket: ${(e as Error).message}`;
    await finish(d, po, "failed", null, [msg, ...warnings], null, (e as any).raw ?? null);
    return { ok: false, ...base, warnings: [msg, ...warnings], planned };
  }
  if (!res.ok) {
    const msg = `Target replied ${res.result}`;
    await finish(d, po, "failed", null, [msg, ...warnings], res.request, res.raw);
    return { ok: false, ...base, warnings: [msg, ...warnings], planned };
  }
  if (!res.reference) warnings.push("Target accepted it but no basket reference was found in the reply (see the status page for the raw reply).");
  await finish(d, po, "sent", res.reference ?? null, warnings, res.request, res.raw, planned);
  return { ok: true, ...base, reference: res.reference, warnings, planned };
}

async function finish(
  d: BasketDeps,
  po: SyncroPO,
  state: "sent" | "failed",
  targetRef: string | null,
  warnings: string[],
  requestXml: string | null,
  responseXml: string | null,
  planned: PlannedLine[] = [],
) {
  const kw = d.cfg.basket.keyword;
  const when = ukTime();
  const head =
    state === "sent"
      ? `Target basket created ${when}${targetRef ? ` - ref ${targetRef}` : ""}. NOT submitted: log in to Target, check and place it, then set this PO to Ordered.`
      : `Target basket NOT created ${when}. Fix the problem and type ${kw} again to retry.`;
  const body = [head, ...warnings.map((w) => `- ${w}`)].join("\n");
  const notes = markNotes(po.general_notes ?? "", kw, state === "sent" ? `${kw} SENT` : `${kw} FAILED`, body);
  try {
    await d.syncro.updatePurchaseOrder(po.id, { general_notes: notes });
    logChange(d.db, { kind: "po_notes", old_value: po.general_notes, new_value: notes, note: `PO ${po.id}` });
  } catch (e) {
    log.error("basket.notes_failed", { po: po.id, error: (e as Error).message });
  }
  d.db
    .prepare(
      `INSERT INTO baskets (po_id, po_number, state, target_ref, sent_at, warnings, request_xml, response_xml)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(po_id) DO UPDATE SET state = excluded.state, target_ref = excluded.target_ref, sent_at = excluded.sent_at,
         warnings = excluded.warnings, request_xml = excluded.request_xml, response_xml = excluded.response_xml`,
    )
    .run(po.id, po.number ?? null, state, targetRef, now(), JSON.stringify(warnings), requestXml, responseXml);
  const lines = planned.map((l) => `  ${l.quantity} x ${l.name}${l.stockcode ? ` [${l.stockcode}]` : " [NOT MATCHED]"}`).join("\n");
  await sendMail(
    d.cfg.mail,
    state === "sent" ? `Target basket ready for PO ${po.number ?? po.id}` : `Target basket FAILED for PO ${po.number ?? po.id}`,
    `${head}\n\n${lines}\n\n${warnings.length ? `Warnings:\n${warnings.map((w) => `- ${w}`).join("\n")}` : "No warnings."}\n`,
  );
  log.info("basket.done", { po: po.id, state, warnings: warnings.length });
}

/** The poll: open Target POs with BASKET in the notes. */
export async function pollBaskets(d: BasketDeps) {
  if (!d.cfg.basket.enabled || !d.syncro.configured || !d.target.configured) return [];
  const pos = await d.syncro.listPurchaseOrders({ status: "open", vendor_id: d.cfg.syncro.targetVendorId });
  const out = [];
  for (const po of pos) {
    if (!wantsBasket(po.general_notes, d.cfg.basket.keyword)) continue;
    const done = d.db.prepare("SELECT state FROM baskets WHERE po_id = ?").get(po.id) as { state: string } | undefined;
    if (done?.state === "sent") continue; // already made; BASKET typed again by mistake
    out.push(await sendBasket(d, po.id));
  }
  return out;
}

// ---------------- dispatch tracking ----------------

/** The Target order number for a PO: "Target order: 123456" typed in the notes wins, else the basket reference. */
export function orderNumberFor(notes: string | null, basketRef: string | null): string | null {
  const m = /target\s+order(?:\s*(?:no|number|#))?\s*[:#]?\s*([A-Z0-9][A-Z0-9/-]{3,})/i.exec(notes ?? "");
  return m ? m[1] : basketRef;
}

export async function pollTracking(d: BasketDeps) {
  if (!d.cfg.basket.trackingEnabled || !d.syncro.configured || !d.target.configured) return [];
  const pos = await d.syncro.listPurchaseOrders({ status: "ordered", vendor_id: d.cfg.syncro.targetVendorId });
  const out: { po: number; status?: string; dispatched: boolean; error?: string }[] = [];
  for (const po of pos) {
    if (po.delivery_tracking?.trim()) continue; // already filled in
    const row = d.db.prepare("SELECT target_ref FROM baskets WHERE po_id = ?").get(po.id) as { target_ref: string | null } | undefined;
    const num = orderNumberFor(po.general_notes, row?.target_ref ?? null);
    if (!num) continue;
    try {
      const s = await d.target.orderStatus(num);
      d.db
        .prepare(
          `INSERT INTO baskets (po_id, po_number, state, target_ref, last_status, last_checked_at) VALUES (?, ?, 'sent', ?, ?, ?)
           ON CONFLICT(po_id) DO UPDATE SET last_status = excluded.last_status, last_checked_at = excluded.last_checked_at`,
        )
        .run(po.id, po.number ?? null, num, s.status ?? s.result, now());
      if (s.ok && s.dispatched) {
        const tracking = [s.courier, s.trackingNumber, s.trackingUrl].filter(Boolean).join(" ") || `Dispatched (${s.status ?? "see Target"})`;
        const notes = `${(po.general_notes ?? "").trimEnd()}\nDispatched by Target ${s.dispatchDate ?? ukTime()}${s.invoice ? ` - invoice ${s.invoice}` : ""}`.trim();
        await d.syncro.updatePurchaseOrder(po.id, { delivery_tracking: tracking, general_notes: notes });
        logChange(d.db, { kind: "po_tracking", old_value: po.delivery_tracking, new_value: tracking, note: `PO ${po.id}` });
        d.db.prepare("UPDATE baskets SET state = 'dispatched', dispatched_at = ? WHERE po_id = ?").run(now(), po.id);
        await sendMail(d.cfg.mail, `Target dispatched PO ${po.number ?? po.id}`, `${tracking}\n`);
      }
      out.push({ po: po.id, status: s.status, dispatched: s.dispatched });
    } catch (e) {
      out.push({ po: po.id, dispatched: false, error: (e as Error).message });
    }
  }
  return out;
}

// ---------------- fallback: Target order -> Syncro PO ----------------

/** Syncro product for a Target stock code: by vendor SKU, then by part code (= product name), then by EAN. */
export function productForStockcode(db: DB, stockcode: string): ProductRow | undefined {
  const sc = stockcode.trim().toUpperCase();
  const all = db.prepare("SELECT * FROM products WHERE disabled = 0 AND upper(skus) LIKE ?").all(`%${sc}%`) as unknown as ProductRow[];
  const bySku = all.find((p) => (JSON.parse(p.skus) as { sku: string }[]).some((s) => s.sku.trim().toUpperCase() === sc));
  if (bySku) return bySku;
  const t = db.prepare("SELECT mpc_key, ean_key FROM target_products WHERE upper(stockcode) = ?").get(sc) as { mpc_key: string | null; ean_key: string | null } | undefined;
  if (t?.mpc_key) {
    const rows = (db.prepare("SELECT * FROM products WHERE disabled = 0").all() as unknown as ProductRow[]).filter((p) => codeKey(p.name) === t.mpc_key);
    if (rows.length === 1) return rows[0];
  }
  if (t?.ean_key) {
    const r = db.prepare("SELECT * FROM products WHERE disabled = 0 AND upc_key = ?").all(t.ean_key) as unknown as ProductRow[];
    if (r.length === 1) return r[0];
  }
  return undefined;
}

/** Step 1 (read-only): what ORDERSTATUS says, and how its lines map to Syncro products. */
export async function previewImport(d: BasketDeps, orderNumber: string) {
  const s = await d.target.orderStatus(orderNumber.trim());
  const lines = s.lines.map((l) => {
    const p = productForStockcode(d.db, l.stockcode);
    return { ...l, product_id: p?.id ?? null, product_name: p ? p.description || p.name : null };
  });
  const message = !s.ok
    ? `Target replied: ${s.result}`
    : !s.lines.length
      ? "Target's ORDERSTATUS reply for this order has no item lines, so a PO can't be built from it automatically. Make the PO in Syncro by hand."
      : lines.some((l) => !l.product_id)
        ? "Some items aren't in Syncro yet. Scan them in with the stock take screen first, or they'll be left off the PO."
        : "All items matched.";
  return { status: s, lines, message };
}

/** Step 2 (after a tap): create the PO with the matched lines. */
export async function importOrder(d: BasketDeps, orderNumber: string) {
  const { status, lines } = await previewImport(d, orderNumber);
  const matched = lines.filter((l) => l.product_id);
  if (!matched.length) throw new Error("No lines matched Syncro products, so no PO was created.");
  const missed = lines.filter((l) => !l.product_id).map((l) => `- ${l.quantity} x ${l.stockcode} ${l.description ?? ""} (not in Syncro)`);
  const notes = [`Imported from Target order ${orderNumber} on ${ukTime()}`, `Target order: ${orderNumber}`, ...missed].join("\n");
  const { po, problems } = await d.syncro.createPurchaseOrder(
    { vendor_id: d.cfg.syncro.targetVendorId, general_notes: notes },
    matched.map((l) => ({ product_id: l.product_id!, quantity: l.quantity, cost: l.price ?? undefined })),
  );
  logChange(d.db, { kind: "po_create", new_value: { po: po.id, order: orderNumber, lines: matched.length } });
  const got = po.line_items?.length ?? null;
  if (got !== null && got < matched.length) problems.push(`Syncro shows ${got} of ${matched.length} lines on the new PO. Check it.`);
  return { po, status: status.status, problems, missed };
}
