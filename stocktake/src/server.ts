/**
 * Web server: the scanner page, its JSON API, label pages, and the background schedules.
 * Plain http on PORT (counter PC) and self-signed https on HTTPS_PORT (phones need https for the camera).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import https from "node:https";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { Hono, type Context } from "hono";
import { serve } from "@hono/node-server";
import { getCookie, setCookie } from "hono/cookie";
import cron from "node-cron";
import { generate } from "selfsigned";
import { loadConfig } from "./config.js";
import { openDb, kvGet } from "./db.js";
import { SyncroClient } from "./syncro.js";
import { TargetClient, maskXml } from "./target.js";
import { barcodeProvider, readBoxPhoto } from "./lookup.js";
import { duplicateCandidates, findTargetLocal, findTargetRemote, getProduct, loadFeedFile, refreshProduct, searchProducts, snapshotTarget, syncProducts } from "./catalog.js";
import * as st from "./stocktake.js";
import { labelPage, LABEL_FORMATS, type LabelFormat } from "./labels.js";
import { basketsOff, planBasket, pollBaskets, pollTracking, previewImport, importOrder, scrubStoredXml, sendBasket } from "./basket.js";
import { suggestRetail } from "./pricing.js";
import * as tk from "./tickets.js";
import { log } from "./log.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cfg = loadConfig();
const db = openDb(cfg.dbFile);
const syncro = new SyncroClient(cfg.syncro.subdomain, cfg.syncro.token);
const target = new TargetClient(cfg.target.account, cfg.target.securityCode, cfg.target.url);
const deps: st.Deps = { db, cfg, syncro, target, barcode: barcodeProvider(cfg.barcode) };
scrubStoredXml(db);

const app = new Hono();

// ---------------- optional password ----------------
const authToken = cfg.appPassword ? crypto.createHash("sha256").update(`tm-stocktake:${cfg.appPassword}`).digest("hex") : "";
app.use("*", async (c, next) => {
  if (!cfg.appPassword || c.req.path === "/healthz" || c.req.path === "/login" || /^\/(manifest\.webmanifest|icon(-\d+)?\.(svg|png))$/.test(c.req.path)) return next();
  if (getCookie(c, "tmst") === authToken) return next();
  if (c.req.path.startsWith("/api/")) return c.json({ error: "Log in first" }, 401);
  return c.redirect("/login");
});
// A page on another website must not be able to make this app change anything (the app trusts the shop's own network).
app.use("/api/*", async (c, next) => {
  if (c.req.method === "GET" || c.req.method === "HEAD") return next();
  const origin = c.req.header("origin");
  const host = c.req.header("host");
  let foreign = c.req.header("sec-fetch-site") === "cross-site";
  if (origin && host) {
    try {
      foreign ||= new URL(origin).host !== host;
    } catch {
      foreign = true;
    }
  }
  if (foreign) return c.json({ error: "Open the stock take app itself to do that." }, 403);
  return next();
});
app.get("/login", (c) =>
  c.html(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>Stock take</title>
  <body style="font-family:system-ui;max-width:360px;margin:15vh auto;padding:16px">
  <form method="post"><h2>Stock take</h2><input name="p" type="password" placeholder="Password" autofocus style="font-size:20px;width:100%;padding:10px">
  <button style="font-size:20px;margin-top:12px;width:100%;padding:10px">Log in</button></form></body>`),
);
app.post("/login", async (c) => {
  const body = await c.req.parseBody();
  if (String(body.p ?? "") !== cfg.appPassword) return c.redirect("/login");
  setCookie(c, "tmst", authToken, { httpOnly: true, sameSite: "Lax", maxAge: 60 * 60 * 24 * 365, path: "/" });
  return c.redirect("/");
});

// ---------------- static ----------------
const file = (p: string, type: string) => (c: Context) => c.body(fs.readFileSync(p), 200, { "Content-Type": type, "Cache-Control": "no-cache" });
app.get("/healthz", (c) => c.text("ok"));
app.get("/", file(path.join(ROOT, "public/index.html"), "text/html; charset=utf-8"));
app.get("/app.js", file(path.join(ROOT, "public/app.js"), "text/javascript; charset=utf-8"));
app.get("/app.css", file(path.join(ROOT, "public/app.css"), "text/css; charset=utf-8"));
for (const [url, type] of [["manifest.webmanifest", "application/manifest+json"], ["icon.svg", "image/svg+xml"], ["icon-180.png", "image/png"], ["icon-192.png", "image/png"], ["icon-512.png", "image/png"]] as const) {
  app.get(`/${url}`, file(path.join(ROOT, "public", url), type));
}
app.get("/tickets", file(path.join(ROOT, "public/tickets.html"), "text/html; charset=utf-8"));
app.get("/tickets.js", file(path.join(ROOT, "public/tickets.js"), "text/javascript; charset=utf-8"));
app.get("/vendor/html5-qrcode.min.js", file(path.join(ROOT, "node_modules/html5-qrcode/html5-qrcode.min.js"), "text/javascript"));

// ---------------- helpers ----------------
type Handler = (c: Context) => Promise<unknown> | unknown;
/** Turns the errors an owner is likely to meet into plain English. The log keeps the original. */
function plainError(e: Error): string {
  const m = e.message;
  if (/HTTP 401|HTTP 403/.test(m) && /syncro/i.test(m)) return "Syncro refused the key. Check SYNCRO_API_TOKEN is right and has permission for products and purchase orders. Nothing was saved.";
  if (/HTTP 429/.test(m)) return "Syncro is busy. Wait a minute and try again.";
  if (/HTTP 5\d\d/.test(m) && /syncro/i.test(m)) return "Syncro is having trouble at the moment. Wait a minute and try again.";
  if (/UNIQUE constraint/.test(m)) return "That was already saved a moment ago. Refresh the page to see it.";
  return m;
}
const api = (fn: Handler) => async (c: Context) => {
  try {
    return c.json((await fn(c)) ?? { ok: true });
  } catch (e) {
    log.warn("api.error", { path: c.req.path, error: (e as Error).message });
    return c.json({ error: plainError(e as Error) }, 400);
  }
};
const body = async (c: Context) => ((await c.req.json().catch(() => ({}))) as Record<string, any>);
const sessionId = () => {
  const s = st.openSession(db);
  if (!s) throw new Error("Start a stock take first");
  return s.id;
};
const n = (v: unknown) => (v === "" || v === null || v === undefined ? null : Number(v));

