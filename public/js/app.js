import { CONVERT, DOC_TYPES, GST_STATE_CODES, LEVELS, MASTERS, MODULES, PRODUCT_CATEGORIES, ROLES, addCategories, gstStateCode, gstTaxType, gstTotals, periodFilter, segmentChoice, segmentFilter, segmentPill } from "./fields.js";
import { imageToCanvas, readImage, readPdf, readScannedPdf, readSheet } from "./pdfread.js";
import { invoicePages } from "./invoice.js";
import { morePages } from "./more.js";
import { linkOldPanel, linksPanel, payStatus } from "./links.js";
import { docPrint } from "./docprint.js";
import { ewayPage } from "./eway.js";
import { attachSuggest } from "./suggest.js";
import { saveWorkbook } from "./download.js";
import { loadXLSX } from "./xlsx.js";
import { bankPages } from "./bank.js";
import { planPages } from "./plan.js";
import { proformaButton, proformaPages } from "./proforma.js";
import { costingPages } from "./costing.js";
import { stockCheckPage } from "./stockcheck.js";
import { DASHBOARDS, renderBrief, renderDash } from "./dash.js";
import { applyTheme, mountThemeBtn, themeBtnHtml } from "./theme.js";
import { startUpdateCheck } from "./update.js";
import { mountSearch, searchHtml } from "./search.js";
import { IN_POPUP, popupHashChange, popupPageShown } from "./popup.js";
import { bellHtml, forgetDevice, homeBanner, mountBell, startNotifications, stopNotifications, wireHomeBanner } from "./notify.js";

// ------------------------------------------------------------------ helpers
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const h = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const money = (n) => (n === null || n === undefined || n === "" ? "" : Number(n).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
const numStr = (n) => (n === null || n === undefined || n === "" ? "" : String(+Number(n).toFixed(4)));
const qtyTxt = (n) => Number(n || 0).toLocaleString("en-IN", { maximumFractionDigits: 3 });
const num = (v) => { const n = parseFloat(String(v ?? "").replace(/,/g, "")); return Number.isNaN(n) ? 0 : n; };

let S = { user: null, perms: {}, settings: {}, defaultPw: false };
let flashes = [], shownFlashes = [];
const flash = (msg, kind = "ok") => flashes.push({ msg, kind });

class ApiError extends Error {
  constructor(status, data) { super(data?.error || (data?.errors || []).join(" ") || `Error ${status}`); this.status = status; this.data = data; }
}

async function api(method, path, body, raw = false) {
  const opts = { method, headers: { "x-requested-with": "ray-erp" }, credentials: "same-origin" };
  if (body !== undefined) {
    if (raw) { opts.body = body; opts.headers["content-type"] = "application/pdf"; }
    else { opts.body = JSON.stringify(body); opts.headers["content-type"] = "application/json"; }
  }
  const res = await fetch(path, opts);
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== "/api/login") { S.user = null; location.hash = "#/login"; throw new ApiError(401, data); }
  // Stock checks: the server lists what looks wrong (stock below zero, goods counted twice). Show it; "Save anyway" sends again.
  if (res.status === 409 && Array.isArray(data.warnings) && body && typeof body === "object" && !raw && !body.confirm_warnings) {
    if (await warnDialog(data.warnings)) return api(method, path, { ...body, confirm_warnings: true });
    throw new ApiError(409, { error: "Not saved. Nothing was changed." });
  }
  if (!res.ok) throw new ApiError(res.status, data);
  return data;
}

/** A box on the page (not a browser popup) listing stock warnings. Resolves true for "Save anyway". */
function warnDialog(warnings) {
  return new Promise((resolve) => {
    const box = document.createElement("div");
    box.className = "warnmodal";
    box.innerHTML = `<div class="warnbox" role="alertdialog" aria-labelledby="wtitle">
      <h2 id="wtitle">⚠️ Please check before saving</h2>
      <ul>${warnings.map((w) => `<li>${h(w)}</li>`).join("")}</ul>
      <div class="buttons"><button type="button" class="btn" data-a="0">← Go back and fix</button>
        <button type="button" class="btn danger" data-a="1">Save anyway</button></div></div>`;
    document.body.append(box);
    box.querySelector("[data-a='0']").focus();
    box.addEventListener("click", (e) => {
      const a = e.target.closest("[data-a]")?.dataset.a;
      if (a === undefined && e.target !== box) return;
      box.remove(); resolve(a === "1");
    });
  });
}

const can = (module, level = "view") => LEVELS.indexOf(S.perms[module] || "none") >= LEVELS.indexOf(level);

function busy(btn, on, label) {
  if (!btn) return;
  if (on) { btn.dataset.label = btn.innerHTML; btn.disabled = true; btn.innerHTML = label || "Please wait…"; }
  else { btn.disabled = false; if (btn.dataset.label) btn.innerHTML = btn.dataset.label; }
}

// ------------------------------------------------------------------ install as an app
let installPrompt = null;
window.addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); installPrompt = e; addInstallButton(); });
function addInstallButton() {
  const who = document.querySelector("header.top .who");
  if (!installPrompt || !who || document.getElementById("install")) return;
  who.insertAdjacentHTML("beforebegin", '<button class="install-btn" id="install">⬇ Install app</button>');
  document.getElementById("install").onclick = async () => { installPrompt.prompt(); await installPrompt.userChoice; installPrompt = null; document.getElementById("install")?.remove(); };
}
window.addEventListener("appinstalled", () => { installPrompt = null; document.getElementById("install")?.remove(); });
if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});
if (!IN_POPUP) startUpdateCheck();

