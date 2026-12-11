// Makes the site that is published (dist/) from public/ (run by `npm run build`).
// All app scripts become one small file and the styles another, each named after its contents
// (app-1a2b3c4d.js). A phone or PC keeps them until a new build changes the name, so opening
// the app again needs no downloads for them, and a new build is always picked up at once.
import { build } from "esbuild";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";

rmSync("dist", { recursive: true, force: true });
// everything except the app scripts and styles, which are bundled below
const skip = (src) => /^public[\\/](js([\\/]|$)|style\.css$)/.test(src);
cpSync("public", "dist", { recursive: true, filter: (src) => !skip(src) });
mkdirSync("dist/assets", { recursive: true });

const out = await build({
  entryPoints: { app: "public/js/app.js", style: "public/style.css" },
  bundle: true, minify: true, format: "esm", target: ["es2022"], write: false,
  outdir: "dist/assets", entryNames: "[name]-[hash]", external: ["/vendor/*"], legalComments: "none", logLevel: "warning",
});
const names = {};
for (const f of out.outputFiles) {
  writeFileSync(f.path, f.contents);
  names[f.path.endsWith(".css") ? "css" : "js"] = f.path.slice(f.path.indexOf("/assets/"));
}
let html = readFileSync("public/index.html", "utf8");
const swap = (from, to) => { if (!html.includes(from)) throw new Error(`index.html: ${from} not found`); html = html.replace(from, to); };
swap('<link rel="stylesheet" href="/style.css">', `<link rel="stylesheet" href="${names.css}">`);
swap('<script type="module" src="/js/app.js"></script>', `<script type="module" src="${names.js}"></script>`);
writeFileSync("dist/index.html", html);
const kb = (f) => (f.contents.length / 1024).toFixed(0) + " KB";
console.log("bundled", out.outputFiles.map((f) => `${f.path.slice(f.path.indexOf("/assets/"))} ${kb(f)}`).join(", "));
