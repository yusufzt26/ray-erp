// Proforma invoices: ask the customer for the advance (as per the payment terms) or the balance still due.
// Made from a quotation, a sales order or a sales invoice. Not a tax invoice: no stock or accounts entries.
import { amountInWords } from "./invoice.js";
import { fitPages, pdfName } from "./printfit.js";
import { gstTotals, periodFilter } from "./fields.js";

const h = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const nl = (v) => h(v).replace(/\n/g, "<br>");
const money = (n) => (n === null || n === undefined || n === "" ? "" : Number(n).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
const qtyFmt = (n) => (n === null || n === undefined ? "" : Number(n).toLocaleString("en-IN", { maximumFractionDigits: 3 }));
const dmy = (iso) => (iso ? iso.split("-").reverse().join("/") : "");
const r2 = (n) => Math.round(n * 100) / 100;
const num = (v) => { const n = parseFloat(String(v ?? "").replace(/,/g, "")); return Number.isNaN(n) ? 0 : n; };

const SRC_HREF = { quotation: (id) => `#/d/quotation/${id}`, customer_po: (id) => `#/d/customer_po/${id}`, invoice: (id) => `#/invoices/${id}` };
const SRC_LABEL = { quotation: "Quotation", customer_po: "Sales Order", invoice: "Sales Invoice" };
const KIND_LABEL = { advance: "Advance", balance: "Balance", full: "Full amount", other: "Part payment" };

/** Same rule as the server: what the customer is asked to pay now. */
export function dueOf(kind, total, received, pct, typed) {
  if (kind === "advance") return r2(Math.max(0, (total * (pct || 0)) / 100 - received));
  if (kind === "balance") return r2(Math.max(0, total - received));
  if (kind === "full") return r2(total);
  return r2(Math.max(0, typed || 0));
}
/** The line printed above the amount payable. */
function dueLabel(pf) {
  if (pf.kind === "advance") return `Advance payable @ ${Number(pf.advance_pct)}% as per payment terms${Number(pf.received) > 0.5 ? ", less already received" : ""}`;
  if (pf.kind === "balance") return Number(pf.received) > 0.5 ? "Balance payable (after amount received)" : "Amount payable";
  if (pf.kind === "full") return "Full amount payable";
  return "Amount payable now";
}

/** Button shown on a quotation, sales order or sales invoice. */
export const proformaButton = (type, id) => `<a class="btn" href="#/proforma/new?from=${type}&id=${id}">📄 Make Proforma Invoice</a>`;

export function proformaPages(ctx) {
  const { api, layout, can, flash, $, $$, errorBox, busy } = ctx;

  async function list() {
    const sp = new URLSearchParams(location.hash.split("?")[1] || "");
    const qs = sp.get("q") || "", per = sp.get("period") || "", pfrom = sp.get("from") || "", pto = sp.get("to") || "";
    const { rows } = await api("GET", "/api/proforma?" + new URLSearchParams({ q: qs, period: per, from: pfrom, to: pto }));
    layout(`
      <div class="head"><h1>Proforma Invoices <small>(${rows.length})</small></h1>
        <div class="actions">${can("sales_invoice", "edit") ? '<a class="btn primary" href="#/proforma/new">＋ New Proforma Invoice</a>' : ""}</div></div>
      <p class="muted small">Press <b>＋ New Proforma Invoice</b> and pick the quotation, sales order or sales invoice to fetch it from, or press <b>📄 Make Proforma Invoice</b> on that document.</p>
      <form class="filters" id="flt"><input name="q" value="${h(qs)}" placeholder="Search PI no, customer, PO no or order…">
        ${periodFilter(per, pfrom, pto)}<button class="btn">Search</button></form>
      <div class="scroll"><table class="grid">
        <tr><th>PI No</th><th>Date</th><th>Customer</th><th>Against</th><th>Customer PO</th><th>Asking for</th><th class="num">Order value</th><th class="num">Amount payable</th><th>Status</th></tr>
        ${rows.map((r) => `<tr class="click ${r.status === "Cancelled" ? "inactive" : ""}" data-href="#/proforma/${r.id}"><td><b>${h(r.pi_no)}</b></td><td>${dmy(r.pi_date)}</td>
          <td>${h(r.party_name)}</td><td>${h(SRC_LABEL[r.source_type])} ${h(r.source_ref)}</td><td>${h(r.po_no)}</td>
          <td>${h(KIND_LABEL[r.kind])}${r.kind === "advance" ? ` ${Number(r.advance_pct)}%` : ""}</td><td class="num">${money(r.total)}</td><td class="num"><b>${money(r.amount_due)}</b></td>
          <td><span class="pill ${r.status === "Paid" ? "ok" : ""}">${h(r.status)}</span></td></tr>`).join("")
          || '<tr><td colspan="9" class="muted">No proforma invoices yet.</td></tr>'}
      </table></div>`);
    $("#flt").onsubmit = (e) => { e.preventDefault(); location.hash = "#/proforma?" + new URLSearchParams(new FormData(e.target)); };
  }

  // New proforma without a document yet: pick the quotation, sales order or sales invoice to fetch it from.
  async function pick() {
    if (!can("sales_invoice", "edit")) return ctx.forbidden();
    const sp = new URLSearchParams(location.hash.split("?")[1] || "");
    let type = SRC_LABEL[sp.get("type")] ? sp.get("type") : "customer_po";
    layout(`
      <div class="head"><h1>New Proforma Invoice</h1><div class="actions"><a class="btn" href="#/proforma">← Back to list</a></div></div>
      <div class="card" id="pick">
        <h2>Fetch from</h2>
        <div class="form-grid">
          <label>Document<select id="pk_type">${Object.entries(SRC_LABEL).map(([k, v]) => `<option value="${k}" ${k === type ? "selected" : ""}>${v}</option>`).join("")}</select></label>
          <label>Search<input id="pk_q" placeholder="Number, customer or customer PO no…" autocomplete="off"></label>
        </div>
        <p class="muted small">Click a row to fetch its items, total and the money already received.</p>
        <div class="scroll"><table class="grid" id="pk_list"></table></div>
      </div>`);
    let seq = 0;
    const load = async () => {
      const my = ++seq;
      const { rows } = await api("GET", `/api/proforma/sources/${type}?` + new URLSearchParams({ q: $("#pk_q").value.trim() }));
      if (my !== seq || !$("#pk_list")) return;
      $("#pk_list").innerHTML = `<tr><th></th><th>${h(SRC_LABEL[type])}</th><th>Date</th><th>Customer</th>${type === "quotation" ? "" : "<th>Customer PO</th>"}<th class="num">Total</th><th>Status</th></tr>
        ${rows.map((r) => `<tr class="click pk-row" data-href="#/proforma/new?from=${type}&id=${r.id}"><td><a class="btn small primary" href="#/proforma/new?from=${type}&id=${r.id}">Fetch →</a></td><td><b>${h(r.ref)}</b></td><td>${dmy(r.day)}</td><td>${h(r.party)}</td>
          ${type === "quotation" ? "" : `<td>${h(r.no)}</td>`}<td class="num">${money(r.total)}</td><td><span class="pill">${h(r.status)}</span></td></tr>`).join("")
          || `<tr><td colspan="7" class="muted">No ${h(SRC_LABEL[type].toLowerCase())} found.</td></tr>`}`;
    };
    $("#pk_type").onchange = () => { type = $("#pk_type").value; history.replaceState(null, "", `#/proforma/new?type=${type}`); load(); };
    let t;
    $("#pk_q").oninput = () => { clearTimeout(t); t = setTimeout(load, 250); };
    await load();
  }

  async function form(id) {
    const isNew = id === "new";
    if (isNew && !new URLSearchParams(location.hash.split("?")[1] || "").get("from")) return pick();
    if (!can("sales_invoice", isNew ? "edit" : "view")) return ctx.forbidden();
    let pf;
    if (isNew) {
      const sp = new URLSearchParams(location.hash.split("?")[1] || "");
      pf = await api("GET", `/api/proforma/new/${encodeURIComponent(sp.get("from") || "")}/${encodeURIComponent(sp.get("id") || "")}`);
    } else pf = (await api("GET", `/api/proforma/${id}`)).pf;
    const ed = can("sales_invoice", "edit");
    const lines = pf.lines || [];
    const total = Number(pf.total || 0), received = Number(pf.received || 0);
    const srcHref = SRC_HREF[pf.source_type](pf.source_id);
    const S = ctx.S.settings;
    const defaultTerms = pf.terms ?? "";
    const radio = (k, label, extra = "") => `<label class="pf-kind"><input type="radio" name="kind" value="${k}" ${pf.kind === k ? "checked" : ""}> <span>${label}</span>${extra}</label>`;
    layout(`
      <div class="head"><h1>${isNew ? `New Proforma Invoice <span class="code">${h(pf.next_no)}</span>` : `Proforma Invoice <span class="code">${h(pf.pi_no)}</span>`}</h1>
        <div class="actions">${!isNew ? `<a class="btn primary" href="#/proforma/${id}/print">🖨 Print</a>` : ""}
          ${!isNew && can("accounts", "edit") && pf.customer_id && pf.status !== "Cancelled" ? `<a class="btn" href="#/payments/new?dir=in&party=${pf.customer_id}${pf.source_type === "customer_po" ? `&order=${pf.source_id}` : pf.source_type === "invoice" ? `&bill=${pf.source_id}` : ""}&ref=${encodeURIComponent(pf.pi_no)}">💰 Record payment</a>` : ""}
          <a class="btn" href="${srcHref}">← Back to ${h(pf.source_label)}</a>
          ${!isNew ? '<a class="btn" href="#/proforma">All proformas</a>' : ""}</div></div>
      ${isNew ? `<div class="flash ok">Made from ${h(pf.source_label)} ${h(pf.source_ref)}. Choose what to ask for, check the amount and save.</div>` : ""}
      ${isNew && pf.earlier?.length ? `<div class="flash">Already made for this ${h(pf.source_label.toLowerCase())}: ${pf.earlier.map((e) => `<a href="#/proforma/${e.id}">${h(e.pi_no)}</a> (${dmy(e.pi_date)}, ₹ ${money(e.amount_due)}, ${h(e.status)})`).join(" · ")}</div>` : ""}
      <div id="err"></div>
      <form id="pf"><fieldset ${ed ? "" : "disabled"}>
      <div class="card"><div class="form-grid">
        <label>Customer<input value="${h(pf.party_name)}" disabled></label>
        <label>Against<input value="${h(pf.source_label)} ${h(pf.source_ref)}" disabled><small><a href="${srcHref}">Open it</a></small></label>
        ${pf.po_no ? `<label>Customer PO<input value="${h(pf.po_no)}${pf.po_date ? " dt " + dmy(pf.po_date) : ""}" disabled></label>` : ""}
        <label>Proforma date<input type="date" name="pi_date" value="${h(pf.pi_date)}"></label>
        ${!isNew ? `<label>Status<select name="status">${["Sent", "Paid", "Cancelled"].map((s) => `<option ${pf.status === s ? "selected" : ""}>${s}</option>`).join("")}</select></label>` : ""}
      </div></div>
      <div class="card">
        <h2>Items <small class="muted">(from the ${h(pf.source_label.toLowerCase())})</small></h2>
        <div class="scroll"><table class="grid mini"><tr><th>#</th><th>Part No</th><th>Description</th><th>HSN</th><th class="num">Qty</th><th>UOM</th><th class="num">Rate</th><th class="num">Amount</th><th class="num">GST %</th></tr>
          ${lines.map((l, i) => `<tr><td>${i + 1}</td><td>${h(l.part_no)}</td><td>${h(l.description)}</td><td>${h(l.hsn)}</td><td class="num">${qtyFmt(l.qty)}</td><td>${h(l.uom)}</td>
            <td class="num">${money(l.rate)}</td><td class="num">${money(l.amount)}</td><td class="num">${l.gst_rate ?? ""}</td></tr>`).join("")}</table></div>
        <table class="sumtable pf-sum">
          <tr><td>Taxable value</td><td>${money(pf.subtotal)}</td></tr>
          ${pf.tax_type === "IGST" ? `<tr><td>IGST</td><td>${money(pf.igst)}</td></tr>` : `<tr><td>CGST</td><td>${money(pf.cgst)}</td></tr><tr><td>SGST</td><td>${money(pf.sgst)}</td></tr>`}
          <tr class="grand"><td>${pf.source_type === "invoice" ? "Invoice" : pf.source_type === "quotation" ? "Quotation" : "Order"} value (incl. GST)</td><td>₹ ${money(total)}</td></tr>
          <tr><td>Already received</td><td class="${received > 0.5 ? "ok-ink" : "muted"}">₹ ${money(received)}</td></tr>
        </table>
        ${isNew && pf.payments?.length ? `<small class="muted">Received: ${pf.payments.map((x) => `${dmy(x.pay_date)} ${h(x.mode || "")} ${h(x.reference || "")} ₹ ${money(x.amount)}`).join(" · ")}${pf.onInvoices > 0.5 ? ` · ₹ ${money(pf.onInvoices)} paid against invoices` : ""}</small>` : ""}
      </div>
      <div class="card pf-ask">
        <h2>What to ask the customer for</h2>
        ${radio("advance", "Advance as per terms", ` <span class="pct"><input name="advance_pct" inputmode="decimal" value="${h(pf.advance_pct ?? "")}" placeholder="%"> %</span>`)}
        ${pf.terms_text ? `<small class="muted pf-terms">From payment terms: “${h(pf.terms_text)}”</small>` : pf.kind === "advance" || isNew ? `<small class="muted pf-terms">No advance % found in the payment terms${pf.customer_terms ? ` (“${h(pf.customer_terms)}”)` : ""}: type it.</small>` : ""}
        ${radio("balance", received > 0.5 ? `Balance remaining after ₹ ${money(received)} received` : "Balance remaining (nothing received yet)")}
        ${radio("full", "Full amount")}
        ${radio("other", "Other amount", ` <input name="amount_due" inputmode="decimal" class="pf-other" value="${pf.kind === "other" ? h(pf.amount_due) : ""}" placeholder="₹">`)}
        <div class="pf-due">Amount payable now: <b id="due">₹ 0.00</b><small id="due_words" class="muted"></small></div>
      </div>
      <div class="card">
        <label class="full">Terms printed on the proforma <small>(bank details print automatically)</small>
          <textarea name="terms" rows="3" placeholder="e.g. Please pay by NEFT / RTGS. Goods will be dispatched on receipt of payment.">${h(defaultTerms)}</textarea></label>
        <label class="full">Notes<textarea name="notes" rows="2">${h(pf.notes)}</textarea></label>
      </div>
      </fieldset>
      ${ed ? `<div class="buttons"><button class="btn primary">💾 Save Proforma Invoice</button></div>` : ""}
      </form>
      ${!isNew && ed ? '<button class="btn danger small" id="del">Delete</button>' : ""}`);

    const kind = () => $("input[name=kind]:checked")?.value || "advance";
    const show = () => {
      const due = dueOf(kind(), total, received, num($("[name=advance_pct]").value), num($("[name=amount_due]").value));
      $("#due").textContent = "₹ " + money(due);
      $("#due_words").textContent = due ? " · " + amountInWords(due) : "";
      $$(".pf-kind").forEach((l) => l.classList.toggle("on", l.querySelector("input").checked));
    };
    $$("input[name=kind]").forEach((r) => (r.onchange = show));
    $("[name=advance_pct]").addEventListener("input", () => { $("input[name=kind][value=advance]").checked = true; show(); });
    $("[name=amount_due]").addEventListener("input", () => { $("input[name=kind][value=other]").checked = true; show(); });
    show();

    $("#pf").onsubmit = async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      const body = { id: isNew ? null : id, source_type: pf.source_type, source_id: pf.source_id, kind: kind(),
        advance_pct: fd.get("advance_pct"), amount_due: fd.get("amount_due"), pi_date: fd.get("pi_date"),
        terms: fd.get("terms"), notes: fd.get("notes"), status: fd.get("status") || "Sent" };
      busy(e.submitter, true, "Saving…");
      try {
        const res = await api("POST", "/api/proforma/save", body);
        flash(isNew ? `Proforma invoice ${res.pi_no} saved.` : "Saved.");
        if (location.hash === `#/proforma/${res.id}`) ctx.route(); else location.hash = `#/proforma/${res.id}`;
      } catch (err) {
        busy(e.submitter, false);
        $("#err").innerHTML = errorBox([err.message]);
        scrollTo(0, 0);
      }
    };
    if ($("#del")) $("#del").onclick = async () => {
      if (!confirm(`Delete ${pf.pi_no}?`)) return;
      await api("DELETE", `/api/proforma/${id}`);
      flash("Deleted.");
      location.hash = "#/proforma";
    };
  }

  async function print(id) {
    const { pf } = await api("GET", `/api/proforma/${id}`);
    const s = ctx.S.settings;
    let party = null;
    if (pf.customer_id) party = await api("GET", `/api/m/customers/${pf.customer_id}`).then((r) => r.row).catch(() => null);
    const cityLine = party ? [party.city, [party.state, party.pincode].filter(Boolean).join(" ")].filter(Boolean).join(", ") : "";
    const partyBlock = [party?.name || pf.party_name, party?.address, cityLine, party?.contact_person ? `Kind Attn : ${party.contact_person}${party.phone ? " - " + party.phone : ""}` : ""].filter(Boolean).join("\n");
    const lines = pf.lines || [];
    const rates = [...new Set(lines.filter((l) => Number(l.amount)).map((l) => Number(l.gst_rate ?? 18)))];
    const byRate = rates.map((r) => [r, gstTotals(lines.filter((l) => Number(l.gst_rate ?? 18) === r), pf.tax_type)]);
    const asCalc = Math.abs(byRate.reduce((t, [, g]) => t + g.tax, 0) - (Number(pf.cgst || 0) + Number(pf.sgst || 0) + Number(pf.igst || 0))) < 0.01;
    const one = rates.length === 1 ? rates[0] : null;
    const taxRows = asCalc && rates.length > 1 ? byRate.flatMap(([r, g]) => pf.tax_type === "IGST" ? [[`IGST @ ${r}%`, g.igst]] : [[`CGST @ ${r / 2}%`, g.cgst], [`SGST @ ${r / 2}%`, g.sgst]])
      : pf.tax_type === "IGST" ? [[`IGST${one !== null ? ` @ ${one}%` : ""}`, pf.igst]] : [[`CGST${one !== null ? ` @ ${one / 2}%` : ""}`, pf.cgst], [`SGST${one !== null ? ` @ ${one / 2}%` : ""}`, pf.sgst]];
    const other = r2(Number(pf.total) - Number(pf.subtotal) - taxRows.reduce((t, r) => t + Number(r[1] || 0), 0));
    if (Math.abs(other) >= 0.01) taxRows.push(["Round off / other", other]);
    const received = Number(pf.received || 0);
    const payRows = [[`${pf.source_type === "invoice" ? "Invoice" : "Order"} value`, pf.total]];
    if (received > 0.5 && pf.kind !== "full" && pf.kind !== "other") payRows.push(["Less : already received", -received]);
    const blanks = Math.max(0, 5 - lines.length);
    const refLine = `${SRC_LABEL[pf.source_type]} ${pf.source_ref}${pf.po_no ? ` · Customer PO ${pf.po_no}${pf.po_date ? " dt " + dmy(pf.po_date) : ""}` : ""}`;
    layout(`
      <div class="head noprint"><h1>Proforma Invoice <span class="code">${h(pf.pi_no)}</span></h1>
        <div class="actions"><button class="btn primary" onclick="window.print()">🖨 Print / Save PDF</button>
          <a class="btn" href="#/proforma/${id}">← Back</a></div></div>
      <p class="muted noprint">Tip: in the print window choose "Save as PDF" to email it. Paper size A4.</p>
      <div class="print-area" data-pdf-name="${h(pdfName(pf.pi_no, party?.name || pf.party_name))}"><div class="inv-page">
        <table class="inv">
          <colgroup><col style="width:5%"><col style="width:16%"><col style="width:33%"><col style="width:10%"><col style="width:9%"><col style="width:7%"><col style="width:9%"><col style="width:11%"></colgroup>
          <tr class="b"><td colspan="8" class="c" style="font-size:13pt">PROFORMA INVOICE</td></tr>
          <tr><td colspan="4" class="logo-cell"><img src="/logo.png" alt=""><div class="tag">${nl(s.company_tagline)}</div></td>
            <td colspan="4" class="from"><b>M/S ${h(s.company_name)}</b><br>${nl(s.company_address)}<br>Email: ${h(s.company_email)}<br>Mobile: ${h(s.company_mobile)}
              <br><b>GSTIN : ${h(s.company_gstin)}</b> · PAN ${h(s.company_pan)}</td></tr>
          <tr class="hl"><td colspan="2">Proforma No</td><td><b>${h(pf.pi_no)}</b></td><td colspan="2">Date</td><td colspan="3"><b>${dmy(pf.pi_date)}</b></td></tr>
          <tr><td colspan="2">Against</td><td colspan="6"><b>${h(refLine)}</b></td></tr>
          <tr class="addr"><td colspan="4"><b>To :</b><br>${nl(partyBlock)}</td>
            <td colspan="4">${pf.party_gstin ? `<b>GSTIN :</b> ${h(pf.party_gstin)}<br>` : ""}${party?.payment_terms ? `<b>Payment terms :</b> ${h(party.payment_terms)}` : ""}</td></tr>
          <tr class="th"><td>S No</td><td>Part No</td><td>Description</td><td>HSN</td><td>Qty</td><td>UOM</td><td>Rate</td><td>Amount</td></tr>
          ${lines.map((l, i) => `<tr class="item"><td class="c">${i + 1}</td><td>${h(l.part_no)}</td><td>${h(l.description)}</td><td class="c">${h(l.hsn)}</td>
            <td class="r">${qtyFmt(l.qty)}</td><td class="c">${h(l.uom)}</td><td class="r">${money(l.rate)}</td><td class="r">${money(l.amount)}</td></tr>`).join("")}
          ${('<tr class="item empty">' + "<td></td>".repeat(8) + "</tr>").repeat(blanks + 1)}
          <tr class="grand"><td colspan="5" rowspan="${taxRows.length + 2}"><b>Bank details for payment :</b><br>${nl(s.bank_details)}</td><td colspan="2">Taxable value</td><td class="r">${money(pf.subtotal)}</td></tr>
          ${taxRows.map(([k, v]) => `<tr><td colspan="2">${h(k)}</td><td class="r nw">${money(v)}</td></tr>`).join("")}
          <tr class="b"><td colspan="2">Total</td><td class="r nw">${money(pf.total)}</td></tr>
          ${payRows.slice(1).map(([k, v]) => `<tr><td colspan="7" class="r">${h(k)}</td><td class="r nw">${money(v)}</td></tr>`).join("")}
          <tr class="b pf-pay"><td colspan="7" class="r">${h(dueLabel(pf))}</td><td class="r nw">₹ ${money(pf.amount_due)}</td></tr>
          <tr><td colspan="8"><b>Amount payable in words :</b> ${h(amountInWords(pf.amount_due))}</td></tr>
          ${pf.notes ? `<tr class="notes"><td colspan="8"><b>Notes :</b> ${nl(pf.notes)}</td></tr>` : ""}
          <tr class="foot"><td colspan="5"><b>TERMS :</b><br>${pf.terms ? nl(pf.terms) + "<br>" : ""}This is a proforma invoice for payment only, not a tax invoice. The GST tax invoice will be issued at the time of dispatch.</td>
            <td colspan="3" class="c sign"><b>For ${h(s.company_name)}</b><div class="gap"></div>Authorised Signatory</td></tr>
        </table></div></div>`);
    fitPages();
  }

  return { list, form, print };
}
