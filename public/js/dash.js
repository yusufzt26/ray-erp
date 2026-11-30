// Department dashboards: Admin overview, Sales, Purchase, Store.
import { COLORS, bars, columns, donut, monthLabel, short } from "./charts.js";
import { PRODUCT_CATEGORIES } from "./fields.js";

const h = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const rs = (n) => "₹ " + short(n);
const qty = (n) => Number(n || 0).toLocaleString("en-IN", { maximumFractionDigits: 2 });
const dmy = (iso) => (iso ? iso.split("-").reverse().join("/") : "");

function kpi(label, value, note = "", tone = "", href = "") {
  const tag = href ? "a" : "div";
  return `<${tag} class="kpi ${tone}" ${href ? `href="${href}"` : ""}><span>${h(label)}</span><b>${value}</b>${note ? `<small>${note}</small>` : ""}</${tag}>`;
}
function change(now, before) {
  if (!before) return now ? "new this month" : "";
  const p = Math.round(((now - before) / before) * 100);
  return `<span class="${p >= 0 ? "up" : "down"}">${p >= 0 ? "▲" : "▼"} ${Math.abs(p)}%</span> vs last month`;
}
const panel = (title, body, cls = "", link = "") =>
  `<section class="panel ${cls}"><div class="ph"><h3>${h(title)}</h3>${link}</div>${body}</section>`;
const agingBars = (a, color) => bars(Object.entries(a || {}).map(([label, value]) => ({ label, value })), { color, fmt: (v) => rs(v), empty: "Nothing outstanding." });
const partyTable = (rows, dir) => rows.length ? `<div class="scroll"><table class="grid mini"><tr><th>Party</th><th class="num">Outstanding</th><th class="num">Oldest</th></tr>
  ${rows.map((r) => `<tr class="click" data-href="#/accounts/${dir}/${r.id}"><td>${h(r.name)}</td><td class="num">${rs(r.due)}</td>
    <td class="num ${r.oldest > 60 ? "neg" : ""}">${r.oldest} days</td></tr>`).join("")}</table></div>` : '<p class="muted small">Nothing outstanding.</p>';

export const DASHBOARDS = {
  today: { label: "Today", icon: "📅" },
  admin: { label: "Overview", icon: "🏢" },
  sales: { label: "Sales", icon: "📈", perm: "sales_invoice" },
  purchase: { label: "Purchase", icon: "🛒", perm: "vendor_invoice" },
  store: { label: "Store", icon: "📦", perm: "stock" },
  production: { label: "Production", icon: "🏭", perm: "production", level: "edit" },
};
export const defaultDash = (role) => ({ Admin: "admin", Sales: "sales", Purchaser: "purchase", Store: "store", Production: "production", Accounts: "sales" })[role] || "sales";

/** "Production this week: 68% done" card; links to the plan board. */
function productionKpi(pr) {
  if (pr === undefined) return "";
  if (!pr) return kpi("Production this week", "—", "no plan made yet", "", "#/production");
  const p = pr.planned > 0 ? Math.min(100, Math.round((pr.done / pr.planned) * 100)) : 0;
  const word = pr.period === "month" ? "month" : "week";
  return kpi(`Production this ${word}`, `${p}% done`,
    `${qty(pr.done)} of ${qty(pr.planned)} planned${pr.late ? ` · ${pr.late} late` : ""}${pr.status === "Draft" ? " · draft" : ""}`,
    pr.late ? "warn" : "", `#/production?period=${pr.period}`);
}

function stockParts(stock) {
  const fg = stock.filter((s) => s.category === "FG" || s.category === "SA");
  const rm = stock.filter((s) => s.category === "RM");
  const short_ = stock.filter((s) => s.balance <= 0 && (s.category !== "FG" || s.balance < 0));
  return { fg, rm, short_ };
}

