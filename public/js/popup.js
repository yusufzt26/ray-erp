// Forms in a pop-up window: "＋ New invoice", "＋ New customer", "Make invoice", "Payment received", "Stock entry"…
// open over the page you are on instead of replacing it. The pop-up holds the same app page in a frame
// (?popup=1 hides the top bar and side menu), so every form works exactly as on its own page.
// After saving, the saved record stays in the pop-up (print, e-way bill…); closing it refreshes the page behind.
// Opening a form link straight from the address bar, a bookmark or a new tab still shows the full page.

export const IN_POPUP = window.self !== window.top && new URLSearchParams(location.search).has("popup");
const pathOf = (hash) => (String(hash).split("#")[1] || "/").split("?")[0];

/** Pages that open in the pop-up: anything ending in /new, document upload, stock entry. */
export const isFormPath = (path) => /\/new$/.test(path) || /^\/d\/[^/]+\/upload$/.test(path) || path === "/stock/entry";
/** Pages that may stay inside the pop-up once it is open (the saved record, its print, e-way bill). */
const STAYS = (path) => isFormPath(path) || /^\/(d\/[^/]+|m\/[^/]+|invoices|proforma|users)\/[^/]+(\/(print|edit))?$/.test(path) || /^\/eway\//.test(path);
const h = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const off = () => { try { return localStorage.getItem("ray-popup-forms") === "off"; } catch { return false; } };

let box = null;

/** Called first on every hash change. Returns true when it has handled it (the page behind must not change). */
export function popupHashChange(e) {
  if (IN_POPUP) {
    const path = pathOf(location.hash);
    if (!STAYS(path)) { parent.postMessage({ rayPopup: "go", hash: location.hash }, location.origin); return true; }
    window.__popupDirty = false;
    parent.postMessage({ rayPopup: "moved", hash: location.hash }, location.origin);
    return false;
  }
  if (box) closePopup(false); // the back button or a link behind: the pop-up goes away
  if (off() || !e?.oldURL || !isFormPath(pathOf(location.hash)) || isFormPath(pathOf(e.oldURL))) return false;
  const target = location.hash;
  history.replaceState(null, "", e.oldURL); // the page behind keeps its own address
  openPopup(target);
  return true;
}

function openPopup(hash) {
  const back = document.activeElement;
  box = document.createElement("div");
  box.className = "pmodal";
  box.innerHTML = `<div class="pbox" role="dialog" aria-modal="true" aria-labelledby="ptitle">
      <div class="phead"><h2 id="ptitle">Loading…</h2>
        <a class="pfull" href="${h(hash)}" title="Open as a full page">⤢<span> Full page</span></a>
        <button type="button" class="qx pclose" title="Close (Esc)">✕</button></div>
      <div class="pask" hidden><span>Close without saving? What you filled in will be lost.</span>
        <button type="button" class="btn small" data-p="stay">Keep filling</button><button type="button" class="btn small danger" data-p="close">Close</button></div>
      <iframe class="pframe" title="Form" src="/?popup=1${h(hash)}"></iframe></div>`;
  box.dataset.start = hash;
  box._back = back;
  document.body.append(box);
  document.body.classList.add("noscroll");
  const frame = box.querySelector("iframe");
  frame.addEventListener("load", () => {
    try {
      const w = frame.contentWindow;
      w.addEventListener("keydown", (k) => { if (k.key === "Escape" && !w.document.querySelector(".warnmodal")) askClose(); });
    } catch { /* not ours */ }
  });
  box.addEventListener("click", (e) => {
    const t = e.target;
    if (t.closest(".pclose")) return askClose();
    if (t.closest("[data-p=stay]")) { box.querySelector(".pask").hidden = true; return; }
    if (t.closest("[data-p=close]")) return closePopup(true);
    if (t.closest(".pfull")) { e.preventDefault(); const to = box.dataset.now || hash; closePopup(false); location.hash = to; }
  });
  box.addEventListener("keydown", (e) => { if (e.key === "Escape") askClose(); });
  box.querySelector(".pclose").focus();
}

function askClose() {
  if (!box) return;
  let dirty = false;
  try { dirty = !!box.querySelector("iframe").contentWindow.__popupDirty; } catch { /* closed */ }
  if (!dirty) return closePopup(true);
  const ask = box.querySelector(".pask");
  ask.hidden = false; ask.querySelector("[data-p=stay]").focus();
}

/** refresh: draw the page behind again if something was saved in the pop-up. */
function closePopup(refresh) {
  if (!box) return;
  const changed = box.dataset.now && box.dataset.now !== box.dataset.start;
  const back = box._back;
  box.remove(); box = null;
  document.body.classList.remove("noscroll");
  if (refresh && changed) window.dispatchEvent(new CustomEvent("popup-saved"));
  back?.focus?.();
}

window.addEventListener("message", (e) => {
  if (e.origin !== location.origin || !e.data?.rayPopup || !box) return;
  const { rayPopup: kind, hash, title } = e.data;
  if (kind === "moved") { box.dataset.now = hash; box.querySelector(".pfull").setAttribute("href", hash); }
  if (kind === "title") box.querySelector("#ptitle").textContent = title || "Form";
  if (kind === "close") closePopup(true);
  if (kind === "go") { // the form went to a page that is not a form (e.g. Cancel → list): close and show it behind
    closePopup(false);
    if (location.hash === hash) window.dispatchEvent(new CustomEvent("popup-saved"));
    else location.hash = hash;
  }
});

/** Inside the pop-up: tell the window behind the page title, and remember if anything was typed. */
export function popupPageShown() {
  if (!IN_POPUP) return;
  const t = document.querySelector("main h1")?.textContent?.trim();
  parent.postMessage({ rayPopup: "title", title: t }, location.origin);
}
if (IN_POPUP) {
  document.documentElement.classList.add("inpopup");
  document.addEventListener("input", (e) => { if (e.target.closest?.("form, main")) window.__popupDirty = true; }, true);
  // links that open somewhere else (another page of the app) leave the pop-up
  document.addEventListener("click", (e) => {
    const a = e.target.closest?.("a[href^='#/']");
    if (!a || a.target === "_blank" || e.defaultPrevented) return;
    const path = pathOf(a.getAttribute("href"));
    if (!STAYS(path)) { e.preventDefault(); parent.postMessage({ rayPopup: "go", hash: a.getAttribute("href") }, location.origin); }
  });
}
