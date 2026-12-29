// maxfit-api: MaxFit's backend on Supabase (stage 1: training).
//
// GET  ?tab=Logged Sets[&client=slug][&format=json]
//      One training tab as CSV, the same shape Google's sheet export gave
//      card/sheet.js (or typed JSON for the Fuel backend). No sign-in, like
//      the sheet link it replaces.
// POST {"action": "...", ...}
//      The training actions (saving a workout, the coach builder, gyms,
//      adding an exercise), answered by the real Code.gs. Same request and
//      reply as the Apps Script web app.
// POST {"action": "importTabs" | "rollUpOldSets" | "previewSetRollup", "nonce": ..., "staffPin": ...}
//      Max's one-off copy from Google Sheets and the weekly roll-up, sent by
//      Apps Script. No shared secret: this function asks the CRM web app
//      (APPS_SCRIPT_URL, ?supabaseNonce=) whether it issued that one-time code.
//      Each such call also brings the coach PIN, kept in maxfit.settings.
//
// Optional secrets (none are needed): STAFF_PIN and MAXFIT_IMPORT_SECRET
// override the above if set. SUPABASE_DB_URL is provided by Supabase itself.
//
// Deployed with JWT checks off (supabase/config.toml), because the pages call
// it without a Supabase login, exactly as they called Apps Script.

import postgres from "npm:postgres@3.4.5";
import { runAction, runRollup, importTabs, tabCsv, tabJson } from "./core.js";
import { TAB_NAMES, TRAINING_ACTIONS } from "./tabs.js";
import { SOURCE_HASH } from "./gas.generated.js";

const READABLE_TABS = TAB_NAMES.filter((n) => n !== "Logged Sets Archive");
const ADMIN_ACTIONS = ["importTabs", "rollUpOldSets", "previewSetRollup"];
const MAX_BODY = 30 * 1024 * 1024;
// The CRM Apps Script web app (the same URL the pages use).
const APPS_SCRIPT_URL = Deno.env.get("MAXFIT_APPS_SCRIPT_URL") || "https://script.google.com/macros/s/AKfycbya8dm8g5eC4ldAbNYmMCccDCZ6K7encj_q4IzXtKMOpd007RMYhnR3_PJ2eL2gjVDQ/exec";

const env = {
  STAFF_PIN: Deno.env.get("STAFF_PIN") || "",
  MAXFIT_IMPORT_SECRET: Deno.env.get("MAXFIT_IMPORT_SECRET") || "",
};

let sqlClient: ReturnType<typeof postgres> | null = null;
function db() {
  if (!sqlClient) {
    const url = Deno.env.get("SUPABASE_DB_URL");
    if (!url) throw new Error("SUPABASE_DB_URL is missing");
    // prepare: false so it also works through Supabase's connection pooler.
    sqlClient = postgres(url, { prepare: false, max: 3, idle_timeout: 20, onnotice: () => {} });
  }
  return sqlClient;
}

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "content-type",
  "Access-Control-Max-Age": "86400",
};

function json(obj: unknown, status = 200) {
  return new Response(typeof obj === "string" ? obj : JSON.stringify(obj), {
    status,
    headers: { ...CORS, "Content-Type": "application/json" },
  });
}

/** Same-length comparison that doesn't stop at the first wrong character. */
function sameSecret(a: string, b: string) {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** True when the CRM Apps Script says it issued this one-time code for this action (each code works once). */
async function fromAppsScript(nonce: string, action: string) {
  if (!/^[0-9a-f-]{36}$/i.test(nonce)) return false;
  try {
    const r = await fetch(APPS_SCRIPT_URL + "?supabaseNonce=" + encodeURIComponent(nonce) + "&action=" + encodeURIComponent(action), { redirect: "follow" });
    const reply = await r.json();
    return reply && reply.ok === true && reply.action === action;
  } catch {
    return false;
  }
}

let pinCache: { value: string; at: number } | null = null;
/** The coach PIN: the STAFF_PIN secret if set, otherwise the copy Apps Script sent (re-read at most once a minute). */
async function staffPin() {
  if (env.STAFF_PIN) return env.STAFF_PIN;
  if (pinCache && Date.now() - pinCache.at < 60000) return pinCache.value;
  let value = "";
  try {
    const rows = await db()`select value from maxfit.settings where key = 'staff_pin'`;
    value = rows.length ? String(rows[0].value || "") : "";
  } catch {
    value = "";
  }
  pinCache = { value, at: Date.now() };
  return value;
}

async function savePin(pin: unknown) {
  const value = String(pin || "");
  if (value.length < 1 || value.length > 64) return;
  await db()`insert into maxfit.settings (key, value, updated_at) values ('staff_pin', ${value}, now())
    on conflict (key) do update set value = excluded.value, updated_at = now()`;
  pinCache = { value, at: Date.now() };
}

async function handleGet(url: URL) {
  const tab = url.searchParams.get("tab");
  if (!tab) {
    return json({ status: "ok", message: "MaxFit API (Supabase) is running.", stage: 1, code: SOURCE_HASH });
  }
  if (!READABLE_TABS.includes(tab)) return json({ status: "error", message: "Unknown tab." });
  const client = String(url.searchParams.get("client") || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  if (url.searchParams.get("format") === "json") return json(await tabJson(db(), tab, client || null));
  return new Response(await tabCsv(db(), tab, client || null), {
    headers: { ...CORS, "Content-Type": "text/csv; charset=utf-8", "Cache-Control": "no-store" },
  });
}

async function handlePost(req: Request) {
  const length = Number(req.headers.get("content-length") || 0);
  if (length > MAX_BODY) return json({ status: "error", message: "Too big." });
  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(await req.text());
  } catch {
    return json({ status: "error", message: "Bad request." });
  }
  const action = String(payload.action || "");

  if (ADMIN_ACTIONS.includes(action)) {
    const bySecret = env.MAXFIT_IMPORT_SECRET.length >= 16 && sameSecret(String(payload.secret || ""), env.MAXFIT_IMPORT_SECRET);
    if (!bySecret && !(await fromAppsScript(String(payload.nonce || ""), action))) {
      return json({ status: "unauthorized" });
    }
    if (payload.staffPin) await savePin(payload.staffPin);
    if (action === "importTabs") {
      const counts = await importTabs(db(), Array.isArray(payload.tabs) ? payload.tabs : []);
      return json({ status: "success", counts });
    }
    return json({ status: "success", message: await runRollup(db(), { ...env, STAFF_PIN: await staffPin() }, action === "previewSetRollup") });
  }

  if (TRAINING_ACTIONS.includes(action)) {
    // Code.gs lets everyone in when no PIN is set. That's a safe default in a fresh Apps Script
    // project, not on a public URL, so the coach actions wait until the PIN is saved here.
    const pin = await staffPin();
    if (!pin) return json({ status: "error", message: "The coach PIN hasn't reached Supabase yet. Run copyTrainingToSupabase in Apps Script." });
    return json(await runAction(db(), payload, { ...env, STAFF_PIN: pin }, (...a: unknown[]) => console.log(...a)));
  }

  return json({ status: "error", message: "Unknown action." });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  try {
    if (req.method === "GET") return await handleGet(new URL(req.url));
    if (req.method === "POST") return await handlePost(req);
    return json({ status: "error", message: "Method not allowed." });
  } catch (err) {
    console.error(err && (err as Error).stack ? (err as Error).stack : err);
    return json({ status: "error", message: "Something went wrong on our side. Try again." });
  }
});
