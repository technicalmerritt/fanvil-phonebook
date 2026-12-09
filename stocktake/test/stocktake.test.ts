import { beforeEach, describe, expect, it } from "vitest";
import { openDb, type DB } from "../src/db.js";
import { loadConfig } from "../src/config.js";
import { barcodeKey, codeKey, duplicateCandidates, findByBarcode, syncProducts, upsertTarget } from "../src/catalog.js";
import * as st from "../src/stocktake.js";
import { fakeProduct, fakeSyncro } from "./fake.js";

let db: DB;
let syncro: ReturnType<typeof fakeSyncro>;
let deps: st.Deps;
const cfg = loadConfig();

const targetOff = { configured: false } as any;

beforeEach(async () => {
  db = openDb(":memory:");
  syncro = fakeSyncro([
    fakeProduct(1, { name: "43667", description: "Verbatim DVD+R DL 25 Pack", upc_code: "23942436676", quantity: 0 }),
    fakeProduct(2, { name: "USBM-USBF-5M-3.0", description: "Prevo USB 3.0 Extension Cable 5M", upc_code: "5053118095531 ", quantity: 4 }),
    fakeProduct(3, { name: "Dup A", description: "Duplicate one", upc_code: "111222333" }),
    fakeProduct(4, { name: "Dup B", description: "Duplicate two", upc_code: "111222333 " }),
    fakeProduct(5, { name: "Z890 UD WIFI6E", description: "Gigabyte Z890 UD WIFI6E Motherboard", upc_code: "", quantity: 2 }),
    fakeProduct(6, { name: "Laptop", description: "Refurb laptop", upc_code: "LAP1", serialized: true, quantity: 0 }),
  ]);
  await syncProducts(db, syncro as any);
  deps = { db, cfg, syncro: syncro as any, target: targetOff, barcode: null };
});

describe("barcode matching", () => {
  it("ignores leading zeros, spaces and non-breaking spaces", () => {
    expect(barcodeKey(" 023942436676 ")).toBe("23942436676");
    expect(barcodeKey("5053118095531 ")).toBe("5053118095531");
    expect(barcodeKey("tm123")).toBe("TM123");
    expect(codeKey("Z890 UD-WIFI6E")).toBe("z890udwifi6e");
    // Phone cameras put "]C1" (GS1-128) in front of some barcodes; it isn't part of the label.
    expect(barcodeKey("]C1RBSKU11951")).toBe("RBSKU11951");
    expect(barcodeKey("]E05053118095531")).toBe("5053118095531");
    expect(barcodeKey("RBSKU\x1d11951")).toBe("RBSKU11951");
  });
  it("finds products scanned as EAN-13 when Syncro holds the 12-digit UPC", () => {
    expect(findByBarcode(db, "0023942436676").map((p) => p.id)).toEqual([1]);
    expect(findByBarcode(db, "5053118095531").map((p) => p.id)).toEqual([2]);
  });
});

describe("scanning", () => {
  it("found / multiple / not found", async () => {
    expect((await st.resolveScan(deps, "23942436676")).kind).toBe("found");
    const m = await st.resolveScan(deps, "111222333");
    expect(m.kind).toBe("multiple");
    const n = await st.resolveScan(deps, "999999999");
    expect(n.kind).toBe("new");
  });
  it("uses Target data for an unknown barcode, with the feed's naming and suggested price", async () => {
    upsertTarget(db, { stockcode: "CBPRE-USBC1", manupartcode: "USBC-1M", ean: "5053118000001", description: "Prevo USB-C cable 1m", price: 2.3, stock: 40 });
    const r = await st.resolveScan(deps, "5053118000001");
    expect(r.kind).toBe("new");
    if (r.kind !== "new") return;
    expect(r.prefill.source).toBe("target");
    expect(r.prefill.name).toBe("USBC-1M");
    expect(r.prefill.supplier).toBe("target");
    expect(r.prefill.retail).toBe(7.99); // 2.30 x 2.5 x 1.2 = 6.90 -> minimum 7.99
  });
  it("skips barcodes marked as not stock", async () => {
    st.ignoreBarcode(db, "4000000000001", "Customer item");
    expect((await st.resolveScan(deps, "4000000000001")).kind).toBe("ignored");
  });
});

