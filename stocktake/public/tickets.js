/* Price tickets page. Plain JS, no build step. */
"use strict";

const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const money = (v) => (v == null || v === "" ? "no price" : `£${Number(v).toFixed(2)}`);
const FLAGS = ["", "New in", "Offer", "Best seller", "Refurbished", "Last one", "Staff pick"];

let state = { tickets: [], brand: {}, addons: [], sizes: [], styles: [], ai: false };
let ticked = new Set();
let openId = null;

async function api(path, body) {
  let r;
  try { r = await fetch(path, body === undefined ? {} : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }); }
  catch { throw new Error("Can't reach the stock take app. Check you're on the shop Wi-Fi, then try again."); }
  if (r.status === 401) { location.href = "/login"; throw new Error("Log in"); }
  const j = await r.json().catch(() => ({ error: "The app gave an answer that couldn't be read. Try again." }));
  if (!r.ok || j.error) throw new Error(j.error || "Something went wrong. Try again.");
  return j;
}
let toastTimer;
/** Problems stay on screen until closed; the rest clear by themselves. */
function toast(msg, kind = "ok") {
  const t = $("#toast");
  t.className = kind;
  t.setAttribute("role", kind === "bad" ? "alert" : "status");
  t.innerHTML = `<span>${esc(msg)}</span>`;
  if (kind === "bad") { const x = document.createElement("button"); x.textContent = "Close"; x.onclick = () => (t.hidden = true); t.appendChild(x); }
  t.hidden = false;
  clearTimeout(toastTimer);
  if (kind !== "bad") toastTimer = setTimeout(() => (t.hidden = true), Math.max(4000, msg.length * 70));
}
async function run(fn) { try { return await fn(); } catch (e) { toast(e.message, "bad"); } }
/** A yes/no question in the page, not the browser's small pop-up. */
function sure(title, text, ok = "Yes") {
  return new Promise((resolve) => {
    const d = document.createElement("dialog");
    d.className = "sheet";
    d.innerHTML = `<form method="dialog"><h3>${esc(title)}</h3><p>${esc(text)}</p><div class="row"><button value="cancel">Cancel</button><button value="ok" class="primary">${esc(ok)}</button></div></form>`;
    document.body.appendChild(d);
    d.addEventListener("close", () => { const v = d.returnValue === "ok"; d.remove(); resolve(v); });
    d.showModal();
  });
}
const debounce = (fn, ms = 250) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };

// ---------------- tickets ----------------
function render() {
  $("#count").textContent = state.tickets.length;
  $("#tickets").innerHTML = state.tickets.length ? state.tickets.map((t) => {
    const notes = [];
    if (t.gone) notes.push(`<span class="badge warn">Switched off in Syncro</span>`);
    if (t.price == null) notes.push(`<span class="badge warn">No price in Syncro</span>`);
    if (t.priceChanged) notes.push(`<span class="badge warn">Price changed: print again</span>`);
    else if (!t.printedAt) notes.push(`<span class="badge">Not printed yet</span>`);
    else notes.push(`<span class="badge ok">Printed ${new Date(t.printedAt).toLocaleDateString("en-GB")}</span>`);
    if (t.quantity <= 0) notes.push(`<span class="badge">None in stock</span>`);
    if (t.data.banner) notes.push(`<span class="badge warn">${esc(t.data.banner)}</span>`);
    return `<li class="tk" data-id="${t.id}">
      <input type="checkbox" class="pick" aria-label="Print ${esc(t.data.headline)}" ${ticked.has(t.id) ? "checked" : ""} ${t.gone ? "disabled" : ""}>
      <div class="grow"><div class="name"><b>${esc(t.data.headline)}</b></div>
        <div class="muted small">${esc(t.name)}${t.location ? ` · ${esc(t.location)}` : ""} · ${t.addons.length} add-on(s)</div><div>${notes.join("")}</div></div>
      <div class="qty">${money(t.price)}</div>
      <button class="btnEdit small">${openId === t.id ? "Close" : "Edit"}</button>
      ${openId === t.id ? editor(t) : ""}
    </li>`;
  }).join("") : `<li class="muted">No tickets yet. Search for a product above.</li>`;
  $("#tickAll").checked = state.tickets.length > 0 && state.tickets.every((t) => t.gone || ticked.has(t.id));
}

