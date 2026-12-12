// Forms in a pop-up window: "＋ New invoice", "＋ New customer", "Make invoice", "Payment received", "Stock entry"…
// open over the page you are on instead of replacing it. The pop-up holds the same app page in a frame
// (?popup=1 hides the top bar and side menu), so every form works exactly as on its own page.
// After saving, the saved record stays in the pop-up (print, e-way bill…); closing it refreshes the page behind.
// Each window has icon buttons: ⤢ full page, – minimise, ✕ close.
// Opening a form link straight from the address bar, a bookmark or a new tab still shows the full page.

export const IN_POPUP = window.self !== window.top && new URLSearchParams(location.search).has("popup");
const pathOf = (hash) => (String(hash).split("#")[1] || "/").split("?")[0];

/** Pages that open in the pop-up: anything ending in /new, document upload, stock entry. */
export const isFormPath = (path) => /\/new$/.test(path) || /^\/d\/[^/]+\/upload$/.test(path) || path === "/stock/entry";
/** Pages that may stay inside the pop-up once it is open (the saved record, its print, e-way bill). */
const STAYS = (path) => isFormPath(path) || /^\/(d\/[^/]+|m\/[^/]+|invoices|proforma|users)\/[^/]+(\/(print|edit))?$/.test(path) || /^\/eway\//.test(path);
const h = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const off = () => { try { return localStorage.getItem("ray-popup-forms") === "off"; } catch { return false; } };

// Several form windows can be open together. Only one shows at a time; the others are minimised to the
// strip at the bottom of the screen (their forms stay filled in) and come back with one tap.
const wins = [];       // every open window, oldest first
let box = null;        // the window showing now (null when all are minimised or none open)
let tray = null;
const MAX_WINS = 8;

const ICON = {
  full: `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M9.5 2.5h4v4M13.5 2.5 9 7M6.5 13.5h-4v-4M2.5 13.5 7 9"/></svg>`,
  min: `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 12.5h10"/></svg>`,
  close: `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 3.5l9 9M12.5 3.5l-9 9"/></svg>`,
};

/** Called first on every hash change. Returns true when it has handled it (the page behind must not change). */
export function popupHashChange(e) {
  if (IN_POPUP) {
    const path = pathOf(location.hash);
    if (!STAYS(path)) { parent.postMessage({ rayPopup: "go", hash: location.hash }, location.origin); return true; }
    window.__popupDirty = false;
    parent.postMessage({ rayPopup: "moved", hash: location.hash }, location.origin);
    return false;
  }
  if (/^\/login/.test(pathOf(location.hash))) { while (wins.length) closePopup(wins[0], false); return false; } // logged out
  if (box) closePopup(box, false); // the back button or a link behind: the window showing goes away (minimised ones stay)
  if (off() || !e?.oldURL || !isFormPath(pathOf(location.hash)) || isFormPath(pathOf(e.oldURL))) return false;
  const target = location.hash;
  history.replaceState(null, "", e.oldURL); // the page behind keeps its own address
  openPopup(target);
  return true;
}

function openPopup(hash) {
  const back = box ? null : document.activeElement;
  if (box) minimise(box);
  while (wins.length >= MAX_WINS) closePopup(wins[0], false); // keep it light: the oldest goes
  const win = document.createElement("div");
  win.className = "pmodal";
  win.innerHTML = `<div class="pbox" role="dialog" aria-modal="true">
      <div class="phead"><h2 class="ptitle">Loading…</h2>
        <a class="picon pfull" href="${h(hash)}" title="Open as a full page" aria-label="Open as a full page">${ICON.full}</a>
        <button type="button" class="picon pmin" title="Minimise" aria-label="Minimise">${ICON.min}</button>
        <button type="button" class="picon pclose" title="Close (Esc)" aria-label="Close">${ICON.close}</button></div>
      <div class="pask" hidden><span>Close without saving? What you filled in will be lost.</span>
        <button type="button" class="btn small" data-p="stay">Keep filling</button><button type="button" class="btn small danger" data-p="close">Close</button></div>
      <iframe class="pframe" title="Form" src="/?popup=1${h(hash)}"></iframe></div>`;
  win.dataset.start = hash;
  win._back = back;
  win._title = "Loading…";
  document.documentElement.append(win); // outside <body>: each page redraws the body, and a moved frame would lose what was typed
  wins.push(win);
  box = win;
  document.body.classList.add("noscroll");
  const frame = win.querySelector("iframe");
  frame.addEventListener("load", () => {
    try {
      const w = frame.contentWindow;
      w.addEventListener("keydown", (k) => { if (k.key === "Escape" && !w.document.querySelector(".warnmodal")) askClose(win); });
    } catch { /* not ours */ }
  });
  win.addEventListener("click", (e) => {
    const t = e.target;
    if (t.closest(".pclose")) return askClose(win);
    if (t.closest(".pmin")) return minimise(win);
    if (t.closest("[data-p=stay]")) { win.querySelector(".pask").hidden = true; return; }
    if (t.closest("[data-p=close]")) return closePopup(win, true);
    if (t.closest(".pfull")) { e.preventDefault(); const to = win.dataset.now || hash; closePopup(win, false); location.hash = to; }
  });
  win.addEventListener("keydown", (e) => { if (e.key === "Escape") askClose(win); });
  win.querySelector(".pclose").focus();
  drawTray();
}