describe("count session rules", () => {
  it("first save sets, later saves add", async () => {
    const s = st.startSession(db, "Test");
    const a = await st.saveCount(deps, { sessionId: s.id, productId: 2, qty: 3 });
    expect([a.mode, a.oldQty, a.newQty]).toEqual(["set", 4, 3]);
    const b = await st.saveCount(deps, { sessionId: s.id, productId: 2, qty: 1 });
    expect([b.mode, b.newQty]).toEqual(["add", 4]);
    const c = await st.saveCount(deps, { sessionId: s.id, productId: 2, qty: 2, multiplier: 5 });
    expect(c.newQty).toBe(14);
    expect(syncro.data.get(2)!.quantity).toBe(14);
    expect(st.sessionCount(db, s.id, 2)!.counted).toBe(14);
  });

  it("never touches the notes field (the Target feed owns it)", async () => {
    const s = st.startSession(db);
    await st.saveCount(deps, { sessionId: s.id, productId: 2, qty: 1, location: "Wall A" });
    for (const c of syncro.calls.filter((c) => c.op === "update")) expect(Object.keys(c.body as object)).not.toContain("notes");
    expect(syncro.data.get(2)!.physical_location).toBe("Wall A");
  });

  it("undo puts the quantity and the session count back", async () => {
    const s = st.startSession(db);
    await st.saveCount(deps, { sessionId: s.id, productId: 2, qty: 3 });
    const b = await st.saveCount(deps, { sessionId: s.id, productId: 2, qty: 2 });
    const qtyChange = b.changeIds[b.changeIds.length - 1];
    await st.undoChange(deps, qtyChange);
    expect(syncro.data.get(2)!.quantity).toBe(3);
    expect(st.sessionCount(db, s.id, 2)!.counted).toBe(3);
  });

  it("serialised products count one per serial", async () => {
    const s = st.startSession(db);
    const r = await st.saveCount(deps, { sessionId: s.id, productId: 6, qty: 99, serials: ["SN1", "SN2"] });
    expect(r.newQty).toBe(2);
    expect(syncro.calls.filter((c) => c.op === "serial").map((c) => c.body)).toEqual(["SN1", "SN2"]);
  });

  it("refuses to save into a finished session", async () => {
    const s = st.startSession(db);
    st.finishSession(db, s.id);
    await expect(st.saveCount(deps, { sessionId: s.id, productId: 2, qty: 1 })).rejects.toThrow(/finished/);
  });
});

describe("new products", () => {
  it("creates with barcode, stock tracking, vendor and count", async () => {
    const s = st.startSession(db);
    const r = await st.createProduct(deps, {
      sessionId: s.id, barcode: "5050000000009", name: "Test cable", description: "A cable", supplier: "techpoint",
      cost: 1.5, retail: 7.99, qty: 3, target_stockcode: undefined,
    });
    const created = syncro.calls.find((c) => c.op === "create")!.body as Record<string, unknown>;
    expect(created).toMatchObject({ upc_code: "5050000000009", maintain_stock: true, taxable: true, vendor_ids: [732067] });
    expect(r.newQty).toBe(3);
    expect(st.review(db, s.id).created.map((c) => c.id)).toEqual([r.product.id]);
  });
  it("leaves the vendor blank (with a warning) for a supplier with no vendor id", async () => {
    const r = await st.createProduct(deps, { sessionId: null, barcode: "5050000000016", name: "Screen", supplier: "mobilesentrix", cost: 20, retail: 59.99, qty: 1 });
    expect(r.warnings.join(" ")).toMatch(/MobileSentrix/);
  });
  it("won't create a second product with a barcode already in Syncro", async () => {
    await expect(st.createProduct(deps, { sessionId: null, barcode: "23942436676", name: "x", supplier: "other", cost: 1, retail: 2, qty: 1 })).rejects.toThrow(/already/);
  });
  it("suggests an existing product with the same part code instead of a duplicate", () => {
    const m = duplicateCandidates(db, { name: "Z890 UD WIFI6E", mpc: "Z890 UD WIFI6E" });
    expect(m[0].id).toBe(5);
  });
  it("gives a no-barcode product a TM code for its label", async () => {
    const code = await st.ensureLabelCode(deps, null, 5);
    expect(code).toBe("TM5");
    expect(findByBarcode(db, "tm5").map((p) => p.id)).toEqual([5]);
  });
});

