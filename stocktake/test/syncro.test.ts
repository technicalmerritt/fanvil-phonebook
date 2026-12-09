import { describe, expect, it } from "vitest";
import { SyncroClient } from "../src/syncro.js";

/** Behaves like the real Syncro API: a product PUT without maintain_stock switches tracking off. */
function quirkySyncro() {
  const product: Record<string, unknown> = { id: 7, name: "Screen", maintain_stock: true, quantity: 2, location_quantities: [] };
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    if (init?.method === "PUT") {
      const body = JSON.parse(String(init.body));
      Object.assign(product, body, { maintain_stock: body.maintain_stock ?? false });
    }
    return new Response(JSON.stringify({ product }), { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  return { product, client: new SyncroClient("x", "token", fetchImpl) };
}

describe("Syncro client", () => {
  it("keeps stock tracking on when changing other fields (Syncro switches it off otherwise)", async () => {
    const { product, client } = quirkySyncro();
    await client.updateProduct(7, { physical_location: "Wall A" });
    expect(product.maintain_stock).toBe(true);
    await client.setQuantity(7, 5);
    expect(product).toMatchObject({ maintain_stock: true, quantity: 5 });
  });
  it("still lets the app switch tracking on or off on purpose", async () => {
    const { product, client } = quirkySyncro();
    await client.updateProduct(7, { maintain_stock: false });
    expect(product.maintain_stock).toBe(false);
    await client.updateProduct(7, { physical_location: "Wall B" });
    expect(product.maintain_stock).toBe(false);
  });
});
