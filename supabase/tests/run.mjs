#!/usr/bin/env node
/*
 * Tests for the maxfit-api Edge Function's core (supabase/functions/maxfit-api/core.js),
 * against a throwaway local Postgres. Never point this at the real Supabase project:
 * it drops and recreates the maxfit schema.
 *
 *   MAXFIT_TEST_DB=postgres://postgres@localhost:54329/postgres node supabase/tests/run.mjs
 *
 * The idea: every training action runs twice, once on the real Code.gs over
 * the in-memory demo spreadsheet (the reference, exactly what the demo and
 * Apps Script do) and once through Supabase (Postgres + core.js). After each
 * one, every tab must hold the same values in both, and the replies must match.
 */
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";
import vm from "node:vm";
import postgres from "postgres";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const DB = process.env.MAXFIT_TEST_DB;
if (!DB) throw new Error("Set MAXFIT_TEST_DB to a throwaway local Postgres URL.");
if (/supabase\.(co|com)/.test(DB)) throw new Error("MAXFIT_TEST_DB must be a local test database, never Supabase.");

const core = await import(pathToFileURL(join(root, "supabase/functions/maxfit-api/core.js")));
const { TABS, TAB_NAMES } = await import(pathToFileURL(join(root, "supabase/functions/maxfit-api/tabs.js")));

let failures = 0;
let passes = 0;
function check(name, ok, detail) {
  if (ok) passes++;
  else {
    failures++;
    console.log("FAIL " + name + (detail ? "\n     " + detail : ""));
  }
}

// ---- The reference: real Code.gs on the in-memory fake, with eval for the demo seed ----
function referenceBackend() {
  const fake = readFileSync(join(root, "demo/gas-fake.js"), "utf8");
  const code = readFileSync(join(root, "apps-script/Code.gs"), "utf8");
  const seed = readFileSync(join(root, "demo/seed.js"), "utf8");
  const S = ["SpreadsheetApp", "PropertiesService", "CacheService", "LockService", "Utilities", "Session", "MailApp", "GmailApp", "ScriptApp", "CalendarApp", "ContentService", "HtmlService", "Logger", "UrlFetchApp"];
  const text = `export function make() { const g = {}; (function (self) {\n${fake}\n})(g);
  const b = (function (${S.join(",")}, GasFake) {\n${code}\n;return { doPost, rollUpOldSets, previewSetRollup, run: function (c) { return eval(c); } };\n})(${S.map((s) => "g." + s).join(",")}, g.GasFake);
  ${seed}\n;return { g, b, DemoSeed }; }`;
  const dir = mkdtempSync(join(tmpdir(), "maxfit-ref-"));
  const file = join(dir, "ref.mjs");
  writeFileSync(file, text);
  return import(pathToFileURL(file)).then((m) => m.make());
}

function parseCsv(text) {
  const rows = [];
  let row = [], field = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; } else if (c === '"') q = false; else field += c;
    } else if (c === '"') q = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\n") { row.push(field); rows.push(row); row = []; field = ""; }
    else if (c !== "\r") field += c;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  return rows;
}