function editor(t) {
  const d = t.data;
  const custom = d.flag && !FLAGS.includes(d.flag);
  return `<div class="edit">
    <label>Headline <input class="eHead" maxlength="90" value="${esc(d.headline)}"></label>
    <label>Selling points, one per line. Add a colon for a smaller line underneath, e.g. <b>16GB: Memory</b>. Put the most important first. A4, A5 and A6 show up to 8, 6 and 6; A7 shows 4. The print page warns you if one doesn't fit.
      <textarea class="eBullets" rows="6">${esc(d.bullets.join("\n"))}</textarea></label>
    ${state.ai ? `<button class="btnAi small">Rewrite as selling points (AI)</button>` : ""}
    <div class="row">
      <label>Corner flag <select class="eFlag">${FLAGS.map((f) => `<option ${f === d.flag ? "selected" : ""} value="${esc(f)}">${f || "None"}</option>`).join("")}${custom ? `<option selected value="${esc(d.flag)}">${esc(d.flag)}</option>` : ""}</select></label>
      <label>Was price (optional) <input class="eWas" inputmode="decimal" placeholder="e.g. 149.99" value="${d.was ?? ""}"></label>
    </div>
    <div class="row">
      <label>Model / part code (optional) <input class="eCode" maxlength="30" placeholder="e.g. 83A100H9UK" value="${esc(d.code ?? "")}"></label>
      <label class="row" style="align-self:end"><input type="checkbox" class="eExtras" ${d.extras ? "checked" : ""}> Show the accessories bar</label>
    </div>
    <label>Deal banner (leave blank for none) <input class="eBanner" list="dealList" maxlength="24" placeholder="e.g. SALE" value="${esc(d.banner ?? "")}"></label>
    <label>Size when its display area is printed <select class="eSize">${[["", "Decide for me (A5 for big items, A6 for the rest)"], ["a4", "A4"], ["a5", "A5"], ["a6", "A6"], ["a7", "A7"]].map(([v, n]) => `<option value="${v}" ${(d.size || "") === v ? "selected" : ""}>${n}</option>`).join("")}</select></label>
    <div class="small muted">Only put a "was" price if you really sold it at that price recently.</div>
    <div style="margin-top:8px"><b>Add-ons on this ticket</b> <span class="muted small">(A4 and A5 show 3, A6 2, A7 1, in this order)</span>
      ${state.addons.filter((a) => !a.missing && a.id !== t.id).map((a) => `<label class="row"><input type="checkbox" class="eAddon" value="${a.id}" ${d.addons.includes(a.id) ? "checked" : ""} style="width:auto"> ${esc(a.label)} <span class="muted">+ ${money(a.price)}</span></label>`).join("") || `<div class="muted small">No add-ons set up yet. Add some under "Add-ons you offer".</div>`}
    </div>
    <div class="row" style="margin-top:8px"><button class="btnSave primary">Save</button><button class="btnPreview">Preview</button><span class="spacer"></span><button class="btnRemove">Remove ticket</button></div>
  </div>`;
}

const readEditor = (li) => ({
  headline: $(".eHead", li).value,
  bullets: $(".eBullets", li).value.split("\n").map((s) => s.trim()).filter(Boolean),
  flag: $(".eFlag", li).value,
  was: $(".eWas", li).value.trim() === "" ? null : Number($(".eWas", li).value.replace(/[£,\s]/g, "")),
  code: $(".eCode", li).value,
  extras: $(".eExtras", li).checked,
  size: $(".eSize", li).value,
  banner: $(".eBanner", li).value,
  // keep the add-on list order (the order they print in)
  addons: [...li.querySelectorAll(".eAddon:checked")].map((c) => Number(c.value)),
});

