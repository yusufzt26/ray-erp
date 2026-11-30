// "New version available" box: when a newer build of the app has been deployed than the
// one this screen loaded, a box in the middle of the screen offers to update. Checked when
// the app is opened, brought back to the front, and every 15 minutes while on screen.
let loaded = window.RAY_BUILD || null; // the build this page was loaded with
let lastCheck = 0, snoozed = null;

async function liveBuild() {
  try {
    const r = await fetch("/version.json?t=" + Date.now(), { cache: "no-store" });
    return r.ok ? (await r.json()).build || null : null;
  } catch { return null; } // offline: say nothing
}

async function check(force = false) {
  if (document.hidden || document.getElementById("update-box")) return;
  if (!force && Date.now() - lastCheck < 60_000) return;
  lastCheck = Date.now();
  const live = await liveBuild();
  if (!live) return;
  if (!loaded) { loaded = live; return; }
  if (live !== loaded && live !== snoozed) show(live);
}

async function update(btn) {
  btn.disabled = true; btn.textContent = "Updating…";
  try {
    const reg = await navigator.serviceWorker?.getRegistration();
    await reg?.update();
    if (window.caches) for (const k of await caches.keys()) await caches.delete(k);
  } catch {}
  location.reload();
}

function show(live) {
  const box = document.createElement("div");
  box.id = "update-box";
  box.innerHTML = `<div class="ub-card" role="dialog" aria-modal="true" aria-labelledby="ub-title">
    <img src="/icon-192.png" alt="">
    <h2 id="ub-title">Update available</h2>
    <p>A new version of Ray Precicomp ERP is ready. Update now to get the latest changes.</p>
    <p class="ub-note">Save any form you are filling before updating.</p>
    <button class="btn primary" id="ub-go">⟳ Update app</button>
    <button class="ub-later" id="ub-later">Later</button>
  </div>`;
  document.body.appendChild(box);
  box.querySelector("#ub-go").onclick = (e) => update(e.currentTarget);
  box.querySelector("#ub-later").onclick = () => { snoozed = live; box.remove(); };
  box.querySelector("#ub-go").focus();
}

export function startUpdateCheck() {
  setTimeout(() => check(true), 1500);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) snoozed = null; // "Later" lasts until the app is next opened
    else check(true);
  });
  window.addEventListener("focus", () => check());
  window.addEventListener("pageshow", (e) => { if (e.persisted) check(true); });
  setInterval(() => check(), 15 * 60_000);
}
