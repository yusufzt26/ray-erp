// Quick search in the top bar: type a few letters to open a page, start a new entry, or find a record.
// Pages and "new" actions are matched here; records (invoices, orders, customers, products...) come from /api/search.
import { DOC_TYPES, MASTERS } from "./fields.js";

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

// Extra words people type for each document, so "bill", "dc" or "inward" still finds it.
const DOC_WORDS = {
  quotation: "quote offer enquiry",
  customer_po: "customer po order so",
  delivery_challan: "dc dispatch challan",
  purchase_order: "po vendor supplier order",
  grn: "grn goods receipt inward material received mrn",
  vendor_invoice: "bill supplier purchase invoice",
};

export const searchHtml = () => `
  <div class="gs" id="gs">
    <button type="button" class="gs-open" id="gs_open" aria-label="Search">🔍</button>
    <div class="gs-box" role="search">
      <button type="button" class="gs-back" id="gs_back" aria-label="Close search">←</button>
      <input id="gs_q" type="search" placeholder="Search or go to… (invoice, PO, customer, stock)" autocomplete="off" spellcheck="false" aria-label="Search or go to">
      <kbd class="gs-key" title="Press / from any page">/</kbd>
      <div class="gs-drop" id="gs_drop" role="listbox" hidden></div>
    </div>
  </div>`;

/** Everything this user may open or create, with the words that find it. */
function commands(can, S) {
  const c = [];
  const add = (group, icon, label, href, words = "", ok = true) => ok && c.push({ group, icon, label, href, words: (label + " " + words).toLowerCase() });
  // create new
  add("new", "🧾", "New Sales Invoice", "#/invoices/new", "bill tax invoice sale", can("sales_invoice", "edit"));
  add("new", "📄", "New Proforma Invoice", "#/proforma/new", "pi advance", can("sales_invoice", "edit"));
  for (const [k, d] of Object.entries(DOC_TYPES)) {
    if (!can(k, "edit")) continue;
    if (d.pdf) {
      add("new", "⬆", `Upload ${d.singular}`, `#/d/${k}/upload`, `${DOC_WORDS[k] || ""} pdf excel photo scan`);
      add("new", "＋", `New ${d.singular} (type by hand)`, `#/d/${k}/new`, DOC_WORDS[k] || "");
    } else add("new", d.icon, `New ${d.singular}`, `#/d/${k}/new`, DOC_WORDS[k] || "");
  }
  add("new", "⬇", "Payment received", "#/payments/new?dir=in", "receipt collection money in customer paid", can("accounts", "edit"));
  add("new", "⬆", "Payment made", "#/payments/new?dir=out", "pay vendor supplier money out", can("accounts", "edit"));
  add("new", "📊", "Stock entry", "#/stock/entry", "opening issue shop floor correction sales return scrap", can("stock", "edit"));
  add("new", "🔧", "Log production: Pipe forming", "#/production?mod=pf&tab=plan", "made output daily entry pf tube", can("production", "edit"));
  add("new", "🔩", "Log production: Assembly", "#/production?mod=as&tab=plan", "made output daily entry assy", can("production", "edit"));
  for (const [k, m] of Object.entries(MASTERS)) add("new", "＋", `New ${m.singular}`, `#/m/${k}/new`, k === "products" ? "item part" : k === "vendors" ? "supplier" : "", can(k, "edit"));
  // pages, lists and reports
  add("page", "🏠", "Home", "#/", "dashboard today brief");
  for (const [k, d] of Object.entries(DOC_TYPES)) add("page", d.icon, d.title, `#/d/${k}`, `${DOC_WORDS[k] || ""} list`, can(k));
  add("page", "🧾", "Sales Invoices", "#/invoices", "bill list", can("sales_invoice"));
  add("page", "📄", "Proforma Invoices", "#/proforma", "pi list", can("sales_invoice"));
  add("page", "📈", "Sales Register", "#/sales-register", "report gst sales month", can("sales_invoice"));
  add("page", "📉", "Purchase Register", "#/purchase-register", "report gst purchase month", can("vendor_invoice"));
  add("page", "📊", "Stock", "#/stock", "balance store", can("stock"));
  add("page", "📋", "Stock entries made", "#/stock/moves", "history movements", can("stock"));
  add("page", "🔧", "Pipe forming plan", "#/production?mod=pf&tab=plan", "production pf tube forming week month", can("production"));
  add("page", "🔩", "Assembly plan", "#/production?mod=as&tab=plan", "production as assy week month", can("production"));
  add("page", "👥", "Customer demand", "#/production?tab=demand", "production pending orders to make", can("production"));
  add("page", "🧾", "Material needed", "#/production?tab=material", "production shortage raw material rm", can("production"));
  add("page", "📝", "Production entries", "#/production?tab=entries", "production log history", can("production"));
  add("page", "♻", "Rejected / scrap", "#/production?tab=scrap", "production reject", can("production"));
  add("page", "⚙️", "Production master / BOM", "#/production/master", "bom bill of material", can("production"));
  add("page", "💹", "Profit & Material Cost", "#/costing", "costing margin", can("costing"));
  add("page", "💰", "Accounts: to collect from customers", "#/accounts", "receivable outstanding", can("accounts"));
  add("page", "💰", "Accounts: to pay vendors", "#/accounts?tab=pay", "payable outstanding", can("accounts"));
  add("page", "📋", "All payments", "#/payments", "receipts", can("accounts"));
  add("page", "🏦", "Bank statement", "#/bank", "bank match", can("accounts"));
  add("page", "🏦", "Bank accounts", "#/bank/accounts", "bank", can("accounts"));
  add("page", "🏦", "Expenses & other income", "#/bank/expenses", "expense bank", can("accounts"));
  for (const [k, m] of Object.entries(MASTERS)) add("page", m.icon, m.title, `#/m/${k}`, k === "products" ? "items parts" : k === "vendors" ? "suppliers" : "", can(k));
  add("page", "🔑", "Users", "#/users", "logins", can("users"));
  add("page", "🛡️", "Role Permissions", "#/permissions", "access rights", can("users"));
  const admin = can("users") && S.user.role === "Admin";
  add("page", "⚙️", "Company Settings", "#/settings", "gstin address terms bank invoice number", admin);
  add("page", "📂", "Load Old Records", "#/load-data", "import", admin);
  add("page", "🩺", "Stock check", "#/stock-check", "cleanup", admin);
  add("page", "🔒", "Change password", "#/password", "");
  return c;
}

