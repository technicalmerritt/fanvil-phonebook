import { describe, expect, it } from "vitest";
import { openDb } from "../src/db.js";
import { upsertProduct } from "../src/catalog.js";
import * as tk from "../src/tickets.js";
import { fakeProduct } from "./fake.js";

function setup() {
  const db = openDb(":memory:");
  upsertProduct(db, fakeProduct(1, { name: "GS27IDPHA", product_category: "Monitors", upc_code: "5053118322194", price_retail: 134.99,
    description: "piXL X-Series 27 Inch Full HD IPS Gaming Monitor with 200Hz Refresh Rate, 1920 x 1080 Resolution, 0.5ms Response Time, HDMI 2.0 & DisplayPort 1.4 " }));
  upsertProduct(db, fakeProduct(2, { name: "LOGIX i5 Desktop PC", product_category: "Pre-built systems", price_retail: 649.99, description: "LOGIX Intel Core i5 desktop PC, 16GB RAM, 500GB SSD, Windows 11 Pro" }));
  upsertProduct(db, fakeProduct(15213525, { name: "Malwarebytes Premium", price_retail: 35, maintain_stock: false }));
  upsertProduct(db, fakeProduct(23875048, { name: "Labour - Half Hour", price_retail: 39, maintain_stock: false }));
  return db;
}

