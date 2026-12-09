/* Stock take scanner. Plain JS, no build step. */
"use strict";

const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
/** Short display title: the description when it is a short product name, else the Syncro name (phone parts keep spec sheets in the description). */
const title = (p) => (p.description && p.description.length <= 80 && !/\n/.test(p.description) ? p.description : p.name);
const money = (v) => (v == null || v === "" ? "" : `£${Number(v).toFixed(2)}`);
const isTouch = matchMedia("(pointer: coarse)").matches;
const store = {
  get(k, d) { try { const v = localStorage.getItem("st." + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem("st." + k, JSON.stringify(v)); } catch { /* private mode */ } },
};

let state = null; // /api/state
let mult = 1;
let busy = false;

async function api(path, body, method) {
  const opts = body instanceof FormData
    ? { method: "POST", body }
    : body !== undefined ? { method: method || "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {};
  const r = await fetch(path, opts);
  if (r.status === 401) { location.href = "/login"; throw new Error("Log in"); }
  const j = await r.json().catch(() => ({ error: `HTTP ${r.status}` }));
  if (!r.ok || j.error) throw new Error(j.error || `HTTP ${r.status}`);
  return j;
}

// ---------------- toast ----------------
let toastTimer;
function toast(msg, undo) {
  const t = $("#toast");
  t.innerHTML = `<span>${esc(msg)}</span>`;
  if (undo) {
    const b = document.createElement("button");
    b.textContent = "Undo";
    b.onclick = async () => { t.hidden = true; await doUndo(undo); };
    t.appendChild(b);
  }
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), undo ? 8000 : 4000);
}
async function doUndo(ids) {
  try {
    for (const id of [].concat(ids).reverse()) await api("/api/undo", { changeId: id });
    toast("Undone");
  } catch (e) { toast(e.message); }
  await refresh();
}

// ---------------- views ----------------
function go(view) {
  document.querySelectorAll(".view").forEach((v) => (v.hidden = v.id !== `view-${view}`));
  if (view === "review") loadReview();
  if (view === "menu") loadMenu();
  if (view === "scan") focusScan();
}
document.querySelectorAll("[data-go]").forEach((b) => (b.onclick = () => go(b.dataset.go)));

function focusScan() {
  if (isTouch) return; // don't pop the phone keyboard
  setTimeout(() => $("#scan")?.focus(), 30);
}

// ---------------- state ----------------
async function refresh() {
  state = await api("/api/state");
  const s = state.session;
  $("#noSession").hidden = Boolean(s);
  $("#scanArea").hidden = !s;
  $("#btnReview").hidden = !s;
  $("#sessionInfo").textContent = s ? `${s.name} · ${state.totals.items} items · ${state.totals.units} units` : "";
  $("#shelfVal").textContent = area() || "tap to set";
  $("#chipShelf").classList.toggle("primary", Boolean(area()));
  const last = state.recent[0];
  $("#resumeNote").hidden = !last;
  if (last) $("#resumeNote").textContent = `Last counted: ${title(last)}${last.location ? ` · in ${last.location}` : ""} · ${ago(last.updated_at)}`;
  $("#multVal").textContent = mult;
  const ul = $("#recent");
  ul.innerHTML = "";
  $("#recentTitle").hidden = !state.recent.length;
  for (const r of state.recent) {
    const li = document.createElement("li");
    li.innerHTML = `<span class="grow name">${esc(title(r))}${r.created_new ? ' <span class="badge ok">new</span>' : ""}</span><span class="qty">${r.counted}</span>`;
    li.onclick = () => openProduct(r.id);
    ul.appendChild(li);
  }
}

$("#btnStart").onclick = async () => {
  const name = prompt("Name this stock take", `Stock take ${new Date().toLocaleDateString("en-GB")}`);
  if (name === null) return;
  await api("/api/session/start", { name });
  await refresh();
  focusScan();
};

