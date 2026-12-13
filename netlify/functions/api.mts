import type { Config, Context } from "@netlify/functions";
import bcrypt from "bcryptjs";
import { randomUUID } from "node:crypto";
import { BUILTIN_CATEGORIES, CONVERT, DOC_TYPES, LEVELS, MASTERS, MODULES, PRODUCT_CATEGORIES, ROLES, addCategories, coerce, gstTaxType, gstTotals } from "../../public/js/fields.js";
import { clearCookie, makeSessionCookie, readSession } from "../lib/auth.mts";
import { matchParty, matchProducts } from "../lib/match.mts";
import { nextCode, one, pdfStore, q, tx } from "../lib/db.mts";
import { NOTIFY_KINDS, feedModules, notify, rupees, unreadCount, vapidKeys } from "../lib/notify.mts";

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}
/** Something the user should see before saving (stock going below zero, goods counted twice). They can save anyway. */
class WarnError extends HttpError {
  warnings: string[];
  constructor(warnings: string[]) { super(409, warnings.join(" ")); this.warnings = warnings; }
}
/** Stop the save with warnings unless the user already saw them and pressed "Save anyway". */
const confirmWarnings = (c: { body: any }, warnings: string[]) => { if (warnings.length && !c.body?.confirm_warnings) throw new WarnError(warnings); };
const json =(data: unknown, status = 200, headers: Record<string, string> = {}) =>
  Response.json(data, { status, headers: { "cache-control": "no-store", ...headers } });
const fail = (status: number, message: string): never => { throw new HttpError(status, message); };

type User = { id: number; username: string; full_name: string; role: string; password_hash: string; active: number };
type Ctx = { req: Request; user: User | null; perms: Record<string, string>; params: Record<string, string>; body: any };

async function permissionsFor(role: string) {
  if (role === "Admin") return Object.fromEntries(Object.keys(MODULES).map((m) => [m, "edit"]));
  const rows = await q("SELECT module, level FROM role_permissions WHERE role = $1", [role]);
  const out: Record<string, string> = Object.fromEntries(Object.keys(MODULES).map((m) => [m, "none"]));
  for (const r of rows) out[r.module] = r.level;
  return out;
}

function require(c: Ctx, module: string, level: "view" | "edit" = "view") {
  if (!c.user) fail(401, "Please log in.");
  if (LEVELS.indexOf(c.perms[module] || "none") < LEVELS.indexOf(level))
    fail(403, "Your role does not have access to this. Ask the Admin if you need it.");
}

const masterOf = (name: string) => (MASTERS as any)[name] || fail(404, "Unknown list");
const docTypeOf = (name: string) => (DOC_TYPES as any)[name] || fail(404, "Unknown document type");
const num = (v: unknown) => {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(String(v).replace(/,/g, ""));
  return Number.isNaN(n) ? null : n;
};
const str = (v: unknown) => (v === null || v === undefined ? "" : String(v).trim());
const segmentOf = (v: unknown) => { const u = str(v).toUpperCase(); return u === "NPD" ? "NPD" : u.startsWith("EXPENSE") ? "Expense" : "Regular"; };
const isoDate = (v: unknown) => (/^\d{4}-\d{2}-\d{2}$/.test(str(v)) ? str(v) : null);

// ---------------------------------------------------------------- masters

function cleanMaster(master: string, input: any, partial = false) {
  const m = masterOf(master);
  const values: Record<string, any> = {};
  const errors: string[] = [];
  for (const f of m.fields) {
    if (partial && !(f.key in input)) continue;
    try {
      values[f.key] = coerce(f, input[f.key]);
    } catch (e: any) {
      errors.push(e.message);
    }
    if (f.required && !values[f.key] && !partial) errors.push(`${f.label} is required.`);
  }
  return { values, errors };
}

async function insertMaster(query: any, master: string, values: Record<string, any>) {
  const m = masterOf(master);
  const code = master === "products"
    ? await nextCode(query, `product_${values.category || "FG"}`, values.category || "FG")
    : await nextCode(query, m.counter, m.prefix, 4);
  const keys = m.fields.map((f: any) => f.key);
  const rows = await query(
    `INSERT INTO ${m.table} (code, ${keys.join(", ")}) VALUES ($1, ${keys.map((_: any, i: number) => `$${i + 2}`).join(", ")}) RETURNING id, code`,
    [code, ...keys.map((k: string) => values[k] ?? null)],
  );
  return rows[0] as { id: number; code: string };
}

async function updateMaster(query: any, master: string, id: number, values: Record<string, any>) {
  const m = masterOf(master);
  const keys = Object.keys(values).filter((k) => m.fields.some((f: any) => f.key === k));
  if (!keys.length) return;
  await query(`UPDATE ${m.table} SET ${keys.map((k, i) => `${k} = $${i + 1}`).join(", ")} WHERE id = $${keys.length + 1}`,
    [...keys.map((k) => values[k]), id]);
}

const routes: [string, RegExp, (c: Ctx) => Promise<Response>][] = [];
const route = (method: string, path: string, fn: (c: Ctx) => Promise<Response>) =>
  routes.push([method, new RegExp("^" + path.replace(/:(\w+)/g, "(?<$1>[^/]+)") + "$"), fn]);

// ---------------------------------------------------------------- auth
route("POST", "/api/login", async (c) => {
  const u = await one<User>("SELECT * FROM users WHERE lower(username) = $1 AND active = 1", [str(c.body.username).toLowerCase()]);
  if (!u || !(await bcrypt.compare(String(c.body.password || ""), u.password_hash))) fail(401, "Wrong username or password.");
  const secure = new URL(c.req.url).protocol === "https:";
  return json({ ok: true }, 200, { "set-cookie": await makeSessionCookie(u!.id, secure) });
});

route("POST", "/api/logout", async () => json({ ok: true }, 200, { "set-cookie": clearCookie() }));

// "Is admin still on the default password?" takes about 0.1 s to work out, so the answer is kept per password.
const defaultPwSeen = new Map<string, boolean>();
async function isDefaultPw(hash: string) {
  if (!defaultPwSeen.has(hash)) defaultPwSeen.set(hash, await bcrypt.compare("admin123", hash));
  return defaultPwSeen.get(hash)!;
}

route("GET", "/api/me", async (c) => {
  if (!c.user) return json({ user: null });
  const settings = Object.fromEntries((await q("SELECT key, value FROM settings WHERE key NOT IN ('session_secret', 'vapid_keys')")).map((r) => [r.key, r.value]));
  const defaultPw = c.user.username === "admin" && (await isDefaultPw(c.user.password_hash));
  const { password_hash, ...user } = c.user;
  const categories = Object.entries(PRODUCT_CATEGORIES).map(([code, name]) => ({ code, name }));
  return json({ user, perms: c.perms, settings, defaultPw, categories });
});

route("PUT", "/api/me/theme", async (c) => {
  if (!c.user) fail(401, "Please log in.");
  const theme = c.body.theme === "dark" ? "dark" : "light";
  await q("UPDATE users SET theme = $1 WHERE id = $2", [theme, c.user!.id]);
  return json({ ok: true, theme });
});

route("POST", "/api/password", async (c) => {
  if (!c.user) fail(401, "Please log in.");
  if (!(await bcrypt.compare(String(c.body.current || ""), c.user!.password_hash))) fail(400, "Current password is wrong.");
  if (String(c.body.new || "").length < 6) fail(400, "New password must be at least 6 characters.");
  await q("UPDATE users SET password_hash = $1 WHERE id = $2", [await bcrypt.hash(String(c.body.new), 10), c.user!.id]);
  return json({ ok: true });
});

// ---------------------------------------------------------------- product categories
let categoriesAt = 0;
async function loadCategories(force = false) {
  if (!force && Date.now() - categoriesAt < 5000) return;
  addCategories(await q("SELECT code, name FROM product_categories ORDER BY code"));
  categoriesAt = Date.now();
}

// The code a new master record will get (shown on the form; the real one is given on save).
route("GET", "/api/next-code/:master", async (c) => {
  const m = masterOf(c.params.master);
  require(c, c.params.master);
  const cat = String(new URL(c.req.url).searchParams.get("category") || "FG").toUpperCase();
  const [counter, prefix, width] = c.params.master === "products" ? [`product_${cat}`, cat, 5] : [m.counter, m.prefix, 4];
  const row = await one("SELECT value FROM counters WHERE name = $1", [counter]);
  return json({ code: `${prefix}-${String(Number(row?.value || 0) + 1).padStart(width, "0")}` });
});

// Name and address for a GSTIN, from what the app already knows: the other master
// (a customer who is also a vendor), uploaded orders and bills, and old invoices.
route("GET", "/api/gstin/:gstin", async (c) => {
  if (!c.user) fail(401, "Please log in.");
  const g = str(c.params.gstin).toUpperCase();
  if (!/^\d{2}[A-Z0-9]{13}$/.test(g)) fail(400, "Give a 15-character GSTIN.");
  const own = str(new URL(c.req.url).searchParams.get("master"));
  const cols = "name, address, city, state, pincode, pan, contact_person, phone, email";
  for (const t of ["customers", "vendors"]) {
    const r = await one(`SELECT code, ${cols} FROM ${t} WHERE UPPER(gstin) = $1 ORDER BY id DESC LIMIT 1`, [g]);
    if (r) return json({ found: true, same: t === own, source: `${t === "customers" ? "Customer" : "Vendor"} ${r.code}`, ...r });
  }
  const d = await one(`SELECT party_name AS name, ref_no FROM documents WHERE UPPER(party_gstin) = $1 AND COALESCE(party_name, '') <> '' ORDER BY id DESC LIMIT 1`, [g]);
  if (d) return json({ found: true, source: `document ${d.ref_no}`, name: d.name });
  const i = await one(`SELECT bill_to, inv_no FROM invoices WHERE UPPER(gstin) = $1 AND COALESCE(bill_to, '') <> '' ORDER BY id DESC LIMIT 1`, [g]);
  if (i) {
    const ls = String(i.bill_to).split("\n").map((x: string) => x.trim()).filter(Boolean);
    return json({ found: true, source: `invoice ${i.inv_no}`, name: ls[0], address: ls.slice(1).join("\n") || null });
  }
  return json({ found: false });
});

route("GET", "/api/categories", async (c) => {
  if (!c.user) fail(401, "Please log in.");
  return json({ rows: Object.entries(PRODUCT_CATEGORIES).map(([code, name]) => ({ code, name, builtin: BUILTIN_CATEGORIES.includes(code) })) });
});

route("POST", "/api/categories", async (c) => {
  require(c, "products", "edit");
  const code = str(c.body.code).toUpperCase().replace(/[^A-Z]/g, "");
  const name = str(c.body.name).slice(0, 60);
  if (!/^[A-Z]{2,4}$/.test(code)) fail(400, "The code must be 2 to 4 letters, e.g. TF. It becomes the item code prefix (TF-00001).");
  if (!name) fail(400, "Please give the category a name.");
  if ((PRODUCT_CATEGORIES as any)[code]) fail(400, `${code} is already used for "${(PRODUCT_CATEGORIES as any)[code]}".`);
  await q("INSERT INTO product_categories (code, name) VALUES ($1, $2) ON CONFLICT (code) DO NOTHING", [code, name]);
  await loadCategories(true);
  return json({ code, name }, 201);
});

// ---------------------------------------------------------------- dashboard
route("GET", "/api/dashboard", async (c) => {
  if (!c.user) fail(401, "Please log in.");
  const counts: any[] = [];
  for (const [key, m] of Object.entries(MASTERS) as any) {
    if (c.perms[key] !== "none")
      counts.push({ label: m.title, n: Number((await one(`SELECT COUNT(*) AS n FROM ${m.table} WHERE active = 1`)).n), href: `#/m/${key}` });
  }
  const allowed = Object.keys(DOC_TYPES).filter((k) => c.perms[k] !== "none");
  for (const k of allowed)
    counts.push({ label: (DOC_TYPES as any)[k].title, n: Number((await one("SELECT COUNT(*) AS n FROM documents WHERE doc_type = $1", [k])).n), href: `#/d/${k}` });
  if (c.perms.sales_invoice !== "none")
    counts.push({ label: "Sales Invoices", n: Number((await one("SELECT COUNT(*) AS n FROM invoices")).n), href: "#/invoices" });
  if (c.perms.accounts && c.perms.accounts !== "none") {
    const sum = (rows: any[]) => Math.round(rows.reduce((t, r) => t + Math.max(0, Number(r.balance)), 0));
    counts.push({ label: "To collect (₹)", n: sum(await q(RECV_SQL)).toLocaleString("en-IN"), href: "#/accounts" });
    counts.push({ label: "To pay (₹)", n: sum(await q(PAY_SQL)).toLocaleString("en-IN"), href: "#/accounts?tab=pay" });
  }
  const recent = allowed.length
    ? await q("SELECT id, doc_type, ref_no, doc_no, to_char(doc_date, 'YYYY-MM-DD') AS doc_date, party_name, total_amount, status FROM documents WHERE doc_type = ANY($1) ORDER BY id DESC LIMIT 10", [allowed])
    : [];
  return json({ counts, recent });
});

// ---------------------------------------------------------------- quick search (top bar)
// A few records matching the typed text, only from modules this role can open. Numbers that start with the text come first.
route("GET", "/api/search", async (c) => {
  if (!c.user) fail(401, "Please log in.");
  const text = str(new URL(c.req.url).searchParams.get("q")).slice(0, 60);
  if (text.length < 2) return json({ rows: [] });
  const like = `%${text}%`, starts = `${text}%`;
  const can = (m: string) => (c.perms[m] || "none") !== "none";
  const dmy = (d: string | null) => (d ? d.split("-").reverse().join("/") : "");
  const out: any[] = [];
  if (can("sales_invoice")) {
    for (const r of await q(`SELECT i.id, i.inv_no, to_char(i.inv_date, 'YYYY-MM-DD') AS d, i.total, COALESCE(NULLIF(cu.name, ''), SPLIT_PART(COALESCE(i.bill_to, ''), E'\n', 1)) AS party
        FROM invoices i LEFT JOIN customers cu ON cu.id = i.customer_id
        WHERE i.inv_no ILIKE $1 OR i.po_no ILIKE $1 OR cu.name ILIKE $1 ORDER BY (i.inv_no ILIKE $2) DESC, i.id DESC LIMIT 4`, [like, starts]))
      out.push({ icon: "🧾", label: `${r.inv_no} · ${r.party || ""}`, sub: `Sales invoice ${dmy(r.d)}`, href: `#/invoices/${r.id}` });
    for (const r of await q(`SELECT id, pi_no, to_char(pi_date, 'YYYY-MM-DD') AS d, party_name FROM proformas
        WHERE pi_no ILIKE $1 OR party_name ILIKE $1 OR po_no ILIKE $1 ORDER BY (pi_no ILIKE $2) DESC, id DESC LIMIT 2`, [like, starts]))
      out.push({ icon: "📄", label: `${r.pi_no} · ${r.party_name || ""}`, sub: `Proforma ${dmy(r.d)}`, href: `#/proforma/${r.id}` });
  }
  const types = Object.keys(DOC_TYPES).filter(can);
  if (types.length)
    for (const r of await q(`SELECT id, doc_type, ref_no, doc_no, to_char(doc_date, 'YYYY-MM-DD') AS d, party_name FROM documents
        WHERE doc_type = ANY($3) AND (ref_no ILIKE $1 OR doc_no ILIKE $1 OR party_name ILIKE $1)
        ORDER BY (ref_no ILIKE $2 OR doc_no ILIKE $2) DESC, id DESC LIMIT 5`, [like, starts, types])) {
      const t = (DOC_TYPES as any)[r.doc_type];
      const no = r.doc_no && r.doc_no !== r.ref_no ? `${r.ref_no} (${r.doc_no})` : r.ref_no;
      out.push({ icon: t.icon, label: `${no || ""} · ${r.party_name || ""}`, sub: `${t.singular} ${dmy(r.d)}`, href: `#/d/${r.doc_type}/${r.id}` });
    }
  for (const [key, m] of Object.entries(MASTERS) as any) {
    if (!can(key)) continue;
    const extra = key === "products" ? " OR customer_part_no ILIKE $1 OR drawing_no ILIKE $1" : " OR gstin ILIKE $1";
    for (const r of await q(`SELECT id, code, name${key === "products" ? ", customer_part_no AS part" : ""} FROM ${m.table}
        WHERE active = 1 AND (code ILIKE $1 OR name ILIKE $1${extra}) ORDER BY (code ILIKE $2 OR name ILIKE $2) DESC, name LIMIT 3`, [like, starts]))
      out.push({ icon: m.icon, label: `${r.name}`, sub: `${m.singular} ${r.code || ""}${r.part ? " · " + r.part : ""}`, href: `#/m/${key}/${r.id}` });
  }
  return json({ rows: out.slice(0, 10) });
});

// ---------------------------------------------------------------- masters
route("GET", "/api/m/:master", async (c) => {
  const m = masterOf(c.params.master);
  require(c, c.params.master);
  const url = new URL(c.req.url);
  const qs = str(url.searchParams.get("q"));
  const show = url.searchParams.get("show") || "active";
  const flt = str(url.searchParams.get("flt"));
  const where: string[] = [], params: unknown[] = [];
  if (show === "active") where.push("active = 1");
  if (qs) {
    const cols = ["code", "name", ...m.fields.filter((f: any) => f.inList && f.type === "text").map((f: any) => f.key)];
    params.push(`%${qs}%`);
    where.push("(" + cols.map((col) => `${col} ILIKE $${params.length}`).join(" OR ") + ")");
  }
  if (c.params.master === "products" && (flt === "sellable" || flt === "purchasable")) where.push(`${flt} = 1`);
  if (c.params.master === "products" && (PRODUCT_CATEGORIES as any)[flt]) { params.push(flt); where.push(`category = $${params.length}`); }
  const rows = await q(`SELECT * FROM ${m.table}${where.length ? " WHERE " + where.join(" AND ") : ""} ORDER BY code`, params);
  return json({ rows });
});

route("GET", "/api/m/:master/:id", async (c) => {
  const m = masterOf(c.params.master);
  require(c, c.params.master);
  const row = await one(`SELECT * FROM ${m.table} WHERE id = $1`, [Number(c.params.id)]);
  if (!row) fail(404, "Not found");
  return json({ row });
});

route("POST", "/api/m/:master", async (c) => {
  const master = c.params.master;
  const m = masterOf(master);
  require(c, master, "edit");
  const { values, errors } = cleanMaster(master, c.body);
  if (master === "products" && !(values.sellable || values.purchasable)) errors.push("Tick Sellable, Purchasable, or both.");
  if (errors.length) return json({ errors }, 400);
  if (!c.body.confirm_dup) {
    const dup = await one(`SELECT code FROM ${m.table} WHERE lower(name) = $1`, [values.name.toLowerCase()]);
    if (dup) return json({ errors: [`'${values.name}' already exists as ${dup.code}. Tick 'Save anyway' if it is really a different one.`], dup: true }, 400);
  }
  const created = await tx((query) => insertMaster(query, master, values));
  return json(created, 201);
});

route("PUT", "/api/m/:master/:id", async (c) => {
  const master = c.params.master;
  const m = masterOf(master);
  require(c, master, "edit");
  const id = Number(c.params.id);
  const row = await one(`SELECT * FROM ${m.table} WHERE id = $1`, [id]);
  if (!row) fail(404, "Not found");
  const { values, errors } = cleanMaster(master, c.body);
  if (master === "products") {
    if (!(values.sellable || values.purchasable)) errors.push("Tick Sellable, Purchasable, or both.");
    values.category = row.category; // item code prefix is fixed once created
  }
  if (errors.length) return json({ errors }, 400);
  if (!c.body.confirm_dup) {
    const dup = await one(`SELECT code FROM ${m.table} WHERE lower(name) = $1 AND id <> $2`, [values.name.toLowerCase(), id]);
    if (dup) return json({ errors: [`'${values.name}' already exists as ${dup.code}. Tick 'Save anyway' if it is really a different one.`], dup: true }, 400);
  }
  await updateMaster(q, master, id, values);
  return json({ id, code: row.code });
});

route("DELETE", "/api/m/:master/:id", async (c) => {
  const master = c.params.master;
  const m = masterOf(master);
  require(c, master, "edit");
  const id = Number(c.params.id);
  const used = master === "products"
    ? await one("SELECT 1 FROM document_lines WHERE product_id = $1 LIMIT 1", [id])
    : await one("SELECT 1 FROM documents WHERE doc_type = $1 AND party_id = $2 LIMIT 1", [master === "customers" ? "customer_po" : "vendor_invoice", id]);
  if (used) {
    await q(`UPDATE ${m.table} SET active = 0 WHERE id = $1`, [id]);
    return json({ message: "This record is used in documents, so it was made inactive instead of deleted." });
  }
  await q(`DELETE FROM ${m.table} WHERE id = $1`, [id]);
  return json({ message: `${m.singular} deleted.` });
});

// rows: [{ code?, name, ... }] already mapped to field keys by the browser (from .xlsx or .csv)
route("POST", "/api/m/:master/import", async (c) => {
  const master = c.params.master;
  const m = masterOf(master);
  require(c, master, "edit");
  const rows: any[] = Array.isArray(c.body.rows) ? c.body.rows.slice(0, 5000) : [];
  const added: [string, string][] = [];
  const errors: [number, string][] = [];
  let updated = 0;
  await tx(async (query) => {
    for (const row of rows) {
      const n = row.__row ?? 0;
      const { values, errors: errs } = cleanMaster(master, row, true);
      const code = str(row.code);
      let existing: any = null;
      if (code) {
        existing = (await query(`SELECT * FROM ${m.table} WHERE code = $1`, [code]))[0];
        if (!existing) { errors.push([n, `Code ${code} not found. Leave Code blank to add a new record.`]); continue; }
      } else if (master === "products") {
        // no item code: find the same product by customer material code / part no, else by exactly the same name,
        // so a re-imported list updates items instead of adding them twice
        const cpn = str(row.customer_part_no).replace(/\s+/g, "").toUpperCase();
        const hits = cpn
          ? await query("SELECT * FROM products WHERE upper(regexp_replace(COALESCE(customer_part_no, ''), '\\s', '', 'g')) = $1 ORDER BY active DESC, id", [cpn])
          : [];
        const byName = !hits.length && str(row.name)
          ? await query("SELECT * FROM products WHERE lower(trim(name)) = lower($1) ORDER BY active DESC, id", [str(row.name)]) : [];
        existing = hits[0] || (byName.length === 1 ? byName[0] : null);
        if (!existing && !values.name) errs.push("Name is empty");
        if (!existing && values.active === 0) { errors.push([n, `${str(row.name) || cpn}: no matching item to mark inactive, skipped.`]); continue; }
      } else if (!values.name) errs.push("Name is empty");
      if (errs.length) { errors.push([n, errs.join("; ")]); continue; }
      if (existing) {
        if (master === "products") delete values.category;
        // an empty cell leaves the saved value as it is
        for (const k of Object.keys(values)) if (str(row[k]) === "") delete values[k];
        await updateMaster(query, master, existing.id, values);
        updated++;
      } else {
        if (!("active" in row) || str(row.active) === "") values.active = 1;
        if (master === "products") {
          values.category ||= "FG";
          values.uom ||= "NOS";
          if (!(values.sellable || values.purchasable)) {
            values.sellable = ["FG", "SA"].includes(values.category) ? 1 : 0;
            values.purchasable = values.sellable ? 0 : 1;
          }
          values.sellable ??= 0; values.purchasable ??= 0;
        }
        const created = await insertMaster(query, master, values);
        added.push([created.code, values.name]);
      }
    }
  });
  return json({ added, updated, errors });
});

// ---------------------------------------------------------------- documents
/**
 * A number typed on one of our own documents (quotation, challan, PO, GRN). Only a free number is taken:
 * one left by a deleted document, or the next number. Returns e.g. "QTN-00002".
 */
async function ownNumber(query: any, type: string, prefix: string, typed: string, exceptId: number) {
  const m = typed.match(/(\d+)\s*$/);
  const n = m ? Number(m[1]) : 0;
  const next = Number((await query("SELECT value FROM counters WHERE name = $1", [`doc_${type}`]))[0]?.value || 0) + 1;
  const want = `${prefix}-${String(n).padStart(5, "0")}`;
  if (!n || n > next) fail(400, `${typed} can't be used. Use the next number ${prefix}-${String(next).padStart(5, "0")}, or the number of a deleted one.`);
  const used = (await query("SELECT ref_no FROM documents WHERE doc_type = $1 AND (UPPER(ref_no) = $2 OR UPPER(doc_no) = $2) AND id <> $3 LIMIT 1", [type, want, exceptId]))[0];
  if (used) fail(400, `${want} is already used. Leave the box empty to get the next number.`);
  if (n === next) return nextCode(query, `doc_${type}`, prefix);
  return want;
}

/** First day (India time) of today / this week (from Monday) / this month / this financial year (from 1 April); null = all dates. */
function periodRange(url: URL): { from: string | null; to: string | null } {
  const p = url.searchParams.get("period");
  const today = new Date(Date.now() + 5.5 * 3600e3);
  const iso = (d: Date) => d.toISOString().slice(0, 10);
  const y = today.getUTCFullYear(), m = today.getUTCMonth();
  const day = (v: string | null) => (v && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null);
  if (p === "today") return { from: iso(today), to: null };
  if (p === "week") return { from: iso(new Date(today.getTime() - ((today.getUTCDay() + 6) % 7) * 864e5)), to: null };
  if (p === "month") return { from: iso(new Date(Date.UTC(y, m, 1))), to: null };
  if (p === "lastmonth") return { from: iso(new Date(Date.UTC(y, m - 1, 1))), to: iso(new Date(Date.UTC(y, m, 0))) };
  if (p === "year") return { from: iso(new Date(Date.UTC(m >= 3 ? y : y - 1, 3, 1))), to: null };
  if (p === "custom") return { from: day(url.searchParams.get("from")), to: day(url.searchParams.get("to")) };
  return { from: null, to: null };
}

/** "10", "10 days", " 30 " -> 10; blank -> null. */
const deliveryDays = (v: unknown) => { const m = String(v ?? "").match(/\d+/); return m ? Math.min(Number(m[0]), 999) : null; };
const addDays = (iso: string, n: number) => { const t = new Date(iso + "T00:00:00Z"); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };
const DOC_COLS = "id, doc_type, parent_id, ref_no, doc_no, to_char(doc_date, 'YYYY-MM-DD') AS doc_date, party_id, party_name, party_gstin, to_char(delivery_date, 'YYYY-MM-DD') AS delivery_date, delivery_days, terms, subtotal, tax_amount, tax_type, cgst, sgst, igst, total_amount, notes, pdf_file, status, eway, segment, created_at";

route("GET", "/api/d/:type", async (c) => {
  docTypeOf(c.params.type);
  require(c, c.params.type);
  const qs = str(new URL(c.req.url).searchParams.get("q"));
  const params: unknown[] = [c.params.type];
  let sql = `SELECT ${DOC_COLS} FROM documents WHERE doc_type = $1`;
  if (qs) { params.push(`%${qs}%`); sql += ` AND (doc_no ILIKE $${params.length} OR ref_no ILIKE $${params.length} OR party_name ILIKE $${params.length})`; }
  const seg = str(new URL(c.req.url).searchParams.get("segment"));
  if (seg) { params.push(segmentOf(seg)); sql += ` AND segment = $${params.length}`; }
  const range = periodRange(new URL(c.req.url));
  if (range.from) { params.push(range.from); sql += ` AND COALESCE(doc_date, created_at::date) >= $${params.length}`; }
  if (range.to) { params.push(range.to); sql += ` AND COALESCE(doc_date, created_at::date) <= $${params.length}`; }
  const rows = await q(sql + ((DOC_TYPES as any)[c.params.type]?.own ? " ORDER BY ref_no DESC, id DESC" : " ORDER BY id DESC"), params);
  // Partly dispatched / received: how much is still pending, shown next to the status.
  for (const r of rows.filter((r: any) => /^Partly/.test(r.status || "")).slice(0, 200)) {
    const p = await progressOf(q, r.id);
    if (!p) continue;
    const open = p.lines.filter((l: any) => l.pending > 0);
    const uoms = [...new Set(open.map((l: any) => str(l.uom).toUpperCase()))];
    r.pending_qty = Math.round(open.reduce((t: number, l: any) => t + l.pending, 0) * 1000) / 1000;
    r.pending_uom = uoms.length === 1 ? uoms[0] : "";
    r.pending_lines = open.length;
  }
  return json({ rows });
});

route("GET", "/api/d/:type/lines", async (c) => {
  docTypeOf(c.params.type);
  require(c, c.params.type);
  const rows = await q(`SELECT d.ref_no, d.doc_no, to_char(d.doc_date, 'YYYY-MM-DD') AS doc_date, d.party_name, d.party_gstin, d.status,
      l.line_no, p.code AS item_code, l.party_part_no, l.description, l.hsn, l.qty, l.uom, l.rate, l.amount, d.total_amount
    FROM documents d LEFT JOIN document_lines l ON l.document_id = d.id LEFT JOIN products p ON p.id = l.product_id
    WHERE d.doc_type = $1 ORDER BY d.id, l.line_no`, [c.params.type]);
  return json({ rows });
});

route("GET", "/api/d/:type/options", async (c) => {
  const d = docTypeOf(c.params.type);
  require(c, c.params.type);
  const parties = await q(`SELECT id, code, name, gstin, state FROM ${d.partyTable} WHERE active = 1 ORDER BY name`);
  const products = await q(`SELECT id, code, name, customer_part_no, drawing_no, sellable, purchasable, uom, hsn, sale_rate, purchase_rate, gst_rate
    FROM products WHERE active = 1 ORDER BY (CASE WHEN ${d.productFlag} = 1 THEN 0 ELSE 1 END), code`);
  // Lines typed on earlier documents of the same side (quotations often have no item code), newest first, for type-ahead.
  const sameSide = Object.entries(DOC_TYPES).filter(([, x]: any) => x.side === (d as any).side).map(([k]) => k);
  const recent = await q(`SELECT * FROM (SELECT DISTINCT ON (LOWER(COALESCE(l.description, '')), LOWER(COALESCE(l.party_part_no, '')))
      l.party_part_no, l.description, l.hsn, l.uom, l.rate, l.gst_rate, d.id AS doc_id
      FROM document_lines l JOIN documents d ON d.id = l.document_id
      WHERE d.doc_type = ANY($1) AND d.status <> 'Cancelled' AND COALESCE(l.description, l.party_part_no, '') <> ''
      ORDER BY LOWER(COALESCE(l.description, '')), LOWER(COALESCE(l.party_part_no, '')), d.id DESC) t ORDER BY doc_id DESC LIMIT 1000`, [sameSide]);
  const counter = await one("SELECT value FROM counters WHERE name = $1", [`doc_${c.params.type}`]);
  const next_ref = `${(d as any).prefix}-${String(Number(counter?.value || 0) + 1).padStart(5, "0")}`;
  // Numbers left free by deleted documents (newest first), which can be typed in instead of the next number.
  const free_refs = (d as any).own && Number(counter?.value) ? (await q(`SELECT $2 || '-' || LPAD(n::text, 5, '0') AS ref FROM generate_series(1, $3::int) AS n
    WHERE NOT EXISTS (SELECT 1 FROM documents WHERE doc_type = $1 AND UPPER(ref_no) = $2 || '-' || LPAD(n::text, 5, '0')) ORDER BY n DESC LIMIT 30`,
    [c.params.type, (d as any).prefix, Number(counter.value)])).map((r: any) => r.ref) : [];
  // Sales order: each sellable item's material list, to fill a finished good's parts in one click.
  const bom = c.params.type === "customer_po" ? await q(BOM_SQL + " ORDER BY b.product_id, b.id") : [];
  return json({ parties, products, recent, next_ref, free_refs, bom });
});

route("GET", "/api/d/:type/:id", async (c) => {
  docTypeOf(c.params.type);
  require(c, c.params.type);
  const doc = await one(`SELECT ${DOC_COLS} FROM documents WHERE id = $1 AND doc_type = $2`, [Number(c.params.id), c.params.type]);
  if (!doc) fail(404, "Not found");
  const lines = await q(`SELECT l.*, COALESCE(l.gst_rate, p.gst_rate) AS gst_rate FROM document_lines l
    LEFT JOIN products p ON p.id = l.product_id WHERE l.document_id = $1 ORDER BY l.line_no`, [doc.id]);
  return json({ doc, lines });
});

// Browser sends what it read from the PDF; we match it to the masters.
route("POST", "/api/d/:type/match", async (c) => {
  const d = docTypeOf(c.params.type);
  require(c, c.params.type, "edit");
  const { party, how } = await matchParty(d.partyTable, str(c.body.text).slice(0, 200000), str(c.body.party_gstin), str(c.body.party_name));
  const productIds = await matchProducts(Array.isArray(c.body.lines) ? c.body.lines.slice(0, 500) : []);
  return json({ party, how, productIds });
});

/** Before a document that moves stock is saved: stock going below zero (challan), and goods counted twice
 * (a vendor invoice next to a GRN for the same goods). Shown to the user, who can still save. */
