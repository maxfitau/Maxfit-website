/*
 * maxfit-api's working parts, kept free of Deno-only calls so the tests can
 * run them in Node against a local Postgres. index.ts is the thin HTTP layer.
 *
 * How a training write works (stage 1):
 *   1. Take the "MaxFit CRM" lock (a Postgres advisory lock), the same job
 *      Apps Script's LockService did: one write at a time.
 *   2. Load the training tabs from Postgres into a pretend spreadsheet
 *      (demo/gas-fake.js), with the same values Sheets would hand Apps Script.
 *   3. Run the real Code.gs doPost() on it, untouched.
 *   4. Compare each tab before and after, and write only the rows that
 *      changed back to Postgres. Commit.
 * Reads (the card's and workout pages' tab fetches) skip all of that and
 * turn the table straight into the CSV Google's export used to send.
 */
import { TABS, TAB_NAMES, TRAINING_ACTIONS, headerKey } from "./tabs.js";
import { createBackend } from "./gas.generated.js";

export const TZ = "Australia/Sydney";
const LOCK_KEY = "maxfit-crm";

// ---------------------------------------------------------------------------
// Dates: a "date" cell is midnight in Sydney, as Sheets gives Apps Script.
// ---------------------------------------------------------------------------

const ymdFmt = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" });
const fullFmt = new Intl.DateTimeFormat("en-AU", {
  timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
});

/** A Date -> "yyyy-MM-dd" in Sydney. */
export function sydneyYmd(d) {
  return ymdFmt.format(d);
}

/** "yyyy-MM-dd" -> the Date at midnight in Sydney on that day. */
export function sydneyMidnight(ymd) {
  const [y, m, d] = ymd.split("-").map(Number);
  let t = Date.UTC(y, m - 1, d);
  // Two passes settle the offset, also across a daylight-saving change.
  for (let i = 0; i < 2; i++) {
    const p = {};
    fullFmt.formatToParts(new Date(t)).forEach((x) => { p[x.type] = x.value; });
    const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second);
    t -= asUtc - Date.UTC(y, m - 1, d);
  }
  return new Date(t);
}

function isDate(v) {
  return v instanceof Date && !isNaN(v.getTime());
}

function blank(v) {
  return v === "" || v === null || v === undefined;
}

// ---------------------------------------------------------------------------
// Cells <-> table rows
// ---------------------------------------------------------------------------

/** For JSON (the extra column, imports): Dates become { $d: ms }. */
export function encodeValue(v) {
  return isDate(v) ? { $d: v.getTime() } : v;
}
export function decodeValue(v) {
  return v && typeof v === "object" && "$d" in v ? new Date(v.$d) : v;
}

/** One cell, as it's stored in Sheets: text typed with a leading apostrophe keeps the text, not the apostrophe. */
function sheetValue(v) {
  if (typeof v === "string" && v[0] === "'") return v.slice(1);
  return v;
}

/** A cell for comparing "before" and "after": same meaning, same string. */
function sameKey(v) {
  if (blank(v)) return "";
  if (isDate(v)) return "D" + v.getTime();
  if (typeof v === "number") return "N" + v;
  if (typeof v === "boolean") return "B" + v;
  return "S" + String(v);
}

/**
 * Where each header of a tab goes: [{ header, column, type } | { header, extraKey }].
 * Headers are matched the way Code.gs's findColumn_ matches them; a header
 * that isn't listed in tabs.js (or a second copy of one) goes in extra.
 */
export function layout(tabName, headers) {
  const spec = TABS[tabName];
  const byKey = new Map(spec.columns.map(([h, c, t]) => [headerKey(h), { column: c, type: t }]));
  const usedColumns = new Set();
  const usedExtra = new Set();
  return headers.map((h, i) => {
    const key = headerKey(h);
    const hit = byKey.get(key);
    if (key && hit && !usedColumns.has(hit.column)) {
      usedColumns.add(hit.column);
      return { header: String(h), column: hit.column, type: hit.type };
    }
    let extraKey = key ? String(h) : "#" + (i + 1);
    if (usedExtra.has(extraKey) || (hit && usedColumns.has(hit.column))) extraKey = String(h) + "#" + (i + 1);
    usedExtra.add(extraKey);
    return { header: String(h), extraKey };
  });
}

