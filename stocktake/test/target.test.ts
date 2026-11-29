import { describe, expect, it } from "vitest";
import { buildOrderRequest, parseOrderResponse, parseOrderStatus, parseResponse, sanitise } from "../src/target.js";
import { markNotes, orderNumberFor, productForStockcode, wantsBasket } from "../src/basket.js";
import { suggestRetail } from "../src/pricing.js";
import { loadConfig, parseSuppliers, parseTiers } from "../src/config.js";
import { openDb } from "../src/db.js";
import { parseCsv, loadFeedFile, findTargetLocal, upsertProduct, upsertTarget } from "../src/catalog.js";
import { labelPage } from "../src/labels.js";
import { fakeProduct } from "./fake.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

describe("Target requests", () => {
  it("strips & \" ' from posted values", () => {
    expect(sanitise(`Bob's "big" PO & co`)).toBe("Bobs big PO  co");
  });
  it("builds a CREATE basket and can never send SUBMIT", () => {
    const xml = buildOrderRequest("ACC1", "SEC", { orderaction: "CREATE", customerRef: "*TCL*-2026&'1", lines: [{ stockcode: "AB-1", quantity: 2 }] });
    expect(xml).toContain("<action>ORDER</action>");
    expect(xml).toContain("<orderaction>CREATE</orderaction>");
    expect(xml).toContain("<stockcode>AB-1</stockcode><quantity>2</quantity>");
    expect(xml).not.toMatch(/[&']/);
    expect(() => buildOrderRequest("A", "S", { orderaction: "SUBMIT" as any, customerRef: "x", lines: [{ stockcode: "A", quantity: 1 }] })).toThrow();
  });
  it("parses the STOCKSEARCH example from the manual", () => {
    const xml = fs.readFileSync(path.join(import.meta.dirname, "fixtures/target-stocksearch.xml"), "utf8");
    const r = parseResponse(xml);
    expect(r.result).toBe("OK");
    expect(r.products[0]).toMatchObject({ stockcode: "PRINT-I9-9900K", ean: "5032037141327", price: 379 });
  });
  it("finds a basket reference and dispatch details whatever the tag names", () => {
    const o = parseOrderResponse("<response><result>OK</result><ordernumber>SO123456</ordernumber></response>");
    expect(o).toMatchObject({ ok: true, reference: "SO123456" });
    const s = parseOrderStatus(`<response><result>OK</result><order><status>Despatched</status><despatchdate>29/11/2026</despatchdate>
      <courier>DPD</courier><trackingnumber>15501234</trackingnumber><product><stockcode>AB-1</stockcode><quantity>2</quantity><price>3.10</price></product></order></response>`);
    expect(s).toMatchObject({ dispatched: true, courier: "DPD", trackingNumber: "15501234", dispatchDate: "29/11/2026" });
    expect(s.lines).toEqual([{ stockcode: "AB-1", quantity: 2, price: 3.1, description: undefined }]);
  });
});

describe("BASKET notes", () => {
  it("only acts on a bare BASKET", () => {
    expect(wantsBasket("please BASKET thanks")).toBe(true);
    expect(wantsBasket("basket")).toBe(true);
    expect(wantsBasket("BASKET SENT 29/11")).toBe(false);
    expect(wantsBasket("BASKET FAILED")).toBe(false);
    expect(wantsBasket("baskets of stuff")).toBe(false);
  });
  it("replaces BASKET with BASKET SENT and appends the details", () => {
    expect(markNotes("For Mrs X\nBASKET", "BASKET", "BASKET SENT", "ref 1")).toBe("For Mrs X\nBASKET SENT\nref 1");
  });
  it("prefers a Target order number typed in the notes", () => {
    expect(orderNumberFor("BASKET SENT\nTarget order: 7654321", "B1")).toBe("7654321");
    expect(orderNumberFor("nothing", "B1")).toBe("B1");
  });
});

describe("pricing", () => {
  const p = loadConfig().pricing;
  it("rounds up to .99 inc VAT with a floor", () => {
    expect(suggestRetail(139.84, p)).toBe(234.99); // 139.84 x 1.4 x 1.2 = 234.93 (feed has this board at 229.99)
    expect(suggestRetail(1.65, p)).toBe(7.99);
    expect(suggestRetail(0, p)).toBeNull();
  });
  it("reads tier strings", () => {
    expect(parseTiers("10:2,*:1.3")).toEqual([{ upTo: 10, markup: 2 }, { upTo: Infinity, markup: 1.3 }]);
  });
  it("reads the supplier list, keeping Other", () => {
    const s = parseSuppliers("Target:612345,MobileSentrix:");
    expect(s).toEqual([
      { key: "target", name: "Target", vendorId: 612345 },
      { key: "mobilesentrix", name: "MobileSentrix", vendorId: null },
      { key: "other", name: "Other", vendorId: null },
    ]);
  });
});

describe("feed file and mapping", () => {
  it("loads a Target CSV with loose headers and matches by EAN or part code", () => {
    const db = openDb(":memory:");
    const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "st-")), "feed.csv");
    fs.writeFileSync(f, 'Stock Code,Manufacturer Part Code,EAN,Description,Price\nCBPRE-1,"USBC-1M",5053118000001,"Cable, 1m",2.30\n');
    expect(loadFeedFile(db, f)).toBe(1);
    expect(findTargetLocal(db, "05053118000001")?.stockcode).toBe("CBPRE-1");
    expect(findTargetLocal(db, "usbc-1m")?.description).toBe("Cable, 1m");
    expect(parseCsv('a,"b ""q"""\n1,2')).toEqual([["a", 'b "q"'], ["1", "2"]]);
  });
  it("maps a Target stock code back to a Syncro product by SKU or part code", () => {
    const db = openDb(":memory:");
    upsertProduct(db, fakeProduct(10, { name: "PCW5", product_skus: [{ vendor_name: "*Target Components Ltd*", sku: "NPPRE-WAVE-PCW5" }] }));
    upsertProduct(db, fakeProduct(11, { name: "USBC-1M" }));
    upsertTarget(db, { stockcode: "CBPRE-1", manupartcode: "USBC-1M" });
    expect(productForStockcode(db, "nppre-wave-pcw5")?.id).toBe(10);
    expect(productForStockcode(db, "CBPRE-1")?.id).toBe(11);
  });
});

describe("labels", () => {
  it("renders a Code 128 label page", () => {
    const html = labelPage([{ code: "TM123", name: "Used HDMI cable", price: 4.99 }], "a4-65", { skip: 3 });
    expect(html).toContain("<svg");
    expect(html).toContain("TM123");
    expect(html).toContain("£4.99");
  });
});