async function stockWarningsForDoc(c: Ctx, query: any, type: string, did: number | null, parentId: number | null, partyId: number | null,
  partyName: string, status: string, lines: { product_id: number; qty: number }[]) {
  if (status === "Cancelled" || !lines.length) return;
  const ids = [...new Set(lines.map((l) => l.product_id))];
  const parentType = parentId ? (await query("SELECT doc_type FROM documents WHERE id = $1", [parentId]))[0]?.doc_type : null;
  const warnings: string[] = [];
  if (type === "delivery_challan") {
    const need = new Map<number, number>(), back = new Map<number, number>();
    for (const l of lines) need.set(l.product_id, (need.get(l.product_id) || 0) + l.qty);
    if (did) for (const o of await query(`SELECT l.product_id, l.qty FROM document_lines l JOIN documents d ON d.id = l.document_id
        WHERE d.id = $1 AND d.status <> 'Cancelled' AND l.product_id IS NOT NULL`, [did]))
      back.set(o.product_id, (back.get(o.product_id) || 0) + Number(o.qty));
    warnings.push(...await shortWarnings(query, need, back, "this challan sends"));
  }
  const sameParty = `(($1::int IS NOT NULL AND d.party_id = $1) OR LOWER(d.party_name) = LOWER($2))`;
  if (type === "vendor_invoice" && parentType !== "grn") {
    for (const g of await query(`SELECT d.ref_no, to_char(d.doc_date, 'DD/MM/YYYY') AS day, string_agg(p.code || ' x ' || l.qty, ', ' ORDER BY l.line_no) AS items
        FROM documents d JOIN document_lines l ON l.document_id = d.id JOIN products p ON p.id = l.product_id
        WHERE d.doc_type = 'grn' AND d.status = 'Received' AND ${sameParty} AND l.product_id = ANY($3)
          AND NOT EXISTS (SELECT 1 FROM documents x WHERE x.parent_id = d.id AND x.status <> 'Cancelled' AND x.id <> $4)
        GROUP BY d.id ORDER BY d.doc_date, d.id`, [partyId, partyName, ids, did || 0]))
      warnings.push(`GRN ${g.ref_no} (${g.day}) already received ${g.items} from this vendor and is not billed yet. If this invoice is for those goods, open that GRN and make the vendor invoice from it instead, or stock goes up twice.`);
  }
  if (type === "grn" && parentType === "purchase_order") {
    for (const v of await query(`SELECT d.ref_no, d.doc_no, to_char(d.doc_date, 'DD/MM/YYYY') AS day FROM documents d JOIN document_lines l ON l.document_id = d.id
        WHERE d.doc_type = 'vendor_invoice' AND d.parent_id = $1 AND d.status <> 'Cancelled' AND l.product_id = ANY($2) GROUP BY d.id ORDER BY d.id`, [parentId, ids]))
      warnings.push(`Vendor invoice ${v.ref_no}${v.doc_no ? ` (bill ${v.doc_no})` : ""} on this purchase order already added these goods to stock. A GRN for the same goods adds them again.`);
  }
  confirmWarnings(c, warnings);
}

route("POST", "/api/d/:type/save", async (c) => {
  const type = c.params.type;
  const d = docTypeOf(type);
  require(c, type, "edit");
  const b = c.body;
  const did = num(b.id);
  const pdfFile = str(b.pdf_file);
  if (pdfFile && !FILE_KEY.test(pdfFile)) fail(400, "Bad file reference");
  const messages: string[] = [];
  const result = await tx(async (query) => {
    let partyId = num(b.party_id);
    let partyName = str(b.party_name);
    let partyGstin = str(b.party_gstin).toUpperCase();
    if (!partyId && b.create_party && partyName) {
      const created = await insertMaster(query, d.partyMaster, { name: partyName, gstin: partyGstin || null, active: 1 });
      partyId = created.id;
      messages.push(`New ${d.partyLabel.toLowerCase()} ${created.code} - ${partyName} added to the master.`);
    }
    let partyState = "";
    if (partyId) {
      const p = (await query(`SELECT name, gstin, state FROM ${d.partyTable} WHERE id = $1`, [partyId]))[0];
      if (p) { partyName = p.name; partyGstin ||= p.gstin || ""; partyState = p.state || ""; } else partyId = null;
    }
    if ((!str(b.doc_no) && !d.own) || !partyName) fail(400, `${d.own ? "" : d.noLabel + " and "}${d.partyLabel} ${d.own ? "is" : "are"} required.`);

    const lines: any[] = [];
    for (const l of (Array.isArray(b.lines) ? b.lines : []).slice(0, 500)) {
      const desc = str(l.description), part = str(l.party_part_no);
      const qty = num(l.qty), rate = num(l.rate);
      let amount = num(l.amount);
      let pid = num(l.product_id);
      if (!(desc || part || pid) && !qty) continue;
      if (amount === null && qty !== null && rate !== null) amount = Math.round(qty * rate * 100) / 100;
      if (type === "quotation") pid = null; // a quotation is free text: no item code needed
      if (!pid && l.create && (desc || part) && type !== "quotation") {
        const cat = (PRODUCT_CATEGORIES as any)[l.category] ? l.category : type === "customer_po" ? "FG" : "RM";
        const values: any = {
          name: desc || part, category: cat, customer_part_no: part || null, hsn: str(l.hsn) || null,
          uom: (str(l.uom) || "NOS").toUpperCase(), active: 1,
          sellable: type === "customer_po" ? 1 : 0, purchasable: type === "vendor_invoice" ? 1 : 0,
          [type === "customer_po" ? "sale_rate" : "purchase_rate"]: rate,
        };
        const created = await insertMaster(query, "products", values);
        pid = created.id;
        messages.push(`New product ${created.code} - ${values.name} added to the product list.`);
      }
      let gstRate = num(l.gst_rate);
      if (gstRate === null && pid) gstRate = num((await query("SELECT gst_rate FROM products WHERE id = $1", [pid]))[0]?.gst_rate);
      if (gstRate !== null && (gstRate < 0 || gstRate > 100)) fail(400, `Line "${desc || part}": GST % must be between 0 and 100.`);
      // Parts / sub-items that make up this finished good (sales orders only), as quantity per 1 piece.
      const parts: any[] = [];
      if (type === "customer_po") for (const x of (Array.isArray(l.parts) ? l.parts : []).slice(0, 100)) {
        const xp = num(x.product_id), xd = str(x.description).slice(0, 300), xn = str(x.part_no).slice(0, 80), xq = num(x.qty_per);
        if (!xp && !xd && !xn) continue;
        if (xq !== null && xq < 0) fail(400, `Line "${desc || part}": part quantity cannot be below 0.`);
        parts.push({ product_id: xp, part_no: xn, description: xd, qty_per: xq, uom: str(x.uom).toUpperCase().slice(0, 12) });
      }
      if (parts.length && l.save_bom && pid) {
        const canBom = LEVELS.indexOf(c.perms.production || "none") >= LEVELS.indexOf("edit") || LEVELS.indexOf(c.perms.products || "none") >= LEVELS.indexOf("edit");
        const linked = parts.filter((x) => x.product_id && x.product_id !== pid && x.qty_per > 0);
        if (!canBom) messages.push(`Note: the parts of "${desc || part}" were not saved as its material list: your role cannot change Products.`);
        else if (linked.length) {
          const per = new Map<number, number>();
          for (const x of linked) per.set(x.product_id, (per.get(x.product_id) || 0) + x.qty_per);
          await query("DELETE FROM product_bom WHERE product_id = $1", [pid]);
          for (const [comp, q1] of per) await query("INSERT INTO product_bom (product_id, component_id, qty_per) VALUES ($1, $2, $3)", [pid, comp, q1]);
          messages.push(`Material per piece of "${desc || part}" updated from this order (${per.size} item${per.size === 1 ? "" : "s"}).`);
        }
      }
      if (type === "delivery_challan" && !pid) fail(400, `Line "${desc || part}": pick the item, so stock goes down for it.`);
      lines.push([pid, part, desc, str(l.hsn), qty, str(l.uom).toUpperCase(), rate, amount, gstRate ?? 18, parts.length ? JSON.stringify(parts) : null]);
    }
    const subtotal = Math.round(lines.reduce((s, l) => s + (l[7] || 0), 0) * 100) / 100;
    // GST: same state as us = CGST + SGST, other state = IGST; amounts worked out per line rate unless typed.
    const settingsNow = Object.fromEntries((await query("SELECT key, value FROM settings WHERE key IN ('company_gstin', 'company_state')")).map((r: any) => [r.key, r.value]));
    const taxType = b.tax_type === "IGST" || b.tax_type === "CGST_SGST" ? b.tax_type : gstTaxType(settingsNow, partyGstin, partyState);
    const auto = gstTotals(lines.map((l) => ({ amount: l[7], gst_rate: l[8] })), taxType);
    const typedTax = (k: string) => (num(b[k]) === null ? (auto as any)[k] : Math.round(num(b[k])! * 100) / 100);
    const cgst = taxType === "IGST" ? 0 : typedTax("cgst"), sgst = taxType === "IGST" ? 0 : typedTax("sgst"), igst = taxType === "IGST" ? typedTax("igst") : 0;
    const total = num(b.total_amount) ?? Math.round((subtotal + cgst + sgst + igst) * 100) / 100;
    const header = {
      doc_no: str(b.doc_no), doc_date: isoDate(b.doc_date), party_id: partyId, party_name: partyName, party_gstin: partyGstin,
      delivery_days: deliveryDays(b.delivery_days),
      terms: type === "quotation" || type === "purchase_order" ? str(b.terms).slice(0, 4000) || null : null,
      delivery_date: deliveryDays(b.delivery_days) !== null && type !== "quotation"
        ? addDays(isoDate(b.doc_date) || todayIso(), deliveryDays(b.delivery_days)!) : isoDate(b.delivery_date),
      subtotal, tax_amount: total ? Math.round((total - subtotal) * 100) / 100 : null, tax_type: taxType, cgst, sgst, igst,
      total_amount: total, notes: str(b.notes), status: d.statuses.includes(b.status) ? b.status : d.statuses[0],
      segment: segmentOf(b.segment),
    };
    if (!did && num(b.parent_id)) (header as any).parent_id = num(b.parent_id);
    await stockWarningsForDoc(c, query, type, did, num((header as any).parent_id) ?? (did ? (await query("SELECT parent_id FROM documents WHERE id = $1", [did]))[0]?.parent_id : null),
      partyId, partyName, header.status, lines.filter((l) => l[0] && l[4]).map((l) => ({ product_id: Number(l[0]), qty: Number(l[4]) })));
    // Same number from the same party (spaces, "/" and "-" ignored): a sales order's customer PO number is refused,
    // other documents get a note.
    const dup = header.doc_no && !d.own ? (await query(`SELECT ref_no FROM documents WHERE doc_type = $1 AND id <> $4
        AND REGEXP_REPLACE(UPPER(doc_no), '[^A-Z0-9]', '', 'g') = REGEXP_REPLACE(UPPER($2), '[^A-Z0-9]', '', 'g')
        AND ((party_id IS NOT NULL AND party_id = $5) OR LOWER(party_name) = LOWER($3)) LIMIT 1`,
      [type, header.doc_no, partyName, did || 0, partyId || null]))[0] : null;
    if (dup && type === "customer_po") fail(400, `Customer PO number ${header.doc_no} from ${partyName} is already entered as sales order ${dup.ref_no}. Open that one instead, or correct the number.`);
    if (dup) messages.push(`Note: ${d.noLabel} ${header.doc_no} from ${partyName} was already entered as ${dup.ref_no}.`);
    const keys = Object.keys(header);
    let id = did;
    let refNo: string;
    if (did) {
      const existing = (await query("SELECT ref_no FROM documents WHERE id = $1 AND doc_type = $2", [did, type]))[0];
      if (!existing) fail(404, "Not found");
      refNo = existing.ref_no;
      if (d.own) {
        const typed = str(b.doc_no);
        if (typed && typed.toUpperCase() !== String(existing.ref_no).toUpperCase()) refNo = await ownNumber(query, type, d.prefix, typed, did);
        header.doc_no = refNo;
        (header as any).ref_no = refNo;
        if (!header.doc_date) header.doc_date = todayIso();
      }
      const keys = Object.keys(header); // after the number fields above were added
      await query(`UPDATE documents SET ${keys.map((k, i) => `${k} = $${i + 1}`).join(", ")} WHERE id = $${keys.length + 1}`,
        [...Object.values(header), did]);
      await query("DELETE FROM document_lines WHERE document_id = $1", [did]);
    } else {
      refNo = d.own && str(b.doc_no) ? await ownNumber(query, type, d.prefix, str(b.doc_no), 0) : await nextCode(query, `doc_${type}`, d.prefix);
      if (!header.doc_no || d.own) header.doc_no = refNo;
      if (d.own && !header.doc_date) header.doc_date = todayIso(); // our own document: dated today unless a date is given
      const all: any = { ...header, doc_type: type, ref_no: refNo, pdf_file: pdfFile || null, created_by: c.user!.id };
      const ks = Object.keys(all);
      id = (await query(`INSERT INTO documents (${ks.join(", ")}) VALUES (${ks.map((_, i) => `$${i + 1}`).join(", ")}) RETURNING id`,
        Object.values(all)))[0].id;
    }
    for (let i = 0; i < lines.length; i++)
      await query(`INSERT INTO document_lines (document_id, line_no, product_id, party_part_no, description, hsn, qty, uom, rate, amount, gst_rate, parts)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`, [id, i + 1, ...lines[i]]);
    const parentId = (await query("SELECT parent_id FROM documents WHERE id = $1", [id]))[0]?.parent_id;
    if (parentId) await refreshStatus(query, parentId);
    return { id, ref_no: refNo, party: partyName, total: header.total_amount };
  });
  if (!did) await notify({ module: type, actor: c.user!.id, link: `#/d/${type}/${result.id}`,
    title: `${d.icon} New ${d.singular} ${result.ref_no}`,
    body: [result.party, result.total ? rupees(result.total) : "", `by ${c.user!.full_name}`].filter(Boolean).join(" · ") });
  const { party: _p, total: _t, ...out } = result;
  return json({ ...out, messages });
});

route("DELETE", "/api/d/:type/:id", async (c) => {
  docTypeOf(c.params.type);
  require(c, c.params.type, "edit");
  await q("DELETE FROM documents WHERE id = $1 AND doc_type = $2", [Number(c.params.id), c.params.type]);
  return json({ message: "Deleted." });
});

// Uploaded source files (PDF, photo, Excel): raw body upload, stored in Netlify Blobs
const FILE_TYPES: Record<string, string> = {
  pdf: "application/pdf", jpg: "image/jpeg", png: "image/png",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", xls: "application/vnd.ms-excel", csv: "text/csv",
};
const FILE_KEY = /^[0-9a-f-]{36}\.(pdf|jpg|png|xlsx|xls|csv)$/;
route("POST", "/api/pdf/:type", async (c) => {
  docTypeOf(c.params.type);
  require(c, c.params.type, "edit");
  const buf = await c.req.arrayBuffer();
  if (!buf.byteLength) fail(400, "Empty file");
  const ext = str(new URL(c.req.url).searchParams.get("ext")).toLowerCase() || "pdf";
  if (!FILE_TYPES[ext]) fail(400, "This file type is not supported.");
  const head = new Uint8Array(buf.slice(0, 8));
  const magic = new TextDecoder().decode(head.slice(0, 5));
  const okMagic = ext === "pdf" ? magic === "%PDF-" : ext === "jpg" ? head[0] === 0xff && head[1] === 0xd8
    : ext === "png" ? head[0] === 0x89 && magic.slice(1, 4) === "PNG" : ext === "xlsx" ? head[0] === 0x50 && head[1] === 0x4b
    : ext === "xls" ? head[0] === 0xd0 && head[1] === 0xcf : true;
  if (!okMagic) fail(400, `This is not a ${ext.toUpperCase()} file.`);
  const key = `${randomUUID()}.${ext}`;
  await pdfStore().set(key, buf, { metadata: { type: c.params.type, by: c.user!.id } });
  return json({ key }, 201);
});

route("GET", "/api/pdf/:type/:key", async (c) => {
  docTypeOf(c.params.type);
  require(c, c.params.type);
  if (!FILE_KEY.test(c.params.key)) fail(404, "Not found");
  const data = await pdfStore().get(c.params.key, { type: "arrayBuffer" });
  if (!data) fail(404, "Not found");
  const ext = c.params.key.split(".").pop()!;
  return new Response(data, { headers: { "content-type": FILE_TYPES[ext], "cache-control": "private, max-age=3600",
    ...(["xlsx", "xls", "csv"].includes(ext) ? { "content-disposition": `attachment; filename="source.${ext}"` } : {}) } });
});

// ---------------------------------------------------------------- admin
route("GET", "/api/users", async (c) => {
  require(c, "users");
  return json({ rows: await q("SELECT id, username, full_name, role, email, phone, active FROM users ORDER BY active DESC, role, username") });
});

async function saveUser(c: Ctx, uid: number | null) {
  require(c, "users", "edit");
  const b = c.body;
  const v = {
    username: str(b.username).toLowerCase(), full_name: str(b.full_name), role: str(b.role),
    email: str(b.email) || null, phone: str(b.phone) || null, active: b.active ? 1 : 0,
  };
  const pw = String(b.password || "");
  if (!/^[a-z0-9._-]{3,30}$/.test(v.username)) fail(400, "Username: 3-30 letters, numbers, dot, dash or underscore.");
  if (!v.full_name) fail(400, "Full name is required.");
  if (!ROLES.includes(v.role)) fail(400, "Pick a role.");
  if ((!uid || pw) && pw.length < 6) fail(400, "Password must be at least 6 characters.");
  if (await one("SELECT 1 FROM users WHERE username = $1 AND id <> $2", [v.username, uid || 0])) fail(400, "That username is taken.");
  if (uid === c.user!.id && (v.role !== "Admin" || !v.active)) fail(400, "You cannot remove your own Admin access.");
  if (uid) {
    await q("UPDATE users SET username=$1, full_name=$2, role=$3, email=$4, phone=$5, active=$6 WHERE id=$7",
      [v.username, v.full_name, v.role, v.email, v.phone, v.active, uid]);
    if (pw) await q("UPDATE users SET password_hash = $1 WHERE id = $2", [await bcrypt.hash(pw, 10), uid]);
    return json({ id: uid });
  }
  const row = await one("INSERT INTO users (username, full_name, role, email, phone, active, password_hash) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id",
    [v.username, v.full_name, v.role, v.email, v.phone, v.active, await bcrypt.hash(pw, 10)]);
  return json({ id: row.id }, 201);
}
route("POST", "/api/users", (c) => saveUser(c, null));
route("PUT", "/api/users/:id", (c) => saveUser(c, Number(c.params.id)));

route("GET", "/api/permissions", async (c) => {
  require(c, "users");
  return json({ rows: await q("SELECT role, module, level FROM role_permissions") });
});

route("PUT", "/api/permissions", async (c) => {
  require(c, "users", "edit");
  await tx(async (query) => {
    for (const [k, level] of Object.entries(c.body.perms || {})) {
      const [role, module] = k.split(":");
      if (role === "Admin" || !ROLES.includes(role) || !(module in MODULES) || !LEVELS.includes(level as string)) continue;
      await query("INSERT INTO role_permissions (role, module, level) VALUES ($1,$2,$3) ON CONFLICT (role, module) DO UPDATE SET level = EXCLUDED.level",
        [role, module, level]);
    }
  });
  return json({ ok: true });
});

const SETTING_KEYS = ["company_name", "company_gstin", "company_pan", "company_state", "company_gst_wef", "company_address",
  "company_email", "company_mobile", "company_tagline", "invoice_prefix", "invoice_terms", "quotation_terms", "po_terms", "bank_details", "invoice_declaration", "link_old_until"];
route("PUT", "/api/settings", async (c) => {
  if (c.user?.role !== "Admin") fail(403, "Only Admin can change company settings.");
  for (const k of SETTING_KEYS) {
    if (!(k in c.body)) continue;
    let v = str(c.body[k]);
    if (k === "company_gstin" || k === "company_pan") v = v.toUpperCase();
    await q("INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value", [k, v]);
  }
  return json({ ok: true });
});

// ---------------------------------------------------------------- sales invoices
const INV_COLS = `id, inv_no, to_char(inv_date, 'YYYY-MM-DD') AS inv_date, customer_id, customer_po_id, challan_id, po_no,
  to_char(po_date, 'YYYY-MM-DD') AS po_date, supplier_code, bill_to, ship_to, gstin, pan, tax_type, gst_rate,
  subtotal, cgst, sgst, igst, total, delivery_condition, payment_terms, packing, status, eway, segment, created_at`;
const round2 = (n: number) => Math.round(n * 100) / 100;

/** Financial year label: Apr 2026 - Mar 2027 -> "26". */
const fyOf = (iso: string) => { const [y, m] = iso.split("-").map(Number); return String((m >= 4 ? y : y - 1) % 100).padStart(2, "0"); };

async function nextInvoiceNo(query: any, isoDay: string) {
  const fy = fyOf(isoDay);
  const prefix = (await query("SELECT value FROM settings WHERE key = 'invoice_prefix'"))[0]?.value || "R";
  // Skip any number already on an invoice (e.g. after the series was set back), so no number is ever used twice.
  for (let i = 0; i < 500; i++) {
    const r = await query("INSERT INTO counters (name, value) VALUES ($1, 1) ON CONFLICT (name) DO UPDATE SET value = counters.value + 1 RETURNING value", [`invoice_${fy}`]);
    const no = `${prefix}/${fy}-${String(r[0].value).padStart(3, "0")}`;
    if (!(await query("SELECT 1 FROM invoices WHERE UPPER(inv_no) = UPPER($1)", [no])).length) return no;
  }
  const rows = await query("INSERT INTO counters (name, value) VALUES ($1, 1) ON CONFLICT (name) DO UPDATE SET value = counters.value + 1 RETURNING value", [`invoice_${fy}`]);
  return `${prefix}/${fy}-${String(rows[0].value).padStart(3, "0")}`;
}

route("GET", "/api/invoices", async (c) => {
  require(c, "sales_invoice");
  const qs = str(new URL(c.req.url).searchParams.get("q"));
  const params: unknown[] = [];
  let sql = `SELECT i.id, i.inv_no, to_char(i.inv_date, 'YYYY-MM-DD') AS inv_date, COALESCE(NULLIF(i.po_no, ''), so.doc_no) AS po_no,
      to_char(COALESCE(i.po_date, so.doc_date), 'YYYY-MM-DD') AS po_date, so.ref_no AS so_ref, i.gstin,
      i.subtotal, i.cgst, i.sgst, i.igst, i.total, i.status, i.segment,
      COALESCE(NULLIF(cu.name, ''), NULLIF(SPLIT_PART(COALESCE(i.bill_to, ''), E'\n', 1), ''), '') AS customer
    FROM invoices i LEFT JOIN customers cu ON cu.id = i.customer_id
      LEFT JOIN documents so ON so.id = i.customer_po_id AND so.doc_type = 'customer_po' WHERE TRUE`;
  if (qs) { params.push(`%${qs}%`); sql += " AND (i.inv_no ILIKE $1 OR i.po_no ILIKE $1 OR cu.name ILIKE $1)"; }
  const seg = str(new URL(c.req.url).searchParams.get("segment"));
  if (seg) { params.push(segmentOf(seg)); sql += ` AND i.segment = $${params.length}`; }
  const range = periodRange(new URL(c.req.url));
  if (range.from) { params.push(range.from); sql += ` AND i.inv_date >= $${params.length}`; }
  if (range.to) { params.push(range.to); sql += ` AND i.inv_date <= $${params.length}`; }
  const rows = await q(sql + " ORDER BY i.id DESC", params);
  if (c.perms.accounts !== "none") {
    const st = Object.fromEntries((await billStatus("in")).rows.map((r) => [r.id, r]));
    for (const r of rows) if (st[r.id]) { r.pay_status = st[r.id].pay_status; r.balance = st[r.id].balance; }
  }
  return json({ rows });
});

route("GET", "/api/invoices/lines", async (c) => {
  require(c, "sales_invoice");
  const ids = str(new URL(c.req.url).searchParams.get("ids")).split(",").map(Number).filter((n) => Number.isInteger(n) && n > 0).slice(0, 5000);
  if (!ids.length) return json({ rows: [] });
  return json({ rows: await q(`SELECT i.inv_no, to_char(i.inv_date, 'YYYY-MM-DD') AS inv_date, COALESCE(NULLIF(cu.name, ''), SPLIT_PART(COALESCE(i.bill_to, ''), E'\n', 1)) AS customer, l.line_no, l.material_code, l.part_no,
      l.description, l.hsn, l.qty, l.uom, l.rate, l.disc, l.amount, COALESCE(l.gst_rate, i.gst_rate) AS gst_rate
    FROM invoice_lines l JOIN invoices i ON i.id = l.invoice_id LEFT JOIN customers cu ON cu.id = i.customer_id
    WHERE i.id = ANY($1) ORDER BY i.inv_date, i.id, l.line_no`, [ids]) });
});