/** The area being counted (e.g. "iPhone drawer 3"). Kept on the server so phone and PC agree. */
const area = () => state?.session?.last_location || "";
function ago(iso) {
  const mins = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  if (!(mins >= 0)) return "";
  if (mins < 2) return "just now";
  if (mins < 60) return `${mins} minutes ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return `${hrs} hour${hrs > 1 ? "s" : ""} ago`;
  const days = Math.round(hrs / 24);
  return days === 1 ? "yesterday" : `${days} days ago`;
}
$("#chipShelf").onclick = async () => {
  const v = prompt("Where are you counting? (e.g. iPhone drawer 3)\nProducts you count get this as their location in Syncro, if they haven't got one. Leave blank for none.", area());
  if (v === null) return;
  try { await api("/api/session/area", { area: v.trim() }); await refresh(); } catch (e) { toast(e.message); }
  focusScan();
};
$("#chipMult").onclick = () => {
  const v = prompt("Multipack / outer box: how many items does one scan count as?", String(mult));
  if (v === null) return;
  mult = Math.max(1, parseInt(v, 10) || 1);
  $("#multVal").textContent = mult;
  $("#chipMult").classList.toggle("primary", mult > 1);
  focusScan();
};
const resetMult = () => { mult = 1; $("#multVal").textContent = 1; $("#chipMult").classList.remove("primary"); };

// ---------------- scanning ----------------
$("#scanForm").onsubmit = (e) => { e.preventDefault(); const v = $("#scan").value.trim(); $("#scan").value = ""; if (v) scan(v); };

// A USB scanner types fast. If keys arrive while focus is somewhere else (not a text field), send them to the scan box.
document.addEventListener("keydown", (e) => {
  const tag = (document.activeElement?.tagName || "").toLowerCase();
  if (["input", "textarea", "select"].includes(tag) || e.ctrlKey || e.metaKey || e.altKey) return;
  if ($("#view-scan").hidden || $("#scanArea").hidden) return;
  if (e.key.length === 1) { $("#scan").focus(); }
});

/** Phone cameras put a hidden type code like "]C1" in front of some barcodes. It isn't on the label. */
const cleanBarcode = (s) => String(s ?? "").replace(/[\x00-\x1f\x7f]/g, "").trim().replace(/^\][A-Za-z][0-9A-Za-z]/, "").trim();

async function scan(code) {
  code = cleanBarcode(code);
  if (!code) return;
  if (busy) return toast("Still saving the last item. Scan that one again.");
  busy = true;
  $("#result").innerHTML = `<div class="card muted">Looking up ${esc(code)}…</div>`;
  try {
    const r = await api("/api/scan", { code });
    if (r.kind === "found" && store.get("quick", false) && !r.product.serialized && mult === 1) {
      busy = false;
      return save(r.product, 1, []);
    }
    render(r);
  } catch (e) {
    $("#result").innerHTML = `<div class="card err">${esc(e.message)}</div>`;
    focusScan();
  } finally { busy = false; }
}

function render(r) {
  if (r.kind === "found") return renderFound(r.product, r.barcode);
  if (r.kind === "multiple") return renderMultiple(r);
  if (r.kind === "ignored") return renderIgnored(r);
  if (r.kind === "new") return renderNew(r);
}

function prodHead(p) {
  return `<div class="prod">${p.photo_url ? `<img src="${esc(p.photo_url)}" alt="">` : ""}
    <div class="grow"><div class="name">${esc(title(p))}</div>
    <div class="muted small">${esc(p.name)}${p.barcode ? ` · ${esc(p.barcode)}` : " · no barcode"}${p.extra_barcodes ? ` (+${p.extra_barcodes} other supplier barcode${p.extra_barcodes > 1 ? "s" : ""})` : ""}${p.location ? ` · ${esc(p.location)}` : ""}</div>
    <div class="small">Syncro says <b>${p.quantity}</b> in stock · ${money(p.price_retail)}</div>
    ${p.counted_this_session != null ? `<div class="small"><span class="badge ok">Counted ${p.counted_this_session} so far: this scan adds on</span></div>` : ""}
    ${p.disabled ? '<span class="badge warn">Disabled in Syncro</span>' : ""}
    ${!p.maintain_stock ? '<span class="badge warn">Stock not tracked in Syncro: counting it switches tracking on</span>' : ""}</div></div>`;
}

function renderFound(p, barcode) {
  const el = $("#result");
  const serial = p.serialized;
  el.innerHTML = `<div class="card">${prodHead(p)}
    ${serial ? `<label>Serial numbers (scan or type each, Enter after each)<input id="serialIn" placeholder="Serial number"></label><ul id="serials" class="list small"></ul>` : ""}
    <div class="countrow">
      <input id="qty" type="number" inputmode="numeric" min="0" value="${serial ? 0 : 1}" ${serial ? "readonly" : ""} aria-label="Count">
      <button id="btnSave" class="big primary">${p.counted_this_session != null ? "Add" : "Save"}${mult > 1 ? ` (× ${mult})` : ""}</button>
    </div>
    <div class="links">
      <button id="lnkLabel">Print label</button>
      ${barcode ? '<button id="lnkIgnore">Not stock: skip this item</button>' : ""}
    </div></div>`;
  const serials = [];
  const qty = $("#qty");
  if (serial) {
    const si = $("#serialIn");
    si.onkeydown = (e) => {
      if (e.key !== "Enter") return;
      e.preventDefault();
      const v = si.value.trim();
      si.value = "";
      if (!v) { if (serials.length) $("#btnSave").click(); return; }
      if (!serials.includes(v)) serials.push(v);
      $("#serials").innerHTML = serials.map((s) => `<li>${esc(s)}</li>`).join("");
      qty.value = serials.length;
    };
    if (!isTouch) si.focus();
  } else if (!isTouch) { qty.focus(); qty.select(); }
  qty.onkeydown = (e) => {
    if (e.key !== "Enter") return;
    e.preventDefault();
    // A long number here is the scanner reading the next item, not a count.
    if (qty.value.length >= 6) { const code = qty.value; qty.value = "1"; scan(code); return; }
    $("#btnSave").click();
  };
  $("#btnSave").onclick = () => save(p, Number(qty.value || 0), serials);
  $("#lnkLabel").onclick = () => printLabel(p.id);
  if (barcode) $("#lnkIgnore").onclick = () => ignore(barcode);
}

const saveKeys = {};
async function save(p, qty, serials) {
  if (busy) return;
  if (p.serialized && !serials.length) return toast("Scan or type a serial number for each one");
  busy = true;
  try {
    const a = area();
    const had = (p.location || "").trim();
    // Never change a location the product already has without asking.
    const replaceLocation = Boolean(a && had && had.toLowerCase() !== a.toLowerCase())
      && confirm(`Syncro has this in "${had}".\nChange its location to "${a}"?\n\n(The count saves either way.)`);
    // The same save tried again (after "can't reach Syncro", say) carries the same key, so it is never counted twice.
    const what = `${p.id}|${qty}|${mult}|${(serials || []).join(",")}`;
    saveKeys[what] ||= Math.random().toString(36).slice(2) + Date.now().toString(36);
    const r = await api("/api/save", { productId: p.id, qty, multiplier: mult, serials, location: a, replaceLocation, key: saveKeys[what] });
    delete saveKeys[what];
    const name = title(r.product);
    toast(`${name}: ${r.oldQty} → ${r.newQty}`, r.changeIds);
    if (r.warnings?.length) alert(r.warnings.join("\n"));
    $("#result").innerHTML = "";
    resetMult();
    await refresh();
  } catch (e) { toast(e.message); }
  finally { busy = false; focusScan(); }
}

function renderMultiple(r) {
  const el = $("#result");
  el.innerHTML = `<div class="card"><h3>This barcode is on ${r.products.length} Syncro products</h3>
    <p class="muted small">Pick the right one. You can switch the others off so this doesn't happen again.</p>
    <ul class="list checks">${r.products.map((p, i) => `<li><input type="radio" name="dup" value="${p.id}" ${i === 0 ? "checked" : ""}>
      <span class="grow"><b>${esc(title(p))}</b><br><span class="muted small">#${p.id} · ${esc(p.name)} · qty ${p.quantity} · ${money(p.price_retail)}</span></span></li>`).join("")}</ul>
    <div class="row"><button id="btnUseOne" class="primary">Count this one</button><button id="btnUseDisable">Count this one, switch off the others</button></div></div>`;
  const chosen = () => r.products.find((p) => String(p.id) === $('input[name=dup]:checked').value);
  $("#btnUseOne").onclick = () => renderFound(chosen(), r.barcode);
  $("#btnUseDisable").onclick = async () => {
    const keep = chosen();
    const others = r.products.filter((p) => p.id !== keep.id);
    if (!confirm(`Switch off ${others.length} other product(s) and remove this barcode from them?\n\n${others.map((o) => o.description || o.name).join("\n")}`)) return;
    try { await api("/api/disable-duplicates", { keepId: keep.id, disableIds: others.map((o) => o.id) }); toast("Others switched off"); }
    catch (e) { toast(e.message); }
    renderFound(keep, r.barcode);
  };
}

function renderIgnored(r) {
  $("#result").innerHTML = `<div class="card"><b>${esc(r.barcode)}</b> is marked as not stock (${esc(r.reason)}), so it's skipped.
    <div class="links"><button id="lnkUnignore">Count it after all</button></div></div>`;
  $("#lnkUnignore").onclick = async () => { await api("/api/unignore", { barcode: r.barcode }); scan(r.barcode); };
  focusScan();
}

async function ignore(barcode) {
  const reason = prompt("Why isn't this stock? (e.g. customer item, used for repairs, not for sale)", "Not for sale");
  if (reason === null) return;
  await api("/api/ignore", { barcode, reason });
  toast("Marked as not stock. It'll be skipped from now on.");
  $("#result").innerHTML = "";
  focusScan();
}

async function printLabel(productId) {
  try {
    const { code } = await api("/api/label-code", { productId });
    const copies = prompt(`Print how many labels? (code ${code})`, "1");
    if (copies === null) return;
    let skip = 0;
    const fmt = store.get("labelFormat", "62x29");
    if (fmt.startsWith("a4")) skip = parseInt(prompt("Labels already used on this sheet (to skip)?", "0") || "0", 10) || 0;
    window.open(`/labels?ids=${productId}&format=${fmt}&copies=${parseInt(copies, 10) || 1}&skip=${skip}`, "_blank");
  } catch (e) { toast(e.message); }
}

// ---------------- new products ----------------
function supplierButtons(selected) {
  return `<div class="seg" id="supSeg">${state.suppliers.map((s) => `<button type="button" data-k="${esc(s.key)}" class="${s.key === selected ? "on" : ""}">${esc(s.name)}</button>`).join("")}</div>
    <label id="supOtherWrap" ${selected === "other" ? "" : "hidden"}>Who's the supplier?<input id="nSupName" list="supOtherList" placeholder="e.g. Mobile Parts UK" autocomplete="off"></label>
    <datalist id="supOtherList">${(state.otherSuppliers || []).map((n) => `<option value="${esc(n)}">`).join("")}</datalist>`;
}

function renderNew(r, opts = {}) {
  const f = r.prefill;
  const src = { target: '<span class="badge ok">Found at Target</span>', barcodedb: `<span class="badge">From ${esc(f.provider || "barcode database")}</span>`, photo: '<span class="badge">Read from photo: check it</span>', manual: '<span class="badge warn">Not found anywhere</span>' }[f.source];
  const el = $("#result");
  el.innerHTML = `<div class="card">
    <h3>${r.barcode ? `Not in Syncro: ${esc(r.barcode)}` : "New product (no barcode)"}</h3>
    <div>${src}${f.target_stock != null ? ` <span class="badge">${f.target_stock} at Target</span>` : ""}</div>
    ${r.lookups?.length ? `<div class="muted small">${r.lookups.map(esc).join(" · ")}</div>` : ""}
    <div id="matchBox"></div>
    ${f.source === "manual" || f.source === "barcodedb" ? `<button id="btnPhoto" class="big" style="width:100%;margin-top:10px">📷 Photo of the box</button>` : ""}
    ${f.image_url ? `<div class="prod" style="margin-top:10px"><img src="${esc(f.image_url)}" alt=""></div>` : ""}
    <label>Name<input id="nName" value="${esc(f.name)}" maxlength="120"></label>
    <label>Description<textarea id="nDesc">${esc(f.description)}</textarea></label>
    <label>Supplier${supplierButtons(f.supplier)}</label>
    <div class="row">
      <label style="flex:1">Cost ex VAT<input id="nCost" type="number" step="0.01" inputmode="decimal" value="${f.cost ?? ""}"></label>
      <label style="flex:1">Retail inc VAT<input id="nRetail" type="number" step="0.01" inputmode="decimal" value="${f.retail ?? ""}"></label>
    </div>
    <div class="muted small">Don't know the cost? Leave both blank and keep scanning. You can price everything in one go from Review.</div>
    <div class="muted small" id="suggest">${f.source === "target" && f.retail ? "Retail suggested from Target cost: change it if you like." : ""}</div>
    <details><summary>More</summary>
      <label class="row"><input type="checkbox" id="nSerial"> Has serial numbers (laptops etc.)</label>
      <label>Category<input id="nCat" value="${esc(f.category || "")}"></label>
      <label>Condition<select id="nCond"><option>New</option><option>Refurbished</option><option>Used</option></select></label>
    </details>
    <div class="countrow">
      <input id="nQty" type="number" inputmode="numeric" min="0" value="1" aria-label="Count">
      <button id="btnAdd" class="big primary">Add to Syncro${mult > 1 ? ` (× ${mult})` : ""}</button>
    </div>
    ${r.barcode ? '<div class="links"><button id="lnkFind">Already in Syncro (e.g. same part, other supplier): find it</button><button id="lnkIgnore2">Not stock: skip this barcode</button></div>' : ""}
  </div>`;
  let supplier = f.supplier || null;
  $("#supSeg").onclick = (e) => {
    const b = e.target.closest("button"); if (!b) return;
    supplier = b.dataset.k;
    $("#supSeg").querySelectorAll("button").forEach((x) => x.classList.toggle("on", x === b));
    $("#supOtherWrap").hidden = supplier !== "other";
    if (supplier === "other") $("#nSupName").focus();
  };
  $("#nCost").onchange = async () => {
    const cost = $("#nCost").value;
    if (!cost || $("#nRetail").value) return;
    const { retail } = await api("/api/price", { cost });
    if (retail) { $("#nRetail").value = retail; $("#suggest").textContent = "Retail suggested from cost (same rules as the Target feed): change it if you like."; }
  };
  showMatches(r.matches || [], r.barcode);
  if ($("#btnPhoto")) $("#btnPhoto").onclick = () => takePhoto(r);
  if ($("#lnkIgnore2")) $("#lnkIgnore2").onclick = () => ignore(r.barcode);
  if ($("#lnkFind")) $("#lnkFind").onclick = () => openSearch(r.barcode);
  $("#btnAdd").onclick = async () => {
    if (!supplier) return toast("Tap the supplier");
    const supplierName = supplier === "other" ? $("#nSupName").value.trim() : "";
    if (supplier === "other" && !supplierName) { $("#nSupName").focus(); return toast("Type who the supplier is"); }
    const serialized = $("#nSerial").checked;
    let serials = [];
    if (serialized) {
      const s = prompt("Serial numbers, separated by commas or spaces");
      if (s === null) return;
      serials = s.split(/[\s,]+/).filter(Boolean);
    }
    if (busy) return;
    busy = true;
    try {
      const res = await api("/api/create", {
        barcode: r.barcode || "", name: $("#nName").value, description: $("#nDesc").value, long_description: f.long_description,
        supplier, supplierName, cost: $("#nCost").value, retail: $("#nRetail").value, qty: Number($("#nQty").value || 0), multiplier: mult,
        location: area(), image_url: f.image_url, target_stockcode: f.target_stockcode,
        category: $("#nCat").value, serialized, serials, condition: $("#nCond").value,
      });
      toast(`Added ${res.product.name} (${res.newQty})`, res.changeIds);
      if (res.warnings?.length) alert(res.warnings.join("\n"));
      resetMult();
      await refresh();
      if (!r.barcode) {
        $("#result").innerHTML = `<div class="card">Added. Print a barcode label so it scans next time?<div class="row" style="margin-top:8px"><button id="btnLbl" class="primary">Print label</button><button id="btnNoLbl">Not now</button></div></div>`;
        $("#btnLbl").onclick = () => { printLabel(res.product.id); $("#result").innerHTML = ""; focusScan(); };
        $("#btnNoLbl").onclick = () => { $("#result").innerHTML = ""; focusScan(); };
      } else { $("#result").innerHTML = ""; focusScan(); }
    } catch (e) { toast(e.message); }
    finally { busy = false; }
  };
  if (!isTouch) $(f.name ? "#nQty" : "#nName").focus();
}

function showMatches(matches, barcode) {
  const box = $("#matchBox");
  if (!box) return;
  if (!matches.length) { box.innerHTML = ""; return; }
  box.innerHTML = `<div class="matches"><b>Already in Syncro?</b> <span class="muted small">Use one of these instead of making a duplicate.</span>
    <ul class="list">${matches.map((m) => `<li><span class="grow"><span class="name">${esc(title(m))}</span><br>
      <span class="muted small">${esc(m.reason || "")} · ${esc(m.name)} · ${m.barcode ? `barcode ${esc(m.barcode)}` : "no barcode"} · qty ${m.quantity}</span></span>
      <button data-id="${m.id}">${barcode ? (m.barcode ? "Same part, add as extra barcode" : "Link barcode") : "Count this"}</button></li>`).join("")}</ul></div>`;
  box.querySelectorAll("button[data-id]").forEach((b) => (b.onclick = async () => {
    const m = matches.find((x) => String(x.id) === b.dataset.id);
    try {
      if (barcode && !m.barcode) {
        const p = await api("/api/link", { productId: m.id, barcode });
        toast(`Barcode linked to ${p.name}`);
        renderFound(p, barcode);
      } else if (barcode) {
        // Same part from another supplier: this box's barcode will scan to the same product from now on.
        const p = await api("/api/alias", { productId: m.id, barcode });
        toast("Extra barcode added: both boxes now count as this product");
        renderFound(p, barcode);
      } else renderFound(m, m.barcode || "");
    } catch (e) { toast(e.message); }
  }));
}

function takePhoto(r) {
  if (!state.features.ai) return toast("Photo reading needs the AI key set up (ANTHROPIC_API_KEY)");
  const input = $("#photoInput");
  input.value = "";
  input.onchange = async () => {
    const file = input.files[0];
    if (!file) return;
    toast("Reading the box…");
    try {
      const fd = new FormData();
      fd.append("photo", await shrink(file));
      const res = await api("/api/photo", fd);
      const rd = res.read;
      let prefill;
      if (res.target) {
        prefill = { source: "target", name: res.target.manupartcode || rd.syncro_name, description: res.target.description || rd.description, long_description: res.target.extendeddescription,
          supplier: "target", cost: res.target.cost_ex_vat, retail: res.target.suggested_retail, image_url: res.target.image_url, target_stockcode: res.target.stockcode, target_stock: res.target.stock, category: res.target.category };
      } else {
        prefill = { source: "photo", name: rd.syncro_name, description: rd.description, supplier: null, cost: null, retail: null, image_url: null, category: rd.category_guess };
      }
      renderNew({ ...r, prefill, matches: res.matches, lookups: rd.unsure?.length ? [`Not sure about: ${rd.unsure.join("; ")}`] : [] });
    } catch (e) { toast(e.message); }
  };
  input.click();
}

/** Phone photos are big: resize to 1600px JPEG before upload. */
async function shrink(file) {
  try {
    const img = await createImageBitmap(file);
    const scale = Math.min(1, 1600 / Math.max(img.width, img.height));
    const c = document.createElement("canvas");
    c.width = Math.round(img.width * scale); c.height = Math.round(img.height * scale);
    c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
    return await new Promise((res) => c.toBlob((b) => res(new File([b], "box.jpg", { type: "image/jpeg" })), "image/jpeg", 0.85));
  } catch { return file; }
}

// ---------------- no barcode ----------------
$("#btnNoBarcode").onclick = () => openSearch("");

/** Search Syncro. With a barcode: pick the product this box belongs to (link it, or add it as an extra barcode). */
function openSearch(barcode) {
  $("#result").innerHTML = `<div class="card"><h3>${barcode ? `Find the product for ${esc(barcode)}` : "No barcode"}</h3>
    <input id="nbSearch" placeholder="Search Syncro by name or part code" autocomplete="off">
    <ul id="nbResults" class="list"></ul>
    <button id="nbCreate" style="margin-top:8px">It's not in Syncro: create it</button></div>`;
  let t;
  $("#nbSearch").oninput = () => {
    clearTimeout(t);
    t = setTimeout(async () => {
      const q = $("#nbSearch").value.trim();
      if (q.length < 2) return ($("#nbResults").innerHTML = "");
      const list = await api(`/api/search?q=${encodeURIComponent(q)}`);
      if (barcode) { $("#nbResults").innerHTML = ""; const box = document.createElement("div"); box.id = "matchBox"; $("#nbResults").appendChild(box); showMatches(list, barcode); return; }
      $("#nbResults").innerHTML = list.map((p) => `<li data-id="${p.id}"><span class="grow"><span class="name">${esc(title(p))}</span><br>
        <span class="muted small">${esc(p.name)} · ${p.barcode ? esc(p.barcode) : "no barcode"} · qty ${p.quantity}</span></span><button>Count</button></li>`).join("") || '<li class="muted">Nothing found</li>';
      $("#nbResults").querySelectorAll("li[data-id]").forEach((li) => (li.onclick = () => renderFound(list.find((p) => String(p.id) === li.dataset.id), "")));
    }, 250);
  };
  $("#nbCreate").onclick = () => (barcode ? scan(barcode) : renderNew({ barcode: "", prefill: { source: "manual", name: $("#nbSearch").value, description: "", supplier: null, cost: null, retail: null, image_url: null }, matches: [], lookups: [] }));
  if (barcode) $("#nbCreate").textContent = "Back: it's a new product";
  $("#nbSearch").focus();
}

