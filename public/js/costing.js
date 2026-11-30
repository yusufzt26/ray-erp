// Profit & Material Cost: what each invoice and product used up (from the material per piece,
// opened down to bought items) valued at purchase cost, against the sale value before GST.
import { segmentFilter } from "./fields.js";
import { saveSheets } from "./download.js";

const h = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const money = (n) => Number(n || 0).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const qtyFmt = (n) => Number(n || 0).toLocaleString("en-IN", { maximumFractionDigits: 3 });
const dmy = (iso) => (iso ? iso.split("-").reverse().join("/") : "");
const r2 = (n) => Math.round(n * 100) / 100;
const params = () => new URLSearchParams(location.hash.split("?")[1] || "");
const today = () => new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10);
const fyStart = () => { const d = new Date(); const y = d.getMonth() >= 3 ? d.getFullYear() : d.getFullYear() - 1; return `${y}-04-01`; };
const pct = (profit, sale) => (sale ? `${(profit / sale * 100).toFixed(1)}%` : "");
const pm = (n) => `<span class="${n < 0 ? "neg" : "pos"}">${money(n)}</span>`;
const warn = (on, title = "Some material has no purchase rate, so the cost is too low") => (on ? ` <span class="pill warn" title="${h(title)}">cost incomplete</span>` : "");
const CAT = { RM: "c-rm", BO: "c-bo" };

