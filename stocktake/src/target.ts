/**
 * Target Components XML Services. POST XML wrapped in <tcrequest> to tcxmlv3.asp. Tags are lower case.
 *
 * The request wrapper, STOCKCHECKALL and STOCKSEARCH parsing are copied from Promo Studio
 * (tm-marketing/src/collectors/target.ts), which was built from the manual's examples (v3.04).
 *
 * ORDER and ORDERSTATUS: the tag names below follow the manual's naming style but could NOT be
 * checked against the PDF from the build machine (Target's site was unreachable from there).
 * Before switching BASKET_ENABLED on, run `npm run check -- target-order <STOCKCODE>` (see README):
 * it prints the exact XML it would send and, with --send, Target's raw reply. If a tag name
 * differs from the manual, change it in ORDER_TAGS / ORDERSTATUS_TAGS only.
 *
 * Safety: this module can build orderaction CREATE (basket only). There is no code path that
 * sends SUBMIT; buildOrderRequest refuses anything else.
 *
 * <price> is TRADE COST excluding VAT.
 */
import { XMLParser } from "fast-xml-parser";

export interface TargetProduct {
  stockcode: string;
  manupartcode?: string;
  description?: string;
  extendeddescription?: string;
  overview?: string;
  imageurl?: string;
  largeimageurl?: string;
  manufacturer?: string;
  stock: number;
  price: number; // trade cost ex VAT
  category?: string;
  ean?: string;
}

export class TargetError extends Error {
  constructor(public result: string, public raw?: string) {
    super(`Target XML returned ${result}`);
  }
}

export const ORDER_TAGS = {
  orderAction: "orderaction",
  customerRef: "customerref",
  line: "product",
  lineCode: "stockcode",
  lineQty: "quantity",
  deliveryMethod: "deliverymethod",
} as const;

export const ORDERSTATUS_TAGS = {
  orderNumber: "ordernumber",
} as const;

const parser = new XMLParser({
  ignoreAttributes: true,
  parseTagValue: false, // keep codes like "0012" as strings
  trimValues: true,
  isArray: (name) => ["product", "category", "brand", "line", "orderline", "item", "order", "parcel", "consignment"].includes(name),
});

