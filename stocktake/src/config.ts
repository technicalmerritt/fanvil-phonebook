/**
 * All settings come from environment variables (set them in the TrueNAS app screen or
 * docker-compose.yml). Secrets are never hard-coded. See .env.example for the full list.
 */
import path from "node:path";

const env = (k: string, d = "") => (process.env[k] ?? d).trim();
const num = (k: string, d: number) => {
  const v = Number(env(k));
  return env(k) !== "" && Number.isFinite(v) ? v : d;
};
const bool = (k: string, d: boolean) => {
  const v = env(k).toLowerCase();
  return v === "" ? d : ["1", "true", "yes", "on"].includes(v);
};

export interface PriceTier {
  upTo: number; // cost ex VAT below this value (Infinity for the last tier)
  markup: number; // multiplier on cost ex VAT, before VAT
}

/** "5:2.5,10:2.2,*:1.22" -> tiers. Cost below 5 uses 2.5x, below 10 uses 2.2x, everything else 1.22x. */
export function parseTiers(s: string): PriceTier[] {
  const tiers = s
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => {
      const [a, b] = p.split(":").map((x) => x.trim());
      return { upTo: a === "*" ? Infinity : Number(a), markup: Number(b) };
    })
    .filter((t) => Number.isFinite(t.markup) && t.markup > 0 && (t.upTo === Infinity || Number.isFinite(t.upTo)));
  tiers.sort((x, y) => x.upTo - y.upTo);
  if (!tiers.length || tiers[tiers.length - 1].upTo !== Infinity) tiers.push({ upTo: Infinity, markup: 1.3 });
  return tiers;
}

export interface SupplierDef {
  key: string; // lower-case id used by the app, e.g. "target"
  name: string; // shown on the buttons
  vendorId: number | null; // Syncro vendor id; null = leave vendor blank
}

/**
 * "Target:612345,TechPoint:732067,MobileSentrix:,iParts4u:723192,Other:" -> supplier buttons.
 * Order is the button order. A blank id means "no Syncro vendor yet".
 */
export function parseSuppliers(s: string): SupplierDef[] {
  const out = s
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => {
      const [name, id] = p.split(":").map((x) => (x ?? "").trim());
      const n = Number(id);
      return { key: name.toLowerCase().replace(/[^a-z0-9]/g, ""), name, vendorId: id && Number.isFinite(n) && n > 0 ? n : null };
    })
    .filter((x) => x.key);
  if (!out.some((x) => x.key === "other")) out.push({ key: "other", name: "Other", vendorId: null });
  return out;
}

// Vendor ids checked against the live Syncro account (Nov 2026) from product SKUs and PO history:
// Target 612345 (*TCL*- POs), TechPoint 732067 (**TD**-), Replacebase 426311 (R-). (iParts4u is 723192 if wanted.)
// MobileSentrix has no POs or products yet: put its vendor id in SUPPLIERS once it exists in Syncro.
const DEFAULT_SUPPLIERS = "Target:612345,TechPoint:732067,Replacebase:426311,MobileSentrix:,iParts4u:723192,Other:";

export function loadConfig() {
  const dataDir = env("DATA_DIR", "./data");
  return {
    port: num("PORT", 3000),
    httpsPort: num("HTTPS_PORT", 3443), // phones need https for the camera; 0 turns it off
    dataDir,
    dbFile: path.join(dataDir, "stocktake.db"),
    appPassword: env("APP_PASSWORD"), // optional; blank = no login (shop network only)

    syncro: {
      subdomain: env("SYNCRO_SUBDOMAIN", "technicalmerritt"),
      token: env("SYNCRO_API_TOKEN"),
      targetVendorId: num("TARGET_VENDOR_ID", 612345),
      suppliers: parseSuppliers(env("SUPPLIERS", DEFAULT_SUPPLIERS)),
      /** Products sync from Syncro into the local cache this often. */
      refreshMinutes: num("SYNCRO_REFRESH_MINUTES", 60),
    },

    target: {
      account: env("TARGET_ACCOUNT"),
      securityCode: env("TARGET_SECURITY_CODE"),
      url: env("TARGET_XML_URL", "https://xml.targetcomponents.co.uk/tcxmlv3.asp"),
      /** Optional: the feed project's downloaded Target product file (CSV), shared into this container. */
      feedFile: env("TARGET_FEED_FILE"),
      /** Daily STOCKCHECKALL snapshot hour (local time). */
      snapshotHour: num("TARGET_SNAPSHOT_HOUR", 6),
    },

    pricing: {
      vatRate: num("VAT_RATE", 20),
      tiers: parseTiers(env("PRICING_TIERS", "5:2.5,10:2.2,20:1.9,50:1.65,100:1.5,200:1.4,500:1.3,*:1.22")),
      minRetail: num("PRICE_MIN_RETAIL", 7.99),
      ending: num("PRICE_ENDING", 0.99), // round up to the next £x.99
    },

    barcode: {
      provider: env("BARCODE_PROVIDER", "none") as "none" | "barcodelookup" | "upcitemdb" | "goupc",
      apiKey: env("BARCODE_API_KEY"),
    },

    ai: {
      apiKey: env("ANTHROPIC_API_KEY"),
      model: env("AI_MODEL", "claude-opus-5-5"),
    },

    mail: {
      host: env("SMTP_HOST", "smtp.office365.com"),
      port: num("SMTP_PORT", 587),
      user: env("SMTP_USER"),
      pass: env("SMTP_PASS"),
      from: env("MAIL_FROM") || env("SMTP_USER"),
      to: env("MAIL_TO") || env("SMTP_USER"),
    },

    basket: {
      /** Off until you've done the one-cheap-PO test. */
      enabled: bool("BASKET_ENABLED", false),
      pollMinutes: num("BASKET_POLL_MINUTES", 5),
      keyword: env("BASKET_KEYWORD", "BASKET").toUpperCase(),
      /** Warn when Target's live cost differs from the Syncro cost by more than this. */
      priceWarnPercent: num("PRICE_WARN_PERCENT", 3),
      trackingEnabled: bool("TRACKING_ENABLED", false),
      /** Hours of the day (local) to check ORDERSTATUS for ordered POs. */
      trackingHours: env("TRACKING_HOURS", "9,13,17"),
      deliveryMethod: env("TARGET_DELIVERY_METHOD"), // optional, as named in the Target manual
    },
    tz: env("TZ", "Europe/London"),
  };
}

export type Config = ReturnType<typeof loadConfig>;