// ------------------------------------------------------------------ layout
function layout(body) {
  const r = location.hash;
  const on = (prefix) => (r.startsWith(prefix) ? "on" : "");
  const navGroup = (title, side, extra) => {
    const links = Object.entries(DOC_TYPES).filter(([k, d]) => d.side === side && can(k)).map(([k, d]) => `<a href="#/d/${k}" class="${on("#/d/" + k)}">${d.icon} ${d.title}</a>`).join("") + extra;
    return links ? `<div class="sec">${title}</div>${links}` : "";
  };
  const side = `
    <a href="#/" class="${r === "#/" || r === "" ? "on" : ""}">🏠 Home</a>
    ${navGroup("Sales", "sales", can("sales_invoice") ? `<a href="#/invoices" class="${on("#/invoices")}">🧾 Sales Invoices</a>
      <a href="#/proforma" class="${on("#/proforma")}">📄 Proforma Invoices</a>` : "")}
    ${navGroup("Purchase", "purchase", can("vendor_invoice") ? `<a href="#/purchase-register" class="${on("#/purchase-register")}">📉 Purchase Register</a>` : "")}
    ${can("stock") || can("production") || can("sales_invoice") || can("accounts") || can("costing") ? '<div class="sec">Stock & Accounts</div>' : ""}
    ${can("stock") ? `<a href="#/stock" class="${on("#/stock")}">📊 Stock</a>` : ""}
    ${can("production") ? (() => { const m = /[?&]mod=as\b/.test(r) || (r.startsWith("#/production") && !/[?&]mod=pf\b/.test(r) && localStorage.getItem("prod_mod") === "as") ? "as" : "pf";
      const board = r.startsWith("#/production") && !r.startsWith("#/production/");
      return `<a href="#/production" class="${r.startsWith("#/production/") ? "on" : ""}">🏭 Production</a>
      <a href="#/production?mod=pf" class="subnav ${board && m === "pf" ? "on" : ""}">🔧 Pipe forming</a>
      <a href="#/production?mod=as" class="subnav ${board && m === "as" ? "on" : ""}">🔩 Assembly</a>`; })() : ""}
    ${can("sales_invoice") ? `<a href="#/sales-register" class="${on("#/sales-register")}">📈 Sales Register</a>` : ""}
    ${can("costing") ? `<a href="#/costing" class="${on("#/costing")}">💹 Profit & Material Cost</a>` : ""}
    ${can("accounts") ? `<a href="#/accounts" class="${on("#/accounts") || on("#/payments")}">💰 Accounts</a>
      <a href="#/bank" class="${on("#/bank")}">🏦 Bank</a>` : ""}
    <div class="sec">Masters</div>
    ${Object.entries(MASTERS).filter(([k]) => can(k)).map(([k, m]) => `<a href="#/m/${k}" class="${on("#/m/" + k)}">${m.icon} ${m.title}</a>`).join("")}
    ${can("users") ? `<div class="sec">Admin</div>
      <a href="#/users" class="${on("#/users")}">🔑 Users</a>
      <a href="#/permissions" class="${on("#/permissions")}">🛡️ Role Permissions</a>
      ${S.user.role === "Admin" ? `<a href="#/settings" class="${on("#/settings")}">⚙️ Company Settings</a>
        <a href="#/load-data" class="${on("#/load-data")}">📂 Load Old Records</a>
        <a href="#/stock-check" class="${on("#/stock-check")}">🩺 Stock check</a>` : ""}` : ""}`;
  document.body.innerHTML = `
    <header class="top">
      <button class="menu-btn" aria-label="Menu" onclick="document.body.classList.toggle('nav-open')">☰</button>
      <a class="brand" href="#/"><img src="/mark.png?v=2" alt=""> ${h(S.settings.company_name || "Ray Precicomp")} <span>ERP</span></a>
      ${searchHtml()}
      ${themeBtnHtml()}
      ${bellHtml()}
      <div class="who">${h(S.user.full_name)} · <b>${h(S.user.role)}</b> · <a href="#/password">Password</a> · <a href="#" id="logout">Log out</a></div>
    </header>
    <div class="layout"><nav class="side" onclick="document.body.classList.remove('nav-open')">${side}</nav>
    <main>${flashes.map((f) => `<div class="flash ${f.kind}">${h(f.msg)}</div>`).join("")}${body}</main></div>`;
  shownFlashes = flashes; flashes = [];
  addInstallButton();
  mountBell();
  mountSearch({ can, S, api });
  mountThemeBtn((t) => { if (S.user) S.user.theme = t; api("PUT", "/api/me/theme", { theme: t }).catch(() => {}); });
  $("#logout").onclick = async (e) => { e.preventDefault(); await forgetDevice(); stopNotifications(); await api("POST", "/api/logout", {}); S.user = null; location.hash = "#/login"; };
}

export const segmentSelect = segmentFilter;
const errorBox = (errs) => (errs?.length ? `<div class="flash error">${errs.map(h).join("<br>")}</div>` : "");

// ------------------------------------------------------------------ pages
const pages = {};

pages.login = () => {
  document.body.innerHTML = `
  <div class="login-box">
    <img src="/logo.png" alt="${h(S.settings.company_name || "Ray Precicomp")}" class="login-logo">
    <p class="muted">Sign in to the ERP</p>
    <div id="err"></div>
    <form id="f">
      <label>Username <input name="username" autofocus required autocomplete="username"></label>
      <label>Password <input name="password" type="password" required autocomplete="current-password"></label>
      <button class="btn primary wide">Sign in</button>
    </form>
  </div>`;
  $("#f").onsubmit = async (e) => {
    e.preventDefault();
    const btn = $("#f button");
    busy(btn, true, "Signing in…");
    try {
      await api("POST", "/api/login", Object.fromEntries(new FormData(e.target)));
      await loadMe();
      location.hash = "#/";
    } catch (err) {
      $("#err").innerHTML = errorBox([err.message]);
      busy(btn, false);
    }
  };
};

pages.dashboard = async () => {
  const quick = [
    can("sales_invoice", "edit") && ["#/invoices/new", "🧾 New Sales Invoice", "From a customer PO"],
    can("production") && ["#/production", "🏭 Production", can("production", "edit") ? "Plan, log what's made, trace" : "Planned vs done"],
    can("stock", "edit") && ["#/stock/entry", "📊 Stock Entry", "Opening, production, issue"],
    can("accounts", "edit") && ["#/payments/new?dir=in", "💰 Payment Received", "From a customer"],
    can("customer_po", "edit") && ["#/d/customer_po/upload", "⬆ Upload Customer PO", "PDF, Excel or photo → auto-fill"],
    can("vendor_invoice", "edit") && ["#/d/vendor_invoice/upload", "⬆ Upload Vendor Invoice", "PDF, Excel or photo → auto-fill"],
    can("products", "edit") && ["#/m/products/new", "＋ New Product", "Item code is automatic"],
  ].filter(Boolean);
  const views = Object.entries(DASHBOARDS).filter(([k, v]) => (k === "today" ? true : k === "admin" ? S.user.role === "Admin" : can(v.perm, v.level || "view"))).map(([k]) => k);
  const sp = new URLSearchParams(location.hash.split("?")[1] || "");
  const asked = sp.get("view");
  const view = views.includes(asked) ? asked : "today";
  // when the app opens on Home, index.html has already asked for today's brief; use that answer once
  const early = window.RAY_BRIEF; window.RAY_BRIEF = null;
  const d = view === "today" ? (early && !sp.toString() && await early.then((r) => (r && r.ok ? r.json() : null)).catch(() => null)) || await api("GET", "/api/brief?" + new URLSearchParams({ date: sp.get("date") || "" })) : await api("GET", `/api/dash/${view}`);
  layout(`
    <div class="head"><h1>Welcome, ${h(S.user.full_name)}</h1>
      ${views.length > 1 ? `<div class="tabs dtabs">${views.map((k) => `<a href="#/?view=${k}" class="${k === view ? "on" : ""}">${DASHBOARDS[k].icon} ${DASHBOARDS[k].label}</a>`).join("")}</div>` : ""}</div>
    ${S.defaultPw ? `<div class="flash error">You are using the default admin password. <a href="#/password">Change it now</a>.</div>` : ""}
    ${homeBanner()}
    <div class="quick slim">${quick.map(([href, t, s]) => `<a class="tile action" href="${href}"><b>${t}</b><span>${s}</span></a>`).join("")}</div>
    <div id="dashbody">${view === "today" ? renderBrief(d) : renderDash(view, d)}</div>`);
  wireHomeBanner();
  if (view === "today") wireBrief();
};

/** Today / Yesterday / date picker on the brief: reload the cards in place. */
function wireBrief() {
  const show = async (day) => {
    if (!day) return;
    const box = $("#dashbody");
    box.classList.add("loading");
    try {
      const d = await api("GET", "/api/brief?" + new URLSearchParams({ date: day }));
      box.innerHTML = renderBrief(d);
      history.replaceState(null, "", day === d.today ? "#/" : `#/?view=today&date=${d.day}`);
      wireBrief();
    } catch (err) { box.insertAdjacentHTML("afterbegin", errorBox([err.message])); }
    box.classList.remove("loading");
  };
  $("#dashbody").querySelectorAll(".segbtn button").forEach((b) => (b.onclick = () => show(b.dataset.day)));
  $("#brief-date").onchange = (e) => show(e.target.value);
};

pages.password = () => {
  layout(`<h1>Change password</h1><div id="err"></div>
    <form id="f" class="card narrow">
      <label>Current password <input name="current" type="password" required></label>
      <label>New password <input name="new" type="password" required minlength="6"></label>
      <label>Confirm new password <input name="confirm" type="password" required minlength="6"></label>
      <div class="buttons"><button class="btn primary">Change password</button></div>
    </form>`);
  $("#f").onsubmit = async (e) => {
    e.preventDefault();
    const v = Object.fromEntries(new FormData(e.target));
    if (v.new !== v.confirm) { $("#err").innerHTML = errorBox(["New passwords do not match."]); return; }
    try { await api("POST", "/api/password", v); await loadMe(); flash("Password changed."); location.hash = "#/"; }
    catch (err) { $("#err").innerHTML = errorBox([err.message]); }
  };
};

// ------------------------------------------------------------------ masters
pages.masterList = async (master) => {
  const m = MASTERS[master];
  const p = new URLSearchParams(location.hash.split("?")[1] || "");
  const qs = p.get("q") || "", show = p.get("show") || "active", flt = p.get("flt") || "";
  const { rows } = await api("GET", `/api/m/${master}?` + new URLSearchParams({ q: qs, show, flt }));
  const cols = m.fields.filter((f) => f.inList);
  layout(`
    <div class="head"><h1>${m.title} <small>(${rows.length})</small></h1>
      <div class="actions">
        ${can(master, "edit") ? `<a class="btn primary" href="#/m/${master}/new">＋ New ${m.singular}</a>
          <a class="btn" href="#/m/${master}/import">⬆ Import Excel / CSV</a>` : ""}
        <button class="btn" id="exx">⬇ Excel</button><button class="btn" id="exc">⬇ CSV</button>
      </div></div>
    <form class="filters" id="flt">
      <input name="q" value="${h(qs)}" placeholder="Search code, name, part no, GSTIN…">
      ${master === "products" ? `<select name="flt"><option value="">All products</option>
        <option value="sellable" ${flt === "sellable" ? "selected" : ""}>Sellable only</option>
        <option value="purchasable" ${flt === "purchasable" ? "selected" : ""}>Purchasable only</option>
        ${Object.entries(PRODUCT_CATEGORIES).map(([k, v]) => `<option value="${k}" ${flt === k ? "selected" : ""}>${k} - ${v}</option>`).join("")}
      </select>` : ""}
      <select name="show"><option value="active">Active</option><option value="all" ${show === "all" ? "selected" : ""}>Active + inactive</option></select>
      <button class="btn">Search</button>
    </form>
    <div class="scroll"><table class="grid">
      <tr><th>${master === "products" ? "Item Code" : "Code"}</th>${cols.map((f) => `<th>${h(f.label)}</th>`).join("")}</tr>
      ${rows.map((r) => `<tr class="click ${r.active ? "" : "inactive"}" data-href="#/m/${master}/${r.id}"><td><b>${h(r.code)}</b></td>
        ${cols.map((f) => `<td>${f.type === "check" ? (r[f.key] ? "✓" : "") : h(r[f.key])}</td>`).join("")}</tr>`).join("")
        || `<tr><td colspan="${cols.length + 1}" class="muted">Nothing here yet.${can(master, "edit") ? " Add one, or import from Excel / CSV." : ""}</td></tr>`}
    </table></div>`);
  const go = () => { location.hash = `#/m/${master}?` + new URLSearchParams(new FormData($("#flt"))); };
  $("#flt").onsubmit = (e) => { e.preventDefault(); go(); };
  $$("#flt select").forEach((s) => (s.onchange = go));
  const exportRows = async (fmt) => {
    const all = (await api("GET", `/api/m/${master}?show=all`)).rows;
    const aoa = [["Code", ...m.fields.map((f) => f.label)],
      ...all.map((r) => [r.code, ...m.fields.map((f) => (f.type === "check" ? (r[f.key] ? "Yes" : "No") : r[f.key] ?? ""))])];
    downloadSheet(aoa, m.title, `${master}.${fmt}`, fmt);
  };
  $("#exx").onclick = () => exportRows("xlsx");
  $("#exc").onclick = () => exportRows("csv");
};

function fieldInput(f, v, { locked = false } = {}) {
  if (f.type === "check") return `<label class="check"><input type="checkbox" name="${f.key}" ${v ? "checked" : ""}> ${h(f.label)}</label>`;
  let input;
  if (f.type === "textarea") input = `<textarea name="${f.key}" rows="2">${h(v)}</textarea>`;
  else if (f.type === "select")
    input = `<select name="${f.key}" ${locked ? "disabled" : ""}>${f.options.map(([val, lab]) => `<option value="${h(val)}" ${v === val ? "selected" : ""}>${h(lab)}</option>`).join("")}</select>`;
  else input = `<input name="${f.key}" value="${h(v)}" ${f.required ? "required" : ""} ${f.type === "number" ? 'inputmode="decimal"' : ""} ${f.key === "gstin" ? 'maxlength="15" class="upper"' : ""}>`;
  return `<label class="${f.type === "textarea" ? "full" : ""}">${h(f.label)}${f.required ? ' <span class="req">*</span>' : ""}${input}${f.help ? `<small>${h(f.help)}</small>` : ""}</label>`;
}

/** "＋ New category…" at the end of a category list: asks for a name and a 2-4 letter code, saves it, selects it. */
function newCategoryOption(sel) {
  if (!sel) return;
  sel.insertAdjacentHTML("beforeend", '<option value="__new">＋ New category…</option>');
  const label = sel.closest("label");
  label.insertAdjacentHTML("afterend", `<div class="card newcat full" hidden>
    <b>New product category</b>
    <div class="row"><label>Name<input id="nc_name" placeholder="e.g. Tooling &amp; Fixtures" maxlength="60"></label>
      <label>Code (item code prefix)<input id="nc_code" placeholder="e.g. TF" maxlength="4" class="upper" style="text-transform:uppercase"></label></div>
    <small class="muted">Items in it are numbered <span id="nc_eg">TF-00001</span>, TF-00002…</small><div id="nc_err"></div>
    <div class="buttons"><button type="button" class="btn primary" id="nc_add">Add category</button><button type="button" class="btn" id="nc_cancel">Cancel</button></div></div>`);
  const box = label.nextElementSibling;
  let prev = sel.value;
  sel.addEventListener("change", () => {
    if (sel.value === "__new") { box.hidden = false; $("#nc_name").focus(); } else { prev = sel.value; box.hidden = true; }
  });
  $("#nc_name").oninput = () => {
    if ($("#nc_code").dataset.typed) return;
    const words = $("#nc_name").value.toUpperCase().replace(/[^A-Z ]/g, " ").split(/\s+/).filter((w) => w && w !== "AND");
    $("#nc_code").value = (words.length > 1 ? words.slice(0, 3).map((w) => w[0]).join("") : (words[0] || "").slice(0, 2));
    $("#nc_eg").textContent = `${$("#nc_code").value || "TF"}-00001`;
  };
  $("#nc_code").oninput = () => { $("#nc_code").dataset.typed = "1"; $("#nc_eg").textContent = `${$("#nc_code").value.toUpperCase() || "TF"}-00001`; };
  box.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); $("#nc_add").click(); } });
  $("#nc_cancel").onclick = () => { sel.value = prev; box.hidden = true; };
  $("#nc_add").onclick = async (e) => {
    busy(e.target, true, "Adding…");
    try {
      const r = await api("POST", "/api/categories", { code: $("#nc_code").value, name: $("#nc_name").value });
      addCategories([r]);
      sel.querySelector('[value="__new"]').insertAdjacentHTML("beforebegin", `<option value="${h(r.code)}">${h(r.code)} - ${h(r.name)}</option>`);
      sel.value = prev = r.code; box.hidden = true; sel.dispatchEvent(new Event("change"));
      label.insertAdjacentHTML("beforeend", `<small class="ok nc_ok">✓ Category ${h(r.code)} - ${h(r.name)} added. It stays in the list for all products.</small>`);
    } catch (err) { $("#nc_err").innerHTML = errorBox([err.message]); }
    busy(e.target, false);
  };
}

// ------------------------------------------------------------------ quick create (pop-up)
// "＋ New customer / vendor / item…" at the top of a pick list opens a pop-up to make it
// without leaving the page; once saved it is added to the list(s) and picked.
const QUICK_WORD = { customers: "customer", vendors: "vendor", products: "item" };
/** Items made in-house: they have a material list (BOM). */
const MADE = ["FG", "SA", "CP"];
/** A short note at the bottom of the screen, for pages that don't redraw (e.g. after the pop-up). */
function toast(html, ms = 9000) {
  document.querySelector(".toast")?.remove();
  const t = document.createElement("div");
  t.className = "toast"; t.innerHTML = `<span>${html}</span><button type="button" title="Close">✕</button>`;
  document.body.append(t);
  t.querySelector("button").onclick = () => t.remove();
  setTimeout(() => t.remove(), ms);
}
const QUICK_SKIP = new Set(["notes", "active"]);
const newOpt = (master) => (can(master, "edit") ? `<option value="__new" class="qnew">＋ New ${QUICK_WORD[master]}…</option>` : "");

function quickCreate(master, preset = {}) {
  const m = MASTERS[master];
  return new Promise((resolve) => {
    const values = { category: "FG", uom: "NOS", gst_rate: 18, ...preset };
    const box = document.createElement("div");
    box.className = "warnmodal qmodal";
    box.innerHTML = `<div class="warnbox qbox" role="dialog" aria-labelledby="qtitle">
      <div class="qhead"><h2 id="qtitle">＋ New ${h(m.singular.toLowerCase())}</h2><button type="button" class="qx" data-q="close" title="Close">✕</button></div>
      <p class="muted small">${master === "products" ? "The item code" : "The code"} is made when you save: <b class="code" id="q_next">…</b>. It is then picked here for you.</p>
      <div id="q_err"></div>
      <form id="qf" class="form-grid">
        ${m.fields.filter((f) => !QUICK_SKIP.has(f.key)).map((f) => fieldInput(f, values[f.key])).join("")}
        <label class="check full warn" id="q_dup" hidden><input type="checkbox" name="confirm_dup"> Save anyway (it is a different one)</label>
        <div class="full buttons"><button type="button" class="btn" data-q="close">Cancel</button><button class="btn primary" id="q_save">💾 Save and pick</button></div>
      </form></div>`;
    document.body.append(box);
    document.body.classList.add("noscroll");
    const done = (rec) => { box.remove(); document.body.classList.remove("noscroll"); resolve(rec); };
    box.addEventListener("click", (e) => { if (e.target.closest("[data-q=close]")) done(null); });
    box.addEventListener("keydown", (e) => { if (e.key === "Escape") done(null); });
    const f = $("#qf", box);
    const showNext = async () => {
      const cat = master === "products" ? f.category.value : "";
      if (cat === "__new") return;
      try { $("#q_next", box).textContent = (await api("GET", `/api/next-code/${master}${cat ? `?category=${encodeURIComponent(cat)}` : ""}`)).code; } catch { $("#q_next", box).textContent = "—"; }
    };
    if (master === "products") { newCategoryOption(f.category); f.category.addEventListener("change", showNext); }
    showNext();
    if (f.gstin) f.gstin.addEventListener("input", () => {
      const g = f.gstin.value.trim().toUpperCase();
      if (!/^\d{2}[A-Z]{5}\d{4}[A-Z][A-Z0-9]{3}$/.test(g)) return;
      const name = Object.keys(GST_STATE_CODES).find((k) => GST_STATE_CODES[k] === Number(g.slice(0, 2)));
      const opt = name && [...f.state.options].find((o) => o.value.toLowerCase() === name);
      if (opt && !f.state.value) f.state.value = opt.value;
      if (f.pan && !f.pan.value) f.pan.value = g.slice(2, 12);
    });
    f.name.focus(); f.name.select();
    f.onsubmit = async (e) => {
      e.preventDefault();
      const fd = new FormData(f), body = { active: 1 };
      for (const x of m.fields) if (!QUICK_SKIP.has(x.key)) body[x.key] = x.type === "check" ? fd.has(x.key) : fd.get(x.key);
      body.confirm_dup = fd.has("confirm_dup");
      const btn = $("#q_save", box);
      busy(btn, true, "Saving…");
      try {
        const res = await api("POST", `/api/m/${master}`, body);
        toast(`✓ ${h(m.singular)} <b>${h(res.code)}</b> created and picked.` + (master === "products" && MADE.includes(body.category)
          ? ` <a href="#/m/products/${res.id}?bom=1" target="_blank" rel="noopener">➜ Add its material list</a> <small>(opens in a new tab, this page stays)</small>` : ""));
        done({ ...body, id: res.id, code: res.code });
      } catch (err) {
        busy(btn, false);
        $("#q_err", box).innerHTML = errorBox(err.data?.errors || [err.message]);
        if (err.data?.dup) $("#q_dup", box).hidden = false;
        box.querySelector(".qbox").scrollTop = 0;
      }
    };
  });
}