describe("duplicates and review", () => {
  it("switching off duplicates clears their barcode, and undo restores it", async () => {
    await st.disableDuplicates(deps, null, 3, [4]);
    expect(syncro.data.get(4)).toMatchObject({ disabled: true, upc_code: "" });
    const ch = db.prepare("SELECT id FROM changes WHERE kind = 'disable'").get() as { id: number };
    await st.undoChange(deps, ch.id);
    expect(syncro.data.get(4)).toMatchObject({ disabled: false, upc_code: "111222333 " });
  });

  it("lists unscanned in-stock products and only zeroes the ticked ones", async () => {
    const s = st.startSession(db);
    await st.saveCount(deps, { sessionId: s.id, productId: 2, qty: 1 });
    const before = st.review(db, s.id).unscanned.map((p: any) => p.id);
    expect(before).toEqual([5]); // product 2 counted; 5 has stock 2 and wasn't scanned
    await st.zeroProducts(deps, s.id, [5]);
    expect(syncro.data.get(5)!.quantity).toBe(0);
    expect(st.review(db, s.id).unscanned).toEqual([]);
  });
});

describe("same part from another supplier", () => {
  it("an extra barcode scans to the same product, can't be created twice, and undo removes it", async () => {
    st.addAliasBarcode(deps, null, 2, "0888000111222", "mobilesentrix");
    const r = await st.resolveScan(deps, "888000111222");
    expect(r.kind === "found" && r.product.id).toBe(2);
    if (r.kind === "found") expect(r.product.extra_barcodes).toBe(1);
    await expect(st.createProduct(deps, { sessionId: null, barcode: "888000111222", name: "x", supplier: "other", cost: 1, retail: 2, qty: 1 })).rejects.toThrow(/already/);
    expect(() => st.addAliasBarcode(deps, null, 1, "888000111222")).toThrow(/already/);
    const ch = db.prepare("SELECT id FROM changes WHERE kind = 'alias'").get() as { id: number };
    await st.undoChange(deps, ch.id);
    expect((await st.resolveScan(deps, "888000111222")).kind).toBe("new");
  });
  it("counts from either barcode add up on the one product", async () => {
    st.addAliasBarcode(deps, null, 2, "888000111222");
    const s = st.startSession(db);
    await st.saveCount(deps, { sessionId: s.id, productId: 2, qty: 2 }); // Replacebase box
    await st.saveCount(deps, { sessionId: s.id, productId: 2, qty: 1 }); // MobileSentrix box
    expect(syncro.data.get(2)!.quantity).toBe(3);
  });
});