/** Target's guidance: &, " and ' break orders, so strip them from anything posted. */
export function sanitise(s: string): string {
  return String(s ?? "")
    .replace(/[&"']/g, "")
    .replace(/</g, "")
    .replace(/>/g, "")
    .trim();
}

export function buildRequest(account: string, securitycode: string, action: string, extra: [string, string][] = []): string {
  const lines = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<tcrequest>`,
    `<account>${sanitise(account)}</account>`,
    `<securitycode>${sanitise(securitycode)}</securitycode>`,
    `<action>${action}</action>`,
  ];
  for (const [tag, value] of extra) lines.push(value.startsWith("<") ? `<${tag}>${value}</${tag}>` : `<${tag}>${sanitise(value)}</${tag}>`);
  lines.push(`</tcrequest>`);
  return lines.join("\n");
}

export function buildOrderRequest(
  account: string,
  securitycode: string,
  order: { orderaction: "CREATE"; customerRef: string; lines: { stockcode: string; quantity: number }[]; deliveryMethod?: string },
): string {
  if (order.orderaction !== "CREATE") throw new Error("Only CREATE (basket) is allowed. This service never submits orders.");
  if (!order.lines.length) throw new Error("No lines to put in the basket");
  const extra: [string, string][] = [
    [ORDER_TAGS.orderAction, "CREATE"],
    [ORDER_TAGS.customerRef, order.customerRef.slice(0, 30)],
  ];
  if (order.deliveryMethod) extra.push([ORDER_TAGS.deliveryMethod, order.deliveryMethod]);
  for (const l of order.lines) {
    const q = Math.max(1, Math.floor(l.quantity));
    extra.push([ORDER_TAGS.line, `<${ORDER_TAGS.lineCode}>${sanitise(l.stockcode)}</${ORDER_TAGS.lineCode}><${ORDER_TAGS.lineQty}>${q}</${ORDER_TAGS.lineQty}>`]);
  }
  const xml = buildRequest(account, securitycode, "ORDER", extra);
  if (/<orderaction>\s*SUBMIT/i.test(xml)) throw new Error("Refusing to send SUBMIT");
  return xml;
}

const opt = (v: unknown) => (v === undefined || v === null || String(v).trim() === "" ? undefined : String(v).trim());
const toNum = (v: unknown): number | null => {
  if (v === undefined || v === null || String(v).trim() === "") return null;
  const n = Number(String(v).replace(/[,£]/g, ""));
  return Number.isFinite(n) ? n : null;
};

function mapProduct(p: Record<string, string>): TargetProduct {
  return {
    stockcode: String(p.stockcode ?? "").trim(),
    manupartcode: opt(p.manupartcode),
    description: opt(p.description),
    extendeddescription: opt(p.extendeddescription),
    overview: opt(p.overview),
    imageurl: opt(p.imageurl),
    largeimageurl: opt(p.largeimageurl),
    manufacturer: opt(p.manufacturer),
    stock: toNum(p.stock) ?? 0,
    price: toNum(p.price) ?? 0,
    category: opt(p.category),
    ean: opt(p.ean),
  };
}

export function parseResponse(xml: string): { result: string; products: TargetProduct[]; doc: Record<string, any> } {
  const doc = parser.parse(xml);
  const r = doc.response ?? doc.tcresponse ?? {};
  const result = String(r.result ?? "UNKNOWN ERROR").trim();
  const products = ((r.product ?? []) as Record<string, string>[]).map(mapProduct).filter((p) => p.stockcode);
  return { result, products, doc: r };
}

/** Flattens every leaf tag into lower-case key -> first value. Used for replies whose exact shape is unverified. */
export function flatten(node: unknown, out: Record<string, string> = {}): Record<string, string> {
  if (node && typeof node === "object") {
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (v && typeof v === "object") flatten(Array.isArray(v) ? v[0] : v, out);
      else if (v !== undefined && v !== null && String(v).trim() !== "" && !(k.toLowerCase() in out)) out[k.toLowerCase()] = String(v).trim();
    }
  }
  return out;
}

const pick = (f: Record<string, string>, keys: string[]) => keys.map((k) => f[k]).find(Boolean);

export interface OrderCreateResult {
  ok: boolean;
  result: string;
  reference?: string;
  fields: Record<string, string>;
  raw: string;
}

export function parseOrderResponse(xml: string): OrderCreateResult {
  const { result, doc } = parseResponse(xml);
  const fields = flatten(doc);
  const reference = pick(fields, ["ordernumber", "orderno", "orderref", "orderreference", "basketref", "basketreference", "basketid", "salesorder", "reference"]);
  return { ok: result === "OK", result, reference, fields, raw: xml };
}

export interface OrderStatus {
  ok: boolean;
  result: string;
  status?: string;
  invoice?: string;
  dispatchDate?: string;
  courier?: string;
  trackingNumber?: string;
  trackingUrl?: string;
  dispatched: boolean;
  lines: { stockcode: string; quantity: number; price: number | null; description?: string }[];
  fields: Record<string, string>;
  raw: string;
}

export function parseOrderStatus(xml: string): OrderStatus {
  const { result, doc } = parseResponse(xml);
  const fields = flatten(doc);
  const status = pick(fields, ["status", "orderstatus", "statusdescription"]);
  const dispatchDate = pick(fields, ["dispatchdate", "despatchdate", "dispatcheddate", "despatcheddate", "shipdate"]);
  const trackingNumber = pick(fields, ["trackingnumber", "tracking", "trackingno", "consignmentnumber", "consignment", "parcelnumber"]);
  const trackingUrl = pick(fields, ["trackingurl", "trackinglink", "trackurl", "url"]);
  // Item lines: look for <product>/<line>/<orderline>/<item> blocks anywhere in the reply.
  const lines: OrderStatus["lines"] = [];
  const walk = (n: any) => {
    if (!n || typeof n !== "object") return;
    for (const [k, v] of Object.entries(n)) {
      if (["product", "line", "orderline", "item"].includes(k) && Array.isArray(v)) {
        for (const it of v as Record<string, string>[]) {
          const code = opt(it.stockcode) ?? opt(it.productcode) ?? opt(it.code);
          if (!code) continue;
          lines.push({
            stockcode: code,
            quantity: toNum(it.quantity ?? it.qty) ?? 1,
            price: toNum(it.price ?? it.unitprice),
            description: opt(it.description),
          });
        }
      } else if (v && typeof v === "object") walk(v);
    }
  };
  walk(doc);
  const dispatched = Boolean(trackingNumber || dispatchDate || (status && /dispatch|despatch|shipped|complete|invoiced/i.test(status)));
  return {
    ok: result === "OK",
    result,
    status,
    invoice: pick(fields, ["invoicenumber", "invoiceno", "invoice"]),
    dispatchDate,
    courier: pick(fields, ["courier", "carrier", "deliverycompany", "service"]),
    trackingNumber,
    trackingUrl,
    dispatched,
    lines,
    fields,
    raw: xml,
  };
}

export class TargetClient {
  constructor(
    private account: string,
    private securitycode: string,
    private url = "https://xml.targetcomponents.co.uk/tcxmlv3.asp",
    private fetchImpl: typeof fetch = fetch,
  ) {}

  get configured() {
    return Boolean(this.account && this.securitycode);
  }

  async post(xml: string): Promise<string> {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), 60_000);
    try {
      const res = await this.fetchImpl(this.url, {
        method: "POST",
        headers: { "Content-Type": "text/xml; charset=utf-8" },
        body: xml,
        signal: ac.signal,
      });
      const text = await res.text();
      if (!res.ok) throw new TargetError(`HTTP ${res.status}`, text);
      return text;
    } finally {
      clearTimeout(t);
    }
  }

  private async read(action: string, extra: [string, string][] = []) {
    const raw = await this.post(buildRequest(this.account, this.securitycode, action, extra));
    const parsed = parseResponse(raw);
    if (parsed.result !== "OK") throw new TargetError(parsed.result, raw);
    return parsed.products;
  }

  stockCheckAll() {
    return this.read("STOCKCHECKALL");
  }

  search(term: string) {
    return this.read("STOCKSEARCH", [["search", term]]);
  }

  /** Live stock and cost for up to 50 codes per call (split automatically). */
  async stockCheck(codes: string[]): Promise<TargetProduct[]> {
    const out: TargetProduct[] = [];
    for (let i = 0; i < codes.length; i += 50) {
      out.push(...(await this.read("STOCKCHECK", codes.slice(i, i + 50).map((c) => ["stockcode", c] as [string, string]))));
    }
    return out;
  }

  orderXml(customerRef: string, lines: { stockcode: string; quantity: number }[], deliveryMethod?: string) {
    return buildOrderRequest(this.account, this.securitycode, { orderaction: "CREATE", customerRef, lines, deliveryMethod });
  }

  async createBasket(customerRef: string, lines: { stockcode: string; quantity: number }[], deliveryMethod?: string) {
    const xml = this.orderXml(customerRef, lines, deliveryMethod);
    const raw = await this.post(xml);
    return { request: xml, ...parseOrderResponse(raw) };
  }

  async orderStatus(orderNumber: string) {
    const xml = buildRequest(this.account, this.securitycode, "ORDERSTATUS", [[ORDERSTATUS_TAGS.orderNumber, orderNumber]]);
    return { request: xml, ...parseOrderStatus(await this.post(xml)) };
  }
}
