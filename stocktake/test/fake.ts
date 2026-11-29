/** In-memory stand-in for the Syncro API, used by the tests. */
import type { SyncroProduct } from "../src/syncro.js";

export function fakeProduct(id: number, over: Partial<SyncroProduct> = {}): SyncroProduct {
  return {
    id,
    name: `P${id}`,
    description: `Product ${id}`,
    upc_code: "",
    price_cost: 5,
    price_retail: 9.99,
    maintain_stock: true,
    quantity: 0,
    serialized: false,
    disabled: false,
    vendor_ids: [],
    product_skus: [],
    photos: [],
    physical_location: "",
    product_category: null,
    notes: "Stock at Target: 3 (as of 28/11/2026 13:27)",
    location_quantities: [],
    ...over,
  };
}

export function fakeSyncro(products: SyncroProduct[]) {
  const db = new Map(products.map((p) => [p.id, structuredClone(p)]));
  let nextId = 900000;
  const calls: { op: string; id?: number; body?: unknown }[] = [];
  const get = (id: number) => {
    const p = db.get(id);
    if (!p) throw new Error(`no product ${id}`);
    return structuredClone(p);
  };
  return {
    calls,
    data: db,
    configured: true,
    async request(method: string, path: string) {
      calls.push({ op: `${method} ${path}` });
      if (path.startsWith("/products?query=")) return { products: [] };
      throw new Error(`not faked: ${method} ${path}`);
    },
    async *allProducts() {
      yield [...db.values()].map((p) => structuredClone(p));
    },
    async getProduct(id: number) {
      return get(id);
    },
    async createProduct(fields: Record<string, unknown>) {
      const id = nextId++;
      calls.push({ op: "create", id, body: fields });
      const p = fakeProduct(id, { ...(fields as any), quantity: 0, notes: "" });
      db.set(id, p);
      return structuredClone(p);
    },
    async updateProduct(id: number, fields: Record<string, unknown>) {
      calls.push({ op: "update", id, body: fields });
      Object.assign(db.get(id)!, fields);
      return get(id);
    },
    async setQuantity(id: number, quantity: number) {
      calls.push({ op: "qty", id, body: quantity });
      db.get(id)!.quantity = quantity;
      return get(id);
    },
    async addSerial(id: number, serial: string) {
      calls.push({ op: "serial", id, body: serial });
      return {};
    },
    async addSku(id: number, vendorId: number, sku: string) {
      calls.push({ op: "sku", id, body: { vendorId, sku } });
      return {};
    },
    async addImageUrl(id: number, url: string) {
      calls.push({ op: "image", id, body: url });
      return {};
    },
  };
}