describe("price later", () => {
  it("adds a product with no price, lists it, reads a pasted table, saves and undoes", async () => {
    const s = st.startSession(db);
    const r = await st.createProduct(deps, { sessionId: s.id, barcode: "5050000000023", name: "iPhone 8 Plus LCD Screen - White (RB)", supplier: "replacebase", cost: null as any, retail: null as any, qty: 2 });
    expect(r.warnings.join(" ")).toMatch(/No price yet/);
    expect(syncro.data.get(r.product.id)!.price_retail).toBe(0);
    const list = st.review(db, s.id).unpriced;
    expect(list.map((p) => p.id)).toEqual([r.product.id]);

    // What Claude in Chrome sends back: a markdown table, cost filled, retail blank.
    const pasted = `Here you go:\n| ID | Name | Barcode | Supplier | Cost ex VAT | Retail inc VAT |\n|---|---|---|---|---|---|\n| ${r.product.id} | iPhone 8 Plus LCD Screen - White (RB) | 5050000000023 | Replacebase | £12.50 |  |\n| 999999 | Unknown | 1 | x | 3.00 | |`;
    const prev = st.parsePriceTable(db, cfg, pasted);
    expect(prev.rows).toHaveLength(1);
    expect(prev.rows[0]).toMatchObject({ id: r.product.id, cost: 12.5, retailSuggested: true });
    expect(prev.rows[0].retail).toBe(28.99); // 12.50 x 1.9 x 1.2 = 28.50 -> 28.99
    expect(prev.problems.join(" ")).toMatch(/999999/);

    const res = await st.applyPrices(deps, s.id, prev.rows);
    expect(res.ok).toEqual([r.product.id]);
    expect(syncro.data.get(r.product.id)).toMatchObject({ price_cost: 12.5, price_retail: 28.99 });
    expect(st.review(db, s.id).unpriced).toEqual([]);

    const ch = db.prepare("SELECT id FROM changes WHERE kind = 'price'").get() as { id: number };
    await st.undoChange(deps, ch.id);
    expect(syncro.data.get(r.product.id)).toMatchObject({ price_cost: 0, price_retail: 0 });
  });
  it("reads tab-separated text without a header: one price is cost, two are cost then retail", () => {
    const one = st.parsePriceTable(db, cfg, "2\tPrevo cable\t5053118095531\t4.10");
    expect(one.rows[0]).toMatchObject({ id: 2, cost: 4.1 });
    const two = st.parsePriceTable(db, cfg, "2\tPrevo cable\t5053118095531\t4.10\t12.99");
    expect(two.rows[0]).toMatchObject({ id: 2, cost: 4.1, retail: 12.99, retailSuggested: false });
  });
  it("suggests retail from cost when no retail is typed at add time", async () => {
    const r = await st.createProduct(deps, { sessionId: null, barcode: "5050000000030", name: "Battery", supplier: "other", cost: 5, retail: null as any, qty: 1 });
    expect(syncro.data.get(r.product.id)!.price_retail).toBe(13.99); // 5.00 is in the up-to-10 tier: 5 x 2.2 x 1.2 = 13.20 -> 13.99
  });
});

describe("untracked products", () => {
  it("counting switches stock tracking on, and undo switches it back off", async () => {
    syncro.data.get(5)!.maintain_stock = false;
    await syncProducts(db, syncro as any);
    const s = st.startSession(db);
    const r = await st.saveCount(deps, { sessionId: s.id, productId: 5, qty: 3 });
    expect(syncro.data.get(5)).toMatchObject({ maintain_stock: true, quantity: 3 });
    expect(r.warnings.join(" ")).toMatch(/switched on/);
    const ch = db.prepare("SELECT id FROM changes WHERE kind = 'tracking'").get() as { id: number };
    await st.undoChange(deps, ch.id);
    expect(syncro.data.get(5)!.maintain_stock).toBe(false);
  });
});

describe("counting by area", () => {
  it("fills in an empty location, but only replaces an existing one when told to", async () => {
    syncro.data.get(5)!.physical_location = "Back shelf";
    await syncProducts(db, syncro as any);
    const s = st.startSession(db);
    st.setArea(db, s.id, "iPhone drawer 3");
    await st.saveCount(deps, { sessionId: s.id, productId: 2, qty: 1, location: "iPhone drawer 3" });
    expect(syncro.data.get(2)!.physical_location).toBe("iPhone drawer 3");
    await st.saveCount(deps, { sessionId: s.id, productId: 5, qty: 1, location: "iPhone drawer 3" });
    expect(syncro.data.get(5)!.physical_location).toBe("Back shelf");
    await st.saveCount(deps, { sessionId: s.id, productId: 5, qty: 1, location: "iPhone drawer 3", replaceLocation: true });
    expect(syncro.data.get(5)!.physical_location).toBe("iPhone drawer 3");
  });

  it("a small stock take only offers to zero products in the areas it covered", async () => {
    syncro.data.get(1)!.physical_location = "iPhone drawer 3";
    syncro.data.get(1)!.quantity = 2;
    syncro.data.get(5)!.physical_location = "Slat wall";
    await syncProducts(db, syncro as any);
    const s = st.startSession(db, "iPhone screens");
    st.setArea(db, s.id, "iPhone drawer 3");
    await st.saveCount(deps, { sessionId: s.id, productId: 2, qty: 1, location: "iPhone drawer 3" });
    const r = st.review(db, s.id);
    const scope = Object.fromEntries(r.unscanned.map((p) => [p.id, p.in_scope]));
    expect(scope[1]).toBe(true); // same drawer, not scanned: offered
    expect(scope[5]).toBe(false); // slat wall: listed, never pre-ticked
    expect(r.unscanned[0].id).toBe(1);
    expect(r.areas.find((a) => a.area === "iPhone drawer 3")).toMatchObject({ counted: 1, remaining: 1, inScope: true });
    expect(r.wholeShop).toBe(false);
  });

  it("a stray item from another area doesn't pull that whole area into the stock take", async () => {
    syncro.data.get(5)!.physical_location = "Slat wall";
    syncro.data.get(1)!.physical_location = "Slat wall";
    syncro.data.get(1)!.quantity = 3;
    await syncProducts(db, syncro as any);
    const s = st.startSession(db);
    st.setArea(db, s.id, "iPhone drawer 3");
    await st.saveCount(deps, { sessionId: s.id, productId: 5, qty: 2, location: "iPhone drawer 3" }); // owner said no to moving it
    const r = st.review(db, s.id);
    expect(r.unscanned.find((p) => p.id === 1)!.in_scope).toBe(false);
  });

  it("with no area set, review covers the whole shop as before", async () => {
    const s = st.startSession(db);
    await st.saveCount(deps, { sessionId: s.id, productId: 2, qty: 1 });
    const r = st.review(db, s.id);
    expect(r.wholeShop).toBe(true);
    expect(r.unscanned.every((p) => p.in_scope)).toBe(true);
  });
});