/** A database row -> the cells Apps Script would read for it. */
export function cellsFromDb(slots, row) {
  const extra = row.extra || {};
  const cells = slots.map((slot) => {
    if (slot.extraKey) return extra[slot.extraKey] === undefined ? "" : decodeValue(extra[slot.extraKey]);
    if (Object.prototype.hasOwnProperty.call(extra, slot.header)) return decodeValue(extra[slot.header]);
    const v = row[slot.column];
    if (v === null || v === undefined) return "";
    switch (slot.type) {
      case "num": return Number(v);
      case "date": return sydneyMidnight(String(v));
      case "ts": return new Date(Number(v));
      default: return String(v);
    }
  });
  // Cells past the last header (rare: someone typed beside the table).
  Object.keys(extra).forEach((k) => {
    const m = /^#(\d+)$/.exec(k);
    if (m && Number(m[1]) > slots.length) cells[Number(m[1]) - 1] = decodeValue(extra[k]);
  });
  for (let i = 0; i < cells.length; i++) if (cells[i] === undefined) cells[i] = "";
  return cells;
}

/** The cells of one sheet row -> the values to store (typed columns + extra). */
export function dbFromCells(slots, cells) {
  const out = { extra: {} };
  slots.forEach((slot) => { if (slot.column) out[slot.column] = null; });
  const width = Math.max(slots.length, cells.length);
  for (let i = 0; i < width; i++) {
    const v = sheetValue(cells[i]);
    if (blank(v)) continue;
    const slot = slots[i];
    if (!slot) { out.extra["#" + (i + 1)] = encodeValue(v); continue; }
    if (slot.extraKey) { out.extra[slot.extraKey] = encodeValue(v); continue; }
    let stored;
    switch (slot.type) {
      case "num":
        if (typeof v === "number" && Number.isFinite(v)) stored = v;
        else if (typeof v === "string" && /^\s*-?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?\s*$/i.test(v)) stored = Number(v); // Sheets turns "40" into 40
        break;
      case "date":
        if (isDate(v)) stored = sydneyYmd(v);
        else if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v.trim())) stored = v.trim(); // Sheets turns "2026-12-10" into a date
        break;
      case "ts":
        if (isDate(v)) stored = v.toISOString();
        break;
      default:
        if (typeof v === "string") stored = v;
        else if (typeof v === "number" && Number.isFinite(v)) stored = String(v);
    }
    if (stored === undefined) out.extra[slot.header] = encodeValue(v); // doesn't fit the column: kept exactly, in extra
    else out[slot.column] = stored;
  }
  return out;
}

/** A header row without the blank cells at its end. */
function trimHeaders(headers) {
  const out = headers.map((h) => (blank(h) ? "" : String(h)));
  while (out.length && out[out.length - 1] === "") out.pop();
  return out;
}

/** What getLastRow() would count: trailing all-blank rows don't. */
function trimRows(rows) {
  let n = rows.length;
  while (n > 0 && (rows[n - 1] || []).every(blank)) n--;
  return rows.slice(0, n);
}

function rowKey(cells, width) {
  const parts = [];
  const n = Math.max(width, cells.length);
  for (let i = 0; i < n; i++) parts.push(sameKey(sheetValue(cells[i])));
  while (parts.length && parts[parts.length - 1] === "") parts.pop();
  return parts.join("\u0001");
}

// ---------------------------------------------------------------------------
// Loading and saving tabs
// ---------------------------------------------------------------------------

function columnsSql(spec) {
  return spec.columns.map(([, c, t]) => {
    if (t === "date") return `to_char(t.${c}, 'YYYY-MM-DD') as ${c}`;
    if (t === "ts") return `(extract(epoch from t.${c}) * 1000)::float8 as ${c}`;
    return "t." + c;
  }).join(", ");
}