async function openProduct(id) {
  try { renderFound(await api(`/api/product/${id}`), ""); window.scrollTo(0, 0); } catch (e) { toast(e.message); }
}

// ---------------- camera ----------------
let cam = null;
$("#btnCamera").onclick = async () => {
  if (!window.isSecureContext) {
    return alert(`Phones only allow the camera over https.\nOpen https://${location.hostname}:${state.httpsPort || 3443} instead (accept the security warning once).`);
  }
  if (!window.Html5Qrcode) return toast("Camera scanner still loading, try again");
  $("#camWrap").hidden = false;
  const F = Html5QrcodeSupportedFormats;
  cam = new Html5Qrcode("cam", { formatsToSupport: [F.EAN_13, F.EAN_8, F.UPC_A, F.UPC_E, F.CODE_128, F.CODE_39, F.ITF, F.QR_CODE], experimentalFeatures: { useBarCodeDetectorIfSupported: true }, verbose: false });
  let last = "";
  try {
    await cam.start({ facingMode: "environment" }, { fps: 10, qrbox: (w, h) => ({ width: Math.floor(w * 0.9), height: Math.floor(Math.min(h * 0.5, w * 0.45)) }) }, async (text) => {
      if (text === last || busy) return;
      last = text;
      navigator.vibrate?.(60);
      await stopCam();
      scan(text);
    });
  } catch (e) { toast(`Camera: ${e.message || e}`); stopCam(); }
};
async function stopCam() { try { await cam?.stop(); cam?.clear(); } catch { /* already stopped */ } cam = null; $("#camWrap").hidden = true; }
$("#btnCamClose").onclick = stopCam;