// ---------------- state ----------------
app.get(
  "/api/state",
  api(() => {
    const s = st.openSession(db);
    const recent = s
      ? db
          .prepare(
            `SELECT c.product_id AS id, p.name, p.description, p.physical_location AS location, c.counted, c.created_new, c.updated_at
             FROM counts c JOIN products p ON p.id = c.product_id WHERE c.session_id = ? ORDER BY c.updated_at DESC LIMIT 40`,
          )
          .all(s.id)
      : [];
    const totals = s ? (db.prepare("SELECT COUNT(*) AS items, COALESCE(SUM(counted),0) AS units FROM counts WHERE session_id = ?").get(s.id) as any) : null;
    return {
      session: s ?? null,
      totals,
      recent,
      suppliers: cfg.syncro.suppliers.map(({ key, name, vendorId }) => ({ key, name, vendorId })),
      otherSuppliers: st.otherSupplierNames(db),
      features: {
        syncro: syncro.configured,
        target: target.configured,
        barcode: deps.barcode?.name ?? null,
        ai: Boolean(cfg.ai.apiKey),
      },
      productsSyncedAt: kvGet(db, "products_synced_at"),
      productCount: (db.prepare("SELECT COUNT(*) AS n FROM products").get() as any).n,
      httpsPort: cfg.httpsPort,
      labelFormats: Object.entries(LABEL_FORMATS).map(([k, v]) => ({ key: k, name: v.name })),
    };
  }),
);

