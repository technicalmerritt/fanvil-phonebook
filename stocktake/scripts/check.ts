/**
 * Safe first tests. Run inside the container:  npm run check -- <test> [args]
 *
 *   syncro                         read-only: can we read products and purchase orders?
 *   quantity <productId> <qty>     sets ONE product's quantity and reads it back (pick a test product)
 *   target                         read-only: are the Target account and XML security code accepted?
 *   po <poId>                      read-only: what would go in the basket for this Syncro PO
 *   target-order <STOCKCODE>       prints the basket XML for 1 x STOCKCODE (nothing sent)
 *   target-order <STOCKCODE> --send   creates that 1-item BASKET on Target (CREATE only, never submitted)
 *   orderstatus <TargetOrderNo>    read-only: prints Target's raw reply, and whether it lists the items
 */
import { loadConfig } from "../src/config.js";
import { openDb } from "../src/db.js";
import { SyncroClient } from "../src/syncro.js";
import { TargetClient } from "../src/target.js";
import { syncProducts, refreshProduct } from "../src/catalog.js";
import { planBasket } from "../src/basket.js";

const cfg = loadConfig();
const db = openDb(cfg.dbFile);
const syncro = new SyncroClient(cfg.syncro.subdomain, cfg.syncro.token);
const target = new TargetClient(cfg.target.account, cfg.target.securityCode, cfg.target.url);
const [cmd, a, b] = process.argv.slice(2);
const hide = (xml: string) => xml.replace(/<securitycode>.*<\/securitycode>/, "<securitycode>***</securitycode>");
const ok = (m: string) => console.log(`OK   ${m}`);
const bad = (m: string) => console.log(`FAIL ${m}`);

async function main() {
  switch (cmd) {
    case "syncro": {
      const first = await syncro.request("GET", "/products?page=1");
      ok(`products readable (${first.meta?.total_entries ?? "?"} products)`);
      try {
        const pos = await syncro.listPurchaseOrders({ vendor_id: cfg.syncro.targetVendorId });
        ok(`purchase orders readable (${pos.length} Target POs)`);
      } catch (e) {
        bad(`purchase orders: ${(e as Error).message}\n     Give the API token the Purchase Orders permissions.`);
      }
      console.log("Loading all products into the local cache…");
      ok(`${await syncProducts(db, syncro)} products cached`);
      break;
    }
    case "quantity": {
      const id = Number(a);
      const qty = Number(b);
      if (!id || !Number.isFinite(qty)) throw new Error("Usage: quantity <productId> <qty>");
      const before = await refreshProduct(db, syncro, id);
      console.log(`"${before.description || before.name}" is at ${before.quantity}. Setting it to ${qty}…`);
      const after = await syncro.setQuantity(id, qty);
      ok(`now reads ${after.location_quantities?.[0]?.quantity ?? after.quantity}. Put it back with: npm run check -- quantity ${id} ${before.quantity}`);
      break;
    }
    case "target": {
      const hits = await target.search("HDMI");
      ok(`Target accepted the account and security code (${hits.length} results for "HDMI")`);
      break;
    }
    case "po": {
      const po = await syncro.getPurchaseOrder(Number(a));
      console.log(`PO ${po.number} status ${po.status}, vendor ${po.vendor_id}, ${po.line_items?.length ?? "?"} line(s) in the PO reply`);
      const plan = await planBasket({ db, cfg, syncro, target }, po);
      for (const l of plan.planned) console.log(`  ${l.quantity} x ${l.name} -> ${l.stockcode ?? "NO CODE"} (${l.how}${l.certain ? "" : ", check"})${l.target_stock != null ? ` stock ${l.target_stock} cost £${l.target_cost}` : ""}`);
      plan.warnings.forEach((w) => console.log(`  ! ${w}`));
      break;
    }
    case "target-order": {
      if (!a) throw new Error("Usage: target-order <STOCKCODE> [--send]");
      const xml = target.orderXml("TEST-STOCKAPP", [{ stockcode: a, quantity: 1 }], cfg.basket.deliveryMethod || undefined);
      console.log(hide(xml));
      if (b !== "--send") {
        console.log("\nNot sent. Check the tags against the Target manual's ORDER example, then add --send.");
        break;
      }
      const res = await target.createBasket("TEST-STOCKAPP", [{ stockcode: a, quantity: 1 }], cfg.basket.deliveryMethod || undefined);
      console.log("\nTarget replied:\n" + res.raw);
      res.ok ? ok(`basket created${res.reference ? `, reference ${res.reference}` : " (no reference found: tell me which tag holds it)"}. Delete it on Target's website.`) : bad(res.result);
      break;
    }
    case "orderstatus": {
      if (!a) throw new Error("Usage: orderstatus <TargetOrderNo>");
      const s = await target.orderStatus(a);
      console.log(s.raw);
      console.log(`\nstatus: ${s.status ?? "?"}  dispatched: ${s.dispatched}  courier: ${s.courier ?? "-"}  tracking: ${s.trackingNumber ?? "-"} ${s.trackingUrl ?? ""}`);
      s.lines.length ? ok(`ORDERSTATUS lists ${s.lines.length} item line(s): the "import a Target order" form will work`) : bad("ORDERSTATUS doesn't list item lines: the import form can't build POs (tell me)");
      break;
    }
    default:
      console.log("Tests: syncro | quantity <id> <qty> | target | po <poId> | target-order <CODE> [--send] | orderstatus <orderNo>");
  }
}
main().catch((e) => {
  bad((e as Error).message);
  process.exit(1);
});
