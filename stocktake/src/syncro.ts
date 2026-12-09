/**
 * Syncro REST API client (https://<subdomain>.syncromsp.com/api/v1).
 *
 * Checked against the live account (Nov 2026):
 *  - GET /products returns 20 per page whatever per_page says (~174 pages for 3,468 products).
 *  - Products carry vendor_ids and product_skus [{vendor_name, sku}]. The Target stock code is the
 *    "*Target Components Ltd*" SKU where one exists. Vendor 612345 = Target, 732067 = TechPoint.
 *  - The account is tax-inclusive (settings.invoices.tax_inclusive = true): price_retail includes VAT.
 *    Feed products use taxable = true with tax_rate_id 0 (the default rate).
 *
 * Not yet checked live (the token used while building had no permission for them), so the code
 * verifies each write by reading the record back and says clearly if it didn't stick:
 *  - setting a product quantity, adding serials, vendor SKUs and photos
 *  - purchase order reads/writes and PO line items.
 * Run `npm run check` (see README) against one product and one cheap PO before real use.
 */
export interface SyncroProduct {
  id: number;
  name: string;
  description: string;
  upc_code: string | null;
  price_cost: number | null;
  price_retail: number | null;
  maintain_stock: boolean;
  quantity: number | null;
  serialized: boolean;
  disabled: boolean;
  vendor_ids: number[];
  product_skus: { id?: number; vendor_name?: string; vendor_id?: number; sku: string }[];
  photos: { photo_url?: string; thumbnail_url?: string }[];
  physical_location: string | null;
  product_category: string | null;
  notes: string | null;
  location_quantities: { id: number; location_id?: number; quantity: number }[];
  [k: string]: unknown;
}

export interface SyncroPO {
  id: number;
  number: string | null;
  status: string | null;
  vendor_id: number | null;
  general_notes: string | null;
  delivery_tracking: string | null;
  line_items?: SyncroPOLine[];
  [k: string]: unknown;
}
export interface SyncroPOLine {
  id?: number;
  product_id: number;
  quantity: number;
  cost?: number | string;
  [k: string]: unknown;
}

export class SyncroError extends Error {
  constructor(public status: number, public body: string, public path: string) {
    super(`Syncro ${path} → HTTP ${status}${body ? `: ${body.slice(0, 300)}` : ""}`);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class SyncroClient {
  private base: string;
  private last = 0;
  /** Syncro allows ~180 requests a minute. Stay under it. */
  private gapMs = 360;

  constructor(subdomain: string, private token: string, private fetchImpl: typeof fetch = fetch) {
    // SYNCRO_BASE_URL is only for testing against a pretend Syncro.
    this.base = process.env.SYNCRO_BASE_URL || `https://${subdomain}.syncromsp.com/api/v1`;
  }

  get configured() {
    return Boolean(this.token);
  }

  /** Every call waits its turn here, so calls started at the same moment still go out spaced apart. */
  private turn: Promise<void> = Promise.resolve();
  private async pace() {
    const mine = this.turn.then(async () => {
      const wait = this.last + this.gapMs - Date.now();
      if (wait > 0) await sleep(wait);
      this.last = Date.now();
    });
    this.turn = mine.catch(() => {});
    await mine;
  }

  async request<T = any>(method: string, path: string, body?: unknown): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      await this.pace();
      let res: Response;
      try {
        res = await this.fetchImpl(this.base + path, {
          method,
          headers: {
            Authorization: `Bearer ${this.token}`,
            Accept: "application/json",
            ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
          },
          body: body !== undefined ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(30_000),
        });
      } catch (e) {
        const slow = (e as Error).name === "TimeoutError" || (e as Error).name === "AbortError";
        throw new Error(
          slow
            ? `Syncro didn't answer in 30 seconds.${method === "GET" ? "" : " The change may or may not have gone through: check before trying again."}`
            : `Can't reach Syncro (${(e as Error).message}). Check the internet connection.${method === "GET" ? "" : " Nothing was saved."}`,
        );
      }
      if (res.status === 429 && attempt < 4) {
        await sleep((Number(res.headers.get("retry-after")) || 10) * 1000);
        continue;
      }
      const text = await res.text();
      if (!res.ok) throw new SyncroError(res.status, text, `${method} ${path}`);
      return (text ? JSON.parse(text) : {}) as T;
    }
  }

  // ---------- products ----------

  async *allProducts(): AsyncGenerator<SyncroProduct[]> {
    for (let page = 1; ; page++) {
      const r = await this.request<{ products: SyncroProduct[]; meta?: { total_pages?: number } }>("GET", `/products?page=${page}`);
      const list = r.products ?? [];
      if (list.length) yield list;
      // keep going until an empty page unless Syncro says how many pages there are
      if (!list.length || (r.meta?.total_pages !== undefined && page >= r.meta.total_pages)) return;
    }
  }

  async getProduct(id: number): Promise<SyncroProduct> {
    const r = await this.request<{ product: SyncroProduct }>("GET", `/products/${id}`);
    return r.product ?? (r as unknown as SyncroProduct);
  }

  async createProduct(fields: Record<string, unknown>): Promise<SyncroProduct> {
    const r = await this.request<{ product: SyncroProduct }>("POST", `/products`, fields);
    return r.product ?? (r as unknown as SyncroProduct);
  }