/** One tab: { headers, rows: [{ id, row_no, cells }] }, rows in sheet order. clientSlug filters to one client's rows. */
export async function loadTab(sql, name, clientSlug) {
  const spec = TABS[name];
  const [meta] = await sql`select headers from maxfit.tabs where name = ${name}`;
  if (!meta) return { name, exists: false, headers: spec.columns.map((c) => c[0]), slots: layout(name, spec.columns.map((c) => c[0])), rows: [] };
  const headers = meta.headers;
  const slots = layout(name, headers);
  const where = clientSlug && spec.client ? `where lower(trim(t.${spec.client})) = $1` : "";
  // Ordered by the table's own row_no (not the text copy selected below, which would sort "10" before "2").
  const rows = await sql.unsafe(
    `select t.id, t.row_no::text as row_no_text, ${columnsSql(spec)}, t.extra from maxfit.${spec.table} t ${where} order by t.row_no, t.id`,
    where ? [clientSlug] : [],
  );
  return { name, exists: true, headers, slots, rows: rows.map((r) => ({ id: r.id, rowNo: r.row_no_text, cells: cellsFromDb(slots, r) })) };
}

async function insertRows(sql, spec, slots, cellRows, rowNos) {
  if (!cellRows.length) return;
  const cols = ["row_no", ...spec.columns.map((c) => c[1]), "extra"];
  const values = cellRows.map((cells, i) => {
    const db = dbFromCells(slots, cells);
    return { ...db, row_no: rowNos[i], extra: db.extra };
  });
  for (let i = 0; i < values.length; i += 500) {
    const chunk = values.slice(i, i + 500).map((v) => {
      const o = {};
      cols.forEach((c) => { o[c] = c === "extra" ? sql.json(v.extra) : v[c] === undefined ? null : v[c]; });
      return o;
    });
    await sql`insert into ${sql("maxfit." + spec.table)} ${sql(chunk, cols)}`;
  }
}

/** row_no values strictly between lo and hi (hi null = open-ended), as exact decimal strings. */
function rowNosBetween(lo, hi, n) {
  if (!n) return [];
  if (hi === null) {
    const start = lo === null ? 0 : Math.floor(Number(lo));
    return Array.from({ length: n }, (_, i) => String(start + i + 1));
  }
  const a = lo === null ? Number(hi) - (n + 1) : Number(lo);
  const b = Number(hi);
  const step = (b - a) / (n + 1);
  return Array.from({ length: n }, (_, i) => String(a + step * (i + 1)));
}

/**
 * Writes a tab's new state, changing only what changed: the rows between the
 * first and last difference are deleted and the new ones inserted in their
 * place (fresh row_no values fitted between their neighbours, so the rest of
 * the table never needs renumbering).
 */
export async function saveTab(sql, before, headersAfter, rowsAfter) {
  const spec = TABS[before.name];
  const width = headersAfter.length;
  let slots = before.slots;
  if (JSON.stringify(headersAfter.map(String)) !== JSON.stringify(before.headers.map(String))) {
    await sql`insert into maxfit.tabs (name, headers, updated_at) values (${before.name}, ${sql.json(headersAfter.map(String))}, now())
              on conflict (name) do update set headers = excluded.headers, updated_at = now()`;
    slots = layout(before.name, headersAfter.map(String));
    if (before.rows.length) {
      // The columns moved (a header was added): every row is rewritten so its cells land under the right header.
      await sql`delete from ${sql("maxfit." + spec.table)}`;
      const after = trimRows(rowsAfter);
      await insertRows(sql, spec, slots, after, rowNosBetween(null, null, after.length));
      return { changed: true, deleted: before.rows.length, inserted: after.length };
    }
  }
  const old = before.rows;
  const now = trimRows(rowsAfter);
  const oldKeys = old.map((r) => rowKey(r.cells, width));
  const newKeys = now.map((r) => rowKey(r, width));
  let p = 0;
  while (p < old.length && p < now.length && oldKeys[p] === newKeys[p]) p++;
  let s = 0;
  while (s < old.length - p && s < now.length - p && oldKeys[old.length - 1 - s] === newKeys[now.length - 1 - s]) s++;
  const gone = old.slice(p, old.length - s);
  const added = now.slice(p, now.length - s);
  if (!gone.length && !added.length) return { changed: false, deleted: 0, inserted: 0 };
  if (gone.length) {
    const ids = gone.map((r) => r.id);
    for (let i = 0; i < ids.length; i += 1000) {
      await sql`delete from ${sql("maxfit." + spec.table)} where id in ${sql(ids.slice(i, i + 1000))}`;
    }
  }
  let lo = p > 0 ? old[p - 1].rowNo : null;
  let hi = s > 0 ? old[old.length - s].rowNo : null;
  if (lo !== null && hi !== null && (Number(hi) - Number(lo)) / (added.length + 1) < 1e-6) {
    // Many inserts in the same spot have used up the room between two rows: renumber the table 1, 2, 3...
    await sql`update ${sql("maxfit." + spec.table)} t set row_no = n.rn
              from (select id, row_number() over (order by row_no, id) * 1000 as rn from ${sql("maxfit." + spec.table)}) n
              where t.id = n.id`;
    const [a] = await sql`select row_no::text as r from ${sql("maxfit." + spec.table)} where id = ${old[p - 1].id}`;
    const [b] = await sql`select row_no::text as r from ${sql("maxfit." + spec.table)} where id = ${old[old.length - s].id}`;
    lo = a.r;
    hi = b.r;
  }
  await insertRows(sql, spec, slots, added, rowNosBetween(lo, hi, added.length));
  return { changed: true, deleted: gone.length, inserted: added.length };
}