// ---------------- review ----------------
async function loadReview() {
  try {
    const r = await api("/api/review");
    $("#reviewSynced").textContent = `Syncro products last loaded ${state.productsSyncedAt ? new Date(state.productsSyncedAt).toLocaleString("en-GB") : "never"}.`;
    $("#unscannedCount").textContent = r.unscanned.filter((p) => p.in_scope).length;
    const inScope = r.areas.filter((a) => a.inScope);
    const outside = r.areas.filter((a) => !a.inScope).reduce((n, a) => n + a.remaining, 0);
    $("#areas").innerHTML = r.wholeShop ? '<li class="muted">No "Counting in" area was set, so this list covers the whole shop.</li>' : inScope.map((a) => `<li><span class="grow">${esc(a.area)}</span><span class="muted">${a.counted} counted</span>&nbsp;·&nbsp;${a.remaining ? `<b>${a.remaining} not yet</b>` : '<span class="badge ok">done</span>'}</li>`).join("")
      + (outside ? `<li class="muted">${outside} product${outside > 1 ? "s" : ""} elsewhere in the shop (not part of this stock take): listed at the bottom, not ticked</li>` : "");
    let lastArea = null;
    $("#unscanned").innerHTML = r.unscanned.map((p) => {
      const a = (p.physical_location || "").trim();
      const key = `${p.in_scope}|${a.toLowerCase()}`;
      const head = key !== lastArea ? `<li class="muted small"><b>${esc(a || "No location in Syncro")}</b>${p.in_scope ? "" : " · not part of this stock take"}</li>` : "";
      lastArea = key;
      return head + `<li><input type="checkbox" value="${p.id}" ${p.in_scope ? "checked" : ""} ${p.in_scope ? "" : 'data-outside="1"'}><span class="grow name">${esc(title(p))}<br><span class="muted small">${esc(p.name)}${p.physical_location ? ` · ${esc(p.physical_location)}` : ""}</span></span><span class="qty">${p.quantity}</span></li>`;
    }).join("") || '<li class="muted">None. Everything in stock was scanned.</li>';
    $("#btnZero").hidden = !r.unscanned.length;
    $("#countedCount").textContent = r.counted.length;
    $("#counted").innerHTML = r.counted.map((c) => `<li><span class="grow name">${esc(title(c))}</span><span class="muted small">was ${c.qty_before}</span><span class="qty">${c.counted}</span></li>`).join("");
    $("#createdCount").textContent = r.created.length;
    $("#created").innerHTML = r.created.map((c) => `<li><span class="grow name">${esc(title(c))}</span><span class="qty">${c.counted}</span></li>`).join("");
    renderUnpriced(r.unpriced || []);
    const label = { tracking: "Stock tracking on", price: "Prices", alias: "Extra barcode", quantity: "Quantity", create: "Created", upc: "Barcode", location: "Location", disable: "Switched off", serial: "Serial added" };
    $("#changes").innerHTML = r.changes.map((c) => `<li><span class="grow small"><b>${esc(label[c.kind] || c.kind)}</b> ${esc(c.name || `#${c.product_id}`)}<br>
      <span class="muted">${new Date(c.at).toLocaleString("en-GB")}${c.kind === "quantity" ? ` · ${esc(c.old_value)} → ${esc(c.new_value)}` : c.kind === "price" ? ` · ${priceChange(c)}` : ""}</span></span>
      ${c.undone_at ? '<span class="muted small">undone</span>' : c.kind !== "serial" ? `<button data-undo="${c.id}">Undo</button>` : ""}</li>`).join("") || '<li class="muted">No changes yet</li>';
    $("#changes").querySelectorAll("[data-undo]").forEach((b) => (b.onclick = async () => { if (confirm("Undo this change?")) { await doUndo(Number(b.dataset.undo)); loadReview(); } }));
  } catch (e) { toast(e.message); }
}
// ---------------- needs a price ----------------
let unpricedList = [];
const supplierOf = (ids) => (state.suppliers || []).find((x) => x.vendorId && ids.includes(x.vendorId))?.name || "";
function priceChange(c) {
  try {
    const o = JSON.parse(c.old_value || "{}"), w = JSON.parse(c.new_value || "{}");
    return `cost ${money(o.cost) || "–"} → ${money(w.cost) || "–"}, retail ${money(o.retail) || "–"} → ${money(w.retail) || "–"}`;
  } catch { return ""; }
}
function renderUnpriced(list) {
  unpricedList = list;
  $("#priceCard").hidden = !list.length && !$("#pricePreview").innerHTML;
  $("#unpricedCount").textContent = list.length;
  $("#unpriced").innerHTML = list.map((p) => `<li><span class="grow name">${esc(title(p))}<br><span class="muted small">#${p.id} · ${esc(p.barcode || "no barcode")}${supplierOf(p.vendor_ids) || p.other_supplier ? ` · ${esc(supplierOf(p.vendor_ids) || p.other_supplier)}` : ""}</span></span>
    <span class="small">${p.cost == null ? '<span class="err">no cost</span>' : money(p.cost)}<br>${p.retail == null ? '<span class="err">no retail</span>' : money(p.retail)}</span></li>`).join("");
}
$("#btnCopyPrices").onclick = async () => {
  const cell = (v) => String(v ?? "").replace(/[|\t\n]+/g, " ").trim();
  const lines = [
    "Please find my trade cost for each item below. I'm logged in to the supplier's website in this browser.",
    "- Look in my order history first and use the price I last paid. If I've never ordered it, use the price shown to me when logged in.",
    "- Match by the barcode/SKU first (Replacebase SKUs look like RBSKU12345), then by name.",
    "- If the Supplier column is blank or says Other, don't search for it: first ask me who the supplier is for each of those items, and wait for my answer.",
    "- Cost must be EX VAT, per single item. If the site only shows a price inc VAT, divide it by 1.2. If it's a multi-pack, divide by the pack size.",
    "- Leave Retail inc VAT blank: my stock app works it out from the cost.",
    "- Never guess. If you can't find an item or aren't sure it's the same product, leave its cost blank.",
    "Reply with this table, same columns, ID column unchanged, Cost ex VAT filled in as a plain number (e.g. 14.20). Under the table, list any items you left blank and why, without any prices in that list.",
    "",
    "ID | Name | Barcode | Supplier | Cost ex VAT | Retail inc VAT",
    ...unpricedList.map((p) => [p.id, cell(title(p)), cell(cleanBarcode(p.barcode)), cell(supplierOf(p.vendor_ids) || p.other_supplier), p.cost ?? "", p.retail ?? ""].join(" | ")),
  ];
  const text = lines.join("\n");
  try { await navigator.clipboard.writeText(text); toast(`Copied ${unpricedList.length} item(s)`); }
  catch { $("#pricePaste").value = text; toast("Couldn't copy automatically: the list is in the box, select it and copy"); }
};
let pendingPrices = [];
$("#btnCheckPrices").onclick = async () => {
  const text = $("#pricePaste").value.trim();
  if (!text) return toast("Paste the prices first");
  try {
    const r = await api("/api/prices/preview", { text });
    pendingPrices = r.rows;
    $("#pricePreview").innerHTML = (r.rows.length ? `<ul class="list small">${r.rows.map((x) => `<li><span class="grow">${esc(x.name)}<br><span class="muted">cost ${money(x.oldCost) || "–"} → <b>${money(x.cost) || "–"}</b> · retail ${money(x.oldRetail) || "–"} → <b>${money(x.retail) || "–"}</b>${x.retailSuggested ? " (suggested)" : ""}</span></span></li>`).join("")}</ul>
      <button id="btnApplyPrices" class="primary">Save ${r.rows.length} price(s) to Syncro</button>` : '<p class="muted">No prices found in that text.</p>')
      + r.problems.map((p) => `<div class="warnbox">${esc(p)}</div>`).join("");
    if ($("#btnApplyPrices")) $("#btnApplyPrices").onclick = async () => {
      if (!confirm(`Save ${pendingPrices.length} price(s) to Syncro? Each one can be undone.`)) return;
      $("#btnApplyPrices").disabled = true;
      try {
        const res = await api("/api/prices/apply", { rows: pendingPrices.map((x) => ({ id: x.id, cost: x.cost, retail: x.retail })) });
        toast(`${res.ok.length} priced${res.failed.length ? `, ${res.failed.length} failed` : ""}`);
        if (res.failed.length) alert(res.failed.map((f) => `#${f.id}: ${f.error}`).join("\n"));
        $("#pricePaste").value = ""; $("#pricePreview").innerHTML = ""; pendingPrices = [];
      } catch (e) { toast(e.message); }
      loadReview();
    };
  } catch (e) { toast(e.message); }
};