export function renderDash(view, d) {
  const L = d.months.map(monthLabel);
  if (view === "admin") {
    const { short_ } = stockParts(d.stock);
    const overdue = (d.recvAging["61-90 days"] || 0) + (d.recvAging["Over 90 days"] || 0);
    return `
      <div class="kpis">
        ${kpi("Sales this month", rs(d.salesThisMonth), change(d.salesThisMonth, d.salesLastMonth), "", "#/sales-register")}
        ${kpi("Sales this year (FY)", rs(d.salesFY), `${dmy(d.fyStart)} to today, before GST`, "", "#/sales-register")}
        ${kpi("To collect", rs(d.toCollect), overdue ? `${rs(overdue)} older than 60 days` : "nothing older than 60 days", overdue ? "warn" : "", "#/accounts")}
        ${kpi("To pay", rs(d.toPay), "to vendors", "", "#/accounts?tab=pay")}
        ${kpi("Purchases this year", rs(d.purchFY), "before GST", "", "#/purchase-register")}
        ${kpi("Stock alerts", short_.length, "items at zero or below", short_.length ? "warn" : "", "#/stock")}
        ${productionKpi(d.production)}
      </div>
      <div class="dgrid">
        ${panel("Sales vs purchases, last 12 months", columns(L, [{ name: "Sales", values: d.salesByMonth, color: COLORS[0] }, { name: "Purchases", values: d.purchByMonth, color: COLORS[1] }]), "wide")}
        ${panel("Money to collect, by age", agingBars(d.recvAging, COLORS[0]), "", '<a href="#/accounts">Accounts →</a>')}
        ${panel("Top customers this year", donut(d.topCustomers.map((r) => ({ label: r.label, value: Number(r.value) })), { fmt: rs }))}
        ${panel("Who owes the most", partyTable(d.recvParties.slice(0, 6), "in"))}
        ${panel("Money to pay, by age", agingBars(d.payAging, COLORS[1]), "", '<a href="#/accounts?tab=pay">Accounts →</a>')}
      </div>
      <p class="muted small">${d.counts.customers} customers · ${d.counts.vendors} vendors · ${d.counts.products} items · ${d.users} users</p>`;
  }
  if (view === "sales") {
    return `
      <div class="kpis">
        ${kpi("Sales this month", rs(d.salesThisMonth), change(d.salesThisMonth, d.salesLastMonth), "", "#/sales-register")}
        ${kpi("Invoices this month", d.invoicesThisMonth, "", "", "#/invoices")}
        ${kpi("Sales this year (FY)", rs(d.salesFY), "before GST", "", "#/sales-register")}
        ${kpi("Open customer POs", d.openPOs, "waiting to dispatch", d.openPOs ? "info" : "", "#/d/customer_po")}
        ${kpi("To collect", rs(d.toCollect), `received ${rs(d.receivedThisMonth)} this month`, "", "#/accounts")}
      </div>
      <div class="dgrid">
        ${panel("Sales by month (before GST)", columns(L, [{ name: "Sales", values: d.salesByMonth, color: COLORS[0] }]), "wide", '<a href="#/sales-register">Register →</a>')}
        ${panel("Top customers this year", bars(d.topCustomers.map((r) => ({ label: r.label, value: Number(r.value), sub: `${r.n} invoices` })), { fmt: rs }))}
        ${panel("Top items this year", bars(d.topItems.map((r) => ({ label: r.label, value: Number(r.value), sub: `${qty(r.qty)} pcs` })), { color: COLORS[2], fmt: rs }))}
        ${panel("Money to collect, by age", agingBars(d.recvAging, COLORS[0]))}
        ${panel("Follow up for payment", partyTable(d.recvParties, "in"))}
      </div>`;
  }
  if (view === "purchase") {
    const catName = (c) => (PRODUCT_CATEGORIES[c] ? `${c} - ${PRODUCT_CATEGORIES[c]}` : "Tools, fixtures & others");
    return `
      <div class="kpis">
        ${kpi("Purchases this month", rs(d.purchThisMonth), "before GST", "", "#/purchase-register")}
        ${kpi("Bills this month", d.billsThisMonth, "", "", "#/d/vendor_invoice")}
        ${kpi("Purchases this year (FY)", rs(d.purchFY), "before GST", "", "#/purchase-register")}
        ${kpi("To pay vendors", rs(d.toPay), "", d.toPay ? "info" : "", "#/accounts?tab=pay")}
      </div>
      <div class="dgrid">
        ${panel("Purchases by month (before GST)", columns(L, [{ name: "Purchases", values: d.purchByMonth, color: COLORS[1] }]), "wide")}
        ${panel("Spend by type this year", donut(d.spendByCategory.map((r) => ({ label: catName(r.label), value: Number(r.value) })), { fmt: rs }))}
        ${panel("Top vendors this year", bars(d.topVendors.map((r) => ({ label: r.label, value: Number(r.value) })), { color: COLORS[1], fmt: rs }))}
        ${panel("Money to pay, by age", agingBars(d.payAging, COLORS[1]))}
        ${panel("Latest vendor bills", d.recentBills.length ? `<div class="scroll"><table class="grid mini"><tr><th>Date</th><th>Vendor</th><th>Bill No</th><th class="num">Total</th></tr>
          ${d.recentBills.map((r) => `<tr class="click" data-href="#/d/vendor_invoice/${r.id}"><td>${dmy(r.doc_date)}</td><td>${h(r.party_name)}</td><td>${h(r.doc_no)}</td><td class="num">${rs(r.total_amount)}</td></tr>`).join("")}</table></div>`
          : '<p class="muted small">No bills yet.</p>', "wide", '<a href="#/d/vendor_invoice/upload">⬆ Upload bill</a>')}
      </div>`;
  }
  if (view === "production") {
    const pr = d.production;
    const p = pr && pr.planned > 0 ? Math.min(100, Math.round((pr.done / pr.planned) * 100)) : 0;
    const word = pr?.period === "month" ? "month" : "week";
    const dayLabel = (iso) => `${Number(iso.slice(8, 10))}/${Number(iso.slice(5, 7))}`;
    const lines = d.planLines || [];
    const late = lines.filter((l) => l.target && l.target < d.today && l.done < l.planned);
    return `
      <div class="kpis">
        ${productionKpi(pr)}
        ${kpi("Made today", qty(d.madeToday), `${d.entriesToday} ${d.entriesToday === 1 ? "entry" : "entries"}`, "", "#/production")}
        ${kpi("Made this week", qty(d.madeWeek), "Monday to today", "", "#/production")}
        ${kpi("Made this month", qty(d.madeMonth), "", "", "#/production?period=month")}
        ${kpi("Late rows", late.length, late.length ? "past target, not finished" : "nothing late", late.length ? "warn" : "", "#/production")}
      </div>
      <div class="dgrid">
        ${panel("Made per day, last 14 days", columns(d.days.map(dayLabel), [{ name: "Made", values: d.madeByDay, color: COLORS[2] }], { fmt: qty }), "wide", '<a href="#/production">Production →</a>')}
        ${panel(pr ? `Plan vs done, this ${word} (${p}%)` : "Plan vs done", lines.length ? `<div class="scroll"><table class="grid mini"><tr><th>Product</th><th class="num">Planned</th><th class="num">Done</th><th>Progress</th></tr>
          ${lines.map((l) => { const lp = l.planned ? Math.min(100, Math.round((l.done / l.planned) * 100)) : 0;
            const tone = l.done >= l.planned ? "done" : l.target && l.target < d.today ? "late" : l.done ? "prog" : "none";
            return `<tr><td>${h(l.code)} · ${h(l.name)}</td><td class="num">${qty(l.planned)}</td><td class="num">${qty(l.done)}</td>
              <td class="pcell"><span class="pbar ${tone}"><i style="width:${lp}%"></i></span><small>${lp}%</small></td></tr>`; }).join("")}</table></div>`
          : '<p class="muted small">No plan for this week or month yet.</p>', "wide", '<a href="#/production">Open plan →</a>')}
        ${panel("Made this month, by product", bars(d.topMade.map((r) => ({ label: r.label, value: Number(r.value), sub: r.uom })), { color: COLORS[2], fmt: qty, empty: "Nothing made this month yet." }))}
        ${panel("Made this month, by shift", donut(d.byShift.map((r) => ({ label: r.label === "No shift" ? r.label : "Shift " + r.label, value: Number(r.value) })), { fmt: qty }))}
        ${panel("Made by month, last 12 months", columns(L, [{ name: "Made", values: d.productionByMonth, color: COLORS[2] }], { fmt: qty }), "wide")}
        ${panel("Latest entries", d.recentEntries.length ? `<div class="scroll"><table class="grid mini"><tr><th>Date</th><th>Shift</th><th>Product</th><th class="num">Qty</th><th>Operator</th></tr>
          ${d.recentEntries.map((r) => `<tr><td>${dmy(r.log_date)}</td><td>${h(r.shift || "")}</td><td>${h(r.code)} · ${h(r.name)}</td><td class="num">${qty(r.qty)}</td><td>${h(r.operator || "")}</td></tr>`).join("")}</table></div>`
          : '<p class="muted small">No entries yet.</p>', "wide", '<a href="#/production">Log production →</a>')}
      </div>`;
  }
  // store
  const { fg, rm, short_ } = stockParts(d.stock);
  const top = (list) => list.slice().sort((a, b) => Math.abs(b.balance) - Math.abs(a.balance)).slice(0, 8)
    .map((s) => ({ label: `${s.code} · ${s.name}`, value: s.balance, sub: s.uom }));
  return `
    <div class="kpis">
      ${kpi("Items in stock", d.stock.filter((s) => s.balance > 0).length, `of ${d.stock.length} items`, "", "#/stock?only=instock")}
      ${kpi("Need attention", short_.length, "items at zero or minus", short_.length ? "warn" : "", "#/stock")}
      ${kpi("Dispatched this month", qty(d.dispatchByMonth[11]), "pieces on sales invoices")}
      ${productionKpi(d.production)}
      ${kpi("Made this month", qty(d.productionByMonth[11]), "from production entries", "", "#/stock/moves")}
      ${kpi("Vendor bills received", d.receiptsThisMonth, "this month", "", "#/d/vendor_invoice")}
    </div>
    <div class="dgrid">
      ${panel("Made vs dispatched (pieces), last 12 months", columns(L, [{ name: "Made", values: d.productionByMonth, color: COLORS[2] }, { name: "Dispatched", values: d.dispatchByMonth, color: COLORS[0] }], { fmt: qty }), "wide")}
      ${panel("Finished goods stock", bars(top(fg), { color: COLORS[2], fmt: qty, empty: "No finished goods yet." }), "", '<a href="#/stock?cat=FG">All →</a>')}
      ${panel("Raw material (tube) in stock", bars(top(rm), { color: COLORS[3], fmt: qty, empty: "No raw material yet." }), "", '<a href="#/stock?cat=RM">All →</a>')}
      ${panel("Needs attention", short_.length ? `<div class="scroll"><table class="grid mini"><tr><th>Item</th><th class="num">Stock</th></tr>
        ${short_.slice(0, 10).map((s) => `<tr class="click" data-href="#/stock/${s.id}"><td>${h(s.code)} · ${h(s.name)}</td><td class="num neg">${qty(s.balance)} ${h(s.uom || "")}</td></tr>`).join("")}</table></div>
        ${short_.length > 10 ? `<p class="muted small">and ${short_.length - 10} more</p>` : ""}` : '<p class="muted small">All good.</p>', "", '<a href="#/stock/entry">＋ Stock entry</a>')}
      ${panel("Latest stock entries", d.recentMoves.length ? `<div class="scroll"><table class="grid mini"><tr><th>Date</th><th>Entry</th><th>Items</th></tr>
        ${d.recentMoves.map((r) => `<tr><td>${dmy(r.move_date)}</td><td>${h(r.kind || "Consumed")}</td><td class="small">${h(r.items)}</td></tr>`).join("")}</table></div>` : '<p class="muted small">No entries yet.</p>')}
    </div>`;
}