// ---------------------------------------------------------------------------
// Running Code.gs on the tabs
// ---------------------------------------------------------------------------

const BOOK_ID = "maxfit-crm";

function toSnapshot(tabs, props) {
  return {
    activeId: BOOK_ID,
    nextSheetId: 9000,
    props,
    books: [{
      id: BOOK_ID,
      name: "MaxFit CRM",
      sheets: tabs.map((t, i) => ({
        name: t.name, id: 8000 + i, frozen: 1, tab: null, maxRows: Math.max(1000, t.rows.length + 1),
        v: [t.headers.slice(), ...t.rows.map((r) => r.cells)].map((row) => row.map(encodeValue)),
      })),
    }],
  };
}

/**
 * Loads the tabs, runs fn(backend) on them under the lock, and saves what
 * changed. Returns whatever fn returned. Everything happens in one
 * transaction: if anything throws, nothing is saved.
 */
export async function withBook(sql, opts, fn) {
  const names = opts.tabs || TAB_NAMES.filter((n) => n !== "Logged Sets Archive");
  return sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(hashtext(${LOCK_KEY}))`;
    const tabs = [];
    for (const name of names) {
      const tab = await loadTab(tx, name);
      if (tab.exists) tabs.push(tab); // a tab that doesn't exist yet stays missing, so Code.gs creates it like it would in Sheets
    }
    const { g, backend } = createBackend();
    g.GasFake.restore(toSnapshot(tabs, opts.props || {}));
    // Outside services aren't part of stage 1: a training action that reached for one would be a surprise, so say so loudly.
    const refuse = (what) => () => { throw new Error(what + " isn't available on Supabase yet."); };
    g.MailApp.sendEmail = refuse("Email");
    g.GmailApp.sendEmail = refuse("Email");
    g.UrlFetchApp.fetch = refuse("Outside requests");
    g.Logger.log = (...a) => { if (opts.log) opts.log(...a); };
    const result = fn(backend, g);
    const snap = g.GasFake.snapshot();
    const sheets = snap.books.find((b) => b.id === BOOK_ID).sheets;
    const stats = {};
    for (const sheet of sheets) {
      const before = tabs.find((t) => t.name === sheet.name);
      const v = sheet.v.map((row) => row.map(decodeValue));
      if (!before) {
        if (!TABS[sheet.name]) throw new Error("Code.gs made a tab Supabase doesn't know: " + sheet.name);
        // A known tab that wasn't loaded (only the archive): it was empty, so everything in it is new.
        const empty = { name: sheet.name, headers: [], slots: [], rows: [] };
        stats[sheet.name] = await saveTab(tx, empty, trimHeaders(v[0] || []), v.slice(1));
        continue;
      }
      stats[sheet.name] = await saveTab(tx, before, trimHeaders(v[0] || before.headers), v.slice(1));
    }
    if (opts.stats) opts.stats(stats);
    return result;
  });
}

function propsFrom(env) {
  // Only what the training actions read. An unset STAFF_PIN would let anyone in (Code.gs's checkPin_ allows
  // everything when no PIN is configured), so index.ts refuses to run writes without it.
  const props = {};
  ["STAFF_PIN", "GROCERY_CODE"].forEach((k) => { if (env[k]) props[k] = env[k]; });
  return props;
}

/** A POST from the app. Returns the response text Code.gs produced. */
export async function runAction(sql, payload, env, log) {
  if (!TRAINING_ACTIONS.includes(payload.action)) {
    return JSON.stringify({ status: "error", message: "Unknown action." });
  }
  return withBook(sql, { props: propsFrom(env), log }, (backend) => {
    const out = backend.doPost({ postData: { contents: JSON.stringify(payload) }, parameter: {} });
    return out.getContent();
  });
}

/** The weekly roll-up of old sets (Code.gs's rollUpOldSets), or a preview of it. */
export async function runRollup(sql, env, dryRun) {
  let message = "";
  await withBook(sql, { tabs: ["Logged Sets", "Logged Sets Archive"], props: propsFrom(env) }, (backend) => {
    message = dryRun ? backend.previewSetRollup() : backend.rollUpOldSets();
  });
  return message;
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

const csvFmt = new Intl.DateTimeFormat("en-AU", {
  timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
});

/** A cell the way the CSV export showed it (dates the way demo/gas-fake.js's csv() shows them). */
function csvText(v) {
  if (isDate(v)) {
    const p = {};
    csvFmt.formatToParts(v).forEach((x) => { p[x.type] = x.value; });
    const hms = `${p.hour}:${p.minute}:${p.second}`;
    return hms === "00:00:00" ? `${p.year}-${p.month}-${p.day}` : `${p.day}/${p.month}/${p.year} ${hms}`;
  }
  return blank(v) ? "" : String(v);
}

/** A tab as CSV, every field quoted, the same shape Google's gviz CSV export gave sheet.js. */
export async function tabCsv(sql, name, clientSlug) {
  const tab = await loadTab(sql, name, clientSlug);
  const q = (t) => '"' + t.replace(/"/g, '""') + '"';
  const lines = [tab.headers.map((h) => q(String(h))).join(",")];
  tab.rows.forEach((r) => {
    const cells = r.cells.slice(0, tab.headers.length);
    while (cells.length < tab.headers.length) cells.push("");
    lines.push(cells.map((c) => q(csvText(c))).join(","));
  });
  return lines.join("\n");
}

/** A tab as typed JSON (dates as { $d: ms }) for the Fuel backend's training reads. */
export async function tabJson(sql, name, clientSlug) {
  const tab = await loadTab(sql, name, clientSlug);
  return { name, headers: tab.headers, rows: tab.rows.map((r) => r.cells.map(encodeValue)) };
}

// ---------------------------------------------------------------------------
// The one-off copy from Google Sheets
// ---------------------------------------------------------------------------

/**
 * Replaces stage 1's tables with what Apps Script sent: [{ name, headers, rows }],
 * values as getValues() gave them (dates as { $d: ms }). All or nothing.
 */
export async function importTabs(sql, tabs) {
  for (const t of tabs) if (!TABS[t.name]) throw new Error("Not a stage 1 tab: " + t.name);
  return sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(hashtext(${LOCK_KEY}))`;
    const counts = {};
    for (const t of tabs) {
      const spec = TABS[t.name];
      const headers = trimHeaders(t.headers || []);
      const rows = trimRows((t.rows || []).map((r) => r.map(decodeValue)));
      await tx`insert into maxfit.tabs (name, headers, updated_at) values (${t.name}, ${tx.json(headers)}, now())
               on conflict (name) do update set headers = excluded.headers, updated_at = now()`;
      await tx`delete from ${tx("maxfit." + spec.table)}`;
      await insertRows(tx, spec, layout(t.name, headers), rows, rowNosBetween(null, null, rows.length));
      counts[t.name] = rows.length;
    }
    return counts;
  });
}