app.post("/api/session/start", api(async (c) => st.startSession(db, (await body(c)).name)));
app.post("/api/session/finish", api(() => (st.finishSession(db, sessionId()), { ok: true })));
app.get("/api/sessions", api(() => st.listSessions(db)));
app.get("/session/:id/stock-take.csv", (c) => {
  const id = Number(c.req.param("id"));
  if (!db.prepare("SELECT id FROM sessions WHERE id = ?").get(id)) return c.text("No such stock take", 404);
  return c.body(st.sessionCsv(db, id), 200, { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="stock-take-${id}.csv"` });
});

// ---------------- scanning ----------------
app.post("/api/scan", api(async (c) => st.resolveScan(deps, String((await body(c)).code ?? ""), st.openSession(db)?.id)));
app.get("/api/search", api((c) => searchProducts(db, c.req.query("q") ?? "").map((p) => st.view(db, p, st.openSession(db)?.id))));
app.get("/api/product/:id", api((c) => {
  const p = getProduct(db, Number(c.req.param("id")));
  if (!p) throw new Error("Not found");
  return st.view(db, p, st.openSession(db)?.id);
}));

app.post(
  "/api/session/area",
  api(async (c) => {
    const b = await body(c);
    st.setArea(db, sessionId(), String(b.area ?? ""));
    return { ok: true };
  }),
);

app.post(
  "/api/save",
  api(async (c) => {
    const b = await body(c);
    return st.saveCount(deps, {
      sessionId: sessionId(),
      productId: Number(b.productId),
      qty: Number(b.qty ?? 1),
      multiplier: Number(b.multiplier ?? 1),
      location: typeof b.location === "string" ? b.location : undefined,
      replaceLocation: b.replaceLocation === true,
      serials: Array.isArray(b.serials) ? b.serials.map(String) : undefined,
      key: typeof b.key === "string" ? b.key.slice(0, 64) : undefined,
      exact: b.exact === true,
    });
  }),
);

app.post(
  "/api/create",
  api(async (c) => {
    const b = await body(c);
    return st.createProduct(deps, {
      sessionId: st.openSession(db)?.id ?? null,
      barcode: b.barcode ? String(b.barcode) : undefined,
      name: String(b.name ?? ""),
      description: b.description ? String(b.description) : undefined,
      long_description: b.long_description ? String(b.long_description) : undefined,
      supplier: String(b.supplier ?? "other"),
      supplierName: b.supplierName ? String(b.supplierName) : undefined,
      cost: n(b.cost),
      retail: n(b.retail),
      qty: Number(b.qty ?? 1),
      multiplier: Number(b.multiplier ?? 1),
      location: b.location ? String(b.location) : undefined,
      image_url: b.image_url ? String(b.image_url) : null,
      target_stockcode: b.target_stockcode ? String(b.target_stockcode) : undefined,
      category: b.category ? String(b.category) : undefined,
      serialized: Boolean(b.serialized),
      serials: Array.isArray(b.serials) ? b.serials.map(String) : undefined,
      condition: b.condition ? String(b.condition) : undefined,
    });
  }),
);

app.post("/api/duplicates-check", api(async (c) => {
  const b = await body(c);
  return duplicateCandidates(db, { name: b.name, description: b.description, mpc: b.mpc, stockcode: b.stockcode }).map((p) => st.view(db, p, st.openSession(db)?.id, p.reason));
}));
app.post("/api/link", api(async (c) => {
  const b = await body(c);
  if (!String(b.barcode ?? "").trim()) throw new Error("No barcode to add");
  return st.setBarcode(deps, st.openSession(db)?.id ?? null, Number(b.productId), String(b.barcode));
}));
app.post("/api/alias", api(async (c) => {
  const b = await body(c);
  return st.addAliasBarcode(deps, st.openSession(db)?.id ?? null, Number(b.productId), String(b.barcode ?? ""), b.supplier ? String(b.supplier) : undefined);
}));
app.post("/api/disable-duplicates", api(async (c) => {
  const b = await body(c);
  return { disabled: await st.disableDuplicates(deps, st.openSession(db)?.id ?? null, Number(b.keepId), (b.disableIds ?? []).map(Number)) };
}));
app.post("/api/ignore", api(async (c) => {
  const b = await body(c);
  st.ignoreBarcode(db, String(b.barcode ?? ""), String(b.reason ?? "Not stock"));
}));
app.post("/api/unignore", api(async (c) => st.unignoreBarcode(db, String((await body(c)).barcode ?? ""))));
app.post("/api/undo", api(async (c) => ({ message: await st.undoChange(deps, Number((await body(c)).changeId)) })));
app.post("/api/price", api(async (c) => ({ retail: suggestRetail(n((await body(c)).cost), cfg.pricing) })));

/** Box photo -> AI reads it -> try Target by part code -> duplicate check. */
app.post(
  "/api/photo",
  api(async (c) => {
    const form = await c.req.parseBody();
    const f = form.photo as File | undefined;
    if (!f || typeof f === "string") throw new Error("No photo received");
    if (f.size > 8 * 1024 * 1024) throw new Error("Photo too large (8MB max)");
    const buf = Buffer.from(await f.arrayBuffer());
    const read = await readBoxPhoto(cfg.ai, { base64: buf.toString("base64"), mediaType: f.type || "image/jpeg" });
    let targetHit = null;
    for (const term of [read.part_code, read.barcode_digits].filter((x) => x && x.length >= 4)) {
      targetHit = findTargetLocal(db, term) ?? (target.configured ? await findTargetRemote(db, target, term).catch(() => undefined) : undefined) ?? null;
      if (targetHit) break;
    }
    const matches = duplicateCandidates(db, { name: read.syncro_name, description: read.description, mpc: read.part_code, stockcode: targetHit?.stockcode })
      .map((p) => st.view(db, p, st.openSession(db)?.id, p.reason));
    return {
      read,
      target: targetHit
        ? { ...targetHit, suggested_retail: suggestRetail(targetHit.cost_ex_vat, cfg.pricing) }
        : null,
      matches,
    };
  }),
);

// ---------------- labels ----------------
app.post("/api/label-code", api(async (c) => ({ code: await st.ensureLabelCode(deps, st.openSession(db)?.id ?? null, Number((await body(c)).productId)) })));
app.get("/labels", (c) => {
  const ids = (c.req.query("ids") ?? "").split(",").map(Number).filter(Boolean);
  const items = ids
    .map((id) => getProduct(db, id))
    .filter((p): p is NonNullable<typeof p> => Boolean(p && p.upc_raw.trim()))
    .map((p) => ({ code: p.upc_raw.trim(), name: p.description && p.description.length < 60 ? p.description : p.name, price: p.price_retail }));
  if (!items.length) return c.text("No products with a barcode to print", 400);
  const fmt = (c.req.query("format") ?? "62x29") as LabelFormat;
  return c.html(labelPage(items, fmt in LABEL_FORMATS ? fmt : "62x29", { copies: Number(c.req.query("copies") ?? 1), skip: Number(c.req.query("skip") ?? 0) }));
});

// ---------------- price tickets ----------------
const ticketState = () => ({
  tickets: tk.listTickets(db),
  brand: tk.getBrand(db),
  addons: tk.getAddOns(db).map((a) => ({ ...a, price: getProduct(db, a.id)?.price_retail ?? null, missing: !getProduct(db, a.id) })),
  sizes: Object.entries(tk.TICKET_SIZES).map(([key, v]) => ({ key, name: v.name })),
  styles: Object.entries(tk.TICKET_STYLES).map(([key, name]) => ({ key, name })),
  ai: Boolean(cfg.ai.apiKey),
  themes: Object.entries(tk.THEMES).map(([key, t]) => ({ key, name: t.name, text: t.text })),
  themeOn: Boolean(tk.activeTheme(tk.getBrand(db))),
  deals: tk.DEAL_PRESETS,
});
app.get("/api/tickets", api(() => ticketState()));
app.post("/api/tickets/add", api(async (c) => {
  const id = Number((await body(c)).productId);
  if (!tk.getTicket(db, id)) {
    // Read the product fresh so the ticket starts from today's price and wording.
    const live = syncro.configured ? await syncro.getProduct(id).catch(() => undefined) : undefined;
    if (live) await refreshProduct(db, syncro, id).catch(() => undefined);
    const p = getProduct(db, id);
    if (!p) throw new Error("Product not found. Reload products from Syncro and try again.");
    tk.saveTicket(db, id, {}, tk.draftTicket(db, p, live));
  }
  return ticketState();
}));
app.post("/api/tickets/save", api(async (c) => {
  const b = await body(c);
  tk.saveTicket(db, Number(b.productId), b.data ?? {});
  return ticketState();
}));
app.post("/api/tickets/banner", api(async (c) => {
  // Puts a deal banner on (or takes it off) every ticked ticket at once.
  const b = await body(c);
  for (const id of (b.ids ?? []).map(Number)) if (tk.getTicket(db, id)) tk.saveTicket(db, id, { banner: String(b.banner ?? "") });
  return ticketState();
}));
app.post("/api/tickets/remove", api(async (c) => (tk.removeTicket(db, Number((await body(c)).productId)), ticketState())));
app.post("/api/tickets/brand", api(async (c) => (tk.saveBrand(db, await body(c)), ticketState())));
app.post("/api/tickets/addons", api(async (c) => (tk.saveAddOns(db, (await body(c)).addons), ticketState())));
app.get("/api/tickets/areas", api(async () => ({ areas: tk.listAreas(db), kinds: tk.AREA_KINDS })));
app.post("/api/tickets/area/kind", api(async (c) => {
  const b = await body(c);
  tk.saveAreaKind(db, String(b.area ?? ""), String(b.kind ?? ""));
  return { areas: tk.listAreas(db), kinds: tk.AREA_KINDS };
}));
app.post("/api/tickets/area/prepare", api(async (c) => {
  const plan = tk.prepareArea(db, String((await body(c)).area ?? ""));
  return { ...plan, ...ticketState() };
}));
app.post("/api/tickets/refresh", api(async (c) => {
  // Re-reads prices for the tickets and add-ons from Syncro before printing.
  const ids = new Set<number>([...((await body(c)).ids ?? []).map(Number), ...tk.getAddOns(db).map((a) => a.id)]);
  if (syncro.configured) for (const id of ids) if (id > 0) await refreshProduct(db, syncro, id).catch(() => undefined);
  return ticketState();
}));
app.post("/api/tickets/ai", api(async (c) => {
  const id = Number((await body(c)).productId);
  const p = getProduct(db, id);
  if (!p) throw new Error("Product not found");
  const live: any = syncro.configured ? await syncro.getProduct(id).catch(() => undefined) : undefined;
  const t = p.upc_raw ? findTargetLocal(db, p.upc_raw) : undefined;
  const details = [`Name: ${p.name}`, `Description: ${p.description}`, `Category: ${p.product_category ?? ""}`, live?.condition ? `Condition: ${live.condition}` : "",
    live?.long_description ? `More detail: ${String(live.long_description).replace(/<[^>]+>/g, " ")}` : "",
    t ? `Supplier's description: ${t.description ?? ""} ${t.extendeddescription ?? ""}` : ""].filter(Boolean).join("\n");
  return tk.aiPoints(cfg.ai, details);
}));
app.post("/api/tickets/printed", api(async (c) => (tk.markPrinted(db, ((await body(c)).ids ?? []).map(Number)), { ok: true })));
app.get("/tickets/print", (c) => {
  const ids = (c.req.query("ids") ?? "").split(",").map(Number).filter(Boolean);
  const all = tk.listTickets(db);
  const chosen = ids.map((id) => all.find((t) => t.id === id)).filter((t): t is tk.TicketView => Boolean(t && !t.gone));
  if (!chosen.length) return c.text("No tickets to print", 400);
  const size = (c.req.query("size") ?? "a5") as tk.TicketSize;
  return c.html(tk.ticketPage(chosen, size in tk.TICKET_SIZES ? size : "a5", tk.getBrand(db), { copies: Number(c.req.query("copies") ?? 1), style: c.req.query("style") as tk.TicketStyle, hookW: Number(c.req.query("hw") || NaN), hookH: Number(c.req.query("hh") || NaN), orient: c.req.query("orient") as tk.Orientation }));
});
// The shop logo: public/brand-logo.png if it is there, otherwise the one set in Syncro (fetched once).
let logoCache: { type: string; bytes: ArrayBuffer } | null = null;
app.get("/tickets/logo", async (c) => {
  try {
    const own = path.join(ROOT, "public/brand-logo.png");
    if (fs.existsSync(own)) return c.body(fs.readFileSync(own), 200, { "Content-Type": "image/png", "Cache-Control": "no-cache" });
    if (!logoCache) {
      const settings = JSON.stringify(await syncro.request("GET", "/settings"));
      const url = settings.match(/"account_logo_large":"(https?:[^"]+)"/)?.[1] ?? settings.match(/"account_logo_thumb":"(https?:[^"]+)"/)?.[1];
      if (!url) return c.text("No logo set in Syncro", 404);
      const r = await fetch(url);
      if (!r.ok) return c.text("Logo not available", 404);
      logoCache = { type: r.headers.get("content-type") ?? "image/png", bytes: await r.arrayBuffer() };
    }
    return c.body(logoCache.bytes, 200, { "Content-Type": logoCache.type, "Cache-Control": "max-age=3600" });
  } catch (e) {
    log.warn("tickets.logo", { error: (e as Error).message });
    return c.text("Logo not available", 404);
  }
});

// ---------------- review ----------------
app.get("/api/review", api(() => st.review(db, sessionId())));
app.post("/api/prices/preview", api(async (c) => st.parsePriceTable(db, cfg, String((await body(c)).text ?? ""))));
app.post("/api/prices/apply", api(async (c) => {
  const rows = ((await body(c)).rows ?? []) as { id: unknown; cost: unknown; retail: unknown }[];
  return st.applyPrices(deps, st.openSession(db)?.id ?? null, rows.map((r) => ({ id: Number(r.id), cost: n(r.cost), retail: n(r.retail) })));
}));
app.post("/api/zero", api(async (c) => st.zeroProducts(deps, sessionId(), ((await body(c)).ids ?? []).map(Number).filter(Number.isFinite).slice(0, 60))));

// ---------------- sync ----------------
let syncing: Promise<number> | null = null;
const runProductSync = () => (syncing ??= syncProducts(db, syncro).finally(() => (syncing = null)));
app.post("/api/sync/products", api(async () => ({ products: await runProductSync() })));
app.post("/api/sync/target", api(async () => ({ products: await snapshotTarget(db, target), feed: loadFeedFile(db, cfg.target.feedFile) })));

// ---------------- part 2 ----------------
app.get("/api/baskets", api(() => db.prepare("SELECT po_id, po_number, state, target_ref, sent_at, warnings, last_status, last_checked_at, dispatched_at FROM baskets ORDER BY sent_at DESC LIMIT 50").all()));
app.get("/api/baskets/:id/raw", api((c) => db.prepare("SELECT request_xml, response_xml FROM baskets WHERE po_id = ?").get(Number(c.req.param("id")))));
app.get("/api/baskets/status", api(() => ({ off: basketsOff(deps), keyword: cfg.basket.keyword, minutes: cfg.basket.pollMinutes, last: JSON.parse(kvGet(db, "basket_poll") ?? "null") })));
app.post("/api/baskets/poll", api(async () => {
  const off = basketsOff(deps);
  if (off) throw new Error(off);
  return { baskets: await pollBaskets(deps), tracking: await pollTracking(deps) };
}));
// Open Target POs, to pick from rather than typing an id. Read-only.
app.get("/api/baskets/open", api(async () => {
  const pos = await syncro.listPurchaseOrders({ status: "open", vendor_id: cfg.syncro.targetVendorId });
  const made = new Map((db.prepare("SELECT po_id, state FROM baskets").all() as { po_id: number; state: string }[]).map((r) => [r.po_id, r.state]));
  return pos.slice(0, 40).map((p) => ({ id: p.id, number: p.number, lines: p.line_items?.length ?? null, basket: made.get(p.id) ?? null, notes: (p.general_notes ?? "").split(/\r?\n/)[0]?.slice(0, 80) ?? "" }));
}));
app.post("/api/baskets/preview", api(async (c) => {
  const po = await syncro.getPurchaseOrder(Number((await body(c)).poId));
  const plan = await planBasket(deps, po, { includeUncertain: true });
  return { po: { id: po.id, number: po.number, status: po.status, vendor_id: po.vendor_id }, ...plan, xml: plan.toSend.length ? maskXml(target.orderXml(String(po.number ?? po.id), plan.toSend)) : null };
}));
app.post("/api/baskets/send", api(async (c) => {
  const id = Number((await body(c)).poId);
  const po = await syncro.getPurchaseOrder(id);
  if (String(po.status).toLowerCase() !== "open" || Number(po.vendor_id) !== cfg.syncro.targetVendorId) throw new Error("Only open Target POs can be sent");
  return sendBasket(deps, id, { includeUncertain: true }); // the owner has seen the preview
}));
app.get("/api/target/order/:n", api(async (c) => previewImport(deps, c.req.param("n") ?? "")));
app.post("/api/target/import", api(async (c) => importOrder(deps, String((await body(c)).orderNumber ?? ""))));

// ---------------- schedules ----------------
const safe = (name: string, fn: () => Promise<unknown>) => async () => {
  try {
    const r = await fn();
    log.info(`job.${name}`, { result: typeof r === "number" ? r : Array.isArray(r) ? r.length : undefined });
  } catch (e) {
    log.error(`job.${name}.failed`, { error: (e as Error).message });
  }
};
const opts = { timezone: cfg.tz };
if (syncro.configured) {
  cron.schedule(`17 */${Math.max(1, Math.round(cfg.syncro.refreshMinutes / 60))} * * *`, safe("products", runProductSync), opts);
  if (!kvGet(db, "products_synced_at")) setTimeout(safe("products_first", runProductSync), 2000);
}
if (target.configured) {
  cron.schedule(`5 ${cfg.target.snapshotHour} * * *`, safe("target_snapshot", () => snapshotTarget(db, target)), opts);
  if (!kvGet(db, "target_snapshot_at")) setTimeout(safe("target_first", () => snapshotTarget(db, target)), 20000);
}
if (cfg.target.feedFile) {
  cron.schedule(`35 */6 * * *`, safe("feed_file", async () => loadFeedFile(db, cfg.target.feedFile)), opts);
  setTimeout(safe("feed_file_first", async () => loadFeedFile(db, cfg.target.feedFile)), 5000);
}
// A dated copy of the database every night (counts, extra barcodes, tickets and the undo log only live here). Keeps 14.
function backup() {
  const dir = path.join(cfg.dataDir, "backups");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `stocktake-${new Date().toISOString().slice(0, 10)}.db`);
  fs.rmSync(file, { force: true });
  db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
  const old = fs.readdirSync(dir).filter((f) => /^stocktake-\d{4}-\d\d-\d\d\.db$/.test(f)).sort().slice(0, -14);
  for (const f of old) fs.rmSync(path.join(dir, f), { force: true });
  return file;
}
if (cfg.dbFile !== ":memory:") cron.schedule("40 2 * * *", safe("backup", async () => backup()), opts);
cron.schedule(`*/${Math.max(1, cfg.basket.pollMinutes)} * * * *`, safe("baskets", () => pollBaskets(deps)), opts);
cron.schedule(`11 ${cfg.basket.trackingHours} * * *`, safe("tracking", () => pollTracking(deps)), opts);

