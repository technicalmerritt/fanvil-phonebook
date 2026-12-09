import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";

export type DB = DatabaseSync;

/**
 * Each entry runs once, in order. Never edit an applied entry: add a new one.
 */
const MIGRATIONS: string[] = [
  `
  -- Local copy of Syncro products, refreshed hourly and per product before every write.
  CREATE TABLE products (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    upc_raw TEXT NOT NULL DEFAULT '',
    upc_key TEXT NOT NULL DEFAULT '',
    price_cost REAL, price_retail REAL,
    maintain_stock INTEGER NOT NULL DEFAULT 0,
    quantity INTEGER NOT NULL DEFAULT 0,
    serialized INTEGER NOT NULL DEFAULT 0,
    disabled INTEGER NOT NULL DEFAULT 0,
    vendor_ids TEXT NOT NULL DEFAULT '[]',
    skus TEXT NOT NULL DEFAULT '[]',
    photo_url TEXT,
    physical_location TEXT NOT NULL DEFAULT '',
    product_category TEXT,
    synced_at TEXT NOT NULL
  );
  CREATE INDEX products_upc ON products(upc_key);

  -- Target products: STOCKCHECKALL snapshot, enriched by STOCKSEARCH and the optional feed file.
  CREATE TABLE target_products (
    stockcode TEXT PRIMARY KEY,
    manupartcode TEXT, mpc_key TEXT,
    ean TEXT, ean_key TEXT,
    description TEXT, extendeddescription TEXT,
    manufacturer TEXT, category TEXT, image_url TEXT,
    stock INTEGER, cost_ex_vat REAL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX target_mpc ON target_products(mpc_key);
  CREATE INDEX target_ean ON target_products(ean_key);

  CREATE TABLE sessions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open',  -- open | finished
    started_at TEXT NOT NULL,
    finished_at TEXT,
    last_location TEXT NOT NULL DEFAULT ''
  );

  -- One row per product counted in a session. counted = running total for this session.
  CREATE TABLE counts (
    session_id INTEGER NOT NULL REFERENCES sessions(id),
    product_id INTEGER NOT NULL,
    counted INTEGER NOT NULL,
    qty_before INTEGER NOT NULL,   -- Syncro quantity before this session first touched it
    created_new INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (session_id, product_id)
  );

  -- Every write to Syncro. Undo replays old_value.
  CREATE TABLE changes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at TEXT NOT NULL,
    session_id INTEGER,
    product_id INTEGER,
    kind TEXT NOT NULL,      -- quantity | create | upc | location | disable | serial | po_notes | po_tracking | po_create
    old_value TEXT, new_value TEXT,
    note TEXT,
    undone_at TEXT
  );
  CREATE INDEX changes_session ON changes(session_id);

  -- Barcodes the owner has marked as not stock (customer items, repair spares, not for sale).
  CREATE TABLE ignored (
    barcode_key TEXT PRIMARY KEY,
    barcode TEXT NOT NULL,
    reason TEXT NOT NULL,
    at TEXT NOT NULL
  );

  -- Part 2: one row per Syncro PO the service has handled.
  CREATE TABLE baskets (
    po_id INTEGER PRIMARY KEY,
    po_number TEXT,
    state TEXT NOT NULL,     -- sent | failed | dispatched
    target_ref TEXT,
    sent_at TEXT,
    warnings TEXT,
    request_xml TEXT, response_xml TEXT,
    last_status TEXT, last_checked_at TEXT, dispatched_at TEXT
  );

  CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `,
  `
  -- Extra barcodes for one Syncro product: the same part bought from different suppliers
  -- (e.g. an iPhone 12 screen from Replacebase and from MobileSentrix). Syncro holds one barcode
  -- per product, so the others live here and scan to the same product.
  CREATE TABLE barcode_aliases (
    barcode_key TEXT PRIMARY KEY,
    barcode TEXT NOT NULL,
    product_id INTEGER NOT NULL,
    supplier TEXT,
    at TEXT NOT NULL
  );
  CREATE INDEX barcode_aliases_product ON barcode_aliases(product_id);
  `,
  // Every "Counting in" area used in a stock take. Review only offers to zero products in these areas.
  `ALTER TABLE sessions ADD COLUMN areas TEXT NOT NULL DEFAULT '[]';`,
  // Supplier typed in for products added under "Other" (suppliers with no button / no Syncro vendor yet).
  `CREATE TABLE other_suppliers (product_id INTEGER PRIMARY KEY, name TEXT NOT NULL, at TEXT NOT NULL);`,
  // Shop price tickets: the wording and add-ons chosen for a product, and the price it was last printed at.
  `CREATE TABLE tickets (product_id INTEGER PRIMARY KEY, data TEXT NOT NULL, printed_price REAL, printed_at TEXT, updated_at TEXT NOT NULL);`,
];

export function openDb(file: string): DB {
  if (file !== ":memory:") fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
  db.exec("CREATE TABLE IF NOT EXISTS _migrations (n INTEGER PRIMARY KEY)");
  const done = new Set((db.prepare("SELECT n FROM _migrations").all() as { n: number }[]).map((r) => r.n));
  MIGRATIONS.forEach((sql, i) => {
    if (done.has(i)) return;
    tx(db, () => {
      db.exec(sql);
      db.prepare("INSERT INTO _migrations (n) VALUES (?)").run(i);
    });
  });
  return db;
}

export function tx<T>(db: DB, fn: () => T): T {
  db.exec("BEGIN");
  try {
    const out = fn();
    db.exec("COMMIT");
    return out;
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

export const now = () => new Date().toISOString();

export function kvGet(db: DB, key: string): string | null {
  const r = db.prepare("SELECT value FROM kv WHERE key = ?").get(key) as { value: string } | undefined;
  return r ? r.value : null;
}
export function kvSet(db: DB, key: string, value: string) {
  db.prepare("INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
}

export function logChange(
  db: DB,
  c: { session_id?: number | null; product_id?: number | null; kind: string; old_value?: unknown; new_value?: unknown; note?: string },
): number {
  const s = (v: unknown) => (v === undefined || v === null ? null : typeof v === "string" ? v : JSON.stringify(v));
  const r = db
    .prepare("INSERT INTO changes (at, session_id, product_id, kind, old_value, new_value, note) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(now(), c.session_id ?? null, c.product_id ?? null, c.kind, s(c.old_value), s(c.new_value), c.note ?? null);
  return Number(r.lastInsertRowid);
}