function minimise(win) {
  win.hidden = true;
  if (box === win) { box = null; document.body.classList.remove("noscroll"); }
  drawTray();
  tray?.querySelector(`[data-w="${wins.indexOf(win)}"]`)?.focus();
}

function restore(win) {
  if (box && box !== win) minimise(box);
  win.hidden = false;
  box = win;
  document.body.classList.add("noscroll");
  drawTray();
  win.querySelector(".pmin").focus();
}

function isDirty(win) {
  try { return !!win.querySelector("iframe").contentWindow.__popupDirty; } catch { return false; }
}

function askClose(win) {
  if (!win || !win.isConnected) return;
  if (!isDirty(win)) return closePopup(win, true);
  if (win.hidden) restore(win); // show what would be lost before asking
  const ask = win.querySelector(".pask");
  ask.hidden = false; ask.querySelector("[data-p=stay]").focus();
}

/** refresh: draw the page behind again if something was saved in the window. */
function closePopup(win, refresh) {
  if (!win || !win.isConnected) return;
  const changed = win.dataset.now && win.dataset.now !== win.dataset.start;
  win.remove();
  wins.splice(wins.indexOf(win), 1);
  if (box === win) { box = null; document.body.classList.remove("noscroll"); win._back?.focus?.(); }
  drawTray();
  if (refresh && changed) window.dispatchEvent(new CustomEvent("popup-saved"));
}

/** The strip at the bottom with one button for each minimised window. */
function drawTray() {
  const parked = wins.filter((w) => w.hidden);
  if (!parked.length) { tray?.remove(); tray = null; return; }
  if (!tray) {
    tray = document.createElement("div");
    tray.className = "ptray";
    tray.setAttribute("role", "toolbar");
    tray.setAttribute("aria-label", "Minimised windows");
    tray.addEventListener("click", (e) => {
      const b = e.target.closest("[data-w]");
      if (!b) return;
      const win = wins[Number(b.dataset.w)];
      if (b.classList.contains("ptx")) askClose(win); else restore(win);
    });
    document.documentElement.append(tray);
  }
  const html = parked.map((w) => {
    const i = wins.indexOf(w), t = h(w._title), short = h(String(w._title).replace(/^New\s+(Sales\s+)?/i, "")); // "New Sales Invoice" → "Invoice"
    return `<span class="pchip${isDirty(w) ? " dirty" : ""}"><button type="button" class="pgo" data-w="${i}" title="${t}">
        <svg viewBox="0 0 16 16" aria-hidden="true"><rect x="2.5" y="3" width="11" height="10" rx="1.5"/><path d="M2.5 6h11"/></svg><span>${short}</span></button>
      <button type="button" class="picon ptx" data-w="${i}" title="Close" aria-label="Close ${t}">${ICON.close}</button></span>`;
  }).join("");
  if (tray._html !== html) { tray.innerHTML = html; tray._html = html; }
}

const winOf = (src) => wins.find((w) => w.querySelector("iframe")?.contentWindow === src);

window.addEventListener("message", (e) => {
  if (e.origin !== location.origin || !e.data?.rayPopup) return;
  const win = winOf(e.source);
  if (!win) return;
  const { rayPopup: kind, hash, title } = e.data;
  if (kind === "moved") { win.dataset.now = hash; win.querySelector(".pfull").setAttribute("href", hash); }
  if (kind === "title") { win._title = title || "Form"; win.querySelector(".ptitle").textContent = win._title; drawTray(); }
  if (kind === "close") closePopup(win, true);
  if (kind === "go") { // the form went to a page that is not a form (e.g. Cancel → list): close and show it behind
    closePopup(win, false);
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
