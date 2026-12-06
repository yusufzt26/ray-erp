// Stock check (Admin): a one-time cleanup of old records made before the stock checks existed.
// Lists goods counted twice, production entries that used the wrong material, invoice lines with
// no item and items below zero. Nothing changes until the Admin presses a button on a row.

const h = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const qtyFmt = (n) => Number(n || 0).toLocaleString("en-IN", { maximumFractionDigits: 3 });
const NOLINK = '<span class="muted small">Items differ: open both and correct by hand</span>';
const dmy = (iso) => (iso ? iso.split("-").reverse().join("/") : "");

export function stockCheckPage(ctx) {
  const { api, layout, flash, $$, busy } = ctx;
  const route = () => window.dispatchEvent(new HashChangeEvent("hashchange"));

  return async function stockCheck() {
    if (ctx.S?.user?.role !== "Admin") return ctx.forbidden();
    const d = await api("GET", "/api/stock-check");
    const total = d.doubleIn.length + d.doubleOut.length + d.production.length + d.noItem.length + d.negative.length;
    const prodOpts = '<option value="">— pick item —</option>' + d.products.map((p) => `<option value="${p.id}">${h(p.code)} · ${h(p.name)}</option>`).join("");
    const section = (n, title, why, body) => `<section class="card scheck">
      <h2>${title} <span class="pill ${n ? "warn" : "ok"}">${n ? `${n} to check` : "all clear"}</span></h2>
      <p class="muted small">${why}</p>${n ? `<div class="scroll">${body}</div>` : ""}</section>`;

    layout(`
      <div class="head"><h1>Stock check</h1></div>
      <div class="card ${total ? "warnline" : ""}"><b>${total ? `${total} old record${total === 1 ? "" : "s"} to check.` : "Nothing to fix. Stock records are clean."}</b>
        <p class="small">These come from entries made before the stock checks were added. Check each row and press its button; nothing changes until you do. Stock is worked out from the documents, so it corrects itself as soon as a row is fixed.</p></div>

      ${section(d.doubleIn.length, "📦 Goods received twice", "A GRN and a vendor invoice from the same vendor both added the same item. If the invoice is the bill for that GRN, press <b>Link</b>: the invoice is tied to the GRN and stock counts the goods once. If they are really two different deliveries, leave the row.",
        `<table class="grid mini"><tr><th>Vendor</th><th>GRN</th><th>Vendor invoice</th><th></th></tr>
        ${d.doubleIn.map((r) => `<tr><td data-label="Vendor">${h(r.party)}</td>
          <td data-label="GRN"><a href="#/d/grn/${r.grn_id}">${h(r.grn_ref)}</a> · ${dmy(r.grn_date)}<div class="small">${h(r.grn_items)}</div></td>
          <td data-label="Vendor invoice"><a href="#/d/vendor_invoice/${r.vinv_id}">${h(r.vinv_ref)}</a>${r.bill_no ? ` (bill ${h(r.bill_no)})` : ""} · ${dmy(r.vinv_date)}<div class="small">${h(r.vinv_items)}</div></td>
          <td>${r.can_link ? `<button type="button" class="btn small primary act" data-path="link-in" data-body='${h(JSON.stringify({ grn_id: r.grn_id, vinv_id: r.vinv_id }))}' data-done="Linked. The goods now count once.">🔗 Link</button>` : NOLINK}</td></tr>`).join("")}</table>`)}

      ${section(d.doubleOut.length, "🚚 Goods dispatched twice", "A delivery challan and a sales invoice to the same customer both took the same item out. If the invoice is for that challan, press <b>Link</b>: stock counts the goods once and the challan shows as invoiced.",
        `<table class="grid mini"><tr><th>Customer</th><th>Delivery challan</th><th>Sales invoice</th><th></th></tr>
        ${d.doubleOut.map((r) => `<tr><td data-label="Customer">${h(r.party)}</td>
          <td data-label="Challan"><a href="#/d/delivery_challan/${r.dc_id}">${h(r.dc_ref)}</a> · ${dmy(r.dc_date)}<div class="small">${h(r.dc_items)}</div></td>
          <td data-label="Invoice"><a href="#/invoices/${r.inv_id}">${h(r.inv_no)}</a> · ${dmy(r.inv_date)}<div class="small">${h(r.inv_items)}</div></td>
          <td>${r.can_link ? `<button type="button" class="btn small primary act" data-path="link-out" data-body='${h(JSON.stringify({ dc_id: r.dc_id, inv_id: r.inv_id }))}' data-done="Linked. The goods now go out once.">🔗 Link</button>` : NOLINK}</td></tr>`).join("")}</table>`)}

      ${section(d.production.length, "🏭 Production that used the wrong material", "These entries were made for a sales order with its own parts list, but raw material came off by the product's standard material per piece. <b>Recalculate</b> takes material off by the order's parts instead.",
        `<table class="grid mini"><tr><th>Date</th><th>Product</th><th>Sales order</th><th class="num">Made</th><th>Material taken then</th><th>Should be</th><th></th></tr>
        ${d.production.map((r) => `<tr><td data-label="Date">${dmy(r.log_date)}</td><td data-label="Product"><b>${h(r.code)}</b> · ${h(r.name)}</td><td data-label="Sales order">${h(r.order_no)}</td>
          <td class="num" data-label="Made">${qtyFmt(r.qty)}${r.rejected ? ` <span class="small rejq">+${qtyFmt(r.rejected)} rejected</span>` : ""}</td>
          <td data-label="Taken then" class="small">${h(r.was)}</td><td data-label="Should be" class="small"><b>${h(r.should)}</b></td>
          <td><button type="button" class="btn small primary act" data-path="recalc" data-body='${h(JSON.stringify({ log_id: r.id }))}' data-done="Material recalculated.">↻ Recalculate</button></td></tr>`).join("")}</table>`)}

      ${section(d.noItem.length, "🧾 Invoice lines with no item", "Stock never went down for these lines because no item was picked. Pick the item and press <b>Save</b>. For packing, freight or other charges, pick a Service (SV) item.",
        `<table class="grid mini"><tr><th>Invoice</th><th>Customer</th><th>Line</th><th class="num">Qty</th><th>Item</th><th></th></tr>
        ${d.noItem.map((r) => `<tr data-line="${r.id}"><td data-label="Invoice"><a href="#/invoices/${r.inv_id}">${h(r.inv_no)}</a> · ${dmy(r.inv_date)}</td><td data-label="Customer">${h(r.party)}</td>
          <td data-label="Line">${h(r.description)}${r.part_no || r.material_code ? `<div class="muted small">${h(r.part_no || r.material_code)}</div>` : ""}</td>
          <td class="num" data-label="Qty">${qtyFmt(r.qty)} <span class="muted small">${h(r.uom || "")}</span></td>
          <td data-label="Item"><select class="pick">${prodOpts}</select></td>
          <td><button type="button" class="btn small primary setitem">💾 Save</button></td></tr>`).join("")}</table>`)}

      ${section(d.negative.length, "➖ Items below zero", "The ERP shows less than nothing for these. Fix the rows above first, since they often explain it. Then count the item in the store, type the count and press <b>Correct</b>: a correction entry sets stock to your count.",
        `<table class="grid mini"><tr><th>Item</th><th>Type</th><th class="num">ERP stock</th><th>Counted in store</th><th></th></tr>
        ${d.negative.map((r) => `<tr data-product="${r.id}"><td data-label="Item"><a href="#/stock/${r.id}"><b>${h(r.code)}</b></a> · ${h(r.name)}</td><td data-label="Type">${h(r.category)}</td>
          <td class="num neg" data-label="ERP stock">${qtyFmt(r.balance)} <span class="muted small">${h(r.uom || "")}</span></td>
          <td data-label="Counted"><input class="counted qty" inputmode="decimal" placeholder="e.g. 0"></td>
          <td><button type="button" class="btn small primary count">✓ Correct</button></td></tr>`).join("")}</table>`)}`);

    const run = async (btn, path, body, done) => {
      busy(btn, true, "Saving…");
      try { await api("POST", `/api/stock-check/${path}`, body); flash(done); }
      catch (err) { flash(err.message, "error"); }
      route();
    };
    $$("button.act").forEach((b) => (b.onclick = () => run(b, b.dataset.path, JSON.parse(b.dataset.body), b.dataset.done)));
    $$("button.setitem").forEach((b) => (b.onclick = () => {
      const tr = b.closest("tr"), pid = tr.querySelector(".pick").value;
      if (!pid) return flash("Pick the item first.", "error"), route();
      run(b, "set-item", { line_id: tr.dataset.line, product_id: pid }, "Item saved. Stock now goes down for that line.");
    }));
    $$("button.count").forEach((b) => (b.onclick = () => {
      const tr = b.closest("tr");
      run(b, "count", { product_id: tr.dataset.product, counted: tr.querySelector(".counted").value }, "Stock corrected to your count.");
    }));
  };
}