// Excel / CSV downloads: the browser sends the finished file once and opens it from a normal link,
// which works in the installed phone app as well as in a browser.
route("POST", "/api/download", async (c) => {
  if (!c.user) fail(401, "Please log in.");
  const fmt = c.body.fmt === "csv" ? "csv" : "xlsx";
  const data = str(c.body.data);
  if (!data || data.length > 8_000_000) fail(400, "File too big to download.");
  const name = (str(c.body.name) || `export.${fmt}`).replace(/[\\/:*?"<>|\r\n]+/g, " ").slice(0, 120);
  const key = `dl-${randomUUID()}.${fmt}`;
  await pdfStore().set(key, Buffer.from(data, "base64"), { metadata: { by: c.user!.id, name } });
  return json({ url: `/api/download/${key}` });
});
route("GET", "/api/download/:key", async (c) => {
  if (!c.user) fail(401, "Please log in.");
  if (!/^dl-[0-9a-f-]{36}\.(xlsx|csv)$/.test(c.params.key)) fail(404, "Not found");
  const r = await pdfStore().getWithMetadata(c.params.key, { type: "arrayBuffer" });
  if (!r || r.metadata?.by !== c.user!.id) fail(404, "This download has expired. Press the download button again.");
  const ext = c.params.key.split(".").pop()!;
  const name = String(r.metadata?.name || `export.${ext}`);
  return new Response(r.data, { headers: {
    "content-type": ext === "csv" ? "text/csv; charset=utf-8" : FILE_TYPES.xlsx,
    "content-disposition": `attachment; filename="${name.replace(/[^\x20-\x7e]/g, "_").replace(/"/g, "")}"; filename*=UTF-8''${encodeURIComponent(name)}`,
    "cache-control": "private, no-store" } });
});

route("GET", "/api/invoices/options", async (c) => {
  require(c, "sales_invoice");
  const customers = await q("SELECT * FROM customers WHERE active = 1 ORDER BY name");
  const products = await q("SELECT id, code, name, customer_part_no, drawing_no, uom, hsn, sale_rate, gst_rate FROM products WHERE active = 1 AND sellable = 1 ORDER BY code");
  const pos = await q("SELECT id, ref_no, doc_no, to_char(doc_date, 'YYYY-MM-DD') AS doc_date, party_id, party_name, status FROM documents WHERE doc_type = 'customer_po' AND status NOT IN ('Completed', 'Cancelled') ORDER BY id DESC LIMIT 300");
  return json({ customers, products, pos });
});

route("GET", "/api/invoices/from-doc/:id", async (c) => {
  require(c, "sales_invoice", "edit");
  const src = await one(`SELECT ${DOC_COLS} FROM documents WHERE id = $1 AND doc_type IN ('customer_po', 'delivery_challan')`, [Number(c.params.id)]);
  if (!src) fail(404, "Not found");
  const po = src.doc_type === "customer_po" ? src
    : src.parent_id ? await one(`SELECT ${DOC_COLS} FROM documents WHERE id = $1 AND doc_type = 'customer_po'`, [src.parent_id]) : null;
  const prog = (await progressOf(q, src.id))!;
  const ids = prog.lines.map((l: any) => l.product_id).filter(Boolean);
  const prods = ids.length ? await q("SELECT id, drawing_no, customer_part_no, code AS item_code, gst_rate FROM products WHERE id = ANY($1)", [ids]) : [];
  const pmap = Object.fromEntries(prods.map((p) => [p.id, p]));
  const lines = prog.lines.filter((l: any) => l.pending > 0).map((l: any) => ({ ...l, ...(pmap[l.product_id] || {}), gst_rate: l.gst_rate ?? pmap[l.product_id]?.gst_rate ?? null, qty: l.pending }));
  if (!lines.length) fail(400, "Everything on this document has already been invoiced.");
  return json({ segment: src.segment || po?.segment || "Regular", po: po || { ...src, doc_no: "", doc_date: null, id: null }, lines, challan: src.doc_type === "delivery_challan" ? { id: src.id, ref_no: src.ref_no } : null, party_id: src.party_id });
});

route("GET", "/api/invoices/from-po/:id", async (c) => {
  require(c, "sales_invoice", "edit");
  const po = await one(`SELECT ${DOC_COLS} FROM documents WHERE id = $1 AND doc_type = 'customer_po'`, [Number(c.params.id)]);
  if (!po) fail(404, "PO not found");
  const lines = await q(`SELECT l.*, p.drawing_no, p.customer_part_no, p.code AS item_code, p.gst_rate FROM document_lines l
    LEFT JOIN products p ON p.id = l.product_id WHERE l.document_id = $1 ORDER BY l.line_no`, [po.id]);
  return json({ po, lines });
});

route("GET", "/api/invoices/:id", async (c) => {
  require(c, "sales_invoice");
  const inv = await one(`SELECT ${INV_COLS} FROM invoices WHERE id = $1`, [Number(c.params.id)]);
  if (!inv) fail(404, "Not found");
  const lines = await q("SELECT * FROM invoice_lines WHERE invoice_id = $1 ORDER BY line_no", [inv.id]);
  return json({ inv, lines });
});

route("POST", "/api/invoices/save", async (c) => {
  require(c, "sales_invoice", "edit");
  const b = c.body;
  const id = num(b.id);
  const invDate = isoDate(b.inv_date) || fail(400, "Invoice date is required.");
  const customerId = num(b.customer_id) || fail(400, "Pick the customer.");
  const cust = await one("SELECT * FROM customers WHERE id = $1", [customerId]);
  if (!cust) fail(400, "Customer not found.");
  const lines: any[] = [];
  for (const l of (Array.isArray(b.lines) ? b.lines : []).slice(0, 200)) {
    const qty = num(l.qty), rate = num(l.rate), disc = num(l.disc) || 0;
    if (!str(l.description) && !qty) continue;
    if (!qty || rate === null) fail(400, `Line "${str(l.description) || "?"}": quantity and rate are needed.`);
    if (!num(l.product_id)) fail(400, `Line "${str(l.description) || "?"}": pick the item, so stock goes down for it. For charges like packing or freight, pick a Service (SV) item; add one in Products if it is not there yet.`);
    const amount = round2(qty! * rate! * (1 - disc / 100));
    let lineRate = num(l.gst_rate) ?? num(b.gst_rate);
    if (lineRate === null && num(l.product_id)) lineRate = num((await one("SELECT gst_rate FROM products WHERE id = $1", [num(l.product_id)]))?.gst_rate);
    if (lineRate !== null && (lineRate < 0 || lineRate > 100)) fail(400, `Line "${str(l.description)}": GST % must be between 0 and 100.`);
    lines.push([num(l.product_id), str(l.material_code), str(l.part_no), str(l.description), str(l.hsn), str(l.uom).toUpperCase(), qty, rate, disc, amount, lineRate ?? 18]);
  }
  if (!lines.length) fail(400, "Add at least one item.");
  const settingsNow = Object.fromEntries((await q("SELECT key, value FROM settings WHERE key IN ('company_gstin', 'company_state')")).map((r: any) => [r.key, r.value]));
  const taxType = b.tax_type === "CGST_SGST" || b.tax_type === "IGST" ? b.tax_type : gstTaxType(settingsNow, str(b.gstin) || cust.gstin, cust.state);
  const g = gstTotals(lines.map((l) => ({ amount: l[9], gst_rate: l[10] })), taxType);
  const gstRate = g.rates.length === 1 ? g.rates[0] : Math.max(18, ...g.rates); // one rate for the header; lines keep their own
  const subtotal = g.taxable, igst = g.igst, cgst = g.cgst, sgst = g.sgst;
  const total = g.total;
  const packing = (Array.isArray(b.packing) ? b.packing : []).slice(0, 200)
    .map((p: any) => ({ line: num(p.line), qty: num(p.qty) })).filter((p: any) => p.line && p.qty);
  if (num(b.customer_po_id)) {
    const so = await one("SELECT ref_no, doc_no FROM documents WHERE id = $1 AND doc_type = 'customer_po'", [num(b.customer_po_id)]);
    if (so && !samePoNo(b.po_no, so.doc_no))
      fail(400, `PO Number ${str(b.po_no)} does not match sales order ${so.ref_no} (customer PO ${so.doc_no}). Correct the PO Number, or make the invoice without that sales order.`);
  }
  // Before saving: stock that would go below zero, and goods already sent on a challan that this invoice does not pick.
  const status = ["Issued", "Cancelled"].includes(b.status) ? b.status : "Issued";
  if (status !== "Cancelled" && !num(b.challan_id)) {
    const need = new Map<number, number>(), back = new Map<number, number>();
    for (const l of lines) if (l[0]) need.set(l[0], (need.get(l[0]) || 0) + Number(l[6]));
    if (id) for (const o of await q(`SELECT l.product_id, l.qty FROM invoice_lines l JOIN invoices i ON i.id = l.invoice_id
        WHERE i.id = $1 AND i.status <> 'Cancelled' AND i.challan_id IS NULL AND l.product_id IS NOT NULL`, [id]))
      back.set(o.product_id, (back.get(o.product_id) || 0) + Number(o.qty));
    const warnings = await shortWarnings(q, need, back, "this invoice dispatches");
    const open = await q(`SELECT d.id, d.ref_no, to_char(d.doc_date, 'DD/MM/YYYY') AS day, string_agg(p.code || ' x ' || l.qty, ', ' ORDER BY l.line_no) AS items
      FROM documents d JOIN document_lines l ON l.document_id = d.id JOIN products p ON p.id = l.product_id
      WHERE d.doc_type = 'delivery_challan' AND d.status = 'Open' AND d.party_id = $1 AND l.product_id = ANY($2)
        AND NOT EXISTS (SELECT 1 FROM invoices i WHERE i.challan_id = d.id AND i.status <> 'Cancelled' AND i.id <> $3)
      GROUP BY d.id ORDER BY d.doc_date, d.id`, [customerId, [...need.keys()], id || 0]);
    for (const dc of open)
      warnings.push(`Delivery challan ${dc.ref_no} (${dc.day}) already sent ${dc.items} to this customer and is not invoiced yet. If this invoice is for those goods, open that challan and press Make Invoice instead, or stock goes down twice.`);
    confirmWarnings(c, warnings);
  }
  const header: any = {
    inv_date: invDate, customer_id: customerId, customer_po_id: num(b.customer_po_id), po_no: str(b.po_no) || null,
    po_date: isoDate(b.po_date), supplier_code: str(b.supplier_code) || null, bill_to: str(b.bill_to), ship_to: str(b.ship_to),
    gstin: str(b.gstin).toUpperCase() || cust.gstin, pan: str(b.pan).toUpperCase() || cust.pan, tax_type: taxType, gst_rate: gstRate,
    subtotal, cgst, sgst, igst, total, delivery_condition: str(b.delivery_condition), payment_terms: str(b.payment_terms),
    packing: JSON.stringify(packing), status,
    challan_id: num(b.challan_id), segment: segmentOf(b.segment),
  };
  const res = await tx(async (query) => {
    let invId = id, invNo: string;
    if (id) {
      const ex = (await query("SELECT inv_no FROM invoices WHERE id = $1", [id]))[0] || fail(404, "Not found");
      invNo = ex.inv_no;
      const ks = Object.keys(header);
      await query(`UPDATE invoices SET ${ks.map((k, i) => `${k} = $${i + 1}`).join(", ")} WHERE id = $${ks.length + 1}`, [...Object.values(header), id]);
      await query("DELETE FROM invoice_lines WHERE invoice_id = $1", [id]);
    } else {
      invNo = await nextInvoiceNo(query, invDate);
      const all = { ...header, inv_no: invNo, created_by: c.user!.id };
      const ks = Object.keys(all);
      invId = (await query(`INSERT INTO invoices (${ks.join(", ")}) VALUES (${ks.map((_, i) => `$${i + 1}`).join(", ")}) RETURNING id`, Object.values(all)))[0].id;
    }
    for (let i = 0; i < lines.length; i++)
      await query(`INSERT INTO invoice_lines (invoice_id, line_no, product_id, material_code, part_no, description, hsn, uom, qty, rate, disc, amount, gst_rate)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`, [invId, i + 1, ...lines[i]]);
    if (header.customer_po_id && ["Open", "Partly Dispatched", "Completed"].includes(b.po_status))
      await query("UPDATE documents SET status = $1 WHERE id = $2 AND doc_type = 'customer_po'", [b.po_status, header.customer_po_id]);
    else if (header.customer_po_id) await refreshStatus(query, header.customer_po_id);
    if (header.challan_id) await refreshStatus(query, header.challan_id);
    return { id: invId, inv_no: invNo };
  });
  if (!id) await notify({ module: "sales_invoice", actor: c.user!.id, link: `#/invoices/${res.id}`,
    title: `🧾 New Sales Invoice ${res.inv_no}`, body: `${cust.name} · ${rupees(total)} · by ${c.user!.full_name}` });
  return json(res);
});

route("DELETE", "/api/invoices/:id", async (c) => {
  if (c.user?.role !== "Admin") fail(403, "Only Admin can delete an invoice. Others can mark it Cancelled.");
  const inv = await one("SELECT id, inv_no, customer_po_id, challan_id FROM invoices WHERE id = $1", [Number(c.params.id)]);
  if (!inv) fail(404, "Not found");
  let reuse = "";
  await tx(async (query) => {
    await query("DELETE FROM invoices WHERE id = $1", [inv.id]);
    // Deleting the latest invoice gives its number back, so the series stays without gaps.
    const m = String(inv.inv_no).match(/^(.*)\/(\d{2})-(\d+)$/);
    if (m) {
      const counter = `invoice_${m[2]}`;
      const cur = (await query("SELECT value FROM counters WHERE name = $1 FOR UPDATE", [counter]))[0]?.value;
      if (Number(cur) === Number(m[3])) {
        const rows = await query("SELECT inv_no FROM invoices WHERE inv_no LIKE $1", [`%/${m[2]}-%`]);
        const top = Math.max(0, ...rows.map((r: any) => Number(String(r.inv_no).match(/-(\d+)$/)?.[1] || 0)));
        await query("UPDATE counters SET value = $1 WHERE name = $2", [top, counter]);
        reuse = ` The next invoice will be ${m[1]}/${m[2]}-${String(top + 1).padStart(3, "0")}.`;
      }
    }
    if (inv.customer_po_id) await refreshStatus(query, inv.customer_po_id);
    if (inv.challan_id) await refreshStatus(query, inv.challan_id);
  });
  return json({ message: "Invoice deleted." + reuse });
});

route("GET", "/api/invoice-next", async (c) => {
  require(c, "sales_invoice");
  const day = isoDate(new URL(c.req.url).searchParams.get("date")) || new Date().toISOString().slice(0, 10);
  const fy = fyOf(day);
  const prefix = (await one("SELECT value FROM settings WHERE key = 'invoice_prefix'"))?.value || "R";
  const cur = Number((await one("SELECT value FROM counters WHERE name = $1", [`invoice_${fy}`]))?.value || 0);
  return json({ inv_no: `${prefix}/${fy}-${String(cur + 1).padStart(3, "0")}` });
});

route("GET", "/api/invoice-counter", async (c) => {
  if (!c.user) fail(401, "Please log in.");
  return json({ rows: await q("SELECT name, value FROM counters WHERE name LIKE 'invoice_%' ORDER BY name") });
});

route("PUT", "/api/invoice-counter", async (c) => {
  if (c.user?.role !== "Admin") fail(403, "Only Admin can change the invoice number series.");
  const fy = String(c.body.fy || "").padStart(2, "0");
  const last = num(c.body.last);
  if (!/^\d{2}$/.test(fy) || last === null || last < 0) fail(400, "Give the year (e.g. 26) and the last number used.");
  await q("INSERT INTO counters (name, value) VALUES ($1, $2) ON CONFLICT (name) DO UPDATE SET value = EXCLUDED.value", [`invoice_${fy}`, last]);
  return json({ ok: true });
});

// ---------------------------------------------------------------- linked documents
const lineKey = (l: any) => (l.product_id ? `p${l.product_id}` : `d${str(l.description).toLowerCase()}`);

/** Ordered vs done per line of a sales order / purchase order / challan / GRN. */
async function progressOf(query: any, docId: number) {
  const doc = (await query("SELECT id, doc_type FROM documents WHERE id = $1", [docId]))[0];
  if (!doc) return null;
  const lines = await query("SELECT * FROM document_lines WHERE document_id = $1 ORDER BY line_no", [docId]);
  let done: any[] = [];
  if (doc.doc_type === "customer_po") {
    done = await query(`SELECT l.product_id, l.description, l.qty FROM document_lines l JOIN documents d ON d.id = l.document_id
        WHERE d.parent_id = $1 AND d.doc_type = 'delivery_challan' AND d.status <> 'Cancelled'
      UNION ALL SELECT l.product_id, l.description, l.qty FROM invoice_lines l JOIN invoices i ON i.id = l.invoice_id
        WHERE i.customer_po_id = $1 AND i.challan_id IS NULL AND i.status <> 'Cancelled'`, [docId]);
  } else if (doc.doc_type === "purchase_order") {
    done = await query(`SELECT l.product_id, l.description, l.qty FROM document_lines l JOIN documents d ON d.id = l.document_id
      WHERE d.parent_id = $1 AND d.doc_type IN ('grn', 'vendor_invoice') AND d.status <> 'Cancelled'`, [docId]);
  } else if (doc.doc_type === "delivery_challan") {
    done = await query(`SELECT l.product_id, l.description, l.qty FROM invoice_lines l JOIN invoices i ON i.id = l.invoice_id
      WHERE i.challan_id = $1 AND i.status <> 'Cancelled'`, [docId]);
  } else if (doc.doc_type === "grn" || doc.doc_type === "quotation") {
    done = await query(`SELECT l.product_id, l.description, l.qty FROM document_lines l JOIN documents d ON d.id = l.document_id
      WHERE d.parent_id = $1 AND d.status <> 'Cancelled'`, [docId]);
  }
  const used: Record<string, number> = {};
  for (const r of done) used[lineKey(r)] = (used[lineKey(r)] || 0) + Number(r.qty || 0);
  const out = lines.map((l: any) => {
    const k = lineKey(l), take = Math.min(Number(l.qty || 0), Math.max(0, used[k] || 0));
    used[k] = (used[k] || 0) - take;
    return { ...l, done: take, pending: Math.round((Number(l.qty || 0) - take) * 1000) / 1000 };
  });
  return { doc, lines: out, anyDone: done.length > 0, allDone: out.every((l: any) => l.pending <= 0) };
}

/** Move a document's status forward after something was made from it. */
async function refreshStatus(query: any, docId: number) {
  const p = await progressOf(query, docId);
  if (!p) return;
  const cur = (await query("SELECT status FROM documents WHERE id = $1", [docId]))[0]?.status;
  if (cur === "Cancelled") return;
  const next: Record<string, string> = {
    quotation: p.anyDone ? "Accepted" : cur,
    customer_po: p.allDone ? "Completed" : p.anyDone ? "Partly Dispatched" : "Open",
    purchase_order: p.allDone ? "Received" : p.anyDone ? "Partly Received" : "Open",
    delivery_challan: p.allDone ? "Invoiced" : "Open",
    grn: p.anyDone ? "Billed" : "Received",
  };
  const st = next[p.doc.doc_type];
  if (st && st !== cur && !(p.doc.doc_type === "quotation" && cur === "Lost"))
    await query("UPDATE documents SET status = $1 WHERE id = $2", [st, docId]);
}

/** Customer PO numbers match: same letters and digits (spaces, "/" and "-" ignored); an amendment suffix like "/0" or "-A1" is allowed. */
function samePoNo(a: unknown, b: unknown) {
  const n = (v: unknown) => str(v).toUpperCase().replace(/[^A-Z0-9]/g, "");
  const x = n(a), y = n(b);
  if (!x || !y) return true; // nothing to compare
  if (x === y) return true;
  const [s1, l1] = x.length < y.length ? [x, y] : [y, x];
  return s1.length >= 6 && l1.startsWith(s1) && l1.length - s1.length <= 3;
}

// ---------------------------------------------------------------- linking earlier documents
// For a setup period (until the date in Company Settings), any document or invoice can be tied
// to the earlier document it came from, so old entries join the same chain as new ones.
const LINK_PARENTS: Record<string, string[]> = {
  customer_po: ["quotation"], delivery_challan: ["customer_po"], grn: ["purchase_order"],
  vendor_invoice: ["purchase_order", "grn"], invoice: ["delivery_challan", "customer_po"],
};
async function linkingUntil() {
  const v = str((await one("SELECT value FROM settings WHERE key = 'link_old_until'"))?.value);
  return { until: v || null, open: !!v && v >= todayIso() };
}
async function linkSubject(c: any) {
  const id = Number(c.params.id);
  if (c.params.kind === "invoice") {
    require(c, "sales_invoice");
    const inv = await one("SELECT id, customer_id, customer_po_id, challan_id, po_no FROM invoices WHERE id = $1", [id]);
    if (!inv) fail(404, "Not found");
    const cu = await one("SELECT name FROM customers WHERE id = $1", [inv.customer_id]);
    return { type: "invoice", perm: "sales_invoice", id, partyId: inv.customer_id, partyName: cu?.name || "", current: inv.challan_id || inv.customer_po_id || null, poNo: inv.po_no || "" };
  }
  const d = await one("SELECT id, doc_type, party_id, party_name, parent_id FROM documents WHERE id = $1", [id]);
  if (!d) fail(404, "Not found");
  require(c, d.doc_type);
  return { type: d.doc_type, perm: d.doc_type, id, partyId: d.party_id, partyName: d.party_name || "", current: d.parent_id || null };
}
const linkCandidates = async (s: any) => (await q(`SELECT d.id, d.doc_type, d.ref_no, d.doc_no, to_char(d.doc_date, 'YYYY-MM-DD') AS doc_date, d.status, d.total_amount,
      CASE WHEN d.doc_type = 'customer_po' THEN d.doc_no ELSE (SELECT doc_no FROM documents s WHERE s.id = d.parent_id AND s.doc_type = 'customer_po') END AS cust_po
    FROM documents d WHERE doc_type = ANY($1) AND id <> $2
      AND (($3::int IS NOT NULL AND party_id = $3) OR (LOWER(COALESCE(party_name, '')) = LOWER($4) AND $4 <> ''))
    ORDER BY doc_date DESC NULLS LAST, id DESC LIMIT 300`, [LINK_PARENTS[s.type] || [], s.type === "invoice" ? 0 : s.id, s.partyId || null, s.partyName]))
  // a sales invoice links only to the sales order (or its challan) with the same customer PO number
  .filter((r: any) => s.type !== "invoice" || !s.poNo || samePoNo(s.poNo, r.cust_po));

route("GET", "/api/link-old/:kind/:id", async (c) => {
  const s = await linkSubject(c);
  const w = await linkingUntil();
  if (!LINK_PARENTS[s.type]) return json({ ...w, types: [], candidates: [], current: s.current });
  const cur = s.current ? await one("SELECT id, doc_type, ref_no FROM documents WHERE id = $1", [s.current]) : null;
  return json({ ...w, types: LINK_PARENTS[s.type], current: s.current, current_doc: cur, candidates: w.open ? await linkCandidates(s) : [] });
});

route("POST", "/api/link-old/:kind/:id", async (c) => {
  const s = await linkSubject(c);
  require(c, s.perm, "edit");
  const w = await linkingUntil();
  const pid = num(c.body.parent_id);
  // Unlinking a mistake is always allowed; new links only during the setup period.
  if (pid && !w.open) fail(403, "Linking earlier documents is switched off. Admin can turn it on in Company Settings.");
  let parent: any = null;
  if (pid) {
    parent = (await linkCandidates(s)).find((r: any) => r.id === pid);
    if (!parent) fail(400, "That document can't be linked here: it must be an earlier document of the same party.");
  }
  const old = s.current;
  await tx(async (query) => {
    if (s.type === "invoice") {
      const challan = parent?.doc_type === "delivery_challan" ? parent : null;
      const soId = challan ? (await query("SELECT parent_id FROM documents WHERE id = $1", [challan.id]))[0]?.parent_id || null : parent?.id || null;
      await query("UPDATE invoices SET challan_id = $1, customer_po_id = $2 WHERE id = $3", [challan?.id || null, soId, s.id]);
      if (soId) {
        const so = (await query("SELECT doc_no, doc_date FROM documents WHERE id = $1", [soId]))[0];
        await query("UPDATE invoices SET po_no = COALESCE(NULLIF(po_no, ''), $1), po_date = COALESCE(po_date, $2) WHERE id = $3", [so?.doc_no || null, so?.doc_date || null, s.id]);
      }
      for (const d of [old, challan?.id, soId]) if (d) await refreshStatus(query, d);
      if (old) { const op = (await query("SELECT parent_id FROM documents WHERE id = $1", [old]))[0]?.parent_id; if (op) await refreshStatus(query, op); }
    } else {
      await query("UPDATE documents SET parent_id = $1 WHERE id = $2", [parent?.id || null, s.id]);
      for (const d of [old, parent?.id]) if (d) await refreshStatus(query, d);
    }
  });
  return json({ ok: true, message: parent ? `Linked to ${parent.ref_no}.` : "Link removed." });
});

/** New document pre-filled from another one, with only the quantity still pending. */
route("GET", "/api/convert/:id/:target", async (c) => {
  const target = c.params.target;
  const td = docTypeOf(target);
  require(c, target, "edit");
  const src = await one(`SELECT ${DOC_COLS} FROM documents WHERE id = $1`, [Number(c.params.id)]);
  if (!src) fail(404, "Not found");
  if (!((CONVERT as any)[src.doc_type] || []).includes(target)) fail(400, "These documents cannot be converted.");
  const prog = (await progressOf(q, src.id))!;
  const fromOwn = (DOC_TYPES as any)[src.doc_type].own;
  const lines = prog.lines.filter((l: any) => l.pending > 0).map((l: any) => ({
    product_id: l.product_id, party_part_no: l.party_part_no, description: l.description, hsn: l.hsn, uom: l.uom,
    qty: l.pending, rate: l.rate, amount: l.rate !== null ? Math.round(l.pending * l.rate * 100) / 100 : null,
  }));
  if (!lines.length) fail(400, "Everything on this document has already been done.");
  const flag = td.productFlag === "purchasable" ? "purchasable" : "sellable";
  for (const l of lines as any[]) {
    if (l.product_id) continue;
    const part = str(l.party_part_no).replace(/\s+/g, "").toUpperCase(), desc = str(l.description);
    const hit = (part && await one(`SELECT id FROM products WHERE active = 1 AND ${flag} = 1 AND (upper(regexp_replace(COALESCE(customer_part_no, ''), '\\s', '', 'g')) = $1
        OR upper(regexp_replace(COALESCE(drawing_no, ''), '\\s', '', 'g')) = $1) ORDER BY id LIMIT 1`, [part]))
      || (desc && await one(`SELECT id FROM products WHERE active = 1 AND ${flag} = 1 AND lower(trim(name)) = lower($1) ORDER BY id LIMIT 1`, [desc]));
    if (hit) l.product_id = hit.id; else l.create_product = true;
  }
  const sub = lines.reduce((t: number, l: any) => t + (l.amount || 0), 0);
  const ratio = Number(src.subtotal) ? Number(src.total_amount || 0) / Number(src.subtotal) : 1.18;
  const doc: any = {
    party_id: src.party_id, party_name: src.party_name, party_gstin: src.party_gstin, doc_date: todayIso(), parent_id: src.id,
    status: td.statuses[0], total_amount: target === "vendor_invoice" ? null : Math.round(sub * (ratio || 1) * 100) / 100,
    doc_no: target === "customer_po" ? "" : target === "vendor_invoice" ? "" : null,
    notes: `From ${(DOC_TYPES as any)[src.doc_type].singular} ${src.ref_no}${!fromOwn && src.doc_no ? ` (${src.doc_no})` : ""}`,
    delivery_days: src.delivery_days ?? null,
    delivery_date: src.delivery_days != null ? addDays(todayIso(), src.delivery_days) : src.delivery_date, segment: src.segment || "Regular",
  };
  return json({ doc, lines, source: { type: src.doc_type, id: src.id, ref_no: src.ref_no } });
});

/** The whole chain a document or invoice belongs to, plus pending quantities. */
route("GET", "/api/links/:kind/:id", async (c) => {
  if (!c.user) fail(401, "Please log in.");
  const id = Number(c.params.id);
  const docIds = new Set<number>();
  const invIds = new Set<number>();
  let start: number | null = null;
  if (c.params.kind === "invoice") {
    const inv = await one("SELECT id, customer_po_id, challan_id FROM invoices WHERE id = $1", [id]);
    if (!inv) fail(404, "Not found");
    invIds.add(inv.id);
    start = inv.challan_id || inv.customer_po_id;
  } else start = id;
  // walk up to the first document, then collect everything below it
  let root = start;
  for (let i = 0; root && i < 10; i++) {
    const r = await one("SELECT parent_id FROM documents WHERE id = $1", [root]);
    if (!r?.parent_id) break;
    root = r.parent_id;
  }
  if (root) {
    let frontier = [root];
    docIds.add(root);
    for (let i = 0; frontier.length && i < 10; i++) {
      const kids = await q("SELECT id FROM documents WHERE parent_id = ANY($1)", [frontier]);
      frontier = kids.map((k) => k.id).filter((k) => !docIds.has(k));
      frontier.forEach((k) => docIds.add(k));
    }
    for (const r of await q("SELECT id FROM invoices WHERE customer_po_id = ANY($1) OR challan_id = ANY($1)", [[...docIds]])) invIds.add(r.id);
  }
  const docs = docIds.size ? await q(`SELECT id, doc_type, ref_no, doc_no, to_char(doc_date, 'YYYY-MM-DD') AS day, status, total_amount AS amount, parent_id
    FROM documents WHERE id = ANY($1)`, [[...docIds]]) : [];
  const invs = invIds.size ? await q(`SELECT id, inv_no, to_char(inv_date, 'YYYY-MM-DD') AS day, status, total AS amount, customer_id, customer_po_id, challan_id FROM invoices WHERE id = ANY($1)`, [[...invIds]]) : [];
  const canEdit = (t: string) => c.perms[t] === "edit";
  const order = ["quotation", "customer_po", "purchase_order", "delivery_challan", "grn", "vendor_invoice"];
  const items = [
    ...docs.filter((d) => c.perms[d.doc_type] && c.perms[d.doc_type] !== "none").map((d) => ({
      type: d.doc_type, label: (DOC_TYPES as any)[d.doc_type].singular, ref: d.ref_no, no: d.doc_no !== d.ref_no ? d.doc_no : "",
      day: d.day, status: d.status, amount: d.amount, href: `#/d/${d.doc_type}/${d.id}`, current: c.params.kind === "doc" && d.id === id, rank: order.indexOf(d.doc_type),
      unlink: d.parent_id && canEdit(d.doc_type) ? `doc/${d.id}` : null,
    })),
    ...(c.perms.sales_invoice !== "none" ? invs : []).map((v) => ({
      type: "invoice", label: "Sales Invoice", ref: v.inv_no, no: "", day: v.day, status: v.status, amount: v.amount,
      href: `#/invoices/${v.id}`, current: c.params.kind === "invoice" && v.id === id, rank: 9,
      unlink: (v.customer_po_id || v.challan_id) && canEdit("sales_invoice") ? `invoice/${v.id}` : null,
    })),
  ].sort((a, b) => a.rank - b.rank || String(a.day).localeCompare(String(b.day)));
  let progress = null;
  if (c.params.kind === "doc") {
    const p = await progressOf(q, id);
    if (p && ["customer_po", "purchase_order", "delivery_challan", "grn"].includes(p.doc.doc_type))
      progress = p.lines.map((l: any) => ({ description: l.description, uom: l.uom, qty: l.qty, done: l.done, pending: l.pending }));
  }
  return json({ items, progress });
});

// ---------------------------------------------------------------- stock
// Balance = manual entries + vendor invoice receipts - sales invoice dispatches.
// Return = goods a customer sent back (into stock); Scrap = rejected / damaged stock written off.
const STOCK_KINDS: Record<string, number> = { Opening: 1, Production: 1, Issue: -1, Adjustment: 0, Return: 1, Scrap: -1 };
const STOCK_SUM = `SELECT product_id, SUM(qty) FILTER (WHERE grp = 'manual') AS manual, SUM(qty) FILTER (WHERE grp = 'in') AS received,
  -SUM(qty) FILTER (WHERE grp = 'out') AS dispatched, SUM(qty) AS balance FROM stock_flow GROUP BY product_id`;

/** Stock now of the given items. */
async function stockOf(query: any, ids: number[]) {
  const m = new Map<number, { code: string; name: string; uom: string; category: string; balance: number }>();
  if (!ids.length) return m;
  for (const r of await query(`SELECT p.id, p.code, p.name, p.uom, p.category, COALESCE(f.balance, 0) AS balance FROM products p
      LEFT JOIN (${STOCK_SUM}) f ON f.product_id = p.id WHERE p.id = ANY($1)`, [ids]))
    m.set(Number(r.id), { ...r, balance: Number(r.balance) });
  return m;
}
const fmtQty = (n: number) => (Math.round(n * 1000) / 1000).toLocaleString("en-IN");
/** One warning per item that would go below zero. need: item -> qty taken out; back: qty this same document already took out (when editing it). */
async function shortWarnings(query: any, need: Map<number, number>, back: Map<number, number>, what: string, subHint = false) {
  const st = await stockOf(query, [...need.keys()]);
  const out: string[] = [];
  for (const [id, n] of need) {
    const s = st.get(id);
    if (!s || s.category === "SV") continue; // services are never held in stock
    const have = s.balance + (back.get(id) || 0);
    if (n > have + 1e-9)
      out.push(`${s.code} ${s.name}: ${what} ${fmtQty(n)} ${s.uom || ""}, but only ${fmtQty(Math.max(0, have))} in stock, so stock would go to ${fmtQty(have - n)}.`
        + (subHint && s.category === "SA" ? " Log the sub-assembly as made first." : ""));
  }
  return out;
}

route("GET", "/api/stock", async (c) => {
  require(c, "stock");
  const sp = new URL(c.req.url).searchParams;
  const qs = str(sp.get("q")), cat = str(sp.get("cat"));
  const params: unknown[] = [];
  let where = "p.active = 1 AND p.category <> 'SV'"; // services are bought and sold but never held in stock
  if (qs) { params.push(`%${qs}%`); where += ` AND (p.code ILIKE $${params.length} OR p.name ILIKE $${params.length} OR p.customer_part_no ILIKE $${params.length} OR p.drawing_no ILIKE $${params.length})`; }
  if (cat && (PRODUCT_CATEGORIES as any)[cat]) { params.push(cat); where += ` AND p.category = $${params.length}`; }
  const rows = await q(`SELECT p.id, p.code, p.name, p.category, p.uom, p.customer_part_no,
      COALESCE(f.manual, 0) AS manual, COALESCE(f.received, 0) AS received, COALESCE(f.dispatched, 0) AS dispatched,
      COALESCE(f.balance, 0) AS balance
    FROM products p LEFT JOIN (${STOCK_SUM}) f ON f.product_id = p.id
    WHERE ${where} ORDER BY p.code`, params);
  return json({ rows });
});

route("GET", "/api/stock/moves", async (c) => {
  require(c, "stock");
  const rows = await q(`SELECT m.batch, to_char(MIN(m.move_date), 'YYYY-MM-DD') AS move_date, MIN(m.kind) FILTER (WHERE m.kind <> 'Consumed') AS kind,
      MIN(m.ref) AS ref, MIN(m.notes) AS notes, COUNT(*) AS lines,
      string_agg(p.code || ' ' || (CASE WHEN m.qty > 0 THEN '+' ELSE '' END) || m.qty, ', ' ORDER BY m.id) AS items, MIN(u.full_name) AS by_user
    FROM stock_moves m JOIN products p ON p.id = m.product_id LEFT JOIN users u ON u.id = m.created_by
    GROUP BY m.batch ORDER BY MAX(m.id) DESC LIMIT 200`);
  return json({ rows });
});

route("GET", "/api/stock/item/:id", async (c) => {
  require(c, "stock");
  const id = Number(c.params.id);
  const product = await one("SELECT id, code, name, category, uom, customer_part_no, drawing_no FROM products WHERE id = $1", [id]);
  if (!product) fail(404, "Item not found");
  const rows = await q(`SELECT to_char(day, 'YYYY-MM-DD') AS day, kind, ref, party, qty, href FROM stock_flow
    WHERE product_id = $1 ORDER BY stock_flow.day, (CASE grp WHEN 'manual' THEN 0 WHEN 'in' THEN 1 ELSE 2 END), src_id`, [id]);
  let bal = 0;
  for (const r of rows) { bal += Number(r.qty); r.balance = Math.round(bal * 1000) / 1000; }
  return json({ product, rows, balance: bal });
});

route("POST", "/api/stock/move", async (c) => {
  require(c, "stock", "edit");
  const b = c.body;
  const kind = str(b.kind);
  if (!(kind in STOCK_KINDS)) fail(400, "Pick what kind of entry this is.");
  const day = isoDate(b.date) || fail(400, "Date is required.");
  const clean = (arr: any) => (Array.isArray(arr) ? arr : []).slice(0, 200)
    .map((l: any) => ({ product_id: num(l.product_id), qty: num(l.qty) })).filter((l: any) => l.product_id && l.qty);
  const lines = clean(b.lines);
  if (!lines.length) fail(400, "Add at least one item with a quantity.");
  const consume = kind === "Production" ? clean(b.consume) : [];
  const sign = STOCK_KINDS[kind];
  const out = new Map<number, number>();
  for (const l of lines) { const v = sign ? sign * Math.abs(l.qty) : l.qty; if (v < 0) out.set(l.product_id, (out.get(l.product_id) || 0) - v); }
  for (const l of consume) out.set(l.product_id, (out.get(l.product_id) || 0) + Math.abs(l.qty));
  confirmWarnings(c, await shortWarnings(q, out, new Map(), "this entry takes out"));
  const batch = randomUUID().slice(0, 8);
  await tx(async (query) => {
    for (const l of lines)
      await query("INSERT INTO stock_moves (move_date, product_id, qty, kind, batch, ref, notes, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)",
        [day, l.product_id, sign ? sign * Math.abs(l.qty) : l.qty, kind, batch, str(b.ref) || null, str(b.notes) || null, c.user!.id]);
    for (const l of consume)
      await query("INSERT INTO stock_moves (move_date, product_id, qty, kind, batch, ref, notes, created_by) VALUES ($1,$2,$3,'Consumed',$4,$5,$6,$7)",
        [day, l.product_id, -Math.abs(l.qty), batch, str(b.ref) || null, str(b.notes) || null, c.user!.id]);
  });
  return json({ ok: true, batch });
});

route("DELETE", "/api/stock/batch/:batch", async (c) => {
  require(c, "stock", "edit");
  await q("DELETE FROM production_logs WHERE batch = $1", [c.params.batch]); // a production plan "done" entry goes with its stock entry
  await q("DELETE FROM stock_moves WHERE batch = $1", [c.params.batch]);
  return json({ ok: true });
});

// ---------------------------------------------------------------- material per piece (BOM)
const BOM_SQL = `SELECT b.product_id, b.component_id, b.qty_per, p.code, p.name, p.uom
  FROM product_bom b JOIN products p ON p.id = b.component_id`;

route("GET", "/api/bom", async (c) => {
  require(c, "stock");
  return json({ rows: await q(BOM_SQL + " ORDER BY b.product_id, b.id") });
});

/** Material per piece belongs to Products, and is also kept up by Production from its master list. */
const requireBom = (c: Ctx, level: "view" | "edit") => {
  if (LEVELS.indexOf(c.perms.production || "none") >= LEVELS.indexOf(level)) return;
  require(c, "products", level);
};

route("GET", "/api/bom/:id", async (c) => {
  requireBom(c, "view");
  const id = Number(c.params.id);
  return json({
    lines: await q(BOM_SQL + " WHERE b.product_id = $1 ORDER BY b.id", [id]),
    components: await q(`SELECT p.id, p.code, p.name, p.uom, p.category, EXISTS (SELECT 1 FROM product_bom b WHERE b.product_id = p.id) AS has_bom
      FROM products p WHERE p.active = 1 AND p.id <> $1 AND p.category <> 'SV' ORDER BY p.code`, [id]),
  });
});

/** The whole material list of an item, level by level (sub-assemblies and child parts opened up), and the raw
 * material / bought-out parts one piece uses in total. */
route("GET", "/api/bom/:id/tree", async (c) => {
  requireBom(c, "view");
  const id = Number(c.params.id);
  const all = await q(`SELECT b.product_id, b.component_id, b.qty_per, p.code, p.name, p.uom, p.category FROM product_bom b JOIN products p ON p.id = b.component_id ORDER BY b.id`);
  const leaves = new Map<number, any>();
  const build = (pid: number, mult: number, path: number[]): any[] =>
    all.filter((b) => b.product_id === pid).map((b) => {
      const per = Number(b.qty_per), total = Math.round(per * mult * 100000) / 100000;
      const loop = path.includes(b.component_id);
      const children = loop || path.length > 8 ? [] : build(b.component_id, total, [...path, b.component_id]);
      if (!children.length) {
        const l = leaves.get(b.component_id) || { id: b.component_id, code: b.code, name: b.name, uom: b.uom, category: b.category, qty: 0 };
        l.qty = Math.round((l.qty + total) * 100000) / 100000; leaves.set(b.component_id, l);
      }
      return { id: b.component_id, code: b.code, name: b.name, uom: b.uom, category: b.category, qty_per: per, total, loop, children };
    });
  const tree = build(id, 1, [id]);
  const needsList = (n: any[]): any[] => n.flatMap((x) => [...(["SA", "CP"].includes(x.category) && !x.children.length ? [{ id: x.id, code: x.code, name: x.name }] : []), ...needsList(x.children)]);
  return json({ tree, totals: [...leaves.values()].sort((a, b) => String(a.category).localeCompare(b.category) || a.code.localeCompare(b.code)),
    missing: [...new Map(needsList(tree).map((x) => [x.id, x])).values()] });
});

route("PUT", "/api/bom/:id", async (c) => {
  requireBom(c, "edit");
  const id = Number(c.params.id);
  if (!(await one("SELECT id FROM products WHERE id = $1", [id]))) fail(404, "Product not found");
  const seen = new Set<number>();
  const lines: [number, number][] = [];
  for (const l of (Array.isArray(c.body.lines) ? c.body.lines : []).slice(0, 100)) {
    const comp = num(l.component_id), qty = num(l.qty_per);
    if (!comp && !qty) continue;
    if (!comp || !qty || qty <= 0) fail(400, "Each line needs an item and a quantity per piece.");
    if (comp === id) fail(400, "A product cannot use itself.");
    if (seen.has(comp!)) fail(400, "The same item is listed twice.");
    seen.add(comp!); lines.push([comp!, qty!]);
  }
  await tx(async (query) => {
    await query("DELETE FROM product_bom WHERE product_id = $1", [id]);
    for (const [comp, qty] of lines)
      await query("INSERT INTO product_bom (product_id, component_id, qty_per) VALUES ($1, $2, $3)", [id, comp, qty]);
  });
  return json({ ok: true });
});

// ---------------------------------------------------------------- production plan (weekly / monthly)
/** Monday-to-Sunday week, or 1st-to-last of the month, holding the given day. */
function planRange(period: string, day: string) {
  const d = new Date(day + "T00:00:00Z");
  if (period === "month") {
    const s = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
    const e = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0));
    return { start: s.toISOString().slice(0, 10), end: e.toISOString().slice(0, 10) };
  }
  const s = new Date(d.getTime() - ((d.getUTCDay() + 6) % 7) * 86400e3);
  return { start: s.toISOString().slice(0, 10), end: new Date(s.getTime() + 6 * 86400e3).toISOString().slice(0, 10) };
}
const planPeriod = (v: unknown) => (str(v) === "month" ? "month" : "week");
const PLAN_LINES_SQL = `SELECT l.id, l.plan_id, l.line_no, l.product_id, p.code, p.name, p.uom, p.cycle_time, l.planned_qty,
    to_char(l.target_date, 'YYYY-MM-DD') AS target_date, l.order_id, d.doc_no AS order_no, d.party_name AS order_party, l.notes, l.priority,
    COALESCE((SELECT SUM(g.qty) FROM production_logs g WHERE g.line_id = l.id), 0) AS done
  FROM production_plan_lines l JOIN products p ON p.id = l.product_id LEFT JOIN documents d ON d.id = l.order_id`;