$("#tickets").addEventListener("click", (ev) => run(async () => {
  const li = ev.target.closest("li[data-id]");
  if (!li) return;
  const id = Number(li.dataset.id);
  if (ev.target.classList.contains("pick")) { ev.target.checked ? ticked.add(id) : ticked.delete(id); render(); return; }
  if (ev.target.classList.contains("btnEdit")) { openId = openId === id ? null : id; render(); return; }
  if (ev.target.classList.contains("btnSave")) { state = await api("/api/tickets/save", { productId: id, data: readEditor(li) }); openId = null; render(); toast("Saved"); return; }
  if (ev.target.classList.contains("btnPreview")) { state = await api("/api/tickets/save", { productId: id, data: readEditor(li) }); render(); window.open(`/tickets/print?ids=${id}&size=${$("#size").value}&style=${$("#style").value}${hookQuery()}`, "_blank"); return; }
  if (ev.target.classList.contains("btnRemove")) { if (!(await sure("Remove this ticket?", "The product stays in Syncro. Only the ticket and its wording go.", "Remove"))) return; ticked.delete(id); openId = null; state = await api("/api/tickets/remove", { productId: id }); render(); return; }
  if (ev.target.classList.contains("btnAi")) {
    ev.target.disabled = true; ev.target.textContent = "Writing…";
    try { const r = await api("/api/tickets/ai", { productId: id }); $(".eHead", li).value = r.headline; $(".eBullets", li).value = r.bullets.join("\n"); toast("Check the wording, then Save"); }
    finally { ev.target.disabled = false; ev.target.textContent = "Rewrite as selling points (AI)"; }
  }
}));
$("#tickAll").onchange = (e) => { ticked = new Set(e.target.checked ? state.tickets.filter((t) => !t.gone).map((t) => t.id) : []); render(); };

// ---------------- search ----------------
function searchBox(input, list, onPick) {
  input.addEventListener("input", debounce(() => run(async () => {
    const q = input.value.trim();
    if (q.length < 2) { list.innerHTML = ""; return; }
    const hits = await api(`/api/search?q=${encodeURIComponent(q)}`);
    list.innerHTML = hits.length ? hits.slice(0, 12).map((p) => `<li class="hit" data-id="${p.id}" data-name="${esc(p.description && p.description.length <= 60 ? p.description : p.name)}"><div class="grow"><div class="name">${esc(p.name)}</div><div class="muted small">${esc((p.description || "").slice(0, 90))}</div></div><div class="qty">${money(p.price_retail)}</div><button class="small">Add</button></li>`).join("") : `<li class="muted">Nothing found</li>`;
  })));
  list.addEventListener("click", (ev) => { const li = ev.target.closest("li[data-id]"); if (li) { onPick(Number(li.dataset.id), li.dataset.name); input.value = ""; list.innerHTML = ""; } });
}
searchBox($("#q"), $("#hits"), (id) => run(async () => { state = await api("/api/tickets/add", { productId: id }); ticked.add(id); openId = id; render(); }));

// ---------------- add-ons ----------------
function renderAddons() {
  $("#addons").innerHTML = state.addons.map((a, i) => `<li class="tk" data-i="${i}"><div class="grow">
      <label>What the customer reads <input class="aLabel" maxlength="60" value="${esc(a.label)}"></label>
      <label>Reason to buy <input class="aPitch" maxlength="80" value="${esc(a.pitch)}"></label>
      <label>Suggest for (words, separated by commas) <input class="aFor" maxlength="300" value="${esc(a.for)}" placeholder="laptop, desktop, pc"></label>
      <div class="small ${a.missing ? "err" : "muted"}">${a.missing ? "Not in Syncro any more" : `Syncro price ${money(a.price)}`} · product ${a.id}</div>
    </div><button class="aDel small">Remove</button></li>`).join("") + (state.addons.length ? `<li><button id="btnSaveAddons" class="primary">Save add-ons</button></li>` : "");
}
const readAddons = () => [...document.querySelectorAll("#addons li[data-i]")].map((li) => ({ id: state.addons[Number(li.dataset.i)].id, label: $(".aLabel", li).value, pitch: $(".aPitch", li).value, for: $(".aFor", li).value }));
$("#addons").addEventListener("click", (ev) => run(async () => {
  if (ev.target.classList.contains("aDel")) { const i = Number(ev.target.closest("li").dataset.i); state = await api("/api/tickets/addons", { addons: readAddons().filter((_, n) => n !== i) }); renderAddons(); render(); }
  if (ev.target.id === "btnSaveAddons") { state = await api("/api/tickets/addons", { addons: readAddons() }); renderAddons(); render(); toast("Add-ons saved"); }
}));
searchBox($("#aq"), $("#ahits"), (id, name) => run(async () => {
  if (state.addons.some((a) => a.id === id)) return toast("That's already an add-on");
  state = await api("/api/tickets/addons", { addons: [...readAddons(), { id, label: name, pitch: "", for: "" }] });
  renderAddons(); render();
}));