// ---------------------------------------------------------------- day brief ("Today" tab)
const addDay = (iso, n) => { const t = new Date(iso + "T00:00:00Z"); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };
const WEEKDAY = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const plural = (n, one, many = one + "s") => `${n} ${n === 1 ? one : many}`;
const dayLink = (base, day) => `${base}${base.includes("?") ? "&" : "?"}period=custom&from=${day}&to=${day}`;

/** What each card shows. note(c) is the grey line under the big figure. */
const BRIEF = {
  sales: { label: "Sales", tone: "c0", big: (c) => rs(c.taxable), note: (c) => `${plural(c.n, "invoice")} · before GST<br>With GST <b>${rs(c.total)}</b>`, href: (d) => dayLink("#/invoices", d) },
  purchases: { label: "Purchases", tone: "c1", big: (c) => rs(c.taxable), note: (c) => `${plural(c.n, "bill")} booked · before GST<br>With GST <b>${rs(c.total)}</b>`, href: (d) => dayLink("#/d/vendor_invoice", d) },
  received: { label: "Payment received", tone: "c2", big: (c) => rs(c.total), note: (c) => `${plural(c.n, "receipt")} from customers`, href: () => "#/accounts" },
  paid: { label: "Payment made", tone: "c4", big: (c) => rs(c.total), note: (c) => `${plural(c.n, "payment")} to vendors`, href: () => "#/accounts?tab=pay" },
  purchase_order: { label: "POs released", tone: "c1", big: (c) => c.n, note: (c) => `${rs(c.total)} value, with GST`, href: (d) => dayLink("#/d/purchase_order", d) },
  grn: { label: "Material received", tone: "c3", big: (c) => plural(c.n, "GRN"), note: (c) => `${rs(c.total)} value, with GST · ${qty(c.qty)} qty`, href: (d) => dayLink("#/d/grn", d) },
  quotation: { label: "Quotations sent", tone: "c0", big: (c) => c.n, note: (c) => `${rs(c.taxable)} value, before GST`, href: (d) => dayLink("#/d/quotation", d) },
  customer_po: { label: "Sales orders", tone: "c0", big: (c) => c.n, note: (c) => `${rs(c.taxable)} value, before GST`, href: (d) => dayLink("#/d/customer_po", d) },
  delivery_challan: { label: "Delivery challans", tone: "c3", big: (c) => c.n, note: (c) => `${qty(c.qty)} qty sent out`, href: (d) => dayLink("#/d/delivery_challan", d) },
  production: { label: "Production made", tone: "c2", big: (c) => qty(c.qty), note: (c) => `${plural(c.n, "entry", "entries")} logged`, href: () => "#/production", money: false },
};