const PLAN_TOTALS_SQL = `SELECT pl.id, pl.period, pl.module, to_char(pl.start_date, 'YYYY-MM-DD') AS start_date, to_char(pl.end_date, 'YYYY-MM-DD') AS end_date, pl.status,
    COUNT(l.id) AS lines, COALESCE(SUM(l.planned_qty), 0) AS planned,
    COALESCE(SUM(LEAST(l.planned_qty, COALESCE(g.done, 0))), 0) AS done,
    COUNT(l.id) FILTER (WHERE l.target_date < $1 AND COALESCE(g.done, 0) < l.planned_qty) AS late
  FROM production_plans pl LEFT JOIN production_plan_lines l ON l.plan_id = pl.id
  LEFT JOIN (SELECT line_id, SUM(qty) AS done FROM production_logs GROUP BY line_id) g ON g.line_id = l.id`;

/** Which production module makes an item: Pipe forming (PF) or Assembly (AS). Set per item in Production master;
 * when not set: an item whose material list holds only raw material (tube) is formed, anything with parts in it is
 * assembled; with no material list a child part is formed and anything else is assembled. */
const MADE_IN_AUTO_SQL = `CASE WHEN EXISTS (SELECT 1 FROM product_bom b JOIN products cp ON cp.id = b.component_id WHERE b.product_id = p.id AND cp.category <> 'RM') THEN 'AS'
    WHEN EXISTS (SELECT 1 FROM product_bom b WHERE b.product_id = p.id) OR p.category = 'CP' THEN 'PF' ELSE 'AS' END`;
const MADE_IN_SQL = `COALESCE(p.made_in, ${MADE_IN_AUTO_SQL})`;
const prodModule = (v: unknown) => { const m = str(v).toUpperCase(); return m === "PF" || m === "AS" ? m : ""; };
async function madeInMap() {
  const rows = await q(`SELECT p.id, ${MADE_IN_SQL} AS m FROM products p WHERE p.category <> 'SV'`);
  return Object.fromEntries(rows.map((r) => [r.id, r.m]));
}

route("GET", "/api/production", async (c) => {
  require(c, "production");
  const sp = new URL(c.req.url).searchParams;
  const mod = prodModule(sp.get("module")) || "PF";
  const period = planPeriod(sp.get("period"));
  const { start, end } = planRange(period, isoDate(sp.get("date")) || todayIso());
  const plan = await one(`SELECT pl.id, pl.period, pl.module, pl.status, pl.notes, to_char(pl.start_date, 'YYYY-MM-DD') AS start_date, u.full_name AS by_user
    FROM production_plans pl LEFT JOIN users u ON u.id = pl.created_by WHERE pl.period = $1 AND pl.start_date = $2 AND pl.module = $3`, [period, start, mod]);
  const lines = plan ? await q(PLAN_LINES_SQL + " WHERE l.plan_id = $1 ORDER BY l.line_no, l.id", [plan.id]) : [];
  const logs = lines.length ? await q(`SELECT g.id, g.line_id, to_char(g.log_date, 'YYYY-MM-DD') AS log_date, g.qty, g.shift, g.operator, g.remarks, u.full_name AS by_user
    FROM production_logs g LEFT JOIN users u ON u.id = g.created_by WHERE g.line_id = ANY($1) ORDER BY g.log_date, g.id`, [lines.map((l) => l.id)]) : [];
  const made_in = await madeInMap();
  for (const l of lines) { l.done = Number(l.done); l.planned_qty = Number(l.planned_qty); l.logs = logs.filter((g) => g.line_id === l.id); }
  // both modules' plans of this week / month, for the two switch cards
  const modules: Record<string, any> = { PF: null, AS: null };
  for (const r of await q(PLAN_TOTALS_SQL + " WHERE pl.period = $2 AND pl.start_date = $3 GROUP BY pl.id", [todayIso(), period, start]))
    modules[r.module] = { status: r.status, rows: Number(r.lines), planned: Number(r.planned), done: Number(r.done) };
  const others = await q(PLAN_TOTALS_SQL + " WHERE pl.module = $2 GROUP BY pl.id ORDER BY pl.start_date DESC, pl.period LIMIT 12", [todayIso(), mod]);
  return json({ period, start, end, today: todayIso(), plan, lines, module: mod, modules, made_in, others, needs: lines.length ? await otherModuleLeft(plan?.id ?? null, await planNeeds(lines)) : null });
});

/** Working hours (qty x cycle time) and material a plan needs, against stock now. Material goes down every level:
 * a sub-assembly (an item with its own material per piece) is taken from stock first, and only the pieces still to
 * make add their own material. */
async function planNeeds(lines: any[]) {
  let hoursPlan = 0, hoursLeft = 0;
  const noCycle: string[] = [], noBom: string[] = [];
  const allBom = await q("SELECT product_id, component_id, qty_per FROM product_bom");
  const bomOf = (id: number) => allBom.filter((b) => b.product_id === id).map((b) => ({ component_id: Number(b.component_id), qty_per: Number(b.qty_per) }));
  // A row made for a sales order uses the parts listed on that order's line (linked items only), if any.
  const orderIds = [...new Set(lines.map((l) => l.order_id).filter(Boolean))];
  const orderParts = orderIds.length ? await q("SELECT document_id, product_id, parts FROM document_lines WHERE document_id = ANY($1) AND parts IS NOT NULL", [orderIds]) : [];
  const fromOrder = (l: any) => {
    const ol = orderParts.find((o) => o.document_id === l.order_id && o.product_id === l.product_id);
    const list = (Array.isArray(ol?.parts) ? ol.parts : []).filter((x: any) => x.product_id && Number(x.qty_per) > 0 && Number(x.product_id) !== l.product_id);
    return list.map((x: any) => ({ component_id: Number(x.product_id), qty_per: Number(x.qty_per) }));
  };
  const mat = new Map<number, { plan: number; left: number; make: number; level: number }>();
  const stockIds = new Set<number>(allBom.map((b) => Number(b.product_id)).concat(allBom.map((b) => Number(b.component_id))));
  const stockNow = await stockOf(q, [...stockIds]);
  const free = new Map<number, number>([...stockNow].map(([id, s]) => [id, Math.max(0, s.balance)])); // stock not yet given to a need
  // a sub-assembly / child part that has its own row in this plan is covered by that row (its material is counted there, once)
  for (const l of lines) free.set(Number(l.product_id), (free.get(Number(l.product_id)) || 0) + Math.max(0, l.planned_qty - l.done));
  const explode = (parts: { component_id: number; qty_per: number }[], plan: number, left: number, level: number, path: number[]) => {
    for (const b of parts) {
      const m = mat.get(b.component_id) || { plan: 0, left: 0, make: 0, level };
      const needPlan = plan * b.qty_per, needLeft = left * b.qty_per;
      m.plan += needPlan; m.left += needLeft; m.level = Math.min(m.level, level);
      mat.set(b.component_id, m);
      const sub = bomOf(b.component_id);
      if (!sub.length || path.includes(b.component_id) || level > 6) continue;
      // a sub-assembly: use what is in stock, make the rest, and that rest needs its own material
      const use = Math.min(free.get(b.component_id) || 0, needLeft);
      free.set(b.component_id, (free.get(b.component_id) || 0) - use);
      m.make += needLeft - use;
      explode(sub, needPlan, needLeft - use, level + 1, [...path, b.component_id]);
    }
  };
  for (const l of lines) {
    const left = Math.max(0, l.planned_qty - l.done), ct = Number(l.cycle_time) || 0;
    if (ct > 0) { hoursPlan += (l.planned_qty * ct) / 3600; hoursLeft += (left * ct) / 3600; } else noCycle.push(l.code);
    const own = l.order_id ? fromOrder(l) : [];
    const parts = own.length ? own : bomOf(l.product_id);
    if (!parts.length) noBom.push(l.code);
    explode(parts, l.planned_qty, left, 1, [l.product_id]);
  }
  const ids = [...mat.keys()];
  const stock = ids.length ? await q(`SELECT p.id, p.code, p.name, p.uom, p.category, COALESCE(f.balance, 0) AS balance
    FROM products p LEFT JOIN (${STOCK_SUM}) f ON f.product_id = p.id WHERE p.id = ANY($1)`, [ids]) : [];
  const r3 = (n: number) => Math.round(n * 1000) / 1000;
  const subIds = new Set(allBom.map((b) => Number(b.product_id)));
  const materials = stock.map((p) => {
    const m = mat.get(p.id)!, inStock = Number(p.balance), isSub = subIds.has(p.id);
    // a sub-assembly is short by what still has to be made; its own material shows on the rows below it
    return { id: p.id, code: p.code, name: p.name, uom: p.uom, category: p.category, level: m.level, sub: isSub,
      need_plan: r3(m.plan), need_left: r3(m.left), stock: r3(inStock), short: r3(isSub ? m.make : Math.max(0, m.left - inStock)) };
  }).sort((a, b) => Number(b.sub) - Number(a.sub) || a.level - b.level || String(a.category).localeCompare(b.category) || String(a.code).localeCompare(b.code));
  await buyInfo(materials);
  return { hoursPlan: Math.round(hoursPlan * 10) / 10, hoursLeft: Math.round(hoursLeft * 10) / 10, noCycle, noBom, materials };
}

/** Quantity still to come on open purchase orders, per item (ordered minus received on GRN / vendor invoice made from the PO). */
async function onOrderOf(ids: number[]) {
  if (!ids.length) return new Map<number, number>();
  const rows = await q(`SELECT pl.product_id, SUM(GREATEST(0, pl.qty - COALESCE((SELECT SUM(gl.qty) FROM document_lines gl JOIN documents g ON g.id = gl.document_id
        WHERE g.parent_id = d.id AND g.doc_type IN ('grn', 'vendor_invoice') AND g.status <> 'Cancelled' AND gl.product_id = pl.product_id), 0))) AS left
    FROM document_lines pl JOIN documents d ON d.id = pl.document_id
    WHERE d.doc_type = 'purchase_order' AND COALESCE(d.status, '') NOT IN ('Received', 'Cancelled') AND pl.product_id = ANY($1) GROUP BY pl.product_id`, [ids]);
  return new Map<number, number>(rows.map((r) => [Number(r.product_id), Number(r.left)]));
}

/** For a short item that is bought: what is already on order, what still has to be bought, and its suppliers (preferred first). */
async function buyInfo(materials: any[]) {
  const ids = materials.filter((m) => !m.sub).map((m) => m.id);
  if (!ids.length) return;
  const [flags, sup, onOrder] = await Promise.all([
    q("SELECT id, purchasable, purchase_rate, gst_rate, hsn FROM products WHERE id = ANY($1)", [ids]),
    q(`SELECT s.product_id, s.vendor_id, v.name, s.preferred, s.rate, s.lead_days FROM item_suppliers s JOIN vendors v ON v.id = s.vendor_id
      WHERE s.product_id = ANY($1) AND v.active = 1 ORDER BY s.preferred DESC, s.rate NULLS LAST, v.name`, [ids]),
    onOrderOf(ids),
  ]);
  const r3 = (n: number) => Math.round(n * 1000) / 1000;
  for (const m of materials) {
    if (m.sub) continue;
    const f = flags.find((x) => x.id === m.id);
    m.bought = !!f?.purchasable;
    m.on_order = r3(onOrder.get(m.id) || 0);
    m.to_buy = r3(Math.max(0, m.short - m.on_order));
    m.rate = f?.purchase_rate ?? null;
    m.suppliers = sup.filter((s) => s.product_id === m.id).map((s) => ({ vendor_id: s.vendor_id, name: s.name, preferred: s.preferred, rate: s.rate, lead_days: s.lead_days }));
  }
}

/** Customer demand: every open sales order line still to dispatch, against finished stock and what plans already cover.
 * Stock and unlinked plan rows are given to the earliest delivery first. */
async function customerDemand() {
  const orders = await q(`SELECT id, ref_no, doc_no, party_name, to_char(doc_date, 'YYYY-MM-DD') AS doc_date, to_char(delivery_date, 'YYYY-MM-DD') AS delivery_date
    FROM documents WHERE doc_type = 'customer_po' AND COALESCE(status, 'Open') NOT IN ('Completed', 'Cancelled') ORDER BY delivery_date NULLS LAST, doc_date, id LIMIT 300`);
  const rows: any[] = [];
  for (const o of orders) {
    const p = await progressOf(q, o.id);
    for (const l of p?.lines || []) if (l.product_id && l.pending > 0)
      rows.push({ order_id: o.id, order_ref: o.ref_no, order_no: o.doc_no, customer: o.party_name, delivery_date: o.delivery_date || o.doc_date,
        product_id: Number(l.product_id), ordered: Number(l.qty), dispatched: Number(l.done), pending: Number(l.pending) });
  }
  const ids = [...new Set(rows.map((r) => r.product_id))];
  const st = await stockOf(q, ids);
  // plan rows not yet finished, in plans that have not ended
  const open = ids.length ? await q(`SELECT l.product_id, l.order_id, GREATEST(0, l.planned_qty - COALESCE((SELECT SUM(g.qty) FROM production_logs g WHERE g.line_id = l.id), 0)) AS left
    FROM production_plan_lines l JOIN production_plans pl ON pl.id = l.plan_id WHERE pl.end_date >= $1 AND l.product_id = ANY($2)`, [todayIso(), ids]) : [];
  const freeStock = new Map<number, number>(ids.map((id) => [id, Math.max(0, st.get(id)?.balance || 0)]));
  const freePlan = new Map<number, number>();
  for (const r of rows) r.planned = 0;
  for (const o of open) {
    const left = Number(o.left);
    const own = o.order_id ? rows.find((r) => r.order_id === o.order_id && r.product_id === o.product_id) : null;
    if (own) own.planned += left; else freePlan.set(o.product_id, (freePlan.get(o.product_id) || 0) + left);
  }
  for (const r of rows) {
    const s = st.get(r.product_id);
    Object.assign(r, { code: s?.code, name: s?.name, uom: s?.uom, stock: s?.balance || 0 });
    let need = Math.max(0, r.pending - r.planned);
    const fromStock = Math.min(freeStock.get(r.product_id) || 0, need); freeStock.set(r.product_id, (freeStock.get(r.product_id) || 0) - fromStock); need -= fromStock;
    const fromPlan = Math.min(freePlan.get(r.product_id) || 0, need); freePlan.set(r.product_id, (freePlan.get(r.product_id) || 0) - fromPlan); need -= fromPlan;
    r.from_stock = Math.round(fromStock * 1000) / 1000; r.planned = Math.round((r.planned + fromPlan) * 1000) / 1000; r.to_make = Math.round(need * 1000) / 1000;
  }
  return rows;
}

// ---- suppliers of an item: several per item, one preferred
route("GET", "/api/items/:id/suppliers", async (c) => {
  require(c, "products");
  const id = Number(c.params.id);
  const rows = await q(`SELECT s.vendor_id, v.code, v.name, s.preferred, s.rate, s.lead_days, s.vendor_part_no,
      (SELECT json_build_object('rate', l.rate, 'date', to_char(d.doc_date, 'YYYY-MM-DD'), 'ref', d.ref_no, 'id', d.id) FROM document_lines l JOIN documents d ON d.id = l.document_id
        WHERE d.doc_type = 'purchase_order' AND d.party_id = s.vendor_id AND l.product_id = s.product_id AND COALESCE(d.status, '') <> 'Cancelled'
        ORDER BY d.doc_date DESC NULLS LAST, d.id DESC LIMIT 1) AS last_po
    FROM item_suppliers s JOIN vendors v ON v.id = s.vendor_id WHERE s.product_id = $1 ORDER BY s.preferred DESC, v.name`, [id]);
  const vendors = await q("SELECT id, code, name FROM vendors WHERE active = 1 ORDER BY name");
  return json({ rows, vendors, on_order: (await onOrderOf([id])).get(id) || 0 });
});

route("PUT", "/api/items/:id/suppliers", async (c) => {
  require(c, "products", "edit");
  const id = Number(c.params.id);
  if (!(await one("SELECT id FROM products WHERE id = $1", [id]))) fail(404, "Item not found");
  const seen = new Set<number>();
  const rows: any[] = [];
  for (const r of (Array.isArray(c.body.rows) ? c.body.rows : []).slice(0, 50)) {
    const v = num(r.vendor_id);
    if (!v) continue;
    if (seen.has(v)) fail(400, "The same supplier is listed twice.");
    seen.add(v);
    const rate = num(r.rate), lead = num(r.lead_days);
    if ((rate !== null && rate < 0) || (lead !== null && lead < 0)) fail(400, "Rate and lead time cannot be below zero.");
    rows.push({ v, preferred: !!r.preferred, rate, lead: lead === null ? null : Math.round(lead), part: str(r.vendor_part_no).slice(0, 80) || null });
  }
  // exactly one preferred: the one ticked, else the first
  const pi = Math.max(0, rows.findIndex((r) => r.preferred));
  rows.forEach((r, i) => (r.preferred = i === pi));
  await tx(async (query) => {
    await query("DELETE FROM item_suppliers WHERE product_id = $1", [id]);
    for (const r of rows)
      await query("INSERT INTO item_suppliers (product_id, vendor_id, preferred, rate, lead_days, vendor_part_no) VALUES ($1,$2,$3,$4,$5,$6)", [id, r.v, r.preferred, r.rate, r.lead, r.part]);
    if (rows.length) await query("UPDATE products SET purchasable = 1 WHERE id = $1", [id]); // a supplier means we buy it
  });
  return json({ ok: true });
});

/** Parts the other module's plan of the same week / month is still to make (e.g. formed pipes for an assembly plan):
 * shown beside a part that stock does not cover. */
async function otherModuleLeft(planId: number | null, needs: any) {
  if (!planId || !needs) return needs;
  const rows = await q(`SELECT l.product_id, SUM(GREATEST(0, l.planned_qty - COALESCE((SELECT SUM(g.qty) FROM production_logs g WHERE g.line_id = l.id), 0))) AS left
    FROM production_plans me JOIN production_plans o ON o.period = me.period AND o.start_date = me.start_date AND o.module <> me.module
    JOIN production_plan_lines l ON l.plan_id = o.id WHERE me.id = $1 GROUP BY l.product_id`, [planId]);
  const mod = (await one("SELECT module FROM production_plans WHERE id = $1", [planId]))?.module;
  for (const m of needs.materials) {
    const r = rows.find((x) => Number(x.product_id) === Number(m.id));
    if (r && Number(r.left) > 0) { m.other_plan_left = Number(r.left); m.other_module = mod === "AS" ? "Pipe forming" : "Assembly"; }
  }
  return needs;
}

/** Parts / material the rows being typed on the plan page need, against stock now (nothing saved). */
route("POST", "/api/production/needs", async (c) => {
  require(c, "production");
  const rows = (Array.isArray(c.body.lines) ? c.body.lines : []).slice(0, 300)
    .map((l: any) => ({ product_id: num(l.product_id), planned_qty: num(l.planned_qty) || 0, done: Math.max(0, num(l.done) || 0), order_id: num(l.order_id) }))
    .filter((l: any) => l.product_id && l.planned_qty > 0);
  if (!rows.length) return json({ needs: null });
  const info = await q("SELECT id, code, cycle_time FROM products WHERE id = ANY($1)", [rows.map((l: any) => l.product_id)]);
  const lines = rows.map((l: any) => { const p = info.find((x) => x.id === l.product_id); return { ...l, code: p?.code || "", cycle_time: p?.cycle_time }; });
  return json({ needs: await otherModuleLeft(num(c.body.plan_id), await planNeeds(lines)) });
});

route("GET", "/api/production/demand", async (c) => {
  require(c, "production");
  return json({ rows: await customerDemand(), today: todayIso() });
});

/** Add demand rows (product, qty, sales order) to a plan. */
route("POST", "/api/production/:id/add", async (c) => {
  require(c, "production", "edit");
  const id = Number(c.params.id);
  const plan = await one("SELECT id, to_char(end_date, 'YYYY-MM-DD') AS end_date FROM production_plans WHERE id = $1", [id]);
  if (!plan) fail(404, "Plan not found");
  const rows = (Array.isArray(c.body.rows) ? c.body.rows : []).slice(0, 100)
    .map((r: any) => ({ product_id: num(r.product_id), qty: num(r.qty), order_id: num(r.order_id), target_date: isoDate(r.target_date) }))
    .filter((r: any) => r.product_id && r.qty && r.qty > 0);
  if (!rows.length) fail(400, "Nothing to add.");
  await tx(async (query) => {
    let n = Number((await query("SELECT COALESCE(MAX(line_no), 0) AS n FROM production_plan_lines WHERE plan_id = $1", [id]))[0].n);
    for (const r of rows) {
      const same = (await query("SELECT id FROM production_plan_lines WHERE plan_id = $1 AND product_id = $2 AND order_id IS NOT DISTINCT FROM $3 LIMIT 1", [id, r.product_id, r.order_id]))[0];
      const target = r.target_date && r.target_date < plan.end_date ? r.target_date : plan.end_date;
      if (same) await query("UPDATE production_plan_lines SET planned_qty = planned_qty + $1 WHERE id = $2", [r.qty, same.id]);
      else await query("INSERT INTO production_plan_lines (plan_id, line_no, product_id, planned_qty, target_date, order_id) VALUES ($1,$2,$3,$4,$5,$6)",
        [id, ++n, r.product_id, r.qty, target, r.order_id]);
    }
  });
  return json({ ok: true, added: rows.length });
});

// ---- production master: cycle time and material per piece of each item made in-house
route("GET", "/api/production/master", async (c) => {
  require(c, "production");
  const rows = await q(`SELECT p.id, p.code, p.name, p.category, p.uom, p.cycle_time, p.made_in, ${MADE_IN_AUTO_SQL} AS made_in_auto,
      (SELECT json_agg(json_build_object('code', cp.code, 'name', cp.name, 'qty', b.qty_per, 'uom', cp.uom, 'cat', cp.category) ORDER BY cp.category DESC, b.id)
        FROM product_bom b JOIN products cp ON cp.id = b.component_id WHERE b.product_id = p.id) AS bom
    FROM products p WHERE p.active = 1 AND p.category <> 'SV'
      AND (p.category IN ('FG', 'SA', 'CP') OR p.cycle_time IS NOT NULL OR EXISTS (SELECT 1 FROM product_bom b WHERE b.product_id = p.id))
    ORDER BY (p.category = 'FG') DESC, p.category, p.code`);
  return json({ rows });
});

route("PUT", "/api/production/master/:id", async (c) => {
  require(c, "production", "edit");
  const id = Number(c.params.id);
  if (!(await one("SELECT id FROM products WHERE id = $1", [id]))) fail(404, "Product not found");
  if ("made_in" in c.body) await q("UPDATE products SET made_in = $1 WHERE id = $2", [prodModule(c.body.made_in) || null, id]);
  if ("cycle_time" in c.body) {
    const ct = num(c.body.cycle_time);
    if (ct !== null && ct < 0) fail(400, "Cycle time cannot be negative.");
    await q("UPDATE products SET cycle_time = $1 WHERE id = $2", [ct || null, id]);
  }
  return json({ ok: true });
});

route("GET", "/api/production/options", async (c) => {
  require(c, "production", "edit");
  const products = await q(`SELECT p.id, p.code, p.name, p.uom, p.category, ${MADE_IN_SQL} AS made_in FROM products p WHERE p.active = 1 AND p.category <> 'SV' ORDER BY (p.category IN ('FG','SA')) DESC, p.code`);
  const orders = await q(`SELECT id, doc_no, party_name, to_char(doc_date, 'YYYY-MM-DD') AS doc_date FROM documents
    WHERE doc_type = 'customer_po' AND COALESCE(status, '') <> 'Cancelled' ORDER BY doc_date DESC NULLS LAST, id DESC LIMIT 300`);
  return json({ products, orders });
});

route("POST", "/api/production", async (c) => {
  require(c, "production", "edit");
  const period = planPeriod(c.body.period);
  const { start, end } = planRange(period, isoDate(c.body.date) || todayIso());
  const mod = prodModule(c.body.module) || "PF";
  const have = await one("SELECT id FROM production_plans WHERE period = $1 AND start_date = $2 AND module = $3", [period, start, mod]);
  if (have) return json({ id: have.id });
  const row = await one("INSERT INTO production_plans (period, start_date, end_date, created_by, module) VALUES ($1,$2,$3,$4,$5) RETURNING id", [period, start, end, c.user!.id, mod]);
  return json({ id: row.id });
});

// (fixed paths first: /:id would otherwise catch them)
/** Open rows of released plans covering a day, for the daily entry screen to count entries toward. */
route("GET", "/api/production/open-lines", async (c) => {
  require(c, "production", "edit");
  const day = isoDate(new URL(c.req.url).searchParams.get("date")) || todayIso();
  const rows = await q(`SELECT l.id, l.product_id, pl.period, to_char(pl.start_date, 'YYYY-MM-DD') AS start_date, to_char(pl.end_date, 'YYYY-MM-DD') AS end_date,
      l.planned_qty, l.priority, to_char(l.target_date, 'YYYY-MM-DD') AS target_date, d.doc_no AS order_no,
      COALESCE((SELECT SUM(g.qty) FROM production_logs g WHERE g.line_id = l.id), 0) AS done
    FROM production_plan_lines l JOIN production_plans pl ON pl.id = l.plan_id LEFT JOIN documents d ON d.id = l.order_id
    WHERE pl.status = 'Released' AND pl.start_date <= $1 AND pl.end_date >= $1
    ORDER BY l.priority, (pl.period = 'week') DESC, l.target_date NULLS LAST, l.id`, [day]);
  return json({ rows: rows.map((r) => ({ ...r, planned_qty: Number(r.planned_qty), done: Number(r.done) })) });
});

/** Production log: every entry, to trace what was made, when, by whom, against which plan and order. */
route("GET", "/api/production/log", async (c) => {
  require(c, "production");
  const sp = new URL(c.req.url).searchParams;
  const params: unknown[] = [isoDate(sp.get("from")) || "2000-01-01", isoDate(sp.get("to")) || "2999-12-31"];
  let where = "g.log_date BETWEEN $1 AND $2";
  if (num(sp.get("product"))) { params.push(num(sp.get("product"))); where += ` AND g.product_id = $${params.length}`; }
  if (str(sp.get("shift"))) { params.push(str(sp.get("shift"))); where += ` AND g.shift = $${params.length}`; }
  if (str(sp.get("q"))) { params.push(`%${str(sp.get("q"))}%`); where += ` AND (g.operator ILIKE $${params.length} OR g.remarks ILIKE $${params.length} OR p.code ILIKE $${params.length} OR p.name ILIKE $${params.length})`; }
  const rows = await q(`SELECT g.id, to_char(g.log_date, 'YYYY-MM-DD') AS log_date, g.qty, COALESCE(g.rejected, 0) AS rejected, g.shift, g.operator, g.remarks, g.batch, g.line_id,
      p.id AS product_id, p.code, p.name, p.uom, pl.period, pl.module AS plan_module, to_char(pl.start_date, 'YYYY-MM-DD') AS plan_start, to_char(pl.end_date, 'YYYY-MM-DD') AS plan_end,
      l.order_id, d.doc_no AS order_no, d.party_name AS order_party, u.full_name AS by_user,
      to_char(g.created_at AT TIME ZONE 'Asia/Kolkata', 'DD/MM/YYYY HH24:MI') AS entered_at,
      (SELECT json_agg(json_build_object('code', cp.code, 'name', cp.name, 'uom', cp.uom, 'qty', -m.qty) ORDER BY m.id) FROM stock_moves m JOIN products cp ON cp.id = m.product_id WHERE m.batch = g.batch AND m.kind = 'Consumed') AS used_items
    FROM production_logs g JOIN products p ON p.id = g.product_id
    LEFT JOIN production_plan_lines l ON l.id = g.line_id LEFT JOIN production_plans pl ON pl.id = l.plan_id
    LEFT JOIN documents d ON d.id = l.order_id LEFT JOIN users u ON u.id = g.created_by
    WHERE ${where} ORDER BY g.log_date DESC, g.id DESC LIMIT 2000`, params);
  const products = await q("SELECT DISTINCT p.id, p.code, p.name FROM production_logs g JOIN products p ON p.id = g.product_id ORDER BY p.code");
  return json({ rows: rows.map((r) => {
    const qty = Number(r.qty), rejected = Number(r.rejected);
    const used_items = usedSplit(r.used_items, qty, rejected);
    return { ...r, qty, rejected, used_items, consumed: used_items.map(usedText).join(", ") };
  }), products });
});

/** Material an entry took out, with the share that went into its rejected pieces (made + rejected both use material). */
function usedSplit(items: any, qty: number, rejected: number) {
  const share = qty + rejected > 0 ? rejected / (qty + rejected) : 0;
  return (Array.isArray(items) ? items : []).map((i: any) => ({ code: i.code, name: i.name, uom: i.uom || "", qty: Number(i.qty), for_rejected: Math.round(Number(i.qty) * share * 1000) / 1000 }));
}
const usedText = (i: { code: string; qty: number; uom: string; for_rejected: number }) =>
  `${i.code} ${fmtQty(i.qty)} ${i.uom}`.trim() + (i.for_rejected ? ` (${fmtQty(i.for_rejected)} for rejected)` : "");

route("GET", "/api/production/:id", async (c) => {
  require(c, "production");
  const plan = await one(`SELECT id, period, module, status, notes, to_char(start_date, 'YYYY-MM-DD') AS start_date, to_char(end_date, 'YYYY-MM-DD') AS end_date
    FROM production_plans WHERE id = $1`, [Number(c.params.id)]);
  if (!plan) fail(404, "Plan not found");
  const lines = await q(PLAN_LINES_SQL + " WHERE l.plan_id = $1 ORDER BY l.line_no, l.id", [plan.id]);
  return json({ plan, lines });
});