/** Wires the "＋ New …" option in selects under root that match sel. preset(select) gives starting values,
 *  label(rec) the option text, onCreated(rec, select) lets the page add the record to its own list. */
function quickNew(root, sel, master, { preset = () => ({}), label = (r) => `${r.code} · ${r.name}`, attrs = () => "", onCreated = () => {} } = {}) {
  if (!root || !can(master, "edit")) return;
  root.addEventListener("focusin", (e) => { if (e.target.matches?.(sel) && e.target.value !== "__new") e.target.dataset.prev = e.target.value; });
  root.addEventListener("change", async (e) => {
    const s = e.target;
    if (!s.matches?.(sel) || s.value !== "__new") return;
    e.stopImmediatePropagation();
    s.value = s.dataset.prev || "";
    const rec = await quickCreate(master, preset(s));
    if (!rec) return s.focus();
    onCreated(rec, s);
    const html = `<option value="${rec.id}" ${attrs(rec)}>${h(label(rec))}</option>`;
    $$(sel, root).forEach((x) => x.querySelector('option[value="__new"]')?.insertAdjacentHTML("afterend", html));
    s.value = s.dataset.prev = String(rec.id);
    s.dispatchEvent(new Event("change", { bubbles: true }));
  }, true);
}

pages.masterForm = async (master, id) => {
  const m = MASTERS[master];
  const isNew = id === "new";
  if (isNew && !can(master, "edit")) return pages.forbidden();
  const p = new URLSearchParams(location.hash.split("?")[1] || "");
  const row = isNew ? null : (await api("GET", `/api/m/${master}/${id}`)).row;
  const values = row || { active: 1, category: p.get("category") || "FG", uom: "NOS", sellable: master === "products" ? 1 : 0 };
  const editable = can(master, "edit");
  layout(`
    <div class="head"><h1>${row ? `${m.singular} <span class="code">${h(row.code)}</span>` : `New ${m.singular}`}</h1>
      <a class="btn" href="#/m/${master}">← Back to list</a></div>
    <div id="err"></div>
    ${row ? "" : `<p class="muted">The ${master === "products" ? "item code" : "code"} is created automatically when you save. It will be <b class="code" id="next_code">…</b></p>`}
    <form id="f" class="card form-grid"><fieldset ${editable ? "" : "disabled"}>
      ${m.fields.map((f) => fieldInput(f, values[f.key], { locked: f.key === "category" && !!row })).join("")}
      <label class="check full warn" id="dupbox" hidden><input type="checkbox" name="confirm_dup"> Save anyway (it is a different one)</label>
    </fieldset>
    ${editable ? `<div class="full buttons"><button class="btn primary" name="save">💾 Save</button>
      ${row ? "" : '<button class="btn" name="again">💾 Save &amp; add another</button>'}</div>` : ""}
    </form>
    ${row && editable ? '<button class="btn danger small" id="del">Delete</button>' : ""}`);
  let again = false;
  $$("#f button").forEach((b) => (b.onclick = () => { again = b.name === "again"; }));
  const gIn = $("#f [name=gstin]"), stIn = $("#f [name=state]"), panIn = $("#f [name=pan]");
  if (gIn && (stIn || panIn)) {
    // GSTIN = 2-digit state code + 10-character PAN + 3 more: fill State and PAN from it (still editable).
    let filled = { state: "", pan: "" };
    gIn.addEventListener("input", () => {
      const g = gIn.value.trim().toUpperCase();
      if (!/^\d{2}[A-Z]{5}\d{4}[A-Z][A-Z0-9]{3}$/.test(g)) return;
      const code = Number(g.slice(0, 2));
      const name = Object.keys(GST_STATE_CODES).find((k) => GST_STATE_CODES[k] === code);
      if (stIn && name && (!stIn.value || stIn.value === filled.state)) {
        const opt = [...stIn.options].find((o) => o.value.toLowerCase() === name);
        if (opt) { stIn.value = opt.value; filled.state = opt.value; stIn.classList.add("auto"); }
      }
      if (panIn && (!panIn.value || panIn.value === filled.pan)) { panIn.value = g.slice(2, 12); filled.pan = panIn.value; panIn.classList.add("auto"); }
      // Name, address and contact from records already in the app; empty boxes only.
      if (master === "customers" || master === "vendors") api("GET", `/api/gstin/${g}?master=${master}`).then((r) => {
        if (gIn.value.trim().toUpperCase() !== g) return;
        const note = $("#gstin_note");
        if (!r.found) { note.innerHTML = `Not found in the app yet. <a href="https://services.gst.gov.in/services/searchtp" target="_blank" rel="noopener">Look up the name on the GST portal ↗</a>`; return; }
        const filledNow = [];
        for (const k of ["name", "address", "city", "pincode", "contact_person", "phone", "email"]) {
          const el = $(`#f [name=${k}]`);
          if (el && r[k] && !el.value) { el.value = r[k]; el.classList.add("auto"); filledNow.push(k.replace("_", " ")); }
        }
        note.innerHTML = r.same ? `<b class="pend">This GSTIN is already saved as ${h(r.source)}.</b>`
          : filledNow.length ? `Filled ${filledNow.join(", ")} from ${h(r.source)}. Please check.` : `Same GSTIN as ${h(r.source)}.`;
      }).catch(() => {});
    });
    gIn.insertAdjacentHTML("afterend", '<small id="gstin_note"></small>');
  }
  $("#f").onsubmit = async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const body = {};
    for (const f of m.fields) body[f.key] = f.type === "check" ? fd.has(f.key) : fd.get(f.key);
    if (row && master === "products") body.category = row.category;
    body.confirm_dup = fd.has("confirm_dup");
    const btn = e.submitter;
    busy(btn, true, "Saving…");
    try {
      const res = row ? await api("PUT", `/api/m/${master}/${row.id}`, body) : await api("POST", `/api/m/${master}`, body);
      flash(row ? `${m.singular} saved.` : `${m.singular} ${res.code} created.`);
      if (again) { location.hash = `#/m/${master}/new?category=${body.category || ""}&t=${Date.now()}`; }
      else if (!row && master === "products" && MADE.includes(body.category)) {
        flash(`${m.singular} ${res.code} created. Now add its material used per piece below.`);
        location.hash = `#/m/products/${res.id}?bom=1`;
      } else location.hash = `#/m/${master}`;
    } catch (err) {
      busy(btn, false);
      $("#err").innerHTML = errorBox(err.data?.errors || [err.message]);
      if (err.data?.dup) $("#dupbox").hidden = false;
      scrollTo(0, 0);
    }
  };
  if (master === "products" && !row && editable) newCategoryOption($("#f [name=category]"));
  if (!row) {
    const showNext = async () => {
      const cat = master === "products" ? $("#f [name=category]")?.value : "";
      if (cat === "__new") return;
      try { $("#next_code").textContent = (await api("GET", `/api/next-code/${master}${cat ? `?category=${encodeURIComponent(cat)}` : ""}`)).code; } catch { $("#next_code").textContent = "—"; }
    };
    if (master === "products") $("#f [name=category]")?.addEventListener("change", showNext);
    showNext();
  }
  if (master === "products" && row && (Number(row.purchasable) || !MADE.includes(row.category))) await more.suppliersCard(row, editable);
  if (master === "products" && row && MADE.includes(row.category)) {
    await more.bomCard(row, editable);
    if (p.get("bom")) document.querySelector("#bomlines")?.closest("section, .card")?.scrollIntoView({ block: "start" });
  }
  if (master === "products" && !row && editable) {
    // new item: say where its material list goes (it needs the item code first)
    $("main").insertAdjacentHTML("beforeend", `<section class="card bomhint" ${MADE.includes($("#f [name=category]").value) ? "" : "hidden"}><h2>Material used per piece</h2>
      <p class="muted">Sub-assemblies, child parts and finished goods have a material list (raw material, bought-out parts, other parts).
      Press <b>💾 Save</b> and this item opens with its material list ready to fill.</p></section>`);
    $("#f [name=category]").addEventListener("change", (e) => { $(".bomhint").hidden = !MADE.includes(e.target.value); });
  }
  if ($("#del")) $("#del").onclick = async () => {
    if (!confirm(`Delete ${row.code}?`)) return;
    const res = await api("DELETE", `/api/m/${master}/${row.id}`);
    flash(res.message);
    location.hash = `#/m/${master}`;
  };
};

// ------------------------------------------------------------------ Excel / CSV
async function downloadSheet(aoa, sheetName, filename, fmt, extraSheets = []) {
  await loadXLSX();
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet(aoa);
  ws["!cols"] = aoa[0].map((hd) => ({ wch: Math.max(12, Math.min(40, String(hd).length + 4)) }));
  XLSX.utils.book_append_sheet(wb, ws, sheetName.slice(0, 31));
  if (fmt === "xlsx") for (const [name, rows] of extraSheets) {
    const s = XLSX.utils.aoa_to_sheet(rows);
    s["!cols"] = [{ wch: 30 }, { wch: 90 }];
    XLSX.utils.book_append_sheet(wb, s, name);
  }
  return saveWorkbook(wb, filename, fmt);
}

function templateRows(master) {
  const m = MASTERS[master];
  const head = ["Code", ...m.fields.map((f) => f.label)];
  const samples = master === "products"
    ? [{ name: "Nylon Fuel Line Assy 8x10", category: "FG", sellable: "Yes", customer_part_no: "TML-123456", drawing_no: "DRG-001", material: "PA12",
        description: "Fuel pipe assembly with quick connectors", uom: "NOS", hsn: "87089900", gst_rate: 18, sale_rate: 145.5, active: "Yes" },
       { name: "PA12 Tube 8x10 Black", category: "RM", purchasable: "Yes", material: "PA12", uom: "MTR", hsn: "39173100", gst_rate: 18, purchase_rate: 22, active: "Yes" }]
    : [{ name: "ABC Motors Pvt Ltd", gstin: "27AABCA1234B1Z5", pan: "AABCA1234B", contact_person: "Mr. Sharma", phone: "9800000000",
        email: "purchase@abc.example", address: "Plot 1, MIDC", city: "Pune", state: "Maharashtra", pincode: "411001", payment_terms: "30 days", active: "Yes" }];
  const help = [["Column", "Notes"], ["Code", "Fill it to update that record. Leave blank for new records: a code is created automatically" + (master === "products" ? ", unless an item with the same Customer Material Code (or exactly the same name) exists, which is then updated instead." : ".")],
    ["Empty cells", "When a record is updated, empty cells leave the saved value as it is."],
    ...m.fields.map((f) => [f.label + (f.required ? " (required)" : ""),
      f.key === "category" ? "One of: " + Object.entries(PRODUCT_CATEGORIES).map(([k, v]) => `${k} (${v})`).join(", ") : f.type === "check" ? "Yes / No" : f.help])];
  return { aoa: [head, ...samples.map((s) => ["", ...m.fields.map((f) => s[f.key] ?? "")])], help };
}