export function costingPages(ctx) {
  const { api, layout, $ } = ctx;

  function kpis(sale, cost) {
    const profit = r2(sale - cost);
    return `<div class="quick">
      <div class="tile"><b class="big">₹ ${money(sale)}</b><span>Sale value (before GST)</span></div>
      <div class="tile"><b class="big">₹ ${money(cost)}</b><span>Material cost</span></div>
      <div class="tile"><b class="big ${profit < 0 ? "neg" : ""}">₹ ${money(profit)}</b><span>Profit on material</span></div>
      <div class="tile"><b class="big ${profit < 0 ? "neg" : ""}">${pct(profit, sale) || "–"}</b><span>Margin</span></div>
    </div>`;
  }

  // ------------------------------------------------------------ the report
  async function report() {
    const p = params();
    const from = p.get("from") || fyStart(), to = p.get("to") || today(), seg = p.get("segment") || "";
    const view = ["products", "materials"].includes(p.get("view")) ? p.get("view") : "invoices";
    const d = await api("GET", "/api/reports/costing?" + new URLSearchParams({ from, to, segment: seg }));
    const qsFor = (v) => "#/costing?" + new URLSearchParams({ from, to, view: v, segment: seg });
    const sale = r2(d.invoices.reduce((t, r) => t + r.sale, 0)), cost = r2(d.invoices.reduce((t, r) => t + r.cost, 0));
    const missing = d.invoices.filter((r) => r.missing).length;
    let table = "";
    if (view === "invoices") {
      table = `<tr><th>Invoice No</th><th>Date</th><th>Customer</th><th class="num">Sale value</th><th class="num">Material cost</th><th class="num">Profit</th><th class="num">Margin</th></tr>
        ${d.invoices.map((r) => `<tr class="click" data-href="#/costing/invoice/${r.id}"><td><b>${h(r.inv_no)}</b>${warn(r.missing)}</td><td>${dmy(r.inv_date)}</td><td>${h(r.customer)}</td>
          <td class="num">${money(r.sale)}</td><td class="num">${money(r.cost)}</td><td class="num">${pm(r.profit)}</td><td class="num">${pct(r.profit, r.sale)}</td></tr>`).join("")}
        <tr class="tot"><td colspan="3">Total</td><td class="num">${money(sale)}</td><td class="num">${money(cost)}</td><td class="num">${pm(r2(sale - cost))}</td><td class="num">${pct(sale - cost, sale)}</td></tr>`;
    } else if (view === "products") {
      table = `<tr><th>Item</th><th class="num">Qty sold</th><th class="num">Invoices</th><th class="num">Sale value</th><th class="num">Avg sale / pc</th><th class="num">Material cost / pc</th><th class="num">Material cost</th><th class="num">Profit</th><th class="num">Margin</th></tr>
        ${d.products.map((r) => `<tr ${r.id ? `class="click" data-href="#/costing/product/${r.id}?${new URLSearchParams({ from, to })}"` : ""}><td><b>${h(r.code)}</b> ${h(r.name)}${warn(r.missing)}</td>
          <td class="num">${qtyFmt(r.qty)} ${h(r.uom)}</td><td class="num">${r.invoices}</td><td class="num">${money(r.sale)}</td>
          <td class="num">${r.qty ? money(r.sale / r.qty) : ""}</td><td class="num">${r.qty ? money(r.cost / r.qty) : ""}</td>
          <td class="num">${money(r.cost)}</td><td class="num">${pm(r.profit)}</td><td class="num">${pct(r.profit, r.sale)}</td></tr>`).join("")}
        <tr class="tot"><td colspan="3">Total</td><td class="num">${money(sale)}</td><td></td><td></td><td class="num">${money(cost)}</td><td class="num">${pm(r2(sale - cost))}</td><td class="num">${pct(sale - cost, sale)}</td></tr>`;
    } else {
      const mv = r2(d.materials.reduce((t, m) => t + m.value, 0));
      table = `<tr><th>Material / part used</th><th>Type</th><th class="num">Qty used</th><th class="num">Avg rate</th><th class="num">Value</th><th class="num">Share</th></tr>
        ${d.materials.map((m) => `<tr><td><b>${h(m.code)}</b> ${h(m.name)}${m.missing ? ' <span class="pill warn">no purchase rate or material per piece</span>' : ""}</td><td><span class="chip ${CAT[m.category] || ""}">${h(m.category)}</span></td>
          <td class="num">${qtyFmt(m.qty)} ${h(m.uom)}</td><td class="num">${money(m.rate)}</td><td class="num">${money(m.value)}</td><td class="num">${pct(m.value, mv)}</td></tr>`).join("")}
        <tr class="tot"><td colspan="4">Total</td><td class="num">${money(mv)}</td><td></td></tr>`;
    }
    const tabs = [["invoices", "By invoice"], ["products", "By product"], ["materials", "Material consumed"]];
    layout(`
      <div class="head"><h1>Profit &amp; Material Cost</h1>
        <div class="actions"><button class="btn" id="exx">⬇ Excel</button></div></div>
      <form class="filters" id="flt">
        <label class="inline">From <input type="date" name="from" value="${from}"></label>
        <label class="inline">To <input type="date" name="to" value="${to}"></label>
        <input type="hidden" name="view" value="${view}">
        ${segmentFilter(seg).replace(' onchange="this.form.requestSubmit()"', "")}
        <button class="btn">Show</button>
      </form>
      ${kpis(sale, cost)}
      <p class="muted small">Material cost = what the sold pieces used up as per <b>material per piece</b> (raw material, child parts, bought-out and packing, opened level by level), at the latest purchase rate on or before each invoice date: vendor invoice, else purchase order, else the product's Purchase rate. Labour, power and overheads are not included. Click a row for the full breakdown.</p>
      ${missing ? `<div class="flash warn">${missing} invoice${missing > 1 ? "s have" : " has"} items with no material per piece or no purchase rate, so their cost is shown too low. Open them to see which item needs it.</div>` : ""}
      <div class="tabs">${tabs.map(([k, t]) => `<a href="${qsFor(k)}" class="${view === k ? "on" : ""}">${t}</a>`).join("")}</div>
      ${d.invoices.length ? `<div class="scroll"><table class="grid">${table}</table></div>` : '<p class="muted">No invoices in these dates.</p>'}`);
    $("#flt").onsubmit = (e) => { e.preventDefault(); location.hash = "#/costing?" + new URLSearchParams(new FormData(e.target)); };
    $("#exx").onclick = () => saveSheets(`profit_material_cost_${from}_to_${to}.xlsx`, [
      ["By invoice", [["Invoice No", "Date", "Customer", "Sale value", "Material cost", "Profit", "Margin %", "Cost complete"],
        ...d.invoices.map((r) => [r.inv_no, dmy(r.inv_date), r.customer, r.sale, r.cost, r.profit, r.sale ? r2(r.profit / r.sale * 100) : "", r.missing ? "No" : "Yes"])]],
      ["By product", [["Code", "Item", "Qty sold", "UOM", "Invoices", "Sale value", "Material cost", "Profit", "Margin %"],
        ...d.products.map((r) => [r.code, r.name, r.qty, r.uom, r.invoices, r.sale, r.cost, r.profit, r.sale ? r2(r.profit / r.sale * 100) : ""])]],
      ["Material consumed", [["Code", "Item", "Type", "Qty used", "UOM", "Avg rate", "Value"],
        ...d.materials.map((m) => [m.code, m.name, m.category, r2(m.qty * 1000) / 1000, m.uom, r2(m.rate), m.value])]],
    ], "xlsx");
  }

  // One product's make-up as rows: indented by level, quantities for `qty` pieces.
  function treeRows(node, qty, depth = 0, per = 1) {
    if (!node.parts?.length) return "";
    return node.parts.map((k) => {
      const used = qty * k.per;
      return `<tr class="lvl${Math.min(depth, 3)}"><td style="padding-left:${0.5 + depth * 1.3}rem">${depth ? "└ " : ""}<b>${h(k.code)}</b> ${h(k.name)}</td>
        <td><span class="chip ${CAT[k.category] || ""}">${h(k.category)}</span></td>
        <td class="num">${qtyFmt(k.per)} ${h(k.uom)}</td><td class="num">${qtyFmt(used)} ${h(k.uom)}</td>
        <td class="num">${money(k.cost)}</td><td class="num">${money(k.cost * used)}</td>
        <td class="small">${k.made ? '<span class="muted">made from ↓</span>' : k.missing ? '<span class="pill warn">no purchase rate</span>' : h(k.src)}</td></tr>
        ${treeRows(k, used, depth + 1)}`;
    }).join("");
  }
  const treeTable = (node, qty, perLabel = "Per piece") => `<div class="scroll"><table class="grid costtree">
    <tr><th>Material / part</th><th>Type</th><th class="num">${perLabel}</th><th class="num">Used</th><th class="num">Rate</th><th class="num">Value</th><th>Rate from</th></tr>
    ${treeRows(node, qty)}
    <tr class="tot"><td colspan="5">Material cost</td><td class="num">${money(node.cost * qty)}</td><td></td></tr></table></div>`;
  const usedTable = (mats) => `<div class="scroll"><table class="grid">
    <tr><th>Material / part used</th><th>Type</th><th class="num">Qty</th><th class="num">Value</th></tr>
    ${mats.map((m) => `<tr><td><b>${h(m.code)}</b> ${h(m.name)}${m.missing ? ' <span class="pill warn">no purchase rate</span>' : ""}</td><td><span class="chip ${CAT[m.category] || ""}">${h(m.category)}</span></td>
      <td class="num">${qtyFmt(m.qty)} ${h(m.uom)}</td><td class="num">${money(m.value)}</td></tr>`).join("")}
    <tr class="tot"><td colspan="3">Total</td><td class="num">${money(mats.reduce((t, m) => t + m.value, 0))}</td></tr></table></div>`;

  // ------------------------------------------------------------ one invoice
  async function invoice(id) {
    const d = await api("GET", `/api/reports/costing/invoice/${id}`);
    const sale = r2(d.lines.reduce((t, l) => t + l.sale, 0)), cost = r2(d.lines.reduce((t, l) => t + l.cost, 0));
    layout(`
      <div class="head"><h1>Profit &amp; Material Cost <small>Invoice ${h(d.invoice.inv_no)}</small></h1>
        <div class="actions"><a class="btn" href="#/invoices/${d.invoice.id}">🧾 Open invoice</a><a class="btn" href="#/costing">← Back to report</a></div></div>
      <p class="muted">${dmy(d.invoice.inv_date)} · ${h(d.invoice.customer)}${d.invoice.status === "Cancelled" ? ' · <span class="pill warn">Cancelled</span>' : ""}</p>
      ${kpis(sale, cost)}
      <div class="scroll"><table class="grid">
        <tr><th>#</th><th>Item</th><th class="num">Qty</th><th class="num">Sale value</th><th class="num">Material cost / pc</th><th class="num">Material cost</th><th class="num">Profit</th><th class="num">Margin</th></tr>
        ${d.lines.map((l) => `<tr><td>${l.line_no || ""}</td><td><b>${h(l.tree?.code || "")}</b> ${h(l.tree?.name || l.description)}${l.note ? ` <span class="pill warn">${h(l.note)}</span>` : ""}</td>
          <td class="num">${qtyFmt(l.qty)} ${h(l.uom || l.tree?.uom)}</td><td class="num">${money(l.sale)}</td><td class="num">${money(l.unit_cost)}</td>
          <td class="num">${money(l.cost)}</td><td class="num">${pm(r2(l.sale - l.cost))}</td><td class="num">${pct(l.sale - l.cost, l.sale)}</td></tr>`).join("")}
        <tr class="tot"><td colspan="3">Total</td><td class="num">${money(sale)}</td><td></td><td class="num">${money(cost)}</td><td class="num">${pm(r2(sale - cost))}</td><td class="num">${pct(sale - cost, sale)}</td></tr>
      </table></div>
      <h2>Material and parts used for this invoice</h2>
      ${d.materials.length ? usedTable(d.materials) : '<p class="muted">No material per piece set for these items.</p>'}
      <h2>Breakdown by item</h2>
      ${d.lines.filter((l) => l.tree).map((l) => `<div class="card"><h3>${h(l.tree.code)} ${h(l.tree.name)} <small class="muted">× ${qtyFmt(l.qty)} ${h(l.tree.uom)}</small></h3>
        ${l.tree.made ? treeTable(l.tree, l.qty) : `<p class="muted">Bought item, no material per piece: costed at its purchase rate ${l.tree.cost ? `₹ ${money(l.tree.cost)} (${h(l.tree.src)})` : "(none found)"}.
          <a href="#/m/products/${l.tree.id}">Set material per piece</a> if it is made in-house.</p>`}</div>`).join("")}`);
  }

  // ------------------------------------------------------------ one product
  async function product(id) {
    const p = params();
    const from = p.get("from") || fyStart(), to = p.get("to") || today();
    const d = await api("GET", `/api/reports/costing/product/${id}?` + new URLSearchParams({ from, to }));
    const s = d.sheet;
    const sale = r2(d.sales.reduce((t, l) => t + l.sale, 0)), cost = r2(d.sales.reduce((t, l) => t + l.cost, 0));
    const qty = d.sales.reduce((t, l) => t + l.qty, 0);
    layout(`
      <div class="head"><h1>Cost sheet <small>${h(d.product.code)} ${h(d.product.name)}</small></h1>
        <div class="actions"><a class="btn" href="#/m/products/${d.product.id}">📦 Open item</a><a class="btn" href="#/costing?${new URLSearchParams({ from, to, view: "products" })}">← Back to report</a></div></div>
      <div class="quick">
        <div class="tile"><b class="big">₹ ${money(s.cost)}</b><span>Material cost per ${h(d.product.uom || "piece")} (today's rates)${warn(s.missing)}</span></div>
        <div class="tile"><b class="big">${qtyFmt(qty)} ${h(d.product.uom)}</b><span>Sold ${dmy(from)} to ${dmy(to)}</span></div>
        <div class="tile"><b class="big">₹ ${qty ? money(sale / qty) : "–"}</b><span>Average sale rate</span></div>
        <div class="tile"><b class="big ${sale - cost < 0 ? "neg" : ""}">₹ ${money(sale - cost)}</b><span>Profit on material ${pct(sale - cost, sale) ? "· " + pct(sale - cost, sale) : ""}</span></div>
      </div>
      <h2>What one piece is made of</h2>
      ${s.made ? treeTable(s, 1, "Qty per piece") : `<p class="muted">No material per piece set for this item${s.cost ? `, so it is costed at its purchase rate ₹ ${money(s.cost)} (${h(s.src)})` : ""}. <a href="#/m/products/${d.product.id}">Set material per piece</a>.</p>`}
      ${s.made ? `<h2>Bought material per piece</h2>${usedTable(d.perPiece)}` : ""}
      <h2>Invoices</h2>
      ${d.sales.length ? `<div class="scroll"><table class="grid">
        <tr><th>Invoice No</th><th>Date</th><th>Customer</th><th class="num">Qty</th><th class="num">Sale rate</th><th class="num">Sale value</th><th class="num">Material cost</th><th class="num">Profit</th><th class="num">Margin</th></tr>
        ${d.sales.map((l) => `<tr class="click" data-href="#/costing/invoice/${l.invoice_id}"><td><b>${h(l.inv_no)}</b></td><td>${dmy(l.inv_date)}</td><td>${h(l.customer)}</td>
          <td class="num">${qtyFmt(l.qty)}</td><td class="num">${l.qty ? money(l.sale / l.qty) : ""}</td><td class="num">${money(l.sale)}</td><td class="num">${money(l.cost)}</td>
          <td class="num">${pm(r2(l.sale - l.cost))}</td><td class="num">${pct(l.sale - l.cost, l.sale)}</td></tr>`).join("")}
        <tr class="tot"><td colspan="5">Total</td><td class="num">${money(sale)}</td><td class="num">${money(cost)}</td><td class="num">${pm(r2(sale - cost))}</td><td class="num">${pct(sale - cost, sale)}</td></tr>
      </table></div>` : '<p class="muted">Not sold in these dates.</p>'}`);
  }

  return { report, invoice, product };
}