/** Header (Today / Yesterday / date) plus a grid of cards for the day. */
export function renderBrief(b) {
  const isToday = b.day === b.today, isYest = b.day === addDay(b.today, -1);
  const title = isToday ? "Today's brief" : isYest ? "Yesterday's brief" : "Day brief";
  const wd = WEEKDAY[new Date(b.day + "T00:00:00Z").getUTCDay()];
  const card = (c) => {
    const k = BRIEF[c.key];
    const rows = c.top.map((t) => `<div class="br-row"><span>${h(t.name)}</span><b>${k.money === false ? qty(t.value) : rs(t.value)}</b></div>`).join("")
      + (c.more ? `<div class="br-row muted"><span>+ ${c.more} more</span></div>` : "");
    return `<a class="brief-card ${k.tone}${c.n ? "" : " zero"}" href="${k.href(b.day)}">
      <span class="br-l">${h(k.label)}</span><b class="br-big">${k.big(c)}</b><small class="br-note">${k.note(c)}</small>
      ${c.n ? `<div class="br-list">${rows}</div>` : `<div class="br-list"><div class="br-row muted"><span>Nothing on this day</span></div></div>`}</a>`;
  };
  return `<section class="brief">
    <div class="brief-head"><h2>${title} <small>${wd} ${dmy(b.day)}</small></h2>
      <div class="brief-pick"><div class="segbtn"><button type="button" data-day="${b.today}" class="${isToday ? "on" : ""}">Today</button><button type="button" data-day="${addDay(b.today, -1)}" class="${isYest ? "on" : ""}">Yesterday</button></div>
        <input type="date" id="brief-date" value="${b.day}" max="${b.today}" aria-label="Pick a day"></div></div>
    ${b.cards.length ? `<div class="brief-grid">${b.cards.map(card).join("")}</div>` : '<p class="muted">Nothing for your role to show here.</p>'}
  </section>`;
}