route("PUT", "/api/production/:id", async (c) => {
  require(c, "production", "edit");
  const id = Number(c.params.id);
  const plan = await one("SELECT id, to_char(end_date, 'YYYY-MM-DD') AS end_date FROM production_plans WHERE id = $1", [id]);
  if (!plan) fail(404, "Plan not found");
  const lines = (Array.isArray(c.body.lines) ? c.body.lines : []).slice(0, 300)
    .map((l: any) => ({ id: num(l.id), product_id: num(l.product_id), planned_qty: num(l.planned_qty), target_date: isoDate(l.target_date) || plan.end_date,
      order_id: num(l.order_id), notes: str(l.notes) || null, priority: [1, 2, 3].includes(Number(l.priority)) ? Number(l.priority) : 3 }))
    .filter((l: any) => l.product_id);
  for (const l of lines) if (!l.planned_qty || l.planned_qty <= 0) fail(400, "Every row needs a planned quantity above zero.");
  await tx(async (query) => {
    const keep = lines.map((l: any) => l.id).filter(Boolean);
    const gone = await query(`SELECT l.id, p.code FROM production_plan_lines l JOIN products p ON p.id = l.product_id
      WHERE l.plan_id = $1 AND NOT (l.id = ANY($2)) AND EXISTS (SELECT 1 FROM production_logs g WHERE g.line_id = l.id)`, [id, keep]);
    if (gone.length && c.user!.role !== "Admin")
      fail(400, `${gone.map((g: any) => g.code).join(", ")} already has finished quantity logged. Undo those entries first, keep the row, or ask the Admin.`);
    await query("DELETE FROM production_plan_lines WHERE plan_id = $1 AND NOT (id = ANY($2))", [id, keep]);
    let n = 0;
    for (const l of lines) {
      n++;
      const vals = [l.product_id, l.planned_qty, l.target_date, l.order_id, l.notes, n, l.priority];
      const upd = l.id ? await query(`UPDATE production_plan_lines SET product_id = $1, planned_qty = $2, target_date = $3, order_id = $4, notes = $5, line_no = $6, priority = $7
        WHERE id = $8 AND plan_id = $9 RETURNING id`, [...vals, l.id, id]) : [];
      if (!upd.length) await query(`INSERT INTO production_plan_lines (product_id, planned_qty, target_date, order_id, notes, line_no, priority, plan_id)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [...vals, id]);
    }
    await query("UPDATE production_plans SET notes = $1 WHERE id = $2", [str(c.body.notes) || null, id]);
  });
  return json({ ok: true });
});

route("POST", "/api/production/:id/status", async (c) => {
  require(c, "production", "edit");
  const status = str(c.body.status) === "Released" ? "Released" : "Draft";
  const id = Number(c.params.id);
  if (status === "Released" && !(await one("SELECT 1 FROM production_plan_lines WHERE plan_id = $1 LIMIT 1", [id])))
    fail(400, "Add at least one product to the plan before releasing it.");
  await q("UPDATE production_plans SET status = $1 WHERE id = $2", [status, id]);
  return json({ ok: true });
});

route("DELETE", "/api/production/:id", async (c) => {
  require(c, "production", "edit");
  const id = Number(c.params.id);
  const logs = await q("SELECT g.id, g.batch FROM production_logs g JOIN production_plan_lines l ON l.id = g.line_id WHERE l.plan_id = $1", [id]);
  if (logs.length && c.user!.role !== "Admin") fail(400, "This plan has finished quantity logged. Undo those entries first, or ask the Admin.");
  await tx(async (query) => {
    for (const g of logs) {
      if (g.batch) await query("DELETE FROM stock_moves WHERE batch = $1", [g.batch]);
      await query("DELETE FROM production_logs WHERE id = $1", [g.id]);
    }
    await query("DELETE FROM production_plans WHERE id = $1", [id]);
  });
  return json({ ok: true, entries: logs.length });
});

/** Material per piece for a production entry: the sales order line's own parts when the plan row is made for an order
 * that lists linked parts, else the product's material per piece (BOM). */
async function materialFor(query: any, productId: number, lineId: number | null): Promise<{ component_id: number; qty_per: number }[]> {
  if (lineId) {
    const ol = (await query(`SELECT dl.parts FROM production_plan_lines l JOIN document_lines dl ON dl.document_id = l.order_id AND dl.product_id = l.product_id
      WHERE l.id = $1 AND dl.parts IS NOT NULL ORDER BY dl.line_no LIMIT 1`, [lineId]))[0];
    const per = new Map<number, number>();
    for (const x of Array.isArray(ol?.parts) ? ol.parts : []) {
      const comp = num(x.product_id), qp = num(x.qty_per);
      if (comp && qp && qp > 0 && comp !== productId) per.set(comp, (per.get(comp) || 0) + qp);
    }
    if (per.size) return [...per].map(([component_id, qty_per]) => ({ component_id, qty_per }));
  }
  return (await query("SELECT component_id, qty_per FROM product_bom WHERE product_id = $1", [productId]))
    .map((b: any) => ({ component_id: Number(b.component_id), qty_per: Number(b.qty_per) }));
}

/** The stock side of a production entry: good pieces into stock; material for good + rejected pieces out of stock. */
async function writeProductionMoves(query: any, e: { batch: string; day: string; product_id: number; qty: number; rejected: number; line_id: number | null; ref: string; note: string; by: number }) {
  if (e.qty) await query("INSERT INTO stock_moves (move_date, product_id, qty, kind, batch, ref, notes, created_by) VALUES ($1,$2,$3,'Production',$4,$5,$6,$7)",
    [e.day, e.product_id, e.qty, e.batch, e.ref, e.note, e.by]);
  const used = e.qty + (e.rejected || 0);
  for (const b of await materialFor(query, e.product_id, e.line_id))
    await query("INSERT INTO stock_moves (move_date, product_id, qty, kind, batch, ref, notes, created_by) VALUES ($1,$2,$3,'Consumed',$4,$5,$6,$7)",
      [e.day, b.component_id, -Math.round(b.qty_per * used * 1000) / 1000, e.batch, e.ref, e.note, e.by]);
}
const productionNote = (e: { shift?: string; operator?: string; remarks?: string; rejected?: number }) =>
  [e.shift && `Shift ${e.shift}`, e.operator, e.rejected ? `${e.rejected} rejected` : "", e.remarks].filter(Boolean).join(" · ") || "Production entry";

/** Warnings when production would use more material than is in stock. */
async function productionWarnings(entries: { product_id: number; qty: number; rejected: number; line_id: number | null }[]) {
  const need = new Map<number, number>();
  for (const e of entries)
    for (const b of await materialFor(q, e.product_id, e.line_id))
      need.set(b.component_id, (need.get(b.component_id) || 0) + b.qty_per * (e.qty + (e.rejected || 0)));
  return shortWarnings(q, need, new Map(), "this entry uses", true);
}

/** Book one finished-production entry: the log line plus a Production stock entry that uses up the material per piece. */
async function bookProduction(query: any, e: { line_id: number | null; product_id: number; qty: number; rejected: number; day: string; shift: string; operator: string; remarks: string; user: number }): Promise<string> {
  let ref = "Daily production";
  if (e.line_id) {
    const pl = (await query(`SELECT pl.period, to_char(pl.start_date, 'DD/MM/YYYY') AS s FROM production_plan_lines l JOIN production_plans pl ON pl.id = l.plan_id WHERE l.id = $1`, [e.line_id]))[0];
    if (pl) ref = `Plan ${pl.period} of ${pl.s}`;
  }
  const batch = randomUUID().slice(0, 8);
  await writeProductionMoves(query, { batch, day: e.day, product_id: e.product_id, qty: e.qty, rejected: e.rejected, line_id: e.line_id, ref, note: productionNote(e), by: e.user });
  await query(`INSERT INTO production_logs (line_id, product_id, log_date, qty, rejected, shift, operator, remarks, batch, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [e.line_id, e.product_id, e.day, e.qty, e.rejected || 0, e.shift || null, e.operator || null, e.remarks || null, batch, e.user]);
  return batch;
}
const rejectedOf = (v: unknown) => {
  const r = num(v) || 0;
  if (r < 0) fail(400, "Rejected quantity cannot be below 0.");
  return r;
};

// "+ Done" on a plan row: a partial entry; several add up.
route("POST", "/api/production/line/:id/done", async (c) => {
  require(c, "production", "edit");
  const line = await one(`SELECT l.id, l.product_id, pl.status FROM production_plan_lines l JOIN production_plans pl ON pl.id = l.plan_id WHERE l.id = $1`, [Number(c.params.id)]);
  if (!line) fail(404, "Plan row not found");
  if (line.status !== "Released") fail(400, "Release the plan first, then log what is finished.");
  const qty = num(c.body.qty) || 0;
  const rejected = rejectedOf(c.body.rejected);
  if (qty < 0 || (!qty && !rejected)) fail(400, "Enter the quantity finished (or rejected).");
  confirmWarnings(c, await productionWarnings([{ product_id: line.product_id, qty, rejected, line_id: line.id }]));
  await tx((query) => bookProduction(query, { line_id: line.id, product_id: line.product_id, qty, rejected, day: isoDate(c.body.date) || todayIso(),
    shift: str(c.body.shift), operator: str(c.body.operator), remarks: str(c.body.remarks), user: c.user!.id }));
  return json({ ok: true });
});

/** Daily production entry: several products at once, each a separate traceable entry. */
route("POST", "/api/production/daily", async (c) => {
  require(c, "production", "edit");
  const b = c.body;
  const day = isoDate(b.date) || fail(400, "Date is required.");
  const lines = (Array.isArray(b.lines) ? b.lines : []).slice(0, 100)
    .map((l: any) => ({ product_id: num(l.product_id), qty: num(l.qty), rejected: num(l.rejected) || 0, line_id: num(l.line_id), remarks: str(l.remarks) }))
    .filter((l: any) => l.product_id && (l.qty || l.rejected));
  if (!lines.length) fail(400, "Add at least one product with the quantity made or rejected.");
  if (lines.some((l: any) => (l.qty || 0) < 0)) fail(400, "Quantities cannot be below zero.");
  for (const l of lines) l.qty = l.qty || 0;
  if (lines.some((l: any) => l.rejected < 0)) fail(400, "Rejected quantity cannot be below 0.");
  for (const l of lines) {
    if (!l.line_id && b.auto) // count toward the released plan row for this product and day (week first, rows still open first)
      l.line_id = (await q(`SELECT l.id FROM production_plan_lines l JOIN production_plans pl ON pl.id = l.plan_id
        WHERE l.product_id = $1 AND pl.status = 'Released' AND pl.start_date <= $2 AND pl.end_date >= $2
        ORDER BY (COALESCE((SELECT SUM(g.qty) FROM production_logs g WHERE g.line_id = l.id), 0) < l.planned_qty) DESC, (pl.period = 'week') DESC, l.target_date NULLS LAST, l.id LIMIT 1`,
        [l.product_id, day]))[0]?.id ?? null;
    if (l.line_id) {
      const ok = await one(`SELECT 1 FROM production_plan_lines l JOIN production_plans pl ON pl.id = l.plan_id
        WHERE l.id = $1 AND l.product_id = $2 AND pl.status = 'Released'`, [l.line_id, l.product_id]);
      if (!ok) fail(400, "A plan row picked does not match its product or is not released. Pick the row again.");
    }
  }
  confirmWarnings(c, await productionWarnings(lines as any));
  const batches: string[] = [];
  await tx(async (query) => {
    for (const l of lines)
      batches.push(await bookProduction(query, { line_id: l.line_id, product_id: l.product_id!, qty: l.qty!, rejected: l.rejected, day, shift: str(b.shift), operator: str(b.operator), remarks: l.remarks, user: c.user!.id }));
  });
  // material taken out, to show right after saving (e.g. the RM a child part used up)
  const usedRows = await q(`SELECT m.batch, p.code, p.name, p.uom, -m.qty AS qty FROM stock_moves m JOIN products p ON p.id = m.product_id
    WHERE m.batch = ANY($1) AND m.kind = 'Consumed' ORDER BY p.code`, [batches]);
  const sum = new Map<string, { code: string; name: string; uom: string; qty: number; for_rejected: number }>();
  batches.forEach((bt, i) => {
    for (const u of usedSplit(usedRows.filter((r: any) => r.batch === bt), lines[i].qty!, lines[i].rejected)) {
      const t = sum.get(u.code) || { ...u, qty: 0, for_rejected: 0 };
      t.qty += u.qty; t.for_rejected += u.for_rejected; sum.set(u.code, t);
    }
  });
  const used = [...sum.values()].map(usedText);
  const rejectedTotal = lines.reduce((t: number, l: any) => t + (l.rejected || 0), 0);
  const names = await q("SELECT id, name FROM products WHERE id = ANY($1)", [lines.map((l: any) => l.product_id)]);
  const nameOf = (id: number) => names.find((n) => n.id === id)?.name || "item";
  const made = lines.slice(0, 3).map((l: any) => `${nameOf(l.product_id)} ${Number(l.qty).toLocaleString("en-IN")}`).join(", ") + (lines.length > 3 ? ` +${lines.length - 3} more` : "");
  await notify({ module: "production", actor: c.user!.id, link: "#/production",
    title: `🏭 Production logged${str(b.shift) ? ` (${str(b.shift)} shift)` : ""}`, body: `${made} · by ${c.user!.full_name}` });
  return json({ ok: true, saved: lines.length, used, made: lines.reduce((t: number, l: any) => t + l.qty, 0), rejected: rejectedTotal });
});

route("DELETE", "/api/production/log/:id", async (c) => {
  require(c, "production", "edit");
  const log = await one("SELECT id, batch FROM production_logs WHERE id = $1", [Number(c.params.id)]);
  if (!log) fail(404, "Entry not found");
  await tx(async (query) => {
    if (log.batch) await query("DELETE FROM stock_moves WHERE batch = $1", [log.batch]);
    await query("DELETE FROM production_logs WHERE id = $1", [log.id]);
  });
  return json({ ok: true });
});

route("PUT", "/api/production/log/:id", async (c) => {
  if (c.user?.role !== "Admin") fail(403, "Only Admin can edit a production entry. Others can undo it and enter it again.");
  const log = await one("SELECT id, line_id, product_id, batch FROM production_logs WHERE id = $1", [Number(c.params.id)]);
  if (!log) fail(404, "Entry not found");
  const qty = num(c.body.qty) || 0;
  const rejected = rejectedOf(c.body.rejected);
  if (qty < 0 || (!qty && !rejected)) fail(400, "Enter the quantity made (or rejected).");
  const day = isoDate(c.body.date) || fail(400, "Date is required.");
  // Same entry (keeps who made it and when); its stock entry is rebuilt for the new date and quantity.
  const e = { shift: str(c.body.shift), operator: str(c.body.operator), remarks: str(c.body.remarks), rejected };
  await tx(async (query) => {
    const old = (await query("SELECT ref, created_by FROM stock_moves WHERE batch = $1 ORDER BY (kind = 'Production') DESC LIMIT 1", [log.batch]))[0] || {};
    if (log.batch) await query("DELETE FROM stock_moves WHERE batch = $1", [log.batch]);
    const batch = log.batch || randomUUID().slice(0, 8);
    await writeProductionMoves(query, { batch, day, product_id: log.product_id, qty, rejected, line_id: log.line_id, ref: old.ref || "Daily production",
      note: productionNote(e), by: old.created_by || c.user!.id });
    await query("UPDATE production_logs SET log_date = $1, qty = $2, rejected = $3, shift = $4, operator = $5, remarks = $6, batch = $7 WHERE id = $8",
      [day, qty, rejected, e.shift || null, e.operator || null, e.remarks || null, batch, log.id]);
  });
  return json({ ok: true });
});

// ---------------------------------------------------------------- stock check (one-time cleanup of old data, Admin only)
const requireAdmin = (c: Ctx) => { if (c.user?.role !== "Admin") fail(403, "Only the Admin can use Stock check."); };
const DOC_ITEMS = `string_agg(p.code || ' x ' || l.qty, ', ' ORDER BY l.line_no)`;

route("GET", "/api/stock-check", async (c) => {
  requireAdmin(c);
  // 1. goods received twice: a GRN not yet billed + a vendor invoice of the same vendor, not made from a GRN, with a same item
  const doubleIn = await q(`WITH g AS (SELECT d.id, d.ref_no, d.party_id, d.party_name, d.doc_date, ${DOC_ITEMS} AS items, array_agg(l.product_id) AS pids
        FROM documents d JOIN document_lines l ON l.document_id = d.id JOIN products p ON p.id = l.product_id
        WHERE d.doc_type = 'grn' AND d.status <> 'Cancelled' AND NOT EXISTS (SELECT 1 FROM documents x WHERE x.parent_id = d.id AND x.status <> 'Cancelled') GROUP BY d.id),
      v AS (SELECT d.id, d.ref_no, d.doc_no, d.party_id, d.party_name, d.doc_date, ${DOC_ITEMS} AS items, array_agg(l.product_id) AS pids
        FROM documents d JOIN document_lines l ON l.document_id = d.id JOIN products p ON p.id = l.product_id LEFT JOIN documents par ON par.id = d.parent_id
        WHERE d.doc_type = 'vendor_invoice' AND d.status <> 'Cancelled' AND COALESCE(par.doc_type, '') <> 'grn' GROUP BY d.id)
    SELECT g.id AS grn_id, g.ref_no AS grn_ref, to_char(g.doc_date, 'YYYY-MM-DD') AS grn_date, g.items AS grn_items,
      v.id AS vinv_id, v.ref_no AS vinv_ref, v.doc_no AS bill_no, to_char(v.doc_date, 'YYYY-MM-DD') AS vinv_date, v.items AS vinv_items, v.party_name AS party, v.pids <@ g.pids AS can_link
    FROM g JOIN v ON ((g.party_id IS NOT NULL AND g.party_id = v.party_id) OR LOWER(g.party_name) = LOWER(v.party_name)) AND g.pids && v.pids
    ORDER BY g.doc_date, g.id, v.doc_date LIMIT 200`);
  // 2. goods dispatched twice: an open challan not invoiced + an invoice of the same customer, not made from a challan, with a same item
  const doubleOut = await q(`WITH dc AS (SELECT d.id, d.ref_no, d.party_id, d.doc_date, ${DOC_ITEMS} AS items, array_agg(l.product_id) AS pids
        FROM documents d JOIN document_lines l ON l.document_id = d.id JOIN products p ON p.id = l.product_id
        WHERE d.doc_type = 'delivery_challan' AND d.status <> 'Cancelled' AND NOT EXISTS (SELECT 1 FROM invoices i WHERE i.challan_id = d.id AND i.status <> 'Cancelled') GROUP BY d.id),
      inv AS (SELECT i.id, i.inv_no, i.customer_id, i.inv_date, string_agg(p.code || ' x ' || l.qty, ', ' ORDER BY l.line_no) AS items, array_agg(l.product_id) AS pids
        FROM invoices i JOIN invoice_lines l ON l.invoice_id = i.id JOIN products p ON p.id = l.product_id
        WHERE i.status <> 'Cancelled' AND i.challan_id IS NULL GROUP BY i.id)
    SELECT dc.id AS dc_id, dc.ref_no AS dc_ref, to_char(dc.doc_date, 'YYYY-MM-DD') AS dc_date, dc.items AS dc_items,
      inv.id AS inv_id, inv.inv_no, to_char(inv.inv_date, 'YYYY-MM-DD') AS inv_date, inv.items AS inv_items, cu.name AS party, inv.pids <@ dc.pids AS can_link
    FROM dc JOIN inv ON inv.customer_id = dc.party_id AND dc.pids && inv.pids LEFT JOIN customers cu ON cu.id = inv.customer_id
    ORDER BY dc.doc_date, dc.id, inv.inv_date LIMIT 200`);
  // 3. production made for an order with its own parts, whose material came off by the product's BOM
  const logs = await q(`SELECT g.id, to_char(g.log_date, 'YYYY-MM-DD') AS log_date, g.qty, COALESCE(g.rejected, 0) AS rejected, g.line_id, g.product_id, g.batch,
      p.code, p.name, d.doc_no AS order_no
    FROM production_logs g JOIN production_plan_lines l ON l.id = g.line_id JOIN products p ON p.id = g.product_id JOIN documents d ON d.id = l.order_id
    WHERE EXISTS (SELECT 1 FROM document_lines dl WHERE dl.document_id = l.order_id AND dl.product_id = l.product_id AND dl.parts IS NOT NULL)
    ORDER BY g.log_date, g.id LIMIT 500`);
  const production: any[] = [];
  for (const g of logs) {
    const used = Number(g.qty) + Number(g.rejected);
    const should = (await materialFor(q, g.product_id, g.line_id)).map((b) => ({ id: b.component_id, qty: Math.round(b.qty_per * used * 1000) / 1000 }));
    const was = (await q("SELECT product_id AS id, -qty AS qty FROM stock_moves WHERE batch = $1 AND kind = 'Consumed'", [g.batch])).map((r: any) => ({ id: Number(r.id), qty: Number(r.qty) }));
    const key = (l: any[]) => l.map((x) => `${x.id}:${x.qty}`).sort().join(",");
    if (key(should) === key(was)) continue;
    const codes = new Map((await q("SELECT id, code FROM products WHERE id = ANY($1)", [[...should, ...was].map((x) => x.id)])).map((r: any) => [Number(r.id), r.code]));
    const txt = (l: any[]) => l.map((x) => `${codes.get(x.id)} ${fmtQty(x.qty)}`).join(", ") || "nothing";
    production.push({ ...g, qty: Number(g.qty), was: txt(was), should: txt(should) });
  }
  // 4. invoice lines with no item (stock never went down for them)
  const noItem = await q(`SELECT l.id, i.id AS inv_id, i.inv_no, to_char(i.inv_date, 'YYYY-MM-DD') AS inv_date, cu.name AS party, l.description, l.material_code, l.part_no, l.qty, l.uom
    FROM invoice_lines l JOIN invoices i ON i.id = l.invoice_id LEFT JOIN customers cu ON cu.id = i.customer_id
    WHERE l.product_id IS NULL AND i.status <> 'Cancelled' ORDER BY i.inv_date, i.id, l.line_no LIMIT 300`);
  // 5. items below zero
  const negative = await q(`SELECT p.id, p.code, p.name, p.category, p.uom, f.balance FROM products p JOIN (${STOCK_SUM}) f ON f.product_id = p.id
    WHERE f.balance < -0.0005 AND p.category <> 'SV' ORDER BY p.code`);
  const products = await q("SELECT id, code, name, category FROM products WHERE active = 1 ORDER BY code");
  return json({ doubleIn, doubleOut, production, noItem: noItem.map((r) => ({ ...r, qty: Number(r.qty) })), negative: negative.map((r) => ({ ...r, balance: Number(r.balance) })), products });
});

route("POST", "/api/stock-check/link-in", async (c) => {
  requireAdmin(c);
  const grn = await one("SELECT id, parent_id FROM documents WHERE id = $1 AND doc_type = 'grn'", [num(c.body.grn_id)]);
  const vinv = await one("SELECT id, parent_id FROM documents WHERE id = $1 AND doc_type = 'vendor_invoice'", [num(c.body.vinv_id)]);
  if (!grn || !vinv) fail(404, "GRN or vendor invoice not found.");
  const extraIn = await one(`SELECT 1 FROM document_lines v WHERE v.document_id = $1 AND v.product_id IS NOT NULL
    AND v.product_id NOT IN (SELECT product_id FROM document_lines WHERE document_id = $2 AND product_id IS NOT NULL) LIMIT 1`, [vinv.id, grn.id]);
  if (extraIn) fail(400, "The vendor invoice has items that are not on the GRN, so linking would drop them from stock. Correct the documents by hand.");
  await tx(async (query) => {
    await query("UPDATE documents SET parent_id = $1 WHERE id = $2", [grn.id, vinv.id]); // the invoice now bills the GRN: stock counts the GRN only
    await refreshStatus(query, grn.id);
    for (const pid of [grn.parent_id, vinv.parent_id]) if (pid) await refreshStatus(query, pid);
  });
  return json({ ok: true });
});

route("POST", "/api/stock-check/link-out", async (c) => {
  requireAdmin(c);
  const dc = await one("SELECT id, parent_id FROM documents WHERE id = $1 AND doc_type = 'delivery_challan'", [num(c.body.dc_id)]);
  const inv = await one("SELECT id, customer_po_id FROM invoices WHERE id = $1", [num(c.body.inv_id)]);
  if (!dc || !inv) fail(404, "Challan or invoice not found.");
  const extraOut = await one(`SELECT 1 FROM invoice_lines l WHERE l.invoice_id = $1 AND l.product_id IS NOT NULL
    AND l.product_id NOT IN (SELECT product_id FROM document_lines WHERE document_id = $2 AND product_id IS NOT NULL) LIMIT 1`, [inv.id, dc.id]);
  if (extraOut) fail(400, "The invoice has items that are not on the challan, so linking would drop them from stock. Correct the documents by hand.");
  await tx(async (query) => {
    await query("UPDATE invoices SET challan_id = $1, customer_po_id = COALESCE(customer_po_id, $2) WHERE id = $3", [dc.id, dc.parent_id, inv.id]); // stock counts the challan only
    await refreshStatus(query, dc.id);
    for (const pid of [dc.parent_id, inv.customer_po_id]) if (pid) await refreshStatus(query, pid);
  });
  return json({ ok: true });
});

route("POST", "/api/stock-check/recalc", async (c) => {
  requireAdmin(c);
  const log = await one("SELECT id, line_id, product_id, batch, to_char(log_date, 'YYYY-MM-DD') AS day, qty, COALESCE(rejected, 0) AS rejected FROM production_logs WHERE id = $1", [num(c.body.log_id)]);
  if (!log || !log.batch) fail(404, "Production entry not found.");
  await tx(async (query) => {
    const old = (await query("SELECT ref, notes, created_by FROM stock_moves WHERE batch = $1 ORDER BY (kind = 'Production') DESC LIMIT 1", [log.batch]))[0] || {};
    await query("DELETE FROM stock_moves WHERE batch = $1", [log.batch]);
    await writeProductionMoves(query, { batch: log.batch, day: log.day, product_id: log.product_id, qty: Number(log.qty), rejected: Number(log.rejected), line_id: log.line_id,
      ref: old.ref || "Daily production", note: old.notes || "Production entry", by: old.created_by || c.user!.id });
  });
  return json({ ok: true });
});

route("POST", "/api/stock-check/set-item", async (c) => {
  requireAdmin(c);
  const pid = num(c.body.product_id) || fail(400, "Pick the item.");
  const r = await one("UPDATE invoice_lines SET product_id = $1 WHERE id = $2 AND product_id IS NULL RETURNING id", [pid, num(c.body.line_id)]);
  if (!r) fail(404, "Line not found, or it already has an item.");
  return json({ ok: true });
});

route("POST", "/api/stock-check/count", async (c) => {
  requireAdmin(c);
  const pid = num(c.body.product_id) || fail(400, "Item missing.");
  const counted = num(c.body.counted);
  if (counted === null || counted < 0) fail(400, "Type the quantity you counted (0 or more).");
  const now = (await stockOf(q, [pid])).get(pid)?.balance || 0;
  const diff = Math.round((counted - now) * 1000) / 1000;
  if (diff) await q("INSERT INTO stock_moves (move_date, product_id, qty, kind, batch, ref, notes, created_by) VALUES ($1,$2,$3,'Adjustment',$4,'Stock check',$5,$6)",
    [todayIso(), pid, diff, randomUUID().slice(0, 8), `Physical count ${fmtQty(counted)} (was ${fmtQty(now)} in the ERP)`, c.user!.id]);
  return json({ ok: true, diff });
});

/** This week's plan if there is one, else this month's: for the dashboards. */
async function productionNow() {
  const today = todayIso();
  for (const period of ["week", "month"]) {
    const { start } = planRange(period, today);
    const rs = await q(PLAN_TOTALS_SQL + " WHERE pl.period = $2 AND pl.start_date = $3 GROUP BY pl.id", [today, period, start]);
    const t = (k: string) => rs.reduce((s, r) => s + Number(r[k]), 0);
    if (t("lines")) return { period, status: rs.some((r) => r.status === "Released") ? "Released" : "Draft", planned: t("planned"), done: t("done"), late: t("late"), lines: t("lines") };
  }
  return null;
}

// ---------------------------------------------------------------- day brief (home page "Today" tab)
/** One day's activity: count, value before / with GST and the two biggest parties per card. Cards follow the user's permissions. */
route("GET", "/api/brief", async (c) => {
  if (!c.user) fail(401, "Please log in.");
  const asked = new URL(c.req.url).searchParams.get("date") || "";
  const day = /^\d{4}-\d{2}-\d{2}$/.test(asked) && !isNaN(Date.parse(asked)) ? asked : todayIso();
  const may = (m: string) => (c.perms[m] || "none") !== "none";
  const cards: any[] = [];
  const pack = (rows: any[]) => {
    const tot = (k: string) => Math.round(rows.reduce((t, r) => t + Number(r[k] || 0), 0) * 100) / 100;
    const by: Record<string, number> = {};
    for (const r of rows) by[r.party || "—"] = (by[r.party || "—"] || 0) + Number(r.v || 0);
    const parties = Object.entries(by).sort((a, b) => b[1] - a[1]).map(([name, value]) => ({ name, value }));
    return { n: rows.length, taxable: tot("taxable"), total: tot("total"), qty: tot("qty"), top: parties.slice(0, 2), more: Math.max(0, parties.length - 2) };
  };
  const docs = (type: string) => q(`SELECT d.party_name AS party, COALESCE(d.subtotal, d.total_amount, 0) AS taxable, COALESCE(d.total_amount, d.subtotal, 0) AS total,
      COALESCE(d.subtotal, d.total_amount, 0) AS v, (SELECT COALESCE(SUM(l.qty), 0) FROM document_lines l WHERE l.document_id = d.id) AS qty
    FROM documents d WHERE d.doc_type = $1 AND COALESCE(d.status, '') <> 'Cancelled' AND COALESCE(d.doc_date, (d.created_at AT TIME ZONE 'Asia/Kolkata')::date) = $2`, [type, day]);
  if (may("sales_invoice"))
    cards.push({ key: "sales", ...pack(await q(`SELECT cu.name AS party, i.subtotal AS taxable, i.total, i.subtotal AS v,
      (SELECT COALESCE(SUM(l.qty), 0) FROM invoice_lines l WHERE l.invoice_id = i.id) AS qty
      FROM invoices i LEFT JOIN customers cu ON cu.id = i.customer_id WHERE i.status <> 'Cancelled' AND i.inv_date = $1`, [day])) });
  if (may("vendor_invoice")) cards.push({ key: "purchases", ...pack(await docs("vendor_invoice")) });
  if (may("accounts")) {
    for (const [key, dir, tbl] of [["received", "in", "customers"], ["paid", "out", "vendors"]])
      cards.push({ key, ...pack(await q(`SELECT x.name AS party, p.amount AS taxable, p.amount AS total, p.amount AS v FROM payments p
        LEFT JOIN ${tbl} x ON x.id = p.party_id WHERE p.direction = $1 AND p.pay_date = $2`, [dir, day])) });
  }
  if (may("purchase_order")) cards.push({ key: "purchase_order", ...pack(await docs("purchase_order")) });
  if (may("grn")) cards.push({ key: "grn", ...pack(await docs("grn")) });
  if (may("quotation")) cards.push({ key: "quotation", ...pack(await docs("quotation")) });
  if (may("customer_po")) cards.push({ key: "customer_po", ...pack(await docs("customer_po")) });
  if (may("delivery_challan")) cards.push({ key: "delivery_challan", ...pack(await docs("delivery_challan")) });
  if (may("production")) {
    const rows = await q(`SELECT p.code || ' · ' || p.name AS party, g.qty, g.qty AS v FROM production_logs g JOIN products p ON p.id = g.product_id WHERE g.log_date = $1`, [day]);
    cards.push({ key: "production", ...pack(rows) });
  }
  return json({ day, today: todayIso(), cards });
});

// ---------------------------------------------------------------- department dashboards
const DASH_VIEWS: Record<string, string> = { admin: "", sales: "sales_invoice", purchase: "vendor_invoice", store: "stock", production: "production" };
const todayIso = () => new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10); // India time
const daysBetween = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 86400e3);

/** Unpaid invoices per party after applying payments oldest-first; returns aging buckets and per-party rows. */
function aging(bills: any[], paid: Record<string, number>, today: string) {
  const buckets = { "0-30 days": 0, "31-60 days": 0, "61-90 days": 0, "Over 90 days": 0 };
  const parties: Record<string, any> = {};
  const left: Record<string, number> = { ...paid };
  for (const b of bills) {                                   // bills sorted by date
    const k = String(b.party_id);
    const use = Math.min(left[k] || 0, Number(b.amount));
    left[k] = (left[k] || 0) - use;
    const due = Math.round((Number(b.amount) - use) * 100) / 100;
    if (due <= 0.5) continue;
    const age = daysBetween(b.day, today);
    const bucket = age <= 30 ? "0-30 days" : age <= 60 ? "31-60 days" : age <= 90 ? "61-90 days" : "Over 90 days";
    (buckets as any)[bucket] += due;
    const p = (parties[k] ||= { id: b.party_id, name: b.name, due: 0, oldest: age, bills: 0 });
    p.due += due; p.bills++; p.oldest = Math.max(p.oldest, age);
  }
  return { buckets, parties: Object.values(parties).sort((a: any, b: any) => b.due - a.due) };
}

route("GET", "/api/dash/:view", async (c) => {
  if (!c.user) fail(401, "Please log in.");
  const view = c.params.view;
  if (!(view in DASH_VIEWS)) fail(404, "Unknown dashboard");
  if (view === "admin" ? c.user!.role !== "Admin" : view === "production" ? c.perms.production !== "edit" : c.perms[DASH_VIEWS[view]] === "none") fail(403, "Not allowed");
  const today = todayIso();
  const [y, m] = today.split("-").map(Number);
  const fyStart = `${m >= 4 ? y : y - 1}-04-01`;
  const months: string[] = [];
  for (let i = 11; i >= 0; i--) { const d = new Date(Date.UTC(y, m - 1 - i, 1)); months.push(d.toISOString().slice(0, 7)); }
  const from12 = months[0] + "-01";
  const thisMonth = today.slice(0, 7), lastMonth = months[10];
  const out: any = { today, fyStart, months };
  const wantSales = view === "admin" || view === "sales";
  const wantPurch = view === "admin" || view === "purchase";

  if (wantSales) {
    const rows = await q(`SELECT to_char(inv_date, 'YYYY-MM') AS m, SUM(subtotal) AS taxable, SUM(total) AS total, COUNT(*) AS n
      FROM invoices WHERE status <> 'Cancelled' AND inv_date >= $1 GROUP BY 1`, [from12]);
    const by = Object.fromEntries(rows.map((r) => [r.m, r]));
    out.salesByMonth = months.map((mm) => Number(by[mm]?.taxable || 0));
    out.salesThisMonth = Number(by[thisMonth]?.taxable || 0);
    out.salesLastMonth = Number(by[lastMonth]?.taxable || 0);
    out.invoicesThisMonth = Number(by[thisMonth]?.n || 0);
    out.salesFY = Number((await one("SELECT COALESCE(SUM(subtotal), 0) AS s FROM invoices WHERE status <> 'Cancelled' AND inv_date >= $1", [fyStart])).s);
    out.topCustomers = await q(`SELECT cu.name AS label, SUM(i.subtotal) AS value, COUNT(*) AS n FROM invoices i JOIN customers cu ON cu.id = i.customer_id
      WHERE i.status <> 'Cancelled' AND i.inv_date >= $1 GROUP BY cu.name ORDER BY value DESC LIMIT 6`, [fyStart]);
    out.topItems = await q(`SELECT COALESCE(p.name, l.description) AS label, SUM(l.amount) AS value, SUM(l.qty) AS qty FROM invoice_lines l
      JOIN invoices i ON i.id = l.invoice_id LEFT JOIN products p ON p.id = l.product_id
      WHERE i.status <> 'Cancelled' AND i.inv_date >= $1 GROUP BY 1 ORDER BY value DESC LIMIT 8`, [fyStart]);
    const names = Object.fromEntries((await q("SELECT id, name FROM customers")).map((r) => [r.id, r.name]));
    const bills = (await billStatus("in")).rows.map((b) => ({ party_id: b.party_id, name: names[b.party_id] || "", day: b.day, amount: b.balance }));
    const ag = aging(bills, {}, today);
    out.recvAging = ag.buckets; out.recvParties = ag.parties.slice(0, 10);
    out.toCollect = ag.parties.reduce((t: number, p: any) => t + p.due, 0);
    out.openPOs = Number((await one("SELECT COUNT(*) AS n FROM documents WHERE doc_type = 'customer_po' AND status IN ('Open', 'Partly Dispatched')")).n);
    out.receivedThisMonth = Number((await one("SELECT COALESCE(SUM(amount), 0) AS s FROM payments WHERE direction = 'in' AND to_char(pay_date, 'YYYY-MM') = $1", [thisMonth])).s);
  }
  if (wantPurch) {
    const rows = await q(`SELECT to_char(doc_date, 'YYYY-MM') AS m, SUM(COALESCE(subtotal, total_amount, 0)) AS taxable, SUM(COALESCE(total_amount, subtotal, 0)) AS total, COUNT(*) AS n
      FROM documents WHERE doc_type = 'vendor_invoice' AND status <> 'Cancelled' AND doc_date >= $1 GROUP BY 1`, [from12]);
    const by = Object.fromEntries(rows.map((r) => [r.m, r]));
    out.purchByMonth = months.map((mm) => Number(by[mm]?.taxable || 0));
    out.purchThisMonth = Number(by[thisMonth]?.taxable || 0);
    out.billsThisMonth = Number(by[thisMonth]?.n || 0);
    out.purchFY = Number((await one("SELECT COALESCE(SUM(COALESCE(subtotal, total_amount, 0)), 0) AS s FROM documents WHERE doc_type = 'vendor_invoice' AND status <> 'Cancelled' AND doc_date >= $1", [fyStart])).s);
    out.topVendors = await q(`SELECT v.name AS label, SUM(COALESCE(d.subtotal, d.total_amount, 0)) AS value FROM documents d JOIN vendors v ON v.id = d.party_id
      WHERE d.doc_type = 'vendor_invoice' AND d.status <> 'Cancelled' AND d.doc_date >= $1 GROUP BY v.name ORDER BY value DESC LIMIT 6`, [fyStart]);
    out.spendByCategory = await q(`SELECT COALESCE(p.category, 'Other') AS label, SUM(l.amount) AS value FROM document_lines l
      JOIN documents d ON d.id = l.document_id LEFT JOIN products p ON p.id = l.product_id
      WHERE d.doc_type = 'vendor_invoice' AND d.status <> 'Cancelled' AND d.doc_date >= $1 GROUP BY 1 ORDER BY value DESC`, [fyStart]);
    const names = Object.fromEntries((await q("SELECT id, name FROM vendors")).map((r) => [r.id, r.name]));
    const bills = (await billStatus("out")).rows.map((b) => ({ party_id: b.party_id, name: names[b.party_id] || "", day: b.day, amount: b.balance }));
    const ag = aging(bills, {}, today);
    out.payAging = ag.buckets; out.payParties = ag.parties.slice(0, 10);
    out.toPay = ag.parties.reduce((t: number, p: any) => t + p.due, 0);
    out.recentBills = await q(`SELECT id, ref_no, doc_no, to_char(doc_date, 'YYYY-MM-DD') AS doc_date, party_name, total_amount, status FROM documents
      WHERE doc_type = 'vendor_invoice' ORDER BY doc_date DESC NULLS LAST, id DESC LIMIT 8`);
  }
  if (view === "store" || view === "admin") {
    const stock = await q(`SELECT p.id, p.code, p.name, p.category, p.uom, COALESCE(f.balance, 0) AS balance
      FROM products p LEFT JOIN (${STOCK_SUM}) f ON f.product_id = p.id WHERE p.active = 1 AND p.category <> 'SV' ORDER BY p.code`);
    out.stock = stock.map((r) => ({ ...r, balance: Number(r.balance) }));
    const disp = await q(`SELECT to_char(day, 'YYYY-MM') AS m, -SUM(qty) AS q FROM stock_flow WHERE grp = 'out' AND day >= $1 GROUP BY 1`, [from12]);
    const dby = Object.fromEntries(disp.map((r) => [r.m, Number(r.q)]));
    out.dispatchByMonth = months.map((mm) => dby[mm] || 0);
    const made = await q(`SELECT to_char(move_date, 'YYYY-MM') AS m, SUM(qty) AS q FROM stock_moves WHERE kind = 'Production' AND move_date >= $1 GROUP BY 1`, [from12]);
    const mby = Object.fromEntries(made.map((r) => [r.m, Number(r.q)]));
    out.productionByMonth = months.map((mm) => mby[mm] || 0);
    out.receiptsThisMonth = Number((await one(`SELECT COUNT(DISTINCT d.id) AS n FROM documents d WHERE d.doc_type = 'vendor_invoice' AND d.status <> 'Cancelled'
      AND to_char(d.doc_date, 'YYYY-MM') = $1`, [thisMonth])).n);
    out.recentMoves = await q(`SELECT to_char(MIN(m.move_date), 'YYYY-MM-DD') AS move_date, MIN(m.kind) FILTER (WHERE m.kind <> 'Consumed') AS kind,
        string_agg(p.code || ' ' || (CASE WHEN m.qty > 0 THEN '+' ELSE '' END) || m.qty, ', ' ORDER BY m.id) AS items
      FROM stock_moves m JOIN products p ON p.id = m.product_id GROUP BY m.batch ORDER BY MAX(m.id) DESC LIMIT 6`);
  }
  if ((view === "store" || view === "admin") && c.perms.production !== "none") out.production = await productionNow();
  if (view === "production") {
    const days: string[] = [];
    for (let i = 13; i >= 0; i--) days.push(new Date(Date.parse(today) - i * 86400e3).toISOString().slice(0, 10));
    const daily = await q(`SELECT to_char(log_date, 'YYYY-MM-DD') AS d, SUM(qty) AS q FROM production_logs WHERE log_date >= $1 GROUP BY 1`, [days[0]]);
    const dby = Object.fromEntries(daily.map((r) => [r.d, Number(r.q)]));
    out.days = days; out.madeByDay = days.map((dd) => dby[dd] || 0);
    const made = await q(`SELECT to_char(move_date, 'YYYY-MM') AS m, SUM(qty) AS q FROM stock_moves WHERE kind = 'Production' AND move_date >= $1 GROUP BY 1`, [from12]);
    const mby = Object.fromEntries(made.map((r) => [r.m, Number(r.q)]));
    out.productionByMonth = months.map((mm) => mby[mm] || 0);
    const sumFrom = async (from: string) => Number((await one("SELECT COALESCE(SUM(qty), 0) AS s FROM production_logs WHERE log_date >= $1 AND log_date <= $2", [from, today])).s);
    out.madeToday = await sumFrom(today);
    out.madeWeek = await sumFrom(planRange("week", today).start);
    out.madeMonth = await sumFrom(thisMonth + "-01");
    out.entriesToday = Number((await one("SELECT COUNT(*) AS n FROM production_logs WHERE log_date = $1", [today])).n);
    out.production = await productionNow();
    out.planLines = [];
    for (const period of ["week", "month"]) {
      const pls = await q("SELECT id FROM production_plans WHERE period = $1 AND start_date = $2 ORDER BY module DESC", [period, planRange(period, today).start]);
      if (!pls.length) continue;
      const lines = await q(PLAN_LINES_SQL + " WHERE l.plan_id = ANY($1) ORDER BY l.plan_id, l.line_no, l.id", [pls.map((p) => p.id)]);
      if (!lines.length) continue;
      out.planLines = lines.map((l) => ({ code: l.code, name: l.name, uom: l.uom, planned: Number(l.planned_qty), done: Number(l.done), target: l.target_date, order_no: l.order_no }));
      break;
    }
    out.byShift = await q(`SELECT COALESCE(NULLIF(shift, ''), 'No shift') AS label, SUM(qty) AS value FROM production_logs WHERE log_date >= $1 GROUP BY 1 ORDER BY 2 DESC`, [thisMonth + "-01"]);
    out.topMade = await q(`SELECT p.code || ' · ' || p.name AS label, SUM(g.qty) AS value, p.uom FROM production_logs g JOIN products p ON p.id = g.product_id
      WHERE g.log_date >= $1 GROUP BY p.code, p.name, p.uom ORDER BY value DESC LIMIT 8`, [thisMonth + "-01"]);
    out.recentEntries = await q(`SELECT to_char(g.log_date, 'YYYY-MM-DD') AS log_date, g.shift, g.qty, g.operator, p.code, p.name FROM production_logs g
      JOIN products p ON p.id = g.product_id ORDER BY g.log_date DESC, g.id DESC LIMIT 8`);
  }
  if (view === "admin") {
    out.users = Number((await one("SELECT COUNT(*) AS n FROM users WHERE active = 1")).n);
    out.counts = {
      customers: Number((await one("SELECT COUNT(*) AS n FROM customers WHERE active = 1")).n),
      vendors: Number((await one("SELECT COUNT(*) AS n FROM vendors WHERE active = 1")).n),
      products: Number((await one("SELECT COUNT(*) AS n FROM products WHERE active = 1")).n),
    };
  }
  return json(out);
});

// ---------------------------------------------------------------- load existing data (e.g. Vyapar reports)
// The browser reads the Excel reports and sends clean records. Everything is matched
// to what already exists, so loading the same file twice adds nothing new.
route("POST", "/api/admin/load", async (c) => {
  if (c.user?.role !== "Admin") fail(403, "Only Admin can load data.");
  const b = c.body;
  const arr = (v: any, max: number) => (Array.isArray(v) ? v.slice(0, max) : []);
  const done = { customers: 0, vendors: 0, products: 0, sales: 0, purchases: 0, payments: 0, skipped: 0 };
  const ownState = ((await one("SELECT value FROM settings WHERE key = 'company_gstin'"))?.value || "27").slice(0, 2);
  await tx(async (query) => {
    // parties: match by GSTIN, else by name
    const partyIds: Record<string, Record<string, number>> = { customers: {}, vendors: {} };
    for (const master of ["customers", "vendors"] as const) {
      for (const p of arr(b[master], 2000)) {
        const { values } = cleanMaster(master, { ...p, active: true });
        if (!values.name) continue;
        let row = values.gstin ? (await query(`SELECT id FROM ${master} WHERE gstin = $1 LIMIT 1`, [values.gstin]))[0] : null;
        row ||= (await query(`SELECT id FROM ${master} WHERE lower(name) = lower($1) LIMIT 1`, [values.name]))[0];
        if (row) {
          const fill = Object.fromEntries(Object.entries(values).filter(([k, v]) => v !== null && v !== "" && k !== "name" && k !== "active"));
          const cur = (await query(`SELECT * FROM ${master} WHERE id = $1`, [row.id]))[0];
          await updateMaster(query, master, row.id, Object.fromEntries(Object.entries(fill).filter(([k]) => cur[k] === null || cur[k] === "")));
        } else { row = await insertMaster(query, master, values); done[master]++; }
        partyIds[master][str(p.key)] = row.id;
      }
    }
    // products: match by customer material code, then drawing no, then name
    const productIds: Record<string, number> = {};
    for (const p of arr(b.products, 5000)) {
      const { values } = cleanMaster("products", { ...p, active: true });
      if (!values.name) continue;
      let row = values.customer_part_no ? (await query("SELECT id FROM products WHERE customer_part_no = $1 LIMIT 1", [values.customer_part_no]))[0] : null;
      if (!row && values.drawing_no) row = (await query("SELECT id FROM products WHERE drawing_no = $1 AND category = $2 LIMIT 1", [values.drawing_no, values.category]))[0];
      row ||= (await query("SELECT id FROM products WHERE lower(name) = lower($1) LIMIT 1", [values.name]))[0];
      if (!row) { row = await insertMaster(query, "products", values); done.products++; }
      productIds[str(p.key)] = row.id;
    }
    const payment = async (dir: string, partyId: number, day: string, amount: number, ref: string, mode: string, notes: string) => {
      if (!amount || amount <= 0) return;
      const ex = (await query("SELECT id FROM payments WHERE direction = $1 AND party_id = $2 AND reference = $3", [dir, partyId, ref]))[0];
      if (ex) return;
      await query("INSERT INTO payments (direction, party_id, pay_date, amount, mode, reference, notes, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)",
        [dir, partyId, day, round2(amount), mode, ref, notes, c.user!.id]);
      done.payments++;
    };
    // sales invoices
    const maxNo: Record<string, number> = {};
    for (const s of arr(b.sales, 5000)) {
      const custId = partyIds.customers[str(s.party_key)];
      const day = isoDate(s.date);
      if (!custId || !day || !str(s.inv_no)) { done.skipped++; continue; }
      const m = str(s.inv_no).match(/^[A-Z]*\/(\d{2})-(\d+)$/);
      if (m) maxNo[m[1]] = Math.max(maxNo[m[1]] || 0, Number(m[2]));
      let inv = (await query("SELECT id FROM invoices WHERE inv_no = $1", [s.inv_no]))[0];
      if (!inv) {
        const cust = (await query("SELECT * FROM customers WHERE id = $1", [custId]))[0];
        const lines = arr(s.lines, 200).map((l: any) => ({ ...l, qty: num(l.qty) || 0, rate: num(l.rate) || 0 }));
        const subtotal = round2(lines.reduce((t: number, l: any) => t + l.qty * l.rate, 0));
        const tax = round2(num(s.tax) ?? 0);
        const igstType = str(cust.gstin).slice(0, 2) && str(cust.gstin).slice(0, 2) !== ownState;
        const total = num(s.total) ?? round2(subtotal + tax);
        inv = (await query(`INSERT INTO invoices (inv_no, inv_date, customer_id, po_no, supplier_code, bill_to, ship_to, gstin, pan, tax_type, gst_rate,
            subtotal, cgst, sgst, igst, total, delivery_condition, payment_terms, packing, status, created_by)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,'[]','Issued',$19) RETURNING id`,
          [s.inv_no, day, custId, str(s.po_no) || null, cust.supplier_code, [cust.name, cust.address, [cust.city, cust.state].filter(Boolean).join(", ")].filter(Boolean).join("\n"),
            "", cust.gstin, cust.pan, igstType ? "IGST" : "CGST_SGST", num(s.gst_rate) ?? 18, subtotal,
            igstType ? 0 : round2(tax / 2), igstType ? 0 : round2(tax - round2(tax / 2)), igstType ? tax : 0, total, cust.delivery_condition || "", cust.payment_terms || "", c.user!.id]))[0];
        for (let i = 0; i < lines.length; i++) {
          const l = lines[i];
          await query(`INSERT INTO invoice_lines (invoice_id, line_no, product_id, material_code, part_no, description, hsn, uom, qty, rate, disc, amount)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,0,$11)`,
            [inv.id, i + 1, productIds[str(l.product_key)] || null, str(l.material_code), str(l.part_no), str(l.description), str(l.hsn), str(l.uom).toUpperCase(), l.qty, l.rate, round2(l.qty * l.rate)]);
        }
        done.sales++;
      } else done.skipped++;
      await payment("in", custId, day, num(s.received) || 0, `Old record ${s.inv_no}`, str(s.pay_mode) || "As per old records", "Received before the ERP (payment date not in the old records)");
    }
    for (const [fy, n] of Object.entries(maxNo))
      await query("INSERT INTO counters (name, value) VALUES ($1, $2) ON CONFLICT (name) DO UPDATE SET value = GREATEST(counters.value, EXCLUDED.value)", [`invoice_${fy}`, n]);
    // vendor invoices
    for (const p of arr(b.purchases, 5000)) {
      const venId = partyIds.vendors[str(p.party_key)];
      const day = isoDate(p.date);
      if (!venId || !day || !str(p.doc_no)) { done.skipped++; continue; }
      const ven = (await query("SELECT name, gstin FROM vendors WHERE id = $1", [venId]))[0];
      let doc = (await query("SELECT id FROM documents WHERE doc_type = 'vendor_invoice' AND party_id = $1 AND lower(doc_no) = lower($2)", [venId, p.doc_no]))[0];
      if (!doc) {
        const lines = arr(p.lines, 300).map((l: any) => ({ ...l, qty: num(l.qty) || 0, rate: num(l.rate) || 0 }));
        const subtotal = round2(lines.reduce((t: number, l: any) => t + l.qty * l.rate, 0));
        const total = num(p.total) ?? subtotal;
        const refNo = await nextCode(query, "doc_vendor_invoice", "VIN");
        doc = (await query(`INSERT INTO documents (doc_type, ref_no, doc_no, doc_date, party_id, party_name, party_gstin, subtotal, tax_amount, total_amount, notes, status, created_by)
          VALUES ('vendor_invoice',$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
          [refNo, p.doc_no, day, venId, ven.name, ven.gstin, subtotal, round2(total - subtotal), total, "Loaded from old records",
            (num(p.balance) || 0) <= 0.01 && (num(p.paid) || 0) > 0 ? "Paid" : "Received", c.user!.id]))[0];
        for (let i = 0; i < lines.length; i++) {
          const l = lines[i];
          await query(`INSERT INTO document_lines (document_id, line_no, product_id, party_part_no, description, hsn, qty, uom, rate, amount)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
            [doc.id, i + 1, productIds[str(l.product_key)] || null, str(l.part_no), str(l.description), str(l.hsn), l.qty, str(l.uom).toUpperCase(), l.rate, round2(l.qty * l.rate)]);
        }
        done.purchases++;
      } else done.skipped++;
      await payment("out", venId, day, num(p.paid) || 0, `Old record ${p.doc_no}`, str(p.pay_mode) || "As per old records", "Paid before the ERP (payment date not in the old records)");
    }
  });
  return json({ done });
});

// ---------------------------------------------------------------- sales register
route("GET", "/api/reports/sales", async (c) => {
  require(c, "sales_invoice");
  const sp = new URL(c.req.url).searchParams;
  const from = isoDate(sp.get("from")) || "1900-01-01", to = isoDate(sp.get("to")) || "2999-12-31";
  const rows = await q(`SELECT i.id, i.inv_no, to_char(i.inv_date, 'YYYY-MM-DD') AS inv_date, to_char(i.inv_date, 'YYYY-MM') AS month,
      cu.name AS customer, i.gstin, i.po_no, i.subtotal, i.cgst, i.sgst, i.igst, i.total, i.segment
    FROM invoices i LEFT JOIN customers cu ON cu.id = i.customer_id
    WHERE i.status <> 'Cancelled' AND i.inv_date BETWEEN $1 AND $2 AND ($3 = '' OR i.segment = $3) ORDER BY i.inv_date, i.id`,
    [from, to, sp.get("segment") ? segmentOf(sp.get("segment")) : ""]);
  return json({ rows });
});

// ---------------------------------------------------------------- purchase register
// Vendor invoices by date. Older records may have only a GST total: it is split by the vendor's state.
route("GET", "/api/reports/purchases", async (c) => {
  require(c, "vendor_invoice");
  const sp = new URL(c.req.url).searchParams;
  const from = isoDate(sp.get("from")) || "1900-01-01", to = isoDate(sp.get("to")) || "2999-12-31";
  const settings = Object.fromEntries((await q("SELECT key, value FROM settings WHERE key IN ('company_gstin', 'company_state')")).map((r: any) => [r.key, r.value]));
  const raw = await q(`SELECT d.id, d.ref_no, d.doc_no, to_char(d.doc_date, 'YYYY-MM-DD') AS doc_date, to_char(d.doc_date, 'YYYY-MM') AS month,
      COALESCE(v.name, d.party_name) AS vendor, COALESCE(NULLIF(d.party_gstin, ''), v.gstin) AS gstin, v.state, d.status, d.segment,
      d.tax_type, d.subtotal, d.tax_amount, d.cgst, d.sgst, d.igst, d.total_amount
    FROM documents d LEFT JOIN vendors v ON v.id = d.party_id
    WHERE d.doc_type = 'vendor_invoice' AND d.status <> 'Cancelled' AND d.doc_date BETWEEN $1 AND $2 AND ($3 = '' OR d.segment = $3)
    ORDER BY d.doc_date, d.id`, [from, to, sp.get("segment") ? segmentOf(sp.get("segment")) : ""]);
  const rows = raw.map((r: any) => {
    let cgst = Number(r.cgst || 0), sgst = Number(r.sgst || 0), igst = Number(r.igst || 0);
    const total = Number(r.total_amount || 0);
    const sub = r.subtotal != null ? Number(r.subtotal) : round2(total - Number(r.tax_amount || 0));
    if (!cgst && !sgst && !igst) {
      const tax = Number(r.tax_amount || 0) || (total && sub ? round2(total - sub) : 0);
      if (tax > 0) {
        const t = r.tax_type === "IGST" || r.tax_type === "CGST_SGST" ? r.tax_type : gstTaxType(settings, r.gstin, r.state);
        if (t === "IGST") igst = round2(tax); else { cgst = round2(tax / 2); sgst = round2(tax - cgst); }
      }
    }
    return { id: r.id, ref_no: r.ref_no, inv_no: r.doc_no || "", inv_date: r.doc_date, month: r.month, vendor: r.vendor || "", gstin: r.gstin || "",
      status: r.status, segment: r.segment, subtotal: round2(sub), cgst, sgst, igst, total: total || round2(sub + cgst + sgst + igst) };
  });
  return json({ rows });
});

// ---------------------------------------------------------------- profit & material cost
// What each sold piece used up, from the material per piece (product_bom), opened level by level
// down to bought items. A bought item is valued at its latest purchase rate on or before the sale:
// vendor invoice, else purchase order, else the Purchase rate on the product master.
// Sale value is the invoice line amount before GST.
async function costBook() {
  const products = await q("SELECT id, code, name, category, uom, purchase_rate FROM products");
  const prod = new Map<number, any>(products.map((p: any) => [Number(p.id), p]));
  const bom = new Map<number, { id: number; per: number }[]>();
  for (const b of await q("SELECT product_id, component_id, qty_per FROM product_bom ORDER BY id")) {
    const l = bom.get(Number(b.product_id)) || [];
    l.push({ id: Number(b.component_id), per: Number(b.qty_per) });
    bom.set(Number(b.product_id), l);
  }
  // Purchase rates, oldest first, per item and kind of document.
  const rates = new Map<number, { day: string; rate: number; src: string; ref: string }[]>();
  for (const r of await q(`SELECT l.product_id, to_char(COALESCE(d.doc_date, d.created_at::date), 'YYYY-MM-DD') AS day, l.rate, d.doc_type,
        COALESCE(d.doc_no, d.ref_no) AS ref
      FROM document_lines l JOIN documents d ON d.id = l.document_id
      WHERE d.doc_type IN ('vendor_invoice', 'purchase_order') AND d.status <> 'Cancelled' AND l.product_id IS NOT NULL AND l.rate > 0
      ORDER BY 2, d.id`)) {
    const l = rates.get(Number(r.product_id)) || [];
    l.push({ day: r.day, rate: Number(r.rate), src: r.doc_type === "vendor_invoice" ? "Vendor invoice" : "Purchase order", ref: r.ref || "" });
    rates.set(Number(r.product_id), l);
  }
  const buyRate = (id: number, day: string) => {
    const list = rates.get(id) || [];
    for (const src of ["Vendor invoice", "Purchase order"]) {
      const mine = list.filter((r) => r.src === src);
      if (!mine.length) continue;
      const before = mine.filter((r) => r.day <= day);
      const r = before.length ? before[before.length - 1] : mine[0];
      return { rate: r.rate, src: `${src} ${r.ref} (${r.day.split("-").reverse().join("/")})` };
    }
    const m = Number(prod.get(id)?.purchase_rate || 0);
    return m > 0 ? { rate: m, src: "Product master" } : { rate: 0, src: "" };
  };
  const memo = new Map<string, any>();
  /** Cost of one piece and what it is made of, as on the given day. */
  const unit = (id: number, day: string, path: number[] = []): any => {
    const key = id + "|" + day;
    if (memo.has(key)) return memo.get(key);
    const p = prod.get(id) || { code: "?", name: "Unknown item", category: "", uom: "" };
    const kids = path.includes(id) ? [] : bom.get(id) || [];
    let node: any;
    if (kids.length) {
      const parts = kids.map((k) => { const u = unit(k.id, day, [...path, id]); return { ...u, per: k.per, value: u.cost * k.per }; });
      node = { id, code: p.code, name: p.name, category: p.category, uom: p.uom, made: true, cost: parts.reduce((t, x) => t + x.value, 0),
        missing: parts.some((x) => x.missing), src: "Material per piece", parts };
    } else {
      const b = buyRate(id, day);
      node = { id, code: p.code, name: p.name, category: p.category, uom: p.uom, made: false, cost: b.rate, missing: !(b.rate > 0), src: b.src, parts: [] };
    }
    memo.set(key, node);
    return node;
  };
  /** Bought items used up by qty pieces, added into the map. */
  const leaves = (node: any, qty: number, into: Map<number, any>) => {
    if (!node.made) {
      const m = into.get(node.id) || { id: node.id, code: node.code, name: node.name, category: node.category, uom: node.uom, qty: 0, value: 0, missing: false };
      m.qty += qty; m.value += qty * node.cost; m.missing = m.missing || node.missing;
      into.set(node.id, m);
      return;
    }
    for (const k of node.parts) leaves(k, qty * k.per, into);
  };
  return { prod, bom, unit, leaves };
}

const r2s = (n: number) => Math.round(n * 100) / 100;

async function costedLines(where: string, args: unknown[]) {
  const book = await costBook();
  const lines = await q(`SELECT l.id, l.invoice_id, l.line_no, l.product_id, l.description, l.qty, l.amount, l.rate, l.uom,
      i.inv_no, to_char(i.inv_date, 'YYYY-MM-DD') AS inv_date, cu.name AS customer, i.subtotal
    FROM invoice_lines l JOIN invoices i ON i.id = l.invoice_id LEFT JOIN customers cu ON cu.id = i.customer_id
    WHERE i.status <> 'Cancelled' AND ${where} ORDER BY i.inv_date, i.id, l.line_no`, args);
  const out = lines.map((l: any) => {
    const qty = Number(l.qty || 0), sale = Number(l.amount || 0);
    if (!l.product_id) return { ...l, qty, sale, cost: 0, unit_cost: 0, missing: true, note: "Line not linked to an item", tree: null };
    const u = book.unit(Number(l.product_id), l.inv_date);
    const note = u.missing ? (u.made ? "Some material has no purchase rate" : book.bom.has(Number(l.product_id)) ? "" :
      "No material per piece and no purchase rate") : "";
    return { ...l, qty, sale, cost: u.cost * qty, unit_cost: u.cost, missing: u.missing, note, tree: u };
  });
  return { book, lines: out };
}

route("GET", "/api/reports/costing", async (c) => {
  require(c, "costing");
  const sp = new URL(c.req.url).searchParams;
  const from = isoDate(sp.get("from")) || "1900-01-01", to = isoDate(sp.get("to")) || "2999-12-31";
  const seg = sp.get("segment") ? segmentOf(sp.get("segment")) : "";
  const { book, lines } = await costedLines("i.inv_date BETWEEN $1 AND $2 AND ($3 = '' OR i.segment = $3)", [from, to, seg]);
  const inv = new Map<number, any>(), byProd = new Map<string, any>(), mats = new Map<number, any>();
  for (const l of lines) {
    const iv = inv.get(l.invoice_id) || { id: l.invoice_id, inv_no: l.inv_no, inv_date: l.inv_date, customer: l.customer, sale: 0, cost: 0, missing: false };
    iv.sale += l.sale; iv.cost += l.cost; iv.missing = iv.missing || l.missing;
    inv.set(l.invoice_id, iv);
    const pk = l.product_id ? "p" + l.product_id : "d" + (l.description || "");
    const p = book.prod.get(Number(l.product_id));
    const pr = byProd.get(pk) || { id: l.product_id, code: p?.code || "", name: p?.name || l.description || "", uom: p?.uom || l.uom || "",
      qty: 0, sale: 0, cost: 0, invoices: new Set(), missing: false };
    pr.qty += l.qty; pr.sale += l.sale; pr.cost += l.cost; pr.invoices.add(l.invoice_id); pr.missing = pr.missing || l.missing;
    byProd.set(pk, pr);
    if (l.tree) book.leaves(l.tree, l.qty, mats);
  }
  const fin = (x: any) => ({ ...x, sale: r2s(x.sale), cost: r2s(x.cost), profit: r2s(x.sale - x.cost) });
  return json({
    invoices: [...inv.values()].map(fin),
    products: [...byProd.values()].map((p) => fin({ ...p, invoices: p.invoices.size })).sort((a, b) => b.sale - a.sale),
    materials: [...mats.values()].map((m) => ({ ...m, value: r2s(m.value), rate: m.qty ? m.value / m.qty : 0 })).sort((a, b) => b.value - a.value),
  });
});

route("GET", "/api/reports/costing/invoice/:id", async (c) => {
  require(c, "costing");
  const id = Number(c.params.id);
  const head = await one(`SELECT i.id, i.inv_no, to_char(i.inv_date, 'YYYY-MM-DD') AS inv_date, cu.name AS customer, i.subtotal, i.total, i.status
    FROM invoices i LEFT JOIN customers cu ON cu.id = i.customer_id WHERE i.id = $1`, [id]);
  if (!head) fail(404, "Invoice not found");
  const { book, lines } = await costedLines("i.id = $1", [id]);
  const mats = new Map<number, any>();
  for (const l of lines) if (l.tree) book.leaves(l.tree, l.qty, mats);
  return json({ invoice: head, lines, materials: [...mats.values()].sort((a, b) => b.value - a.value) });
});

route("GET", "/api/reports/costing/product/:id", async (c) => {
  require(c, "costing");
  const id = Number(c.params.id);
  const sp = new URL(c.req.url).searchParams;
  const from = isoDate(sp.get("from")) || "1900-01-01", to = isoDate(sp.get("to")) || "2999-12-31";
  const { book, lines } = await costedLines("l.product_id = $1 AND i.inv_date BETWEEN $2 AND $3", [id, from, to]);
  const p = book.prod.get(id) || fail(404, "Item not found");
  const sheet = book.unit(id, todayIso());
  const mats = new Map<number, any>();
  book.leaves(sheet, 1, mats);
  return json({ product: { id, code: p.code, name: p.name, uom: p.uom, category: p.category }, sheet,
    perPiece: [...mats.values()].sort((a, b) => b.value - a.value), sales: lines.map(({ tree, ...l }: any) => l) });
});

// ---------------------------------------------------------------- e-way bill
// The browser builds the e-way bill upload file; we hand it the data and keep the transport details.
const EWAY_KINDS: Record<string, string> = { invoice: "sales_invoice", delivery_challan: "delivery_challan" };
const EWAY_KEYS = ["reason", "mode", "vehicle_no", "transporter_id", "transporter_name", "distance", "trans_doc_no", "trans_doc_date", "ewb_no", "ewb_date"];

async function ewayRecord(kind: string, id: number) {
  if (kind === "invoice") {
    const inv = await one(`SELECT ${INV_COLS} FROM invoices WHERE id = $1`, [id]);
    if (!inv) fail(404, "Not found");
    const lines = await q(`SELECT l.*, p.name AS product_name, p.gst_rate AS product_gst FROM invoice_lines l
      LEFT JOIN products p ON p.id = l.product_id WHERE l.invoice_id = $1 ORDER BY l.line_no`, [id]);
    const party = inv.customer_id ? await one("SELECT * FROM customers WHERE id = $1", [inv.customer_id]) : null;
    return { doc: inv, lines, party };
  }
  const doc = await one(`SELECT ${DOC_COLS} FROM documents WHERE id = $1 AND doc_type = $2`, [id, kind]);
  if (!doc) fail(404, "Not found");
  const lines = await q(`SELECT l.*, p.name AS product_name, p.gst_rate AS product_gst FROM document_lines l
    LEFT JOIN products p ON p.id = l.product_id WHERE l.document_id = $1 ORDER BY l.line_no`, [id]);
  const party = doc.party_id ? await one("SELECT * FROM customers WHERE id = $1", [doc.party_id]) : null;
  return { doc, lines, party };
}

route("GET", "/api/eway/:kind/:id", async (c) => {
  const mod = EWAY_KINDS[c.params.kind] || fail(404, "E-way bills are made from invoices and delivery challans.");
  require(c, mod);
  return json(await ewayRecord(c.params.kind, Number(c.params.id)));
});

route("PUT", "/api/eway/:kind/:id", async (c) => {
  const mod = EWAY_KINDS[c.params.kind] || fail(404, "E-way bills are made from invoices and delivery challans.");
  require(c, mod, "edit");
  const id = Number(c.params.id);
  const rec = await ewayRecord(c.params.kind, id);
  const e: Record<string, any> = { ...(rec.doc.eway || {}) };
  for (const k of EWAY_KEYS) if (k in (c.body || {})) e[k] = str(c.body[k]);
  if (e.vehicle_no) e.vehicle_no = e.vehicle_no.toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (e.ewb_no) {
    e.ewb_no = e.ewb_no.replace(/\D/g, "");
    if (e.ewb_no.length !== 12) fail(400, "The e-way bill number has 12 digits.");
  }
  const table = c.params.kind === "invoice" ? "invoices" : "documents";
  await q(`UPDATE ${table} SET eway = $1 WHERE id = $2`, [JSON.stringify(e), id]);
  const km = num(e.distance);
  if (rec.party && km && !rec.party.distance_km) await q("UPDATE customers SET distance_km = $1 WHERE id = $2", [Math.round(km), rec.party.id]);
  return json({ ok: true, eway: e });
});

// ---------------------------------------------------------------- accounts
// Receivable = issued sales invoices - payments in. Payable = vendor invoices - payments out.
const RECV_SQL = `SELECT cu.id, cu.code, cu.name, COALESCE(b.amt, 0) AS billed, COALESCE(p.amt, 0) AS settled,
    COALESCE(b.amt, 0) - COALESCE(p.amt, 0) AS balance, b.last_bill
  FROM customers cu
  LEFT JOIN (SELECT customer_id, SUM(total) AS amt, to_char(MAX(inv_date), 'YYYY-MM-DD') AS last_bill FROM invoices WHERE status <> 'Cancelled' GROUP BY customer_id) b ON b.customer_id = cu.id
  LEFT JOIN (SELECT party_id, SUM(amount) AS amt FROM payments WHERE direction = 'in' GROUP BY party_id) p ON p.party_id = cu.id
  WHERE b.amt IS NOT NULL OR p.amt IS NOT NULL ORDER BY balance DESC, cu.name`;
const PAY_SQL = `SELECT v.id, v.code, v.name, COALESCE(b.amt, 0) AS billed, COALESCE(p.amt, 0) AS settled,
    COALESCE(b.amt, 0) - COALESCE(p.amt, 0) AS balance, b.last_bill
  FROM vendors v
  LEFT JOIN (SELECT party_id, SUM(COALESCE(total_amount, subtotal, 0)) AS amt, to_char(MAX(doc_date), 'YYYY-MM-DD') AS last_bill FROM documents
    WHERE doc_type = 'vendor_invoice' AND status <> 'Cancelled' GROUP BY party_id) b ON b.party_id = v.id
  LEFT JOIN (SELECT party_id, SUM(amount) AS amt FROM payments WHERE direction = 'out' GROUP BY party_id) p ON p.party_id = v.id
  WHERE b.amt IS NOT NULL OR p.amt IS NOT NULL ORDER BY balance DESC, v.name`;

route("GET", "/api/accounts/summary", async (c) => {
  require(c, "accounts");
  return json({ receivable: await q(RECV_SQL), payable: await q(PAY_SQL) });
});

route("GET", "/api/accounts/statement/:dir/:id", async (c) => {
  require(c, "accounts");
  const dir = c.params.dir === "out" ? "out" : "in";
  const id = Number(c.params.id);
  const party = await one(`SELECT id, code, name, gstin, payment_terms FROM ${dir === "in" ? "customers" : "vendors"} WHERE id = $1`, [id]);
  if (!party) fail(404, "Not found");
  const bills = dir === "in"
    ? `SELECT to_char(inv_date, 'YYYY-MM-DD') AS day, 'Invoice' AS kind, inv_no AS ref, po_no AS notes, total AS debit, 0 AS credit, id AS sort2, '#/invoices/' || id AS href, NULL::int AS pay_id
        FROM invoices WHERE customer_id = $1 AND status <> 'Cancelled'`
    : `SELECT to_char(COALESCE(doc_date, created_at::date), 'YYYY-MM-DD') AS day, 'Invoice' AS kind, COALESCE(doc_no, ref_no) AS ref, ref_no AS notes, COALESCE(total_amount, subtotal, 0) AS debit, 0 AS credit, id AS sort2, '#/d/vendor_invoice/' || id AS href, NULL::int AS pay_id
        FROM documents WHERE party_id = $1 AND doc_type = 'vendor_invoice' AND status <> 'Cancelled'`;
  const rows = await q(`SELECT * FROM (${bills}
      UNION ALL SELECT to_char(pay_date, 'YYYY-MM-DD'), 'Payment', COALESCE(mode, '') || COALESCE(' ' || reference, ''), notes, 0, amount, 1000000000 + id, NULL, id
        FROM payments WHERE direction = $2 AND party_id = $1) x ORDER BY day, sort2`, [id, dir]);
  let bal = 0;
  for (const r of rows) { bal += Number(r.debit) - Number(r.credit); r.balance = Math.round(bal * 100) / 100; }
  const st = await billStatus(dir, id);
  return json({ party, rows, balance: Math.round(bal * 100) / 100, bills: st.rows, advance: st.advance[id] || 0 });
});

// Bill-wise status: money tied to a bill counts first; the rest of a party's payments goes to its oldest open bills.
async function billStatus(dir: "in" | "out", partyId: number | null = null) {
  const bills = await q(dir === "in"
    ? `SELECT id, inv_no AS ref, to_char(inv_date, 'YYYY-MM-DD') AS day, customer_id AS party_id, COALESCE(total, 0) AS total, po_no AS note,
        customer_po_id AS order_id
        FROM invoices WHERE status <> 'Cancelled' AND ($1::int IS NULL OR customer_id = $1) ORDER BY inv_date, id`
    : `SELECT d.id, COALESCE(d.doc_no, d.ref_no) AS ref, to_char(COALESCE(d.doc_date, d.created_at::date), 'YYYY-MM-DD') AS day, d.party_id,
        COALESCE(d.total_amount, d.subtotal, 0) AS total, d.ref_no AS note,
        CASE WHEN par.doc_type = 'purchase_order' THEN par.id WHEN par.doc_type = 'grn' THEN par.parent_id END AS order_id
        FROM documents d LEFT JOIN documents par ON par.id = d.parent_id
        WHERE d.doc_type = 'vendor_invoice' AND d.status <> 'Cancelled' AND ($1::int IS NULL OR d.party_id = $1) ORDER BY d.doc_date, d.id`, [partyId]);
  const allocs = await q(`SELECT a.bill_id, SUM(a.amount) AS amt FROM payment_allocations a JOIN payments p ON p.id = a.payment_id
    WHERE p.direction = $1 AND ($2::int IS NULL OR p.party_id = $2) GROUP BY a.bill_id`, [dir, partyId]);
  const loose = await q(`SELECT p.party_id, p.order_id, SUM(p.amount - COALESCE(a.amt, 0)) AS amt FROM payments p
    LEFT JOIN (SELECT payment_id, SUM(amount) AS amt FROM payment_allocations GROUP BY payment_id) a ON a.payment_id = p.id
    WHERE p.direction = $1 AND ($2::int IS NULL OR p.party_id = $2) GROUP BY p.party_id, p.order_id`, [dir, partyId]);
  const linked = Object.fromEntries(allocs.map((r) => [r.bill_id, Number(r.amt)]));
  // money not tied to a bill: advances against an order wait for that order's bills; the rest goes to the oldest bills
  const free: Record<string, number> = {};
  const orderFree: Record<string, number> = {};
  for (const r of loose) {
    const amt = Math.max(0, Number(r.amt));
    if (r.order_id) orderFree[r.order_id] = (orderFree[r.order_id] || 0) + amt;
    else free[r.party_id] = (free[r.party_id] || 0) + amt;
  }
  const orderUsed: Record<string, number> = {};
  const rows = bills.map((b) => {
    const total = round2(Number(b.total));
    const direct = round2(Math.min(total, linked[b.id] || 0));
    const adv = b.order_id ? round2(Math.min(total - direct, orderFree[b.order_id] || 0)) : 0;
    if (adv) { orderFree[b.order_id] = round2(orderFree[b.order_id] - adv); orderUsed[b.order_id] = round2((orderUsed[b.order_id] || 0) + adv); }
    const auto = round2(Math.min(total - direct - adv, free[b.party_id] || 0));
    free[b.party_id] = round2((free[b.party_id] || 0) - auto);
    const paid = round2(direct + adv + auto), balance = round2(total - paid);
    return { ...b, total, direct, advance: adv, auto, paid, balance, pay_status: balance <= 0.5 ? "Paid" : paid > 0 ? "Part paid" : "Unpaid" };
  });
  return { rows, advance: free, orderLeft: orderFree, orderUsed };
}

route("GET", "/api/orders/:id/advance", async (c) => {
  if (!c.user) fail(401, "Please log in.");
  const order = await one("SELECT id, doc_type, party_id, ref_no FROM documents WHERE id = $1 AND doc_type IN ('customer_po', 'purchase_order')", [Number(c.params.id)]);
  if (!order) fail(404, "Not found");
  const dir = order.doc_type === "customer_po" ? "in" : "out";
  const pays = await q(`SELECT id, to_char(pay_date, 'YYYY-MM-DD') AS pay_date, amount, mode, reference FROM payments
    WHERE order_id = $1 AND direction = $2 ORDER BY pay_date, id`, [order.id, dir]);
  if (!pays.length) return json({ total: 0, used: 0, left: 0, payments: [], dir });
  const st = await billStatus(dir as any, order.party_id);
  const total = round2(pays.reduce((t, p) => t + Number(p.amount), 0));
  return json({ total, used: st.orderUsed[order.id] || 0, left: st.orderLeft[order.id] || 0, payments: pays, dir });
});

route("GET", "/api/orders/open/:dir", async (c) => {
  require(c, "accounts");
  const dir = c.params.dir === "out" ? "out" : "in";
  const party = num(new URL(c.req.url).searchParams.get("party"));
  const rows = await q(`SELECT id, ref_no, doc_no, to_char(doc_date, 'YYYY-MM-DD') AS doc_date, total_amount, status FROM documents
    WHERE doc_type = $1 AND party_id = $2 AND status NOT IN ('Cancelled') ORDER BY doc_date DESC NULLS LAST, id DESC LIMIT 100`,
    [dir === "in" ? "customer_po" : "purchase_order", party]);
  return json({ rows });
});

route("GET", "/api/bills/:dir", async (c) => {
  const dir = c.params.dir === "out" ? "out" : "in";
  if (c.perms.accounts === "none" && c.perms[dir === "in" ? "sales_invoice" : "vendor_invoice"] === "none") fail(403, "Not allowed");
  const party = num(new URL(c.req.url).searchParams.get("party"));
  const { rows, advance } = await billStatus(dir, party);
  return json({ rows, advance: party ? advance[party] || 0 : null });
});

route("GET", "/api/bills/:dir/:id", async (c) => {
  const dir = c.params.dir === "out" ? "out" : "in";
  if (!c.user) fail(401, "Please log in.");
  const id = Number(c.params.id);
  const owner = dir === "in" ? await one("SELECT customer_id AS p FROM invoices WHERE id = $1", [id])
    : await one("SELECT party_id AS p FROM documents WHERE id = $1 AND doc_type = 'vendor_invoice'", [id]);
  if (!owner) fail(404, "Not found");
  const { rows } = await billStatus(dir, owner.p);
  const bill = rows.find((r) => r.id === id) || null;
  const payments = await q(`SELECT p.id, to_char(p.pay_date, 'YYYY-MM-DD') AS pay_date, p.mode, p.reference, a.amount FROM payment_allocations a
    JOIN payments p ON p.id = a.payment_id WHERE a.bill_id = $1 AND p.direction = $2 ORDER BY p.pay_date`, [id, dir]);
  return json({ bill, payments });
});

route("GET", "/api/payments/options", async (c) => {
  require(c, "accounts", "edit");
  return json({
    customers: await q("SELECT id, code, name FROM customers WHERE active = 1 ORDER BY name"),
    vendors: await q("SELECT id, code, name FROM vendors WHERE active = 1 ORDER BY name"),
  });
});

route("GET", "/api/payments", async (c) => {
  require(c, "accounts");
  const rows = await q(`SELECT p.id, p.direction, to_char(p.pay_date, 'YYYY-MM-DD') AS pay_date, p.amount, p.mode, p.reference, p.notes, p.party_id,
      CASE WHEN p.direction = 'in' THEN cu.name ELSE v.name END AS party,
      (SELECT string_agg(CASE WHEN p.direction = 'in' THEN i.inv_no ELSE COALESCE(d.doc_no, d.ref_no) END, ', ')
        FROM payment_allocations a LEFT JOIN invoices i ON p.direction = 'in' AND i.id = a.bill_id
        LEFT JOIN documents d ON p.direction = 'out' AND d.id = a.bill_id WHERE a.payment_id = p.id) AS against,
      (SELECT 'Advance for ' || o.ref_no || COALESCE(' (' || NULLIF(o.doc_no, o.ref_no) || ')', '') FROM documents o WHERE o.id = p.order_id) AS order_ref
    FROM payments p LEFT JOIN customers cu ON p.direction = 'in' AND cu.id = p.party_id LEFT JOIN vendors v ON p.direction = 'out' AND v.id = p.party_id
    ORDER BY p.pay_date DESC, p.id DESC LIMIT 300`);
  return json({ rows });
});

route("POST", "/api/payments", async (c) => {
  require(c, "accounts", "edit");
  const b = c.body;
  const dir = b.direction === "out" ? "out" : "in";
  const partyId = num(b.party_id) || fail(400, dir === "in" ? "Pick the customer." : "Pick the vendor.");
  const day = isoDate(b.pay_date) || fail(400, "Date is required.");
  const amount = num(b.amount);
  if (!amount || amount <= 0) fail(400, "Enter the amount.");
  const exists = await one(`SELECT id FROM ${dir === "in" ? "customers" : "vendors"} WHERE id = $1`, [partyId]);
  if (!exists) fail(400, "Party not found.");
  const allocs = (Array.isArray(b.allocations) ? b.allocations : [])
    .map((a: any) => ({ bill_id: num(a.bill_id), amount: round2(num(a.amount) || 0) })).filter((a: any) => a.bill_id && a.amount > 0);
  const tied = round2(allocs.reduce((t: number, a: any) => t + a.amount, 0));
  if (tied > amount + 0.01) fail(400, `The bills ticked add up to ₹ ${tied}, more than the payment of ₹ ${amount}.`);
  if (allocs.length) {
    const { rows } = await billStatus(dir, partyId);
    for (const a of allocs) {
      const bill = rows.find((r) => r.id === a.bill_id) || fail(400, "One of the bills does not belong to this party.");
      const open = round2(bill.total - bill.direct);
      if (a.amount > open + 0.01) fail(400, `Bill ${bill.ref} has only ₹ ${open} left to settle.`);
    }
  }
  const id = await tx(async (query) => {
    let orderId = num(b.order_id);
    if (orderId) {
      const o = (await query("SELECT id FROM documents WHERE id = $1 AND doc_type = $2 AND party_id = $3", [orderId, dir === "in" ? "customer_po" : "purchase_order", partyId]))[0];
      if (!o) fail(400, "That order does not belong to this party.");
    }
    const row = (await query("INSERT INTO payments (direction, party_id, pay_date, amount, mode, reference, notes, created_by, order_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id",
      [dir, partyId, day, amount, str(b.mode) || null, str(b.reference) || null, str(b.notes) || null, c.user!.id, orderId || null]))[0];
    for (const a of allocs) await query("INSERT INTO payment_allocations (payment_id, bill_id, amount) VALUES ($1, $2, $3)", [row.id, a.bill_id, a.amount]);
    return row.id;
  });
  const party = await one(`SELECT name FROM ${dir === "in" ? "customers" : "vendors"} WHERE id = $1`, [partyId]);
  await notify({ module: "accounts", actor: c.user!.id, link: "#/accounts",
    title: dir === "in" ? `💰 Payment received ${rupees(amount)}` : `💸 Payment made ${rupees(amount)}`,
    body: `${dir === "in" ? "From" : "To"} ${party?.name || ""}${str(b.mode) ? ` · ${str(b.mode)}` : ""} · by ${c.user!.full_name}` });
  return json({ id });
});

route("DELETE", "/api/payments/:id", async (c) => {
  require(c, "accounts", "edit");
  await q("UPDATE bank_lines SET status = 'new', payment_id = NULL, posted_as = NULL WHERE payment_id = $1", [Number(c.params.id)]);
  await q("DELETE FROM payments WHERE id = $1", [Number(c.params.id)]);
  return json({ ok: true });
});

// ---------------------------------------------------------------- bank statement
const EXPENSE_CATEGORIES = ["Bank charges", "Salary & wages", "Rent", "Electricity", "GST paid", "TDS / income tax paid",
  "Freight & transport", "Fuel & travel", "Repairs & maintenance", "Office & admin", "Loan / EMI", "Interest paid",
  "Cash withdrawal", "Transfer to own account", "Owner / capital", "Other expense", "Interest received", "Other income"];
const STOP = new Set(["PVT", "LTD", "PRIVATE", "LIMITED", "LLP", "INDIA", "AND", "THE", "COMPANY", "CO", "ENTERPRISES", "INDUSTRIES", "M/S", "MS", "TECH",
  "NEFT", "RTGS", "IMPS", "UPI", "INB", "TRF", "TRANSFER", "FROM", "BY", "TO", "CR", "DR", "CHQ", "CHEQUE", "CLG", "DEP", "PAYMENT", "SBIN", "HDFC", "ICIC", "UTIB"]);
const words = (t: string) => String(t || "").toUpperCase().replace(/[^A-Z ]+/g, " ").split(/\s+/).filter((w) => w.length >= 3 && !STOP.has(w));
const ruleKey = (desc: string) => words(desc).slice(0, 3).join(" ");
const payMode = (desc: string) => (/RTGS/i.test(desc) ? "RTGS" : /NEFT/i.test(desc) ? "NEFT" : /IMPS/i.test(desc) ? "IMPS" : /UPI/i.test(desc) ? "UPI"
  : /CHQ|CHEQUE|CLG|CLEARING/i.test(desc) ? "Cheque" : /CASH|ATM/i.test(desc) ? "Cash" : "Other");
function guessCategory(desc: string, credit: boolean) {
  const d = desc.toUpperCase();
  if (credit) return /INT\.?\s*(PD|PAID|CR)|INTEREST/.test(d) ? "Interest received" : "";
  if (/CHRG|CHARGE|SMS|COMMISSION|FEE|GST ON|AMC|DEBIT CARD|MAINT/.test(d)) return "Bank charges";
  if (/SALARY|SAL |WAGES|PAYROLL/.test(d)) return "Salary & wages";
  if (/GST|CBIC|GSTN/.test(d)) return "GST paid";
  if (/CBDT|TDS|ITNS|INCOME TAX|ADVANCE TAX/.test(d)) return "TDS / income tax paid";
  if (/ATM|CASH W|SELF/.test(d)) return "Cash withdrawal";
  if (/EMI|LOAN/.test(d)) return "Loan / EMI";
  if (/RENT/.test(d)) return "Rent";
  if (/MSEB|MSEDCL|ELECTRIC|POWER|TATA POWER/.test(d)) return "Electricity";
  if (/PETROL|FUEL|HPCL|IOCL|BPCL|FASTAG|TOLL/.test(d)) return "Fuel & travel";
  if (/TRANSPORT|LOGISTIC|COURIER|ROADWAYS|FREIGHT/.test(d)) return "Freight & transport";
  return "";
}

/** Best bills for an amount: exact single bill, then oldest run, then any group, else oldest first. */
function matchAmount(open: any[], amt: number) {
  const near = (x: number) => Math.abs(x - amt) <= 1;
  const one = open.find((b) => near(b.balance));
  if (one) return { exact: true, pick: [{ id: one.id, ref: one.ref, amount: one.balance }] };
  let run = 0;
  for (let i = 0; i < open.length; i++) {
    run = round2(run + open[i].balance);
    if (near(run)) return { exact: true, pick: open.slice(0, i + 1).map((b) => ({ id: b.id, ref: b.ref, amount: b.balance })) };
    if (run > amt + 1) break;
  }
  let best: any[] | null = null, steps = 0;
  const dfs = (i: number, sum: number, chosen: any[]) => {
    if (best || ++steps > 100000) return;
    if (chosen.length && near(sum)) { best = chosen.slice(); return; }
    if (sum > amt + 1 || i >= open.length) return;
    chosen.push(open[i]); dfs(i + 1, sum + open[i].balance, chosen); chosen.pop();
    dfs(i + 1, sum, chosen);
  };
  if (open.length <= 30) dfs(0, 0, []);
  if (best) return { exact: true, pick: (best as any[]).map((b) => ({ id: b.id, ref: b.ref, amount: b.balance })) };
  let left = amt; const pick = [];
  for (const b of open) { if (left <= 0.005) break; const use = round2(Math.min(left, b.balance)); pick.push({ id: b.id, ref: b.ref, amount: use }); left = round2(left - use); }
  return { exact: false, pick };
}

async function bankSuggestions(lines: any[]) {
  const customers = await q("SELECT id, name FROM customers WHERE active = 1");
  const vendors = await q("SELECT id, name FROM vendors WHERE active = 1");
  const rules = Object.fromEntries((await q("SELECT * FROM bank_rules")).map((r) => [r.key, r]));
  const billsIn = (await billStatus("in")).rows.filter((b) => b.balance > 0.5);
  const billsOut = (await billStatus("out")).rows.filter((b) => b.balance > 0.5);
  const unbanked = await q(`SELECT p.id, p.direction, p.party_id, p.amount, to_char(p.pay_date, 'YYYY-MM-DD') AS day FROM payments p
    WHERE NOT EXISTS (SELECT 1 FROM bank_lines b WHERE b.payment_id = p.id)`);
  const byName = (list: any[], desc: string) => {
    const dw = new Set(words(desc));
    const flat = String(desc).toUpperCase().replace(/[^A-Z]/g, "");
    let best: any = null, score = 0;
    for (const c of list) {
      const nw = words(c.name);
      let sc = nw.filter((w) => dw.has(w)).length * 2;
      const head = nw.join("").slice(0, 8);
      if (head.length >= 6 && flat.includes(head)) sc += 3;
      if (sc > score) { score = sc; best = c; }
    }
    return score >= 2 ? best : null;
  };
  const usedPay = new Set<number>();
  const others = await q(`SELECT l.id, l.account_id, a.name AS account, to_char(l.txn_date, 'YYYY-MM-DD') AS day, l.debit, l.credit FROM bank_lines l
    JOIN bank_accounts a ON a.id = l.account_id WHERE l.status = 'new'`);
  return lines.map((l) => {
    const credit = Number(l.credit) > 0;
    const amt = round2(credit ? Number(l.credit) : Number(l.debit));
    const dir = credit ? "in" : "out";
    const rule = rules[ruleKey(l.description)];
    // 1. a payment already typed in by hand for this amount (within a week)
    const same = unbanked.find((p) => !usedPay.has(p.id) && p.direction === dir && Math.abs(Number(p.amount) - amt) <= 1
      && Math.abs(daysBetween(p.day, l.txn_date)) <= 7);
    if (same) { usedPay.add(same.id); return { kind: "link", payment_id: same.id, party_id: same.party_id, why: "A payment for this amount is already entered" }; }
    // 1b. the opposite entry on another own account: a transfer between accounts
    const twin = others.find((o) => o.account_id !== l.account_id && Math.abs(Number(credit ? o.debit : o.credit) - amt) <= 0.5
      && Math.abs(daysBetween(o.day, l.txn_date)) <= 5);
    if (twin) return { kind: "transfer", account_id: twin.account_id, why: `Same amount on ${twin.account} statement` };
    // 2. customer / vendor by name, by a remembered rule, or by an exact bill amount
    const list = credit ? customers : vendors, bills = credit ? billsIn : billsOut;
    let party = rule && rule.kind === dir ? list.find((c) => c.id === rule.party_id) : null;
    let why = party ? "Same as last time" : "";
    if (!party) { party = byName(list, l.description); if (party) why = "Name found in the description"; }
    if (!party) {
      const hit = bills.find((b) => Math.abs(b.balance - amt) <= 1);
      if (hit) { party = list.find((c) => c.id === hit.party_id); why = `Amount matches ${hit.ref}`; }
    }
    if (party) {
      const m = matchAmount(bills.filter((b) => b.party_id === party.id), amt);
      return { kind: dir, party_id: party.id, allocations: m.pick, exact: m.exact, why };
    }
    // 3. bank charges, salary, taxes ... from the words in the description
    if (rule && (rule.kind === "expense" || rule.kind === "ignore")) return { kind: rule.kind, category: rule.category, why: "Same as last time" };
    const cat = guessCategory(l.description, credit);
    if (cat) return { kind: "expense", category: cat, why: "From the description" };
    return { kind: "", why: "" };
  });
}

route("GET", "/api/bank", async (c) => {
  require(c, "accounts");
  const sp = new URL(c.req.url).searchParams;
  const status = sp.get("status") === "done" ? "done" : "new";
  const account = num(sp.get("account"));
  const from = isoDate(sp.get("from")), to = isoDate(sp.get("to")), text = str(sp.get("q"));
  const where = [status === "new" ? "l.status = 'new'" : "l.status <> 'new'"], args: any[] = [];
  if (account) { args.push(account); where.push(`l.account_id = $${args.length}`); }
  if (from) { args.push(from); where.push(`l.txn_date >= $${args.length}`); }
  if (to) { args.push(to); where.push(`l.txn_date <= $${args.length}`); }
  if (text) { args.push(`%${text}%`); where.push(`(l.description ILIKE $${args.length} OR l.ref ILIKE $${args.length} OR l.posted_as ILIKE $${args.length})`); }
  const lines = await q(`SELECT l.id, to_char(l.txn_date, 'YYYY-MM-DD') AS txn_date, l.description, l.ref, l.debit, l.credit, l.balance, l.status, l.payment_id,
      l.expense_id, l.posted_as, l.account_id, a.name AS account
    FROM bank_lines l LEFT JOIN bank_accounts a ON a.id = l.account_id WHERE ${where.join(" AND ")}
    ORDER BY l.txn_date ${status === "new" ? "" : "DESC"}, l.id ${status === "new" ? "" : "DESC"} LIMIT 1000`, args);
  const suggestions = status === "new" ? await bankSuggestions(lines) : [];
  return json({
    lines: lines.map((l, i) => ({ ...l, suggest: suggestions[i] || null })),
    accounts: await q("SELECT id, name, bank_name, account_no, active FROM bank_accounts ORDER BY active DESC, name"),
    customers: await q("SELECT id, name FROM customers WHERE active = 1 ORDER BY name"),
    vendors: await q("SELECT id, name FROM vendors WHERE active = 1 ORDER BY name"),
    categories: EXPENSE_CATEGORIES,
    bills: status === "new" ? { in: (await billStatus("in")).rows.filter((b) => b.balance > 0.5), out: (await billStatus("out")).rows.filter((b) => b.balance > 0.5) } : { in: [], out: [] },
  });
});

// ---------------------------------------------------------------- bank accounts
const cleanAccount = (b: any) => {
  const name = str(b.name).slice(0, 80) || fail(400, "Give the account a short name, e.g. HDFC current.");
  const opening = b.opening_balance === "" || b.opening_balance === null || b.opening_balance === undefined ? null : num(b.opening_balance);
  if (opening === null && str(b.opening_balance)) fail(400, "Opening balance must be a number.");
  return [name, str(b.bank_name).slice(0, 80) || null, str(b.account_no).slice(0, 40) || null, str(b.ifsc).toUpperCase().slice(0, 20) || null,
    str(b.branch).slice(0, 80) || null, opening, isoDate(b.opening_date), b.active === 0 || b.active === "0" || b.active === false ? 0 : 1, str(b.notes).slice(0, 300) || null];
};

/** Balance of each account: opening (typed in, or worked out from the first statement line) + money in - money out. */
async function accountBalances() {
  const accounts = await q(`SELECT id, name, bank_name, account_no, ifsc, branch, opening_balance, to_char(opening_date, 'YYYY-MM-DD') AS opening_date, active, notes
    FROM bank_accounts ORDER BY active DESC, name`);
  const stats = await q(`SELECT account_id, COUNT(*) AS n, SUM(credit) AS cr, SUM(debit) AS dr, COUNT(*) FILTER (WHERE status = 'new') AS pending,
      to_char(MIN(txn_date), 'YYYY-MM-DD') AS first_day, to_char(MAX(txn_date), 'YYYY-MM-DD') AS last_day FROM bank_lines GROUP BY account_id`);
  const firsts = await q(`SELECT DISTINCT ON (account_id) account_id, credit, debit, balance FROM bank_lines ORDER BY account_id, txn_date, id`);
  const lasts = await q(`SELECT DISTINCT ON (account_id) account_id, balance, to_char(txn_date, 'YYYY-MM-DD') AS day FROM bank_lines
    WHERE balance IS NOT NULL ORDER BY account_id, txn_date DESC, id DESC`);
  return accounts.map((a) => {
    const st = stats.find((x) => x.account_id === a.id) || {};
    const f = firsts.find((x) => x.account_id === a.id), l = lasts.find((x) => x.account_id === a.id);
    const fromStatement = a.opening_balance === null && f && f.balance !== null;
    const opening = round2(a.opening_balance !== null ? Number(a.opening_balance) : fromStatement ? Number(f.balance) - Number(f.credit) + Number(f.debit) : 0);
    const book = round2(opening + Number(st.cr || 0) - Number(st.dr || 0));
    const bank = l ? round2(Number(l.balance)) : null;
    return { ...a, opening, opening_from_statement: !!fromStatement, lines: Number(st.n || 0), pending: Number(st.pending || 0), money_in: round2(Number(st.cr || 0)),
      money_out: round2(Number(st.dr || 0)), first_day: st.first_day || null, last_day: st.last_day || null, balance: book, bank_balance: bank, bank_balance_day: l?.day || null,
      difference: bank === null ? null : round2(bank - book) };
  });
}

route("GET", "/api/bank/accounts", async (c) => {
  require(c, "accounts");
  const accounts = await accountBalances();
  // payments typed in on Accounts (not cash) that no statement line shows yet: cheques not cleared, entries not uploaded yet
  const unbanked = await q(`SELECT p.id, p.direction, to_char(p.pay_date, 'YYYY-MM-DD') AS pay_date, p.amount, p.mode, p.reference,
      CASE WHEN p.direction = 'in' THEN cu.name ELSE v.name END AS party
    FROM payments p LEFT JOIN customers cu ON p.direction = 'in' AND cu.id = p.party_id LEFT JOIN vendors v ON p.direction = 'out' AND v.id = p.party_id
    WHERE COALESCE(p.mode, '') <> 'Cash' AND NOT EXISTS (SELECT 1 FROM bank_lines b WHERE b.payment_id = p.id)
    ORDER BY p.pay_date DESC, p.id DESC LIMIT 200`);
  return json({ accounts, unbanked });
});

route("POST", "/api/bank/accounts", async (c) => {
  require(c, "accounts", "edit");
  const v = cleanAccount(c.body || {});
  const row = await one("INSERT INTO bank_accounts (name, bank_name, account_no, ifsc, branch, opening_balance, opening_date, active, notes) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id", v);
  return json({ id: row.id });
});

route("PUT", "/api/bank/accounts/:id", async (c) => {
  require(c, "accounts", "edit");
  const v = cleanAccount(c.body || {});
  const res = await q("UPDATE bank_accounts SET name=$1, bank_name=$2, account_no=$3, ifsc=$4, branch=$5, opening_balance=$6, opening_date=$7, active=$8, notes=$9 WHERE id=$10 RETURNING id",
    [...v, Number(c.params.id)]);
  if (!res.length) fail(404, "Account not found.");
  return json({ ok: true });
});

route("DELETE", "/api/bank/accounts/:id", async (c) => {
  require(c, "accounts", "edit");
  const id = Number(c.params.id);
  const used = await one("SELECT COUNT(*) AS n FROM bank_lines WHERE account_id = $1", [id]);
  if (Number(used.n)) fail(400, `This account has ${used.n} statement entries. Mark it inactive instead, or delete its entries first.`);
  await q("DELETE FROM bank_accounts WHERE id = $1", [id]);
  return json({ ok: true });
});

/** One account's entries with a running balance, checked against the bank's own balance column. */
route("GET", "/api/bank/accounts/:id/statement", async (c) => {
  require(c, "accounts");
  const id = Number(c.params.id);
  const acc = (await accountBalances()).find((a) => a.id === id) || fail(404, "Account not found.");
  const sp = new URL(c.req.url).searchParams;
  const from = isoDate(sp.get("from")) || "1900-01-01", to = isoDate(sp.get("to")) || "2999-12-31";
  const before = await one("SELECT COALESCE(SUM(credit - debit), 0) AS net FROM bank_lines WHERE account_id = $1 AND txn_date < $2", [id, from]);
  const rows = await q(`SELECT id, to_char(txn_date, 'YYYY-MM-DD') AS txn_date, description, ref, debit, credit, balance, status, posted_as
    FROM bank_lines WHERE account_id = $1 AND txn_date BETWEEN $2 AND $3 ORDER BY txn_date, id`, [id, from, to]);
  const opening = round2(acc.opening + Number(before.net));
  let run = opening, cr = 0, dr = 0, mismatches = 0;
  for (const r of rows) {
    run = round2(run + Number(r.credit) - Number(r.debit)); cr += Number(r.credit); dr += Number(r.debit);
    r.running = run;
    r.check = r.balance === null ? null : Math.abs(Number(r.balance) - run) <= 0.5;
    if (r.check === false) mismatches++;
  }
  return json({ account: acc, from, to, opening, closing: run, money_in: round2(cr), money_out: round2(dr), mismatches, rows });
});

/** Removes entries still waiting in To match (a wrong file, or the wrong account picked). */
route("POST", "/api/bank/lines/delete", async (c) => {
  require(c, "accounts", "edit");
  const ids = (Array.isArray(c.body?.ids) ? c.body.ids : []).map(Number).filter(Boolean);
  if (!ids.length) fail(400, "Tick the entries to delete.");
  const res = await q("DELETE FROM bank_lines WHERE id = ANY($1::int[]) AND status = 'new' RETURNING id", [ids]);
  return json({ deleted: res.length });
});

route("POST", "/api/bank/upload", async (c) => {
  require(c, "accounts", "edit");
  let accountId = num(c.body?.account_id);
  if (!accountId) {
    // no account picked: use the only active one, or make the first one
    const active = await q("SELECT id FROM bank_accounts WHERE active = 1");
    if (active.length > 1) fail(400, "Pick the bank account this statement is for.");
    accountId = active.length ? active[0].id : (await one("INSERT INTO bank_accounts (name) VALUES ('Main bank account') RETURNING id")).id;
  }
  if (!(await one("SELECT id FROM bank_accounts WHERE id = $1", [accountId]))) fail(400, "Bank account not found.");
  let rows = Array.isArray(c.body?.rows) ? c.body.rows.slice(0, 5000) : [];
  // many banks list the newest entry first: store oldest first so the running balance reads in order
  const days = rows.map((r: any) => isoDate(r.date)).filter(Boolean);
  if (days.length > 1 && days[0] > days[days.length - 1]) rows = rows.slice().reverse();
  let added = 0, skipped = 0;
  for (const r of rows) {
    const day = isoDate(r.date);
    const debit = round2(Math.abs(num(r.debit) || 0)), credit = round2(Math.abs(num(r.credit) || 0));
    if (!day || (!debit && !credit)) { skipped++; continue; }
    const res = await q(`INSERT INTO bank_lines (txn_date, description, ref, debit, credit, balance, file_name, created_by, account_id)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING RETURNING id`,
      [day, str(r.description).slice(0, 500), str(r.ref).slice(0, 100) || null, debit, credit, num(r.balance), str(c.body.file).slice(0, 200), c.user!.id, accountId]);
    if (res.length) added++; else skipped++;
  }
  return json({ added, skipped });
});

route("POST", "/api/bank/post", async (c) => {
  require(c, "accounts", "edit");
  const items = Array.isArray(c.body?.items) ? c.body.items : [];
  let done = 0;
  const errors: string[] = [];
  for (const it of items) {
    try {
      await tx(async (query) => {
        const l = (await query("SELECT *, to_char(txn_date, 'YYYY-MM-DD') AS day FROM bank_lines WHERE id = $1 FOR UPDATE", [num(it.id)]))[0];
        if (!l || l.status !== "new") return;
        const credit = Number(l.credit) > 0, amt = round2(credit ? Number(l.credit) : Number(l.debit)), dir = credit ? "in" : "out";
        const label = `${l.day} ${String(l.description).slice(0, 40)}`;
        let postedAs = "", payId: number | null = null, expId: number | null = null, status = "done";
        if (it.kind === "link") {
          const pay = (await query("SELECT p.*, COALESCE(c.name, v.name) AS pname FROM payments p LEFT JOIN customers c ON p.direction = 'in' AND c.id = p.party_id LEFT JOIN vendors v ON p.direction = 'out' AND v.id = p.party_id WHERE p.id = $1", [num(it.payment_id)]))[0];
          if (!pay || pay.direction !== dir) throw new Error(`${label}: that payment is not a match.`);
          payId = pay.id; postedAs = `Matched to payment entered earlier · ${pay.pname}`;
        } else if (it.kind === "in" || it.kind === "out") {
          if (it.kind !== dir) throw new Error(`${label}: money ${credit ? "received" : "paid"} cannot be posted the other way.`);
          const partyId = num(it.party_id);
          const party = partyId ? (await query(`SELECT id, name FROM ${dir === "in" ? "customers" : "vendors"} WHERE id = $1`, [partyId]))[0] : null;
          if (!party) throw new Error(`${label}: pick the ${dir === "in" ? "customer" : "vendor"}.`);
          const allocs = (Array.isArray(it.allocations) ? it.allocations : []).map((a: any) => ({ bill_id: num(a.id ?? a.bill_id), amount: round2(num(a.amount) || 0) }))
            .filter((a: any) => a.bill_id && a.amount > 0);
          if (allocs.reduce((t: number, a: any) => t + a.amount, 0) > amt + 0.01) throw new Error(`${label}: bills add up to more than the amount.`);
          const orderId = num(it.order_id);
          if (orderId && !(await query("SELECT 1 FROM documents WHERE id = $1 AND party_id = $2 AND doc_type = $3", [orderId, party.id, dir === "in" ? "customer_po" : "purchase_order"])).length)
            throw new Error(`${label}: that order does not belong to ${party.name}.`);
          payId = (await query("INSERT INTO payments (direction, party_id, pay_date, amount, mode, reference, notes, created_by, order_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id",
            [dir, party.id, l.day, amt, payMode(l.description), l.ref || null, "Bank: " + String(l.description).slice(0, 200), c.user!.id, orderId || null]))[0].id;
          for (const a of allocs) await query("INSERT INTO payment_allocations (payment_id, bill_id, amount) VALUES ($1, $2, $3)", [payId, a.bill_id, a.amount]);
          postedAs = `${dir === "in" ? "Received from" : "Paid to"} ${party.name}${allocs.length ? "" : " (on account)"}`;
          const key = ruleKey(l.description);
          if (key) await query("INSERT INTO bank_rules (key, kind, party_id, category, updated_at) VALUES ($1, $2, $3, NULL, NOW()) ON CONFLICT (key) DO UPDATE SET kind = EXCLUDED.kind, party_id = EXCLUDED.party_id, category = NULL, updated_at = NOW()", [key, dir, party.id]);
        } else if (it.kind === "expense") {
          const cat = str(it.category);
          if (!EXPENSE_CATEGORIES.includes(cat)) throw new Error(`${label}: pick what this is.`);
          expId = (await query("INSERT INTO expenses (day, direction, category, amount, description, bank_line_id, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id",
            [l.day, dir, cat, amt, String(l.description).slice(0, 300), l.id, c.user!.id]))[0].id;
          postedAs = cat;
          const key = ruleKey(l.description);
          if (key) await query("INSERT INTO bank_rules (key, kind, party_id, category, updated_at) VALUES ($1, 'expense', NULL, $2, NOW()) ON CONFLICT (key) DO UPDATE SET kind = 'expense', party_id = NULL, category = EXCLUDED.category, updated_at = NOW()", [key, cat]);
        } else if (it.kind === "transfer") {
          const other = (await query("SELECT id, name FROM bank_accounts WHERE id = $1", [num(it.account_id)]))[0];
          if (!other || other.id === l.account_id) throw new Error(`${label}: pick the other bank account.`);
          const mine = (await query("SELECT name FROM bank_accounts WHERE id = $1", [l.account_id]))[0];
          postedAs = credit ? `Transfer from ${other.name}` : `Transfer to ${other.name}`;
          // the same money on the other account's statement is closed too
          const twin = (await query(`SELECT id FROM bank_lines WHERE account_id = $1 AND status = 'new' AND ${credit ? "debit" : "credit"} BETWEEN $2::float8 - 0.5 AND $2::float8 + 0.5
            AND ABS(txn_date - $3::date) <= 5 ORDER BY ABS(txn_date - $3::date), id LIMIT 1 FOR UPDATE`, [other.id, amt, l.day]))[0];
          if (twin) {
            await query("UPDATE bank_lines SET status = 'done', posted_as = $1, transfer_line_id = $2 WHERE id = $3",
              [credit ? `Transfer to ${mine?.name || "own account"}` : `Transfer from ${mine?.name || "own account"}`, l.id, twin.id]);
            await query("UPDATE bank_lines SET transfer_line_id = $1 WHERE id = $2", [twin.id, l.id]);
          }
        } else if (it.kind === "ignore") {
          status = "ignored"; postedAs = "Ignored";
        } else return;
        await query("UPDATE bank_lines SET status = $1, payment_id = $2, expense_id = $3, posted_as = $4 WHERE id = $5", [status, payId, expId, postedAs, l.id]);
        done++;
      });
    } catch (e: any) { errors.push(e.message); }
  }
  return json({ done, errors });
});

route("POST", "/api/bank/undo/:id", async (c) => {
  require(c, "accounts", "edit");
  await tx(async (query) => {
    const l = (await query("SELECT * FROM bank_lines WHERE id = $1 FOR UPDATE", [Number(c.params.id)]))[0] || fail(404, "Not found");
    // a payment created from this line is removed; one that was typed in earlier and only matched is kept
    if (l.payment_id && String(l.posted_as || "").indexOf("Matched to payment") !== 0) await query("DELETE FROM payments WHERE id = $1", [l.payment_id]);
    if (l.expense_id) await query("DELETE FROM expenses WHERE id = $1", [l.expense_id]);
    const ids = [l.id, ...(l.transfer_line_id ? [l.transfer_line_id] : [])];
    await query("UPDATE bank_lines SET status = 'new', payment_id = NULL, expense_id = NULL, posted_as = NULL, transfer_line_id = NULL WHERE id = ANY($1::int[])", [ids]);
  });
  return json({ ok: true });
});

route("GET", "/api/expenses", async (c) => {
  require(c, "accounts");
  const sp = new URL(c.req.url).searchParams;
  const from = isoDate(sp.get("from")) || "1900-01-01", to = isoDate(sp.get("to")) || "2999-12-31";
  const rows = await q(`SELECT e.id, to_char(e.day, 'YYYY-MM-DD') AS day, e.direction, e.category, e.amount, e.description, e.bank_line_id,
      COALESCE(e.paid_by, CASE WHEN e.bank_line_id IS NULL THEN 'Cash' ELSE 'Bank' END) AS paid_by, a.name AS account
    FROM expenses e LEFT JOIN bank_lines l ON l.id = e.bank_line_id LEFT JOIN bank_accounts a ON a.id = l.account_id
    WHERE e.day BETWEEN $1 AND $2 ORDER BY e.day DESC, e.id DESC`, [from, to]);
  const byCat = await q(`SELECT category, direction, SUM(amount) AS total, COUNT(*) AS n FROM expenses WHERE day BETWEEN $1 AND $2
    GROUP BY category, direction ORDER BY total DESC`, [from, to]);
  return json({ rows, byCat, categories: EXPENSE_CATEGORIES });
});

/** An expense or other income paid / received in cash, which no bank statement will show. */
route("POST", "/api/expenses", async (c) => {
  require(c, "accounts", "edit");
  const b = c.body || {};
  const day = isoDate(b.day) || fail(400, "Date is required.");
  const cat = str(b.category);
  if (!EXPENSE_CATEGORIES.includes(cat)) fail(400, "Pick the category.");
  const amount = round2(num(b.amount) || 0);
  if (amount <= 0) fail(400, "Enter the amount.");
  const dir = b.direction === "in" ? "in" : "out";
  const row = await one("INSERT INTO expenses (day, direction, category, amount, description, paid_by, created_by) VALUES ($1,$2,$3,$4,$5,'Cash',$6) RETURNING id",
    [day, dir, cat, amount, str(b.description).slice(0, 300) || null, c.user!.id]);
  return json({ id: row.id });
});

route("DELETE", "/api/expenses/:id", async (c) => {
  require(c, "accounts", "edit");
  const e = await one("SELECT id, bank_line_id FROM expenses WHERE id = $1", [Number(c.params.id)]);
  if (!e) fail(404, "Not found.");
  if (e.bank_line_id) fail(400, "This came from the bank statement. Use Undo on the Done tab instead.");
  await q("DELETE FROM expenses WHERE id = $1", [e.id]);
  return json({ ok: true });
});

// ---------------------------------------------------------------- notifications (bell + pop-ups)
const meOnly = (c: Ctx) => c.user || fail(401, "Please log in.");

route("GET", "/api/notifications", async (c) => {
  const u: any = meOnly(c);
  const after = Number(new URL(c.req.url).searchParams.get("after") || 0);
  const mods = feedModules(u.role, c.perms, u.notif_off || "");
  const rows = await q(`SELECT id, module, title, body, link, created_at FROM notifications
    WHERE id > $3 AND (user_id = $1 OR (user_id IS NULL AND module = ANY($2) AND COALESCE(actor_id, 0) <> $1))
    ORDER BY id DESC LIMIT 40`, [u.id, mods, after]);
  const kinds = Object.entries(NOTIFY_KINDS).filter(([m]) => u.role === "Admin" || (c.perms[m] && c.perms[m] !== "none"))
    .map(([key, label]) => ({ key, label, on: !String(u.notif_off || "").split(",").includes(key) }));
  const devices = (await one("SELECT COUNT(*)::int AS n FROM push_subscriptions WHERE user_id = $1", [u.id]))?.n || 0;
  return json({ rows, seen: u.notif_seen_id || 0, unread: await unreadCount(u, c.perms), kinds, devices });
});

route("POST", "/api/notifications/seen", async (c) => {
  const u: any = meOnly(c);
  const upto = Math.max(Number(c.body.upto) || 0, 0);
  await q("UPDATE users SET notif_seen_id = GREATEST(notif_seen_id, $1) WHERE id = $2", [upto, u.id]);
  return json({ ok: true });
});

route("PUT", "/api/notifications/prefs", async (c) => {
  const u: any = meOnly(c);
  const off = (Array.isArray(c.body.off) ? c.body.off : []).filter((k: string) => k in NOTIFY_KINDS);
  await q("UPDATE users SET notif_off = $1 WHERE id = $2", [off.join(","), u.id]);
  return json({ ok: true });
});

route("GET", "/api/push/key", async (c) => {
  meOnly(c);
  return json({ key: (await vapidKeys()).publicKey });
});

route("POST", "/api/push/subscribe", async (c) => {
  const u: any = meOnly(c);
  const s = c.body?.subscription || {};
  const endpoint = str(s.endpoint), p256dh = str(s.keys?.p256dh), auth = str(s.keys?.auth);
  if (!/^https:\/\//.test(endpoint) || !p256dh || !auth) fail(400, "This browser did not give a valid push address.");
  await q(`INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth, device) VALUES ($1,$2,$3,$4,$5)
    ON CONFLICT (endpoint) DO UPDATE SET user_id = EXCLUDED.user_id, p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth, device = EXCLUDED.device`,
    [u.id, endpoint, p256dh, auth, str(c.body.device).slice(0, 120) || null]);
  return json({ ok: true });
});

route("POST", "/api/push/unsubscribe", async (c) => {
  const u: any = meOnly(c);
  await q("DELETE FROM push_subscriptions WHERE user_id = $1 AND endpoint = $2", [u.id, str(c.body.endpoint)]);
  return json({ ok: true });
});

route("POST", "/api/notifications/test", async (c) => {
  const u: any = meOnly(c);
  await notify({ module: "test", onlyUser: u.id, link: "#/", title: "🔔 Test alert from Ray Precicomp ERP",
    body: "Notifications are working on this device. You will get alerts like this for new orders, invoices, payments and production." });
  return json({ ok: true });
});

// ---------------------------------------------------------------- proforma invoices
// A proforma asks the customer to pay before dispatch: the advance as per the payment terms, or the balance
// still due after what was already received. Made from a quotation, a sales order or a sales invoice.
const PF_SOURCES: Record<string, string> = { quotation: "Quotation", customer_po: "Sales Order", invoice: "Sales Invoice" };
const PF_KINDS = ["advance", "balance", "full", "other"];
const PF_COLS = `id, pi_no, to_char(pi_date, 'YYYY-MM-DD') AS pi_date, source_type, source_id, source_ref, customer_id, party_name, party_gstin,
  po_no, to_char(po_date, 'YYYY-MM-DD') AS po_date, lines, tax_type, subtotal, cgst, sgst, igst, total, received, kind, advance_pct,
  amount_due, terms, notes, status, created_at`;

/** "50% advance", "Advance 30 %", "100% adv" -> { pct, text } from the first text that has one. */
function advanceFromTerms(texts: unknown[]) {
  for (const t of texts) {
    const s = str(t);
    if (!s) continue;
    const m = s.match(/(\d{1,3}(?:\.\d+)?)\s*%\s*(?:of\s+[\w\s]{0,20}?)?(?:advance|adv\b)/i) || s.match(/(?:advance|adv\b)[^%\d\n]{0,30}(\d{1,3}(?:\.\d+)?)\s*%/i);
    if (m && Number(m[1]) > 0 && Number(m[1]) <= 100) {
      const line = s.split(/\n/).find((x) => x.includes(m[0])) || m[0];
      return { pct: Number(m[1]), text: line.trim().slice(0, 200) };
    }
  }
  return { pct: null as number | null, text: "" };
}

/** Money received from the customer against sales orders (advances + what their invoices got paid). */
async function receivedForOrders(orderIds: number[], partyId: number | null) {
  if (!orderIds.length || !partyId) return { received: 0, payments: [] as any[] };
  const pays = await q(`SELECT id, to_char(pay_date, 'YYYY-MM-DD') AS pay_date, amount, mode, reference FROM payments
    WHERE direction = 'in' AND order_id = ANY($1::int[]) ORDER BY pay_date, id`, [orderIds]);
  const st = await billStatus("in", partyId);
  const onInvoices = st.rows.filter((r: any) => r.order_id && orderIds.includes(Number(r.order_id)))
    .reduce((t: number, r: any) => t + r.direct + r.auto, 0);
  return { received: round2(pays.reduce((t, p) => t + Number(p.amount), 0) + onInvoices), payments: pays, onInvoices: round2(onInvoices) };
}

/** Everything a new proforma needs from its source document. */
async function proformaDraft(type: string, id: number) {
  if (!PF_SOURCES[type]) fail(404, "A proforma can be made from a quotation, sales order or sales invoice.");
  const settings = Object.fromEntries((await q("SELECT key, value FROM settings WHERE key IN ('company_gstin', 'company_state', 'quotation_terms', 'invoice_terms')")).map((r: any) => [r.key, r.value]));
  let src: any, lines: any[], customer: any = null, termsTexts: unknown[] = [], received = 0, payments: any[] = [];
  if (type === "invoice") {
    const inv = await one(`SELECT ${INV_COLS} FROM invoices WHERE id = $1`, [id]);
    if (!inv) fail(404, "Invoice not found");
    customer = inv.customer_id ? await one("SELECT id, name, gstin, state, payment_terms FROM customers WHERE id = $1", [inv.customer_id]) : null;
    const il = await q("SELECT * FROM invoice_lines WHERE invoice_id = $1 ORDER BY line_no", [id]);
    lines = il.map((l: any) => ({ part_no: l.part_no || l.material_code || "", description: l.description, hsn: l.hsn, qty: l.qty, uom: l.uom, rate: l.rate, amount: l.amount, gst_rate: l.gst_rate ?? inv.gst_rate }));
    const st = await billStatus("in", inv.customer_id);
    const bill: any = st.rows.find((r: any) => r.id === inv.id);
    received = bill ? bill.paid : 0;
    src = { ref: inv.inv_no, party_id: inv.customer_id, party_name: customer?.name || str(inv.bill_to).split("\n")[0], party_gstin: inv.gstin || customer?.gstin,
      po_no: inv.po_no, po_date: inv.po_date, tax_type: inv.tax_type, subtotal: inv.subtotal, cgst: inv.cgst, sgst: inv.sgst, igst: inv.igst, total: inv.total, status: inv.status };
    termsTexts = [inv.payment_terms, customer?.payment_terms];
  } else {
    const doc = await one(`SELECT ${DOC_COLS} FROM documents WHERE id = $1 AND doc_type = $2`, [id, type]);
    if (!doc) fail(404, "Not found");
    customer = doc.party_id ? await one("SELECT id, name, gstin, state, payment_terms FROM customers WHERE id = $1", [doc.party_id]) : null;
    const dl = await q(`SELECT l.*, COALESCE(l.gst_rate, p.gst_rate) AS gst_rate FROM document_lines l LEFT JOIN products p ON p.id = l.product_id
      WHERE l.document_id = $1 ORDER BY l.line_no`, [id]);
    lines = dl.map((l: any) => ({ part_no: l.party_part_no || "", description: l.description, hsn: l.hsn, qty: l.qty, uom: l.uom, rate: l.rate, amount: l.amount, gst_rate: l.gst_rate ?? 18 }));
    // Older documents may have no GST split saved: work it out from the lines.
    let { tax_type: taxType, cgst, sgst, igst } = doc;
    const sub = round2(lines.reduce((t, l) => t + Number(l.amount || 0), 0));
    if (!taxType) {
      taxType = gstTaxType(settings, doc.party_gstin || customer?.gstin, customer?.state);
      const g = gstTotals(lines, taxType);
      ({ cgst, sgst, igst } = g);
    }
    const total = Number(doc.total_amount) || round2(sub + Number(cgst || 0) + Number(sgst || 0) + Number(igst || 0));
    // Money already received: against this sales order, or (for a quotation) against the sales orders made from it.
    const orders = type === "customer_po" ? [id]
      : (await q("SELECT id FROM documents WHERE parent_id = $1 AND doc_type = 'customer_po' AND status <> 'Cancelled'", [id])).map((r: any) => r.id);
    ({ received, payments } = await receivedForOrders(orders, doc.party_id));
    src = { ref: doc.ref_no, party_id: doc.party_id, party_name: doc.party_name, party_gstin: doc.party_gstin || customer?.gstin,
      po_no: type === "customer_po" ? doc.doc_no : null, po_date: type === "customer_po" ? doc.doc_date : null,
      tax_type: taxType, subtotal: doc.subtotal ?? sub, cgst, sgst, igst, total, status: doc.status, order_ids: orders };
    termsTexts = [doc.terms, customer?.payment_terms, type === "quotation" ? settings.quotation_terms : null];
  }
  const adv = advanceFromTerms(termsTexts);
  const total = round2(Number(src.total || 0));
  received = round2(received);
  const kind = type === "invoice" || received > 0.5 ? "balance" : adv.pct ? "advance" : "full";
  const earlier = await q(`SELECT id, pi_no, to_char(pi_date, 'YYYY-MM-DD') AS pi_date, kind, amount_due, status FROM proformas
    WHERE source_type = $1 AND source_id = $2 ORDER BY id DESC`, [type, id]);
  return {
    source_type: type, source_id: id, source_label: PF_SOURCES[type], source_ref: src.ref, source_status: src.status,
    customer_id: src.party_id, party_name: src.party_name, party_gstin: src.party_gstin || "", po_no: src.po_no || "", po_date: src.po_date || null,
    lines, tax_type: src.tax_type, subtotal: round2(Number(src.subtotal || 0)), cgst: round2(Number(src.cgst || 0)), sgst: round2(Number(src.sgst || 0)),
    igst: round2(Number(src.igst || 0)), total, received, payments, kind, advance_pct: adv.pct, terms_text: adv.text,
    customer_terms: customer?.payment_terms || "", earlier,
  };
}

/** What to ask for: advance % of the total (less anything already received), the balance, the full value or a typed amount. */
function proformaDue(kind: string, total: number, received: number, pct: number | null, typed: number | null) {
  if (kind === "advance") return round2(Math.max(0, (total * (pct || 0)) / 100 - received));
  if (kind === "balance") return round2(Math.max(0, total - received));
  if (kind === "full") return round2(total);
  return round2(Math.max(0, typed || 0));
}

route("GET", "/api/proforma", async (c) => {
  require(c, "sales_invoice");
  const qs = str(new URL(c.req.url).searchParams.get("q"));
  const range = periodRange(new URL(c.req.url));
  const params: unknown[] = [];
  let sql = `SELECT id, pi_no, to_char(pi_date, 'YYYY-MM-DD') AS pi_date, source_type, source_id, source_ref, party_name, po_no, total, received, kind, advance_pct, amount_due, status
    FROM proformas WHERE TRUE`;
  if (qs) { params.push(`%${qs}%`); sql += ` AND (pi_no ILIKE $1 OR party_name ILIKE $1 OR po_no ILIKE $1 OR source_ref ILIKE $1)`; }
  if (range.from) { params.push(range.from); sql += ` AND pi_date >= $${params.length}`; }
  if (range.to) { params.push(range.to); sql += ` AND pi_date <= $${params.length}`; }
  return json({ rows: await q(sql + " ORDER BY pi_date DESC, id DESC LIMIT 1000", params) });
});

// Documents a new proforma can be fetched from, newest first (for the picker on the proforma list).
route("GET", "/api/proforma/sources/:type", async (c) => {
  require(c, "sales_invoice", "edit");
  const type = c.params.type;
  if (!PF_SOURCES[type]) fail(404, "Unknown document type");
  const qs = str(new URL(c.req.url).searchParams.get("q"));
  const like = qs ? `%${qs}%` : null;
  const rows = type === "invoice"
    ? await q(`SELECT i.id, i.inv_no AS ref, i.po_no AS no, COALESCE(cu.name, split_part(i.bill_to, E'\n', 1)) AS party, to_char(i.inv_date, 'YYYY-MM-DD') AS day,
        i.total, i.status FROM invoices i LEFT JOIN customers cu ON cu.id = i.customer_id
        WHERE i.status <> 'Cancelled' AND ($1::text IS NULL OR i.inv_no ILIKE $1 OR i.po_no ILIKE $1 OR cu.name ILIKE $1)
        ORDER BY i.inv_date DESC, i.id DESC LIMIT 200`, [like])
    : await q(`SELECT id, ref_no AS ref, CASE WHEN doc_type = 'customer_po' THEN doc_no END AS no, party_name AS party,
        to_char(COALESCE(doc_date, created_at::date), 'YYYY-MM-DD') AS day, total_amount AS total, status FROM documents
        WHERE doc_type = $1 AND status NOT IN ('Cancelled', 'Lost') AND ($2::text IS NULL OR ref_no ILIKE $2 OR doc_no ILIKE $2 OR party_name ILIKE $2)
        ORDER BY COALESCE(doc_date, created_at::date) DESC, id DESC LIMIT 200`, [type, like]);
  return json({ rows });
});

route("GET", "/api/proforma/new/:type/:id", async (c) => {
  require(c, "sales_invoice", "edit");
  const draft = await proformaDraft(c.params.type, Number(c.params.id));
  const fy = fyOf(todayIso());
  const counter = await one("SELECT value FROM counters WHERE name = $1", [`proforma_${fy}`]);
  return json({ ...draft, pi_date: todayIso(), next_no: `PI/${fy}-${String(Number(counter?.value || 0) + 1).padStart(3, "0")}` });
});

route("GET", "/api/proforma/:id", async (c) => {
  require(c, "sales_invoice");
  const pf = await one(`SELECT ${PF_COLS} FROM proformas WHERE id = $1`, [Number(c.params.id)]);
  if (!pf) fail(404, "Not found");
  return json({ pf: { ...pf, source_label: PF_SOURCES[pf.source_type] } });
});

route("POST", "/api/proforma/save", async (c) => {
  require(c, "sales_invoice", "edit");
  const b = c.body;
  const id = num(b.id);
  const kind = PF_KINDS.includes(b.kind) ? b.kind : "advance";
  const pct = num(b.advance_pct);
  if (kind === "advance" && !(pct && pct > 0 && pct <= 100)) fail(400, "Type the advance % (1 to 100).");
  const day = isoDate(b.pi_date) || todayIso();
  const status = ["Sent", "Paid", "Cancelled"].includes(b.status) ? b.status : "Sent";
  if (id) {
    const pf = await one("SELECT total, received FROM proformas WHERE id = $1", [id]);
    if (!pf) fail(404, "Not found");
    const due = proformaDue(kind, Number(pf.total), Number(pf.received), pct, num(b.amount_due));
    if (!(due > 0) && status !== "Cancelled") fail(400, "Nothing to ask for: the amount payable is zero.");
    await q(`UPDATE proformas SET pi_date = $1, kind = $2, advance_pct = $3, amount_due = $4, terms = $5, notes = $6, status = $7 WHERE id = $8`,
      [day, kind, kind === "advance" ? pct : null, due, str(b.terms).slice(0, 4000) || null, str(b.notes).slice(0, 4000) || null, status, id]);
    return json({ id });
  }
  // New: the items, totals and money received are taken from the source again here, so they are current.
  const d: any = await proformaDraft(str(b.source_type), Number(b.source_id));
  const due = proformaDue(kind, d.total, d.received, pct, num(b.amount_due));
  if (!(due > 0)) fail(400, kind === "balance" ? "Nothing to ask for: the full amount is already received." : "Nothing to ask for: the amount payable is zero.");
  const fy = fyOf(day);
  const row = await tx(async (query) => {
    const no = await nextCode(query, `proforma_${fy}`, `PI/${fy}`, 3);
    return (await query(`INSERT INTO proformas (pi_no, pi_date, source_type, source_id, source_ref, customer_id, party_name, party_gstin, po_no, po_date,
        lines, tax_type, subtotal, cgst, sgst, igst, total, received, kind, advance_pct, amount_due, terms, notes, status, created_by)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25) RETURNING id, pi_no`,
      [no, day, d.source_type, d.source_id, d.source_ref, d.customer_id, d.party_name, d.party_gstin, d.po_no || null, isoDate(d.po_date),
        JSON.stringify(d.lines), d.tax_type, d.subtotal, d.cgst, d.sgst, d.igst, d.total, d.received, kind, kind === "advance" ? pct : null, due,
        str(b.terms).slice(0, 4000) || null, str(b.notes).slice(0, 4000) || null, status, c.user!.id]))[0];
  });
  return json({ id: row.id, pi_no: row.pi_no });
});

route("DELETE", "/api/proforma/:id", async (c) => {
  require(c, "sales_invoice", "edit");
  await q("DELETE FROM proformas WHERE id = $1", [Number(c.params.id)]);
  return json({ message: "Deleted." });
});

// ---------------------------------------------------------------- handler
export default async (req: Request, _context?: Context) => {
  const url = new URL(req.url);
  const method = req.method.toUpperCase();
  try {
    // Simple CSRF guard: browsers can't send this header cross-site without CORS permission.
    if (method !== "GET" && req.headers.get("x-requested-with") !== "ray-erp") fail(400, "Bad request");
    for (const [m, rx, fn] of routes) {
      if (m !== method) continue;
      const match = url.pathname.match(rx);
      if (!match) continue;
      const uid = await readSession(req);
      const user = uid ? await one<User>("SELECT * FROM users WHERE id = $1 AND active = 1", [uid]) : null;
      // role rights and the item category list are read at the same time
      const [perms] = await Promise.all([user ? permissionsFor(user.role) : {}, loadCategories()]);
      let body: any = {};
      if (method !== "GET" && (req.headers.get("content-type") || "").includes("application/json")) body = await req.json().catch(() => ({}));
      const params = Object.fromEntries(Object.entries(match.groups || {}).map(([k, v]) => [k, decodeURIComponent(v)]));
      return await fn({ req, user, perms, params, body });
    }
    return json({ error: "Not found" }, 404);
  } catch (e: any) {
    if (e instanceof WarnError) return json({ error: e.message, warnings: e.warnings }, 409);
    if (e instanceof HttpError) return json({ error: e.message }, e.status);
    console.error(e);
    return json({ error: "Something went wrong on the server. Please try again." }, 500);
  }
};

export const config: Config = { path: "/api/*" };