describe("other suppliers", () => {
  it("remembers who the supplier is when Other is picked, and shows it on the price list", async () => {
    const s = st.startSession(db);
    const r = await st.createProduct(deps, { sessionId: s.id, barcode: "OTH123", name: "Pixel 7 screen", supplier: "other", supplierName: "Mobile Parts UK", qty: 1 } as any);
    const row = st.unpriced(db, s.id).find((p) => p.id === r.product.id)!;
    expect(row.other_supplier).toBe("Mobile Parts UK");
    expect(st.otherSupplierNames(db)).toEqual(["Mobile Parts UK"]);
  });
});

describe("safety found in review", () => {
  const start = () => st.startSession(db, "review").id;
  it("two devices saving the same product at once lose nothing", async () => {
    const sid = start();
    await st.saveCount(deps, { sessionId: sid, productId: 2, qty: 1 });
    await Promise.all([st.saveCount(deps, { sessionId: sid, productId: 2, qty: 3 }), st.saveCount(deps, { sessionId: sid, productId: 2, qty: 2 })]);
    expect(syncro.data.get(2)!.quantity).toBe(6);
    await Promise.all([st.saveCount(deps, { sessionId: sid, productId: 5, qty: 3 }), st.saveCount(deps, { sessionId: sid, productId: 5, qty: 2 })]);
    expect(syncro.data.get(5)!.quantity).toBe(5); // first sets 3, second adds 2
  });
  it("a save tried again after a lost reply is not counted twice", async () => {
    const sid = start();
    await st.saveCount(deps, { sessionId: sid, productId: 2, qty: 1 }); // Syncro 1
    const real = syncro.setQuantity;
    syncro.setQuantity = async (id: number, q: number) => {
      await real(id, q);
      syncro.setQuantity = real;
      throw new Error("reply lost");
    };
    await expect(st.saveCount(deps, { sessionId: sid, productId: 2, qty: 2, key: "k1" })).rejects.toThrow("reply lost");
    expect(syncro.data.get(2)!.quantity).toBe(3); // the write did land
    const r = await st.saveCount(deps, { sessionId: sid, productId: 2, qty: 2, key: "k1" });
    expect(r.newQty).toBe(3);
    expect(syncro.data.get(2)!.quantity).toBe(3);
    expect(st.sessionCount(db, sid, 2)!.counted).toBe(3);
  });
  it("refuses a barcode typed into the count box, before anything is created", async () => {
    const sid = start();
    await expect(st.saveCount(deps, { sessionId: sid, productId: 2, qty: 5012345678900 })).rejects.toThrow(/too many/);
    const made = syncro.calls.filter((c) => c.op === "create").length;
    await expect(st.createProduct(deps, { sessionId: sid, name: "X", barcode: "777", qty: 5012345678900, supplier: "other" } as any)).rejects.toThrow(/too many/);
    expect(syncro.calls.filter((c) => c.op === "create").length).toBe(made);
  });
  it("correcting a miscount changes the total, and Syncro by the difference", async () => {
    const sid = start();
    await st.saveCount(deps, { sessionId: sid, productId: 2, qty: 30 }); // meant 3
    expect(syncro.data.get(2)!.quantity).toBe(30);
    const r = await st.saveCount(deps, { sessionId: sid, productId: 2, qty: 3, exact: true });
    expect(r.newQty).toBe(3);
    expect(syncro.data.get(2)!.quantity).toBe(3);
    expect(st.sessionCount(db, sid, 2)!.counted).toBe(3);
    // stock sold since the count stays sold: Syncro 3 -> 2, corrected to 5 means +2
    syncro.data.get(2)!.quantity = 2;
    await st.saveCount(deps, { sessionId: sid, productId: 2, qty: 5, exact: true });
    expect(syncro.data.get(2)!.quantity).toBe(4);
  });
  it("never lowers a retail price already in Syncro", async () => {
    const before = syncro.data.get(2)!.price_retail; // 9.99
    const t = st.parsePriceTable(db, cfg, "2 | 4.00 | 7.99");
    expect(t.rows[0]!.retail).toBe(before);
    expect(t.problems.join(" ")).toMatch(/stays at/);
    const r = await st.applyPrices(deps, null, [{ id: 2, cost: 4, retail: 7.99 }, { id: 5, cost: null, retail: 0 }]);
    expect(syncro.data.get(2)!.price_retail).toBe(before);
    expect(syncro.data.get(2)!.price_cost).toBe(4);
    expect(r.kept.map((k: any) => k.id)).toEqual([2]);
    expect(syncro.data.get(5)!.price_retail).toBe(9.99); // 0 is not a price
    await st.applyPrices(deps, null, [{ id: 2, cost: null, retail: 12.99 }]);
    expect(syncro.data.get(2)!.price_retail).toBe(12.99);
  });
  it("a product called 'Low Cost ...' in a pasted table is not taken for a header", () => {
    syncro.data.get(2)!.description = "x";
    const t = st.parsePriceTable(db, cfg, "2\tLow Cost HDMI Cable\t3.00\t12.99");
    expect(t.rows.map((r) => r.id)).toEqual([2]);
  });
  it("zero leaves alone a product counted since the list was shown", async () => {
    const sid = start();
    await st.saveCount(deps, { sessionId: sid, productId: 2, qty: 5 });
    const r = await st.zeroProducts(deps, sid, [2, 5]);
    expect(r.skipped).toEqual([2]);
    expect(syncro.data.get(2)!.quantity).toBe(5);
    expect(syncro.data.get(5)!.quantity).toBe(0);
  });
  it("undo refuses when stock has moved since, or a newer count exists", async () => {
    const sid = start();
    const a = await st.saveCount(deps, { sessionId: sid, productId: 2, qty: 5 });
    const b = await st.saveCount(deps, { sessionId: sid, productId: 2, qty: 2 });
    const qa = a.changeIds[a.changeIds.length - 1]!, qb = b.changeIds[b.changeIds.length - 1]!;
    await expect(st.undoChange(deps, qa)).rejects.toThrow(/newest count first/);
    syncro.data.get(2)!.quantity = 6; // one sold
    await expect(st.undoChange(deps, qb)).rejects.toThrow(/stock has moved/);
    expect(syncro.data.get(2)!.quantity).toBe(6);
    syncro.data.get(2)!.quantity = 7;
    await st.undoChange(deps, qb);
    expect(syncro.data.get(2)!.quantity).toBe(5);
  });
  it("a cut-short refresh from Syncro doesn't empty the product list", async () => {
    const few = { ...syncro, async *allProducts() { yield [fakeProduct(1)]; } };
    await syncProducts(db, few as any);
    expect((db.prepare("SELECT count(*) AS n FROM products").get() as any).n).toBe(6);
  });
});