// "Tick all" only covers this stock take's areas; anything elsewhere has to be ticked one by one.
$("#tickAll").onchange = () => $("#unscanned").querySelectorAll("input:not([data-outside])").forEach((i) => (i.checked = $("#tickAll").checked));
$("#btnZero").onclick = async () => {
  const ids = [...$("#unscanned").querySelectorAll("input:checked")].map((i) => Number(i.value));
  if (!ids.length) return toast("Nothing ticked");
  if (!confirm(`Set ${ids.length} product(s) to 0 in Syncro?\nEach change can be undone from this screen.`)) return;
  $("#btnZero").disabled = true;
  try {
    // in batches of 20, so a long list shows progress and a dropped connection only loses the batch in hand
    const r = { ok: [], failed: [], skipped: [] };
    for (let i = 0; i < ids.length; i += 20) {
      $("#btnZero").textContent = `Setting to 0… ${i} of ${ids.length}`;
      const part = await api("/api/zero", { ids: ids.slice(i, i + 20) });
      r.ok.push(...part.ok); r.failed.push(...part.failed); r.skipped.push(...(part.skipped || []));
    }
    toast(`${r.ok.length} set to 0${r.skipped.length ? `, ${r.skipped.length} left alone (counted since)` : ""}${r.failed.length ? `, ${r.failed.length} failed` : ""}`);
    if (r.failed.length) alert(r.failed.map((f) => `#${f.id}: ${f.error}`).join("\n"));
  } catch (e) { toast(e.message); }
  $("#btnZero").disabled = false; $("#btnZero").textContent = "Set ticked items to 0";
  await refresh(); loadReview();
};
$("#btnRefreshReview").onclick = async () => {
  toast("Loading products from Syncro (about a minute)…");
  try { const r = await api("/api/sync/products", {}); toast(`${r.products} products loaded`); } catch (e) { toast(e.message); }
  await refresh(); loadReview();
};
$("#btnFinish").onclick = async () => {
  if (!confirm("Finish this stock take?\n\nNothing in Syncro changes, and the ticks above are not used. Your next scan starts a new stock take. Undo still works from the log.")) return;
  await api("/api/session/finish", {});
  await refresh(); go("scan");
};

