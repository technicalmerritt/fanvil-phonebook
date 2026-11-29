/**
 * Printable barcode labels (Code 128). Opens as a web page; print it from the browser.
 * Formats: a single label for a label printer, or an A4 sheet (Avery L7651-style, 65 per sheet).
 */
import bwipjs from "bwip-js/node";

export const LABEL_FORMATS = {
  "62x29": { name: "Label printer 62 x 29 mm (Brother DK-11209)", w: 62, h: 29 },
  "57x32": { name: "Label printer 57 x 32 mm (Dymo 11354)", w: 57, h: 32 },
  "a4-65": { name: "A4 sheet, 65 labels 38.1 x 21.2 mm (L7651)", w: 38.1, h: 21.2, cols: 5, rows: 13, top: 10.7, left: 4.7, gapX: 2.5, gapY: 0 },
  "a4-21": { name: "A4 sheet, 21 labels 63.5 x 38.1 mm (L7160)", w: 63.5, h: 38.1, cols: 3, rows: 7, top: 15.1, left: 7.2, gapX: 2.5, gapY: 0 },
} as const;
export type LabelFormat = keyof typeof LABEL_FORMATS;

/** Code a product gets when it has no barcode of its own: TM + Syncro id. Scans back to the same product. */
export const generatedCode = (productId: number) => `TM${productId}`;

export function barcodeSvg(text: string): string {
  return bwipjs.toSVG({ bcid: "code128", text, scale: 2, height: 9, includetext: false, paddingwidth: 0, paddingheight: 0 });
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

export function labelPage(
  items: { code: string; name: string; price?: number | null }[],
  format: LabelFormat,
  opts: { copies?: number; skip?: number } = {},
): string {
  const f = LABEL_FORMATS[format] ?? LABEL_FORMATS["62x29"];
  const copies = Math.max(1, Math.min(200, opts.copies ?? 1));
  const list = items.flatMap((i) => Array.from({ length: copies }, () => i));
  const label = (i: { code: string; name: string; price?: number | null }) => `
    <div class="label">
      <div class="name">${esc(i.name.slice(0, 48))}</div>
      <div class="bc">${barcodeSvg(i.code)}</div>
      <div class="foot"><span>${esc(i.code)}</span>${i.price ? `<b>£${i.price.toFixed(2)}</b>` : ""}</div>
    </div>`;
  const small = f.h < 25;
  const css = `
    *{box-sizing:border-box;margin:0;padding:0}
    body{font-family:Arial,Helvetica,sans-serif;color:#000;background:#fff}
    .label{width:${f.w}mm;height:${f.h}mm;padding:${small ? 1 : 2}mm ${small ? 1.5 : 2.5}mm;display:flex;flex-direction:column;overflow:hidden}
    .name{font-size:${small ? 6 : 8}pt;line-height:1.1;max-height:${small ? 2.2 : 3}em;overflow:hidden}
    .bc{flex:1;display:flex;align-items:center;min-height:0}
    .bc svg{width:100%;height:100%}
    .foot{display:flex;justify-content:space-between;font-size:${small ? 6 : 8}pt}
    .noprint{padding:12px;font-size:14px;background:#eef}
    .noprint button{font-size:16px;padding:8px 16px}
    @media print{.noprint{display:none}}`;
  let body: string;
  let page: string;
  if ("cols" in f) {
    page = `@page{size:A4;margin:0}`;
    const per = f.cols * f.rows;
    const skip = Math.max(0, Math.min(per - 1, opts.skip ?? 0));
    const cells = [...Array(skip).fill(null), ...list];
    const sheets: string[] = [];
    for (let s = 0; s < cells.length; s += per) {
      sheets.push(
        `<div class="sheet">${cells
          .slice(s, s + per)
          .map((c) => (c ? label(c) : `<div class="label"></div>`))
          .join("")}</div>`,
      );
    }
    body = sheets.join("");
    page += `.sheet{width:210mm;height:297mm;padding:${f.top}mm 0 0 ${f.left}mm;display:grid;grid-template-columns:repeat(${f.cols},${f.w}mm);grid-auto-rows:${f.h}mm;column-gap:${f.gapX}mm;row-gap:${f.gapY}mm;page-break-after:always}`;
  } else {
    page = `@page{size:${f.w}mm ${f.h}mm;margin:0}.label{page-break-after:always}`;
    body = list.map(label).join("");
  }
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Labels</title>
  <style>${css}${page}</style></head><body>
  <div class="noprint">${esc(f.name)} · ${list.length} label(s). Set the printer's paper size to match and scale to 100%.
  <button onclick="print()">Print</button></div>${body}
  <script>setTimeout(()=>print(),400)</script></body></html>`;
}
