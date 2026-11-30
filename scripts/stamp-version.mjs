// Writes the build stamp used by the "new version available" box (run by `npm run build`).
// public/build-id.js is loaded with the page, so an open page remembers which build it is;
// public/version.json is always fetched fresh, so the page can tell when a newer build is live.
import { writeFileSync } from "node:fs";
const id = `${(process.env.COMMIT_REF || "local").slice(0, 7)}-${Date.now().toString(36)}`;
writeFileSync("public/version.json", JSON.stringify({ build: id, at: new Date().toISOString() }) + "\n");
writeFileSync("public/build-id.js", `window.RAY_BUILD=${JSON.stringify(id)};\n`);
console.log("build stamp", id);