pages.masterImport = (master) => {
  const m = MASTERS[master];
  if (!can(master, "edit")) return pages.forbidden();
  layout(`
    <div class="head"><h1>Import ${m.title} from Excel or CSV</h1><a class="btn" href="#/m/${master}">← Back to list</a></div>
    <div class="card">
      <ol class="steps">
        <li>Download the template: <button class="btn" id="tx">⬇ Excel template</button> <button class="btn" id="tc">⬇ CSV template</button></li>
        <li>Fill one ${m.singular.toLowerCase()} per row. Leave <b>Code</b> empty for new records; ${master === "products" ? "item codes are" : "codes are"} created automatically. Put an existing code to update that record.</li>
        <li>Choose the file (.xlsx, .xls or .csv) and press Import.</li>
      </ol>
      <form id="f" class="upload">
        <input type="file" name="file" accept=".xlsx,.xls,.xlsm,.csv" required>
        <button class="btn primary">⬆ Import</button>
      </form>
    </div>
    <div id="report"></div>`);
  const t = templateRows(master);
  $("#tx").onclick = () => downloadSheet(t.aoa, m.title, `${master}_template.xlsx`, "xlsx", [["How to fill", t.help]]);
  $("#tc").onclick = () => downloadSheet(t.aoa, m.title, `${master}_template.csv`, "csv");
  $("#f").onsubmit = async (e) => {
    e.preventDefault();
    const file = e.target.file.files[0];
    const btn = e.submitter;
    busy(btn, true, "Importing…");
    try {
      const rows = await sheetToRows(master, file);
      const r = await api("POST", `/api/m/${master}/import`, { rows });
      $("#report").innerHTML = `<div class="card"><h2>Import result</h2>
        <p><b>${r.added.length}</b> added, <b>${r.updated}</b> updated, <b>${r.errors.length}</b> rows skipped.</p>
        ${r.errors.length ? `<h3>Skipped rows (fix and import again)</h3><table class="grid"><tr><th>Row</th><th>Problem</th></tr>
          ${r.errors.map(([n, e]) => `<tr><td>${n}</td><td>${h(e)}</td></tr>`).join("")}</table>` : ""}
        ${r.added.length ? `<h3>New codes</h3><table class="grid"><tr><th>Code</th><th>Name</th></tr>
          ${r.added.map(([c, n]) => `<tr><td>${h(c)}</td><td>${h(n)}</td></tr>`).join("")}</table>` : ""}</div>`;
    } catch (err) {
      $("#report").innerHTML = errorBox([err.message]);
    }
    busy(btn, false);
  };
};

async function sheetToRows(master, file) {
  const m = MASTERS[master];
  await loadXLSX();
  const wb = XLSX.read(await file.arrayBuffer(), { type: "array", raw: file.name.toLowerCase().endsWith(".csv") });
  const aoa = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, defval: "", raw: true });
  const lookup = { code: "code", "item code": "code" };
  for (const f of m.fields) { lookup[f.label.toLowerCase()] = f.key; lookup[f.key] = f.key; }
  if (lookup.hsn) Object.assign(lookup, { "hsn code": "hsn", "sac code": "hsn", hsn: "hsn", sac: "hsn" }); // older sheets say "HSN Code"
  const header = (aoa[0] || []).map((x) => lookup[String(x).trim().toLowerCase().replace(" (required)", "")]);
  if (!header.includes("name")) throw new Error("The first row must have column headings, including a 'Name' column. Download the template to see the layout.");
  const rows = [];
  aoa.slice(1).forEach((r, i) => {
    if (!r.some((v) => String(v).trim() !== "")) return;
    const o = { __row: i + 2 };
    header.forEach((k, j) => { if (k) o[k] = typeof r[j] === "number" && Number.isInteger(r[j]) && k !== "gst_rate" ? String(r[j]) : r[j]; });
    rows.push(o);
  });
  return rows;
}

// ------------------------------------------------------------------ documents
pages.docList = async (type) => {
  const d = DOC_TYPES[type];
  const sp = new URLSearchParams(location.hash.split("?")[1] || "");
  const qs = sp.get("q") || "", seg = sp.get("segment") || "", per = sp.get("period") || "", pfrom = sp.get("from") || "", pto = sp.get("to") || "";
  const { rows } = await api("GET", `/api/d/${type}?` + new URLSearchParams({ q: qs, segment: seg, period: per, from: pfrom, to: pto }));
  const withDays = type === "quotation" || type === "purchase_order";
  layout(`
    <div class="head"><h1>${d.title} <small>(${rows.length})</small></h1>
      <div class="actions">
        ${can(type, "edit") ? (d.pdf ? `<a class="btn primary" href="#/d/${type}/upload">⬆ Upload PDF / Excel / photo</a><a class="btn" href="#/d/${type}/new">＋ Enter manually</a>`
          : `<a class="btn primary" href="#/d/${type}/new">＋ New ${h(d.singular)}</a>`) : ""}
        <button class="btn" id="exx">⬇ Excel</button><button class="btn" id="exc">⬇ CSV</button>
      </div></div>
    <form class="filters" id="flt"><input name="q" value="${h(qs)}" placeholder="Search ${h(d.noLabel)}, ref or ${d.partyLabel.toLowerCase()}…">
      ${periodFilter(per, pfrom, pto)}${segmentSelect(seg)}<button class="btn">Search</button></form>
    <div class="scroll"><table class="grid">
      <tr>${d.own ? `<th>${h(d.noLabel)}</th>` : `<th>Our ref</th><th>${h(d.noLabel)}</th>`}<th>${h(d.dateLabel)}</th><th>${d.partyLabel}</th>
        ${withDays ? "<th>Delivery</th>" : ""}<th class="num">Total</th><th>Status</th><th>PDF</th></tr>
      ${rows.map((r) => `<tr class="click" data-href="#/d/${type}/${r.id}">${d.own ? `<td><b>${h(r.ref_no)}</b></td>` : `<td><b>${h(r.ref_no)}</b></td><td>${h(r.doc_no)}</td>`}<td>${h(r.doc_date ? r.doc_date.split("-").reverse().join("/") : "")}</td>
        <td>${h(r.party_name)}</td>${withDays ? `<td>${r.delivery_days != null ? `${h(r.delivery_days)} days` : ""}</td>` : ""}<td class="num">${money(r.total_amount)}</td><td><span class="pill">${h(r.status)}</span>${segmentPill(r.segment)}${r.pending_qty ? `<br><small class="pend">Pending ${qtyTxt(r.pending_qty)}${r.pending_uom ? " " + h(r.pending_uom) : ""}${r.pending_lines > 1 ? ` (${r.pending_lines} items)` : ""}</small>` : ""}</td>
        <td class="nowrap">${d.printTitle ? `<a class="btn small" href="#/d/${type}/${r.id}/print" title="Open the print page, then Save as PDF">🖨 PDF</a>` : ""}${r.pdf_file ? ' <span title="Uploaded file attached">📄</span>' : ""}</td></tr>`).join("")
        || `<tr><td colspan="9" class="muted">No ${d.title.toLowerCase()} yet.</td></tr>`}
    </table></div>`);
  $("#flt").onsubmit = (e) => { e.preventDefault(); location.hash = `#/d/${type}?` + new URLSearchParams(new FormData(e.target)); };
  const exp = async (fmt) => {
    const { rows } = await api("GET", `/api/d/${type}/lines`);
    const aoa = [["Ref No", d.noLabel, d.dateLabel, d.partyLabel, "GSTIN", "Status", "Line", "Item Code", "Party Part No", "Description", "HSN", "Qty", "UOM", "Rate", "Amount", "Document Total"],
      ...rows.map((r) => [r.ref_no, r.doc_no, r.doc_date, r.party_name, r.party_gstin, r.status, r.line_no, r.item_code, r.party_part_no, r.description, r.hsn, r.qty, r.uom, r.rate, r.amount, r.total_amount])];
    downloadSheet(aoa, "Lines", `${type}.${fmt}`, fmt);
  };
  $("#exx").onclick = () => exp("xlsx");
  $("#exc").onclick = () => exp("csv");
};

pages.docUpload = (type) => {
  const d = DOC_TYPES[type];
  if (!can(type, "edit")) return pages.forbidden();
  layout(`
    <div class="head"><h1>Upload ${d.singular}</h1><a class="btn" href="#/d/${type}">← Back to list</a></div>
    <div class="card">
      <p>Choose the ${type === "customer_po" ? "purchase order you received from the customer" : "invoice you received from the vendor"}: a <b>PDF</b>, an <b>Excel</b> sheet or a <b>photo / scan</b>.
      The app reads it and fills in the ${h(d.noLabel)}, date, ${d.partyLabel.toLowerCase()}, GSTIN, items and totals.
      You will see the file next to the form, so you can check and correct everything before saving.</p>
      <div id="err"></div>
      <label class="drop" id="drop"><input type="file" accept="application/pdf,.pdf,.xlsx,.xls,.xlsm,.csv,image/*" id="file">
        <b>Click to choose a PDF, Excel or photo</b> or drag it here<br><span id="fname" class="muted"></span>
        <progress id="prog" max="1" value="0" hidden></progress></label>
      <p class="muted">PDFs made on a computer and Excel files are read exactly. Photos and scanned PDFs are read by text recognition:
        a flat, well-lit, straight photo works best, and the numbers must be checked before saving.</p>
    </div>`);
  const drop = $("#drop"), inp = $("#file");
  ["dragover", "dragenter"].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add("hover"); }));
  ["dragleave", "drop"].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove("hover"); }));
  drop.addEventListener("drop", (e) => { if (e.dataTransfer.files[0]) handle(e.dataTransfer.files[0]); });
  inp.onchange = () => inp.files[0] && handle(inp.files[0]);
  const say = (t) => ($("#fname").textContent = t);
  const progress = (m) => {
    const bar = $("#prog");
    if (!bar) return;
    if (m.status === "recognizing text") {
      bar.hidden = false; bar.value = m.progress || 0;
      say(`Reading the text${m.pages > 1 ? ` (page ${m.page} of ${m.pages})` : ""}… ${Math.round((m.progress || 0) * 100)}%`);
    } else if (/loading|initializ/.test(m.status)) say("Getting text recognition ready (first time takes a few seconds)…");
  };
  async function handle(file) {
    const name = file.name.toLowerCase();
    const kind = /\.pdf$/.test(name) || file.type === "application/pdf" ? "pdf"
      : /\.(xlsx|xlsm|xls|csv)$/.test(name) ? "sheet"
      : /^image\//.test(file.type) || /\.(jpe?g|png|webp|heic|heif|bmp|gif)$/.test(name) ? "image" : null;
    if (!kind) { $("#err").innerHTML = errorBox(["Please choose a PDF, an Excel file or a photo."]); return; }
    if (kind !== "image" && file.size > 4.5 * 1024 * 1024) { $("#err").innerHTML = errorBox(["This file is larger than 4.5 MB. Please compress it or enter it manually."]); return; }
    $("#err").innerHTML = "";
    say(`Reading ${file.name}…`);
    try {
      const gst = S.settings.company_gstin || "";
      let ex, blob = file, ext = "pdf", preview = null;
      if (kind === "pdf") {
        const buf = await file.arrayBuffer();
        ex = await readPdf(buf, type, gst);
        if (ex.scanned) { say("This PDF is a scan. Reading it with text recognition…"); ex = await readScannedPdf(buf, type, gst, progress); }
      } else if (kind === "sheet") {
        ext = name.endsWith(".csv") ? "csv" : name.endsWith(".xls") ? "xls" : "xlsx";
        await loadXLSX();
        const wb = XLSX.read(await file.arrayBuffer(), { type: "array", raw: ext === "csv", cellDates: false });
        ex = readSheet(XLSX, wb, type, gst);
        preview = XLSX.utils.sheet_to_html(wb.Sheets[wb.SheetNames[0]], { header: "", footer: "" });
      } else {
        let cv;
        try { cv = await imageToCanvas(file); }
        catch { throw new Error("this browser cannot open that photo format; please send it as JPG or PNG"); }
        blob = await new Promise((res) => cv.toBlob(res, "image/jpeg", 0.85)); ext = "jpg";
        ex = await readImage(cv, type, gst, progress);
      }
      $("#prog").hidden = true;
      say("Uploading and matching…");
      const [{ key }, match] = await Promise.all([
        api("POST", `/api/pdf/${type}?ext=${ext}`, new Blob([await blob.arrayBuffer()], { type: blob.type || "application/octet-stream" }), true),
        api("POST", `/api/d/${type}/match`, { text: ex.text, party_gstin: ex.party_gstin, party_name: ex.party_name,
          lines: [...ex.lines, ...ex.lines.flatMap((l) => (l.parts || []).map((x) => ({ party_part_no: x.part_no, description: x.description })))] }),
      ]);
      // Parts under a finished good were matched after the main lines: give each one its item.
      let at = ex.lines.length;
      ex.lines.forEach((l) => (l.parts || []).forEach((x) => { x.product_id = match.productIds[at++] || null; }));
      const doc = {
        doc_no: ex.doc_no || "", doc_date: ex.doc_date || "", delivery_date: ex.delivery_date || "",
        party_id: match.party?.id || null, party_name: match.party?.name || ex.party_name,
        party_gstin: ex.party_gstin || match.party?.gstin || "", total_amount: ex.total_amount,
        pdf_file: key, status: d.statuses[0], notes: "",
      };
      const lines = ex.lines.map((l, i) => ({ ...l, product_id: match.productIds[i], create_product: !match.productIds[i] }));
      const found = { name: file.name, kind, ocr: !!ex.ocr, doc_no: !!ex.doc_no, doc_date: !!ex.doc_date, party: !!match.party, how: match.how,
        lines: lines.length, total: !!ex.total_amount, gstins: ex.all_gstins, scanned: ex.scanned, text: ex.text, preview,
        pdfUrl: kind === "sheet" ? null : URL.createObjectURL(blob) };
      await pages.docForm(type, null, { doc, lines, found });
    } catch (err) {
      console.error(err);
      say("");
      if ($("#prog")) $("#prog").hidden = true;
      $("#err").innerHTML = errorBox([`Could not read this file (${err.message}). You can still enter the details by hand.`]);
    }
  }
};

