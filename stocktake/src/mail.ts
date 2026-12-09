import nodemailer from "nodemailer";
import type { Config } from "./config.js";
import { log } from "./log.js";

/** Sends a plain-text email via SMTP (Office 365: smtp.office365.com:587). Does nothing if SMTP isn't set up. */
export async function sendMail(cfg: Config["mail"], subject: string, text: string): Promise<boolean> {
  if (!cfg.user || !cfg.pass || !cfg.to) return false;
  try {
    const t = nodemailer.createTransport({
      host: cfg.host,
      port: cfg.port,
      secure: cfg.port === 465,
      requireTLS: cfg.port === 587,
      auth: { user: cfg.user, pass: cfg.pass },
      connectionTimeout: 15_000,
      greetingTimeout: 15_000,
      socketTimeout: 30_000,
    });
    await t.sendMail({ from: cfg.from, to: cfg.to, subject, text });
    return true;
  } catch (e) {
    log.warn("mail.failed", { error: (e as Error).message });
    return false;
  }
}