// ---------------- branding ----------------
function renderBrand() {
  const b = state.brand;
  $("#bName").value = b.name; $("#bTagline").value = b.tagline; $("#bPromise").value = b.promise; $("#bExtras").value = b.extras; $("#bContact").value = b.contact;
  $("#bPrimary").value = b.primary || "#1d3557"; $("#bAccent").value = b.accent || "#e63946"; $("#bLogo").checked = b.logo;
}
const saveBrand = () => run(async () => {
  state = await api("/api/tickets/brand", { name: $("#bName").value, tagline: $("#bTagline").value, promise: $("#bPromise").value, extras: $("#bExtras").value, contact: $("#bContact").value, primary: $("#bPrimary").value, accent: $("#bAccent").value, logo: $("#bLogo").checked });
  renderBrand(); toast("Branding saved");
});
$("#btnSaveBrand").onclick = saveBrand;
$("#logo").onerror = () => { $("#logo").hidden = true; $("#noLogo").hidden = false; $("#btnFromLogo").disabled = true; };

/** The main colours in the logo, most used first. Skips white, black, greys and see-through pixels. */
function logoColours(img) {
  const c = document.createElement("canvas");
  const scale = Math.min(1, 160 / Math.max(img.naturalWidth, img.naturalHeight));
  c.width = Math.max(1, Math.round(img.naturalWidth * scale)); c.height = Math.max(1, Math.round(img.naturalHeight * scale));
  const g = c.getContext("2d");
  g.drawImage(img, 0, 0, c.width, c.height);
  const px = g.getImageData(0, 0, c.width, c.height).data;
  const buckets = new Map();
  let dark = 0, total = 0;
  for (let i = 0; i < px.length; i += 4) {
    const [r, gr, b, a] = [px[i], px[i + 1], px[i + 2], px[i + 3]];
    if (a < 200) continue;
    total++;
    const max = Math.max(r, gr, b), min = Math.min(r, gr, b);
    if (max < 60) { dark++; continue; }
    if (min > 225 || max - min < 40) continue;
    const key = `${r >> 4},${gr >> 4},${b >> 4}`;
    const e = buckets.get(key) ?? { n: 0, r: 0, g: 0, b: 0 };
    e.n++; e.r += r; e.g += gr; e.b += b; buckets.set(key, e);
  }
  const hex = (e) => "#" + [e.r, e.g, e.b].map((v) => Math.round(v / e.n).toString(16).padStart(2, "0")).join("");
  const rgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
  const far = (a, b) => { const [x, y] = [rgb(a), rgb(b)]; return Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2]) > 70; };
  const out = [];
  for (const e of [...buckets.values()].sort((a, b) => b.n - a.n)) {
    const h = hex(e);
    if (out.every((o) => far(o, h))) out.push(h);
    if (out.length === 5) break;
  }
  if (total && dark / total > 0.2) out.push("#111111");
  return out;
}
function pickFromLogo(quiet) {
  let cols = [];
  try { cols = logoColours($("#logo")); } catch { /* logo not loaded */ }
  if (!cols.length) { if (!quiet) toast("Couldn't read colours from the logo. Pick them by hand."); return false; }
  $("#bPrimary").value = cols[0];
  $("#bAccent").value = cols[1] || cols[0];
  $("#swatches").innerHTML = `<span class="muted small" style="flex-basis:100%">Colours in your logo. Use one as:</span>` + cols.map((c, i) => `<span class="swgroup"><span class="sw" style="background:${c}" role="img" aria-label="Logo colour ${i + 1}"></span><button data-c="${c}" data-to="bPrimary" aria-label="Use logo colour ${i + 1} as the main colour">Main</button><button data-c="${c}" data-to="bAccent" aria-label="Use logo colour ${i + 1} as the highlight colour">Highlight</button></span>`).join("");
  return true;
}
$("#btnFromLogo").onclick = () => { if (pickFromLogo(false)) toast("Colours picked. Tap Save branding to keep them."); };
$("#swatches").addEventListener("click", (ev) => { const b = ev.target.closest("button[data-c]"); if (b) { $(`#${b.dataset.to}`).value = b.dataset.c; toast("Colour set. Tap Save branding to keep it."); } });