// ---------------- listen ----------------
serve({ fetch: app.fetch, port: cfg.port }, (i) => log.info("listening", { http: i.port }));

async function startHttps() {
  if (!cfg.httpsPort) return;
  const keyFile = path.join(cfg.dataDir, "tls-key.pem");
  const certFile = path.join(cfg.dataDir, "tls-cert.pem");
  if (!fs.existsSync(keyFile) || !fs.existsSync(certFile)) {
    const host = os.hostname();
    const ips = Object.values(os.networkInterfaces()).flat().filter((x) => x && x.family === "IPv4").map((x) => x!.address);
    const extra = (process.env.TLS_HOSTS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    const pems = await generate([{ name: "commonName", value: "tm-stocktake" }], {
      notAfterDate: new Date(Date.now() + 10 * 365 * 864e5),
      extensions: [
        {
          name: "subjectAltName",
          altNames: [
            { type: 2, value: "localhost" },
            { type: 2, value: host },
            ...extra.map((h) => (/^\d+\.\d+\.\d+\.\d+$/.test(h) ? { type: 7, ip: h } : { type: 2, value: h })),
            ...ips.map((ip) => ({ type: 7, ip })),
          ],
        },
      ],
    } as any);
    fs.writeFileSync(keyFile, pems.private, { mode: 0o600 });
    fs.writeFileSync(certFile, pems.cert);
  }
  serve(
    { fetch: app.fetch, port: cfg.httpsPort, createServer: https.createServer, serverOptions: { key: fs.readFileSync(keyFile), cert: fs.readFileSync(certFile) } },
    (i) => log.info("listening", { https: i.port }),
  );
}
startHttps().catch((e) => log.error("https.failed", { error: (e as Error).message }));