/** Score a command for the typed words: every word must appear; word starts count more. */
function score(cmd, words) {
  let s = 0;
  for (const w of words) {
    const i = cmd.words.indexOf(w);
    if (i < 0) return 0;
    s += i === 0 ? 4 : /[\s(/:&-]/.test(cmd.words[i - 1]) ? 2 : 1;
  }
  return s + (cmd.group === "new" ? 0.5 : 0);
}

export function mountSearch({ can, S, api }) {
  const box = document.getElementById("gs"); if (!box) return;
  const q = document.getElementById("gs_q"), drop = document.getElementById("gs_drop");
  const all = commands(can, S);
  let items = [], sel = 0, seq = 0, timer = 0, recs = [];

  const render = () => {
    const words = q.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) { drop.hidden = true; return; }
    const ranked = (g, n) => all.filter((x) => x.group === g).map((x) => [score(x, words), x]).filter(([s]) => s > 0).sort((a, b) => b[0] - a[0]).slice(0, n).map(([, x]) => x);
    const groups = [["Create new", ranked("new", 4)], ["Open a page", ranked("page", 4)], ["Records", recs]];
    items = groups.flatMap(([, list]) => list);
    if (sel >= items.length) sel = 0;
    let i = 0;
    drop.innerHTML = groups.filter(([, list]) => list.length).map(([title, list]) => `<div class="gs-g">${title}</div>` + list.map((x) => {
      const n = i++;
      return `<a class="gs-r${n === sel ? " sel" : ""}" href="${esc(x.href)}" data-i="${n}" role="option"><span class="gs-i">${x.icon}</span><span class="gs-t">${esc(x.label)}</span>${x.sub ? `<small>${esc(x.sub)}</small>` : ""}</a>`;
    }).join("")).join("") || `<div class="gs-none">Nothing found for “${esc(q.value.trim())}”</div>`;
    drop.hidden = false;
  };
  const fetchRecords = () => {
    clearTimeout(timer);
    const text = q.value.trim(), mine = ++seq;
    if (text.length < 2) { recs = []; render(); return; }
    timer = setTimeout(async () => {
      try {
        const r = await api("GET", "/api/search?" + new URLSearchParams({ q: text }));
        if (mine !== seq) return;
        recs = (r.rows || []).map((x) => ({ ...x, group: "rec" }));
        render();
      } catch { /* records are a bonus: pages still work */ }
    }, 200);
  };
  const close = () => { drop.hidden = true; q.value = ""; recs = []; sel = 0; document.body.classList.remove("gs-on"); q.blur(); };
  const go = (x) => { if (!x) return; const href = x.href; close(); if (location.hash === href) window.dispatchEvent(new HashChangeEvent("hashchange")); else location.hash = href; };

  q.addEventListener("input", () => { sel = 0; render(); fetchRecords(); });
  q.addEventListener("focus", () => { if (q.value.trim()) render(); });
  q.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault(); if (!items.length) return;
      sel = (sel + (e.key === "ArrowDown" ? 1 : items.length - 1)) % items.length; render();
      drop.querySelector(".gs-r.sel")?.scrollIntoView({ block: "nearest" });
    } else if (e.key === "Enter") { e.preventDefault(); go(items[sel]); }
    else if (e.key === "Escape") close();
  });
  drop.addEventListener("mousedown", (e) => e.preventDefault()); // keep focus so the click lands
  drop.addEventListener("click", (e) => { const a = e.target.closest(".gs-r"); if (!a) return; e.preventDefault(); go(items[Number(a.dataset.i)]); });
  q.addEventListener("blur", () => setTimeout(() => { if (document.activeElement !== q) { drop.hidden = true; document.body.classList.remove("gs-on"); } }, 150));
  document.getElementById("gs_open").onclick = () => { document.body.classList.add("gs-on"); document.body.classList.remove("nav-open"); q.focus(); };
  document.getElementById("gs_back").onclick = close;
}

// "/" or Ctrl+K from anywhere (not while typing in a box) jumps to the search.
document.addEventListener("keydown", (e) => {
  const q = document.getElementById("gs_q"); if (!q) return;
  const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName) || document.activeElement?.isContentEditable;
  if ((e.key === "/" && !typing && !e.ctrlKey && !e.metaKey) || ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k")) {
    e.preventDefault(); document.body.classList.add("gs-on"); q.focus(); q.select();
  }
});