/** One part / sub-item of a finished good on a sales order (quantity per 1 piece of it). */
function partRow(x, products) {
  return `<tr class="pt">
    <td class="pn"></td>
    <td><select name="pt_item" class="prod"><option value="">— not linked —</option>${newOpt("products")}
      ${products.map((p) => `<option value="${p.id}" ${Number(x.product_id) === p.id ? "selected" : ""}>${h(p.code)} · ${h(p.name)}</option>`).join("")}</select></td>
    <td><input name="pt_part" value="${h(x.part_no)}" placeholder="Part no"></td>
    <td><input name="pt_desc" value="${h(x.description)}" placeholder="Description"></td>
    <td><input name="pt_qty" value="${numStr(x.qty_per)}" inputmode="decimal" title="Quantity for 1 piece of the finished good"></td>
    <td><input name="pt_uom" value="${h(x.uom)}"></td>
    <td class="num pt_total"></td>
    <td class="nw"><button type="button" class="up" title="Not a part: make it a main line of the order">↑</button><button type="button" class="rmpt" title="Remove part">✕</button></td></tr>`;
}

/** Panel under a sales order line: the parts that make up that finished good. */
function partsRow(l, products) {
  const parts = Array.isArray(l.parts) ? l.parts : [];
  return `<tr class="partsrow" hidden><td></td><td colspan="11"><div class="partsbox">
    <div class="ptitle"><b>🧩 Parts / sub-items in 1 piece of this item</b> <small class="muted">Total = qty per piece × order qty. Read from the customer PO, or add them here.</small></div>
    <div class="scroll"><table class="lines parts"><thead><tr><th>#</th><th>Our item</th><th>Part No</th><th>Description</th><th>Qty / pc</th><th>UOM</th><th class="num">Total qty</th><th></th></tr></thead>
      <tbody>${parts.map((x) => partRow(x, products)).join("")}</tbody></table></div>
    <div class="pbtns"><button type="button" class="btn small addpt">＋ Add part</button>
      <button type="button" class="btn small frombom" hidden>⤓ Fill from item's material list</button>
      <label class="check inline savebom" hidden><input type="checkbox" name="save_bom"> Also save as this item's material per piece</label></div>
  </div></td></tr>`;
}

function lineRow(l, products, flag, type) {
  const defCat = type === "customer_po" ? "FG" : "RM";
  const nParts = Array.isArray(l.parts) ? l.parts.length : 0;
  return `<tr class="line">
    <td class="ln"></td>
    <td ${type === "quotation" ? "hidden" : ""}><select name="product_id" class="prod ${l.found && l.product_id ? "auto" : ""}"><option value="">— not linked —</option>${newOpt("products")}
      ${products.map((p) => `<option value="${p.id}" ${l.product_id === p.id ? "selected" : ""}>${h(p.code)} · ${h(p.name)}${p[flag] ? "" : ` (not ${flag})`}</option>`).join("")}</select></td>
    <td><input name="party_part_no" value="${h(l.party_part_no)}"></td>
    <td><input name="description" value="${h(l.description)}">${type === "customer_po"
      ? `<button type="button" class="partsbtn ${nParts ? "has" : ""}" title="Parts / sub-items of this finished good">🧩 ${nParts ? `${nParts} part${nParts === 1 ? "" : "s"}` : "Add parts"}</button>` : ""}</td>
    <td><input name="hsn" value="${h(l.hsn)}"></td>
    <td><input name="qty" value="${numStr(l.qty)}" inputmode="decimal"></td>
    <td><input name="uom" value="${h(l.uom)}"></td>
    <td><input name="rate" value="${numStr(l.rate)}" inputmode="decimal"></td>
    <td><input name="amount" value="${l.amount === null || l.amount === undefined || l.amount === "" ? "" : Number(l.amount).toFixed(2)}" inputmode="decimal"></td>
    <td><input name="gst_rate" class="gstpct" value="${l.gst_rate === null || l.gst_rate === undefined || l.gst_rate === "" ? 18 : numStr(l.gst_rate)}" inputmode="decimal" title="GST % for this line"></td>
    <td ${type === "quotation" ? "hidden" : ""}><span class="newbox" ${l.product_id ? "hidden" : ""}><label class="check inline"><input type="checkbox" name="create" ${l.create_product ? "checked" : ""}> create</label>
      <select name="category" title="Category for the new item code">${Object.keys(PRODUCT_CATEGORIES).map((k) => `<option ${k === defCat ? "selected" : ""}>${k}</option>`).join("")}</select></span></td>
    <td><button type="button" class="rm" title="Remove line">✕</button></td></tr>${type === "customer_po" ? partsRow(l, products) : ""}`;
}