// ---------------- menu ----------------
async function loadMenu() {
  const f = state.features;
  const tick = (ok, label, extra = "") => `<div>${ok ? "✅" : "⚪"} ${label}${extra ? ` <span class="muted">${esc(extra)}</span>` : ""}</div>`;
  $("#status").innerHTML = tick(f.syncro, "Syncro", `${state.productCount} products, loaded ${state.productsSyncedAt ? new Date(state.productsSyncedAt).toLocaleString("en-GB") : "never"}`)
    + tick(f.target, "Target XML") + tick(f.barcode, "Barcode database", f.barcode || "none set") + tick(f.ai, "Box photo reading (AI)");
  $("#labelFormat").innerHTML = state.labelFormats.map((l) => `<option value="${l.key}">${esc(l.name)}</option>`).join("");
  $("#labelFormat").value = store.get("labelFormat", "62x29");
  $("#quickMode").checked = store.get("quick", false);
  try {
    const b = await api("/api/baskets");
    $("#baskets").innerHTML = b.map((x) => `<li><span class="grow small"><b>PO ${esc(x.po_number || x.po_id)}</b> · ${esc(x.state)}${x.target_ref ? ` · ref ${esc(x.target_ref)}` : ""}<br>
      <span class="muted">${x.sent_at ? new Date(x.sent_at).toLocaleString("en-GB") : ""}${x.last_status ? ` · Target: ${esc(x.last_status)}` : ""}</span>
      ${(JSON.parse(x.warnings || "[]")).map((w) => `<div class="warnbox">${esc(w)}</div>`).join("")}</span><button data-raw="${x.po_id}">XML</button></li>`).join("") || '<li class="muted">No baskets yet</li>';
    $("#baskets").querySelectorAll("[data-raw]").forEach((btn) => (btn.onclick = async () => {
      const r = await api(`/api/baskets/${btn.dataset.raw}/raw`);
      $("#poPreview").innerHTML = `<p class="small">Sent:</p><pre>${esc((r.request_xml || "").replace(/<securitycode>.*<\/securitycode>/, "<securitycode>***</securitycode>"))}</pre><p class="small">Target replied:</p><pre>${esc(r.response_xml || "")}</pre>`;
    }));
  } catch (e) { $("#baskets").innerHTML = `<li class="err">${esc(e.message)}</li>`; }
}
$("#labelFormat").onchange = () => store.set("labelFormat", $("#labelFormat").value);
$("#quickMode").onchange = () => store.set("quick", $("#quickMode").checked);
$("#btnSyncProducts").onclick = async () => { toast("Loading products (about a minute)…"); try { const r = await api("/api/sync/products", {}); toast(`${r.products} products loaded`); } catch (e) { toast(e.message); } await refresh(); loadMenu(); };
$("#btnSyncTarget").onclick = async () => { toast("Loading Target stock list…"); try { const r = await api("/api/sync/target", {}); toast(`${r.products} Target products${r.feed ? `, ${r.feed} from the feed file` : ""}`); } catch (e) { toast(e.message); } };
$("#btnPoll").onclick = async () => { try { const r = await api("/api/baskets/poll", {}); toast(`${r.baskets.length} basket(s) made, ${r.tracking.length} order(s) checked`); loadMenu(); } catch (e) { toast(e.message); } };
$("#btnPreviewPO").onclick = async () => {
  const id = $("#poId").value.trim(); if (!id) return;
  $("#poPreview").innerHTML = '<p class="muted">Checking…</p>';
  try {
    const r = await api("/api/baskets/preview", { poId: id });
    $("#poPreview").innerHTML = `<p><b>PO ${esc(r.po.number || r.po.id)}</b> (${esc(r.po.status)})</p>
      <ul class="list small">${r.planned.map((l) => `<li><span class="grow">${l.quantity} × ${esc(l.name)}</span><span>${l.stockcode ? esc(l.stockcode) : '<span class="err">no code</span>'}${l.target_stock != null ? ` · ${l.target_stock} in stock · ${money(l.target_cost)}` : ""}</span></li>`).join("")}</ul>
      ${r.warnings.map((w) => `<div class="warnbox">${esc(w)}</div>`).join("")}
      ${r.xml ? `<details><summary>XML that would be sent</summary><pre>${esc(r.xml)}</pre></details>` : ""}
      ${r.po.status === "open" && r.toSend.length ? '<button id="btnSendPO" class="primary">Make the Target basket now</button>' : ""}`;
    if ($("#btnSendPO")) $("#btnSendPO").onclick = async () => {
      if (!confirm("Create this basket on Target? (It won't be submitted.)")) return;
      try { const s = await api("/api/baskets/send", { poId: id }); toast(s.ok ? `Basket made${s.reference ? `: ${s.reference}` : ""}` : "Basket failed: see warnings"); loadMenu(); } catch (e) { toast(e.message); }
    };
  } catch (e) { $("#poPreview").innerHTML = `<p class="err">${esc(e.message)}</p>`; }
};
$("#btnOrderLookup").onclick = async () => {
  const no = $("#orderNo").value.trim(); if (!no) return;
  $("#orderPreview").innerHTML = '<p class="muted">Asking Target…</p>';
  try {
    const r = await api(`/api/target/order/${encodeURIComponent(no)}`);
    const s = r.status;
    $("#orderPreview").innerHTML = `<p>${esc(r.message)}</p>
      <div class="small">Status: ${esc(s.status || s.result)}${s.dispatchDate ? ` · dispatched ${esc(s.dispatchDate)}` : ""}${s.trackingNumber ? ` · ${esc(s.courier || "")} ${esc(s.trackingNumber)}` : ""}</div>
      <ul class="list small">${r.lines.map((l) => `<li><span class="grow">${l.quantity} × ${esc(l.description || l.stockcode)}</span><span>${l.product_id ? "✅ in Syncro" : '<span class="err">not in Syncro</span>'}</span></li>`).join("")}</ul>
      <details><summary>Target's raw reply</summary><pre>${esc(s.raw)}</pre></details>
      ${r.lines.some((l) => l.product_id) ? '<button id="btnImport" class="primary">Create the Syncro PO</button>' : ""}`;
    if ($("#btnImport")) $("#btnImport").onclick = async () => {
      try { const res = await api("/api/target/import", { orderNumber: no }); toast(`PO ${res.po.number || res.po.id} created`); if (res.problems.length || res.missed.length) alert([...res.problems, ...res.missed].join("\n")); }
      catch (e) { toast(e.message); }
    };
  } catch (e) { $("#orderPreview").innerHTML = `<p class="err">${esc(e.message)}</p>`; }
};

// ---------------- start ----------------
// A startup problem shows as a message; it must never wipe the page (the screens are still needed).
refresh().catch((e) => toast(`Couldn't load: ${e.message}`)).finally(() => go("scan"));