// ---------------- print ----------------
$("#btnPrint").onclick = () => run(async () => {
  const ids = state.tickets.filter((t) => ticked.has(t.id) && !t.gone).map((t) => t.id);
  if (!ids.length) return toast("Tick the tickets to print first", "attn");
  await printTickets(ids, $("#size").value, parseInt($("#copies").value, 10) || 1);
});
async function printTickets(ids, size, copies = 1) {
  const win = window.open("", "_blank"); // opened straight away so the browser doesn't block it
  try { win.document.write("<p style='font:18px system-ui;padding:24px'>Checking today's prices in Syncro…</p>"); } catch { /* blocked: carry on in this tab */ }
  try {
    state = await api("/api/tickets/refresh", { ids });
    await api("/api/tickets/printed", { ids });
    state = await api("/api/tickets");
  } catch (e) { win?.close(); throw e; }
  const url = `/tickets/print?ids=${ids.join(",")}&size=${size}&style=${$("#style").value}${hookQuery(size)}&copies=${copies}`;
  if (win) win.location = url; else location.href = url;
  render();
}
const hookQuery = (size = $("#size").value) => (size === "hook" ? `&hw=${Number($("#hw").value) || 70}&hh=${Number($("#hh").value) || 40}` : `&orient=${$("#orient").value}`);
const showHook = () => { $("#hookDims").hidden = $("#size").value !== "hook"; $("#orientRow").hidden = $("#size").value === "hook"; };
try { $("#orient").value = localStorage.getItem("st.ticketOrient") || "portrait"; } catch { /* private mode */ }
$("#orient").onchange = () => { try { localStorage.setItem("st.ticketOrient", $("#orient").value); } catch { /* private mode */ } };
$("#size").onchange = () => { showHook(); try { localStorage.setItem("st.ticketSize", $("#size").value); } catch { /* private mode */ } };
for (const id of ["hw", "hh"]) $("#" + id).onchange = () => { try { localStorage.setItem("st." + id, $("#" + id).value); } catch { /* private mode */ } };

// ---------------- deal banners and seasonal theme ----------------
const tickedIds = () => state.tickets.filter((t) => ticked.has(t.id)).map((t) => t.id);
const setBanner = (banner) => run(async () => {
  const ids = tickedIds();
  if (!ids.length) return toast("Tick the tickets first", "attn");
  state = await api("/api/tickets/banner", { ids, banner }); render();
  toast(banner ? `"${banner}" banner on ${ids.length} ticket(s)` : `Banner taken off ${ids.length} ticket(s)`);
});
$("#btnBanner").onclick = () => { const b = $("#bulkBanner").value.trim(); if (!b) return toast("Type or pick the banner words first"); setBanner(b); };
$("#btnNoBanner").onclick = () => setBanner("");
function renderTheme() {
  const b = state.brand;
  $("#dealList").innerHTML = (state.deals || []).map((d) => `<option value="${esc(d)}">`).join("");
  $("#theme").innerHTML = `<option value="">None</option>` + state.themes.map((t) => `<option value="${t.key}">${esc(t.name)}</option>`).join("");
  $("#theme").value = b.theme || "";
  $("#themeText").value = b.themeText || "";
  $("#themeUntil").value = b.themeUntil || "";
  showThemeWords();
  const t = state.themes.find((x) => x.key === b.theme);
  $("#themeNow").textContent = !t ? "(off)" : state.themeOn ? `(${t.name} is on${b.themeUntil ? ` until ${new Date(b.themeUntil).toLocaleDateString("en-GB")}` : ""})` : `(${t.name} ended)`;
}
function showThemeWords() { const t = state.themes.find((x) => x.key === $("#theme").value); $("#themeText").placeholder = t ? t.text : "Pick a theme first"; }
$("#theme").onchange = () => { $("#themeText").value = ""; showThemeWords(); };
$("#btnSaveTheme").onclick = () => run(async () => {
  state = await api("/api/tickets/brand", { theme: $("#theme").value, themeText: $("#themeText").value, themeUntil: $("#themeUntil").value });
  renderTheme(); toast($("#theme").value ? "Theme saved. It's on every ticket you print from now." : "Theme off");
});