pages.docForm = async (type, id, preset = null) => {
  const d = DOC_TYPES[type];
  if (!id && !can(type, "edit")) return pages.forbidden();
  const [{ parties, products, recent, next_ref, free_refs = [], bom = [] }, existing] = await Promise.all([
    api("GET", `/api/d/${type}/options`),
    id ? api("GET", `/api/d/${type}/${id}`) : Promise.resolve(null),
  ]);
  const doc = existing?.doc || preset?.doc || { status: d.statuses[0] };
  const lines = existing?.lines || preset?.lines || [];
  const found = preset?.found || null;
  const editable = can(type, "edit");
  const flag = d.productFlag;
  const cls = (hit) => (found ? (hit ? "auto" : "missing") : "");
  const srcExt = doc.pdf_file ? doc.pdf_file.split(".").pop() : "";
  const isSheet = found ? found.kind === "sheet" : ["xlsx", "xls", "csv"].includes(srcExt);
  const srcUrl = doc.pdf_file ? `/api/pdf/${type}/${doc.pdf_file}` : null;
  const pdfUrl = isSheet ? null : found?.pdfUrl || srcUrl;
  const showPane = pdfUrl || (isSheet && (found?.preview || srcUrl));
  if (found) lines.forEach((l) => (l.found = true));

  layout(`
    <div class="head"><h1>${doc.id ? `${d.singular} <span class="code">${h(doc.ref_no)}</span>` : `New ${d.singular} <span class="code" title="Number this ${h(d.singular.toLowerCase())} gets when you save">${h(next_ref)}</span>`}</h1>
      <div class="actions">${doc.id ? convertButtons(type, doc) : ""}
      ${doc.id && d.printTitle ? `<a class="btn" href="#/d/${type}/${doc.id}/print">🖨 Print</a>` : ""}
      ${doc.id && type === "delivery_challan" ? `<a class="btn" href="#/eway/delivery_challan/${doc.id}">🚛 E-way bill${doc.eway?.ewb_no ? " ✓" : ""}</a>` : ""}
      <a class="btn" href="#/d/${type}">← Back to list</a></div></div>
    ${preset?.source ? `<div class="flash ok">Made from ${h(DOC_TYPES[preset.source.type].singular)} ${h(preset.source.ref_no)}: only the quantity still pending is filled in. Check and save.</div>` : ""}
    <div id="err"></div>
    ${found ? `<div class="detect"><b>Read from ${found.kind === "sheet" ? "Excel" : found.kind === "image" ? "photo" : "PDF"} "${h(found.name)}"${found.ocr ? " by text recognition" : ""}:</b>
      ${found.scanned ? `<span class="miss">No readable text was found in this ${found.kind === "image" ? "photo" : "file"}. Please type the details while looking at it.</span>` : `
      <span class="${found.doc_no ? "hit" : "miss"}">${h(d.noLabel)}</span>
      <span class="${found.doc_date ? "hit" : "miss"}">Date</span>
      <span class="${found.party ? "hit" : "miss"}">${d.partyLabel}${found.party ? ` (by ${found.how})` : " not in master"}</span>
      <span class="${found.lines ? "hit" : "miss"}">${found.lines} item line${found.lines === 1 ? "" : "s"}</span>
      <span class="${found.total ? "hit" : "miss"}">Total</span>
      <br><small class="muted">Green = filled automatically, please check. Red = not found, please fill. Yellow boxes were auto-filled.</small>
      ${found.ocr ? '<br><small class="pend">Read from an image: check every quantity, rate and number against the picture before saving.</small>' : ""}`}</div>` : ""}
    <form id="f" class="${showPane ? "split" : ""}">
      <div class="card hdr"><fieldset ${editable ? "" : "disabled"}><div class="form-grid">
        <label>${d.partyLabel} <span class="req">*</span>
          <select name="party_id" id="party_id" class="${found && found.party ? "auto" : ""}"><option value="">— not in list / new —</option>${newOpt(d.side === "sales" ? "customers" : "vendors")}
            ${parties.map((p) => `<option value="${p.id}" data-name="${h(p.name)}" data-gstin="${h(p.gstin)}" ${doc.party_id === p.id ? "selected" : ""}>${h(p.name)} (${h(p.code)})</option>`).join("")}
          </select></label>
        <label>${d.partyLabel} name as on document
          <input name="party_name" id="party_name" required value="${h(doc.party_name)}" class="${found && doc.party_name ? "auto" : ""}"></label>
        <label>${d.partyLabel} GSTIN
          <input name="party_gstin" id="party_gstin" maxlength="15" value="${h(doc.party_gstin)}" class="upper ${found && doc.party_gstin ? "auto" : ""}">
          ${found && found.gstins.length > 1 ? `<small>GSTINs in file: ${found.gstins.map(h).join(", ")}</small>` : ""}</label>
        <label class="check" id="create_party_box" ${doc.party_id ? "hidden" : ""}><input type="checkbox" name="create_party" ${found && !found.party ? "checked" : ""}> Add as new ${d.partyLabel.toLowerCase()} in master</label>
        <label>${h(d.noLabel)} ${d.own ? "" : '<span class="req">*</span>'}<input name="doc_no" ${d.own ? `placeholder="${doc.id ? "" : h(next_ref)}" list="freenos" autocomplete="off"` : "required"} value="${h(doc.doc_no)}" class="${cls(found?.doc_no)}">
          ${d.own ? `<datalist id="freenos">${[next_ref, ...free_refs].map((r) => `<option value="${h(r)}">${r === next_ref ? "next number" : "free (deleted)"}</option>`).join("")}</datalist>` : ""}
          ${d.own && !doc.id ? `<small>Will be <b>${h(next_ref)}</b> when you save. ${free_refs.length ? `Or type a free number from a deleted one: ${free_refs.slice(0, 5).map(h).join(", ")}${free_refs.length > 5 ? "…" : ""}` : ""}</small>` : !d.own && !doc.id ? `<small>Our ref will be <b>${h(next_ref)}</b></small>` : ""}</label>
        <label>${h(d.dateLabel)}<input name="doc_date" type="date" value="${h(doc.doc_date)}" class="${cls(found?.doc_date)}"></label>
        ${type === "customer_po" ? `<label>Delivery date<input name="delivery_date" type="date" value="${h(doc.delivery_date)}" class="${found && doc.delivery_date ? "auto" : ""}"></label>` : ""}
        ${type === "quotation" || type === "purchase_order" ? `<label>Delivery in
          <span class="days"><input name="delivery_days" type="text" inputmode="numeric" maxlength="3" autocomplete="off" value="${h(doc.delivery_days ?? "")}"><span>days</span></span>
          <small id="dd_by">${type === "purchase_order" && doc.delivery_date ? `By ${doc.delivery_date.split("-").reverse().join("/")}` : ""}</small></label>` : ""}
        <label>Status<select name="status">${d.statuses.map((s) => `<option ${doc.status === s ? "selected" : ""}>${s}</option>`).join("")}</select></label>
        <label>Type${segmentChoice(doc.segment)}</label>
      </div></fieldset></div>
      ${pdfUrl ? `<div class="pdfpane">${srcExt === "jpg" || srcExt === "png" || found?.kind === "image"
          ? `<div class="imgprev"><img src="${pdfUrl}" alt="Uploaded photo"></div>` : `<iframe src="${pdfUrl}" title="Uploaded file"></iframe>`}
        <a href="${pdfUrl}" target="_blank" rel="noopener">Open ${srcExt === "jpg" || srcExt === "png" || found?.kind === "image" ? "photo" : "PDF"} in new tab</a>
        ${found?.text ? `<details><summary>Text found in the file (copy from here)</summary><pre>${h(found.text)}</pre></details>` : ""}</div>`
      : showPane ? `<div class="pdfpane sheetpane">${found?.preview ? `<div class="sheetprev">${found.preview}</div>` : "<p>Uploaded Excel file.</p>"}
        ${srcUrl && !found ? `<a href="${srcUrl}">⬇ Download the original Excel file</a>` : ""}</div>` : ""}
      <div class="card items"><fieldset ${editable ? "" : "disabled"}>
        <h2>Items</h2>
        <div class="scroll"><table class="lines"><thead><tr><th>#</th><th ${type === "quotation" ? "hidden" : ""}>Our item</th><th>Part No</th><th>Description</th><th>HSN</th><th>Qty</th><th>UOM</th><th>Rate</th><th>Amount</th><th>GST %</th><th ${type === "quotation" ? "hidden" : ""}>New product?</th><th></th></tr></thead>
          <tbody id="lines">${lines.map((l) => lineRow(l, products, flag, type)).join("")}</tbody></table></div>
        ${editable ? '<button type="button" class="btn small" id="addline">＋ Add line</button>' : ""}
        <div class="totals gsttot">
          <div class="tv"><span>Taxable value</span><b id="subtotal" class="tvbox">0.00</b></div>
          <label>GST type<select name="tax_type" id="tax_type"><option value="">Auto</option>
            <option value="CGST_SGST" ${doc.tax_type === "CGST_SGST" ? "selected" : ""}>CGST + SGST (same state)</option>
            <option value="IGST" ${doc.tax_type === "IGST" ? "selected" : ""}>IGST (other state)</option></select>
            <small id="gst_why"></small></label>
          <label class="tx cs">CGST <small class="pct"></small><input name="cgst" id="cgst" inputmode="decimal"></label>
          <label class="tx cs">SGST <small class="pct"></small><input name="sgst" id="sgst" inputmode="decimal"></label>
          <label class="tx ig">IGST <small class="pct"></small><input name="igst" id="igst" inputmode="decimal"></label>
          <label>Document total (incl. GST)<input name="total_amount" id="total_amount" inputmode="decimal" value="${doc.total_amount === null || doc.total_amount === undefined ? "" : Number(doc.total_amount).toFixed(2)}" class="${cls(found?.total)}"></label>
          <div class="gstnote"><small id="taxdiff"></small> ${editable ? '<button type="button" class="btn small" id="regst" hidden>↺ Recalculate GST</button>' : ""}</div>
        </div>
        ${type === "quotation" || type === "purchase_order" ? `<label class="full">Terms &amp; conditions <small>(printed on this ${type === "quotation" ? "quotation" : "PO"}; the default comes from Company Settings)</small>
          <textarea name="terms" rows="4">${h(doc.terms || (type === "quotation" ? S.settings.quotation_terms || S.settings.invoice_terms : S.settings.po_terms) || "")}</textarea></label>` : ""}
        <label class="full">Notes <textarea name="notes" rows="2">${h(doc.notes)}</textarea></label>
      </fieldset>
      ${editable ? `<div class="buttons"><button class="btn primary">💾 Save ${d.singular}</button>
        ${found ? `<a class="btn" href="#/d/${type}/upload">Cancel</a>` : ""}</div>` : ""}
      </div>
    </form>
    <div id="links"></div><div id="linkold"></div>
    ${doc.id && editable ? '<button class="btn danger small" id="del">Delete</button>' : ""}`);
  const DONE_WORD = { customer_po: "Dispatched", purchase_order: "Received", delivery_challan: "Invoiced", grn: "Billed" };
  const showProgress = (progress) => {
    // Under each quantity: how much is already done and how much is still pending.
    $$("#lines tr.line").forEach((tr, i) => {
      const l = progress[i];
      const cell = $("[name=qty]", tr)?.parentElement;
      if (!l || !cell || $(".prog", cell) || !DONE_WORD[type]) return;
      cell.insertAdjacentHTML("beforeend", Number(l.pending) > 0
        ? `<small class="prog"><span class="muted">${DONE_WORD[type]} ${qtyTxt(l.done)}</span><br><b class="pend">Pending ${qtyTxt(l.pending)}</b></small>`
        : `<small class="prog"><b class="ok-ink">✓ All ${DONE_WORD[type].toLowerCase()}</b></small>`);
    });
  };
  if (doc.id && (type === "customer_po" || type === "purchase_order") && can("accounts"))
    api("GET", `/api/orders/${doc.id}/advance`).then((a) => {
      if (!a.total) return;
      $("#links")?.insertAdjacentHTML("beforebegin", `<div class="card paystat"><span class="pill ok">Advance</span>
        ${a.dir === "in" ? "Received" : "Paid"} <b>₹ ${money(a.total)}</b> · used against ${a.dir === "in" ? "invoices" : "bills"} <b>₹ ${money(a.used)}</b> · still to adjust <b class="pend">₹ ${money(a.left)}</b>
        <br><small class="muted">${a.payments.map((x) => `${x.pay_date.split("-").reverse().join("/")} ${h(x.mode || "")} ${h(x.reference || "")} ₹ ${money(x.amount)}`).join(" · ")}</small></div>`);
    }).catch(() => {});
  if (doc.id && type === "vendor_invoice" && can("accounts"))
    payStatus(api, "out", doc.id).then((html) => { $("#links")?.insertAdjacentHTML("beforebegin", `<div>${html}</div>`); }).catch(() => {});
  const loadLinks = () => linksPanel(api, "doc", doc.id, showProgress).then((html) => { if ($("#links")) $("#links").innerHTML = html; }).catch(() => {});
  if (doc.id) {
    loadLinks();
    linkOldPanel(api, "doc", doc.id, $("#linkold"), { canEdit: editable, onDone: loadLinks }).catch(() => {});
  }

  const tbody = $("#lines");
  const mainRows = () => $$("tr.line", tbody);
  const renumber = () => { mainRows().forEach((r, i) => { $(".ln", r).textContent = i + 1; if (type === "customer_po") partsUi(r); }); recalc(); };
  // Parts of a finished good (sales orders): the panel row right under its line.
  const panelOf = (r) => (r.nextElementSibling?.classList.contains("partsrow") ? r.nextElementSibling : null);
  const partsUi = (r) => {
    const pr = panelOf(r);
    if (!pr) return;
    const rows = $$("tr.pt", pr), fg = num($("[name=qty]", r).value);
    rows.forEach((x, i) => {
      $(".pn", x).textContent = `${i + 1}`;
      const per = $("[name=pt_qty]", x).value;
      $(".pt_total", x).textContent = per !== "" && fg ? qtyTxt(num(per) * fg) : "";
    });
    const btn = $(".partsbtn", r);
    btn.textContent = `🧩 ${rows.length ? `${rows.length} part${rows.length === 1 ? "" : "s"}` : "Add parts"}`;
    btn.classList.toggle("has", rows.length > 0);
    btn.classList.toggle("open", !pr.hidden);
    const pid = Number($("[name=product_id]", r).value);
    $(".frombom", pr).hidden = !editable || !bom.some((b) => b.product_id === pid);
    $(".savebom", pr).hidden = !editable || !pid || !rows.length || !(can("products", "edit") || can("production", "edit"));
  };
  // GST: worked out from each line's GST % and the party's state (GSTIN, or State in the master).
  // A typed tax amount or total is kept until "Recalculate GST" is pressed.
  const r2 = (n) => Math.round(n * 100) / 100;
  const ownCode = gstStateCode(S.settings.company_gstin, S.settings.company_state) || 27;
  const stateName = (code) => (Object.keys(GST_STATE_CODES).find((k) => GST_STATE_CODES[k] === code) || "").replace(/\b\w/g, (c) => c.toUpperCase());
  const partyState = () => parties.find((p) => String(p.id) === $("#party_id").value)?.state || "";
  const autoType = () => gstTaxType(S.settings, $("#party_gstin").value, partyState());
  const taxTypeNow = () => $("#tax_type").value || autoType();
  const gstNow = () => gstTotals(mainRows().map((r) => ({ amount: $("[name=amount]", r).value, gst_rate: $("[name=gst_rate]", r).value })), taxTypeNow());
  let manualTax = false, manualTotal = !!(found && found.total && doc.total_amount);
  if (doc.id && doc.tax_type) {
    // A saved document keeps its amounts; they count as typed if they differ from what the lines give now.
    if (doc.tax_type === autoType()) $("#tax_type").value = "";
    const g = gstNow();
    const saved = { cgst: Number(doc.cgst || 0), sgst: Number(doc.sgst || 0), igst: Number(doc.igst || 0) };
    ["cgst", "sgst", "igst"].forEach((k) => ($(`#${k}`).value = saved[k].toFixed(2)));
    const want = doc.tax_type === "IGST" ? { cgst: 0, sgst: 0, igst: g.igst } : { cgst: g.cgst, sgst: g.sgst, igst: 0 };
    manualTax = ["cgst", "sgst", "igst"].some((k) => Math.abs(saved[k] - want[k]) > 0.005);
    manualTotal = doc.total_amount !== null && Math.abs(Number(doc.total_amount) - r2(g.taxable + saved.cgst + saved.sgst + saved.igst)) > 0.005;
  } else if (doc.id && doc.total_amount) manualTotal = Math.abs(Number(doc.total_amount) - gstNow().total) > 0.005;
  const recalc = () => {
    const tt = taxTypeNow(), g = gstNow();
    const other = gstStateCode($("#party_gstin").value, partyState());
    $("#gst_why").textContent = $("#tax_type").value ? "Chosen by hand"
      : other ? `${stateName(ownCode) || ownCode} to ${stateName(other) || other}: ${other === ownCode ? "same state" : "other state"}`
      : "Party state not known: taken as same state";
    $("#tax_type").options[0].textContent = `Auto: ${autoType() === "IGST" ? "IGST" : "CGST + SGST"}`;
    $$(".tx.cs").forEach((x) => (x.hidden = tt === "IGST"));
    $$(".tx.ig").forEach((x) => (x.hidden = tt !== "IGST"));
    const pct = g.rates.length === 1 ? g.rates[0] : null;
    $$(".tx.cs .pct").forEach((x) => (x.textContent = pct !== null ? `${pct / 2}%` : ""));
    $(".tx.ig .pct").textContent = pct !== null ? `${pct}%` : "";
    if (!manualTax) {
      $("#cgst").value = (tt === "IGST" ? 0 : g.cgst).toFixed(2);
      $("#sgst").value = (tt === "IGST" ? 0 : g.sgst).toFixed(2);
      $("#igst").value = (tt === "IGST" ? g.igst : 0).toFixed(2);
    }
    const tax = tt === "IGST" ? num($("#igst").value) : num($("#cgst").value) + num($("#sgst").value);
    if (!manualTotal) $("#total_amount").value = r2(g.taxable + tax).toFixed(2);
    $("#subtotal").textContent = money(g.taxable);
    const diff = r2(num($("#total_amount").value) - g.taxable - tax);
    $("#taxdiff").textContent = Math.abs(diff) >= 0.01 ? `Total differs from taxable + GST by ${money(diff)} (round off or other charges)` : "";
    if ($("#regst")) $("#regst").hidden = !manualTax && !manualTotal;
  };
  const addLine = () => { tbody.insertAdjacentHTML("beforeend", lineRow({}, products, flag, type)); renumber(); };
  if ($("#addline")) $("#addline").onclick = addLine;
  tbody.addEventListener("click", (e) => {
    const t = e.target, cl = t.classList;
    if (cl.contains("rm")) { const r = t.closest("tr"); panelOf(r)?.remove(); r.remove(); renumber(); return; }
    if (cl.contains("partsbtn")) {
      const r = t.closest("tr"), pr = panelOf(r);
      pr.hidden = !pr.hidden;
      const blank = !pr.hidden && editable && !$("tr.pt", pr);
      if (blank) $("tbody", pr).insertAdjacentHTML("beforeend", partRow({}, products));
      partsUi(r);
      if (blank) $("tr.pt:last-child [name=pt_desc]", pr)?.focus();
      return;
    }
    const pr = t.closest("tr.partsrow");
    if (!pr) return;
    const r = pr.previousElementSibling;
    if (cl.contains("addpt")) { $("tbody", pr).insertAdjacentHTML("beforeend", partRow({}, products)); $("tr.pt:last-child [name=pt_desc]", pr).focus(); }
    else if (cl.contains("rmpt")) t.closest("tr.pt").remove();
    else if (cl.contains("frombom")) {
      const pid = Number($("[name=product_id]", r).value);
      const have = new Set($$("[name=pt_item]", pr).map((x) => x.value));
      $$("tr.pt", pr).forEach((x) => { if (!$("[name=pt_item]", x).value && !$("[name=pt_desc]", x).value && !$("[name=pt_part]", x).value) x.remove(); });
      for (const b of bom.filter((b) => b.product_id === pid && !have.has(String(b.component_id))))
        $("tbody", pr).insertAdjacentHTML("beforeend", partRow({ product_id: b.component_id, part_no: b.code, description: b.name, qty_per: b.qty_per, uom: b.uom }, products));
    } else if (cl.contains("up")) {
      // A row read as a part that is really its own order line: move it up as a main line.
      const x = t.closest("tr.pt"), fg = num($("[name=qty]", r).value) || 1, v = (n) => $(`[name=${n}]`, x).value;
      const qty = v("pt_qty") === "" ? "" : num(v("pt_qty")) * fg;
      const line = { product_id: Number(v("pt_item")) || null, party_part_no: v("pt_part"), description: v("pt_desc"), qty, uom: v("pt_uom") };
      x.remove();
      pr.insertAdjacentHTML("afterend", lineRow(line, products, flag, type));
    } else return;
    partsUi(r); renumber();
  });
  tbody.addEventListener("input", (e) => {
    if (e.target.name === "pt_qty") partsUi(e.target.closest("tr.partsrow").previousElementSibling);
    if (e.target.name === "qty" && type === "customer_po") partsUi(e.target.closest("tr"));
  });
  tbody.addEventListener("change", (e) => {
    const pr = e.target.closest("tr.partsrow");
    if (pr) {
      if (e.target.name === "pt_item") {
        const p = products.find((p) => String(p.id) === e.target.value), x = e.target.closest("tr");
        const f = (n) => $(`[name=${n}]`, x);
        if (p) { if (!f("pt_desc").value) f("pt_desc").value = p.name; if (!f("pt_part").value) f("pt_part").value = p.customer_part_no || p.code; if (!f("pt_uom").value) f("pt_uom").value = p.uom || ""; }
      }
      partsUi(pr.previousElementSibling);
      return;
    }
    const r = e.target.closest("tr");
    const f = (n) => $(`[name=${n}]`, r);
    if (e.target.name === "product_id") {
      const p = products.find((p) => String(p.id) === e.target.value);
      if (p) {
        if (!f("description").value) f("description").value = p.name;
        if (!f("party_part_no").value && p.customer_part_no) f("party_part_no").value = p.customer_part_no;
        if (!f("uom").value) f("uom").value = p.uom || "";
        if (!f("hsn").value) f("hsn").value = p.hsn || "";
        const rate = d.side === "sales" ? p.sale_rate : p.purchase_rate;
        if (!f("rate").value && rate) f("rate").value = rate;
        if (p.gst_rate !== null && p.gst_rate !== undefined && p.gst_rate !== "") f("gst_rate").value = numStr(p.gst_rate);
        f("create").checked = false;
      }
      $(".newbox", r).hidden = !!p;
    }
    if (["qty", "rate", "product_id"].includes(e.target.name) && f("qty").value && f("rate").value)
      f("amount").value = (num(f("qty").value) * num(f("rate").value)).toFixed(2);
    if (type === "customer_po") partsUi(r);
    recalc();
  });
  tbody.addEventListener("input", (e) => ["amount", "gst_rate"].includes(e.target.name) && recalc());
  if (editable) attachSuggest(tbody, {
    products, recent, rateKey: d.side === "sales" ? "sale_rate" : "purchase_rate",
    onPick: (r, o) => {
      const f = (n) => $(`[name=${n}]`, r);
      f("description").value = o.name || "";
      f("party_part_no").value = o.part || "";
      if (o.hsn) f("hsn").value = o.hsn;
      if (o.uom) f("uom").value = o.uom;
      if (o.rate && !f("rate").value) f("rate").value = o.rate;
      if (o.gst !== null && o.gst !== undefined && o.gst !== "") f("gst_rate").value = numStr(o.gst);
      if (o.id && type !== "quotation") f("product_id").value = String(o.id);
      (o.id && type !== "quotation" ? f("product_id") : f("rate")).dispatchEvent(new Event("change", { bubbles: true }));
      f("qty").focus();
    },
  });
  $("#total_amount").addEventListener("input", () => { manualTotal = true; recalc(); });
  $("#cgst").addEventListener("input", () => { manualTax = true; $("#sgst").value = $("#cgst").value; recalc(); });
  $("#sgst").addEventListener("input", () => { manualTax = true; recalc(); });
  $("#igst").addEventListener("input", () => { manualTax = true; recalc(); });
  $("#tax_type").addEventListener("change", () => { manualTax = false; recalc(); });
  $("#party_gstin").addEventListener("input", recalc);
  if ($("#regst")) $("#regst").onclick = () => { manualTax = manualTotal = false; recalc(); };
  $("#party_id").onchange = (e) => {
    const o = e.target.selectedOptions[0];
    $("#create_party_box").hidden = !!e.target.value;
    if (e.target.value) { $("#party_name").value = o.dataset.name; if (o.dataset.gstin) $("#party_gstin").value = o.dataset.gstin; }
    recalc();
  };
  if (editable) {
    const form = $("#party_id").closest("form") || document.querySelector("main");
    quickNew(form, "#party_id", d.side === "sales" ? "customers" : "vendors", {
      preset: () => ({ name: $("#party_name").value, gstin: $("#party_gstin").value }),
      label: (r) => `${r.name} (${r.code})`,
      attrs: (r) => `data-name="${h(r.name)}" data-gstin="${h(r.gstin)}"`,
      onCreated: (r) => parties.push(r),
    });
    const sales = d.side === "sales";
    quickNew(form, "select.prod", "products", {
      preset: (s) => {
        const r = s.closest("tr"), v = (n) => $(`[name=${n}]`, r)?.value || "";
        const part = s.name === "pt_item";
        return {
          name: v(part ? "pt_desc" : "description"), uom: v(part ? "pt_uom" : "uom") || "NOS",
          category: part ? "CP" : sales ? "FG" : "RM", sellable: sales && !part, purchasable: !sales || part,
          customer_part_no: sales ? v(part ? "pt_part" : "party_part_no") : "", hsn: v("hsn"), gst_rate: v("gst_rate") || 18,
          [sales ? "sale_rate" : "purchase_rate"]: v("rate"),
        };
      },
      onCreated: (r) => products.push(r),
    });
  }
  if ($("[name=delivery_days]")) $("[name=delivery_days]").addEventListener("input", (e) => { e.target.value = e.target.value.replace(/\D/g, ""); });
  if (type === "purchase_order" && $("[name=delivery_days]")) {
    const showBy = () => {
      const n = parseInt($("[name=delivery_days]").value, 10), base = $("[name=doc_date]").value || new Date().toISOString().slice(0, 10);
      if (Number.isNaN(n)) return ($("#dd_by").textContent = "");
      const t = new Date(base + "T00:00:00Z"); t.setUTCDate(t.getUTCDate() + n);
      $("#dd_by").textContent = `By ${t.toISOString().slice(0, 10).split("-").reverse().join("/")}`;
    };
    $("[name=delivery_days]").addEventListener("input", showBy);
    $("[name=doc_date]").addEventListener("change", showBy);
  }
  if (!lines.length && editable) addLine();
  // Parts read from the uploaded PO, or on a view-only order, are shown open.
  if (found || !editable) $$("tr.partsrow", tbody).forEach((pr) => { if ($("tr.pt", pr)) pr.hidden = false; });
  renumber();

  $("#f").onsubmit = async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const body = Object.fromEntries(["party_id", "party_name", "party_gstin", "doc_no", "doc_date", "delivery_date", "delivery_days", "terms", "status", "segment", "total_amount", "tax_type", "cgst", "sgst", "igst", "notes"].map((k) => [k, fd.get(k)]));
    body.create_party = fd.has("create_party");
    body.parent_id = doc.parent_id || null;
    body.id = doc.id || null;
    body.pdf_file = doc.pdf_file || "";
    body.lines = mainRows().map((r) => ({
      product_id: $("[name=product_id]", r).value, party_part_no: $("[name=party_part_no]", r).value,
      description: $("[name=description]", r).value, hsn: $("[name=hsn]", r).value, qty: $("[name=qty]", r).value,
      uom: $("[name=uom]", r).value, rate: $("[name=rate]", r).value, amount: $("[name=amount]", r).value, gst_rate: $("[name=gst_rate]", r).value,
      create: type !== "quotation" && !$(".newbox", r).hidden && $("[name=create]", r).checked, category: $("[name=category]", r).value,
      ...(panelOf(r) ? {
        parts: $$("tr.pt", panelOf(r)).map((x) => ({ product_id: $("[name=pt_item]", x).value, part_no: $("[name=pt_part]", x).value,
          description: $("[name=pt_desc]", x).value, qty_per: $("[name=pt_qty]", x).value, uom: $("[name=pt_uom]", x).value })),
        save_bom: !$(".savebom", panelOf(r)).hidden && $("[name=save_bom]", panelOf(r)).checked,
      } : {}),
    }));
    const btn = e.submitter;
    busy(btn, true, "Saving…");
    try {
      const res = await api("POST", `/api/d/${type}/save`, body);
      res.messages.forEach((m) => flash(m, m.startsWith("Note:") ? "error" : "ok"));
      flash(`${d.singular} ${res.ref_no} saved.`);
      if (location.hash === `#/d/${type}/${res.id}`) route(); else location.hash = `#/d/${type}/${res.id}`;
    } catch (err) {
      busy(btn, false);
      $("#err").innerHTML = errorBox([err.message]);
      scrollTo(0, 0);
    }
  };
  if ($("#del")) $("#del").onclick = async () => {
    if (!confirm(`Delete ${doc.ref_no}?`)) return;
    await api("DELETE", `/api/d/${type}/${doc.id}`);
    flash("Deleted.");
    location.hash = `#/d/${type}`;
  };
};

