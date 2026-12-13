// Production Plan: the planner lists what to make this week or month; the floor
// presses "+ Done" to log what got finished. Each finished entry also goes into
// stock (product up, material per piece down), so nothing is typed twice.

import { saveSheets } from "./download.js";

const h = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const qtyFmt = (n) => Number(n || 0).toLocaleString("en-IN", { maximumFractionDigits: 3 });
const dmy = (iso) => (iso ? iso.split("-").reverse().join("/") : "");
const today = () => new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10);
const MODWORD = { PF: "Pipe forming", AS: "Assembly" };
const params = () => new URLSearchParams(location.hash.split("?")[1] || "");
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const FULL_MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const asDate = (iso) => new Date(iso + "T00:00:00Z");
const isoOf = (d) => d.toISOString().slice(0, 10);
const addDays = (iso, n) => isoOf(new Date(asDate(iso).getTime() + n * 86400e3));
const short = (iso) => { const d = asDate(iso); return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`; };
/** ISO week number (weeks start on Monday). */
const weekNo = (iso) => {
  const d = asDate(iso); d.setUTCDate(d.getUTCDate() + 3 - ((d.getUTCDay() + 6) % 7));
  const w1 = new Date(Date.UTC(d.getUTCFullYear(), 0, 4));
  return 1 + Math.round(((d - w1) / 86400e3 - 3 + ((w1.getUTCDay() + 6) % 7)) / 7);
};
export const periodLabel = (period, start, end) => period === "month"
  ? `${FULL_MONTHS[asDate(start).getUTCMonth()]} ${asDate(start).getUTCFullYear()}`
  : `Week ${weekNo(start)} · ${short(start)} – ${short(end)} ${asDate(end).getUTCFullYear()}`;

/** Where a plan row stands. */
export function rowStatus(l, todayIso) {
  if (l.done >= l.planned_qty) return ["Done", "done"];
  if (l.target_date && l.target_date < todayIso) return ["Late", "late"];
  if (l.done > 0) return ["In progress", "prog"];
  return ["Not started", "none"];
}
/** Priority of a plan row, set by the planner so the floor knows what to make first. */
export const PRIO = { 1: ["🔴 Urgent", "p1"], 2: ["🟠 High", "p2"], 3: ["Normal", "p3"] };
const prioOf = (l) => (PRIO[l.priority] ? Number(l.priority) : 3);
const prioBadge = (l) => { const [t, c] = PRIO[prioOf(l)]; return `<span class="prio ${c}">${t}</span>`; };
/** Rows still to make first, most urgent on top (planner's order within a priority); finished rows last. */
export const byPriority = (lines) => [...lines].sort((a, b) => ((a.done >= a.planned_qty) - (b.done >= b.planned_qty)) || (prioOf(a) - prioOf(b)));
const pct = (done, planned) => (planned > 0 ? Math.min(100, Math.round((done / planned) * 100)) : 0);
const bar = (p, tone) => `<span class="pbar ${tone}" title="${p}%"><i style="width:${p}%"></i></span>`;

export function planPages(ctx) {
  const { api, layout, can, flash, $, $$, errorBox, busy } = ctx;
  const route = () => window.dispatchEvent(new HashChangeEvent("hashchange"));
  const isAdmin = () => ctx.S?.user?.role === "Admin";
  /** A button that asks "sure?" on the page (no popup) before doing something that can't be undone. */
  const armed = (b, text) => { if (b.dataset.armed) return true; b.dataset.armed = "1"; b.dataset.orig = b.innerHTML; b.textContent = text; b.classList.add("danger");
    setTimeout(() => { if (b.isConnected && !b.disabled) { delete b.dataset.armed; b.innerHTML = b.dataset.orig; b.classList.remove("danger"); } }, 5000); return false; };
  // Production has two modules, Pipe forming and Assembly: each shows only the items it makes (Production master, "Made in")
  const MODS = { pf: ["PF", "🔧 Pipe forming", "pipe forming"], as: ["AS", "🔩 Assembly", "assembly"] };
  const curMod = () => { const m = params().get("mod") || localStorage.getItem("prod_mod"); return MODS[m] ? m : "pf"; };
  const boardHref = (period, date, mod = curMod()) => `#/production?mod=${mod}&period=${period}&date=${date}`;

  // ============================================================== PRODUCTION (one page)
  // Plan for the week / month on top, one entry bar to log what was made, and every entry of the
  // period underneath (filter, trace, Excel; Admin edits or deletes). Nothing is typed or shown twice.
  const SHIFTS = ["", "A", "B", "C", "General"];
  /** Message after logging: good pieces into stock, rejected pieces out, and the raw material each used. */
  const savedText = (r) => {
    const parts = [];
    if (r.made) parts.push(`${qtyFmt(r.made)} good into stock`);
    if (r.rejected) parts.push(`${qtyFmt(r.rejected)} rejected (not into stock)`);
    return `Saved: ${parts.join(", ") || "entry"}.` + (r.used?.length ? ` Material used (RM / parts by BOM): ${r.used.join(", ")}.` : " No material per piece is set for it, so nothing was taken out.");
  };
  /** Material an entry used, one per line, with the part that went into rejected pieces marked. */
  const usedCell = (r, empty = "") => (r.used_items?.length ? r.used_items.map((i) => `<span class="nowrap">${h(i.code)} ${qtyFmt(i.qty)} ${h(i.uom)}${i.for_rejected ? ` <span class="rejq">(${qtyFmt(i.for_rejected)} on rejects)</span>` : ""}</span>`).join("<br>") : h(empty));

  async function board() {
    const p = params();
    const period = p.get("period") === "month" ? "month" : "week";
    const editable = can("production", "edit");
    const mod = curMod(), [MOD, modTitle, modWord] = MODS[mod];
    try { localStorage.setItem("prod_mod", mod); } catch { /* private mode */ }
    const d = await api("GET", "/api/production?" + new URLSearchParams({ period, date: p.get("date") || today(), module: MOD }));
    const inMod = (pid) => (d.made_in[pid] || "AS") === MOD;

    const canScrap = can("stock", "edit");
    let [{ rows: entries }, opts, { rows: demand }, { rows: moves }] = await Promise.all([
      api("GET", "/api/production/log?" + new URLSearchParams({ from: d.start, to: d.end })),
      editable ? api("GET", "/api/production/options") : Promise.resolve({ products: [] }),
      api("GET", "/api/production/demand"),
      can("stock") ? api("GET", "/api/stock/moves") : Promise.resolve({ rows: [] }),
    ]);
    // entries of this module: those logged on its plan rows, and stand-alone ones for its items
    entries = entries.filter((r) => (r.plan_module ? r.plan_module === MOD : inMod(r.product_id)));
    demand = demand.filter((r) => inMod(r.product_id));
    const modProducts = (opts.products || []).filter((x) => inMod(x.id));
    const scraps = moves.filter((m) => m.kind === "Scrap" && m.move_date >= d.start && m.move_date <= d.end);
    const { plan, lines } = d;
    const word = period === "month" ? "month" : "week";
    const isNow = d.start <= d.today && d.today <= d.end;
    const planned = lines.reduce((t, l) => t + l.planned_qty, 0);
    const done = lines.reduce((t, l) => t + Math.min(l.done, l.planned_qty), 0);
    // (lines, entries, demand and material are this module's only)
    const late = lines.filter((l) => rowStatus(l, d.today)[1] === "late").length;
    const overall = pct(done, planned);
    const released = plan?.status === "Released";
    const prev = addDays(d.start, -1), next = addDays(d.end, 1);
    const last = (() => { try { return JSON.parse(localStorage.getItem("prod_entry") || "{}"); } catch { return {}; } })();

    // entry bar, inside the plan: only the products of this released plan (one option per product, with what is still to make)
    // most urgent first: a product's first row in priority order carries its tag
    const planProducts = byPriority(lines).filter((l, i, all) => all.findIndex((x) => String(x.product_id) === String(l.product_id)) === i);
    const leftOf = (pid) => lines.filter((l) => String(l.product_id) === String(pid)).reduce((t, l) => t + Math.max(0, l.planned_qty - l.done), 0);
    const prodOpts = '<option value="">— pick product from the plan —</option>'
      + planProducts.map((l) => `<option value="${l.product_id}">${prioOf(l) < 3 && leftOf(l.product_id) > 0 ? PRIO[prioOf(l)][0] + " · " : ""}${h(l.code)} · ${h(l.name)} (to make ${qtyFmt(leftOf(l.product_id))})</option>`).join("");
    const entryBar = editable && released && lines.length ? `<form id="entry" class="card entrybar">
        <div class="ehead"><b>📝 Log production for this plan</b><span class="muted small">Part quantities are fine: every entry adds up and counts toward the plan. Good pieces go into stock. Material (RM / parts) comes out for good <b>and</b> rejected pieces (BOM × made + rejected), and the share used on rejects is shown.</span></div>
        <div class="efields">
          <label>Date <input type="date" name="date" value="${isNow ? d.today : d.start}" required></label>
          <label>Shift <select name="shift">${SHIFTS.map((s) => `<option value="${s}" ${(last.shift || "") === s ? "selected" : ""}>${s || "—"}</option>`).join("")}</select></label>
          <label>Operator <input name="operator" value="${h(last.operator || "")}" placeholder="optional"></label>
          <label class="grow">Product <select name="product_id" required>${prodOpts}</select></label>
          <label>Qty made <input name="qty" inputmode="decimal" class="qty" placeholder="0"></label>
          <label>Rejected <input name="rejected" inputmode="decimal" class="qty" placeholder="0"></label>
          <label class="grow">Remarks <input name="remarks" placeholder="optional"></label>
          <button class="btn primary">💾 Save</button>
        </div></form>` : "";

    // Rejected / scrap: stock written off (damaged, rejected at inspection, setting scrap). Any item, any time.
    // Rejected while making: logged with the production (here or on the plan); each one used raw material by the BOM.
    const rejects = entries.filter((r) => r.rejected > 0);
    const rmLost = new Map();
    for (const r of rejects) for (const i of r.used_items || []) if (i.for_rejected) {
      const t = rmLost.get(i.code) || { ...i, for_rejected: 0 }; t.for_rejected += i.for_rejected; rmLost.set(i.code, t);
    }
    const rejectBlock = () => `<details class="card scrapbox rejbox" open>
      <summary><b>⚠ Rejected while making</b> <span class="muted small">${rejects.length ? `${qtyFmt(rejects.reduce((t, r) => t + r.rejected, 0))} pieces this ${word}` : `none this ${word}`} · not into stock, but their material (RM / parts) is used up: BOM × rejected</span></summary>
      ${editable ? `<form id="rejf" class="efields">
        <label>Date <input type="date" name="date" value="${isNow ? d.today : d.start}" required></label>
        <label class="grow">Product <select name="product_id" required><option value="">— pick product —</option>${modProducts.map((x) => `<option value="${x.id}">${h(x.code)} · ${h(x.name)}</option>`).join("")}</select></label>
        <label>Rejected <input name="rejected" inputmode="decimal" class="qty" required></label>
        <label class="grow">Reason <input name="remarks" placeholder="e.g. short shot, leak test fail"></label>
        <button class="btn primary">💾 Log rejected</button>
      </form><p class="muted small">Only rejected pieces with no good ones? Log them here. Good + rejected together: use Log production on the Plan tab.</p>` : ""}
      ${rejects.length ? `<div class="scroll"><table class="grid mini"><tr><th>Date</th><th>Product</th><th class="num">Good</th><th class="num">Rejected</th><th>Material used on the rejects</th><th>Reason</th></tr>
        ${rejects.map((r) => `<tr><td>${dmy(r.log_date)}</td><td><b>${h(r.code)}</b> · ${h(r.name)}</td><td class="num">${qtyFmt(r.qty)}</td><td class="num rejq"><b>${qtyFmt(r.rejected)}</b></td>
          <td class="small">${(r.used_items || []).filter((i) => i.for_rejected).map((i) => `${h(i.code)} ${qtyFmt(i.for_rejected)} ${h(i.uom)}`).join("<br>") || '<span class="muted">no material list</span>'}</td><td class="small">${h(r.remarks || "")}</td></tr>`).join("")}
        ${rmLost.size ? `<tr class="tot"><td colspan="4"><b>Material lost on rejects this ${word}</b></td><td colspan="2"><b>${[...rmLost.values()].map((i) => `${h(i.code)} ${qtyFmt(i.for_rejected)} ${h(i.uom)}`).join(", ")}</b></td></tr>` : ""}
        </table></div>` : ""}
    </details>`;
    const scrapBlock = () => rejectBlock() + ((!canScrap && !scraps.length) ? "" : `<details class="card scrapbox" open>
      <summary><b>🗑 Write off stock</b> <span class="muted small">${scraps.length ? `${scraps.length} ${scraps.length === 1 ? "entry" : "entries"} this ${word}` : `none this ${word}`} · items already in stock that got damaged or failed later; their material was used when they were made</span></summary>
      ${canScrap ? `<form id="scrapf" class="efields">
        <label>Date <input type="date" name="date" value="${isNow ? d.today : d.start}" required></label>
        <label class="grow">Item <select name="product_id" required><option value="">— pick item —</option>${opts.products.map((x) => `<option value="${x.id}">${h(x.code)} · ${h(x.name)}</option>`).join("")}</select></label>
        <label>Qty <input name="qty" inputmode="decimal" class="qty" required></label>
        <label class="grow">Reason <input name="notes" placeholder="e.g. cracked at leak test"></label>
        <button class="btn primary">💾 Write off</button>
      </form>` : ""}
      ${scraps.length ? `<div class="scroll"><table class="grid mini"><tr><th>Date</th><th>Items</th><th>Reason</th><th>By</th>${canScrap ? "<th></th>" : ""}</tr>
        ${scraps.map((m) => `<tr><td>${dmy(m.move_date)}</td><td>${h(m.items)}</td><td>${h(m.notes || "")}</td><td class="small">${h(m.by_user || "")}</td>
          ${canScrap ? `<td><button type="button" class="btn small undoscrap" data-batch="${h(m.batch)}">Undo</button></td>` : ""}</tr>`).join("")}</table></div>` : ""}
    </details>`);

    const rows = byPriority(lines).map((l, i) => {
      const [st, tone] = rowStatus(l, d.today);
      return `<tr data-line="${l.id}" data-product="${l.product_id}" class="${tone === "done" ? "" : PRIO[prioOf(l)][1]}">
        <td class="ln">${i + 1}</td>
        <td>${prioOf(l) < 3 ? `<div class="prioline">${prioBadge(l)}</div>` : ""}<b>${h(l.code)}</b> · ${h(l.name)}${l.notes ? `<div class="muted small">${h(l.notes)}</div>` : ""}</td>
        <td data-label="Target">${dmy(l.target_date)}</td>
        <td data-label="Sales order">${l.order_id ? `<a href="#/d/customer_po/${l.order_id}">${h(l.order_no || "SO")}</a><div class="muted small">${h(l.order_party || "")}</div>` : '<span class="muted">—</span>'}</td>
        <td class="num" data-label="Planned">${qtyFmt(l.planned_qty)} <span class="muted small">${h(l.uom || "")}</span></td>
        <td class="num" data-label="Done"><a href="#entries" class="donecount" title="Show its entries">${qtyFmt(l.done)}</a></td>
        <td class="num" data-label="Balance">${qtyFmt(Math.max(0, l.planned_qty - l.done))}</td>
        <td class="num" data-label="Hours left">${Number(l.cycle_time) > 0 ? qtyFmt(Math.round(Math.max(0, l.planned_qty - l.done) * l.cycle_time / 360) / 10) + " h" : '<span class="muted" title="No cycle time in Production master">—</span>'}</td>
        <td class="pcell" data-label="Progress">${bar(pct(l.done, l.planned_qty), tone)}<small>${pct(l.done, l.planned_qty)}%</small></td>
        <td data-label="Status"><span class="st ${tone}">${st}</span></td>
        <td class="actcell">${editable && released ? '<button type="button" class="btn small primary plus" title="Log production for this row">＋ Log</button>' : ""}</td>
      </tr>`;
    }).join("");

    // what the floor should make first: open Urgent / High rows, most urgent on top
    const firstRows = byPriority(lines).filter((l) => l.done < l.planned_qty && prioOf(l) < 3);
    const firstStrip = firstRows.length ? `<div class="card makefirst"><b>⚡ Make first</b>
        ${firstRows.map((l) => `<span class="mf ${PRIO[prioOf(l)][1]}">${PRIO[prioOf(l)][0].split(" ")[0]} <b>${h(l.code)}</b> · ${h(l.name)} <i>${qtyFmt(l.planned_qty - l.done)} ${h(l.uom || "")} left${l.target_date ? ` · by ${dmy(l.target_date)}` : ""}</i></span>`).join("")}
      </div>` : "";
    const planBlock = !plan ? `<div class="card empty">
        <p><b>No ${modWord} plan for this ${word}.</b> ${editable ? `${modTitle.slice(3)} is logged against its own plan: make this ${word}'s ${modWord} plan and release it.` : ""}</p>
        ${editable ? `<button class="btn" id="make">＋ Make this ${word}'s ${modWord} plan</button>` : ""}
      </div>` : `
      <div class="overall card">
        <div class="ohead"><span>${isNow ? `This ${word}` : h(periodLabel(period, d.start, d.end))}: <b>${overall}% done</b></span>
          <span class="pill ${released ? "ok" : "warn"}">${released ? "Released" : "Draft"}</span></div>
        ${bar(overall, overall >= 100 ? "done" : late ? "late" : done ? "prog" : "none")}
        <p class="muted small">${qtyFmt(done)} of ${qtyFmt(planned)} planned finished · ${lines.filter((l) => l.done >= l.planned_qty).length} of ${lines.length} rows complete${late ? ` · <b class="neg">${late} late</b>` : ""}</p>
        ${!released ? `<p class="small">${editable ? "Draft: check the rows, then press <b>Release plan</b> to log production against it." : "Draft: the planner is still working on this plan."}</p>` : ""}
        ${plan.notes ? `<p class="small">📝 ${h(plan.notes)}</p>` : ""}
      </div>
      ${firstStrip}
      ${entryBar}
      <div class="scroll"><table class="grid plan">
        <tr><th>#</th><th>Product</th><th>Target</th><th>Sales order</th><th class="num">Planned</th><th class="num">Done</th><th class="num">Balance</th><th class="num">Hours left</th><th>Progress</th><th>Status</th><th></th></tr>
        ${rows || `<tr><td colspan="11" class="muted">No rows yet. ${editable ? `<a href="#/production/${plan.id}/edit">Add products</a>` : ""}</td></tr>`}
      </table></div>`;

    // sub-tabs, so each part fits on one screen instead of one long page
    const shortN = d.needs ? d.needs.materials.filter((m) => m.short > 0).length : 0;
    const toMakeN = demand.filter((r) => r.to_make > 0).length;
    const TABS = [
      ["plan", `📋 Plan &amp; log${lines.length ? ` <small>${overall}%</small>` : ""}`],
      ["demand", `👥 Customer demand${toMakeN ? ` <small class="cnt warn">${toMakeN}</small>` : ""}`],
      ["material", `🧾 Material needed${shortN ? ` <small class="cnt warn">${shortN} short</small>` : ""}`],
      ["entries", `📝 Entries <small>${entries.length}</small>`],
      ["scrap", `♻ Rejected / scrap${scraps.length + rejects.length ? ` <small>${scraps.length + rejects.length}</small>` : ""}`],
    ];
    const tab = TABS.some(([k]) => k === p.get("tab")) ? p.get("tab") : "plan";

    const entryProducts = [...new Map(entries.map((r) => [String(r.product_id), r])).values()];
    const allPlans = d.others.length ? `<details class="allplans" ${plan ? "" : "open"}><summary>All plans (${d.others.length})</summary><div class="scroll"><table class="grid mini">
        <tr><th>Plan</th><th>Status</th><th class="num">Rows</th><th class="num">Planned</th><th class="num">Done</th><th>Progress</th><th class="num">Late</th>${editable ? "<th></th>" : ""}</tr>
        ${d.others.map((o) => { const op = pct(Number(o.done), Number(o.planned)); return `<tr class="click" data-href="${boardHref(o.period, o.start_date)}">
          <td class="nowrap">${h(periodLabel(o.period, o.start_date, o.end_date))}</td><td>${h(o.status)}</td>
          <td class="num">${o.lines}</td><td class="num">${qtyFmt(o.planned)}</td><td class="num">${qtyFmt(o.done)}</td>
          <td class="pcell">${bar(op, op >= 100 ? "done" : Number(o.late) ? "late" : op ? "prog" : "none")}<small>${op}%</small></td>
          <td class="num ${Number(o.late) ? "neg" : ""}">${o.late}</td>
          ${editable ? `<td class="nowrap"><a class="btn small" href="#/production/${o.id}/edit">✏️ Edit</a>
            ${isAdmin() || !Number(o.done) ? `<button type="button" class="btn small delplan" data-id="${o.id}" data-done="${Number(o.done) ? 1 : 0}">🗑 Delete</button>` : ""}</td>` : ""}</tr>`; }).join("")}</table></div></details>` : "";

    layout(`
      <div class="head"><h1>Production <span class="muted">· ${modTitle.slice(3)}</span></h1>
        <div class="actions">
          <a class="btn" href="#/production/master">⚙️ Production master</a>
          ${plan && editable ? `<a class="btn" href="#/production/${plan.id}/edit">✏️ Edit plan</a>
            ${released ? '<button class="btn" id="draft">↩ Back to draft</button>' : '<button class="btn primary" id="release">✅ Release plan</button>'}` : ""}
        </div></div>
      <nav class="modtabs">${Object.entries(MODS).map(([k, [M, t]]) => { const m = d.modules[M], mp = m ? pct(m.done, m.planned) : 0;
        return `<a href="${boardHref(period, d.start, k)}" class="${k === mod ? "on" : ""}"><b>${t}</b><small>${m && m.rows ? `${m.status === "Released" ? "Released" : "Draft"} · ${m.rows} row${m.rows === 1 ? "" : "s"} · ${mp}% done` : m ? "Draft · no rows yet" : `no plan this ${word}`}</small></a>`; }).join("")}</nav>
      <div class="planbar">
        <div class="tabs ptabs"><a href="${boardHref("week", isNow || period === "week" ? d.today : d.start)}" class="${period === "week" ? "on" : ""}">Week</a>
          <a href="${boardHref("month", period === "month" ? d.today : d.start)}" class="${period === "month" ? "on" : ""}">Month</a></div>
        <div class="pnav">
          <a class="btn small" href="${boardHref(period, prev)}" title="Previous ${word}">‹</a>
          <b>${h(periodLabel(period, d.start, d.end))}</b>
          <a class="btn small" href="${boardHref(period, next)}" title="Next ${word}">›</a>
          ${isNow ? "" : `<a class="btn small" href="${boardHref(period, d.today)}">This ${word}</a>`}
          <input type="date" id="jump" value="${d.start}" title="Go to a date">
        </div>
      </div>
      <nav class="tabs ptabs2" id="ptabs">${TABS.map(([k, label]) => `<a href="#" data-tab="${k}" class="${k === tab ? "on" : ""}">${label}</a>`).join("")}</nav>
      <div class="ptab" data-tab="plan" ${tab === "plan" ? "" : "hidden"}>${planBlock}</div>
      <div class="ptab" data-tab="demand" ${tab === "demand" ? "" : "hidden"}>${demandBlock(demand, word, editable, d.today)}</div>
      <div class="ptab" data-tab="material" ${tab === "material" ? "" : "hidden"}>${needsBlock(d.needs, word, editable && plan ? plan.id : null) || `<p class="card muted">No plan rows for this ${word}, so no material to work out.</p>`}</div>
      <div class="ptab" data-tab="scrap" ${tab === "scrap" ? "" : "hidden"}>${scrapBlock()}</div>
      <section id="entries" class="ptab" data-tab="entries" ${tab === "entries" ? "" : "hidden"}>
        <div class="head sub"><h2>Entries this ${word} <small class="muted" id="ecount"></small></h2>
          <div class="actions"><button class="btn small" id="exx">⬇ Excel</button></div></div>
        <form class="filters" id="eflt">
          <select name="product"><option value="">All products</option>${entryProducts.map((r) => `<option value="${r.product_id}">${h(r.code)} · ${h(r.name)}</option>`).join("")}</select>
          <select name="shift"><option value="">All shifts</option>${SHIFTS.filter(Boolean).map((s) => `<option>${s}</option>`).join("")}</select>
          <input name="q" placeholder="Search operator, remarks…">
        </form>
        <div id="elist"></div>
      </section>
      ${allPlans}`);

    // ---- entries list: filtered on the page, no reload
    const shown = () => {
      const f = Object.fromEntries(new FormData($("#eflt")));
      const qq = (f.q || "").toLowerCase();
      return entries.filter((r) => (!f.product || String(r.product_id) === f.product) && (!f.shift || r.shift === f.shift)
        && (!qq || [r.operator, r.remarks, r.code, r.name, r.by_user].join(" ").toLowerCase().includes(qq)));
    };
    const drawEntries = () => {
      const list = shown();
      $("#ecount").textContent = (() => { const rj = list.reduce((t, r) => t + r.rejected, 0); return `(${list.length} · ${qtyFmt(list.reduce((t, r) => t + r.qty, 0))} made${rj ? ` · ${qtyFmt(rj)} rejected` : ""})`; })();
      $("#elist").innerHTML = logTable(list);
      wireUndo(list);
    };
    if (d.needs) wireBuy($(".ptab[data-tab=material]"), d.needs);
    $("#eflt").addEventListener("input", drawEntries);
    $("#eflt").onsubmit = (e) => e.preventDefault();
    drawEntries();
    $("#exx").onclick = () => saveSheets(`${modWord.replace(" ", "_")}_${d.start}_to_${d.end}.xlsx`, [["Production", [
      ["Date", "Shift", "Item Code", "Product", "Qty", "Rejected", "UOM", "Operator", "Plan", "Sales Order", "Customer", "Remarks", "Material used", "Entered by", "Entered at"],
      ...shown().map((r) => [dmy(r.log_date), r.shift || "", r.code, r.name, r.qty, r.rejected || 0, r.uom || "", r.operator || "", r.plan_start ? `${r.period} ${dmy(r.plan_start)}` : "",
        r.order_no || "", r.order_party || "", r.remarks || "", r.consumed || "", r.by_user || "", r.entered_at || ""])]]], "xlsx");
    // ---- sub-tabs: switch on the page, and remember the tab in the address so a refresh / save comes back to it
    const showTab = (k) => {
      $$("#ptabs a").forEach((a) => a.classList.toggle("on", a.dataset.tab === k));
      $$(".ptab").forEach((el) => (el.hidden = el.dataset.tab !== k));
      const q = new URLSearchParams(location.hash.split("?")[1] || ""); q.set("tab", k);
      q.set("mod", mod); history.replaceState(null, "", "#/production?" + q.toString());
    };
    $$("#ptabs a").forEach((a) => (a.onclick = (e) => { e.preventDefault(); showTab(a.dataset.tab); }));
    const showProduct = (pid) => { $("#eflt").product.value = pid; drawEntries(); showTab("entries"); };
    $$("a.donecount").forEach((a) => (a.onclick = (e) => { e.preventDefault(); showProduct(a.closest("tr").dataset.product); }));

    // ---- one entry form for everything
    $$("button.plus").forEach((b) => (b.onclick = () => {
      const f = $("#entry");
      f.product_id.value = b.closest("tr").dataset.product;
      f.scrollIntoView({ behavior: "smooth", block: "center" });
      f.qty.focus();
    }));
    $("#entry")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const f = e.target, btn = $("button.primary", f);
      try { localStorage.setItem("prod_entry", JSON.stringify({ shift: f.shift.value, operator: f.operator.value })); } catch { /* private mode */ }
      busy(btn, true, "Saving…");
      try {
        const r = await api("POST", "/api/production/daily", { date: f.date.value, shift: f.shift.value, operator: f.operator.value, auto: true,
          lines: [{ product_id: f.product_id.value, qty: f.qty.value, rejected: f.rejected.value, remarks: f.remarks.value }] });
        flash(savedText(r));
      } catch (err) { flash(err.message, "error"); }
      route();
    });

    // ---- sub-assemblies / child parts still to make: one click adds a plan row
    $$("button.addsub").forEach((b) => (b.onclick = async (e) => {
      e.stopPropagation();
      busy(b, true, "Adding…");
      try { await api("POST", `/api/production/${plan.id}/add`, { rows: [{ product_id: b.dataset.product_id, qty: b.dataset.qty }] }); flash(`Added to the plan. Log it when it is made; its own material comes out of stock then.`); }
      catch (err) { flash(err.message, "error"); }
      route();
    }));

    // ---- rejected / scrap
    $("#rejf")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const f = e.target;
      busy($("button.primary", f), true, "Saving…");
      try {
        const r = await api("POST", "/api/production/daily", { date: f.date.value, auto: true,
          lines: [{ product_id: f.product_id.value, qty: 0, rejected: f.rejected.value, remarks: f.remarks.value }] });
        flash(savedText(r));
      } catch (err) { flash(err.message, "error"); }
      route();
    });
    $("#scrapf")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const f = e.target;
      busy($("button.primary", f), true, "Saving…");
      try {
        await api("POST", "/api/stock/move", { kind: "Scrap", date: f.date.value, notes: f.notes.value, lines: [{ product_id: f.product_id.value, qty: f.qty.value }] });
        flash("Written off. Stock went down.");
      } catch (err) { flash(err.message, "error"); }
      route();
    });
    $$("button.undoscrap").forEach((b) => (b.onclick = async () => {
      if (!b.dataset.armed) { b.dataset.armed = "1"; b.textContent = "Sure? Click again"; b.classList.add("danger"); return; }
      b.disabled = true;
      try { await api("DELETE", `/api/stock/batch/${b.dataset.batch}`); flash("Write-off undone. Stock is back."); } catch (err) { flash(err.message, "error"); }
      route();
    }));

    // ---- customer demand: tick rows, add them to this week's / month's plan (made if there is none yet)
    const syncDemand = () => { const n = $$("input.dpick:checked").length; const b = $("#dadd"); if (b) { b.disabled = !n; b.textContent = `＋ Add ${n || ""} ticked to this ${word}'s plan`.replace("  ", " "); } };
    $$("input.dpick").forEach((x) => (x.onchange = syncDemand));
    $("#dall")?.addEventListener("change", (e) => { $$("input.dpick").forEach((x) => (x.checked = e.target.checked)); syncDemand(); });
    syncDemand();
    $("#dadd")?.addEventListener("click", async (e) => {
      const rows = $$("input.dpick:checked").map((x) => ({ ...x.dataset }));
      busy(e.target, true, "Adding…");
      try {
        const planId = plan?.id || (await api("POST", "/api/production", { period, date: d.start, module: MOD })).id;
        await api("POST", `/api/production/${planId}/add`, { rows });
        flash(`${rows.length} row${rows.length === 1 ? "" : "s"} added to the plan.${released ? "" : " Check them, then press Release plan."}`);
      } catch (err) { flash(err.message, "error"); }
      route();
    });

    // ---- plan actions
    $("#jump").onchange = (e) => { if (e.target.value) location.hash = boardHref(period, e.target.value); };
    $("#make")?.addEventListener("click", async (e) => {
      busy(e.target, true, "Making…");
      const { id } = await api("POST", "/api/production", { period, date: d.start, module: MOD });
      location.hash = `#/production/${id}/edit`;
    });
    const setStatus = (status, msg) => async (e) => {
      busy(e.target, true, "Saving…");
      try { await api("POST", `/api/production/${plan.id}/status`, { status }); flash(msg); }
      catch (err) { flash(err.message, "error"); }
      route();
    };
    $("#release")?.addEventListener("click", setStatus("Released", `${modTitle.slice(3)} plan released. Entries now count toward it.`));
    $("#draft")?.addEventListener("click", setStatus("Draft", `${modTitle.slice(3)} plan is back in draft.`));
    $$("button.delplan").forEach((b) => (b.onclick = async () => {
      if (!armed(b, b.dataset.done === "1" ? "Delete plan and its entries? Click again" : "Sure? Click again")) return;
      b.disabled = true;
      try {
        const r = await api("DELETE", `/api/production/${b.dataset.id}`);
        flash(r.entries ? `Plan deleted, with its ${r.entries} production ${r.entries === 1 ? "entry" : "entries"} and their stock entries.` : "Plan deleted.");
      } catch (err) { flash(err.message, "error"); }
      route();
    }));
  }

  // ============================================================== EDIT PLAN
  async function edit(id) {
    if (!can("production", "edit")) return ctx.forbidden();
    const [{ plan, lines }, { products, orders }] = await Promise.all([api("GET", `/api/production/${id}`), api("GET", "/api/production/options")]);
    const word = plan.period === "month" ? "month" : "week";
    const mk = plan.module === "AS" ? "as" : "pf", [, modTitle, modWord] = MODS[mk];
    const back = boardHref(plan.period, plan.start_date, mk);
    // this module's items; another item already on a row stays pickable
    const prodOpts = (sel) => '<option value="">— pick product —</option>' + products.filter((p) => p.made_in === plan.module || String(sel) === String(p.id))
      .map((p) => `<option value="${p.id}" ${String(sel) === String(p.id) ? "selected" : ""}>${h(p.code)} · ${h(p.name)}</option>`).join("");
    const orderOpts = (sel) => '<option value="">— none —</option>' + orders
      .map((o) => `<option value="${o.id}" ${String(sel) === String(o.id) ? "selected" : ""}>${h(o.doc_no || "SO #" + o.id)} · ${h(o.party_name || "")}</option>`).join("");
    const row = (l = {}) => `<tr data-id="${l.id || ""}">
      <td><select name="product_id" class="prod wide">${prodOpts(l.product_id)}</select></td>
      <td><select name="priority" class="prio-sel">${[1, 2, 3].map((n) => `<option value="${n}" ${prioOf(l) === n ? "selected" : ""}>${PRIO[n][0]}</option>`).join("")}</select></td>
      <td><input name="planned_qty" inputmode="decimal" class="qty" value="${l.planned_qty ?? ""}"></td>
      <td><input type="date" name="target_date" value="${l.target_date || plan.end_date}"></td>
      <td><select name="order_id">${orderOpts(l.order_id)}</select></td>
      <td><input name="notes" value="${h(l.notes || "")}" placeholder="optional"></td>
      <td class="nowrap">${Number(l.done) > 0 ? `<span class="muted small" title="Finished quantity is logged on this row">${qtyFmt(l.done)} done</span>` : ""}
        ${!(Number(l.done) > 0) || isAdmin() ? `<button type="button" class="rm" title="${Number(l.done) > 0 ? "Remove the row. Its production entries stay in the log and in stock, without a plan." : "Remove"}">✕</button>` : ""}</td></tr>`;
    layout(`
      <div class="head"><h1>${modTitle} · ${h(plan.period === "month" ? "monthly" : "weekly")} plan <small>${h(periodLabel(plan.period, plan.start_date, plan.end_date))}</small></h1>
        <div class="actions"><a class="btn" href="${back}">← Back to board</a></div></div>
      <div id="err"></div>
      <form id="f" class="card">
        <p class="muted small">One row per product: how many to make and by when. Link a sales order if the row is made for one.
          Set <b>Priority</b> to Urgent or High for what the floor must make first: those rows go to the top of the plan, under ⚡ Make first.
          Only ${modWord} items are listed; an item missing? Set its <b>Made in</b> in <a href="#/production/master">Production master</a>.</p>
        <div class="scroll"><table class="lines planlines"><thead><tr><th>Product</th><th>Priority</th><th>Planned qty</th><th>Target date</th><th>Sales order</th><th>Note</th><th></th></tr></thead>
          <tbody id="rows">${lines.map(row).join("")}${row()}</tbody></table></div>
        <button type="button" class="btn small" id="add">＋ Add row</button>
        <button type="button" class="btn small" id="copy">⧉ Copy rows from last ${word}</button>
        <label class="full">Note for the floor <textarea name="plan_notes" rows="2">${h(plan.notes || "")}</textarea></label>
        <div class="buttons"><button class="btn primary">💾 Save plan</button><a class="btn" href="${back}">Cancel</a>
          <button type="button" class="btn" id="del" style="margin-left:auto">🗑 Delete plan</button></div>
      </form>
      <div id="pneeds"></div>`);
    // parts this plan needs and whether stock has them, worked out again as rows are typed (BOM x planned qty, all levels)
    const doneOf = new Map(lines.map((l) => [String(l.id), Number(l.done) || 0]));
    let needT = 0, needSeq = 0;
    const drawNeeds = async () => {
      const seq = ++needSeq;
      const rows = $$("#rows tr").map((tr) => ({ product_id: $("[name=product_id]", tr).value, planned_qty: $("[name=planned_qty]", tr).value,
        order_id: $("[name=order_id]", tr).value, done: doneOf.get(tr.dataset.id) || 0 })).filter((r) => r.product_id && Number(r.planned_qty) > 0);
      let n = null;
      try { if (rows.length) n = (await api("POST", "/api/production/needs", { plan_id: plan.id, lines: rows })).needs; } catch { return; }
      if (seq !== needSeq) return;
      $("#pneeds").innerHTML = n ? needsBlock(n, word, null, `${plan.module === "AS" ? "Parts" : "Material"} needed for this ${modWord} plan · stock check`)
        : `<p class="card muted">Add products and quantities above: the ${plan.module === "AS" ? "parts" : "material"} they need and the stock check show here.</p>`;
      // a row opens the item's stock in a new tab, so the plan being typed is not lost
      $$("#pneeds tr[data-href]").forEach((tr) => { tr.dataset.open = tr.dataset.href; tr.removeAttribute("data-href");
        tr.onclick = (e) => { if (!e.target.closest(".buyline, a, button, input, select")) window.open(tr.dataset.open, "_blank"); }; });
      if (n) wireBuy($("#pneeds"), n);
    };
    const needsSoon = () => { clearTimeout(needT); needT = setTimeout(drawNeeds, 350); };
    ["input", "change", "click"].forEach((ev) => $("#f").addEventListener(ev, needsSoon)); // typing, picking, ✕ remove, add / copy rows
    drawNeeds();
    $("#add").onclick = () => $("#rows").insertAdjacentHTML("beforeend", row());
    $("#f").addEventListener("click", (e) => { if (e.target.classList.contains("rm")) e.target.closest("tr").remove(); });
    $("#copy").onclick = async (e) => {
      const prev = await api("GET", "/api/production?" + new URLSearchParams({ period: plan.period, date: addDays(plan.start_date, -1), module: plan.module }));
      if (!prev.lines.length) { e.target.textContent = `No plan last ${word}`; e.target.disabled = true; return; }
      $$("#rows tr").forEach((tr) => { if (!$("[name=product_id]", tr).value) tr.remove(); });
      $("#rows").insertAdjacentHTML("beforeend", prev.lines.map((l) => row({ product_id: l.product_id, planned_qty: l.planned_qty, notes: l.notes, priority: l.priority })).join(""));
    };
    $("#del").onclick = async (e) => {
      const b = e.target;
      if (!armed(b, lines.some((l) => Number(l.done) > 0) ? "Delete plan and its entries? Click again" : "Sure? Click again")) return;
      try {
        const r = await api("DELETE", `/api/production/${plan.id}`);
        flash(r.entries ? `Plan deleted, with its ${r.entries} production ${r.entries === 1 ? "entry" : "entries"} and their stock entries.` : "Plan deleted.");
        location.hash = back;
      }
      catch (err) { $("#err").innerHTML = errorBox([err.message]); scrollTo(0, 0); }
    };
    $("#f").onsubmit = async (e) => {
      e.preventDefault();
      const btn = $("button.primary", e.target);
      const body = {
        notes: e.target.plan_notes.value,
        lines: $$("#rows tr").map((tr) => ({ id: tr.dataset.id, ...Object.fromEntries(["product_id", "priority", "planned_qty", "target_date", "order_id", "notes"].map((k) => [k, $(`[name=${k}]`, tr).value])) }))
          .filter((l) => l.product_id),
      };
      busy(btn, true, "Saving…");
      try {
        await api("PUT", `/api/production/${plan.id}`, body);
        flash(plan.status === "Released" ? "Plan saved." : "Plan saved. Press Release plan when it's ready for the floor.");
        location.hash = back;
      } catch (err) { $("#err").innerHTML = errorBox([err.message]); busy(btn, false); scrollTo(0, 0); }
    };
  }

  // ============================================================== PRODUCTION LOG (trace)
  function logTable(rows) {
    const compact = false;
    const editable = can("production", "edit");
    if (!rows.length) return '<p class="muted small">No entries yet.</p>';
    return `<div class="scroll"><table class="grid tracelog">
      <tr><th>Date</th><th>Shift</th><th>Product</th><th class="num">Qty</th><th>Operator</th>${compact ? "" : "<th>Plan</th><th>Sales order</th>"}<th>Remarks</th>${compact ? "" : "<th>Material used</th>"}<th>Entered</th>${editable ? "<th></th>" : ""}</tr>
      ${rows.map((r) => `<tr>
        <td>${dmy(r.log_date)}</td><td>${h(r.shift || "")}</td>
        <td><a href="#" class="tracep" data-p="${r.product_id}" title="Show only this product"><b>${h(r.code)}</b></a> · ${h(r.name)}</td>
        <td class="num"><b>${qtyFmt(r.qty)}</b> <span class="muted small">${h(r.uom || "")}</span>${r.rejected ? `<div class="small rejq">${qtyFmt(r.rejected)} rejected</div>` : ""}</td>
        <td>${h(r.operator || "")}</td>
        ${compact ? "" : `<td>${r.plan_start ? `<a href="#/production?period=${r.period}&date=${r.plan_start}">${r.period === "month" ? "Month" : "Week"} ${dmy(r.plan_start)}</a>` : '<span class="muted">—</span>'}</td>
        <td>${r.order_id ? `<a href="#/d/customer_po/${r.order_id}">${h(r.order_no || "SO")}</a><div class="muted small">${h(r.order_party || "")}</div>` : '<span class="muted">—</span>'}</td>`}
        <td>${h(r.remarks || "")}</td>
        ${compact ? "" : `<td class="small wrap">${usedCell(r)}</td>`}
        <td class="small">${h(r.by_user || "")}<div class="muted">${h(r.entered_at || "")}</div></td>
        ${editable ? `<td class="nowrap">${isAdmin() ? `<button type="button" class="btn small editlog" data-log="${r.id}">✏️ Edit</button>` : ""}<button type="button" class="btn small undo" data-log="${r.id}">${isAdmin() ? "🗑 Delete" : "Undo"}</button></td>` : ""}</tr>`).join("")}
    </table></div>`;
  }
  function wireUndo(rows = []) {
    $$("a.tracep").forEach((a) => (a.onclick = (e) => { e.preventDefault(); const f = $("#eflt"); if (f) { f.product.value = a.dataset.p; f.dispatchEvent(new Event("input")); } }));
    $$("button.editlog").forEach((b) => (b.onclick = () => {
      const r = rows.find((x) => String(x.id) === b.dataset.log), tr = b.closest("tr");
      if (!r) return;
      const cols = tr.children.length;
      tr.outerHTML = `<tr class="editrow" data-log="${r.id}"><td colspan="${cols}"><form class="donef">
        <b>${h(r.code)} · ${h(r.name)}</b>
        <label class="small">Date <input type="date" name="date" value="${r.log_date}" required></label>
        <label class="small">Shift <select name="shift">${SHIFTS.map((s) => `<option value="${s}" ${(r.shift || "") === s ? "selected" : ""}>${s || "—"}</option>`).join("")}</select></label>
        <label class="small">Qty <input name="qty" inputmode="decimal" class="qty" value="${r.qty}"></label>
        <label class="small">Rejected <input name="rejected" inputmode="decimal" class="qty" value="${r.rejected || ""}"></label>
        <label class="small">Operator <input name="operator" value="${h(r.operator || "")}"></label>
        <label class="small">Remarks <input name="remarks" value="${h(r.remarks || "")}"></label>
        <button class="btn small primary">Save</button><button type="button" class="btn small cancel">Cancel</button>
        <span class="muted small">Stock is corrected to match.</span></form></td></tr>`;
      const f = $(`tr.editrow[data-log="${r.id}"] form`);
      $(".cancel", f).onclick = () => route();
      f.onsubmit = async (e) => {
        e.preventDefault();
        busy($("button.primary", f), true, "Saving…");
        try { await api("PUT", `/api/production/log/${r.id}`, Object.fromEntries(new FormData(f))); flash("Entry updated, and its stock entry with it."); }
        catch (err) { flash(err.message, "error"); }
        route();
      };
    }));
    $$("button.undo").forEach((b) => (b.onclick = async () => {
      if (!b.dataset.armed) { b.dataset.armed = "1"; b.textContent = "Sure? Click again"; b.classList.add("danger"); return; }
      b.disabled = true;
      try { await api("DELETE", `/api/production/log/${b.dataset.log}`); flash("Entry undone. Its stock entry was removed too."); }
      catch (err) { flash(err.message, "error"); }
      route();
    }));
  }

  // ============================================================== PRODUCTION MASTER
  // Per item made in-house: cycle time (seconds per piece) and material per piece (RM / BOP).
  /** Material per piece as wrapping chips: RM first, then bought-out parts; the full name shows on hover. */
  const bomChips = (bom) => {
    const list = Array.isArray(bom) ? bom : [];
    if (!list.length) return '<span class="muted small">not set</span>';
    return `<div class="chips">${list.map((b) => `<span class="chip c-${h(String(b.cat || "").toLowerCase())}" title="${h(b.code)} · ${h(b.name)}">
      <b>${h(b.code)}</b> ${h(String(b.name || "").length > 22 ? String(b.name).slice(0, 21) + "…" : b.name || "")} <i>× ${qtyFmt(b.qty)} ${h(b.uom || "")}</i></span>`).join("")}</div>`;
  };
  const perHour = (ct) => (Number(ct) > 0 ? qtyFmt(Math.round((3600 / Number(ct)) * 10) / 10) : "");

  async function master() {
    const { rows } = await api("GET", "/api/production/master");
    const editable = can("production", "edit");
    layout(`
      <div class="head"><h1>Production master <small>(${rows.length} items)</small></h1>
        <div class="actions">${can("products", "edit") ? '<a class="btn" href="#/m/products/new">＋ New item</a>' : ""}<a class="btn" href="#/production">← Production</a></div></div>
      <p class="muted small">For each item you make, finished goods, sub-assemblies and child parts: the <b>cycle time</b> for one piece, and the <b>material per piece</b>.
        A sub-assembly or child part can go into another item's material list, so the BOM can be several levels deep. Press ✏️ Material to build it.
        <b>Made in</b> says which Production module makes it: Pipe forming or Assembly. Auto: only tube in its material list = Pipe forming, parts in it = Assembly.</p>
      <div class="tabs mtabs">${[["", "All"], ["FG", "Finished goods"], ["SA", "Sub-assemblies"], ["CP", "Child parts"], ["none", "⚠ No material list"]]
        .map(([k, l]) => `<a href="#" data-cat="${k}" class="${k ? "" : "on"}">${l} <small>(${rows.filter((r) => !k || (k === "none" ? !(r.bom || []).length : r.category === k)).length})</small></a>`).join("")}</div>
      <form class="filters" onsubmit="return false"><input id="mq" placeholder="Search item…"></form>
      <div class="scroll"><table class="grid master">
        <tr><th>Item</th><th>Type</th><th>Made in</th><th class="num">Cycle time (sec / pc)</th><th class="num">Pcs / hour</th><th>Material per piece</th><th></th></tr>
        ${rows.map((r) => `<tr data-id="${r.id}">
          <td><b>${h(r.code)}</b> · ${h(r.name)}</td><td>${h(r.category)}</td>
          <td class="nowrap">${editable ? `<select class="madein">${[["", `Auto: ${MODWORD[r.made_in_auto]}`], ["PF", "🔧 Pipe forming"], ["AS", "🔩 Assembly"]].map(([v, l]) => `<option value="${v}" ${(r.made_in || "") === v ? "selected" : ""}>${l}</option>`).join("")}</select><span class="saved" hidden>✓</span>` : h(MODWORD[r.made_in || r.made_in_auto])}</td>
          <td class="num">${editable ? `<input name="cycle_time" inputmode="decimal" class="qty ct" value="${r.cycle_time ?? ""}" placeholder="sec"><span class="saved" hidden>✓</span>` : h(r.cycle_time ?? "")}</td>
          <td class="num pph">${perHour(r.cycle_time)}</td>
          <td class="bomcell">${bomChips(r.bom)}</td>
          <td><a class="btn small" href="#/production/master/${r.id}">${editable ? "✏️ Material" : "View"}</a></td></tr>`).join("")
          || '<tr><td colspan="7" class="muted">No finished goods, sub-assemblies or child parts yet. Add them in Products.</td></tr>'}
      </table></div>`);
    let mcat = "";
    const mfilter = () => { const t = $("#mq").value.toLowerCase(); $$("table.master tr[data-id]").forEach((tr) => {
      const r = rows.find((x) => String(x.id) === tr.dataset.id);
      const catOk = !mcat || (mcat === "none" ? !(r.bom || []).length : r.category === mcat);
      tr.hidden = !catOk || !tr.children[0].textContent.toLowerCase().includes(t); }); };
    $("#mq").oninput = mfilter;
    $$(".mtabs a").forEach((a) => (a.onclick = (e) => { e.preventDefault(); mcat = a.dataset.cat; $$(".mtabs a").forEach((x) => x.classList.toggle("on", x === a)); mfilter(); }));
    $$("select.madein").forEach((sel) => (sel.onchange = async () => {
      const tr = sel.closest("tr"), ok = $(".saved", tr);
      try { await api("PUT", `/api/production/master/${tr.dataset.id}`, { made_in: sel.value }); ok.hidden = false; setTimeout(() => (ok.hidden = true), 1500); }
      catch (err) { flash(err.message, "error"); route(); }
    }));
    $$("input.ct").forEach((inp) => (inp.onchange = async () => {
      const tr = inp.closest("tr"), ok = $(".saved", tr);
      try {
        await api("PUT", `/api/production/master/${tr.dataset.id}`, { cycle_time: inp.value });
        $(".pph", tr).textContent = perHour(inp.value); ok.hidden = false; setTimeout(() => (ok.hidden = true), 1500);
      } catch (err) { flash(err.message, "error"); route(); }
    }));
  }

  async function masterItem(id) {
    const { rows } = await api("GET", "/api/production/master");
    const r = rows.find((x) => String(x.id) === String(id));
    if (!r) return layout('<h1>Item not found</h1><p><a class="btn" href="#/production/master">← Production master</a></p>');
    const editable = can("production", "edit");
    layout(`
      <div class="head"><h1>${h(r.code)} · ${h(r.name)}</h1>
        <div class="actions"><a class="btn" href="#/production/master">← Production master</a></div></div>
      <form id="ctf" class="card narrow2"><h2>Cycle time</h2>
        <div class="form-grid">
          <label>Seconds per ${h(r.uom || "piece")} <input name="cycle_time" inputmode="decimal" value="${r.cycle_time ?? ""}" ${editable ? "" : "disabled"}></label>
          <label>Pieces per hour <input id="pph" value="${perHour(r.cycle_time)}" disabled></label>
        </div>
        ${editable ? '<div class="buttons"><button class="btn primary">💾 Save cycle time</button><span id="ctok"></span></div>' : ""}
      </form>`);
    $("#ctf").cycle_time.oninput = (e) => ($("#pph").value = perHour(e.target.value));
    $("#ctf").onsubmit = async (e) => {
      e.preventDefault();
      try { await api("PUT", `/api/production/master/${r.id}`, { cycle_time: e.target.cycle_time.value }); $("#ctok").innerHTML = ' <span class="pill ok">Saved</span>'; }
      catch (err) { $("#ctok").innerHTML = errorBox([err.message]); }
    };
    await ctx.bomCard({ id: r.id, uom: r.uom, code: r.code }, editable);
    // what was made of this item lately, and the material each entry used up
    const { rows: made } = await api("GET", "/api/production/log?" + new URLSearchParams({ product: r.id }));
    $("main").insertAdjacentHTML("beforeend", `<section class="card"><h2>Made lately, and material used</h2>
      ${made.length ? `<div class="scroll"><table class="grid mini"><tr><th>Date</th><th>Shift</th><th class="num">Made</th><th>Material used (taken out of stock)</th><th>Plan / order</th></tr>
        ${made.slice(0, 15).map((g) => `<tr><td>${dmy(g.log_date)}</td><td>${h(g.shift || "")}</td>
          <td class="num"><b>${qtyFmt(g.qty)}</b> ${h(g.uom || "")}${g.rejected ? `<div class="small rejq">${qtyFmt(g.rejected)} rejected</div>` : ""}</td>
          <td class="small">${usedCell(g, "nothing: no material list then")}</td>
          <td class="small">${g.plan_start ? `${g.period === "month" ? "Month" : "Week"} ${dmy(g.plan_start)}` : ""}${g.order_no ? `<div>${h(g.order_no)}</div>` : ""}</td></tr>`).join("")}</table></div>`
        : '<p class="muted small">Nothing logged yet. When it is logged on the Production page, the material it used shows here.</p>'}
    </section>`);
  }

  /** "What this plan needs": working hours and RM / BOP against stock now. */
  function needsBlock(n, word, planId, title) {
    if (!n) return "";
    const shifts = n.hoursLeft ? Math.ceil((n.hoursLeft / 8) * 10) / 10 : 0;
    const short = n.materials.filter((m) => m.short > 0);
    return `<section class="needs card">
      <h2>${title ? h(title) : `What this ${word}'s plan needs`}</h2>
      <div class="kpis">
        <div class="kpi"><span>Working hours, full plan</span><b>${qtyFmt(n.hoursPlan)} h</b><small>planned qty × cycle time</small></div>
        <div class="kpi ${n.hoursLeft ? "info" : ""}"><span>Hours still to run</span><b>${qtyFmt(n.hoursLeft)} h</b><small>${shifts ? `≈ ${qtyFmt(shifts)} shifts of 8 h` : "nothing left"}</small></div>
        <div class="kpi ${short.length ? "warn" : ""}"><span>Items short</span><b>${short.length}</b><small>${short.length ? "items to buy or arrange" : "enough in stock"}</small></div>
      </div>
      ${n.noCycle.length ? `<p class="small warnline">⏱ No cycle time for ${h(n.noCycle.join(", "))}, so the hours leave them out. <a href="#/production/master">Set it in Production master</a>.</p>` : ""}
      ${n.noBom.length ? `<p class="small warnline">🧾 No material per piece for ${h(n.noBom.join(", "))}, so the list below leaves them out. <a href="#/production/master">Set it in Production master</a>.</p>` : ""}
      ${n.materials.length ? `<div class="scroll"><table class="grid mini needtable">
        <tr><th>Material / sub-assembly</th><th>Type</th><th class="num">For full plan</th><th class="num">Still needed</th><th class="num">In stock</th><th class="num">Short</th></tr>
        ${n.materials.map((m) => `<tr class="click ${m.short > 0 ? "isshort" : ""} ${m.sub ? "subrow" : ""} lvl${Math.min(3, m.level || 1)}" data-href="#/stock/${m.id}"><td class="nitem"><b>${h(m.code)}</b> · ${h(m.name)}${m.sub ? `<span class="subtag">${m.category === "CP" ? "child part" : "sub-assembly"}</span>` : ""}${(m.level || 1) > 1 ? '<span class="muted small"> (inside a sub-assembly)</span>' : ""}</td><td data-label="Type">${h(m.category)}</td>
          <td class="num" data-label="Full plan">${qtyFmt(m.need_plan)}</td><td class="num" data-label="Still needed">${qtyFmt(m.need_left)} <span class="muted small">${h(m.uom || "")}</span></td>
          <td class="num ${m.stock < 0 ? "neg" : ""}" data-label="In stock">${qtyFmt(m.stock)}</td>
          <td class="num nshort">${m.short > 0 ? `<span class="st late">${qtyFmt(m.short)} ${m.sub ? "to make" : "short"}</span>` : '<span class="st done">OK</span>'}${buyCell(m)}${m.short > 0 && m.other_plan_left ? `<div class="small nowrap ${m.other_plan_left >= m.short ? "covered" : "muted"}">${h(m.other_module)} plan: ${qtyFmt(m.other_plan_left)} still to make${m.other_plan_left >= m.short ? " ✓" : ""}</div>` : ""}${m.sub && m.short > 0 && planId ? `<div><button type="button" class="btn small addsub" data-product_id="${m.id}" data-qty="${m.short}" title="Add a plan row to make it">＋ Add to plan</button></div>` : ""}</td></tr>`).join("")}
      </table></div>` : ""}
      ${buyBar(n)}
      ${n.materials.some((m) => m.sub) ? '<p class="muted small">Sub-assemblies are taken from stock first. Only the pieces still to make add their own material, shown under them.</p>' : ""}
    </section>`;
  }

  // ---- buying what is short: open POs count first, then the preferred supplier is suggested; tick and make the POs
  const canPO = () => can("purchase_order", "edit");
  function buyCell(m) {
    if (m.sub || !(m.short > 0)) return "";
    const oo = m.on_order > 0 ? `<div class="small muted nowrap">On order: ${qtyFmt(m.on_order)}${m.to_buy > 0 ? "" : " ✓ covers it"}</div>` : "";
    if (!(m.to_buy > 0)) return oo;
    if (!m.bought) return oo + `<div class="small warnline nowrap">Not marked as bought: <a href="#/m/products/${m.id}">set it</a></div>`;
    const s = m.suppliers || [];
    if (!s.length) return oo + `<div class="small nowrap">🏭 <a href="#/m/products/${m.id}">Add a supplier</a> to buy ${qtyFmt(m.to_buy)}</div>`;
    const pick = `<select class="buyvendor small">${s.map((x) => `<option value="${x.vendor_id}" data-rate="${x.rate ?? ""}">${x.preferred ? "⭐ " : ""}${h(x.name)}${x.rate != null ? ` · ₹ ${x.rate}` : ""}${x.lead_days != null ? ` · ${x.lead_days} d` : ""}</option>`).join("")}</select>`;
    return oo + `<div class="buyline small">${canPO() ? `<label class="nowrap"><input type="checkbox" class="buypick" data-id="${m.id}" data-qty="${m.to_buy}" checked> Buy <b>${qtyFmt(m.to_buy)}</b> ${h(m.uom || "")}</label>` : `Buy <b>${qtyFmt(m.to_buy)}</b> ${h(m.uom || "")}`} from ${pick}</div>`;
  }
  function buyBar(n) {
    const k = n.materials.filter((m) => !m.sub && m.to_buy > 0 && m.bought && m.suppliers?.length).length;
    if (!k || !canPO()) return "";
    return `<div class="addbar buybar"><button type="button" class="btn primary" id="makepo">🛒 Make purchase orders for ticked</button>
      <span class="muted small">One PO per supplier, with the quantity to buy and the supplier's rate. Each opens for you to check and print.</span></div>`;
  }
  /** Wire the tick boxes and the Make purchase orders button inside el. */
  function wireBuy(el, n) {
    const btn = $("#makepo", el);
    if (!btn) return;
    const sync = () => { const c = $$(".buypick:checked", el).length; btn.disabled = !c; btn.textContent = `🛒 Make purchase order${c === 1 ? "" : "s"} for ${c} ticked item${c === 1 ? "" : "s"}`; };
    $$(".buypick", el).forEach((x) => (x.onchange = sync)); sync();
    $$(".buyline", el).forEach((x) => x.addEventListener("click", (e) => e.stopPropagation())); // ticking / picking does not open the item
    btn.onclick = async () => {
      const byVendor = new Map();
      for (const x of $$(".buypick:checked", el)) {
        const m = n.materials.find((y) => String(y.id) === x.dataset.id), sel = $(".buyvendor", x.closest("td"));
        const rate = sel.selectedOptions[0].dataset.rate;
        const v = sel.value;
        if (!byVendor.has(v)) byVendor.set(v, []);
        byVendor.get(v).push({ product_id: m.id, description: m.name, qty: Number(x.dataset.qty), uom: m.uom, rate: rate !== "" ? Number(rate) : (m.rate ?? null) });
      }
      busy(btn, true, "Making…");
      const made = [];
      try {
        for (const [party_id, lines] of byVendor) made.push(await api("POST", "/api/d/purchase_order/save", { party_id, status: "Open", lines }));
        flash(`Purchase order${made.length === 1 ? "" : "s"} made: ${made.map((r) => r.ref_no).join(", ")}. Check and print ${made.length === 1 ? "it" : "them"} from Purchase Orders.`);
        location.hash = made.length === 1 ? `#/d/purchase_order/${made[0].id}` : "#/d/purchase_order";
      } catch (err) { flash(err.message, "error"); busy(btn, false); }
    };
  }

  /** Customer demand: open sales order lines still to dispatch, against finished stock and plans. */
  function demandBlock(rows, word, editable, todayIso) {
    if (!rows?.length) return `<section class="card demand"><h2>Customer demand</h2><p class="muted small">No open sales orders waiting to be dispatched.</p></section>`;
    const toMake = rows.filter((r) => r.to_make > 0);
    return `<section class="card demand">
      <h2>Customer demand <small class="muted">(${rows.length} open order line${rows.length === 1 ? "" : "s"} · ${toMake.length} still need a plan)</small></h2>
      <p class="muted small">What customers ordered and is not yet dispatched. Finished stock and plan rows are given to the earliest delivery first; <b>To make</b> is what nothing covers yet.</p>
      <div class="scroll"><table class="grid mini dtable">
        <tr>${editable ? `<th><input type="checkbox" id="dall" title="Tick all" ${toMake.length ? "" : "disabled"}></th>` : ""}<th>Sales order</th><th>Product</th><th>Delivery</th>
          <th class="num">Ordered</th><th class="num">Dispatched</th><th class="num">Pending</th><th class="num">From stock</th><th class="num">In a plan</th><th class="num">To make</th></tr>
        ${rows.map((r) => `<tr class="drow">
          ${editable ? `<td class="dpickcell">${r.to_make > 0 ? `<input type="checkbox" class="dpick" data-product_id="${r.product_id}" data-qty="${r.to_make}" data-order_id="${r.order_id}" data-target_date="${h(r.delivery_date || "")}">` : ""}</td>` : ""}
          <td data-label="Sales order"><a href="#/d/customer_po/${r.order_id}">${h(r.order_no || r.order_ref)}</a><div class="muted small">${h(r.customer || "")}</div></td>
          <td data-label="Product"><b>${h(r.code)}</b> · ${h(r.name)}</td>
          <td data-label="Delivery" class="${r.delivery_date && r.delivery_date < todayIso && r.pending > 0 ? "neg" : ""}">${dmy(r.delivery_date)}</td>
          <td class="num" data-label="Ordered">${qtyFmt(r.ordered)}</td><td class="num" data-label="Dispatched">${qtyFmt(r.dispatched)}</td>
          <td class="num" data-label="Pending"><b>${qtyFmt(r.pending)}</b> <span class="muted small">${h(r.uom || "")}</span></td>
          <td class="num" data-label="From stock">${qtyFmt(r.from_stock)}</td><td class="num" data-label="In a plan">${qtyFmt(r.planned)}</td>
          <td class="num" data-label="To make">${r.to_make > 0 ? `<span class="tomake">${qtyFmt(r.to_make)}</span>` : '<span class="covered">✓ covered</span>'}</td></tr>`).join("")}
      </table></div>
      ${editable && toMake.length ? `<div class="addbar"><button type="button" class="btn primary" id="dadd" disabled>＋ Add ticked to this ${word}'s plan</button>
        <span class="muted small">Adds a plan row per order with the To make quantity, linked to that sales order.</span></div>` : ""}
    </section>`;
  }

  return { board, edit, master, masterItem };
}
