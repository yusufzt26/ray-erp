// The Excel library is big (about 900 KB), so it is not loaded with the app. It is fetched quietly
// once the first page is on screen, and every Excel import / export waits for it with loadXLSX().
let loading = null;
export function loadXLSX() {
  if (window.XLSX) return Promise.resolve(window.XLSX);
  return (loading ||= new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = "/vendor/xlsx.full.min.js";
    s.onload = () => resolve(window.XLSX);
    s.onerror = () => { loading = null; s.remove(); reject(new Error("Could not load the Excel tool. Check the internet connection and try again.")); };
    document.head.appendChild(s);
  }));
}