function convertButtons(type, doc) {
  const out = [];
  for (const t of CONVERT[type] || []) {
    if (t === "invoice") { if (can("sales_invoice", "edit")) out.push(`<a class="btn primary" href="#/invoices/new?from=${doc.id}">🧾 Make Invoice</a>`); }
    else if (can(t, "edit")) out.push(`<a class="btn primary" href="#/d/${t}/new?from=${doc.id}">${DOC_TYPES[t].icon} Make ${h(DOC_TYPES[t].singular)}</a>`);
  }
  if ((type === "quotation" || type === "customer_po") && can("sales_invoice", "edit")) out.push(proformaButton(type, doc.id));
  if ((type === "customer_po" || type === "purchase_order") && can("accounts", "edit") && doc.party_id)
    out.push(`<a class="btn" href="#/payments/new?dir=${type === "customer_po" ? "in" : "out"}&party=${doc.party_id}&order=${doc.id}">💰 Record advance</a>`);
  if (type === "vendor_invoice" && can("accounts", "edit") && doc.party_id)
    out.push(`<a class="btn" href="#/payments/new?dir=out&party=${doc.party_id}&bill=${doc.id}&ref=${encodeURIComponent(doc.doc_no || "")}">💰 Record payment</a>`);
  return out.join("");
}

// ------------------------------------------------------------------ admin
pages.users = async () => {
  if (!can("users")) return pages.forbidden();
  const { rows } = await api("GET", "/api/users");
  layout(`
    <div class="head"><h1>Users <small>(${rows.length})</small></h1><div class="actions">
      ${can("users", "edit") ? '<a class="btn primary" href="#/users/new">＋ New User</a>' : ""}
      <a class="btn" href="#/permissions">🛡️ What each role can do</a></div></div>
    <div class="scroll"><table class="grid"><tr><th>Username</th><th>Full name</th><th>Role</th><th>Email</th><th>Phone</th><th>Active</th></tr>
      ${rows.map((r) => `<tr class="click ${r.active ? "" : "inactive"}" data-href="#/users/${r.id}"><td><b>${h(r.username)}</b></td><td>${h(r.full_name)}</td>
        <td><span class="pill">${h(r.role)}</span></td><td>${h(r.email)}</td><td>${h(r.phone)}</td><td>${r.active ? "✓" : ""}</td></tr>`).join("")}
    </table></div>`);
};

pages.userForm = async (id) => {
  if (!can("users", id === "new" ? "edit" : "view")) return pages.forbidden();
  const row = id === "new" ? null : (await api("GET", "/api/users")).rows.find((u) => String(u.id) === id);
  const v = row || { role: "Sales", active: 1 };
  const ed = can("users", "edit");
  layout(`
    <div class="head"><h1>${row ? "Edit user" : "New user"}</h1><a class="btn" href="#/users">← Back to users</a></div>
    <div id="err"></div>
    <form id="f" class="card form-grid"><fieldset ${ed ? "" : "disabled"}>
      <label>Username <span class="req">*</span><input name="username" value="${h(v.username)}" required autocomplete="off"><small>Used to log in, e.g. ravi.store</small></label>
      <label>Full name <span class="req">*</span><input name="full_name" value="${h(v.full_name)}" required></label>
      <label>Role <span class="req">*</span><select name="role">${ROLES.map((r) => `<option ${v.role === r ? "selected" : ""}>${r}</option>`).join("")}</select>
        <small><a href="#/permissions">See what each role can do</a></small></label>
      <label>${row ? "New password (leave blank to keep)" : 'Password <span class="req">*</span>'}<input name="password" type="password" autocomplete="new-password" ${row ? "" : "required"} minlength="6"></label>
      <label>Email<input name="email" type="email" value="${h(v.email)}"></label>
      <label>Phone<input name="phone" value="${h(v.phone)}"></label>
      <label class="check"><input type="checkbox" name="active" ${v.active ? "checked" : ""}> Active (can log in)</label>
    </fieldset>${ed ? '<div class="full buttons"><button class="btn primary">💾 Save user</button></div>' : ""}</form>`);
  $("#f").onsubmit = async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const body = Object.fromEntries(fd);
    body.active = fd.has("active");
    try {
      row ? await api("PUT", `/api/users/${row.id}`, body) : await api("POST", "/api/users", body);
      flash("User saved.");
      location.hash = "#/users";
    } catch (err) { $("#err").innerHTML = errorBox([err.message]); }
  };
};

pages.permissions = async () => {
  if (!can("users")) return pages.forbidden();
  const { rows } = await api("GET", "/api/permissions");
  const perms = Object.fromEntries(rows.map((r) => [`${r.role}:${r.module}`, r.level]));
  const ed = can("users", "edit");
  layout(`
    <h1>Role permissions</h1>
    <p class="muted"><b>None</b> = menu hidden. <b>View</b> = can see and export. <b>Edit</b> = can add, change, import and delete. Admin always has full access.</p>
    <form id="f" class="card"><div class="scroll"><table class="grid perm">
      <tr><th>Module</th>${ROLES.map((r) => `<th>${r}</th>`).join("")}</tr>
      ${Object.entries(MODULES).map(([mod, label]) => `<tr><td><b>${label}</b></td>${ROLES.map((r) => `<td>${r === "Admin" ? '<span class="pill">edit</span>' :
        `<select name="${r}:${mod}" class="lvl-${perms[`${r}:${mod}`] || "none"}" ${ed ? "" : "disabled"}>${LEVELS.map((l) => `<option ${(perms[`${r}:${mod}`] || "none") === l ? "selected" : ""}>${l}</option>`).join("")}</select>`}</td>`).join("")}</tr>`).join("")}
    </table></div>${ed ? '<div class="buttons"><button class="btn primary">💾 Save permissions</button></div>' : ""}</form>`);
  $$("#f select").forEach((s) => (s.onchange = () => (s.className = "lvl-" + s.value)));
  $("#f").onsubmit = async (e) => {
    e.preventDefault();
    await api("PUT", "/api/permissions", { perms: Object.fromEntries(new FormData(e.target)) });
    flash("Role permissions saved.");
    route();
  };
};

