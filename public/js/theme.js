// Day / night (light / dark) screen mode. Each user's choice is saved on the server, so it
// follows them to every PC and phone, and kept on this device too so the page opens in the
// right colours before the user has loaded. Printed documents always stay black on white.
const KEY = "ray-theme";
const SUN = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>';
const MOON = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/></svg>';

export const currentTheme = () => (document.documentElement.dataset.theme === "dark" ? "dark" : "light");

export function applyTheme(t) {
  t = t === "dark" ? "dark" : "light";
  document.documentElement.dataset.theme = t;
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", t === "dark" ? "#0f1a24" : "#1d3449");
  try { localStorage.setItem(KEY, t); } catch {}
  const b = document.getElementById("theme-btn");
  if (b) {
    b.innerHTML = t === "dark" ? SUN : MOON;
    const label = t === "dark" ? "Switch to day mode" : "Switch to night mode";
    b.title = label; b.setAttribute("aria-label", label);
  }
}

export const themeBtnHtml = () => '<button class="theme-btn" id="theme-btn" type="button"></button>';

/** Wire the top-bar button. save(theme) stores the choice for this user. */
export function mountThemeBtn(save) {
  const b = document.getElementById("theme-btn");
  if (!b) return;
  applyTheme(currentTheme());
  b.onclick = () => {
    const t = currentTheme() === "dark" ? "light" : "dark";
    applyTheme(t);
    save(t);
  };
}