describe("price tickets", () => {
  it("cuts a spec line into a headline and points without adding anything", () => {
    const r = tk.splitSpecs("piXL X-Series 27 Inch Full HD IPS Gaming Monitor with 200Hz Refresh Rate, 1920 x 1080 Resolution, 0.5ms Response Time, HDMI 2.0 & DisplayPort 1.4", "GS27IDPHA");
    expect(r.headline).toBe("piXL X-Series 27 Inch Full HD IPS Gaming Monitor");
    expect(r.bullets).toEqual(["200Hz Refresh Rate", "1920 x 1080 Resolution", "0.5ms Response Time", "HDMI 2.0", "DisplayPort 1.4"]);
    expect(tk.splitSpecs("", "Thing").headline).toBe("Thing");
  });

  it("suggests antivirus and set-up for computers but not for a monitor", () => {
    const db = setup();
    const addons = tk.getAddOns(db);
    expect(addons.map((a) => a.id)).toEqual([15213525, 23875048]); // only the seed add-ons that exist in Syncro
    const draft = (id: number) => tk.draftTicket(db, db.prepare("SELECT * FROM products WHERE id = ?").get(id) as any);
    expect(draft(2).addons).toEqual([15213525, 23875048]);
    expect(draft(1).addons).toEqual([]);
  });

  it("takes prices from Syncro and notices when a printed ticket is out of date", () => {
    const db = setup();
    tk.saveTicket(db, 2, { was: 699.99, flag: "Offer" });
    let t = tk.listTickets(db)[0]!;
    expect(t.price).toBe(649.99);
    expect(t.addons.map((a) => a.price)).toEqual([35, 39]);
    expect(t.priceChanged).toBe(false);
    tk.markPrinted(db, [2]);
    upsertProduct(db, fakeProduct(2, { name: "LOGIX i5 Desktop PC", price_retail: 599.99 }));
    upsertProduct(db, fakeProduct(15213525, { name: "Malwarebytes Premium", price_retail: 40 }));
    t = tk.listTickets(db)[0]!;
    expect(t.price).toBe(599.99);
    expect(t.priceChanged).toBe(true);
    expect(t.addons[0]!.price).toBe(40);
    expect(t.data.headline).toContain("LOGIX"); // the wording is kept when Syncro changes
  });

  it("prints each size on A4 with the right number per sheet", () => {
    const db = setup();
    tk.saveTicket(db, 1, {});
    tk.saveTicket(db, 2, { was: 699.99, flag: "Offer" });
    const tickets = tk.listTickets(db);
    const brand = tk.saveBrand(db, { primary: "#FFCC00", accent: "#003366", name: "Test <Shop>" });
    const count = (html: string, re: RegExp) => (html.match(re) ?? []).length;
    for (const [size, per] of [["a4", 1], ["a5", 2], ["a6", 4], ["a7", 8]] as const) {
      const html = tk.ticketPage(tickets, size, brand, { copies: 5 }); // 10 tickets
      expect(count(html, /class="cell"/g)).toBe(10);
      expect(count(html, /class="sheet"/g)).toBe(Math.ceil(10 / per));
      // every ticket stands upright; A5 and A7 need the sheet turned on its side to fit 2 and 8
      expect(html).toContain(size === "a5" || size === "a7" ? "size:A4 landscape" : "size:A4 portrait");
      expect(html).toContain(`class="t block tall ${size}"`);
    }
    // landscape turns each ticket (and the sheet) on its side, same number per sheet
    for (const [size, per, sheet] of [["a4", 1, "landscape"], ["a5", 2, "portrait"], ["a6", 4, "landscape"], ["a7", 8, "portrait"]] as const) {
      const html = tk.ticketPage(tickets, size, brand, { copies: 5, orient: "landscape" });
      expect(count(html, /class="sheet"/g)).toBe(Math.ceil(10 / per));
      expect(html).toContain(`size:A4 ${sheet}`);
      expect(html).toContain(`class="t block wide ${size}"`);
    }
    // hook tags ignore the orientation (their size is set in mm)
    expect(tk.ticketPage(tickets, "hook", brand, { orient: "landscape" })).toContain("size:A4 portrait");
    // guillotine marks: dashed line along each cut plus solid marks at both paper edges; none on a single A4
    const a6 = tk.ticketPage(tickets, "a6", brand, { copies: 2 }); // 4 tickets: one cut each way
    expect(count(a6, /class="cl"/g)).toBe(2);
    expect(count(a6, /class="cm"/g)).toBe(4);
    expect(a6).toContain('x1="105" y1="0" x2="105" y2="297"');
    expect(tk.ticketPage(tickets, "a4", brand)).not.toContain('class="cuts"');
    const hook = tk.ticketPage(tickets, "hook", brand); // 2 tags side by side: 3 upright cuts, 2 across
    expect(count(hook, /class="cl"/g)).toBe(5);
    expect(hook).toContain('x1="145" y1="0"');
    const html = tk.ticketPage(tickets, "a5", brand);
    expect(html).toContain("Test &lt;Shop&gt;");
    // a light brand colour gets black text on it, and is never used as text on white
    expect(html).toContain("--p:#ffcc00;--pi:#000000;--a:#003366;--ai:#ffffff;--pt:#000000");
    expect(html).toContain("Save £50");
    expect(html).toContain("+£35");
    expect(tk.ticketPage(tickets, "a5", brand, { style: "plain" })).toContain('class="t plain tall a5"');
    expect(tk.ticketPage(tickets, "a5", brand, { style: "nope" as any })).toContain('class="t block tall a5"');
    expect(html).toContain("inc VAT");
  });

  it("keeps text easy to read whatever the brand colours are", () => {
    expect(tk.inkOn("#ff6600")).toBe("#000000"); // never white on orange
    expect(tk.inkOn("#193660")).toBe("#ffffff");
    expect(tk.contrast("#ff6600", tk.inkOn("#ff6600"))).toBeGreaterThanOrEqual(7);
    expect(tk.textOnWhite("#ff6600")).toBe("#000000"); // never orange text on white
    expect(tk.textOnWhite("#193660")).toBe("#193660");
    for (const c of ["#ff6600", "#193660", "#777777", "#00aaff", "#ffffff", "#000000", "#e63946"]) {
      expect(tk.contrast(c, tk.inkOn(c))).toBeGreaterThanOrEqual(4.5);
      expect(tk.contrast("#ffffff", tk.textOnWhite(c))).toBeGreaterThanOrEqual(7);
    }
    const db = setup();
    tk.saveTicket(db, 1, { bullets: ["200Hz: Smooth play", "HDMI 2.0"] });
    const html = tk.ticketPage(tk.listTickets(db), "a6", tk.getBrand(db));
    expect(html).toContain('<div class="tx"><b>200Hz</b><span>Smooth play</span></div></li>');
    expect(html).toContain('<div class="tx"><b>HDMI 2.0</b></div></li>');
    // every text size except the big price and the block that scales to fit has the 12pt (or larger) floor
    const sizes = [...html.matchAll(/font-size:([^;}]+)/g)].map((m) => m[1]!);
    const bare = sizes.filter((s) => !/^max\((1[2-9]|[2-9]\d)pt,/.test(s) && !/^min\(\d+(\.\d)?pt,95cqh\)$/.test(s) && !/^(\.\d+em|[67]pt|1[67]px|(1[2-9]|[2-9]\d)(\.\d)?pt)$/.test(s));
    // big prices only (landscape 30/24, portrait 25/27/19)
    expect(bare).toEqual(["calc(var(--u)*30)", "calc(var(--u)*24)", "calc(var(--u)*var(--f,1))", "calc(var(--u)*25)", "calc(var(--u)*27)", "calc(var(--u)*19)"]);
  });

  it("picks an icon for each point, a model code and the accessories bar", () => {
    expect(tk.iconFor("16GB DDR5: Memory")).toContain("M6 16v3"); // memory stick
    expect(tk.iconFor("512GB SSD: Storage")).toContain('r="4.5"'); // disk
    expect(tk.iconFor('15.6" Full HD: Screen')).toContain("M8 21h8"); // screen
    expect(tk.iconFor("Intel Core i5-13420H")).toContain("M9 2v4"); // chip
    expect(tk.iconFor("HDMI + DisplayPort: Connections")).toContain("M9 2v5"); // plug, not a screen
    expect(tk.iconFor("7 colour LED backlit")).toContain("M7.5 12.5"); // a plain tick when nothing matches
    expect(tk.partCode("83A100H9UK", "Lenovo V15 G4")).toBe("83A100H9UK");
    expect(tk.partCode("Lenovo ThinkPad T14", "Lenovo ThinkPad T14")).toBe("");
    expect(tk.partCode("HDMI cable", "HDMI cable 2m")).toBe("");
    const db = setup();
    tk.saveTicket(db, 1, { code: "ABC123", extras: true });
    const html = tk.ticketPage([tk.viewTicket(db, tk.getTicket(db, 1)!)], "a4", tk.getBrand(db), {});
    expect(html).toContain('<div class="pc">Model ABC123</div>');
    expect(html).toContain('<div class="xb"><b>Optional accessories</b> add a bag');
    expect(tk.ticketPage([tk.viewTicket(db, tk.getTicket(db, 1)!)], "a7", tk.getBrand(db), {})).not.toContain('<div class="xb">');
  });

  it("prints a seasonal theme and deal banners, still easy to read", () => {
    for (const [key, t] of Object.entries(tk.THEMES)) {
      expect(tk.contrast(t.band, tk.inkOn(t.band)), key).toBeGreaterThanOrEqual(7);
      expect(tk.contrast(t.accent, tk.inkOn(t.accent)), key).toBeGreaterThanOrEqual(7);
    }
    expect(tk.contrast(tk.DEAL_RED, "#ffffff")).toBeGreaterThanOrEqual(7);
    const db = setup();
    tk.saveTicket(db, 1, { banner: "Price drop" });
    tk.saveTicket(db, 2, {});
    const plainPage = tk.ticketPage(tk.listTickets(db), "a6", tk.getBrand(db));
    expect(plainPage).toContain('<div class="deal">Price drop</div>');
    expect(plainPage).toContain('<div class="th"></div>'); // no theme: an empty band
    tk.saveBrand(db, { theme: "christmas" });
    const xmas = tk.ticketPage(tk.listTickets(db), "a6", tk.getBrand(db));
    expect(xmas).toContain("<span>Merry Christmas</span>");
    expect(xmas).toContain("--a:#075a30;--ai:#ffffff"); // green highlights, white text on them
    tk.saveBrand(db, { theme: "blackfriday", themeText: "Black Friday weekend", themeUntil: "2026-11-30" });
    expect(tk.activeTheme(tk.getBrand(db), "2026-11-30")?.text).toBe("Black Friday weekend");
    expect(tk.activeTheme(tk.getBrand(db), "2026-12-01")).toBeUndefined(); // switched itself off
    tk.saveBrand(db, { theme: "nonsense" });
    expect(tk.getBrand(db).theme).toBe("");
    const hook = tk.ticketPage(tk.listTickets(db), "hook", tk.getBrand(db));
    expect(hook).toContain('<em class="hdeal">Price drop</em>');
  });

  it("knows which areas get hook tags, display tickets or none", () => {
    // the shop's real Syncro locations
    expect(tk.guessAreaKind("frot slat wall")).toBe("hook");
    expect(tk.guessAreaKind("back wall")).toBe("hook");
    expect(tk.guessAreaKind("display")).toBe("display");
    expect(tk.guessAreaKind("Phone screen/battery draw")).toBe("none");
    expect(tk.guessAreaKind("Behend the counter")).toBe("none");
    expect(tk.guessAreaKind("Ladder rack")).toBe(""); // not obvious: asks
    expect(tk.displaySize({ name: "GS27IDPHA", description: "", product_category: "Monitors", price_retail: 134.99 })).toBe("a5");
    expect(tk.displaySize({ name: "S4-516H", description: "", product_category: "System Builds", price_retail: 889.99 })).toBe("a5");
    expect(tk.displaySize({ name: "KG986W", description: "Wireless keyboard", product_category: "Keyboard", price_retail: 52.99 })).toBe("a6");
  });

  it("gets a whole area ready, sized per product, keeping edits", () => {
    const db = setup();
    upsertProduct(db, fakeProduct(1, { name: "GS27IDPHA", product_category: "Monitors", price_retail: 134.99, quantity: 2, physical_location: "display" }));
    upsertProduct(db, fakeProduct(3, { name: "KG986W", product_category: "Keyboard", price_retail: 52.99, quantity: 2, physical_location: "Display " }));
    upsertProduct(db, fakeProduct(4, { name: "Mouse", price_retail: 9.99, quantity: 0, physical_location: "display" })); // none in stock
    upsertProduct(db, fakeProduct(5, { name: "HDMI-2.1-2M", product_category: "Cables", price_retail: 14.99, quantity: 1, physical_location: "back wall" }));
    upsertProduct(db, fakeProduct(6, { name: "Ladder thing", price_retail: 5, quantity: 1, physical_location: "Ladder rack" }));
    tk.saveTicket(db, 3, { headline: "My own words", size: "a4" });
    const areas = tk.listAreas(db);
    expect(areas.map((a) => [a.name, a.inStock, a.kind])).toEqual([["display", 2, "display"], ["back wall", 1, "hook"], ["Ladder rack", 1, ""]]);
    const d = tk.prepareArea(db, "DISPLAY");
    expect(d.groups).toEqual([{ size: "a4", ids: [3] }, { size: "a5", ids: [1] }]);
    expect(d.added).toBe(1);
    expect(tk.getTicket(db, 3)!.data.headline).toBe("My own words");
    expect(tk.prepareArea(db, "back wall").groups).toEqual([{ size: "hook", ids: [5] }]);
    expect(() => tk.prepareArea(db, "Ladder rack")).toThrow(/Choose/);
    tk.saveAreaKind(db, "ladder RACK", "a6");
    expect(tk.prepareArea(db, "Ladder rack").groups).toEqual([{ size: "a6", ids: [6] }]);
    tk.saveAreaKind(db, "back wall", "none");
    expect(tk.prepareArea(db, "back wall").groups).toEqual([]);
  });

  it("prints slatwall hook tags at the size asked for", () => {
    const db = setup();
    tk.saveTicket(db, 1, {});
    const brand = tk.getBrand(db);
    expect(tk.hookSize()).toEqual({ w: 70, h: 40, cols: 2, rows: 7 }); // the shop's Eurohook ticket size
    expect(tk.hookSize(45, 30)).toEqual({ w: 45, h: 30, cols: 4, rows: 9 });
    expect(tk.hookSize(5, 500)).toMatchObject({ w: 30, h: 70 }); // kept big enough for 12pt text
    const html = tk.ticketPage(tk.listTickets(db), "hook", brand, { copies: 40 });
    expect((html.match(/class="hk /g) ?? []).length).toBe(40);
    expect((html.match(/class="sheet"/g) ?? []).length).toBe(3); // 14 per sheet
    expect(html).toContain("font-size:max(12pt,"); // the name is never smaller than 12pt
    expect(html).toContain(".hk{--a:#ff6600;--ai:#000000"); // black on the orange band, not white
    expect(html).toContain('class="hlogo"'); // 70mm tags carry the logo
    const small = tk.ticketPage(tk.listTickets(db), "hook", tk.getBrand(db), { hookW: 55, hookH: 30 });
    expect(small).not.toContain('class="hlogo"'); // narrower ones give the room to the name and price
    expect(html).toContain("134");
  });

  it("ignores a was price that isn't higher, and bad input", () => {
    const db = setup();
    const d = tk.saveTicket(db, 1, { was: "abc" as any, bullets: ["  one  ", "", "two"], addons: [15213525, "x" as any] });
    expect(d.was).toBeNull();
    expect(d.bullets).toEqual(["one", "two"]);
    expect(d.addons).toEqual([15213525]);
    tk.saveTicket(db, 1, { was: 99 });
    expect(tk.ticketPage(tk.listTickets(db), "a6", tk.getBrand(db))).not.toContain("Was <s>");
    expect(tk.saveAddOns(db, [{ id: 2, label: " Desk PC ", pitch: "", for: "x" }, { id: "no", label: "bad" }])).toEqual([{ id: 2, label: "Desk PC", pitch: "", for: "x" }]);
  });
});