pages.settings = async () => {
  if (S.user.role !== "Admin") return pages.forbidden();
  const s = S.settings;
  const { rows } = await api("GET", "/api/invoice-counter");
  const fy = (() => { const d = new Date(); return String((d.getMonth() >= 3 ? d.getFullYear() : d.getFullYear() - 1) % 100).padStart(2, "0"); })();
  const last = rows.find((r) => r.name === "invoice_" + fy)?.value ?? 0;
  const inp = (k, label, help = "", extra = "") => `<label>${label}<input name="${k}" value="${h(s[k])}" ${extra}>${help ? `<small>${help}</small>` : ""}</label>`;
  const ta = (k, label, rows = 3) => `<label class="full">${label}<textarea name="${k}" rows="${rows}">${h(s[k])}</textarea></label>`;
  layout(`
    <h1>Company settings</h1>
    <p class="muted">These details print on every invoice.</p>
    <form id="f" class="card form-grid">
      ${inp("company_name", "Company name")}
      ${inp("company_gstin", "Our GSTIN", "Also used when reading PDFs: our own GSTIN is skipped so the customer's or vendor's is picked.", 'maxlength="15" class="upper"')}
      ${inp("company_pan", "Our PAN", "", 'class="upper"')}
      ${inp("company_state", "State code", "e.g. 27 Maharashtra")}
      ${inp("company_gst_wef", "GST W.E.F.", "e.g. 01/07/2017")}
      ${inp("company_email", "Email")}
      ${inp("company_mobile", "Mobile")}
      ${inp("invoice_prefix", "Invoice number prefix", "Invoices are numbered PREFIX/YY-NNN, e.g. R/26-005")}
      <label>Link earlier documents until<input type="date" name="link_old_until" value="${h(s.link_old_until)}"><small>Setup period: old orders, GRNs, bills and invoices can be linked to the document they came from. Clear the date to switch it off.</small></label>
      ${ta("company_address", "Address", 2)}
      ${ta("company_tagline", "Tagline under the logo", 2)}
      ${ta("bank_details", "Bank details")}
      ${ta("invoice_terms", "Terms & conditions (invoices and sales orders)")}
      ${ta("quotation_terms", "Terms & conditions on quotations", 4)}
      ${ta("po_terms", "Terms & conditions on purchase orders", 4)}
      ${ta("invoice_declaration", "Declaration", 4)}
      <div class="full buttons"><button class="btn primary">💾 Save</button></div>
    </form>
    <form id="cnt" class="card form-grid">
      <h2 class="full">Invoice number series</h2>
      <label>Financial year<input name="fy" value="${fy}" maxlength="2"><small>26 = April 2026 to March 2027</small></label>
      <label>Last invoice number used<input name="last" value="${last}" inputmode="numeric"><small>Next invoice will be ${h(s.invoice_prefix || "R")}/${fy}-${String(Number(last) + 1).padStart(3, "0")}</small></label>
      <div class="full buttons"><button class="btn">Update series</button></div>
    </form>`);
  $("#f").onsubmit = async (e) => {
    e.preventDefault();
    await api("PUT", "/api/settings", Object.fromEntries(new FormData(e.target)));
    await loadMe();
    flash("Settings saved.");
    route();
  };
  $("#cnt").onsubmit = async (e) => {
    e.preventDefault();
    try { await api("PUT", "/api/invoice-counter", Object.fromEntries(new FormData(e.target))); flash("Invoice series updated."); route(); }
    catch (err) { flash(err.message, "error"); route(); }
  };
};

pages.forbidden = () => layout(`<h1>Not allowed</h1><p>Your role does not have access to this page. Ask the Admin if you need it.</p><p><a class="btn" href="#/">Back to Home</a></p>`);
pages.notFound = () => layout(`<h1>Page not found</h1><p><a class="btn" href="#/">Back to Home</a></p>`);

const more = morePages({ api, quickNew, newOpt, layout, can, flash, $, $$, errorBox, busy, get S() { return S; }, forbidden: () => pages.forbidden() });
const costing = costingPages({ api, layout, $ });
const stockCheck = stockCheckPage({ api, layout, flash, $$, busy, get S() { return S; }, forbidden: () => pages.forbidden() });
const bank = bankPages({ api, layout, can, flash, $, $$, errorBox, busy });
const plan = planPages({ api, layout, can, flash, $, $$, errorBox, busy, get S() { return S; }, forbidden: () => pages.forbidden(), bomCard: (p, ed) => more.bomCard(p, ed) });
const pf = proformaPages({ api, layout, can, flash, $, $$, errorBox, busy, route, get S() { return S; }, forbidden: () => pages.forbidden() });
const inv = invoicePages({ api, quickNew, newOpt, layout, can, flash, $, $$, errorBox, busy, get S() { return S; }, forbidden: () => pages.forbidden() });

// ------------------------------------------------------------------ router
async function loadMe() {
  // On opening the app, index.html has already asked for /api/me while the app files were loading; use that answer once.
  const early = window.RAY_ME; window.RAY_ME = null;
  const me = (early && await early.then((r) => (r && r.ok ? r.json() : null)).catch(() => null)) || await api("GET", "/api/me");
  S = { user: me.user, perms: me.perms || {}, settings: me.settings || S.settings, defaultPw: me.defaultPw };
  addCategories(me.categories);
  if (S.user) { applyTheme(S.user.theme); if (!IN_POPUP) startNotifications(api); }
}

// A slow page that finishes after a newer one would paint over it; if that happens, draw the current page again.
let routeSeq = 0, doneSeq = 0;
async function route() {
  const seq = ++routeSeq;
  try { await routeInner(); } finally {
    document.title = document.querySelector(".print-area")?.dataset.pdfName || "Ray Precicomp ERP"; popupPageShown(); if (seq < doneSeq) { flashes = shownFlashes.concat(flashes); route(); } else doneSeq = seq; }
}

async function routeInner() {
  const path = (location.hash.slice(1) || "/").split("?")[0];
  if (!S.user && path !== "/login") { location.hash = "#/login"; return; }
  if (path === "/login") return S.user ? (location.hash = "#/") : pages.login();
  const p = path.split("/").filter(Boolean);
  try {
    if (!p.length) return await pages.dashboard();
    if (p[0] === "m" && MASTERS[p[1]]) {
      if (!can(p[1])) return pages.forbidden();
      if (p.length === 2) return await pages.masterList(p[1]);
      if (p[2] === "import") return pages.masterImport(p[1]);
      return await pages.masterForm(p[1], p[2]);
    }
    if (p[0] === "d" && DOC_TYPES[p[1]]) {
      if (!can(p[1])) return pages.forbidden();
      if (p.length === 2) return await pages.docList(p[1]);
      if (p[2] === "upload") return pages.docUpload(p[1]);
      if (p[3] === "print") return await docPrint({ api, layout, S }, p[1], p[2]);
      const from = new URLSearchParams(location.hash.split("?")[1] || "").get("from");
      if (p[2] === "new" && from) {
        if (!can(p[1], "edit")) return pages.forbidden();
        return await pages.docForm(p[1], null, await api("GET", `/api/convert/${from}/${p[1]}`));
      }
      return await pages.docForm(p[1], p[2] === "new" ? null : p[2]);
    }
    if (p[0] === "invoices") {
      if (!can("sales_invoice")) return pages.forbidden();
      if (!p[1]) return await inv.list();
      if (p[1] === "new") return await inv.form(null);
      if (p[2] === "print") return await inv.print(p[1]);
      return await inv.form(p[1]);
    }
    if (p[0] === "proforma") {
      if (!can("sales_invoice")) return pages.forbidden();
      if (!p[1]) return await pf.list();
      if (p[2] === "print") return await pf.print(p[1]);
      return await pf.form(p[1]);
    }
    if (p[0] === "stock") {
      if (!can("stock")) return pages.forbidden();
      if (!p[1]) return await more.stockList();
      if (p[1] === "entry") return await more.stockEntry();
      if (p[1] === "moves") return await more.stockMoves();
      return await more.stockItem(p[1]);
    }
    if (p[0] === "production") {
      if (!can("production")) return pages.forbidden();
      if (p[1] === "master") return p[2] ? await plan.masterItem(p[2]) : await plan.master();
      if (p[1] === "daily" || p[1] === "log") { location.hash = "#/production"; return; } // old links: everything is on one page now
      return p[2] === "edit" ? await plan.edit(p[1]) : await plan.board();
    }
    if (p[0] === "eway" && p[2]) {
      if (!can(p[1] === "invoice" ? "sales_invoice" : p[1])) return pages.forbidden();
      return await ewayPage({ api, layout, S, can, flash, $, errorBox, busy }, p[1], p[2]);
    }
    if (p[0] === "bank") {
      if (!can("accounts")) return pages.forbidden();
      if (p[1] === "accounts") return p[2] ? await bank.accountStatement(p[2]) : await bank.accounts();
      return p[1] === "expenses" ? await bank.expenses() : await bank.bank();
    }
    if (p[0] === "load-data") return await more.loadData();
    if (p[0] === "stock-check") return await stockCheck();
    if (p[0] === "costing") {
      if (!can("costing")) return pages.forbidden();
      if (p[1] === "invoice" && p[2]) return await costing.invoice(p[2]);
      if (p[1] === "product" && p[2]) return await costing.product(p[2]);
      return await costing.report();
    }
    if (p[0] === "purchase-register") return can("vendor_invoice") ? await more.purchaseRegister() : pages.forbidden();
    if (p[0] === "sales-register") return can("sales_invoice") ? await more.salesRegister() : pages.forbidden();
    if (p[0] === "accounts" || p[0] === "payments") {
      if (!can("accounts")) return pages.forbidden();
      if (p[0] === "payments") return p[1] === "new" ? await more.paymentForm() : await more.payments();
      return p[1] ? await more.statement(p[1], p[2]) : await more.accounts();
    }
    if (p[0] === "users") return p[1] ? await pages.userForm(p[1]) : await pages.users();
    if (p[0] === "permissions") return await pages.permissions();
    if (p[0] === "settings") return await pages.settings();
    if (p[0] === "password") return pages.password();
    return pages.notFound();
  } catch (err) {
    if (err.status === 401) return;
    if (err.status === 403) return pages.forbidden();
    layout(errorBox([err.message]));
  }
}

// Any list: click a column heading to sort by it; click again to reverse.
const sortKey = (text) => {
  const t = text.trim();
  let m = t.match(/^(\d{2})\/(\d{2})\/(\d{4})/);
  if (m) return [0, Number(m[3] + m[2] + m[1])];
  m = t.replace(/[₹\s]/g, "").replace(/,/g, "");
  if (/^-?\d+(\.\d+)?$/.test(m)) return [0, Number(m)];
  const n = t.match(/^([A-Z]{1,5}[-/])(\d+)$/i); // codes like PO-00012 sort by their number
  if (n) return [1, n[1].toLowerCase() + n[2].padStart(10, "0")];
  return [t ? 1 : 2, t.toLowerCase()];
};
document.addEventListener("click", (e) => {
  const th = e.target.closest("table.grid th");
  if (!th || !th.textContent.trim() || e.target.closest("a, button, input, select")) return;
  const head = th.parentElement, table = th.closest("table");
  const col = [...head.children].indexOf(th);
  const rows = [...table.querySelectorAll("tr")].filter((r) => r !== head && r.closest("table") === table && r.querySelector("td") && !r.classList.contains("tot") && !r.classList.contains("logrow")
    && !(r.children.length === 1 && r.children[0].colSpan > 1));
  if (rows.length < 2) return;
  const dir = th.dataset.sort === "asc" ? "desc" : "asc";
  head.querySelectorAll("th").forEach((x) => delete x.dataset.sort);
  th.dataset.sort = dir;
  const keyed = rows.map((r) => [sortKey(r.children[col]?.textContent || ""), r]);
  keyed.sort(([a], [b]) => (a[0] - b[0]) || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  if (dir === "desc") keyed.reverse();
  const anchor = rows[rows.length - 1].nextSibling, parent = rows[0].parentElement;
  keyed.forEach(([, r]) => parent.insertBefore(r, anchor));
  table.querySelectorAll("tr.logrow").forEach((lr) => table.querySelector(`tr[data-line="${lr.dataset.for}"]`)?.after(lr)); // detail rows stay under their row
});
document.addEventListener("click", (e) => {
  if (e.target.closest("a, button, input, select")) return;
  const tr = e.target.closest("tr[data-href]");
  if (tr) location.hash = tr.dataset.href;
});
window.addEventListener("hashchange", (e) => { if (popupHashChange(e)) return; scrollTo(0, 0); route(); });
window.addEventListener("popup-saved", () => route()); // something was saved in a pop-up form: show it in the list behind

(async () => {
  try { await loadMe(); } catch { /* not logged in */ }
  // once the first page is on screen, fetch the Excel tool in the background
  const later = window.requestIdleCallback || ((f) => setTimeout(f, 1500));
  route().finally(() => { window.RAY_BRIEF = null; later(() => loadXLSX().catch(() => {})); });
})();