// ---------------- whole areas ----------------
let areas = [], kinds = {};
const SIZE_WORDS = { a4: "A4", a5: "A5", a6: "A6", a7: "A7", hook: "hook tags" };
function renderAreas() {
  const cur = $("#area").value;
  $("#area").innerHTML = areas.length ? areas.map((a) => `<option value="${esc(a.name)}">${esc(a.name)} (${a.inStock} in stock)</option>`).join("") : `<option value="">No locations set in Syncro yet</option>`;
  if (areas.some((a) => a.name === cur)) $("#area").value = cur;
  showArea();
}
function showArea() {
  const a = areas.find((x) => x.name === $("#area").value);
  $("#areaKind").innerHTML = `<option value="">Choose…</option>` + Object.entries(kinds).map(([k, n]) => `<option value="${k}">${esc(n)}</option>`).join("");
  $("#areaKind").value = a?.kind || "";
  $("#areaNote").textContent = !a ? "" : !a.kind ? "Choose how this area is ticketed. It's remembered for next time." : a.guessed ? "Guessed from the area's name. Change it if that's wrong; it's remembered." : "";
  $("#areaPlan").innerHTML = "";
}
$("#area").onchange = showArea;
$("#areaKind").onchange = () => run(async () => {
  ({ areas, kinds } = await api("/api/tickets/area/kind", { area: $("#area").value, kind: $("#areaKind").value }));
  renderAreas();
});
$("#btnArea").onclick = () => run(async () => {
  const area = $("#area").value;
  const r = await api("/api/tickets/area/prepare", { area });
  state = r; render();
  if (r.kind === "none") { $("#areaPlan").innerHTML = `<li class="muted">This area is set to no tickets.</li>`; return; }
  if (!r.groups.length) { $("#areaPlan").innerHTML = `<li class="muted">Nothing in stock in this area.</li>`; return; }
  $("#areaPlan").innerHTML = (r.added ? `<li class="muted small">${r.added} new ticket(s) added to your list below. Check the wording before printing if you like.</li>` : "") +
    r.groups.map((g, i) => `<li class="row"><b style="flex:1">${g.ids.length} × ${SIZE_WORDS[g.size]}</b><button class="primary btnAreaPrint" data-i="${i}">Print</button></li>`).join("");
  $("#areaPlan").onclick = (ev) => {
    const b = ev.target.closest(".btnAreaPrint");
    if (b) run(() => printTickets(r.groups[Number(b.dataset.i)].ids, r.groups[Number(b.dataset.i)].size));
  };
});

// ---------------- start ----------------
(async () => {
  await run(async () => { state = await api("/api/tickets"); });
  $("#size").innerHTML = state.sizes.map((s) => `<option value="${s.key}">${esc(s.name)}</option>`).join("");
  let saved = "a5";
  try { saved = localStorage.getItem("st.ticketSize") || "a5"; } catch { /* private mode */ }
  $("#size").value = saved;
  try { $("#hw").value = localStorage.getItem("st.hw") || 70; $("#hh").value = localStorage.getItem("st.hh") || 40; } catch { /* private mode */ }
  showHook();
  $("#style").innerHTML = state.styles.map((s) => `<option value="${s.key}">${esc(s.name)}</option>`).join("");
  try { $("#style").value = localStorage.getItem("st.ticketStyle") || "block"; } catch { /* private mode */ }
  $("#style").onchange = () => { try { localStorage.setItem("st.ticketStyle", $("#style").value); } catch { /* private mode */ } };
  // On a phone the print choices fold away into one line, so the bar doesn't cover the list.
  const sum = () => {
    const pick = (id) => ($(id).selectedOptions[0]?.textContent || "").replace(/\s*\(.*\)/, "");
    $("#printSum").textContent = `${pick("#size")}${$("#orientRow").hidden ? "" : `, ${pick("#orient").toLowerCase()}`}, ${pick("#style")}${Number($("#copies").value) > 1 ? `, ${$("#copies").value} copies` : ""} (change)`;
  };
  $("#printOpts").open = matchMedia("(min-width: 900px)").matches;
  $("#printOpts").addEventListener("change", sum);
  sum();
  render(); renderAddons(); renderBrand(); renderTheme();
  await run(async () => { ({ areas, kinds } = await api("/api/tickets/areas")); renderAreas(); });
})();