const key = (v) => (v === "" || v == null ? "" : v instanceof Date ? "D" + v.getTime() : typeof v === "number" ? "N" + v : typeof v === "boolean" ? "B" + v : "S" + String(v).replace(/^'/, ""));
// Sheets itself turns "2026-12-10" typed into a date column into a date, and a number in a text column
// reads back the same either way on every page, so both are the same value here.
function typesFor(name, headers) {
  const spec = TABS[name];
  return headers.map((h) => {
    const hit = spec.columns.find((c) => c[0].toLowerCase() === String(h).trim().toLowerCase());
    return hit ? hit[2] : "extra";
  });
}
function norm(type, v) {
  if (type === "date" && typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v)) return core.sydneyMidnight(v);
  if (type === "text" && typeof v === "number") return String(v);
  return v;
}
function rowsKey(rows, width, tsCols, types) {
  const out = rows.map((r) => {
    const parts = [];
    for (let i = 0; i < Math.max(width, r.length); i++) parts.push(tsCols.includes(i) && (r[i] instanceof Date || (typeof r[i] === "string" && /^\d{4}-\d{2}-\d{2}T/.test(r[i]))) ? "TS" : key(norm(types[i], r[i])));
    while (parts.length && parts[parts.length - 1] === "") parts.pop();
    return parts.join("|");
  });
  while (out.length && out[out.length - 1] === "") out.pop();
  return out;
}

function refTab(ref, name) {
  const sh = ref.g.SpreadsheetApp.getActiveSpreadsheet().getSheetByName(name);
  if (!sh || sh.getLastRow() < 1) return null;
  const v = sh.getRange(1, 1, sh.getLastRow(), Math.max(1, sh.getLastColumn())).getValues();
  return { headers: v[0].map(String), rows: v.slice(1) };
}

async function compareAll(sql, ref, label, names) {
  for (const name of names || TAB_NAMES) {
    const r = refTab(ref, name);
    const d = await core.loadTab(sql, name);
    if (!r) {
      check(label + ": " + name + " absent in both", d.rows.length === 0, d.rows.length + " rows in Postgres");
      continue;
    }
    const tsCols = r.headers.map((h, i) => (/^(timestamp|set_at)$/i.test(h.trim()) ? i : -1)).filter((i) => i >= 0);
    check(label + ": " + name + " headers", JSON.stringify(r.headers.filter(Boolean)) === JSON.stringify(d.headers.filter(Boolean)), JSON.stringify(r.headers) + " vs " + JSON.stringify(d.headers));
    const a = rowsKey(r.rows, r.headers.length, tsCols, typesFor(name, r.headers));
    const b = rowsKey(d.rows.map((x) => x.cells), d.headers.length, tsCols, typesFor(name, d.headers));
    const same = JSON.stringify(a) === JSON.stringify(b);
    let detail = "";
    if (!same) {
      const i = a.findIndex((x, k) => x !== b[k]);
      detail = `${a.length} vs ${b.length} rows; first difference at row ${i + 2}:\n       ref ${a[i]}\n       db  ${b[i]}`;
    }
    check(label + ": " + name + " rows", same, detail);
  }
}

// ---- Setup ----
const sql = postgres(DB, { max: 10, onnotice: () => {} });
await sql.unsafe("drop schema if exists maxfit cascade");
await sql.unsafe(readFileSync(join(root, "supabase/migrations/20261220000000_maxfit_training.sql"), "utf8"));

// The migration and tabs.js must describe the same tables.
for (const [name, spec] of Object.entries(TABS)) {
  const cols = await sql`select column_name, data_type from information_schema.columns where table_schema = 'maxfit' and table_name = ${spec.table} order by ordinal_position`;
  const want = ["id", "row_no", ...spec.columns.map((c) => c[1]), "extra"];
  check("schema matches tabs.js: " + name, JSON.stringify(cols.map((c) => c.column_name)) === JSON.stringify(want), cols.map((c) => c.column_name).join(","));
}
const rls = await sql`select relname, relrowsecurity from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'maxfit' and relkind = 'r'`;
check("row level security on for every table", rls.every((r) => r.relrowsecurity), JSON.stringify(rls));
try {
  execFileSync("node", [join(root, "supabase/build-gas.mjs"), "--check"], { stdio: "pipe" });
  check("gas.generated.js is up to date", true);
} catch (e) {
  check("gas.generated.js is up to date", false, String(e.stdout || e.message));
}

const PIN = "4242";
const env = { STAFF_PIN: PIN };
const ref = await referenceBackend();
ref.g.PropertiesService.getScriptProperties().setProperty("STAFF_PIN", PIN);
ref.g.MailApp.sendEmail = () => {};
const exercisesCsv = parseCsv(readFileSync(join(root, "demo/data/exercises.csv"), "utf8"));
ref.b.run("(" + ref.DemoSeed.crm.toString() + ")")({ exercises: exercisesCsv });

// Make the reference messier, the way a real sheet is: a second client with lots of history (dates as
// real Date cells, the way Sheets stores them), a column nobody listed, a number typed into a text
// column, a date in the text-formatted Week A Start, text in a number column, and an apostrophe note.
const book = ref.g.SpreadsheetApp.getActiveSpreadsheet();
const ls = book.getSheetByName("Logged Sets");
const lsHeader = ls.getRange(1, 1, 1, ls.getLastColumn()).getValues()[0];
const lsCol = (h) => lsHeader.findIndex((x) => String(x).trim().toLowerCase() === h.toLowerCase());
const extraRows = [];
const startMs = Date.now() - 200 * 86400000;
for (let d = 0; d < 200; d += 2) {
  const day = core.sydneyMidnight(core.sydneyYmd(new Date(startMs + d * 86400000)));
  ["Barbell Back Squat", "Romanian Deadlift"].forEach((ex, k) => {
    for (let s = 1; s <= 3; s++) {
      const r = new Array(lsHeader.length).fill("");
      r[lsCol("Client")] = "jordanlee";
      r[lsCol("Workout Name")] = "Legs";
      r[lsCol("Exercise")] = ex;
      r[lsCol("Set Number")] = s;
      r[lsCol("Weight (kg)")] = 60 + d / 10 + k * 10 + s;
      r[lsCol("Reps")] = 8;
      r[lsCol("Date")] = day;
      r[lsCol("Timestamp")] = new Date(day.getTime() + 18 * 3600000 + s * 60000);
      r[lsCol("Notes")] = s === 1 ? "felt strong, \"heavy\" day" : "";
      if (lsCol("Gym") >= 0) r[lsCol("Gym")] = k ? "Anytime Leichhardt" : "Home";
      extraRows.push(r);
    }
  });
}
ls.getRange(ls.getLastRow() + 1, 1, extraRows.length, lsHeader.length).setValues(extraRows);
const ex = book.getSheetByName("Exercises");
ex.getRange(1, ex.getLastColumn() + 1).setValue("Coach Note");
ex.getRange(2, ex.getLastColumn()).setValue("Max's favourite");
ex.getRange(3, ex.getLastColumn()).setValue(new Date(Date.UTC(2026, 0, 5)));
const we = book.getSheetByName("Workout Exercises");
const weHeader = we.getRange(1, 1, 1, we.getLastColumn()).getValues()[0].map(String);
const weCol = (h) => weHeader.findIndex((x) => x.trim().toLowerCase() === h.toLowerCase());
we.getRange(2, weCol("Target Reps") + 1).setValue(10);
we.getRange(3, weCol("Target Sets") + 1).setValue("3-4");
if (weCol("Week A Start") >= 0) we.getRange(4, weCol("Week A Start") + 1).setValue(new Date(Date.UTC(2026, 11, 13, 13)));
we.getRange(5, weCol("Exercise Notes") + 1).setValue("'=not a formula");

// ---- Import (what copyTrainingToSupabase() sends) ----
const exportTabs = TAB_NAMES.map((name) => refTab(ref, name)).map((t, i) => t && { name: TAB_NAMES[i], headers: t.headers, rows: t.rows.map((r) => r.map(core.encodeValue)) }).filter(Boolean);
const counts = await core.importTabs(sql, JSON.parse(JSON.stringify(exportTabs)));
check("import counted every tab", Object.keys(counts).length === exportTabs.length, JSON.stringify(counts));
await compareAll(sql, ref, "after import");
const [overflow] = await sql`select count(*)::int as n from maxfit.workout_exercises where extra <> '{}'::jsonb`;
check("values that don't fit a column are kept in extra", overflow.n >= 1 && (await sql`select count(*)::int as n from maxfit.exercises where extra <> '{}'::jsonb`)[0].n === 2, String(overflow.n));
const [typed] = await sql`select count(*)::int as n from maxfit.logged_sets where client = 'jordanlee' and date is not null and logged_at is not null and weight_kg is not null`;
check("dates, times and numbers land in their own columns", typed.n === extraRows.length, String(typed.n));

// ---- The same copy, the way Apps Script's copyTrainingToSupabase() really sends it ----
const props = ref.g.PropertiesService.getScriptProperties();
props.setProperty("MAXFIT_SUPABASE_URL", "https://test-ref.supabase.co/functions/v1/maxfit-api");
let sent = null;
ref.g.UrlFetchApp.fetch = (url, opts) => {
  sent = { url, opts };
  return { getResponseCode: () => 200, getContentText: () => JSON.stringify({ status: "success", counts: { "Logged Sets": 1 } }) };
};
const copyMsg = ref.b.run("copyTrainingToSupabase()");
check("copyTrainingToSupabase posts to the function", sent && sent.url === "https://test-ref.supabase.co/functions/v1/maxfit-api" && /^Copied to Supabase/.test(copyMsg), copyMsg);
const sentBody = JSON.parse(sent.opts.payload);
check("the copy carries a one-time code, the coach PIN and no secret", /^[0-9a-f-]{36}$/i.test(sentBody.nonce) && sentBody.staffPin === PIN && sentBody.secret === undefined);
const nonceAsk = (n, a) => JSON.parse(ref.b.run("doGet")({ parameter: { supabaseNonce: n, action: a } }).getContent());
check("Apps Script won't vouch for the code under another action", nonceAsk(sentBody.nonce, "rollUpOldSets").ok === false);
check("Apps Script vouches for its own code once", nonceAsk(sentBody.nonce, "importTabs").ok === true && nonceAsk(sentBody.nonce, "importTabs").ok === false);
check("Apps Script won't vouch for a made-up code", nonceAsk("00000000-0000-0000-0000-000000000000", "importTabs").ok === false && nonceAsk("junk", "importTabs").ok === false);
check("a plain GET still gives the version", /running/.test(JSON.parse(ref.b.run("doGet")({ parameter: {} }).getContent()).message));
check("the copy carries the training tabs", sentBody.action === "importTabs" && sentBody.tabs.map((t) => t.name).join(",") === TAB_NAMES.filter((n) => refTab(ref, n)).join(","), sentBody.tabs.map((t) => t.name).join(","));
await core.importTabs(sql, sentBody.tabs);
await compareAll(sql, ref, "after the Apps Script copy");

// ---- With the switch on, Apps Script passes training on and keeps the rest ----
props.setProperty("MAXFIT_TRAINING_ON_SUPABASE", "yes");
const lsRowsBefore = refTab(ref, "Logged Sets").rows.length;
ref.g.UrlFetchApp.fetch = (url, opts) => {
  sent = { url, opts };
  const body = JSON.parse(opts.payload);
  const reply = body.action === "rollUpOldSets" ? { status: "success", message: "Rolled up on Supabase." } : { status: "success", via: "supabase" };
  return { getResponseCode: () => 200, getContentText: () => JSON.stringify(reply) };
};
const fwd = ref.b.doPost({ postData: { contents: JSON.stringify({ action: "saveWorkoutSession", clientSlug: "samtaylor", workoutName: "X", sets: [{ exercise: "Push-Up", setNumber: 1, weight: 0, reps: 9 }] }) } }).getContent();
check("Apps Script passes a training action to Supabase", JSON.parse(fwd).via === "supabase" && refTab(ref, "Logged Sets").rows.length === lsRowsBefore, fwd);
sent = null;
ref.b.doPost({ postData: { contents: JSON.stringify({ action: "checkGroceryCode", code: "x" }) } });
check("Apps Script keeps everything else", sent === null);
check("the weekly roll-up runs on Supabase", ref.b.rollUpOldSets() === "Rolled up on Supabase." && !!JSON.parse(sent.opts.payload).nonce);
// ---- Stage 2: the clients copy Apps Script sends ----
{
  let mirrorBody = null, posts = 0;
  ref.g.UrlFetchApp.fetch = (url, opts) => {
    posts++;
    mirrorBody = JSON.parse(opts.payload);
    return { getResponseCode: () => 200, getContentText: () => JSON.stringify({ status: "success", counts: { "Sessions Remaining": 1 } }) };
  };
  ["MAXFIT_MIRROR_DIGEST", "MAXFIT_MIRROR_AT"].forEach((k) => props.deleteProperty(k));
  const first = ref.b.run("pushClientsMirror_(false)");
  const sr = ref.b.run("getSheetByGid_(SESSIONS_SHEET_GID)").getDataRange().getDisplayValues();
  const t = mirrorBody && mirrorBody.tabs && mirrorBody.tabs[0];
  check("the clients copy goes as mirrorTabs with a one-time code", mirrorBody && mirrorBody.action === "mirrorTabs" && /^[0-9a-f-]{36}$/i.test(mirrorBody.nonce) && /^Sent /.test(first), first);
  check("the clients copy is Sessions Remaining, every row, without Email", t && t.name === "Sessions Remaining" && t.rows.length === sr.length - 1 && !t.headers.some((h) => /^email$/i.test(h)) && t.headers.length === sr[0].filter((h) => !/^email$/i.test(String(h).trim())).length, t ? t.headers.join("|") : "none");
  check("an unchanged copy isn't sent again", ref.b.run("pushClientsMirror_(false)") === "No change." && posts === 1);
  check("force sends it anyway", /^Sent /.test(ref.b.run("pushClientsMirror_(true)")) && posts === 2);
  ref.g.UrlFetchApp.fetch = () => { throw new Error("network down"); };
  check("a failed send never throws", /^Not sent/.test(ref.b.run("pushClientsMirror_(true)")));
  props.deleteProperty("MAXFIT_SUPABASE_URL");
  check("no Supabase address, nothing sent", /isn't set/.test(ref.b.run("pushClientsMirror_(true)")));
  props.setProperty("MAXFIT_SUPABASE_URL", "https://test-ref.supabase.co/functions/v1/maxfit-api");
  posts = 0;
  ref.g.UrlFetchApp.fetch = (url, opts) => { posts++; return { getResponseCode: () => 200, getContentText: () => JSON.stringify({ status: "success" }) }; };
  props.deleteProperty("MAXFIT_TRAINING_ON_SUPABASE");
  ["MAXFIT_MIRROR_DIGEST", "MAXFIT_MIRROR_AT"].forEach((k) => props.deleteProperty(k));
  ref.b.doPost({ postData: { contents: JSON.stringify({ action: "checkGroceryCode", code: "x" }) } });
  check("an action that doesn't touch clients sends no copy", posts === 0);
  ref.b.doPost({ postData: { contents: JSON.stringify({ action: "setClientStatus", pin: PIN, slug: "nobody", client: "Yes" }) } });
  check("a clients action sends the copy straight after", posts === 1, String(posts));
}
["MAXFIT_TRAINING_ON_SUPABASE", "MAXFIT_SUPABASE_URL", "MAXFIT_IMPORT_SECRET"].forEach((k) => props.deleteProperty(k));
ref.g.UrlFetchApp.fetch = () => { throw new Error("no outside calls in the reference"); };

// ---- Every training action, on both ----
const today = core.sydneyYmd(new Date());
const pastDay = core.sydneyYmd(new Date(Date.now() - 10 * 86400000));
const steps = [
  { action: "assignWorkout", pin: PIN, clientSlug: "jordanlee", workoutName: "Legs", days: ["Mon", "Thu"], workoutNote: "Brace hard", exercises: [
    { name: "Barbell Back Squat", sets: 4, reps: "6-8", note: "-depth first", superset: true, supersetRest: 120 },
    { name: "Romanian Deadlift", sets: 3, reps: "10", dropSets: 2, hideFromProgress: false },
    { name: "Boxing", sets: 5, reps: "", blockType: "Rounds", workSeconds: 120, restSeconds: 60, combos: ["1-2", "1-2-3"], runBy: "Coach", easierOption: true },
  ] },
  { action: "assignWorkout", pin: PIN, clientSlug: "jordanlee", workoutName: "Push", days: ["Tue"], daysB: ["Fri"], thisWeek: "B", exercises: [{ name: "Barbell Bench Press", sets: 3, reps: "8" }] },
  { action: "assignWorkout", pin: PIN, clientSlug: "jordanlee", workoutName: "Legs", days: ["Wed"], exercises: [{ name: "Leg Press", sets: 3, reps: "12", hideFromProgress: true }] },
  { action: "setProgramWeek", pin: PIN, clientSlug: "jordanlee", thisWeek: "A" },
  { action: "reorderWorkouts", pin: PIN, clientSlug: "jordanlee", order: ["Push", "Legs"] },
  // 2026-12-22: picking this week, an A week's order 2, abs that move.
  { action: "setWeekChoice", clientSlug: "jordanlee", week: "B" },
  { action: "setWeekChoice", clientSlug: "jordanlee", week: "A", order: 2 },
  { action: "assignWorkout", pin: PIN, clientSlug: "jordanlee", workoutName: "Push", days: ["Tue"], daysB: ["Fri"], daysA2: ["Wed"], moveAbs: false, exercises: [{ name: "Barbell Bench Press", sets: 3, reps: "8" }, { name: "Plank", sets: 3, reps: "45s" }] },
  { action: "setWeekChoice", clientSlug: "jordanlee", week: "A", order: 2 },
  { action: "setProgramWeek", pin: PIN, clientSlug: "jordanlee", thisWeek: "B" },
  { action: "setWeekChoice", clientSlug: "samtaylor", week: "B" },
  { action: "assignWorkout", pin: "wrong", clientSlug: "jordanlee", workoutName: "Hack", days: [], exercises: [{ name: "X", sets: 1, reps: "1" }] },
  { action: "deleteWorkout", pin: PIN, clientSlug: "samtaylor", workoutName: "Upper body" },
  { action: "saveWorkoutSession", clientSlug: "jordanlee", workoutName: "Legs", notes: "good", sets: [
    { exercise: "Leg Press", setNumber: 1, weight: 120, reps: 12, gym: "Anytime Leichhardt" },
    { exercise: "Leg Press", setNumber: 2, weight: 130, reps: 10, gym: "Anytime Leichhardt" },
  ] },
  { action: "saveWorkoutSession", clientSlug: "jordanlee", workoutName: "Legs", notes: "edited", sets: [
    { exercise: "Leg Press", setNumber: 1, weight: 125, reps: 12, gym: "Anytime Leichhardt" },
  ] },
  { action: "saveWorkoutSession", clientSlug: "jordanlee", workoutName: "Legs", date: pastDay, notes: "fixed a past day", sets: [
    { exercise: "Barbell Back Squat", setNumber: 1, weight: 100, reps: 5, gym: "Home" },
    { exercise: "Run", setNumber: 1, weight: 0, reps: 0, type: "run", duration: 1500, distance: 5.2 },
  ] },
  { action: "saveWorkoutSession", clientSlug: "samtaylor", workoutName: "Boxing", sets: [
    { exercise: "Pads", setNumber: 1, weight: 0, reps: 0, type: "pads", duration: 180 },
  ] },
  { action: "addExercise", name: "Sled Push", movement: "Push", bodyPart: "Legs", primaryMuscles: "quads", secondaryMuscles: "glutes" },
  { action: "addExercise", name: "Sled Push", movement: "Push", bodyPart: "Legs" },
  { action: "addGym", name: "Fitness First Newtown", suburb: "Newtown", addedBy: "Jordan Lee" },
  { action: "addGym", name: "fitness-first newtown", suburb: "Newtown", addedBy: "samtaylor" },
  { action: "saveWorkoutSession", clientSlug: "", workoutName: "" },
];
for (const step of steps) {
  const label = step.action + " (" + (step.workoutName || step.name || step.clientSlug || "") + ")";
  const want = ref.b.doPost({ postData: { contents: JSON.stringify(step) } }).getContent();
  const got = await core.runAction(sql, JSON.parse(JSON.stringify(step)), env);
  const stamp = (t) => t.replace(/"set_at":"[^"]*"/g, '"set_at":"T"'); // "now" in each run
  check(label + ": same reply", stamp(want) === stamp(got), "ref " + want + "\n     db  " + got);
  await compareAll(sql, ref, label);
}

const unknown = await core.runAction(sql, { action: "bookSession" }, env);
check("a stage 2 action is refused, not run", JSON.parse(unknown).message === "Unknown action.", unknown);

// ---- Reads ----
for (const name of ["Exercises", "Workout Exercises", "Logged Sets", "Gyms", "Mix It Up", "Week Choices"]) {
  const r = refTab(ref, name);
  if (!r) continue;
  const want = ref.g.GasFake.csv({ name, quoteAll: true });
  const got = await core.tabCsv(sql, name);
  // Timestamp is "now" in each run, so the two copies can be a second apart: compare everything else.
  const ts = r.headers.findIndex((h) => /^(timestamp|set_at)$/i.test(String(h).trim()));
  const mask = (row) => row.map((c, i) => (i === ts && c !== "Timestamp" ? "TS" : c));
  const wantRows = parseCsv(want).map((row) => mask(row.slice(0, r.headers.length)).join("|"));
  const gotRows = parseCsv(got).map((row) => mask(row).join("|"));
  while (wantRows.length && /^\|*$/.test(wantRows[wantRows.length - 1])) wantRows.pop();
  const i = wantRows.findIndex((x, k) => x !== gotRows[k]);
  check("CSV of " + name + " matches the export", i < 0 && wantRows.length === gotRows.length, i >= 0 ? "row " + (i + 1) + "\n       ref " + wantRows[i] + "\n       db  " + gotRows[i] : wantRows.length + " vs " + gotRows.length);
}
const jordan = parseCsv(await core.tabCsv(sql, "Logged Sets", "jordanlee"));
check("one client's sets only", jordan.length > 1 && jordan[0][0] === "Client" && jordan.slice(1).every((r) => r[0] === "jordanlee"), jordan.length + " rows");
const json = await core.tabJson(sql, "Logged Sets", "samtaylor");
check("JSON read keeps dates", json.rows.length > 0 && json.rows.every((r) => r[json.headers.indexOf("Date")] && typeof r[json.headers.indexOf("Date")] === "object"), JSON.stringify(json.rows[0]));

// ---- card/sheet.js reading through the function (URL building + parsing), with the real project URL filled in ----
{
  const src = readFileSync(join(root, "card/sheet.js"), "utf8").replace(/https:\/\/[a-zA-Z0-9-]+\.supabase\.co\/functions\/v1\/maxfit-api/, "https://test-ref.supabase.co/functions/v1/maxfit-api");
  const asked = [];
  const ctx = vm.createContext({
    console, URL, encodeURIComponent,
    fetch: async (url) => {
      asked.push(url);
      const u = new URL(url);
      if (u.hostname !== "test-ref.supabase.co") throw new Error("went to Google: " + url);
      return { ok: true, text: async () => core.tabCsv(sql, u.searchParams.get("tab"), u.searchParams.get("client")) };
    },
  });
  vm.runInContext(src, ctx);
  check("sheet.js posts training actions to Supabase", vm.runInContext("maxfitApiUrl()", ctx) === "https://test-ref.supabase.co/functions/v1/maxfit-api");
  const sets = await vm.runInContext("fetchLoggedSets('jordanlee')", ctx);
  const want = (await core.loadTab(sql, "Logged Sets", "jordanlee")).rows.length;
  check("sheet.js gets one client's sets from Supabase", sets.rows.length === want && sets.col.client === 0 && sets.col.date >= 0 && sets.col.gym >= 0 && asked.some((a) => /client=jordanlee/.test(a)), sets.rows.length + " vs " + want);
  const wo = await vm.runInContext("fetchWorkoutExercises()", ctx);
  check("sheet.js reads Workout Exercises with every column found", wo.rows.length > 0 && Object.values(wo.col).every((i) => i >= 0), JSON.stringify(wo.col));
  const exs = await vm.runInContext("fetchExercises()", ctx);
  check("sheet.js reads Exercises", exs.rows.length > 100 && exs.col.name === 0 && exs.col.equipment >= 0, exs.rows.length);
  const gyms = await vm.runInContext("fetchGyms()", ctx);
  check("sheet.js reads Gyms", gyms.length >= 1 && gyms[0].name === "Fitness First Newtown", JSON.stringify(gyms[0]));
  const choices = await vm.runInContext("fetchWeekChoices()", ctx);
  check("sheet.js reads Week Choices from Supabase", choices.length >= 1 && choices.every((c) => c.slug && /^\d{4}-\d{2}-\d{2}$/.test(c.week_monday)) && asked.some((a) => /tab=Week%20Choices/.test(a)), JSON.stringify(choices));
  const mix = await vm.runInContext("fetchMixItUp()", ctx);
  check("sheet.js reads Mix It Up (empty here, no tab yet)", Array.isArray(mix.rows), JSON.stringify(mix.col));
  // Not set up yet: everything stays on Google.
  const ctx2 = vm.createContext({ console, URL, encodeURIComponent, fetch: async (url) => ({ ok: true, text: async () => (asked.push(url), "") }) });
  vm.runInContext(readFileSync(join(root, "card/sheet.js"), "utf8").replace(/https:\/\/[a-zA-Z0-9-]+\.supabase\.co\/functions\/v1\/maxfit-api/, "https://YOUR-PROJECT-REF.supabase.co/functions/v1/maxfit-api"), ctx2);
  check("before the URL is filled in, sheet.js still uses Google", /script\.google\.com/.test(vm.runInContext("maxfitApiUrl()", ctx2)) && /docs\.google\.com/.test(vm.runInContext("gvizCsvUrl_('Logged Sets')", ctx2)));
  // Stage 2: fetchSheet reads the clients copy, and falls back to Google when there's none.
  {
    const asked3 = [];
    const ctx3 = vm.createContext({ console, URL, encodeURIComponent, fetch: async (url) => { asked3.push(url); return { ok: true, text: async () => (/supabase/.test(url) ? '"Name","1 on 1 Remaining"\n"Sam Taylor","4"' : '"Name","1 on 1 Remaining"\n"Sam Taylor","9"') }; } });
    vm.runInContext(src, ctx3);
    const sh = await vm.runInContext("fetchSheet()", ctx3);
    check("fetchSheet reads the clients copy from Supabase", sh.rows[0][1] === "4" && asked3.length === 1 && /tab=Sessions%20Remaining/.test(asked3[0]), JSON.stringify(asked3));
    const asked4 = [];
    const ctx4 = vm.createContext({ console, URL, encodeURIComponent, fetch: async (url) => { asked4.push(url); return { ok: true, text: async () => (/supabase/.test(url) ? '{"status":"error","message":"No recent copy of that tab."}' : '"Name","1 on 1 Remaining"\n"Sam Taylor","9"') }; } });
    vm.runInContext(src, ctx4);
    const sh4 = await vm.runInContext("fetchSheet()", ctx4);
    check("with no recent copy, fetchSheet falls back to the Google sheet", sh4.rows[0][1] === "9" && asked4.length === 2 && /docs\.google\.com/.test(asked4[1]), JSON.stringify(asked4));
  }
}

// ---- Weekly roll-up ----
const refMsg = ref.b.rollUpOldSets();
const dbMsg = await core.runRollup(sql, env, false);
check("roll-up says the same", refMsg === dbMsg, refMsg + "\n     " + dbMsg);
await compareAll(sql, ref, "after roll-up", ["Logged Sets", "Logged Sets Archive"]);
check("roll-up archived something", /Rolled up \d+/.test(dbMsg), dbMsg);
const again = await core.runRollup(sql, env, false);
check("second roll-up has nothing to do", /Nothing to roll up/.test(again), again);

// ---- Many saves at once (different clients and the same one) stay whole ----
const before = (await sql`select count(*)::int as n from maxfit.logged_sets`)[0].n;
await Promise.all(Array.from({ length: 12 }, (_, i) => core.runAction(sql, {
  action: "saveWorkoutSession", clientSlug: "racer" + (i % 4), workoutName: "W" + i, sets: [{ exercise: "Push-Up", setNumber: 1, weight: 0, reps: 20 + i }],
}, env)));
const after = (await sql`select count(*)::int as n from maxfit.logged_sets`)[0].n;
check("12 saves at once all land", after === before + 12, before + " -> " + after);

// ---- Many inserts in one spot renumber instead of running out of room ----
await sql`delete from maxfit.gyms where row_no > 1`;
const gymTab = await core.loadTab(sql, "Gyms");
let rows = gymTab.rows.map((r) => r.cells);
let tab = gymTab;
for (let i = 0; i < 60; i++) {
  rows = [rows[0], ["Y", "Gym " + i, "Suburb", "", "", ""], ...rows.slice(1)];
  if (rows.length < 3) rows.push(["Y", "Tail", "", "", "", ""]);
  await sql.begin((tx) => core.saveTab(tx, tab, tab.headers, rows));
  tab = await core.loadTab(sql, "Gyms");
}
check("60 inserts in the same spot keep their order", JSON.stringify(tab.rows.map((r) => r.cells[1])) === JSON.stringify(rows.map((r) => r[1])), tab.rows.map((r) => r.cells[1]).slice(0, 5).join(","));

await sql.end();
console.log(`\n${passes} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