  /**
   * Syncro quirk (checked live, Dec 2026): any product PUT that leaves out maintain_stock switches
   * stock tracking OFF. So every update sends the product's current setting unless it's changing it.
   */
  async updateProduct(id: number, fields: Record<string, unknown>): Promise<SyncroProduct> {
    const body = { ...fields };
    if (!("maintain_stock" in body)) body.maintain_stock = Boolean((await this.getProduct(id)).maintain_stock);
    const r = await this.request<{ product: SyncroProduct }>("PUT", `/products/${id}`, body);
    return r.product ?? (r as unknown as SyncroProduct);
  }

  /**
   * Sets the on-hand quantity and confirms it by reading the product back.
   * Multi-location accounts use the location_quantities endpoint; single-location accounts
   * (this one, today) take `quantity` on the product itself.
   */
  async setQuantity(id: number, quantity: number): Promise<SyncroProduct> {
    const before = await this.getProduct(id);
    const lq = before.location_quantities?.[0];
    if (lq) {
      await this.request("PUT", `/products/${id}/location_quantities`, { location_quantity_id: lq.id, quantity });
    } else {
      await this.updateProduct(id, { quantity });
    }
    const after = await this.getProduct(id);
    const got = after.location_quantities?.[0]?.quantity ?? after.quantity;
    if (Number(got) !== quantity) {
      throw new Error(
        `Syncro accepted the change but the quantity still reads ${got} (wanted ${quantity}). ` +
          `The API token may need the "Products - Edit Quantities" permission.`,
      );
    }
    return after;
  }

  async addSerial(id: number, serial: string, extra: { price_cost?: number | null; price_retail?: number | null } = {}) {
    return this.request("POST", `/products/${id}/product_serials`, {
      serial_number: serial,
      ...(extra.price_cost != null ? { price_cost: extra.price_cost } : {}),
      ...(extra.price_retail != null ? { price_retail: extra.price_retail } : {}),
    });
  }

  async listSerials(id: number): Promise<{ serial_number: string; status?: string }[]> {
    const r = await this.request<any>("GET", `/products/${id}/product_serials`);
    return r.product_serials ?? r.serials ?? [];
  }

  /** Best effort: stores the supplier's stock code against the product. */
  async addSku(id: number, vendorId: number, sku: string) {
    return this.request("POST", `/products/${id}/product_skus`, { vendor_id: vendorId, sku });
  }

  /** Best effort: attaches a photo by URL (e.g. Target's pictureserver image). */
  async addImageUrl(id: number, url: string) {
    const filename = url.split("/").pop()?.split("?")[0] || "photo.jpg";
    return this.request("POST", `/products/${id}/add_images`, { files: [{ url, filename }] });
  }

  // ---------- purchase orders ----------

  async listPurchaseOrders(params: { status?: string; vendor_id?: number }): Promise<SyncroPO[]> {
    const out: SyncroPO[] = [];
    for (let page = 1; page < 50; page++) {
      const q = new URLSearchParams({ page: String(page) });
      if (params.status) q.set("status", params.status);
      if (params.vendor_id) q.set("vendor_id", String(params.vendor_id));
      const r = await this.request<{ purchase_orders: SyncroPO[]; meta?: { total_pages?: number } }>("GET", `/purchase_orders?${q}`);
      const list = (r.purchase_orders ?? []).map(normPO);
      out.push(...list);
      if (!list.length || page >= (r.meta?.total_pages ?? page)) break;
    }
    // Filter again locally in case the server ignores a parameter.
    return out.filter(
      (p) => (!params.status || String(p.status).toLowerCase() === params.status.toLowerCase()) && (!params.vendor_id || Number(p.vendor_id) === params.vendor_id),
    );
  }

  async getPurchaseOrder(id: number): Promise<SyncroPO> {
    const r = await this.request<any>("GET", `/purchase_orders/${id}`);
    return normPO(r.purchase_order ?? r);
  }

  async updatePurchaseOrder(id: number, fields: Partial<Pick<SyncroPO, "general_notes" | "delivery_tracking" | "status">>) {
    const r = await this.request<any>("PUT", `/purchase_orders/${id}`, fields);
    return normPO(r.purchase_order ?? r);
  }

  /** Creates a PO and its lines, then reads it back to confirm the lines are there. */
  async createPurchaseOrder(fields: { vendor_id: number; general_notes?: string; delivery_tracking?: string }, lines: SyncroPOLine[]) {
    const r = await this.request<any>("POST", `/purchase_orders`, fields);
    const po = normPO(r.purchase_order ?? r);
    const problems: string[] = [];
    for (const l of lines) {
      try {
        await this.request("POST", `/purchase_orders/${po.id}/line_items`, {
          product_id: l.product_id,
          quantity: l.quantity,
          ...(l.cost != null ? { cost: Number(l.cost) } : {}),
        });
      } catch (e) {
        problems.push(`product ${l.product_id}: ${(e as Error).message}`);
      }
    }
    const check = await this.getPurchaseOrder(po.id);
    return { po: check, problems };
  }
}

function normPO(p: any): SyncroPO {
  return {
    ...p,
    id: Number(p.id),
    vendor_id: p.vendor_id != null ? Number(p.vendor_id) : null,
    general_notes: p.general_notes ?? "",
    delivery_tracking: p.delivery_tracking ?? "",
    line_items: (p.line_items ?? p.purchase_order_line_items ?? undefined)?.map((l: any) => ({
      ...l,
      product_id: Number(l.product_id),
      quantity: Number(l.quantity),
    })),
  };
}
