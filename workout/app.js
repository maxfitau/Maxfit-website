/*
 * MaxFit workout logger.
 *
 * Opened from the membership card's "Today's Workout" tile
 * (maxfit.now/workout/?id=<client-slug>), or directly if that's ever
 * bookmarked. Identity works exactly like the card: ?id= in the URL, or —
 * failing that — whatever was remembered in localStorage the last time the
 * card itself loaded on this phone (same storage key, same origin, so it's
 * already there for anyone who's opened their card even once before).
 *
 * A client can have several named workouts (a push/pull/legs split, say) —
 * if so, this opens on a picker so they choose which one they're doing
 * today; a client with only one skips straight to it.
 *
 * Three ways to SEE the same workout — Checklist (default), Show all, Simple
 * view — picked from the VIEW button and remembered per member
 * (maxfitWorkoutView|<id>). Switching views never loses anything typed or
 * saved: every view is built from the same underlying set-row elements
 * (buildSetRow), just arranged differently, and a snapshot of whatever's on
 * screen (saved or just typed) is carried across a switch — see
 * snapshotRows_/applySnapshot_.
 *
 * How saving works: every set has its own tick (or, in Simple view, a DONE
 * button). Tapping it commits that set to this phone right away — instantly,
 * no network, so it can't be slow and can't fail — which means closing the
 * page or losing signal mid-workout never costs them anything they've
 * already saved; reopening the workout puts every saved set straight back.
 * "Finish Workout" opens a review screen (time/sets/kg, a personal-best
 * card, what this session trained, and the "how did it feel" note); "Save &
 * Close" there is the one step that actually sends the finished session to
 * Max's sheet. (A workout that was saved but never sent is sent
 * automatically the next time this page opens on a later day, so it isn't
 * stranded on the phone.)
 *
 * A "Today ▾" pill at the top defaults to today. Pointing it at an earlier
 * day logs a session that already happened (a workout done with a client
 * yesterday, say): everything — the phone-side draft, the "last time"
 * numbers, what gets sent — then belongs to THAT day, and it doesn't tick
 * today's "workout completed" box on the card.
 *
 * Coach mode (?coach=1): opened from the check-in page (checkin.html) after
 * Max scans a client's QR code, so he can log THEIR workout on his own phone.
 * It's the same page with the same client id — plus ?workout= to open one
 * workout directly, ?name= for the "Logging for ..." banner, and ?back= so the
 * back arrow returns to the check-in screen. It has no timer (he may be logging
 * after the fact) and never ticks the "workout completed" box, which lives on
 * whichever phone this is.
 *
 * The coach can attach a tip to any exercise and a note to the whole workout
 * (workout/builder.html); they show under the exercise / above the list.
 *
 * Every set also records which gym it was done at (workout/gym.js,
 * 2026-12-10). Machines differ from gym to gym, so for anything that isn't a
 * free weight or bodyweight, "last time" and personal bests only compare
 * sessions at the same gym.
 *
 * The weight prefill is what makes a normal week quick: every set opens with
 * the numbers from the client's most recent PREVIOUS session of that exact
 * exercise — regardless of which named workout it was logged under — so they
 * glance at the number, do the set, and tap the tick (editing first if they
 * went up or down).
 */
const APPS_SCRIPT_URL = "https://script.google.com/macros/s/AKfycbya8dm8g5eC4ldAbNYmMCccDCZ6K7encj_q4IzXtKMOpd007RMYhnR3_PJ2eL2gjVDQ/exec";
const MEMBER_ID_STORAGE_KEY = "maxfitMemberId"; // shared with card/app.js
const WORKOUT_COMPLETE_STORAGE_KEY = "maxfitWorkoutCompleteDate"; // shared with card/app.js
const DRAFT_KEY_PREFIX = "maxfitWorkoutDraft|"; // calendar.js clears drafts by this same key format
const DRAFT_SCHEMA = 2; // bump to make every older draft on every phone get ignored + discarded
const WEIGHT_STEP = 2.5;
const LOG_TIMEOUT_MS = 30000;

/**
 * The ?v= tag this script was loaded with, shown at the bottom of the page so
 * it's obvious which copy a phone is really running — a phone holding an
 * old cached copy shows an older number, or none at all.
 */
const APP_VERSION = (() => {
  try {
    return new URL(document.currentScript.src).searchParams.get("v") || "";
  } catch (err) {
    return "";
  }
})();

const params = new URLSearchParams(window.location.search);
let pendingAddExerciseHandled_ = false; // ?addExercise=, from the Exercise Library — added once, see renderWorkout
let memberId = params.get("id");
if (!memberId) {
  try {
    memberId = localStorage.getItem(MEMBER_ID_STORAGE_KEY);
  } catch (err) {
    // Ignore — memberId stays null, handled below.
  }
}

// Coach mode: see the header comment. None of this grants anything — it only changes what's shown.
const coachMode = params.get("coach") === "1";
const coachClientName = (params.get("name") || "").trim();
const presetWorkoutName = (params.get("workout") || "").trim();

/** Where the back arrow goes from the top level: the check-in page that sent us here (this site only — anything else is ignored), else the client's card. */
function homeHref() {
  if (coachMode) {
    const back = params.get("back");
    if (back) {
      try {
        const url = new URL(back, window.location.href);
        if (url.origin === window.location.origin) return url.href;
      } catch (err) {
        // Not a usable URL — fall through to the card.
      }
    }
  }
  return `../card/?id=${encodeURIComponent(memberId)}`;
}

const els = {
  pageTag: document.getElementById("pageTag"),
  picker: document.getElementById("workoutPicker"),
  pickerList: document.getElementById("workoutPickerList"),
  list: document.getElementById("exerciseList"),
  review: document.getElementById("workoutReview"),
  done: document.getElementById("workoutDone"),
  doneText: document.querySelector(".workout__done-text"),
  status: document.getElementById("status"),
  backLink: document.getElementById("backLink"),
  historyLink: document.getElementById("historyLink"),
  progressLink: document.getElementById("progressLink"),
  restTimer: document.getElementById("restTimer"),
  restValue: document.getElementById("restValue"),
  restLabel: document.getElementById("restLabel"),
  restMinus: document.getElementById("restMinus"),
  restPlus: document.getElementById("restPlus"),
  restClose: document.getElementById("restClose"),
  restPause: document.getElementById("restPause"),
  restReset: document.getElementById("restReset"),
  restTarget: document.getElementById("restTarget"),
};

function showStatus(message, isError) {
  clearTimeout(showStatus._t);
  els.status.textContent = message;
  els.status.hidden = false;
  els.status.classList.toggle("status--error", Boolean(isError));
}

/** A short-lived nudge ("add the reps first") that clears itself, unlike showStatus which stays until replaced. */
function flashStatus(message, isError) {
  showStatus(message, isError);
  showStatus._t = setTimeout(() => {
    els.status.hidden = true;
  }, 3000);
}

/** Local-date key ("2026-9-19") for the card's "workout completed" checkbox — same format card/app.js writes. */
function todayString() {
  const now = new Date();
  return `${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()}`;
}

/**
 * Today as "yyyy-MM-dd" in SYDNEY time — the same day the backend stamps
 * every logged row with, whatever timezone the phone happens to be in, so
 * "today's sets" means the same thing here as it does in the sheet.
 */
function sydneyDateStr() {
  try {
    const parts = new Intl.DateTimeFormat("en-AU", { timeZone: "Australia/Sydney", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date());
    const get = (type) => parts.find((p) => p.type === type).value;
    return `${get("year")}-${get("month")}-${get("day")}`;
  } catch (err) {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  }
}

/** "2026-09-16" / "2026-9-16" -> 20260916 (so dates compare and sort as plain numbers), or NaN if it isn't a date. */
function dateSortKey(raw) {
  const parts = String(raw || "").trim().split("-");
  if (parts.length !== 3) return NaN;
  const [y, m, d] = parts.map((p) => parseInt(p, 10));
  if (!y || !m || !d) return NaN;
  return y * 10000 + m * 100 + d;
}

const DAY_ABBR = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTH_ABBR = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MAX_BACKLOG_DAYS = 365; // how far back a session can be logged

/** "2026-09-19" -> "Sat 19 Sep". */
function friendlyDate(dateStr) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const weekday = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return `${DAY_ABBR[weekday]} ${d} ${MONTH_ABBR[m - 1]}`;
}

/** A "yyyy-MM-dd" date moved by whole days — plain calendar arithmetic, so no timezone or daylight-saving surprises. */
function shiftDate(dateStr, days) {
  const [y, m, d] = dateStr.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d) + days * 86400000).toISOString().slice(0, 10);
}

function formatElapsed(ms) {
  const totalSeconds = Math.floor(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const mins = Math.floor((totalSeconds % 3600) / 60);
  const secs = totalSeconds % 60;
  const paddedMins = hours > 0 ? String(mins).padStart(2, "0") : String(mins);
  const paddedSecs = String(secs).padStart(2, "0");
  return hours > 0 ? `${hours}:${paddedMins}:${paddedSecs}` : `${paddedMins}:${paddedSecs}`;
}

/**
 * Counts up from when the client opens their actual workout (not the
 * picker) — based on wall-clock time each tick rather than counting ticks,
 * so it stays accurate even if the tab is backgrounded and iOS throttles
 * the interval. Writes into whichever element it's given (the timer pill
 * rebuilt in the header each renderWorkout) rather than a fixed global, so
 * a view switch — which doesn't rebuild the header — doesn't interrupt it.
 */
let workoutTimerInterval = null;
let workoutTimerStart = null;

function startWorkoutTimer(valueEl, resumeFromMs) {
  workoutTimerStart = Date.now() - (resumeFromMs || 0);
  if (valueEl) valueEl.textContent = formatElapsed(resumeFromMs || 0);
  if (workoutTimerInterval) clearInterval(workoutTimerInterval);
  workoutTimerInterval = setInterval(() => {
    if (valueEl) valueEl.textContent = formatElapsed(Date.now() - workoutTimerStart);
  }, 1000);
}

function stopWorkoutTimer() {
  if (workoutTimerInterval) {
    clearInterval(workoutTimerInterval);
    workoutTimerInterval = null;
  }
  return workoutTimerStart ? Date.now() - workoutTimerStart : 0;
}

/**
 * Rest-between-sets countdown — separate from the workout-length timer
 * above. Starts fresh at the client's own last-chosen length (default 90s)
 * on every successful set save, rather than extending a running one, since
 * a clean rest after each set is the simplest mental model. Skipped
 * entirely in coach mode: same reasoning as the workout timer, a session
 * logged after the fact has no real rest to time.
 */
let restDuration = 90;
let restRemaining = 0;
let restInterval = null;
let restDoneTimeout = null;
let restIsOneOff = false; // a superset's own rest: -15/+15 change this countdown only, not the page's usual rest
let restTargetSeconds = 90; // what this countdown started from, for Restart and the "90 sec target" line
let restPaused = false;

function formatRest(totalSeconds) {
  const s = Math.max(0, totalSeconds);
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}

function paintRestControls_() {
  if (els.restTarget) els.restTarget.textContent = `${restTargetSeconds} sec target`;
  if (els.restPause) {
    els.restPause.innerHTML = MaxSvg(restPaused ? "play" : "pause", 22);
    els.restPause.setAttribute("aria-label", restPaused ? "Resume rest timer" : "Pause rest timer");
  }
  els.restTimer.classList.toggle("workout__rest--paused", restPaused);
}

/** One tick of the rest countdown. */
function restTick_() {
  restRemaining -= 1;
  if (restRemaining <= 0) {
    clearInterval(restInterval);
    restInterval = null;
    restRemaining = 0;
    els.restValue.textContent = formatRest(0);
    els.restLabel.textContent = "Rest's up — go!";
    els.restTimer.classList.add("workout__rest--done");
    if (navigator.vibrate) navigator.vibrate([150, 100, 150]);
    restDoneTimeout = setTimeout(() => {
      els.restTimer.hidden = true;
    }, 4000);
    return;
  }
  els.restValue.textContent = formatRest(restRemaining);
}

/**
 * The bar's place just above the bottom nav is set in active.css alone (fixed 2026-12-22).
 * It used to be measured here from window.innerHeight and the nav's position, but on a phone
 * those two can disagree for a moment (turning sideways and back, the address bar sliding,
 * the keyboard), and the bar was then left stuck halfway up the screen. This only clears any
 * old measured value.
 */
function positionRestTimer() {
  els.restTimer.style.bottom = "";
}

/** options (a superset's rest): { seconds, label } — its own length, and what the bar says. */
function startRestTimer(options) {
  if (coachMode) return;
  clearInterval(restInterval);
  clearTimeout(restDoneTimeout);
  els.restTimer.classList.remove("workout__rest--done");
  els.restLabel.textContent = (options && options.label) || "Rest timer";
  restIsOneOff = Boolean(options && options.seconds);
  restRemaining = restIsOneOff ? options.seconds : restDuration;
  restTargetSeconds = restRemaining;
  restPaused = false;
  paintRestControls_();
  els.restValue.textContent = formatRest(restRemaining);
  els.restTimer.hidden = false;
  document.body.classList.add("is-resting");
  positionRestTimer();
  restInterval = setInterval(restTick_, 1000);
}

function stopRestTimer() {
  clearInterval(restInterval);
  clearTimeout(restDoneTimeout);
  restInterval = null;
  restPaused = false;
  els.restTimer.hidden = true;
  document.body.classList.remove("is-resting");
}

els.restMinus.addEventListener("click", () => {
  if (!restIsOneOff) restDuration = Math.max(15, restDuration - 15);
  if (restInterval || restPaused) {
    restRemaining = Math.max(1, restRemaining - 15);
    restTargetSeconds = Math.max(15, restTargetSeconds - 15);
    els.restValue.textContent = formatRest(restRemaining);
    paintRestControls_();
  }
});
els.restPlus.addEventListener("click", () => {
  if (!restIsOneOff) restDuration = Math.min(600, restDuration + 15);
  if (restInterval || restPaused) {
    restRemaining += 15;
    restTargetSeconds += 15;
    els.restValue.textContent = formatRest(restRemaining);
    paintRestControls_();
  }
});
if (els.restPause) {
  els.restPause.addEventListener("click", () => {
    if (restPaused) {
      restPaused = false;
      restInterval = setInterval(restTick_, 1000);
    } else if (restInterval) {
      restPaused = true;
      clearInterval(restInterval);
      restInterval = null;
    }
    paintRestControls_();
  });
}
if (els.restReset) els.restReset.addEventListener("click", () => startRestTimer(restIsOneOff ? { seconds: restTargetSeconds } : undefined));
els.restClose.addEventListener("click", stopRestTimer);

function formatWeight(n) {
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
}

/**
 * Finds this client's most recent PREVIOUS session that included this
 * exercise — "session" meaning every row sharing the same Date value, since
 * one log writes every set of that visit with an identical one. Deliberately
 * not scoped to the workout currently open: a client who does Bench Press
 * under both "Push" and "Upper" should see the same last-session numbers
 * either way, since it's the same lift regardless of which named workout
 * it's filed under. Only sessions strictly BEFORE `beforeKey` (the day being
 * logged) count: for today that's everything up to yesterday — sets already
 * saved today are restored separately, and the prefill is meant to show what
 * they did LAST time — and when logging a past day it's what they did before
 * THAT day, never anything after it.
 *
 * "Most recent" is decided by comparing the Date column itself, not by row
 * position: editing an old day in the history calendar re-appends that day's
 * rows at the bottom of the sheet, so the last row is not necessarily the
 * latest date. (Nor does this use Date.parse() on the Timestamp column —
 * Sheets exports that in this sheet's Australian DD/MM/YYYY, which
 * Date.parse() misreads or fails on.)
 *
 * `atGym` (2026-12-10), when given, only counts sets logged at that gym; rows
 * with no gym never match one. Leave it out to look everywhere.
 *
 * Returns a Map of set number -> { weight, reps, gym } for that one session,
 * or null if there isn't one.
 */
function mostRecentSessionSets(setRows, col, clientSlug, exerciseName, beforeKey, atGym) {
  let bestKey = -1;
  for (const row of setRows) {
    if (String(row[col.client] || "").trim().toLowerCase() !== clientSlug) continue;
    if (String(row[col.exercise] || "").trim().toLowerCase() !== exerciseName) continue;
    if (!rowIsAtGym_(row, col, atGym)) continue;
    const key = col.date >= 0 ? dateSortKey(row[col.date]) : NaN;
    if (!Number.isFinite(key) || key >= beforeKey) continue;
    if (key > bestKey) bestKey = key;
  }
  if (bestKey < 0) return null;

  const bySetNumber = new Map();
  for (const row of setRows) {
    if (String(row[col.client] || "").trim().toLowerCase() !== clientSlug) continue;
    if (String(row[col.exercise] || "").trim().toLowerCase() !== exerciseName) continue;
    if (!rowIsAtGym_(row, col, atGym)) continue;
    if (dateSortKey(col.date >= 0 ? row[col.date] : "") !== bestKey) continue;

    const setNumber = Number(row[col.setNumber]);
    const weight = Number(row[col.weight]);
    if (!Number.isFinite(setNumber) || !Number.isFinite(weight)) continue;
    const reps = Number(row[col.reps]);
    bySetNumber.set(setNumber, { weight, reps: Number.isFinite(reps) ? reps : null, gym: rowGym_(row, col) });
  }
  return bySetNumber.size ? bySetNumber : null;
}

function rowGym_(row, col) {
  return col.gym >= 0 ? String(row[col.gym] || "").trim() : "";
}

/** atGym undefined = any gym. Otherwise the row has to name that gym; a blank gym (either side) matches nothing. */
function rowIsAtGym_(row, col, atGym) {
  if (atGym === undefined) return true;
  const wanted = gymKey(atGym);
  return wanted !== "" && gymKey(rowGym_(row, col)) === wanted;
}

/**
 * The best set this client has EVER logged for this exercise (heaviest
 * weight; ties broken by more reps at that weight) — used only for the
 * review screen's "New Personal Best" card. Returns null if the sheet's
 * columns needed to tell can't be found, so that card never guesses.
 * `atGym` as in mostRecentSessionSets.
 */
function allTimeBestSet_(setRows, col, clientSlug, exerciseName, atGym) {
  if (col.weight < 0 || col.exercise < 0 || col.client < 0) return null;
  let best = null;
  for (const row of setRows) {
    if (String(row[col.client] || "").trim().toLowerCase() !== clientSlug) continue;
    if (String(row[col.exercise] || "").trim().toLowerCase() !== exerciseName) continue;
    if (!rowIsAtGym_(row, col, atGym)) continue;
    const weight = Number(row[col.weight]);
    if (!Number.isFinite(weight)) continue;
    const reps = Number(row[col.reps]);
    if (!best || weight > best.weight || (weight === best.weight && Number.isFinite(reps) && reps > (best.reps || 0))) {
      best = { weight, reps: Number.isFinite(reps) ? reps : null };
    }
  }
  return best;
}

/**
 * How many distinct sets the sheet already holds for this client + workout +
 * day — used ONLY to warn that logging is about to replace them (say, the
 * client already logged that session from their own phone). It's a count,
 * never something put on screen as sets. Rows from before the sheet had a
 * Workout Name column can't be told apart by workout, so they aren't counted.
 */
function existingLogCount(setRows, col, clientSlug, workoutName, dateStr) {
  if (col.workoutName < 0 || col.date < 0) return 0;
  const wantedDate = dateSortKey(dateStr);
  const wantedName = workoutName.trim().toLowerCase();
  const seen = new Set();
  for (const row of setRows) {
    if (String(row[col.client] || "").trim().toLowerCase() !== clientSlug) continue;
    if (dateSortKey(row[col.date]) !== wantedDate) continue;
    if (String(row[col.workoutName] || "").trim().toLowerCase() !== wantedName) continue;
    seen.add(`${String(row[col.exercise] || "").trim().toLowerCase()}|${row[col.setNumber]}`);
  }
  return seen.size;
}

// ---- Drafts: the session as it's been saved on this phone -----------------
//
// One draft per (client, workout, day): { clientSlug, workoutName, date, sets,
// notes, rev, pending, updatedAt }. `sets` are only the ones they've tapped
// the tick on. `pending` means "this is ahead of what's in the sheet" — true
// from the moment something's saved until a Save & Close for it succeeds.
// `rev` ticks up on every change, so a request that was in flight while they
// kept saving can't mark newer changes as sent.

let storageUsable = true;
try {
  localStorage.setItem("maxfitStorageProbe", "1");
  localStorage.removeItem("maxfitStorageProbe");
} catch (err) {
  storageUsable = false; // private mode etc. — drafts then live only until the page closes
}
const memoryDrafts = new Map();

function draftKey(clientSlug, workoutName, dateStr) {
  return `${DRAFT_KEY_PREFIX}${clientSlug}|${workoutName.trim().toLowerCase()}|${dateStr}`;
}

/**
 * A draft only counts if it was written by this schema. The first release of
 * per-set saving could fill a draft with sets it had copied out of the sheet
 * rather than sets the client tapped Save on (a bug — those showed up as
 * pre-ticked rows and phantom "Extra" exercises), so anything without the
 * marker is treated as if it doesn't exist and gets cleaned up by
 * flushOldDrafts, never displayed and never sent anywhere.
 */
function readDraft(key) {
  let draft = null;
  if (!storageUsable) {
    draft = memoryDrafts.get(key) || null;
  } else {
    try {
      const raw = localStorage.getItem(key);
      draft = raw ? JSON.parse(raw) : null;
    } catch (err) {
      draft = null;
    }
  }
  return draft && draft.schema === DRAFT_SCHEMA ? draft : null;
}

function writeDraft(key, draft) {
  if (!storageUsable) {
    memoryDrafts.set(key, draft);
    return;
  }
  try {
    localStorage.setItem(key, JSON.stringify(draft));
  } catch (err) {
    memoryDrafts.set(key, draft); // storage full or blocked — at least keep it for this visit
  }
}

function removeDraft(key) {
  memoryDrafts.delete(key);
  try {
    localStorage.removeItem(key);
  } catch (err) {
    // Nothing to clean up.
  }
}

function allDraftKeys() {
  const keys = new Set(memoryDrafts.keys());
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key && key.startsWith(DRAFT_KEY_PREFIX)) keys.add(key);
    }
  } catch (err) {
    // Storage unavailable — memory-only drafts are all there is.
  }
  return Array.from(keys);
}

/** Sends one session to the sheet. Throws on anything but a clean success (offline, timeout, server error). */
async function postSession(draft) {
  GymPicker.flush(); // a gym added with no signal gets created now there is some
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), LOG_TIMEOUT_MS);
  try {
    const res = await fetch(APPS_SCRIPT_URL, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" }, // avoids a CORS preflight
      signal: controller.signal,
      body: JSON.stringify({
        action: "saveWorkoutSession",
        clientSlug: draft.clientSlug,
        workoutName: draft.workoutName,
        date: draft.date,
        sets: draft.sets,
        notes: draft.notes || "",
      }),
    });
    const result = await res.json();
    if (result.status !== "success") throw new Error(result.message || "log failed");
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Marks a draft as finished (they tapped Finish Workout) or takes the mark off (Back to workout), without
 * counting it as a change: `rev` stays the same, so a save already on its way still marks it sent. A
 * finished draft is never shown as "in progress" (card/bottom-nav.js activeWorkout), and one that is
 * still unsent goes to the sheet on the next open of this page (flushOldDrafts). 2026-12-30: the
 * "… in progress" bar used to stay on every screen all day after Finish, sitting over Fuel's Log food.
 */
function markDraftFinished_(key, finished) {
  const draft = readDraft(key);
  if (!draft) return;
  const next = { ...draft };
  if (finished) next.finished = true;
  else delete next.finished;
  writeDraft(key, next);
}

/**
 * Leaving the review screen without Save & Close (the bottom nav, the back arrow, closing the app): they
 * said they'd finished, so the session goes anyway. A beacon still gets sent while the page closes. Its
 * answer can't be read, so the draft stays unsent (and finished) and the next open of this page sends it
 * again; the sheet replaces that day's rows, so the second send changes nothing.
 */
function sendFinishedOnLeave_(ctx) {
  if (!ctx || ctx.dead || !ctx.reviewOpen) return;
  const draft = readDraft(ctx.draftKey);
  if (!draft || !draft.pending || !Array.isArray(draft.sets) || !draft.sets.length) return;
  if (ctx.beaconRev === draft.rev) return;
  try {
    const body = JSON.stringify({
      action: "saveWorkoutSession",
      clientSlug: draft.clientSlug,
      workoutName: draft.workoutName,
      date: draft.date,
      sets: draft.sets,
      notes: draft.notes || "",
    });
    const sent = navigator.sendBeacon && navigator.sendBeacon(APPS_SCRIPT_URL, new Blob([body], { type: "text/plain;charset=utf-8" }));
    if (!sent) fetch(APPS_SCRIPT_URL, { method: "POST", headers: { "Content-Type": "text/plain;charset=utf-8" }, body, keepalive: true }).catch(() => {});
    ctx.beaconRev = draft.rev;
    if (ctx.isToday && !coachMode) localStorage.setItem(WORKOUT_COMPLETE_STORAGE_KEY, todayString());
  } catch (err) {
    // The draft is still on the phone, marked finished; the next open of the workout page sends it.
  }
}

/** The same, when they leave the review screen inside this page (the back arrow to the list, another workout, another date): an ordinary send. */
function sendFinishedInBackground_(ctx) {
  if (!ctx || ctx.dead || !ctx.reviewOpen) return;
  ctx.reviewOpen = false;
  const draft = readDraft(ctx.draftKey);
  if (!draft || !draft.pending || !Array.isArray(draft.sets) || !draft.sets.length) return;
  postSession(draft).then(() => {
    const latest = readDraft(ctx.draftKey);
    if (latest && latest.rev === draft.rev) writeDraft(ctx.draftKey, { ...latest, pending: false });
    if (ctx.isToday && !coachMode) localStorage.setItem(WORKOUT_COMPLETE_STORAGE_KEY, todayString());
  }).catch(() => {
    // Still on the phone, marked finished: the next open of this page sends it.
  });
}

const DRAFT_KEEP_MS = 14 * 24 * 60 * 60 * 1000; // sent drafts are kept this long, then cleaned up

/**
 * A workout that was saved set-by-set but never sent (they forgot to finish,
 * or had no signal) would otherwise sit on the phone forever. Once the day
 * it belongs to is over, send it — every set in it was one they deliberately
 * saved. A draft that's been sent is kept (marked as sent, not deleted) for a
 * couple of weeks rather than thrown away: a session being logged for an
 * earlier day can then be reopened and carried on from where it was left,
 * without the sets already sent being lost. Runs in the background; anything
 * that fails stays put for the next open.
 */
async function flushOldDrafts(todayStr) {
  for (const key of allDraftKeys()) {
    const draft = readDraft(key);
    if (!draft) {
      removeDraft(key); // empty, unreadable, or written by an older schema (see readDraft)
      continue;
    }
    // Today's sessions are still being trained, except one they already tapped Finish on and never got
    // a clean Save & Close for (they left the review screen, or the save timed out): that one goes now.
    if (draft.date === todayStr && !draft.finished) continue;

    if (draft.pending && Array.isArray(draft.sets) && draft.sets.length) {
      try {
        await postSession(draft);
        const latest = readDraft(key);
        if (latest && latest.rev === draft.rev) writeDraft(key, { ...latest, pending: false });
      } catch (err) {
        // Offline, or the server's busy — try again next time the page opens.
      }
      continue;
    }
    if (Date.now() - (draft.updatedAt || 0) > DRAFT_KEEP_MS) removeDraft(key);
  }
}

// ---- Icons ------------------------------------------------------------

const TICK_SVG = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12l5 5L19 7"/></svg>';
const CHECK_CIRCLE_SVG = '<svg width="56" height="56" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9.5"/><path d="M8 12.5l2.7 2.7L16.5 9"/></svg>';
const TROPHY_SVG = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 4h8v4a4 4 0 0 1-8 0V4z"/><path d="M8 5H5a3 3 0 0 0 3 5M16 5h3a3 3 0 0 1-3 5"/><path d="M12 13v3M9 20h6M10 16.5h4v2a1 1 0 0 1-1 1h-2a1 1 0 0 1-1-1v-2z"/></svg>';
const PLAY_SVG = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9.5"/><path d="M10 8.5l6 3.5-6 3.5z" fill="currentColor" stroke="none"/></svg>';
const SOUND_ON_SVG = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 9v6h4l5 4V5L8 9H4z"/><path d="M16.5 8.5a5 5 0 0 1 0 7M19.5 6a9 9 0 0 1 0 12"/></svg>';
const SOUND_OFF_SVG = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 9v6h4l5 4V5L8 9H4z"/><path d="M16 9l5 5M21 9l-5 5"/></svg>';
const VIEW_ICON_SVG = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="5" rx="1.5"/><rect x="3" y="11" width="18" height="5" rx="1.5"/><rect x="3" y="18" width="10" height="3" rx="1.5"/></svg>';
const CALENDAR_ICON_SVG = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="16" rx="2"/><path d="M8 3v4M16 3v4M3 10h18"/></svg>';
const CLOCK_ICON_SVG = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>';
const CL_DIAGRAM_SVG = '<svg width="30" height="30" viewBox="0 0 30 30" fill="none"><rect x="2" y="2" width="26" height="9" rx="2" stroke="currentColor" stroke-width="2"/><rect x="2" y="14" width="26" height="4" rx="1.5" fill="currentColor" opacity="0.35"/><rect x="2" y="21" width="26" height="4" rx="1.5" fill="currentColor" opacity="0.35"/></svg>';
const SA_DIAGRAM_SVG = '<svg width="30" height="30" viewBox="0 0 30 30" fill="none"><rect x="2" y="2" width="26" height="7" rx="1.5" stroke="currentColor" stroke-width="2"/><rect x="2" y="11.5" width="26" height="7" rx="1.5" stroke="currentColor" stroke-width="2"/><rect x="2" y="21" width="26" height="7" rx="1.5" stroke="currentColor" stroke-width="2"/></svg>';
const SV_DIAGRAM_SVG = '<svg width="30" height="30" viewBox="0 0 30 30" fill="none"><rect x="4" y="2" width="22" height="26" rx="3" stroke="currentColor" stroke-width="2"/><rect x="9" y="19" width="12" height="5" rx="1.5" fill="currentColor" opacity="0.4"/></svg>';

/** Plain-text escape for the small bits of user-entered text (an exercise name) interpolated into innerHTML on this page — same purpose as library.js's libEsc, duplicated rather than shared since this page doesn't load that file. */
function libEscApp_(text) {
  const div = document.createElement("div");
  div.textContent = text == null ? "" : String(text);
  return div.innerHTML;
}

function scrollToSet_(el) {
  if (!el) return;
  const calm = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  el.scrollIntoView({ behavior: calm ? "auto" : "smooth", block: "start" });
}

// ---- Set rows ---------------------------------------------------------
//
// One component shared by all three views: the DOM node, its weight/reps
// inputs, and its `_saved`/`_touched` state are identical regardless of
// which view built it — only the layout around them differs (a compact
// grid row for Checklist/Show all, two big stepper cards for Simple view).
// ctx.collectSets() and everything downstream of it reads `_saved` straight
// off these nodes, so that contract never changes.

/**
 * What's typed into a set row right now, and whether it's complete enough to
 * save (reps > 0, and a weight — 0 is fine for bodyweight, blank is not) —
 * EXCEPT a blank compact-variant box falls back to its own grey suggested
 * number (row._suggestedWeight/_suggestedReps, set in buildSetRow): per the
 * brief, tapping the tick with nothing typed confirms the suggestion shown
 * as placeholder text, it doesn't block the save.
 */
function rowValues(row) {
  const weightText = row.querySelector(".workout__weight-input").value.trim();
  const repsText = row.querySelector(".workout__reps-input").value.trim();
  const weight = weightText === "" ? (Number.isFinite(row._suggestedWeight) ? row._suggestedWeight : NaN) : Number(weightText);
  const reps = repsText === "" ? (Number.isFinite(row._suggestedReps) ? row._suggestedReps : NaN) : Number(repsText);
  return { weight, reps, valid: Number.isFinite(weight) && weight >= 0 && Number.isFinite(reps) && reps > 0 };
}

/** Saved = tick solid red (or, in Simple view, the stepper cards get a red border). Editing a saved set's numbers un-ticks it — this is the only place that decides "saved" visually, from the numbers on screen vs. what was last actually saved. */
function refreshRowState(row) {
  const values = rowValues(row);
  const isSaved = Boolean(row._saved) && values.valid && values.weight === row._saved.weight && values.reps === row._saved.reps;
  row.classList.toggle("workout__set--saved", isSaved);
  if (isSaved) row.querySelectorAll(".workout__weight-input--prefilled, .workout__reps-input--prefilled").forEach((el) => el.classList.remove("workout__weight-input--prefilled", "workout__reps-input--prefilled"));
  const tick = row.querySelector(".workout__set-tick");
  if (tick) tick.setAttribute("aria-label", isSaved ? `Set ${row.dataset.setNumber} saved` : `Save set ${row.dataset.setNumber}`);
}

/** Clears the red outline + hint line a failed tick left on this row (compact variant only — Simple view has neither). */
function clearSetInvalid_(row) {
  row.querySelectorAll(".workout__field--invalid").forEach((el) => el.classList.remove("workout__field--invalid"));
  const hint = row.querySelector(".workout__set-hint");
  if (hint) hint.hidden = true;
}

/** Tapping the tick with no weight or reps to fall back to: red-outlines that one field and shows a short line under the row instead of failing silently. */
function markSetInvalid_(row, field, message) {
  clearSetInvalid_(row);
  const target = row.querySelector(field === "weight" ? ".workout__weight" : ".workout__reps");
  if (target) target.classList.add("workout__field--invalid");
  const hint = row.querySelector(".workout__set-hint");
  if (hint) {
    hint.textContent = message;
    hint.hidden = false;
  }
}

/**
 * The Previous column: "80 × 8" under its heading. The words a screen reader
 * needs ("Last time:", "kg") are there but not drawn. At another gym the whole
 * sentence shows on its own line.
 */
function fillPrevious_(el, last) {
  const hidden = (text) => {
    const span = document.createElement("span");
    span.className = "sr-only";
    span.textContent = text;
    return span;
  };
  if (last && last.elsewhere) {
    el.textContent = `Last time: ${lastTimeText_(last)}`;
    return;
  }
  el.replaceChildren(hidden("Last time: "));
  if (!last) {
    el.append("—");
    return;
  }
  el.append(formatWeight(last.weight), hidden(" kg"), Number.isFinite(last.reps) ? ` × ${last.reps}` : "");
}

/** The column headings over a block of sets. */
function buildSetTableHead_() {
  const head = document.createElement("div");
  head.className = "workout__table-head";
  head.setAttribute("aria-hidden", "true");
  head.innerHTML = `<span>Set</span><span>Previous</span><span>Weight (kg)</span><span>Reps</span><span>${MaxSvg("check", 18)}</span>`;
  return head;
}

/** A small body figure with this exercise's muscles lit, as its picture. Null when we don't know its muscles. */
function buildExerciseFigure_(name) {
  if (typeof muscleFigureSvg !== "function") return null;
  const muscles = resolveExerciseMuscles_(name, exerciseIndex_);
  if (!muscles.primary.length && !muscles.secondary.length) return null;
  const entry = exerciseIndex_.byExact[String(name).toLowerCase()];
  const box = document.createElement("span");
  box.className = "workout__figure";
  box.setAttribute("aria-hidden", "true");
  const view = entry && /back/i.test(entry.bestView || "") ? "back" : "front";
  box.innerHTML = muscleFigureSvg(view, `fig-${++figureCount_}`);
  paintMuscleFigure(box.querySelector("svg"), muscles.primary, muscles.secondary);
  box.querySelectorAll("title").forEach((t) => t.remove()); // decoration here: the muscles are written beside it
  return box;
}
let figureCount_ = 0;

/** "Chest · Barbell" under an exercise's name, from the Exercises tab. */
function exerciseKind_(name) {
  const key = String(name).toLowerCase();
  const entry = exerciseIndex_.byExact[key];
  const equipment = equipmentByName_[key];
  const cap = (t) => t.charAt(0).toUpperCase() + t.slice(1);
  return [entry && entry.bodyPart, equipment && equipment !== "none" ? cap(equipment) : ""].filter(Boolean).join(" · ");
}

/** "Personal best: 85 kg × 8" — at this gym, for a gym's own machine. Nothing when there's no weighted history. */
function buildBestChip_(ctx, name) {
  const key = String(name).toLowerCase();
  if (hiddenFromProgress_.has(key)) return null;
  const best = allTimeBestSet_(ctx.setRows, ctx.setCol, ctx.clientSlug, key, isPerGym_(name) ? ctx.gym || "" : undefined);
  if (!best || !(best.weight > 0)) return null;
  const chip = document.createElement("p");
  chip.className = "workout__pb-chip";
  chip.innerHTML = MaxSvg("trophy", 16);
  chip.append(`Personal best: ${formatWeight(best.weight)} kg${best.reps ? ` × ${best.reps}` : ""}`);
  return chip;
}

/** "40 kg × 8", plus where it was when that wasn't this gym ("40 kg × 8 at Anytime Leichhardt"). */
function lastTimeText_(last) {
  const numbers = `${formatWeight(last.weight)} kg${Number.isFinite(last.reps) ? ` × ${last.reps}` : ""}`;
  if (!last.elsewhere) return numbers;
  return last.gym ? `${numbers} at ${last.gym}` : `${numbers} (gym not saved)`;
}

/** "Last session at Glebe: 40 kg × 8": the small grey line above "Previous" when the latest session was at another gym. */
function recentSessionText_(recent) {
  return `Last session at ${recent.gym}: ${formatWeight(recent.weight)} kg${Number.isFinite(recent.reps) ? ` × ${recent.reps}` : ""}`;
}

function buildFirstTimeNote_() {
  const note = document.createElement("p");
  note.className = "workout__gym-note";
  note.textContent = "First time on this machine here — pick a starting weight.";
  return note;
}

/**
 * initial: { weight, reps, saved, suggestion, last } — `saved` rows come
 * back from a draft/the sheet already committed; `suggestion` marks numbers
 * that are only a starting point (last session's, or copied from the set
 * above). options: { variant: "compact"|"simple", hideSaveButton } — Simple
 * view hides the row's own tick, since the page-level DONE button saves it
 * instead (and also decides whether to start a rest timer, which varies by
 * what comes next).
 */
function buildSetRow(exercise, setNumber, initial, onSave, options) {
  const variant = (options && options.variant) || "compact";
  const hideSaveButton = Boolean(options && options.hideSaveButton);

  const row = document.createElement("div");
  row.className = `workout__set workout__set--${variant}`;
  row.dataset.exercise = exercise.name;
  row.dataset.setNumber = String(setNumber);
  row._saved = initial.saved ? { weight: initial.weight, reps: initial.reps } : null;
  row._touched = false;
  row._last = initial.last && Number.isFinite(initial.last.weight) ? { ...initial.last } : null;
  row._recent = initial.recent && Number.isFinite(initial.recent.weight) && initial.recent.gym ? { ...initial.recent } : null; // the latest session at another gym
  // Indirection so a superset's round-navigation logic can rewire what
  // saving this exact row does (rest or not, which round opens next) once
  // it's built — see renderSupersetBody_. Everything else just calls it.
  row._onSave = onSave;

  const weightInput = document.createElement("input");
  weightInput.type = "text";
  weightInput.inputMode = "decimal";
  weightInput.className = "workout__weight-input";
  weightInput.setAttribute("aria-label", `Set ${setNumber} weight in kilograms`);

  const repsInput = document.createElement("input");
  repsInput.type = "number";
  repsInput.inputMode = "numeric";
  repsInput.className = "workout__reps-input";
  repsInput.setAttribute("aria-label", `Set ${setNumber} reps`);

  // "BW" (and a real 0kg suggestion) only for a genuine bodyweight move — a
  // weight of exactly 0 on anything else means "no real suggestion", not
  // "this exercise is bodyweight" (2026-11-19 fix; see isBodyweightExercise_).
  // A bodyweight move always has an obvious suggestion (0kg) even on day
  // one with no history; anything else needs a REAL number — from history,
  // or a starting weight Max has actually filled in — before it gets to
  // suggest one at all.
  const isBodyweight = isBodyweightExercise_(exercise.name);
  const weightSuggestion = initial.weight !== null && initial.weight !== undefined ? initial.weight : (isBodyweight ? 0 : null);
  const hasWeightSuggestion = weightSuggestion !== null && (weightSuggestion > 0 || isBodyweight);
  if (initial.saved) {
    weightInput.value = formatWeight(initial.weight);
    repsInput.value = String(initial.reps);
  } else if (variant === "compact") {
    // Empty, with the suggestion shown as placeholder text only (2026-11 redesign: numbers never sit in the box pretending to be typed) —
    // but the number itself is kept on the row (_suggestedWeight/_suggestedReps, read by rowValues) so tapping the tick with nothing typed
    // still confirms it, per the brief: "using typed values, or the grey suggested values if the client didn't type anything."
    if (hasWeightSuggestion) row._suggestedWeight = weightSuggestion;
    if (initial.reps !== null && initial.reps !== undefined) row._suggestedReps = initial.reps;
    weightInput.placeholder = hasWeightSuggestion ? (isBodyweight && weightSuggestion === 0 ? "BW" : formatWeight(weightSuggestion)) : "kg";
    repsInput.placeholder = initial.reps !== null && initial.reps !== undefined ? String(initial.reps) : (exercise.reps || "reps");
  } else if (!hasWeightSuggestion && row._last && row._last.elsewhere) {
    // First time on this gym's machine: leave the box empty, so DONE can't
    // save another machine's weight (or a 0) without them choosing one.
    weightInput.placeholder = "kg";
    repsInput.placeholder = exercise.reps || "reps";
  } else {
    // Simple view's steppers need a real number to nudge from — 0 when
    // there's no real suggestion, same as before, just no longer shown grey
    // as if it were a known number.
    weightInput.value = formatWeight(hasWeightSuggestion ? weightSuggestion : 0);
    if (hasWeightSuggestion) weightInput.classList.add("workout__weight-input--prefilled");
    if (initial.reps !== null && initial.reps !== undefined) {
      repsInput.value = String(initial.reps);
      repsInput.classList.add("workout__reps-input--prefilled");
    } else {
      repsInput.placeholder = exercise.reps || "reps";
    }
  }

  function touched() {
    row._touched = true;
    refreshRowState(row);
    clearSetInvalid_(row);
  }
  function nudgeWeight(direction) {
    const current = Number(weightInput.value) || 0;
    weightInput.value = formatWeight(Math.max(0, current + direction * WEIGHT_STEP));
    weightInput.classList.remove("workout__weight-input--prefilled");
    touched();
  }
  function nudgeReps(direction) {
    const current = Number(repsInput.value) || 0;
    repsInput.value = String(Math.max(0, current + direction));
    repsInput.classList.remove("workout__reps-input--prefilled");
    touched();
  }
  weightInput.addEventListener("input", () => {
    weightInput.classList.remove("workout__weight-input--prefilled");
    touched();
  });
  repsInput.addEventListener("input", () => {
    repsInput.classList.remove("workout__reps-input--prefilled");
    touched();
  });
  repsInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !hideSaveButton) {
      event.preventDefault();
      row._onSave(row);
    }
  });

  if (variant === "compact") {
    const num = document.createElement("span");
    num.className = "workout__set-num";
    num.textContent = String(setNumber);
    row.appendChild(num);

    if (row._recent) {
      const recent = document.createElement("p");
      recent.className = "workout__set-recent";
      recent.textContent = recentSessionText_(row._recent);
      row.classList.add("workout__set--recent");
      row.appendChild(recent);
    }

    const last = document.createElement("p");
    last.className = "workout__set-last";
    fillPrevious_(last, row._last);
    if (row._last && row._last.elsewhere) {
      last.classList.add("workout__set-last--elsewhere"); // wraps, so the gym's name is never cut off
      row.classList.add("workout__set--elsewhere");
    }
    row.appendChild(last);

    const weightWrap = document.createElement("div");
    weightWrap.className = "workout__weight workout__field";
    weightWrap.appendChild(weightInput);
    row.appendChild(weightWrap);

    const repsWrap = document.createElement("div");
    repsWrap.className = "workout__reps workout__field";
    repsWrap.appendChild(repsInput);
    row.appendChild(repsWrap);

    if (!hideSaveButton) {
      const tick = document.createElement("button");
      tick.type = "button";
      tick.className = "workout__set-tick";
      tick.innerHTML = TICK_SVG;
      tick.addEventListener("click", () => row._onSave(row));
      row.appendChild(tick);
    }

    // Shown by markSetInvalid_/clearSetInvalid_ (ctx.saveSet) when the tick
    // is tapped with no real weight or reps to fall back to — spans the
    // full row, under the fields, rather than a toast that's easy to miss.
    const hint = document.createElement("p");
    hint.className = "workout__set-hint";
    hint.hidden = true;
    row.appendChild(hint);
  } else {
    const field = (labelText, input, minusLabel, plusLabel, onStep) => {
      const wrap = document.createElement("div");
      wrap.className = "workout__simple-field";
      const label = document.createElement("span");
      label.className = "workout__simple-field-label";
      label.textContent = labelText;
      wrap.appendChild(label);
      const stepper = document.createElement("div");
      stepper.className = "workout__simple-stepper";
      const minus = document.createElement("button");
      minus.type = "button";
      minus.className = "workout__simple-step";
      minus.textContent = "−";
      minus.setAttribute("aria-label", minusLabel);
      minus.addEventListener("click", () => onStep(-1));
      const plus = document.createElement("button");
      plus.type = "button";
      plus.className = "workout__simple-step";
      plus.textContent = "+";
      plus.setAttribute("aria-label", plusLabel);
      plus.addEventListener("click", () => onStep(1));
      stepper.append(minus, input, plus);
      wrap.appendChild(stepper);
      return wrap;
    };
    row.appendChild(field("Weight (kg)", weightInput, "Decrease weight", "Increase weight", nudgeWeight));
    row.appendChild(field("Reps", repsInput, "Decrease reps", "Increase reps", nudgeReps));
  }

  refreshRowState(row);
  return row;
}

// ---- Drop sets (2026-11-17) ---------------------------------------------
//
// A drop hangs under one set: same exercise, lighter weight, no rest in
// between. The coach can plan 1-3 on an exercise's last set (Drop Sets
// column), and a client can add one on the day with the Dropset button.
// Drops are never saved (Max's call): they live in ctx.drops, keyed by
// exercise + set number, so they survive a view switch, but they never
// enter allRows_/collectSets, so Logged Sets, history, Strength Progress
// and the muscle map are exactly as before. Their rows are built fresh
// from that data each time a layout paints them.

const DROP_FLAME_SVG = '<svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12.6 2.2c.3 2.6-.8 4.4-2.3 6-1.6 1.7-3.3 3.5-3.3 6.6A5 5 0 0 0 12 20a5 5 0 0 0 5-5.1c0-1.9-.8-3.2-1.7-4.4-.2 1.4-.9 2.5-2 3 .6-3.5-.2-7.6-.7-11.3z"/></svg>';
const MAX_DROPS = 3;

function dropKey_(exerciseName, setNumber) {
  return `${String(exerciseName).toLowerCase()}|${setNumber}`;
}

function dropsFor_(ctx, row) {
  return (ctx.drops && row.dataset && ctx.drops.get(dropKey_(row.dataset.exercise, row.dataset.setNumber))) || [];
}

function pendingDrops_(ctx, row) {
  return dropsFor_(ctx, row).some((drop) => !drop.saved);
}

/** About 20% lighter, to the nearest 2.5 kg. */
function dropWeight_(weight) {
  return Math.max(0, Math.round((weight * 0.8) / WEIGHT_STEP) * WEIGHT_STEP);
}

/** Adds one drop under this set. False when it already has the most allowed. */
function addDrop_(ctx, row) {
  const key = dropKey_(row.dataset.exercise, row.dataset.setNumber);
  const list = ctx.drops.get(key) || [];
  if (list.length >= MAX_DROPS) return false;
  list.push({ planned: false, saved: null });
  ctx.drops.set(key, list);
  return true;
}

/** The coach's planned drops go on the exercise's last set, once per workout on screen. */
function seedPlannedDrops_(ctx, exercise) {
  const count = Math.min(MAX_DROPS, Math.round(Number(exercise.dropSets)) || 0);
  const lower = exercise.name.toLowerCase();
  if (count < 1 || !(exercise.sets >= 1) || ctx.dropsSeeded.has(lower)) return;
  ctx.dropsSeeded.add(lower);
  const key = dropKey_(exercise.name, exercise.sets);
  const list = ctx.drops.get(key) || [];
  while (list.length < count) list.push({ planned: true, saved: null });
  ctx.drops.set(key, list);
}

function centreOn_(el) {
  if (!el) return;
  const calm = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  el.scrollIntoView({ behavior: calm ? "auto" : "smooth", block: "center" });
}

/** Scrolls to the first drop under this set that isn't ticked yet. */
function focusNextDrop_(row) {
  let el = row.nextElementSibling;
  while (el && el.classList.contains("workout__drop")) {
    if (!el.classList.contains("workout__set--saved")) return centreOn_(el);
    el = el.nextElementSibling;
  }
}

/**
 * The drop rows under one set, ready to insert right after it.
 * opts.repaint redraws the layout they sit in; opts.onDone runs once every
 * drop under the set is ticked (rest timer, open the next exercise).
 */
function buildDropRows_(ctx, parentRow, opts) {
  const list = dropsFor_(ctx, parentRow);
  if (!list.length) return [];
  const repaint = (opts && opts.repaint) || (() => {});
  let base = parentRow._saved || rowValues(parentRow);
  const firstOpen = list.findIndex((drop) => !drop.saved);
  return list.map((drop, i) => {
    const suggestion = {
      weight: Number.isFinite(base.weight) ? dropWeight_(base.weight) : null,
      reps: Number.isFinite(base.reps) ? base.reps : null,
    };
    const initial = drop.saved
      ? { weight: drop.saved.weight, reps: drop.saved.reps, saved: true, suggestion: false, last: null }
      : { weight: suggestion.weight, reps: suggestion.reps, saved: false, suggestion: true, last: null };
    const row = buildSetRow({ name: parentRow.dataset.exercise, reps: "" }, `${parentRow.dataset.setNumber}, drop ${i + 1}`, initial, () => tick(), { variant: "compact" });
    // Not a "workout__set": nothing that gathers sets to save ever sees a drop.
    row.classList.remove("workout__set");
    row.classList.add("workout__drop");
    delete row.dataset.exercise;
    if (i === firstOpen && parentRow._saved) row.classList.add("workout__drop--now");

    const weightInput = row.querySelector(".workout__weight-input");
    const repsInput = row.querySelector(".workout__reps-input");
    if (!drop.saved && drop.typedWeight !== undefined) weightInput.value = drop.typedWeight;
    if (!drop.saved && drop.typedReps !== undefined) repsInput.value = drop.typedReps;
    weightInput.addEventListener("input", () => { drop.typedWeight = weightInput.value; });
    repsInput.addEventListener("input", () => { drop.typedReps = repsInput.value; });

    row.querySelector(".workout__set-num").remove();
    // Its own line across the top of the row ("Drop 1", and × for one added
    // by mistake): there's no room for words beside the boxes on a phone.
    const label = row.querySelector(".workout__set-last");
    label.replaceChildren();
    label.classList.add("workout__drop-label");
    label.insertAdjacentHTML("beforeend", DROP_FLAME_SVG);
    const labelText = document.createElement("span");
    labelText.className = "workout__drop-label-text";
    labelText.textContent = `Drop ${i + 1}`;
    label.appendChild(labelText);
    if (!drop.planned && !drop.saved && i === list.length - 1) {
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "workout__drop-remove";
      remove.textContent = "×";
      remove.setAttribute("aria-label", `Remove drop ${i + 1}`);
      remove.addEventListener("click", () => {
        list.pop();
        repaint();
      });
      label.appendChild(remove);
    }

    function tick() {
      const values = rowValues(row);
      if (!values.valid) {
        const needsWeight = !Number.isFinite(values.weight) || values.weight < 0;
        markSetInvalid_(row, needsWeight ? "weight" : "reps", needsWeight ? "Type the weight, then tap the tick." : "Type your reps, then tap the tick.");
        return;
      }
      clearSetInvalid_(row);
      drop.saved = { weight: values.weight, reps: values.reps };
      repaint();
      if (list.every((d) => d.saved)) {
        if (opts && opts.onDone) opts.onDone();
      } else {
        focusNextDrop_(parentRow);
      }
    }

    if (drop.saved) base = drop.saved;
    else base = { weight: suggestion.weight, reps: suggestion.reps };
    return row;
  });
}

/** The red "Dropset" button. onAdd adds the drop and repaints; the fire ring plays once it's in. */
function buildDropsetButton_(onAdd) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "workout__dropset-btn";
  btn.innerHTML = `<span class="workout__dropset-icon">${DROP_FLAME_SVG}</span><span>Dropset</span>`;
  btn.setAttribute("aria-label", "Add a drop set to your last set");
  btn.addEventListener("click", onAdd);
  return btn;
}

/** The fire ring: a red sweep round the button, a glow, and embers rising off it. Embers are skipped for reduced motion. */
function igniteDropset_(btn) {
  if (!btn) return;
  btn.classList.remove("is-lit");
  void btn.offsetWidth; // restart the animation if it's tapped again mid-way
  btn.classList.add("is-lit");
  clearTimeout(btn._litTimer);
  btn._litTimer = setTimeout(() => btn.classList.remove("is-lit"), 1300);
  if (window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const width = btn.offsetWidth;
  for (let i = 0; i < 14; i++) {
    const ember = document.createElement("span");
    ember.className = "workout__ember";
    const size = 3 + Math.random() * 4;
    ember.style.width = `${size}px`;
    ember.style.height = `${size}px`;
    ember.style.left = `${6 + Math.random() * (width - 12)}px`;
    ember.style.setProperty("--drift", `${(Math.random() - 0.5) * 28}px`);
    ember.style.setProperty("--rise", `${-28 - Math.random() * 30}px`);
    ember.style.animationDuration = `${0.8 + Math.random() * 0.5}s`;
    ember.style.animationDelay = `${Math.random() * 0.3}s`;
    btn.appendChild(ember);
    setTimeout(() => ember.remove(), 1700);
  }
}

/** A normal exercise's save: it waits for the set's drops (no rest, no moving on) before the rest timer and the next exercise. */
function plainSetSaver_(ctx, item) {
  return (row) => {
    const waits = !row._saved && pendingDrops_(ctx, row);
    if (!ctx.saveSet(row, waits ? { noRest: true } : undefined)) return;
    if (waits) {
      if (item.repaintDrops) item.repaintDrops();
      focusNextDrop_(row);
      return;
    }
    if (ctx.onItemChanged) ctx.onItemChanged(item);
  };
}

/**
 * Captures exactly what's on screen right now for every set row — saved
 * state AND whatever's currently typed, even if not yet saved — so
 * switching views (which rebuilds every row in the new layout) can restore
 * it. Keyed by exercise name + set number, which is stable across variants.
 */
function snapshotRows_(ctx) {
  const snap = new Map();
  allRows_(ctx).forEach((row) => {
    // A boxing round is a plain object, not a DOM node — nothing to
    // snapshot: it's either saved or it isn't, and that already carries
    // across a view switch via savedByExercise/buildBoxingItem_, same as
    // any other already-logged set.
    if (typeof row.querySelector !== "function") return;
    const key = `${row.dataset.exercise.toLowerCase()}|${row.dataset.setNumber}`;
    snap.set(key, {
      saved: row._saved ? { ...row._saved } : null,
      gym: row._gym || "",
      touched: row._touched,
      weightText: row.querySelector(".workout__weight-input").value,
      repsText: row.querySelector(".workout__reps-input").value,
    });
  });
  return snap;
}

function applySnapshot_(row, snap) {
  const entry = snap && snap.get(`${row.dataset.exercise.toLowerCase()}|${row.dataset.setNumber}`);
  if (!entry) return;
  if (entry.touched || entry.saved) {
    row.querySelector(".workout__weight-input").value = entry.weightText;
    row.querySelector(".workout__reps-input").value = entry.repsText;
    row.querySelectorAll(".workout__weight-input--prefilled, .workout__reps-input--prefilled").forEach((el) => el.classList.remove("workout__weight-input--prefilled", "workout__reps-input--prefilled"));
  }
  row._saved = entry.saved ? { ...entry.saved } : null;
  if (entry.gym) row._gym = entry.gym;
  row._touched = entry.touched;
  refreshRowState(row);
}

/**
 * One exercise's set rows, not yet on the page: last-time numbers, starting
 * weight and anything already saved today. Shared by a normal exercise and a
 * superset's members, which lay the same rows out in rounds. Set numbers
 * stay 1, 2, 3... per exercise either way.
 */
function buildExerciseSets_(ctx, exercise, savedSets, onSave, rowOptions) {
  const { clientSlug, setRows, setCol, startingWeights } = ctx;
  const key = exercise.name.toLowerCase();
  const perGym = isPerGym_(exercise.name);
  // A machine's numbers only count at the gym that machine is in.
  const historySets = mostRecentSessionSets(setRows, setCol, clientSlug, key, ctx.beforeKey, perGym ? ctx.gym || "" : undefined);
  // Never done it at this gym: show what they did elsewhere, but don't fill it in.
  const elsewhere = perGym && !historySets ? mostRecentSessionSets(setRows, setCol, clientSlug, key, ctx.beforeKey) : null;
  // Done it here before, but the latest session was somewhere else (2026-12-19): keep this gym's numbers as the main ones and
  // add the other gym's, small, above them, so a Glebe session isn't hidden by an older one here. Gym-specific exercises only:
  // a free weight's "last time" already is the latest session anywhere. A latest session with no gym saved is skipped.
  const latestAnywhere = perGym && historySets ? mostRecentSessionSets(setRows, setCol, clientSlug, key, ctx.beforeKey) : null;
  const latestGym = latestAnywhere ? [...latestAnywhere.values()][0].gym : "";
  const recentSets = latestAnywhere && latestGym && gymKey(latestGym) !== gymKey(ctx.gym) ? latestAnywhere : null;
  const maxHistSetNumber = historySets ? Math.max(...historySets.keys()) : 0;
  const firstSetHistory = historySets ? historySets.get(1) : null;
  const historyWeight = firstSetHistory ? firstSetHistory.weight : null;
  const prefillWeight = elsewhere ? null : historyWeight !== null ? historyWeight : (startingWeights[key] !== undefined ? startingWeights[key] : null);
  const rows = [];

  /** What the "Last time" line says for one set number. */
  const lastFor = (setNumber) => {
    if (historySets) return historySets.get(setNumber) || historySets.get(maxHistSetNumber) || null;
    if (!elsewhere) return null;
    const set = elsewhere.get(setNumber) || elsewhere.get(Math.max(...elsewhere.keys()));
    return set ? { ...set, elsewhere: true } : null;
  };

  /** The latest session at another gym, for this set number (null when the latest session was here). */
  let recentShown = ""; // the line already on a set above: the same words aren't repeated on every set
  const recentFor = (setNumber) => {
    if (!recentSets) return null;
    const set = recentSets.get(setNumber) || recentSets.get(Math.max(...recentSets.keys())) || null;
    if (!set) return null;
    const text = `${set.weight}|${set.reps}|${set.gym}`;
    if (text === recentShown) return null;
    recentShown = text;
    return set;
  };

  function addRow(addedByClient) {
    const setNumber = rows.length + 1;
    let initial = null;

    const saved = savedSets.get(setNumber);
    if (saved) {
      initial = { weight: saved.weight, reps: saved.reps, saved: true, suggestion: false, last: lastFor(setNumber), recent: recentFor(setNumber) };
    } else if (addedByClient && rows.length) {
      // An extra set is most likely "same again" — start from the set above,
      // unless that one was done on another gym's machine.
      const previous = rows[rows.length - 1];
      const above = rowValues(previous);
      const otherMachine = perGym && previous._gym && gymKey(previous._gym) !== gymKey(ctx.gym);
      if (above.valid && !otherMachine) initial = { weight: above.weight, reps: above.reps, saved: false, suggestion: true, last: lastFor(setNumber), recent: recentFor(setNumber) };
    }
    if (!initial) {
      // Set-for-set against last session where possible (today's Set 2 gets
      // last time's Set 2); a set beyond how many they did last time falls
      // back to repeating the last set of that session rather than going in
      // blind, since that's the closest known data point.
      const hist = historySets && (historySets.get(setNumber) || historySets.get(maxHistSetNumber));
      initial = {
        last: lastFor(setNumber),
        recent: recentFor(setNumber),
        weight: hist ? hist.weight : prefillWeight,
        reps: hist ? hist.reps : null,
        saved: false,
        suggestion: Boolean(hist),
      };
    }
    const row = buildSetRow(exercise, setNumber, initial, onSave, rowOptions);
    if (saved) row._gym = saved.gym || ""; // a saved set stays at the gym it was done at
    if (ctx.activeSnapshot) applySnapshot_(row, ctx.activeSnapshot);
    rows.push(row);
    return row;
  }

  const maxSavedSetNumber = savedSets.size ? Math.max(...savedSets.keys()) : 0;
  const initialRows = Math.max(exercise.sets, maxSavedSetNumber);
  for (let i = 0; i < initialRows; i++) addRow(false);

  return { rows, addRow, historyWeight, prefillWeight, firstTimeHere: Boolean(elsewhere) && !isBodyweightExercise_(exercise.name) };
}

/**
 * The muscle chips used to sit under every exercise name mid-workout — Max
 * found that too much noise while actually training (2026-11-19). Muscles
 * are still one tap away: the exercise name itself links to its library
 * detail (see libraryLink_/makeExerciseNameLink_). Chips stay everywhere
 * else — the builder, the library/Muscles tab, the review screen's muscle
 * list and the week overview — none of those call this file's removed
 * buildExerciseMuscles_, so they're untouched.
 */
function libraryLink_(exerciseName) {
  const qs = new URLSearchParams();
  if (memberId) qs.set("id", memberId);
  qs.set("ex", exerciseName);
  return `library.html?${qs.toString()}`;
}

// Numbers typed into a set but not yet ticked live only on the page, and a draft keeps ticked sets only — so a trip to the
// library and back used to wipe them (2026-11-24). They go into sessionStorage just for that trip (never the draft, which is
// what gets sent to the sheet) and are put back, once, by the next render of the same workout.
const TYPED_TRIP_KEY = "maxfitTypedTrip";

function stashTyped_(ctx) {
  try {
    const rows = {};
    snapshotRows_(ctx).forEach((entry, key) => {
      if (entry.touched && !entry.saved) rows[key] = { touched: true, saved: null, weightText: entry.weightText, repsText: entry.repsText };
    });
    if (Object.keys(rows).length) sessionStorage.setItem(TYPED_TRIP_KEY, JSON.stringify({ draftKey: ctx.draftKey, at: Date.now(), rows }));
  } catch (err) {
    // No session storage: ticked sets still come back from the draft, as before.
  }
}

/** The numbers stashed by stashTyped_ for this workout, as a snapshot map for applySnapshot_, or null. Used once, and only within an hour. */
function takeTypedTrip_(draftKeyValue) {
  try {
    const raw = sessionStorage.getItem(TYPED_TRIP_KEY);
    if (!raw) return null;
    sessionStorage.removeItem(TYPED_TRIP_KEY);
    const trip = JSON.parse(raw);
    if (!trip || trip.draftKey !== draftKeyValue || Date.now() - trip.at > 3600000) return null;
    return new Map(Object.entries(trip.rows || {}));
  } catch (err) {
    return null;
  }
}

/** An exercise name as a link to its library detail — inherits the heading it sits inside, with just a red underline added (workout__exercise-name-link) to show it's tappable. Flushes the draft first (ctx.persist()) so anything already ticked survives a real reload of the workout page on the way back, not just the common case where the browser restores it from bfcache. */
function makeExerciseNameLink_(ctx, exerciseName) {
  const link = document.createElement("a");
  link.className = "workout__exercise-name-link";
  link.href = libraryLink_(exerciseName);
  link.textContent = exerciseName;
  link.addEventListener("click", () => {
    try { ctx.persist(); } catch (err) { /* navigating away either way */ }
    stashTyped_(ctx);
  });
  return link;
}

/** The coach's tip. Inserted as text, never as markup, so whatever was typed is shown exactly as written. */
function buildExerciseTip_(note) {
  const tip = document.createElement("p");
  tip.className = "workout__exercise-tip";
  const tipLabel = document.createElement("span");
  tipLabel.className = "workout__exercise-tip-label";
  tipLabel.textContent = "Tip";
  tip.appendChild(tipLabel);
  tip.appendChild(document.createTextNode(note));
  return tip;
}

/**
 * The play-icon "Watch how" button — hidden whenever an exercise has no
 * video link. Nothing in the sheet carries one yet (no Exercises-tab column
 * for it), so right now this is always hidden; it's wired up ready for when
 * Max wants to add that.
 */
function buildWatchButton_(exercise, size) {
  const url = exercise.video;
  const btn = document.createElement("button");
  btn.type = "button";
  btn.hidden = !url;
  if (size === "large") {
    btn.className = "workout__watch-link";
    btn.innerHTML = `${PLAY_SVG}<span>Watch how</span>`;
  } else {
    btn.className = "workout__watch-btn";
    btn.setAttribute("aria-label", "Watch how to do it");
    btn.innerHTML = PLAY_SVG;
  }
  if (url) btn.addEventListener("click", () => window.open(url, "_blank", "noopener"));
  return btn;
}

// ---- Item model ---------------------------------------------------------
//
// A workout is an ordered list of "items" — a plain exercise, or a superset
// (2+ exercises the builder linked with "Superset with next"), each holding
// its members' already-built set rows. Pure data + row construction; no DOM
// insertion happens here — each view's own layout function decides how to
// arrange these same items and rows on screen.

function itemName_(item) {
  if (item.type === "boxing") return item.activeName || item.exercise.name;
  return item.type === "exercise" ? item.exercise.name : item.members.map((m) => m.exercise.name).join(" + ");
}
function itemTotalCount_(item) {
  if (item.type === "boxing") return item.rounds.length;
  return item.type === "exercise" ? item.sets.rows.length : item.members.reduce((n, m) => n + m.sets.rows.length, 0);
}
function itemSavedCount_(item) {
  const rows = item.type === "boxing" ? item.rounds : item.type === "exercise" ? item.sets.rows : item.members.flatMap((m) => m.sets.rows);
  return rows.filter((r) => r._saved).length;
}
function itemDone_(item) {
  const total = itemTotalCount_(item);
  return total > 0 && itemSavedCount_(item) === total;
}

/**
 * Every set row that exists right now, whether or not it's actually mounted
 * in the DOM — Checklist only attaches the one open item's rows, so a
 * collapsed item's rows (and anything saved or typed into them before they
 * collapsed) would be invisible to a plain `els.list.querySelectorAll(...)`.
 * collectSets, the Finish-tap sweep and the unsaved-entries check all read
 * through this instead, so nothing saved or typed is ever missed just
 * because its exercise isn't the one currently open.
 */
function allRows_(ctx) {
  if (!ctx || !ctx.items) return [];
  return ctx.items.flatMap((item) => {
    if (item.type === "exercise") return item.sets.rows;
    if (item.type === "boxing") return item.rounds;
    return item.members.flatMap((m) => m.sets.rows);
  });
}

/** Builds the ordered top-level items for this workout, including extras saved earlier today — same grouping rule as before (a run of "superset: Y" exercises becomes one group). */
function buildItems_(ctx, exercises, savedByExercise, rowOptions) {
  const items = [];
  const assignedKeys = new Set();
  let supersetCount = 0;
  for (let i = 0; i < exercises.length; ) {
    let last = i;
    // A boxing block never joins a chain, in either direction — it was
    // already forced to superset:false on the way in (init()), and this
    // stops a normal exercise right before one from sweeping it in too.
    while (exercises[last].superset && exercises[last + 1] && exercises[last + 1].blockType !== "Rounds") last++;
    const chain = exercises.slice(i, last + 1);
    chain.forEach((exercise) => assignedKeys.add(exercise.name.toLowerCase()));
    if (chain.length === 1 && chain[0].blockType === "Rounds") {
      items.push(buildBoxingItem_(ctx, chain[0], savedByExercise.get(chain[0].name.toLowerCase())));
    } else if (chain.length > 1) {
      const rest = chain.map((exercise) => exercise.supersetRest).find((seconds) => seconds >= 15 && seconds <= 600) || 90;
      const letter = String.fromCharCode(65 + (supersetCount % 26));
      supersetCount++;
      const members = chain.map((exercise, idx) => {
        const saved = savedByExercise.get(exercise.name.toLowerCase());
        const sets = buildExerciseSets_(ctx, exercise, saved ? saved.sets : new Map(), (row) => ctx.saveSet(row), rowOptions);
        seedPlannedDrops_(ctx, exercise);
        return { exercise, code: `${letter}${idx + 1}`, sets };
      });
      items.push({ type: "superset", letter, word: chain.length >= 3 ? "Circuit" : "Superset", members, restSeconds: rest });
    } else {
      const exercise = chain[0];
      const saved = savedByExercise.get(exercise.name.toLowerCase());
      const item = { type: "exercise", exercise, isExtra: false };
      item.sets = buildExerciseSets_(ctx, exercise, saved ? saved.sets : new Map(), plainSetSaver_(ctx, item), rowOptions);
      seedPlannedDrops_(ctx, exercise);
      items.push(item);
    }
    i = last + 1;
  }

  for (const [lower, saved] of savedByExercise) {
    if (assignedKeys.has(lower)) continue;
    const exercise = { name: saved.name, sets: 1, reps: "" };
    const item = { type: "exercise", exercise, isExtra: true };
    item.sets = buildExerciseSets_(ctx, exercise, saved.sets, plainSetSaver_(ctx, item), rowOptions);
    items.push(item);
  }
  return items;
}

// ---- Boxing rounds --------------------------------------------------------
//
// A boxing block is always its own standalone top-level item (buildItems_
// guards against it ever joining a superset chain, either direction). Its
// "rows" (item.rounds) are plain objects, not DOM elements — nothing here
// touches buildSetRow/rowValues at all, weight and reps are always 0 — but
// they carry the same dataset/_saved/_touched shape every generic consumer
// (allRows_, collectSets, itemDone_, snapshotRows_) already expects, so
// rounds flow through the exact same draft/persist/postSession pipeline
// every normal set does, just with an extra _duration/_type on the entry.

// Max coaches with letters (2026-11-14): L Left, R Right, U Uppercut, S Slip, D Duck, B Body shot.
const COMBO_WORDS_ = { L: "Left", R: "Right", U: "Uppercut", S: "Slip", D: "Duck", B: "Body" };
// The old 1-6 numbering, kept ONLY so a combo saved before the letters still shows correctly.
const OLD_COMBO_WORDS_ = { 1: "Jab", 2: "Cross", 3: "Lead hook", 4: "Rear hook", 5: "Lead uppercut", 6: "Rear uppercut" };

/**
 * "LRSSDUR" (also "L-R-S", "l r s", "LR, pivot") -> nums "L - R - S - S - D - U - R", words
 * "Left · Right · Slip · Slip · Duck · Uppercut · Right". A token made only of the letters L R U S D B is
 * split letter by letter; an old number 1-6 (a combo saved before the letters) shows with the old words;
 * anything else (Freestyle, pivot, step back) is kept as a word, capitalised, in both lines.
 */
function formatCombo_(raw) {
  const text = String(raw || "").trim();
  if (!text) return { nums: "Freestyle", words: "" };
  const cap = (t) => t.charAt(0).toUpperCase() + t.slice(1).toLowerCase();
  const shown = [];
  const spoken = [];
  text.split(/[\s,\-]+/).filter(Boolean).forEach((tok) => {
    if (/^[lrusdb]+$/i.test(tok)) {
      tok.toUpperCase().split("").forEach((ch) => { shown.push(ch); spoken.push(COMBO_WORDS_[ch]); });
    } else if (OLD_COMBO_WORDS_[tok]) {
      shown.push(tok);
      spoken.push(OLD_COMBO_WORDS_[tok]);
    } else {
      shown.push(cap(tok));
      spoken.push(cap(tok));
    }
  });
  return { nums: shown.join(" - "), words: spoken.join(" · ") };
}

/** Shrinks any [data-fit-combo] text inside `root` until it fits on one line, so a long combo ("L - R - S - S - D - U - R") never wraps mid-combo on a narrow phone. Runs after layout. */
function fitComboText_(root) {
  (root || document).querySelectorAll("[data-fit-combo]").forEach((el) => {
    el.style.whiteSpace = "nowrap";
    el.style.fontSize = "";
    let size = parseFloat(getComputedStyle(el).fontSize) || 20;
    // Room is the parent's inside width: the text's own box can be as wide as the text (a card that grew), so it can't be the yardstick.
    const parent = el.parentElement;
    const pcs = parent ? getComputedStyle(parent) : null;
    const room = parent ? parent.clientWidth - parseFloat(pcs.paddingLeft) - parseFloat(pcs.paddingRight) : el.clientWidth;
    let guard = 0;
    while (el.scrollWidth > room + 1 && room > 0 && size > 12 && guard++ < 40) {
      size -= 1;
      el.style.fontSize = size + "px";
    }
  });
}

/** The combo for a given round: set-for-set against the block's combo list (one value in the list already means "every round" this way), repeating the last one if there are more rounds than combos. */
function comboForRound_(combos, roundNumber) {
  if (!combos || !combos.length) return "Freestyle";
  return combos[Math.min(roundNumber, combos.length) - 1] || combos[combos.length - 1] || "Freestyle";
}

function buildBoxingItem_(ctx, exercise, saved) {
  const savedSets = saved ? saved.sets : new Map();
  const item = {
    type: "boxing",
    exercise,
    activeName: exercise.name,
    workSeconds: exercise.workSeconds,
    restSeconds: exercise.restSeconds,
    runBy: exercise.runBy,
    easierOption: exercise.easierOption,
  };
  item.rounds = [];
  for (let n = 1; n <= exercise.sets; n++) {
    const savedRound = savedSets.get(n);
    const round = {
      roundNumber: n,
      combo: comboForRound_(exercise.combos, n),
      _saved: savedRound ? { weight: 0, reps: 0 } : null,
      _duration: savedRound && Number.isFinite(savedRound.duration) ? savedRound.duration : null,
      _type: (savedRound && savedRound.type) || (item.runBy === "Coach" ? "pads" : "round"),
      _gym: (savedRound && savedRound.gym) || "",
      _touched: false,
    };
    // A getter, not a plain property: dataset.exercise always reflects
    // item.activeName (changed by the shadow-boxing swap) without every
    // round needing to be individually rewritten when it happens.
    Object.defineProperty(round, "dataset", { get: () => ({ exercise: item.activeName, setNumber: String(round.roundNumber) }) });
    item.rounds.push(round);
  }
  return item;
}

function buildSavedByExercise_(sets) {
  const map = new Map();
  for (const s of sets) {
    const lower = s.exercise.toLowerCase();
    if (!map.has(lower)) map.set(lower, { name: s.exercise, sets: new Map() });
    // duration/type only mean anything for a boxing round — undefined for every normal set, harmless to carry along either way.
    map.get(lower).sets.set(s.setNumber, { weight: s.weight, reps: s.reps, duration: s.duration, type: s.type, gym: s.gym });
  }
  return map;
}

// ---- "+ Add Exercise" ------------------------------------------------

/** Adds an exercise by name straight into ctx.items (a new set if it's already in this workout) and re-lays-out the current view — the one path both the free-text form and the real exercise picker below feed into. */
function addExerciseToWorkout_(ctx, exerciseName) {
  const existing = ctx.items.find((it) => it.type === "exercise" && it.exercise.name.toLowerCase() === exerciseName.toLowerCase());
  if (existing) {
    existing.sets.addRow(true);
    relayoutCurrentView_(ctx);
    flashStatus(`${existing.exercise.name} is already in this workout — added a set to it.`, false);
    return;
  }
  const exercise = { name: exerciseName, sets: 1, reps: "" };
  const item = { type: "exercise", exercise, isExtra: true };
  item.sets = buildExerciseSets_(ctx, exercise, new Map(), (row) => {
    if (!ctx.saveSet(row)) return;
    if (ctx.onItemChanged) ctx.onItemChanged(item);
  }, ctx.rowOptions);
  ctx.items.push(item);
  relayoutCurrentView_(ctx);
  if (ctx.needGym) ctx.needGym();
}

/**
 * Drops a picked exercise's own muscle data into this page's exerciseIndex_
 * so it resolves correctly for the rest of THIS session (muscle figures,
 * PBs) without a reload — only matters for a brand-new exercise typed into
 * the picker just now; an existing catalog exercise is already indexed.
 */
function mergePickedExerciseIntoIndex_(picked) {
  const name = (picked && picked.name || "").trim();
  if (!name || exerciseIndex_.byExact[name.toLowerCase()]) return;
  const entry = {
    catalogName: name,
    primary: picked.primaryMuscles || [],
    secondary: picked.secondaryMuscles || [],
    movement: picked.movement || "",
    bodyPart: picked.bodyPart || "",
    bestView: picked.bestView || "",
    muscleWeights: picked.muscleWeights || "",
  };
  exerciseIndex_.byExact[name.toLowerCase()] = entry;
  exerciseIndex_.byNormalized[normalizeExerciseName_(name)] = entry;
}

/** "+ Add Exercise" — collapsed button that expands into a name field + confirm, for whatever the client ends up doing instead of what was planned. Adds straight into ctx.items and re-lays-out the current view (relayoutCurrentView_), so it works the same from any of the three views. A one-off custom workout (ctx.isCustomWorkout — "Log my own workout") instead opens the real exercise picker first, with typing a name still there as a fallback. */
function buildAddExerciseControl(ctx) {
  const wrap = document.createElement("div");
  wrap.className = "workout__add-exercise";

  const isCustom = ctx.isCustomWorkout && typeof ExercisePicker !== "undefined";

  const toggleBtn = document.createElement("button");
  toggleBtn.type = "button";
  toggleBtn.className = "workout__add-exercise-toggle";
  toggleBtn.textContent = isCustom ? "+ ADD EXERCISE" : "+ Add Exercise";
  if (isCustom) toggleBtn.classList.add("workout__add-exercise-toggle--custom");
  wrap.appendChild(toggleBtn);

  const form = document.createElement("div");
  form.className = "workout__add-exercise-form";
  form.hidden = true;

  const input = document.createElement("input");
  input.type = "text";
  input.className = "workout__add-exercise-input";
  input.placeholder = "Exercise name";
  input.setAttribute("list", "extraExerciseOptions");
  form.appendChild(input);

  if (!document.getElementById("extraExerciseOptions")) {
    const datalist = document.createElement("datalist");
    datalist.id = "extraExerciseOptions";
    for (const optName of ctx.exerciseNameOptions || []) {
      const option = document.createElement("option");
      option.value = optName;
      datalist.appendChild(option);
    }
    document.body.appendChild(datalist);
  }

  const confirmBtn = document.createElement("button");
  confirmBtn.type = "button";
  confirmBtn.className = "workout__add-exercise-confirm";
  confirmBtn.textContent = "Add";
  form.appendChild(confirmBtn);

  wrap.appendChild(form);

  function openForm() {
    form.hidden = false;
    toggleBtn.hidden = true;
    input.focus();
  }

  function submit() {
    const exerciseName = input.value.trim();
    if (!exerciseName) {
      input.focus();
      return;
    }
    addExerciseToWorkout_(ctx, exerciseName);
    input.value = "";
    form.hidden = true;
    toggleBtn.hidden = false;
  }

  if (isCustom) {
    toggleBtn.addEventListener("click", () => {
      ExercisePicker.open({
        onChoose: (picked) => {
          mergePickedExerciseIntoIndex_(picked);
          addExerciseToWorkout_(ctx, picked.name);
        },
      });
    });
    const typeLink = document.createElement("button");
    typeLink.type = "button";
    typeLink.className = "workout__add-exercise-typelink";
    typeLink.textContent = "Type a name instead";
    typeLink.addEventListener("click", () => {
      typeLink.hidden = true;
      openForm();
    });
    wrap.appendChild(typeLink);
  } else {
    toggleBtn.addEventListener("click", openForm);
  }

  confirmBtn.addEventListener("click", submit);
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter") submit();
  });

  return wrap;
}

/** Re-lays-out whichever view is currently showing, from ctx.items as they stand right now — used after "+ Add Exercise"/"+ Add set" change what items exist, without rebuilding any row's saved/typed state. */
function relayoutCurrentView_(ctx) {
  if (ctx.currentView === "checklist") {
    if (ctx.checklistOpenIndex == null || ctx.checklistOpenIndex >= ctx.items.length) ctx.checklistOpenIndex = ctx.items.length - 1;
    layoutChecklist_(ctx);
  } else if (ctx.currentView === "simple") {
    const preserveStep = ctx.simpleSteps[ctx.simpleIndex];
    const preserveRow = preserveStep && preserveStep.row;
    const preserveItem = preserveStep && preserveStep.item;
    ctx.simpleSteps = buildSimpleSteps_(ctx.items);
    const newIdx = preserveRow
      ? ctx.simpleSteps.findIndex((s) => s.row === preserveRow)
      : preserveItem
        ? ctx.simpleSteps.findIndex((s) => s.item === preserveItem)
        : -1;
    ctx.simpleIndex = newIdx >= 0 ? newIdx : 0;
    layoutSimple_(ctx);
  } else {
    layoutShowAll_(ctx);
  }
}

/** Just re-paints whichever view is showing from ctx.items exactly as they stand — for when a round's _saved state changed (the round timer finishing, or being closed) but the items themselves didn't, so there's nothing to rebuild and no position to lose. */
function refreshCurrentView_(ctx) {
  if (ctx.currentView === "checklist") layoutChecklist_(ctx);
  else if (ctx.currentView === "simple") layoutSimple_(ctx);
  else layoutShowAll_(ctx);
}

function maybeAppendCoachNote_(ctx) {
  if (ctx.coachNote) els.list.appendChild(buildCoachNote(ctx.coachNote));
  const last = lastSessionNote_(ctx);
  if (last) els.list.appendChild(buildLastSessionNote_(last));
}

/**
 * The note left at the bottom of the most recent EARLIER session of this same
 * workout ("knee was feeling dodgy"), so it's in front of them next time.
 * Notes ride along on every row of a saved session (Logged Sets "Notes"), so
 * any row on that day will do. Only the latest earlier session counts: if it
 * has no note, nothing shows (an old note isn't pinned forever). Mix it up's
 * own auto-written notes ("Mix it up · Boxing · 30 min ...") are ignored.
 */
function lastSessionNote_(ctx) {
  if (ctx.lastNoteChecked) return ctx.lastNote;
  ctx.lastNoteChecked = true;
  ctx.lastNote = null;
  const col = ctx.setCol;
  if (!col || col.notes < 0 || col.date < 0 || col.workoutName < 0) return null;
  const wanted = ctx.workoutName.trim().toLowerCase();
  let bestKey = -1;
  let bestDate = "";
  let bestNote = "";
  for (const row of ctx.setRows) {
    if (String(row[col.client] || "").trim().toLowerCase() !== ctx.clientSlug) continue;
    if (String(row[col.workoutName] || "").trim().toLowerCase() !== wanted) continue;
    const key = dateSortKey(row[col.date]);
    if (!Number.isFinite(key) || key >= ctx.beforeKey) continue;
    const note = String(row[col.notes] || "").trim();
    if (key > bestKey) { bestKey = key; bestDate = String(row[col.date]).trim(); bestNote = note; }
    else if (key === bestKey && note && !bestNote) bestNote = note;
  }
  if (bestKey < 0 || !bestNote || /^mix it up ·/i.test(bestNote)) return null;
  ctx.lastNote = { date: bestDate, text: bestNote };
  return ctx.lastNote;
}

function buildLastSessionNote_(last) {
  const box = document.createElement("div");
  box.className = "workout__coach-note workout__last-note";
  const label = document.createElement("span");
  label.className = "workout__coach-note-label";
  label.textContent = `Your note from last time (${friendlyDate(last.date)})`;
  const body = document.createElement("p");
  body.className = "workout__coach-note-text";
  body.textContent = last.text;
  box.append(label, body);
  return box;
}

/** The notes box at the bottom of the workout (all three views). One textarea per workout, moved into each layout as it's rebuilt, saved to the draft as they type and sent with the session; it comes back as "Your note from last time" on their next one. */
function buildNotesBox_(ctx) {
  const box = document.createElement("div");
  box.className = "workout__notes";
  const label = document.createElement("label");
  label.className = "workout__notes-label";
  label.textContent = "Notes for next time";
  if (!ctx.workoutNotesEl) {
    const input = document.createElement("textarea");
    input.className = "workout__notes-input";
    input.rows = 3;
    input.maxLength = 500;
    input.placeholder = "e.g. knee was feeling dodgy, add weight next time";
    const draft = readDraft(ctx.draftKey);
    input.value = (ctx.notesInput && ctx.notesInput.value) || (draft && draft.notes) || "";
    let timer = null;
    const save = () => { clearTimeout(timer); if (!ctx.dead) ctx.persist(); };
    input.addEventListener("input", () => { clearTimeout(timer); timer = setTimeout(save, 600); });
    input.addEventListener("blur", save);
    ctx.workoutNotesEl = input;
    ctx.notesInput = input;
  }
  ctx.workoutNotesEl.id = "workoutNotesInput";
  label.htmlFor = "workoutNotesInput";
  const hint = document.createElement("p");
  hint.className = "workout__notes-hint";
  hint.textContent = "You'll see this at the top next time you do this workout.";
  box.append(label, ctx.workoutNotesEl, hint);
  return box;
}

function updateProgress_(ctx) {
  if (!ctx.items) return;
  const total = ctx.items.length;
  const done = ctx.items.filter(itemDone_).length;
  const sets = ctx.items.reduce((n, item) => n + itemTotalCount_(item), 0);
  const setsDone = ctx.items.reduce((n, item) => n + itemSavedCount_(item), 0);
  const pct = sets ? Math.round((setsDone / sets) * 100) : 0;
  if (ctx.progressTextEl) ctx.progressTextEl.textContent = total ? `${done} of ${total} done` : "";
  if (ctx.progressFillEl) ctx.progressFillEl.style.width = `${pct}%`;
  if (ctx.progressPctEl) ctx.progressPctEl.textContent = `${pct}%`;
  ctx.items.forEach((item) => {
    paintTally_(item);
    if (item.syncRemove) item.syncRemove();
  });
}

// ---- Show all -----------------------------------------------------------
//
// Every exercise open, one under another — closest to the old single view.
// Column labels (Set/Last time/Kg/Reps) sit once in a sticky bar instead of
// repeating per exercise.

function renderExerciseBody_(ctx, item) {
  const wrap = document.createElement("section");
  wrap.className = "workout__exercise";
  if (item.isExtra) wrap.classList.add("workout__exercise--extra");

  const head = document.createElement("div");
  head.className = "workout__exercise-head";
  const figure = buildExerciseFigure_(item.exercise.name);
  if (figure) head.appendChild(figure);
  const titles = document.createElement("div");
  titles.className = "workout__exercise-titles";
  const name = document.createElement("h2");
  name.className = "workout__exercise-name";
  name.appendChild(makeExerciseNameLink_(ctx, item.exercise.name));
  titles.appendChild(name);
  const kind = exerciseKind_(item.exercise.name);
  const target = document.createElement("span");
  target.className = "workout__exercise-target";
  const plan = item.isExtra ? "Extra" : `${item.exercise.reps ? `${item.exercise.sets} × ${item.exercise.reps}` : `${item.exercise.sets} ${item.exercise.sets === 1 ? "set" : "sets"}`}${Number(item.exercise.dropSets) > 0 ? " + drop set" : ""}`;
  target.textContent = [plan, kind].filter(Boolean).join(" · ");
  titles.appendChild(target);
  const chip = buildBestChip_(ctx, item.exercise.name);
  if (chip) titles.appendChild(chip);
  head.appendChild(titles);
  head.appendChild(buildWatchButton_(item.exercise, "small"));
  wrap.appendChild(head);

  if (item.exercise.note) wrap.appendChild(buildExerciseTip_(item.exercise.note));
  if (item.sets.firstTimeHere) wrap.appendChild(buildFirstTimeNote_());

  const setsWrap = document.createElement("div");
  setsWrap.className = "workout__sets";
  const paint = () => {
    setsWrap.replaceChildren();
    item.sets.rows.forEach((row) => {
      setsWrap.appendChild(row);
      buildDropRows_(ctx, row, {
        repaint: paint,
        onDone: () => {
          startRestTimer();
          if (ctx.onItemChanged) ctx.onItemChanged(item);
        },
      }).forEach((el) => setsWrap.appendChild(el));
    });
  };
  item.repaintDrops = paint;
  paint();
  wrap.appendChild(buildSetTableHead_());
  wrap.appendChild(setsWrap);

  const tally = document.createElement("div");
  tally.className = "workout__tally";
  tally.innerHTML = '<span class="workout__tally-text"></span><span class="bar"><span></span></span>';
  item.tallyEl = tally;
  paintTally_(item);
  wrap.appendChild(tally);

  const actions = document.createElement("div");
  actions.className = "workout__set-actions";
  const addBtn = document.createElement("button");
  addBtn.type = "button";
  addBtn.className = "workout__add-set";
  addBtn.textContent = "+ Add set";
  addBtn.addEventListener("click", () => {
    item.sets.addRow(true);
    paint();
    syncRemove();
    updateProgress_(ctx);
  });
  // Takes off the last set, as long as it hasn't been done.
  const removeBtn = document.createElement("button");
  removeBtn.type = "button";
  removeBtn.className = "workout__add-set workout__remove-set";
  removeBtn.textContent = "− Remove set";
  const syncRemove = () => {
    const rows = item.sets.rows;
    removeBtn.disabled = rows.length < 2 || Boolean(rows[rows.length - 1]._saved);
  };
  item.syncRemove = syncRemove;
  removeBtn.addEventListener("click", () => {
    syncRemove();
    if (removeBtn.disabled) return;
    const gone = item.sets.rows.pop();
    ctx.drops.delete(dropKey_(gone.dataset.exercise, gone.dataset.setNumber));
    paint();
    syncRemove();
    updateProgress_(ctx);
    if (ctx.onItemChanged) ctx.onItemChanged(item);
  });
  syncRemove();
  const dropBtn = buildDropsetButton_(() => {
    // On the set they've just done: the last one ticked, or the last set if none are yet.
    const done = item.sets.rows.filter((r) => r._saved);
    const target = done.length ? done[done.length - 1] : item.sets.rows[item.sets.rows.length - 1];
    if (!target) return;
    if (!addDrop_(ctx, target)) {
      flashStatus(`That set already has ${MAX_DROPS} drops.`, false);
      return;
    }
    paint();
    igniteDropset_(dropBtn);
    const drops = setsWrap.querySelectorAll(".workout__drop");
    centreOn_(Array.from(drops).find((el) => !el.classList.contains("workout__set--saved")) || drops[drops.length - 1]);
  });
  actions.append(addBtn, removeBtn, dropBtn);
  wrap.appendChild(actions);

  return wrap;
}

/** "2 of 3 sets completed", under an exercise's sets. */
function paintTally_(item) {
  if (!item.tallyEl) return;
  const total = itemTotalCount_(item);
  const done = itemSavedCount_(item);
  item.tallyEl.querySelector(".workout__tally-text").textContent = `${done} of ${total} set${total === 1 ? "" : "s"} completed`;
  item.tallyEl.querySelector(".bar > span").style.width = total ? `${(done / total) * 100}%` : "0%";
}

function workSecondsText_(seconds) {
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return secs ? `${mins}:${String(secs).padStart(2, "0")}` : `${mins} min`;
}

/**
 * A boxing block's card — shared by Show all (always open) and Checklist's
 * one open item. A coach-run block on the CLIENT's own phone (not coach
 * mode) shows only the info card, no Start: Max runs that one. Everything
 * else — client-run, or ANY block viewed in coach mode — gets the round
 * boxes, the combo list and a Start button that opens the round timer.
 * Re-renders itself (refresh()) after every round state change, the same
 * pattern renderSupersetBody_ uses, since most of those changes (ticking
 * round 1 of 3) don't make the whole item "done" and so wouldn't otherwise
 * trigger Checklist's own re-layout.
 */
function renderBoxingCard_(ctx, item) {
  const wrap = document.createElement("section");
  wrap.className = "workout__exercise";

  const card = document.createElement("div");
  card.className = "workout__boxing";
  wrap.appendChild(card);

  const label = document.createElement("span");
  label.className = "workout__boxing-label";
  label.textContent = item.runBy === "Coach" ? "PADS" : "BOXING";
  card.appendChild(label);

  const head = document.createElement("div");
  head.className = "workout__boxing-head";
  const name = document.createElement("h2");
  name.className = "workout__boxing-name";
  name.textContent = itemName_(item);
  head.appendChild(name);
  head.appendChild(buildWatchButton_(item.exercise, "small"));
  card.appendChild(head);

  const clientLockedOut = item.runBy === "Coach" && !coachMode;
  if (clientLockedOut) {
    const info = document.createElement("div");
    info.className = "workout__boxing-info";
    const title = document.createElement("p");
    title.className = "workout__boxing-info-title";
    const done = itemDone_(item);
    title.textContent = done ? `${item.rounds.length} rounds with Max` : "Pad work with Max";
    const sub = document.createElement("p");
    sub.className = "workout__boxing-info-sub";
    sub.textContent = done ? "Logged by your coach." : "Max runs this one. Bring gloves and wraps.";
    info.append(title, sub);
    card.appendChild(info);
    return wrap;
  }

  const meta = document.createElement("p");
  meta.className = "workout__boxing-meta";
  card.appendChild(meta);

  const roundsRow = document.createElement("div");
  roundsRow.className = "workout__boxing-rounds-row";
  card.appendChild(roundsRow);

  const combosWrap = document.createElement("div");
  combosWrap.className = "workout__boxing-combos";
  card.appendChild(combosWrap);

  const shadowLink = document.createElement("button");
  shadowLink.type = "button";
  shadowLink.className = "workout__boxing-shadow-link";
  shadowLink.textContent = "No bag free? Shadow box instead";
  shadowLink.hidden = !item.easierOption || item.runBy === "Coach";
  shadowLink.addEventListener("click", () => {
    item.activeName = "Shadow Boxing";
    shadowLink.hidden = true;
    refresh();
  });

  const startBtn = document.createElement("button");
  startBtn.type = "button";
  startBtn.className = "workout__boxing-start-btn";

  function refresh() {
    meta.textContent = `${item.rounds.length} round${item.rounds.length === 1 ? "" : "s"} × ${workSecondsText_(item.workSeconds)} · rest ${item.restSeconds}s`;
    name.textContent = itemName_(item);

    const firstUnsavedIdx = item.rounds.findIndex((r) => !r._saved);
    roundsRow.replaceChildren();
    item.rounds.forEach((round, i) => {
      const box = document.createElement("button");
      box.type = "button";
      box.className = "workout__boxing-round-box";
      if (round._saved) {
        box.classList.add("workout__boxing-round-box--done");
        box.innerHTML = TICK_SVG;
      } else {
        if (i === firstUnsavedIdx) box.classList.add("workout__boxing-round-box--now");
        box.textContent = `R${round.roundNumber}`;
      }
      box.setAttribute("aria-label", `Round ${round.roundNumber}${round._saved ? ", done — tap to undo" : ", tap to tick off by hand"}`);
      box.addEventListener("click", () => {
        if (round._saved) ctx.unsaveRound(item, round);
        else ctx.saveRound(item, round, item.workSeconds);
        refresh();
      });
      roundsRow.appendChild(box);
    });

    combosWrap.innerHTML = "";
    item.rounds.forEach((round) => {
      const { nums, words } = formatCombo_(round.combo);
      const line = document.createElement("div");
      line.className = "workout__boxing-combo-line";
      const rn = document.createElement("span");
      rn.className = "workout__boxing-combo-round";
      rn.textContent = `R${round.roundNumber}`;
      const text = document.createElement("div");
      text.className = "workout__boxing-combo-text";
      const n = document.createElement("p");
      n.className = "workout__boxing-combo-nums";
      n.dataset.fitCombo = "1";
      n.textContent = nums;
      text.appendChild(n);
      if (words) {
        const w = document.createElement("p");
        w.className = "workout__boxing-combo-words";
        w.textContent = words;
        text.appendChild(w);
      }
      line.append(rn, text);
      combosWrap.appendChild(line);
    });
    requestAnimationFrame(() => fitComboText_(combosWrap)); // after the card is in the page, so widths are real

    const allDone = itemDone_(item);
    startBtn.textContent = allDone ? "Rounds done" : `Start Round ${(firstUnsavedIdx >= 0 ? firstUnsavedIdx : 0) + 1}`;
    startBtn.disabled = allDone;
  }

  startBtn.addEventListener("click", () => openRoundTimer_(ctx, item));
  card.append(shadowLink, startBtn);

  refresh();
  return wrap;
}

// ---- Round timer — full-screen, shared by every view + coach pads -------
//
// Wall-clock based throughout (endAt, not a tick count), so it stays right
// even if the tab's throttled with the screen locked. One lazily-created
// overlay element reused across opens; a single module-level state object
// (roundTimerState_) drives it. layoutRoundTimer_ rebuilds the screen on
// every phase change (work <-> rest, round N -> N+1) — cheap, same "just
// rebuild it" approach as the rest of this file; updateRoundTimerDisplay_
// alone runs on the fast tick, touching only the two numbers that actually
// need to move every 200ms.

let roundTimerEl_ = null;
let roundTimerState_ = null;

function roundTimerSoundPrefKey_() {
  return "maxfitRoundTimerSound";
}
function readRoundSoundPref_() {
  if (!storageUsable) return true;
  try {
    return localStorage.getItem(roundTimerSoundPrefKey_()) !== "off";
  } catch (err) {
    return true;
  }
}
function writeRoundSoundPref_(on) {
  if (!storageUsable) return;
  try {
    localStorage.setItem(roundTimerSoundPrefKey_(), on ? "on" : "off");
  } catch (err) {
    // Not remembered this time.
  }
}

let wakeLockSentinel_ = null;
async function acquireWakeLock_() {
  try {
    if ("wakeLock" in navigator) wakeLockSentinel_ = await navigator.wakeLock.request("screen");
  } catch (err) {
    // Not available, or the browser refused it (e.g. low battery) — the timer still works, it just won't keep the screen on.
  }
}
function releaseWakeLock_() {
  try {
    if (wakeLockSentinel_) {
      wakeLockSentinel_.release();
      wakeLockSentinel_ = null;
    }
  } catch (err) {
    // Already gone.
  }
}

// One shared AudioContext, created/resumed on the START tap — iOS only
// allows audio after a real user gesture, so creating it lazily here
// (rather than at page load) is what makes the bell actually play.
let sharedAudioCtx_ = null;
function unlockAudio_() {
  try {
    if (!sharedAudioCtx_) sharedAudioCtx_ = new (window.AudioContext || window.webkitAudioContext)();
    if (sharedAudioCtx_.state === "suspended") sharedAudioCtx_.resume();
  } catch (err) {
    // No Web Audio — the timer still works, just silently.
  }
}
function playTone_(freq, durationMs, delayMs) {
  if (!roundTimerState_ || !roundTimerState_.soundOn || !sharedAudioCtx_) return;
  try {
    const ctxA = sharedAudioCtx_;
    const at = ctxA.currentTime + (delayMs || 0) / 1000;
    const osc = ctxA.createOscillator();
    const gain = ctxA.createGain();
    osc.type = "sine";
    osc.frequency.value = freq;
    gain.gain.setValueAtTime(0.0001, at);
    gain.gain.linearRampToValueAtTime(0.3, at + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, at + durationMs / 1000);
    osc.connect(gain).connect(ctxA.destination);
    osc.start(at);
    osc.stop(at + durationMs / 1000 + 0.05);
  } catch (err) {
    // Silently skip this one tone.
  }
}
function playBell_() {
  playTone_(880, 350, 0);
  playTone_(880, 350, 450);
}
function playDoubleBeep_() {
  playTone_(1200, 120, 0);
  playTone_(1200, 120, 180);
}
function vibrate_(pattern) {
  if (navigator.vibrate) navigator.vibrate(pattern);
}

function openRoundTimer_(ctx, item) {
  unlockAudio_();
  const startIdx = item.rounds.findIndex((r) => !r._saved);
  const roundIndex = startIdx >= 0 ? startIdx : 0;

  if (!roundTimerEl_) {
    roundTimerEl_ = document.createElement("div");
    roundTimerEl_.className = "workout__timer-screen";
    roundTimerEl_.hidden = true;
    document.body.appendChild(roundTimerEl_);
  }
  const workMs = item.workSeconds * 1000;
  roundTimerState_ = {
    ctx, item, roundIndex,
    phase: "work",
    paused: false,
    phaseTotalMs: workMs,
    remainingMs: workMs,
    endAt: Date.now() + workMs,
    soundOn: readRoundSoundPref_(),
    beepedTenSec: false,
    tickHandle: null,
  };
  acquireWakeLock_();
  layoutRoundTimer_();
  if (roundTimerState_.tickHandle) clearInterval(roundTimerState_.tickHandle);
  roundTimerState_.tickHandle = setInterval(tickRoundTimer_, 200);
  roundTimerEl_.hidden = false;
}

function closeRoundTimer_() {
  const st = roundTimerState_;
  if (st && st.tickHandle) clearInterval(st.tickHandle);
  releaseWakeLock_();
  roundTimerState_ = null;
  if (roundTimerEl_) roundTimerEl_.hidden = true;
}

function tickRoundTimer_() {
  const st = roundTimerState_;
  if (!st || st.paused) return;
  const remaining = Math.max(0, st.endAt - Date.now());
  st.remainingMs = remaining;

  if (st.phase === "work" && !st.beepedTenSec && remaining <= 10000 && remaining > 0) {
    st.beepedTenSec = true;
    playDoubleBeep_();
  }

  updateRoundTimerDisplay_(remaining, st.phaseTotalMs);
  if (remaining <= 0) onRoundTimerPhaseEnd_();
}

/** Work phase hit 0 (or rest did): logs the finished round if it was work, then moves to rest or the next round's work — or finishes the block if that was the last round. */
function onRoundTimerPhaseEnd_() {
  const st = roundTimerState_;
  if (!st) return;
  if (st.phase === "work") {
    playBell_();
    vibrate_([200, 100, 200]);
    st.ctx.saveRound(st.item, st.item.rounds[st.roundIndex], st.item.workSeconds);
    advanceRoundTimer_();
  } else {
    playBell_();
    vibrate_([150]);
    advanceRoundTimer_();
  }
}

/** Moves from the just-finished phase to whatever's next: work -> rest (if another round remains), rest -> the next round's work, or finishes the block if there's nothing left. */
function advanceRoundTimer_() {
  const st = roundTimerState_;
  if (!st) return;
  const hasNext = st.phase === "work" ? st.roundIndex + 1 < st.item.rounds.length : true;
  if (st.phase === "work" && !hasNext) {
    finishRoundTimer_();
    return;
  }
  if (st.phase === "work") {
    st.phase = "rest";
    st.phaseTotalMs = st.item.restSeconds * 1000;
  } else {
    st.roundIndex += 1;
    st.phase = "work";
    st.phaseTotalMs = st.item.workSeconds * 1000;
  }
  st.remainingMs = st.phaseTotalMs;
  st.endAt = Date.now() + st.phaseTotalMs;
  st.beepedTenSec = false;
  layoutRoundTimer_();
}

function endRoundEarly_() {
  const st = roundTimerState_;
  if (!st || st.phase !== "work") return;
  const elapsedMs = st.phaseTotalMs - Math.max(0, st.paused ? st.remainingMs : st.endAt - Date.now());
  st.ctx.saveRound(st.item, st.item.rounds[st.roundIndex], Math.round(elapsedMs / 1000));
  if (st.roundIndex + 1 < st.item.rounds.length) {
    st.phase = "rest";
    st.phaseTotalMs = st.item.restSeconds * 1000;
    st.remainingMs = st.phaseTotalMs;
    st.endAt = Date.now() + st.phaseTotalMs;
    st.beepedTenSec = false;
    st.paused = false;
    layoutRoundTimer_();
  } else {
    finishRoundTimer_();
  }
}

function togglePauseRoundTimer_() {
  const st = roundTimerState_;
  if (!st || st.phase !== "work") return;
  if (st.paused) {
    st.endAt = Date.now() + st.remainingMs;
    st.paused = false;
  } else {
    st.remainingMs = Math.max(0, st.endAt - Date.now());
    st.paused = true;
  }
  layoutRoundTimer_();
}

function adjustRoundRest_(deltaSeconds) {
  const st = roundTimerState_;
  if (!st || st.phase !== "rest") return;
  const deltaMs = deltaSeconds * 1000;
  st.phaseTotalMs = Math.max(0, st.phaseTotalMs + deltaMs);
  st.remainingMs = Math.max(0, st.remainingMs + deltaMs);
  st.endAt += deltaMs;
}

function skipRoundRest_() {
  const st = roundTimerState_;
  if (!st || st.phase !== "rest") return;
  advanceRoundTimer_();
}

function toggleRoundSound_() {
  const st = roundTimerState_;
  if (!st) return;
  st.soundOn = !st.soundOn;
  writeRoundSoundPref_(st.soundOn);
  layoutRoundTimer_();
}

function finishRoundTimer_() {
  const st = roundTimerState_;
  const ctx = st && st.ctx;
  closeRoundTimer_();
  if (ctx) refreshCurrentView_(ctx);
}

/** One combo split into "large chips", one per token — the coach pad screen's "Your calls this round"; the client screen instead shows the combo as one bold line + the words underneath (same formatCombo_ output, different markup). */
function comboChipsHtml_(combo) {
  const { nums } = formatCombo_(combo);
  return nums.split(" - ").map((tok) => `<span class="workout__timer-call-chip">${libEscApp_(tok)}</span>`).join("");
}

function layoutRoundTimer_() {
  const st = roundTimerState_;
  if (!st) return;
  const { item, roundIndex, phase } = st;
  const round = item.rounds[roundIndex];
  const isCoach = item.runBy === "Coach";
  const isRest = phase === "rest";

  roundTimerEl_.classList.toggle("workout__timer-screen--rest", isRest);
  roundTimerEl_.innerHTML = "";

  const top = document.createElement("div");
  top.className = "workout__timer-top";
  const topText = document.createElement("div");
  topText.className = "workout__timer-top-text";
  if (isCoach) {
    topText.innerHTML = `<span class="workout__timer-coach-tag">Coach · Pads</span><h1 class="workout__timer-coach-name">${libEscApp_(coachClientName || "Client")}</h1><p class="workout__timer-coach-sub">Pad work · ${item.rounds.length} rounds × ${libEscApp_(workSecondsText_(item.workSeconds))} · rest ${item.restSeconds}s</p>`;
  } else {
    const roundLine = isRest ? `Round ${roundIndex + 1} of ${item.rounds.length} done · next: rest ${item.restSeconds}s` : `Round ${roundIndex + 1} of ${item.rounds.length}`;
    topText.innerHTML = `<h1 class="workout__timer-exname">${libEscApp_(itemName_(item))}</h1><p class="workout__timer-roundline">${libEscApp_(roundLine)}</p>`;
  }
  top.appendChild(topText);
  const soundBtn = document.createElement("button");
  soundBtn.type = "button";
  soundBtn.className = "workout__timer-sound";
  soundBtn.setAttribute("aria-label", st.soundOn ? "Turn sound off" : "Turn sound on");
  soundBtn.innerHTML = st.soundOn ? SOUND_ON_SVG : SOUND_OFF_SVG;
  soundBtn.addEventListener("click", toggleRoundSound_);
  top.appendChild(soundBtn);
  roundTimerEl_.appendChild(top);

  const segments = document.createElement("div");
  segments.className = "workout__timer-segments";
  item.rounds.forEach((r, i) => {
    const seg = document.createElement("span");
    seg.className = "workout__timer-seg";
    if (i < roundIndex || (i === roundIndex && isRest)) seg.classList.add("workout__timer-seg--done");
    else if (i === roundIndex) seg.classList.add("workout__timer-seg--now");
    segments.appendChild(seg);
  });
  roundTimerEl_.appendChild(segments);

  const mid = document.createElement("div");
  mid.className = "workout__timer-mid";

  const circumference = 2 * Math.PI * 104;
  const ringWrap = document.createElement("div");
  ringWrap.className = "workout__timer-ring-wrap";
  ringWrap.innerHTML =
    `<svg viewBox="0 0 240 240"><circle class="workout__timer-ring-track" cx="120" cy="120" r="104" fill="none" stroke-width="10" /><circle class="workout__timer-ring-fill" id="roundTimerRingFill" cx="120" cy="120" r="104" fill="none" stroke-width="10" stroke-dasharray="${circumference}" stroke-dashoffset="0" /></svg>` +
    `<div class="workout__timer-ring-mid"><span class="workout__timer-ring-label">${isRest ? "Rest" : "Work"}</span><span class="workout__timer-ring-value" id="roundTimerRingValue"></span><span class="workout__timer-ring-sub">${isRest ? "" : "left in this round"}</span></div>`;
  mid.appendChild(ringWrap);

  if (isRest) {
    const copy = document.createElement("p");
    copy.className = "workout__timer-rest-copy";
    copy.textContent = "Breathe. Shake it out.";
    mid.appendChild(copy);

    const adjust = document.createElement("div");
    adjust.className = "workout__timer-rest-adjust";
    const minus = document.createElement("button");
    minus.type = "button";
    minus.className = "workout__timer-rest-adjust-btn";
    minus.textContent = "−15";
    minus.addEventListener("click", () => {
      adjustRoundRest_(-15);
      layoutRoundTimer_();
    });
    const plus = document.createElement("button");
    plus.type = "button";
    plus.className = "workout__timer-rest-adjust-btn";
    plus.textContent = "+15";
    plus.addEventListener("click", () => {
      adjustRoundRest_(15);
      layoutRoundTimer_();
    });
    adjust.append(minus, plus);
    mid.appendChild(adjust);

    const nextRound = item.rounds[roundIndex + 1];
    const next = document.createElement("div");
    next.className = "workout__timer-card";
    if (nextRound) {
      if (isCoach) {
        next.innerHTML = `<span class="workout__timer-card-label">Up next · Round ${roundIndex + 2}</span><div class="workout__timer-calls-chips" data-fit-combo="1">${comboChipsHtml_(nextRound.combo)}</div>`;
      } else {
        const { nums, words } = formatCombo_(nextRound.combo);
        next.innerHTML = `<span class="workout__timer-card-label">Up next · Round ${roundIndex + 2}</span><p class="workout__timer-card-combo" data-fit-combo="1">${libEscApp_(nums)}</p>${words ? `<p class="workout__timer-card-words">${libEscApp_(words)}</p>` : ""}`;
      }
    }
    mid.appendChild(next);
  } else {
    const card = document.createElement("div");
    card.className = "workout__timer-card";
    if (isCoach) {
      card.innerHTML = `<span class="workout__timer-card-label">Your calls this round</span><div class="workout__timer-calls-chips" data-fit-combo="1">${comboChipsHtml_(round.combo)}</div>`;
    } else {
      const { nums, words } = formatCombo_(round.combo);
      card.innerHTML = `<span class="workout__timer-card-label">This round</span><p class="workout__timer-card-combo" data-fit-combo="1">${libEscApp_(nums)}</p>${words ? `<p class="workout__timer-card-words">${libEscApp_(words)}</p>` : ""}`;
    }
    mid.appendChild(card);
  }
  roundTimerEl_.appendChild(mid);

  const bottom = document.createElement("div");
  bottom.className = "workout__timer-bottom";
  if (isRest) {
    const skip = document.createElement("button");
    skip.type = "button";
    skip.className = "workout__timer-skip-btn";
    skip.textContent = `Skip rest, start Round ${roundIndex + 2}`;
    skip.addEventListener("click", skipRoundRest_);
    bottom.appendChild(skip);
  } else {
    const pause = document.createElement("button");
    pause.type = "button";
    pause.className = "workout__timer-pause-btn";
    pause.textContent = st.paused ? "Resume" : "Pause";
    pause.addEventListener("click", togglePauseRoundTimer_);
    bottom.appendChild(pause);
    const end = document.createElement("button");
    end.type = "button";
    end.className = "workout__timer-end-btn";
    end.textContent = "End round early";
    end.addEventListener("click", endRoundEarly_);
    bottom.appendChild(end);
  }
  if (isCoach) {
    const finish = document.createElement("button");
    finish.type = "button";
    finish.className = "workout__timer-finish-btn";
    finish.textContent = `Finish & log to ${(coachClientName || "their").split(/\s+/)[0]}'s card`;
    finish.addEventListener("click", () => {
      const finishedCtx = st.ctx;
      closeRoundTimer_();
      coachFinishPads_(finishedCtx);
    });
    bottom.appendChild(finish);
  }
  roundTimerEl_.appendChild(bottom);

  fitComboText_(roundTimerEl_); // a long combo shrinks to one line instead of wrapping
  updateRoundTimerDisplay_(st.remainingMs, st.phaseTotalMs);
}

function updateRoundTimerDisplay_(remainingMs, totalMs) {
  const valueEl = document.getElementById("roundTimerRingValue");
  const fillEl = document.getElementById("roundTimerRingFill");
  if (!valueEl || !fillEl) return;
  valueEl.textContent = formatRest(Math.ceil(remainingMs / 1000));
  const circumference = 2 * Math.PI * 104;
  const frac = totalMs > 0 ? Math.max(0, Math.min(1, remainingMs / totalMs)) : 0;
  fillEl.style.strokeDashoffset = String(circumference * (1 - frac));
}

/**
 * The coach pad timer's "Finish & log" — sends whatever pad rounds were
 * ticked (manually or by the timer) straight away, same as Save & Close but
 * skipping the review screen: Max is moving between clients at the gym, not
 * reviewing a muscle map for a session that was never his to train for.
 */
async function coachFinishPads_(ctx) {
  refreshCurrentView_(ctx);
  const draft = ctx.persist();
  if (!draft || !draft.sets.length) return;
  els.status.hidden = true;
  try {
    await postSession(draft);
    const latest = readDraft(ctx.draftKey);
    if (latest && latest.rev === draft.rev) writeDraft(ctx.draftKey, { ...latest, pending: false });
    if (ctx.dead) return;
    const who = coachClientName || "them";
    els.doneText.textContent = `Pad rounds logged for ${who}. Scan the next member's QR code, or tap back to check-in.`;
    els.review.hidden = true;
    els.list.hidden = true;
    els.done.hidden = false;
    els.done.scrollIntoView({ behavior: "smooth", block: "nearest" });
  } catch (err) {
    if (!ctx.dead) showStatus("Couldn't reach the server — the rounds are saved on this phone. Open this block again and tap Finish once you have signal.", true);
  }
}

/**
 * A superset's full round-by-round body — shared by Show all (always shown
 * this way) and Checklist (shown this way only for the one open item). One
 * set of A1, one of A2, rest, Round 2 — only the layout is different from a
 * normal exercise; every set still saves through ctx.saveSet with the same
 * exercise name and set number, so Logged Sets, history, progress and the
 * muscle map see no difference.
 */
function renderSupersetBody_(ctx, item) {
  const section = document.createElement("section");
  section.className = "workout__ss";

  const pill = document.createElement("span");
  pill.className = "workout__ss-pill";
  pill.textContent = `${item.word} ${item.letter}`;
  section.appendChild(pill);

  const rule = document.createElement("p");
  rule.className = "workout__ss-rule";
  rule.textContent = `${item.word}: do these back to back, then rest ${supersetRestText_(item.restSeconds)}`;
  section.appendChild(rule);

  const overview = document.createElement("div");
  overview.className = "workout__ss-overview";
  item.members.forEach((member, i) => {
    const { exercise } = member;
    const line = document.createElement("div");
    line.className = "workout__ss-overview-line";
    const letterBadge = document.createElement("span");
    letterBadge.className = "workout__ss-letter";
    letterBadge.textContent = member.code;
    const name = makeExerciseNameLink_(ctx, exercise.name);
    name.classList.add("workout__ss-overview-name");
    line.append(letterBadge, name, buildWatchButton_(exercise, "small"));
    const block = document.createElement("div");
    block.className = "workout__ss-overview-row";
    block.appendChild(line);
    if (exercise.note) block.appendChild(buildExerciseTip_(exercise.note));
    if (member.sets.firstTimeHere) block.appendChild(buildFirstTimeNote_());
    overview.appendChild(block);
    if (i < item.members.length - 1) {
      const div = document.createElement("div");
      div.className = "workout__ss-divider";
      overview.appendChild(div);
    }
  });
  section.appendChild(overview);

  const roundsWrap = document.createElement("div");
  roundsWrap.className = "workout__ss-rounds";
  section.appendChild(roundsWrap);

  const doneLine = document.createElement("p");
  doneLine.className = "workout__ss-done";
  doneLine.textContent = `${item.word} ${item.letter} done ✓`;
  section.appendChild(doneLine);

  const adds = document.createElement("div");
  adds.className = "workout__ss-adds";
  item.members.forEach((member) => {
    const add = document.createElement("button");
    add.type = "button";
    add.className = "workout__add-set";
    add.textContent = `+ ${member.code} set`;
    add.setAttribute("aria-label", `Add a set of ${member.exercise.name}`);
    add.addEventListener("click", () => addSet(member));
    adds.appendChild(add);
  });
  const ssDrop = buildDropsetButton_(() => {
    const { order } = supersetOrder_(item.members);
    const done = order.filter((o) => o.row._saved);
    const pick = done.length ? done[done.length - 1] : firstUnsaved(order);
    if (!pick) return;
    if (!addDrop_(ctx, pick.row)) {
      flashStatus(`That set already has ${MAX_DROPS} drops.`, false);
      return;
    }
    openRound = pick.round;
    render();
    igniteDropset_(ssDrop);
    focusNextDrop_(pick.row);
  });
  adds.appendChild(ssDrop);
  section.appendChild(adds);

  const firstUnsaved = (order) => order.find((o) => !o.row._saved) || null;
  let openRound = 0;

  function render() {
    const { rounds, order } = supersetOrder_(item.members);
    const now = firstUnsaved(order);
    roundsWrap.replaceChildren();
    for (let round = 1; round <= rounds; round++) {
      const roundItems = order.filter((o) => o.round === round);
      const finished = roundItems.every((o) => o.row._saved);

      const fold = document.createElement("button");
      fold.type = "button";
      fold.className = "workout__ss-fold";
      fold.classList.toggle("workout__ss-fold--done", finished);
      fold.hidden = round === openRound;
      const foldTitle = document.createElement("span");
      foldTitle.className = "workout__ss-fold-title";
      foldTitle.textContent = `Round ${round}${finished ? " ✓" : ""}`;
      const foldSummary = document.createElement("span");
      foldSummary.className = "workout__ss-fold-summary";
      roundItems.forEach((o) => {
        const line = document.createElement("span");
        const saved = o.row._saved;
        line.textContent = saved
          ? `${o.member.code} ${formatWeight(saved.weight)} kg × ${saved.reps}`
          : `${o.member.code} ${o.extra ? "extra set" : `set ${o.setNumber}`}`;
        foldSummary.appendChild(line);
      });
      fold.append(foldTitle, foldSummary);
      fold.addEventListener("click", () => {
        openRound = round;
        render();
        scrollToSet_(roundsWrap.querySelector(`[data-round="${round}"]`));
      });
      roundsWrap.appendChild(fold);

      const body = document.createElement("div");
      body.className = "workout__ss-round";
      body.dataset.round = String(round);
      body.hidden = round !== openRound;
      const title = document.createElement("h3");
      title.className = "workout__ss-round-title";
      title.textContent = `Round ${round} of ${rounds}`;
      body.appendChild(title);
      body.appendChild(buildSetTableHead_());
      roundItems.forEach((o) => {
        const isNow = o === now;
        const itemWrap = document.createElement("div");
        itemWrap.className = "workout__ss-item";
        itemWrap.classList.toggle("workout__ss-item--now", isNow);
        const h = document.createElement("div");
        h.className = "workout__ss-item-head";
        const badge = document.createElement("span");
        badge.className = "workout__ss-letter";
        badge.textContent = o.member.code;
        const nm = document.createElement("h4");
        nm.className = "workout__ss-item-name";
        nm.textContent = `${isNow ? "Now: " : ""}${o.member.exercise.name}`;
        h.append(badge, nm);
        if (o.extra) {
          const tag = document.createElement("span");
          tag.className = "workout__ss-item-tag";
          tag.textContent = "Extra set";
          h.appendChild(tag);
        }
        itemWrap.appendChild(h);
        itemWrap.appendChild(o.row);
        buildDropRows_(ctx, o.row, {
          repaint: render,
          onDone: () => { if (o.row._saved) advance(o.row); else render(); },
        }).forEach((el) => itemWrap.appendChild(el));
        body.appendChild(itemWrap);
      });
      roundsWrap.appendChild(body);
    }
    doneLine.hidden = Boolean(now);
  }

  function restFor(label) {
    startRestTimer({ seconds: item.restSeconds, label });
  }

  function onSave(row) {
    const wasSaved = Boolean(row._saved);
    if (!ctx.saveSet(row, { noRest: true })) return;
    if (wasSaved) {
      render();
      if (ctx.onItemChanged) ctx.onItemChanged(item);
      return;
    }
    if (pendingDrops_(ctx, row)) {
      // Its drops come first, straight away; the round carries on once they're ticked.
      render();
      focusNextDrop_(row);
      return;
    }
    advance(row);
  }

  function advance(row) {
    const { order } = supersetOrder_(item.members);
    const saved = order.find((o) => o.row === row);
    const nextHere = firstUnsaved(order.filter((o) => o.round === saved.round));
    if (nextHere) {
      if (nextHere.member === saved.member) restFor("Rest, then extra set");
      openRound = saved.round;
      render();
      scrollToSet_(roundsWrap.querySelector(".workout__ss-item--now") || roundsWrap);
      if (ctx.onItemChanged) ctx.onItemChanged(item);
      return;
    }
    const next = firstUnsaved(order);
    if (next) {
      restFor(`Rest, then Round ${next.round}`);
      openRound = next.round;
      render();
      scrollToSet_(roundsWrap.querySelector(`[data-round="${next.round}"]`));
      if (ctx.onItemChanged) ctx.onItemChanged(item);
      return;
    }
    openRound = 0;
    render();
    if (ctx.onItemChanged) ctx.onItemChanged(item);
  }

  function addSet(member) {
    member.sets.addRow(true);
    const { order } = supersetOrder_(item.members);
    const now = firstUnsaved(order);
    if (now) openRound = now.round;
    render();
    scrollToSet_(roundsWrap.querySelector(".workout__ss-item--now"));
    updateProgress_(ctx);
  }

  item.members.forEach((member) => member.sets.rows.forEach((row) => { row._onSave = onSave; }));

  const startAt = firstUnsaved(supersetOrder_(item.members).order);
  openRound = startAt ? startAt.round : 0;
  render();

  return section;
}

/** The set order for a superset: one set of each exercise per round; uneven counts finish their extra sets at the end of the last round. */
function supersetOrder_(members) {
  const rounds = Math.min(...members.map((m) => m.sets.rows.length));
  const most = Math.max(...members.map((m) => m.sets.rows.length));
  const order = [];
  for (let setNumber = 1; setNumber <= most; setNumber++) {
    members.forEach((member) => {
      const row = member.sets.rows[setNumber - 1];
      if (row) order.push({ member, row, setNumber, round: Math.min(setNumber, rounds), extra: setNumber > rounds });
    });
  }
  return { rounds, order };
}

function supersetRestText_(seconds) {
  return seconds >= 120 && seconds % 60 === 0 ? `${seconds / 60} min` : `${seconds}s`;
}

function layoutShowAll_(ctx) {
  els.list.className = "workout__list view--showall";
  els.list.innerHTML = "";
  maybeAppendCoachNote_(ctx);

  const labels = document.createElement("div");
  labels.className = "workout__showall-labels";
  labels.innerHTML = "<span>Set</span><span>Last time</span><span>Kg</span><span>Reps</span><span></span>";
  els.list.appendChild(labels);

  ctx.items.forEach((item) => {
    const heading = absHeadingFor_(item);
    if (heading) els.list.appendChild(heading);
    const body = item.type === "exercise" ? renderExerciseBody_(ctx, item) : item.type === "boxing" ? renderBoxingCard_(ctx, item) : renderSupersetBody_(ctx, item);
    els.list.appendChild(body);
  });

  const absLine = absNoteLine_(ctx);
  if (absLine) els.list.appendChild(absLine);
  ctx.addExerciseWrap = buildAddExerciseControl(ctx);
  els.list.appendChild(ctx.addExerciseWrap);
  els.list.appendChild(buildNotesBox_(ctx));
  els.list.appendChild(buildFinishBar_(ctx));
  updateProgress_(ctx);
}

// ---- Checklist ------------------------------------------------------------
//
// One exercise open at a time; everything else collapses to a single row.
// Finishing the open item's last set collapses it and opens the next
// unfinished one automatically.

function checklistSummary_(item) {
  const total = itemTotalCount_(item);
  const savedN = itemSavedCount_(item);
  if (item.type === "exercise") {
    const lastRow = item.sets.rows.find((r) => r._last);
    const lastText = !lastRow ? "" : lastRow._last.elsewhere
      ? (item.sets.firstTimeHere ? " · first time here" : "")
      : ` · last ${formatWeight(lastRow._last.weight)}kg${Number.isFinite(lastRow._last.reps) ? ` × ${lastRow._last.reps}` : ""}`;
    return `${savedN}/${total} set${total === 1 ? "" : "s"}${lastText}`;
  }
  if (item.type === "boxing") {
    return item.runBy === "Coach" ? `${savedN}/${total} rounds with Max` : `${savedN}/${total} rounds`;
  }
  return `${item.word} · ${savedN}/${total} sets`;
}

function renderSupersetCollapsed_(ctx, item, idx) {
  const box = document.createElement("div");
  box.className = "workout__ss";
  box.dataset.itemIndex = String(idx);
  box.style.cursor = "pointer";
  box.classList.toggle("workout__cl-row--done", itemDone_(item));

  // Pill and the rule on one line (2026-11-24 restyle); the member names follow below.
  const line = document.createElement("div");
  line.className = "workout__ss-line";
  const pill = document.createElement("span");
  pill.className = "workout__ss-pill";
  pill.textContent = `${item.word} ${item.letter}`;
  line.appendChild(pill);

  const rule = document.createElement("p");
  rule.className = "workout__ss-rule";
  rule.textContent = `Back to back, then rest ${supersetRestText_(item.restSeconds)}`;
  line.appendChild(rule);
  box.appendChild(line);

  const members = document.createElement("div");
  members.className = "workout__cl-ss-members";
  item.members.forEach((m) => {
    const row = document.createElement("div");
    row.className = "workout__cl-ss-member";
    const letter = document.createElement("span");
    letter.className = "workout__ss-letter";
    letter.textContent = m.code;
    const nm = document.createElement("span");
    nm.className = "workout__ss-member-name";
    nm.textContent = m.exercise.name;
    row.append(letter, nm);
    members.appendChild(row);
  });
  box.appendChild(members);

  box.addEventListener("click", () => {
    ctx.checklistOpenIndex = idx;
    layoutChecklist_(ctx);
    requestAnimationFrame(() => scrollToSet_(els.list.querySelector(`[data-item-index="${idx}"]`)));
  });
  return box;
}

function checklistOnItemChanged_(ctx, item) {
  if (!itemDone_(item)) return; // still mid-item (e.g. a superset round in progress) — its own body re-renders itself
  const idx = ctx.items.indexOf(item);
  if (idx !== ctx.checklistOpenIndex) return;
  const next = ctx.items.findIndex((it, i) => i > idx && !itemDone_(it));
  ctx.checklistOpenIndex = next >= 0 ? next : idx;
  layoutChecklist_(ctx);
  requestAnimationFrame(() => scrollToSet_(els.list.querySelector(`[data-item-index="${ctx.checklistOpenIndex}"]`)));
}

function layoutChecklist_(ctx) {
  ctx.onItemChanged = (item) => checklistOnItemChanged_(ctx, item);
  els.list.className = "workout__list view--checklist";
  els.list.innerHTML = "";
  maybeAppendCoachNote_(ctx);

  if (ctx.checklistOpenIndex == null || ctx.checklistOpenIndex < 0) {
    const firstUnfinished = ctx.items.findIndex((it) => !itemDone_(it));
    ctx.checklistOpenIndex = firstUnfinished >= 0 ? firstUnfinished : Math.max(0, ctx.items.length - 1);
  }

  ctx.items.forEach((item, idx) => {
    const heading = absHeadingFor_(item);
    if (heading) els.list.appendChild(heading);
    if (idx === ctx.checklistOpenIndex) {
      const open = document.createElement("div");
      open.className = "workout__cl-open";
      open.dataset.itemIndex = String(idx);
      open.appendChild(item.type === "exercise" ? renderExerciseBody_(ctx, item) : item.type === "boxing" ? renderBoxingCard_(ctx, item) : renderSupersetBody_(ctx, item));
      els.list.appendChild(open);
    } else if (item.type === "superset") {
      els.list.appendChild(renderSupersetCollapsed_(ctx, item, idx));
    } else {
      const row = document.createElement("button");
      row.type = "button";
      row.className = "workout__cl-row";
      row.dataset.itemIndex = String(idx);
      const done = itemDone_(item);
      row.classList.toggle("workout__cl-row--done", done);
      const badge = document.createElement("span");
      badge.className = "workout__cl-badge";
      const figure = !done && item.type === "exercise" ? buildExerciseFigure_(item.exercise.name) : null;
      if (figure) {
        badge.classList.add("workout__cl-badge--figure");
        badge.appendChild(figure);
      } else {
        badge.innerHTML = done ? TICK_SVG : String(idx + 1);
      }
      const text = document.createElement("span");
      text.className = "workout__cl-text";
      const nameEl = document.createElement("span");
      nameEl.className = "workout__cl-name";
      nameEl.textContent = itemName_(item);
      const sub = document.createElement("span");
      sub.className = "workout__cl-sub";
      const next = !done && idx > ctx.checklistOpenIndex && ctx.items.findIndex((it, i) => i > ctx.checklistOpenIndex && !itemDone_(it)) === idx;
      sub.textContent = (next ? "Up next · " : "") + checklistSummary_(item);
      if (next) row.classList.add("workout__cl-row--next");
      text.append(nameEl, sub);
      row.append(badge, text);
      row.insertAdjacentHTML("beforeend", `<span class="workout__cl-chev">${MaxSvg("chevron-right", 20)}</span>`);
      row.addEventListener("click", () => {
        ctx.checklistOpenIndex = idx;
        layoutChecklist_(ctx);
        requestAnimationFrame(() => scrollToSet_(els.list.querySelector(`[data-item-index="${idx}"]`)));
      });
      els.list.appendChild(row);
    }
  });

  const absLine = absNoteLine_(ctx);
  if (absLine) els.list.appendChild(absLine);
  ctx.addExerciseWrap = buildAddExerciseControl(ctx);
  els.list.appendChild(ctx.addExerciseWrap);
  els.list.appendChild(buildNotesBox_(ctx));
  els.list.appendChild(buildFinishBar_(ctx));
  updateProgress_(ctx);
}

// ---- Simple view ----------------------------------------------------------
//
// One exercise, one set, one screen. The whole workout is flattened into a
// single ordered sequence of steps (supersetOrder_ already gives the right
// A1 → A2 → rest → round-2 order for a group); DONE saves the current step
// and moves to the next one, Previous/Skip just move without saving.

function buildSimpleSteps_(items) {
  const steps = [];
  items.forEach((item, itemIndex) => {
    if (item.type === "boxing") {
      steps.push({ item, itemIndex, kind: "boxing" });
    } else if (item.type === "exercise") {
      item.sets.rows.forEach((row, idx) => {
        steps.push({ item, itemIndex, kind: "exercise", row, setNumber: idx + 1, totalSets: item.sets.rows.length });
      });
    } else {
      const { rounds, order } = supersetOrder_(item.members);
      order.forEach((o) => {
        steps.push({ item, itemIndex, kind: "superset", row: o.row, member: o.member, setNumber: o.setNumber, round: o.round, rounds, extra: o.extra });
      });
    }
  });
  return steps;
}

function describeNextStep_(steps, currentIdx) {
  const cur = steps[currentIdx];
  const next = steps[currentIdx + 1];
  if (!cur) return "";
  if (!next) return "You're done — tap Finish Workout below";
  if (cur.kind === "exercise") {
    if (next.itemIndex === cur.itemIndex) return `Next: Set ${next.setNumber}`;
    return `Next: ${next.kind === "superset" ? next.member.exercise.name : next.item.exercise.name}, no rest`;
  }
  // superset
  if (next.itemIndex === cur.itemIndex) {
    if (next.round === cur.round) {
      if (next.member === cur.member) return "Next: Rest, then extra set";
      return `Next: ${next.member.exercise.name}, no rest`;
    }
    return `Next: Rest ${supersetRestText_(cur.item.restSeconds)}, then Round ${next.round}`;
  }
  return `Next: ${next.kind === "superset" ? next.member.exercise.name : next.item.exercise.name}, no rest`;
}

function onSimpleDone_(ctx) {
  const steps = ctx.simpleSteps;
  const idx = ctx.simpleIndex;
  const cur = steps[idx];
  if (!cur) return;
  const next = steps[idx + 1];
  let restSeconds = null;
  let restLabel = null;
  if (cur.kind === "superset" && next && next.itemIndex === cur.itemIndex) {
    if (next.round !== cur.round) {
      restSeconds = cur.item.restSeconds;
      restLabel = `Rest, then Round ${next.round}`;
    } else if (next.member === cur.member) {
      restSeconds = cur.item.restSeconds;
      restLabel = "Rest, then extra set";
    }
  }
  if (!ctx.saveSet(cur.row, { noRest: true })) return;
  if (restSeconds !== null) startRestTimer({ seconds: restSeconds, label: restLabel });
  ctx.simpleIndex = Math.min(idx + 1, steps.length);
  layoutSimple_(ctx);
}

function onSimplePrev_(ctx) {
  ctx.simpleIndex = Math.max(0, ctx.simpleIndex - 1);
  layoutSimple_(ctx);
}

function onSimpleSkip_(ctx) {
  ctx.simpleIndex = Math.min(ctx.simpleSteps.length, ctx.simpleIndex + 1);
  layoutSimple_(ctx);
}

function layoutSimple_(ctx) {
  ctx.onItemChanged = undefined;
  els.list.className = "workout__list view--simple";
  els.list.innerHTML = "";
  maybeAppendCoachNote_(ctx);

  const steps = ctx.simpleSteps;
  const container = document.createElement("div");

  const progress = document.createElement("div");
  progress.className = "workout__simple-progress";
  const curItemIdx = steps[ctx.simpleIndex] ? steps[ctx.simpleIndex].itemIndex : ctx.items.length;
  ctx.items.forEach((item, i) => {
    const seg = document.createElement("span");
    seg.className = "workout__simple-seg";
    if (i < curItemIdx) seg.classList.add("workout__simple-seg--done");
    else if (i === curItemIdx) seg.classList.add("workout__simple-seg--now");
    progress.appendChild(seg);
  });
  container.appendChild(progress);

  const meta = document.createElement("p");
  meta.className = "workout__simple-meta";
  const elapsedText = ctx.isToday && !coachMode ? ` · ${formatElapsed(workoutTimerStart ? Date.now() - workoutTimerStart : (ctx.finalElapsed || 0))}` : "";
  meta.textContent = `Exercise ${Math.min(curItemIdx + 1, ctx.items.length)} of ${ctx.items.length}${elapsedText}`;
  container.appendChild(meta);
  // An abs exercise moved here this week says so on its own screen.
  const curItem = ctx.items[curItemIdx];
  const curMoved = curItem && (curItem.type === "exercise" ? curItem.exercise.absMoved : curItem.type === "superset" && curItem.members.some((m) => m.exercise.absMoved));
  if (curMoved) {
    const tag = document.createElement("p");
    tag.className = "workout__abs-heading";
    tag.textContent = "Abs (moved here this week for recovery)";
    container.appendChild(tag);
  }

  const step = steps[ctx.simpleIndex];
  if (!step) {
    const complete = document.createElement("div");
    complete.className = "workout__simple-complete";
    complete.innerHTML = `${CHECK_CIRCLE_SVG}<p>All sets done</p>`;
    container.appendChild(complete);
  } else if (step.kind === "boxing") {
    // The whole block is one screen (renderBoxingCard_, shared with Checklist/Show all) — not flattened into one step per round the way a normal exercise's sets are. Start opens the same round timer either way.
    container.appendChild(renderBoxingCard_(ctx, step.item));
    const nav = document.createElement("div");
    nav.className = "workout__simple-nav";
    const prevBtn = document.createElement("button");
    prevBtn.type = "button";
    prevBtn.className = "workout__simple-nav-btn";
    prevBtn.textContent = "Previous";
    prevBtn.disabled = ctx.simpleIndex === 0;
    prevBtn.addEventListener("click", () => onSimplePrev_(ctx));
    const skipBtn = document.createElement("button");
    skipBtn.type = "button";
    skipBtn.className = "workout__simple-nav-btn";
    skipBtn.textContent = "Skip";
    skipBtn.addEventListener("click", () => onSimpleSkip_(ctx));
    nav.append(prevBtn, skipBtn);
    container.appendChild(nav);
  } else {
    if (step.kind === "superset") {
      const pill = document.createElement("span");
      pill.className = "workout__simple-ss-pill";
      pill.textContent = `${step.item.word} ${step.item.letter} · Round ${step.round} of ${step.rounds}`;
      container.appendChild(pill);
    }

    const exercise = step.kind === "superset" ? step.member.exercise : step.item.exercise;
    const card = document.createElement("div");
    card.className = "workout__simple-card";

    const exName = document.createElement("h2");
    exName.className = "workout__simple-exname";
    exName.appendChild(makeExerciseNameLink_(ctx, exercise.name)); // opens its library detail (the muscles live there); the draft is saved first
    card.appendChild(exName);

    if (step.row._recent) {
      const recent = document.createElement("p");
      recent.className = "workout__simple-recent";
      recent.textContent = recentSessionText_(step.row._recent);
      card.appendChild(recent);
    }
    const last = document.createElement("p");
    last.className = "workout__simple-last";
    last.textContent = step.row._last ? `Last time: ${lastTimeText_(step.row._last)}` : "No history yet";
    card.appendChild(last);
    if ((step.kind === "superset" ? step.member.sets : step.item.sets).firstTimeHere) card.appendChild(buildFirstTimeNote_());

    const watchRow = document.createElement("div");
    watchRow.className = "workout__simple-watch-row";
    watchRow.appendChild(buildWatchButton_(exercise, "large"));
    card.appendChild(watchRow);

    if (exercise.note) {
      const tip = buildExerciseTip_(exercise.note);
      tip.classList.add("workout__simple-tip");
      card.appendChild(tip);
    }

    const setLabel = document.createElement("p");
    setLabel.className = "workout__simple-setlabel";
    const totalForThis = step.kind === "superset" ? step.member.sets.rows.length : step.totalSets;
    setLabel.textContent = `Set ${step.setNumber} of ${totalForThis}`;
    card.appendChild(setLabel);

    card.appendChild(step.row);
    buildDropRows_(ctx, step.row, { repaint: () => layoutSimple_(ctx) }).forEach((el) => card.appendChild(el));
    const simpleDrop = buildDropsetButton_(() => {
      if (!addDrop_(ctx, step.row)) {
        flashStatus(`That set already has ${MAX_DROPS} drops.`, false);
        return;
      }
      layoutSimple_(ctx);
      igniteDropset_(els.list.querySelector(".workout__dropset-btn"));
    });
    simpleDrop.classList.add("workout__dropset-btn--simple");
    card.appendChild(simpleDrop);

    const doneBtn = document.createElement("button");
    doneBtn.type = "button";
    doneBtn.className = "workout__simple-done-btn";
    const doneLabel = document.createElement("span");
    doneLabel.textContent = "DONE";
    const doneNext = document.createElement("span");
    doneNext.className = "workout__simple-done-next";
    doneNext.textContent = describeNextStep_(steps, ctx.simpleIndex);
    doneBtn.append(doneLabel, doneNext);
    doneBtn.addEventListener("click", () => onSimpleDone_(ctx));
    card.appendChild(doneBtn);

    const nav = document.createElement("div");
    nav.className = "workout__simple-nav";
    const prevBtn = document.createElement("button");
    prevBtn.type = "button";
    prevBtn.className = "workout__simple-nav-btn";
    prevBtn.textContent = "Previous";
    prevBtn.disabled = ctx.simpleIndex === 0;
    prevBtn.addEventListener("click", () => onSimplePrev_(ctx));
    const skipBtn = document.createElement("button");
    skipBtn.type = "button";
    skipBtn.className = "workout__simple-nav-btn";
    skipBtn.textContent = "Skip";
    skipBtn.addEventListener("click", () => onSimpleSkip_(ctx));
    nav.append(prevBtn, skipBtn);
    card.appendChild(nav);

    container.appendChild(card);
  }

  els.list.appendChild(container);
  const absLine = absNoteLine_(ctx);
  if (absLine) els.list.appendChild(absLine);
  ctx.addExerciseWrap = buildAddExerciseControl(ctx);
  els.list.appendChild(ctx.addExerciseWrap);
  els.list.appendChild(buildNotesBox_(ctx));
  els.list.appendChild(buildFinishBar_(ctx));
  updateProgress_(ctx);
}

// ---- Finish / Review -------------------------------------------------

function buildFinishBar_(ctx) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "workout__finish-btn";
  btn.textContent = "Finish Workout";
  btn.addEventListener("click", () => onFinishTapped_(ctx));
  return btn;
}

function onFinishTapped_(ctx) {
  let unfinished = 0;
  allRows_(ctx).forEach((row) => {
    // A boxing round is a plain object, not a DOM node — it's either
    // ticked (_saved) or it isn't, with no "typed but not confirmed" state
    // to catch here the way a weight/reps row has.
    if (typeof row.querySelector !== "function") return;
    const values = rowValues(row);
    if (values.valid && (row._saved || row._touched)) {
      row._saved = { weight: values.weight, reps: values.reps };
      if (!row._gym) row._gym = ctx.gym;
      refreshRowState(row);
    } else if (!row._saved && row._touched) {
      unfinished++;
    }
  });
  ctx.persist();
  if (!ctx.collectSets().length) {
    flashStatus("Tap the tick on the sets you've done first, then Finish Workout.", true);
    return;
  }
  ctx.reviewOpen = true;
  markDraftFinished_(ctx.draftKey, true);
  showReview_(ctx, unfinished);
}

function computePersonalBests_(ctx, sets) {
  const { setRows, setCol, clientSlug } = ctx;
  if (setCol.weight < 0 || setCol.exercise < 0 || setCol.client < 0) return [];
  const byExercise = new Map();
  sets.forEach((s) => {
    if (s.type === "round" || s.type === "pads" || s.type === "interval" || s.type === "amrap") return; // timed work never counts toward a personal best
    const key = s.exercise.toLowerCase();
    if (hiddenFromProgress_.has(key)) return; // Max left it out of Strength Progress: its weights aren't comparable
    const perGym = isPerGym_(s.exercise);
    const group = perGym ? `${key}|${gymKey(s.gym)}` : key; // one machine exercise at two gyms is two separate bests
    const cur = byExercise.get(group);
    if (!cur || s.weight > cur.weight || (s.weight === cur.weight && s.reps > cur.reps)) {
      byExercise.set(group, { key, perGym, gym: s.gym || "", name: s.exercise, weight: s.weight, reps: s.reps });
    }
  });
  const lines = [];
  for (const today of byExercise.values()) {
    const prevBest = allTimeBestSet_(setRows, setCol, clientSlug, today.key, today.perGym ? today.gym : undefined);
    // First time on this gym's machine, having done it elsewhere: a starting point, not a record.
    if (today.perGym && !prevBest && allTimeBestSet_(setRows, setCol, clientSlug, today.key)) continue;
    const isPb = !prevBest
      || today.weight > prevBest.weight
      || (today.weight === prevBest.weight && (!Number.isFinite(prevBest.reps) || today.reps > prevBest.reps));
    if (isPb) lines.push(`${today.name} — ${formatWeight(today.weight)}kg × ${today.reps}${today.perGym && today.gym ? ` at ${today.gym}` : ""}`);
  }
  return lines;
}

function renderMuscleReview_(figsEl, listEl, sets) {
  const weighted = {};
  const totalCount = {};
  const unmatchedNames = new Set();
  sets.forEach((s) => {
    if (s.type === "pads") return; // pad rounds show in session history only, never on the muscle map
    const exName = String(s.exercise || "").trim();
    // Mix it up: an AMRAP row's Reps is the rounds completed, which count as that many sets; every other row is one set.
    const mult = s.type === "amrap" ? Math.max(0, Math.round(Number(s.reps) || 0)) : 1;
    if (!mult) return;
    const resolved = resolveExerciseMuscles_(exName, exerciseIndex_);
    if (!resolved.primary.length && !resolved.secondary.length) {
      if (exName) unmatchedNames.add(exName);
      return;
    }
    const perSet = effectiveSetsPerSet_(resolved);
    Object.keys(perSet).forEach((k) => { weighted[k] = (weighted[k] || 0) + perSet[k] * mult; });
    new Set([...resolved.primary, ...resolved.secondary]).forEach((k) => { totalCount[k] = (totalCount[k] || 0) + mult; });
  });

  const frontSvg = muscleFigureSvg("front", "reviewMuscleFrontTitle");
  const backSvg = muscleFigureSvg("back", "reviewMuscleBackTitle");
  figsEl.className = "workout__review-figs";
  figsEl.innerHTML =
    `<div class="workout__review-fig-col">${frontSvg}<span class="workout__review-fig-caption">Front</span></div>` +
    `<div class="workout__review-fig-col">${backSvg}<span class="workout__review-fig-caption">Back</span></div>`;
  figsEl.querySelectorAll("svg.muscle-figure").forEach((svg) => paintMuscleHeat(svg, weighted));

  const entries = Object.keys(totalCount).sort((a, b) => totalCount[b] - totalCount[a]);
  const scale = Math.max(1, ...entries.map((k) => totalCount[k]));
  const rowsHtml = entries.length
    ? entries.map((k) => `<div class="workout__review-muscle-row"><span class="workout__review-muscle-name">${muscleLabel_(k)}</span><span class="workout__review-muscle-track"><span class="workout__review-muscle-fill" style="width:${(totalCount[k] / scale) * 100}%"></span></span><span class="workout__review-muscle-count">${totalCount[k]} set${totalCount[k] === 1 ? "" : "s"}</span></div>`).join("")
    : '<p class="workout__review-empty">No muscle data for today’s sets.</p>';
  const unmatchedHtml = unmatchedNames.size
    ? `<p class="workout__review-empty">Not counted — no muscle data for: ${Array.from(unmatchedNames).map(libEscApp_).join(", ")}</p>`
    : "";
  listEl.innerHTML = rowsHtml + unmatchedHtml;
}

function showReview_(ctx, unfinished) {
  stopRestTimer();
  if (ctx.isToday && !coachMode && ctx.finalElapsed === undefined) ctx.finalElapsed = stopWorkoutTimer();
  const sets = ctx.collectSets();
  const totalKg = sets.reduce((sum, s) => sum + s.weight * s.reps, 0);

  const wrap = document.createElement("div");
  wrap.className = "workout__review-inner";

  const head = document.createElement("div");
  head.className = "workout__review-head";
  const tickWrap = document.createElement("span");
  tickWrap.className = "workout__review-tick";
  tickWrap.innerHTML = CHECK_CIRCLE_SVG;
  const title = document.createElement("h2");
  title.className = "workout__review-title";
  title.textContent = "Workout done";
  const sub = document.createElement("p");
  sub.className = "workout__review-sub";
  const firstName = (coachClientName || ctx.firstName || "").split(/\s+/)[0] || "there";
  sub.textContent = `Nice work, ${firstName}. ${ctx.workoutName} is ready to save.`;
  head.append(tickWrap, title, sub);
  wrap.appendChild(head);

  const tiles = document.createElement("div");
  tiles.className = "workout__review-tiles";
  const tileData = [
    ["Time", ctx.isToday && !coachMode ? formatElapsed(ctx.finalElapsed || 0) : "—"],
    ["Sets", String(sets.length)],
    ["Kg lifted", Math.round(totalKg).toLocaleString("en-AU")],
  ];
  tiles.innerHTML = tileData.map(([label, value]) => `<div class="workout__review-tile"><span class="workout__review-tile-label">${label}</span><span class="workout__review-tile-value">${value}</span></div>`).join("");
  wrap.appendChild(tiles);

  const pbCard = document.createElement("div");
  pbCard.className = "workout__review-pb";
  const pbLines = computePersonalBests_(ctx, sets);
  pbCard.hidden = pbLines.length === 0;
  pbCard.innerHTML = `<span class="workout__review-pb-title">${TROPHY_SVG}New Personal Best</span>` + pbLines.map((l) => `<p class="workout__review-pb-line">${libEscApp_(l)}</p>`).join("");
  wrap.appendChild(pbCard);

  const muscleSection = document.createElement("div");
  muscleSection.className = "workout__review-section";
  const muscleLabel = document.createElement("span");
  muscleLabel.className = "workout__review-section-label";
  muscleLabel.textContent = "Muscles Worked";
  const figs = document.createElement("div");
  const list = document.createElement("div");
  renderMuscleReview_(figs, list, sets);
  muscleSection.append(muscleLabel, figs, list);
  wrap.appendChild(muscleSection);

  const notesWrap = document.createElement("div");
  notesWrap.className = "workout__review-section";
  const notesLabel = document.createElement("span");
  notesLabel.className = "workout__review-section-label";
  notesLabel.textContent = "How did it feel? (optional)";
  const notesInput = document.createElement("textarea");
  notesInput.className = "workout__review-notes-input";
  notesInput.rows = 2;
  notesInput.placeholder = "e.g. slept bad, shoulder hurts, etc.";
  const existingDraft = readDraft(ctx.draftKey);
  notesInput.value = (existingDraft && existingDraft.notes) || "";
  ctx.notesInput = notesInput;
  notesWrap.append(notesLabel, notesInput);
  wrap.appendChild(notesWrap);

  const weighIn = buildWeighInSection_(ctx);
  if (weighIn) wrap.appendChild(weighIn);

  const warning = document.createElement("p");
  warning.className = "workout__review-warning";
  warning.hidden = !ctx.alreadyLoggedCount;
  if (ctx.alreadyLoggedCount) {
    const when = ctx.isToday ? "today" : friendlyDate(ctx.dateStr);
    warning.textContent = `${ctx.workoutName} is already logged for ${when} (${ctx.alreadyLoggedCount} set${ctx.alreadyLoggedCount === 1 ? "" : "s"}). Saving will replace it.`;
  }
  wrap.appendChild(warning);

  const saveBtn = document.createElement("button");
  saveBtn.type = "button";
  saveBtn.className = "workout__review-save";
  saveBtn.textContent = "Save & Close";
  wrap.appendChild(saveBtn);

  const backBtn = document.createElement("button");
  backBtn.type = "button";
  backBtn.className = "workout__review-back";
  backBtn.textContent = "Back to workout";
  backBtn.addEventListener("click", () => {
    // Whatever was typed on the review screen goes back into the workout's own notes box.
    if (ctx.workoutNotesEl) {
      ctx.workoutNotesEl.value = notesInput.value;
      ctx.notesInput = ctx.workoutNotesEl;
    }
    ctx.reviewOpen = false;
    markDraftFinished_(ctx.draftKey, false);
    els.review.hidden = true;
    els.list.hidden = false;
    if (ctx.isToday && !coachMode && ctx.finalElapsed !== undefined) {
      startWorkoutTimer(ctx.timerValueEl, ctx.finalElapsed);
      ctx.finalElapsed = undefined;
    }
  });
  wrap.appendChild(backBtn);

  saveBtn.addEventListener("click", () => doSaveAndClose_(ctx, saveBtn, warning, unfinished));

  els.review.innerHTML = "";
  els.review.appendChild(wrap);
  els.list.hidden = true;
  els.review.hidden = false;
  els.review.scrollIntoView({ behavior: "smooth", block: "start" });
}

/**
 * The optional weigh-in on the review screen (workout/weighin.js). Small, never
 * required, and never in the way of Save & Close. It is tied to the gym this
 * workout was at, because each gym's scale reads a little differently. Only for
 * someone with the Fuel link on this phone (the readings are kept privately
 * there), and never in coach mode.
 */
function buildWeighInSection_(ctx) {
  ctx.weighIn = null;
  if (coachMode || !BodyWeight.available()) return null;
  const date = ctx.dateStr;
  const gym = ctx.gym || "";

  const wrap = document.createElement("div");
  wrap.className = "workout__review-section";
  const label = document.createElement("label");
  label.className = "workout__review-section-label";
  label.textContent = "Bodyweight (optional)";
  label.htmlFor = "weighInInput";
  const field = document.createElement("div");
  field.className = "bw-field";
  const input = document.createElement("input");
  input.id = "weighInInput";
  input.className = "bw-input";
  input.type = "text";
  input.inputMode = "decimal";
  input.autocomplete = "off";
  const unit = document.createElement("span");
  unit.className = "bw-unit";
  unit.textContent = "kg";
  field.append(input, unit);
  const hint = document.createElement("p");
  hint.className = "bw-hint";
  const msg = document.createElement("p");
  msg.className = "bw-msg";
  msg.setAttribute("role", "alert");
  msg.hidden = true;
  wrap.append(label, field, hint, msg);

  const where = gym || "this scale";
  const paintHint = () => {
    const existing = BodyWeight.onDay(date, gym);
    const last = BodyWeight.lastAt(gym, date);
    input.placeholder = last ? BodyWeight.fmt(last.kg) : "e.g. 82.4";
    if (existing && !input.dataset.touched) input.value = BodyWeight.fmt(existing.kg);
    hint.textContent = existing
      ? `Already logged for ${where} on this day. Change it here, or edit or delete it in Session history.`
      : last
      ? `Last at ${where}: ${BodyWeight.fmt(last.kg)} kg, ${BodyWeight.dayText(last.date)}.`
      : gym
      ? `Your first reading at ${gym}.`
      : "Leave it blank to skip.";
  };
  paintHint();
  BodyWeight.load().then(paintHint); // the last reading may arrive a moment later

  input.addEventListener("input", () => {
    input.dataset.touched = "1";
    const res = BodyWeight.check(input.value, gym, date);
    msg.hidden = !(res.error || res.warning);
    msg.textContent = res.error || res.warning;
    msg.classList.toggle("bw-msg--error", Boolean(res.error));
  });

  // Take off the food still on board, unless this is an edit of a reading already saved today.
  const food = BodyWeight.onDay(date, gym) ? null : BodyWeight.foodControl(input, gym);
  if (food) wrap.append(food.el);
  ctx.weighIn = { input, gym, date, food };
  return wrap;
}

/** Saves what was typed in the weigh-in box, if anything. Never throws; says what happened in a sentence for the done screen. */
async function saveWeighIn_(ctx) {
  const w = ctx.weighIn;
  if (!w || !w.input.value.trim()) return "";
  const res = BodyWeight.check(w.input.value, w.gym, w.date);
  if (res.error || res.kg == null) return `Bodyweight not saved. ${res.error}`;
  try {
    const foodKg = w.food ? w.food.getFoodKg() : 0;
    const shoesKg = w.food && w.food.getShoesKg ? w.food.getShoesKg() : 0;
    const out = await BodyWeight.save({ kg: res.kg, date: w.date, gym: w.gym, foodKg, shoesKg });
    const real = foodKg > 0 || shoesKg > 0 ? Math.round((res.kg - foodKg - shoesKg) * 10) / 10 : res.kg;
    const bits = [].concat(foodKg > 0 ? [`food −${foodKg}`] : [], shoesKg > 0 ? [`shoes −${shoesKg}`] : []);
    const detail = bits.length ? ` (scale ${res.kg}, ${bits.join(", ")})` : "";
    return out.pending ? `Bodyweight ${real} kg${detail} will save when you have signal.` : `Bodyweight ${real} kg${detail} saved${w.gym ? ` for ${w.gym}` : ""}.`;
  } catch (err) {
    return "Bodyweight couldn't be saved.";
  }
}

async function doSaveAndClose_(ctx, btn, warning, unfinished) {
  const previous = readDraft(ctx.draftKey);
  const draft = ctx.persist();
  if (!draft || !draft.sets.length) {
    flashStatus("Tap the tick on the sets you've done first, then Finish Workout.", true);
    return;
  }
  els.status.hidden = true;
  btn.disabled = true;
  btn.textContent = "Saving…";
  try {
    // Nothing has changed since the last successful save — no need to send it again.
    const alreadyInSheet = previous && !previous.pending && previous.notes === draft.notes && JSON.stringify(previous.sets) === JSON.stringify(draft.sets);
    if (!alreadyInSheet) await postSession(draft);

    const latest = readDraft(ctx.draftKey);
    if (latest && latest.rev === draft.rev) writeDraft(ctx.draftKey, { ...latest, pending: false });
    ctx.reviewOpen = false; // sent: nothing left to send on the way out

    // The date was changed (or they went back) while this was sending — the
    // draft above is already marked sent, but this screen isn't theirs anymore.
    if (ctx.dead) return;

    // The optional weigh-in goes after the workout is safely saved, and its trouble never touches the workout.
    const weighNote = await saveWeighIn_(ctx);

    warning.hidden = true; // it's this phone's own log now
    const unfinishedNote = unfinished
      ? ` (${unfinished} set${unfinished === 1 ? "" : "s"} had no weight or reps, so ${unfinished === 1 ? "it wasn't" : "they weren't"} logged.)`
      : "";
    if (coachMode) {
      const who = coachClientName || "them";
      els.doneText.textContent = `Logged for ${who}${ctx.isToday ? "" : ` (${friendlyDate(ctx.dateStr)})`}. Scan the next member's QR code, or tap back to check-in.${unfinishedNote}`;
    } else if (ctx.isToday) {
      els.doneText.textContent = `Nice work — logged in ${formatElapsed(ctx.finalElapsed || 0)}. Head back to your card.${unfinishedNote}`;
      try {
        localStorage.setItem(WORKOUT_COMPLETE_STORAGE_KEY, todayString());
      } catch (err) {
        // Storage unavailable — the card just won't auto-show as completed.
      }
    } else {
      els.doneText.textContent = `Logged for ${friendlyDate(ctx.dateStr)}. Head back to your card.${unfinishedNote}`;
    }
    if (weighNote) els.doneText.textContent += ` ${weighNote}`;
    paintDoneActions_();
    els.review.hidden = true;
    els.list.hidden = true;
    els.done.hidden = false;
    rememberOpenWorkout_(null);
    document.body.classList.remove("is-training");
    document.querySelectorAll(".workout__head").forEach((head) => (head.hidden = true));
    els.done.scrollIntoView({ behavior: "smooth", block: "nearest" });
  } catch (err) {
    if (!ctx.dead) showStatus("Couldn't reach the server — your sets are saved on this phone. Tap Save & Close again when you have signal.", true);
  } finally {
    btn.disabled = false;
    btn.textContent = "Save & Close";
  }
}

/**
 * The way out of the done screen (2026-12-14). It used to say "head back to your card" with nothing to tap
 * (the back arrow is hidden there), so the only way on was the bottom nav, and Home's "View workout" led
 * straight back into this workout: Finish, Save & Close, the same screen, round and round.
 */
function paintDoneActions_() {
  let box = document.getElementById("doneActions");
  if (!box) {
    box = document.createElement("div");
    box.id = "doneActions";
    box.className = "workout__done-actions";
    els.done.appendChild(box);
  }
  box.replaceChildren();
  const home = document.createElement("a");
  home.className = "workout__done-btn";
  home.href = homeHref();
  home.textContent = coachMode ? "Back to check-in" : "Back to Home";
  box.appendChild(home);
  if (!coachMode) {
    const another = document.createElement("a");
    another.className = "workout__done-btn workout__done-btn--ghost";
    another.href = `./?id=${encodeURIComponent(memberId)}`;
    another.textContent = "Log another workout";
    box.appendChild(another);
  }
}

// ---- View switching + the view picker sheet ---------------------------

function viewPrefKey_() {
  return `maxfitWorkoutView|${memberId}`;
}
function readViewPref_() {
  if (!storageUsable) return "checklist";
  try {
    const v = localStorage.getItem(viewPrefKey_());
    return v === "checklist" || v === "showall" || v === "simple" ? v : "checklist";
  } catch (err) {
    return "checklist";
  }
}
function writeViewPref_(view) {
  if (!storageUsable) return;
  try {
    localStorage.setItem(viewPrefKey_(), view);
  } catch (err) {
    // Not remembered this time — no big deal, it'll default to Checklist next open.
  }
}

function variantForView_(view) {
  return view === "simple" ? "simple" : "compact";
}

function renderCurrentView(ctx, snapshot) {
  const rowOptions = { variant: variantForView_(ctx.currentView), hideSaveButton: ctx.currentView === "simple" };
  ctx.rowOptions = rowOptions;
  ctx.activeSnapshot = snapshot || null;
  ctx.items = buildItems_(ctx, ctx.exercises, ctx.savedByExercise, rowOptions);
  ctx.activeSnapshot = null;

  if (ctx.currentView === "checklist") {
    ctx.checklistOpenIndex = null; // let layoutChecklist_ pick the first unfinished item
    layoutChecklist_(ctx);
  } else if (ctx.currentView === "simple") {
    ctx.simpleSteps = buildSimpleSteps_(ctx.items);
    const firstUnsavedIdx = ctx.simpleSteps.findIndex((s) => (s.row ? !s.row._saved : !itemDone_(s.item)));
    ctx.simpleIndex = firstUnsavedIdx >= 0 ? firstUnsavedIdx : ctx.simpleSteps.length;
    layoutSimple_(ctx);
  } else {
    layoutShowAll_(ctx);
  }
}

function switchView_(ctx, shared, newView) {
  if (newView === ctx.currentView) return;
  const snapshot = snapshotRows_(ctx);
  ctx.savedByExercise = buildSavedByExercise_(ctx.collectSets());
  ctx.currentView = newView;
  shared.currentView = newView;
  writeViewPref_(newView);
  renderCurrentView(ctx, snapshot);
}

const VIEW_OPTIONS = [
  { id: "checklist", title: "Checklist", sub: "One exercise open at a time. Ticks off as you go.", diagram: CL_DIAGRAM_SVG },
  { id: "showall", title: "Show all", sub: "Every exercise open. Scroll through the whole session.", diagram: SA_DIAGRAM_SVG },
  { id: "simple", title: "Simple view", sub: "One exercise per screen, big buttons. Nothing else.", diagram: SV_DIAGRAM_SVG },
];

let viewSheetEl = null;
let viewSheetCtx_ = null;
let viewSheetShared_ = null;

function openViewSheet_(ctx, shared) {
  viewSheetCtx_ = ctx;
  viewSheetShared_ = shared;
  if (!viewSheetEl) {
    viewSheetEl = document.createElement("div");
    viewSheetEl.className = "workout__sheet";
    viewSheetEl.hidden = true;
    viewSheetEl.innerHTML = `
      <div class="workout__sheet-backdrop" data-close></div>
      <div class="workout__sheet-panel" role="dialog" aria-modal="true" aria-label="Choose a view">
        <div class="workout__sheet-grip"></div>
        <h2 class="workout__sheet-title">How do you want to see your workout?</h2>
        <div class="workout__view-options">
          ${VIEW_OPTIONS.map((o) => `
            <button type="button" class="workout__view-option" data-view="${o.id}" aria-pressed="false">
              <span class="workout__view-option-diagram">${o.diagram}</span>
              <span class="workout__view-option-text">
                <span class="workout__view-option-title">${o.title}</span>
                <span class="workout__view-option-sub">${o.sub}</span>
              </span>
              <span class="workout__view-option-tick">${TICK_SVG}</span>
            </button>`).join("")}
        </div>
        <p class="workout__sheet-note">You can switch any time. We'll remember your choice.</p>
        <button type="button" class="workout__sheet-done" data-close>Done</button>
      </div>`;
    document.body.appendChild(viewSheetEl);
    viewSheetEl.addEventListener("click", (e) => {
      if (e.target.closest("[data-close]")) {
        viewSheetEl.hidden = true;
        return;
      }
      const optBtn = e.target.closest(".workout__view-option");
      if (optBtn && viewSheetCtx_) {
        switchView_(viewSheetCtx_, viewSheetShared_, optBtn.dataset.view);
        viewSheetEl.querySelectorAll(".workout__view-option").forEach((b) => b.setAttribute("aria-pressed", String(b === optBtn)));
      }
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && viewSheetEl && !viewSheetEl.hidden) viewSheetEl.hidden = true;
    });
  }
  viewSheetEl.querySelectorAll(".workout__view-option").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.view === ctx.currentView)));
  viewSheetEl.hidden = false;
}

// ---- Shared header: name, VIEW button, date + timer pills, progress ----

function buildWorkoutHead_(ctx, shared, workoutName) {
  const wrap = document.createElement("div");
  wrap.className = "workout__head";

  const eyebrow = document.createElement("p");
  eyebrow.className = "eyebrow u-caps workout__eyebrow";
  eyebrow.textContent = coachMode ? "Logging a workout" : "Active workout";
  wrap.appendChild(eyebrow);

  const top = document.createElement("div");
  top.className = "workout__head-top";
  const name = document.createElement("h1");
  name.className = "workout__name";
  name.textContent = workoutName || (ctx.isToday ? "Today's Workout" : "Workout");
  const viewBtn = document.createElement("button");
  viewBtn.type = "button";
  viewBtn.className = "workout__view-btn";
  viewBtn.innerHTML = `${VIEW_ICON_SVG}<span>View</span>`;
  viewBtn.addEventListener("click", () => openViewSheet_(ctx, shared));
  const finish = document.createElement("button");
  finish.type = "button";
  finish.className = "btn btn--primary workout__head-finish";
  finish.textContent = "Finish";
  finish.addEventListener("click", () => onFinishTapped_(ctx));
  top.append(name, finish);
  wrap.appendChild(top);

  const pills = document.createElement("div");
  pills.className = "workout__pills";

  const datePill = document.createElement("label");
  datePill.className = "workout__pill workout__pill--date";
  const dateIcon = document.createElement("span");
  dateIcon.innerHTML = CALENDAR_ICON_SVG;
  const dateText = document.createElement("span");
  dateText.className = "workout__pill-text";
  const dateInput = document.createElement("input");
  dateInput.type = "date";
  dateInput.id = "workoutDateInput";
  const today = sydneyDateStr();
  dateInput.max = today;
  dateInput.min = shiftDate(today, -MAX_BACKLOG_DAYS);
  dateInput.addEventListener("change", () => changeDate(shared, dateInput.value));
  datePill.append(dateIcon, dateText, dateInput);
  pills.appendChild(datePill);

  const timerPill = document.createElement("span");
  timerPill.className = "workout__pill workout__pill--timer";
  timerPill.hidden = coachMode || !ctx.isToday;
  timerPill.innerHTML = `${CLOCK_ICON_SVG}<span class="workout__pill-text">0:00</span><span>elapsed</span>`;
  wrap.appendChild(timerPill);

  const gymPill = GymPicker.pill(() => changeGym_(ctx, shared));
  gymPill.hidden = !ctx.needsGym;
  gymPill.setGym(ctx.gym);
  ctx.gymPillEl = gymPill;
  pills.appendChild(gymPill);
  pills.appendChild(viewBtn);

  const changedNote = document.createElement("p");
  changedNote.className = "workout__date-changed-note";
  const changedText = document.createElement("span");
  changedNote.appendChild(changedText);
  const resetBtn = document.createElement("button");
  resetBtn.type = "button";
  resetBtn.className = "workout__date-reset";
  resetBtn.textContent = "Back to today";
  resetBtn.addEventListener("click", () => changeDate(shared, sydneyDateStr()));
  changedNote.appendChild(resetBtn);

  const progress = document.createElement("div");
  progress.className = "workout__progress";
  const progressText = document.createElement("p");
  progressText.className = "workout__progress-text";
  const progressBar = document.createElement("div");
  progressBar.className = "workout__progress-bar";
  const progressFill = document.createElement("div");
  progressFill.className = "workout__progress-fill";
  progressBar.appendChild(progressFill);
  const progressPct = document.createElement("span");
  progressPct.className = "workout__progress-pct num";
  progress.append(progressBar, progressPct, progressText);
  wrap.append(progress, pills, changedNote);

  ctx.timerValueEl = timerPill.querySelector(".workout__pill-text");
  ctx.progressTextEl = progressText;
  ctx.progressFillEl = progressFill;
  ctx.progressPctEl = progressPct;

  shared.syncDate = () => {
    const isToday = shared.date === sydneyDateStr();
    dateInput.value = shared.date;
    dateText.textContent = isToday ? "Today ▾" : `${friendlyDate(shared.date)} ▾`;
    datePill.classList.toggle("workout__pill--changed", !isToday);
    changedNote.hidden = isToday;
    changedText.textContent = isToday ? "" : `Logging for ${friendlyDate(shared.date)} — this won't count as today's workout.`;
  };
  shared.syncDate();

  return wrap;
}

/** Any typed-in-but-unsaved set, mounted or not (those would be lost when the workout reloads for the new day). */
function hasUnsavedEntries(ctx) {
  // A boxing round is never "touched but not saved" — saveRound/unsaveRound
  // always set both together — so there's genuinely nothing to catch here
  // for one; .classList doesn't exist on it either (not a DOM node).
  return allRows_(ctx).some((row) => row._touched && typeof row.classList !== "undefined" && !row.classList.contains("workout__set--saved"));
}

/** Keeps the open workout's name in the address, so a refresh (or the phone dropping the page) comes straight back to it. Null takes it out. */
function rememberOpenWorkout_(name) {
  try {
    const url = new URL(window.location.href);
    if (name) url.searchParams.set("workout", name);
    else url.searchParams.delete("workout");
    history.replaceState(null, "", url.toString());
  } catch (err) {
    // No history access: refreshing goes back to the list, and ticked sets are still saved.
  }
}

function changeDate(shared, value) {
  const today = sydneyDateStr();
  let next = /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : today; // cleared or garbled -> today
  if (next > today) next = today; // yyyy-MM-dd strings compare correctly as text
  const earliest = shiftDate(today, -MAX_BACKLOG_DAYS);
  if (next < earliest) next = earliest;

  if (next === shared.date) {
    shared.syncDate();
    return;
  }

  if (shared.current) {
    if (hasUnsavedEntries(shared.currentCtx) && !window.confirm("Changing the date reloads this workout. Sets you've typed but not saved will be cleared. Continue?")) {
      shared.syncDate(); // stay put
      return;
    }
    if (shared.currentCtx) shared.currentCtx.persist();
  }

  shared.date = next;
  shared.syncDate();
  if (shared.current) renderWorkout(shared, shared.current.workoutName, shared.current.exercises, shared.current.opts);
}

// ---- Which gym (2026-12-10; the pill and sheet are workout/gym.js) ------

/** Runs, walks and pad work don't ask. */
function workoutNeedsGym_(exercises) {
  return !exercises.length || exercises.some((ex) => !(ex.blockType === "Rounds" && ex.runBy === "Coach"));
}

/**
 * The pill (or the question at the start of a workout). Changing it once sets are saved asks first.
 * At the start of a workout the weigh-in is asked right after the venue (ctx.askWeightAtStart).
 */
function changeGym_(ctx, shared) {
  const weighNext = () => {
    if (!ctx.askWeightAtStart) return;
    ctx.askWeightAtStart = false;
    if (ctx.dead) return;
    GymPicker.askWeight({ gym: ctx.gym, date: ctx.dateStr, skip: coachMode });
  };
  GymPicker.open({
    shared,
    current: ctx.gym,
    onBack: ctx.gym ? undefined : () => showPicker(shared), // nothing chosen yet: answer it, or go back
    onClose: weighNext, // closed without choosing: they keep their usual gym, and still get asked their weight
    onPick: (name) => {
      if (ctx.dead) return;
      if (gymKey(name) === gymKey(ctx.gym)) return weighNext();
      if (ctx.gym && allRows_(ctx).some((row) => row._saved && row._type !== "pads")) {
        GymPicker.confirmChange(ctx.gym, name, () => applyGym_(ctx, name));
      } else {
        applyGym_(ctx, name);
        weighNext();
      }
    },
  });
}

function applyGym_(ctx, name) {
  ctx.gym = name;
  GymPicker.remember(ctx.clientSlug, name);
  if (ctx.gymPillEl) ctx.gymPillEl.setGym(name);
  const draft = readDraft(ctx.draftKey);
  if (draft) writeDraft(ctx.draftKey, { ...draft, gym: name }); // so it's still chosen after a reload
  rebuildSuggestions_(ctx);
}

/** Rebuilds every set row for the gym now chosen: saved sets and anything typed stay exactly as they are, the grey suggestions change. */
function rebuildSuggestions_(ctx) {
  ctx.activeSnapshot = snapshotRows_(ctx);
  const rebuild = (exercise, old, onSave) => {
    const saved = new Map();
    old.rows.forEach((row) => {
      if (row._saved) saved.set(Number(row.dataset.setNumber), { weight: row._saved.weight, reps: row._saved.reps, gym: row._gym });
    });
    const next = buildExerciseSets_(ctx, exercise, saved, onSave, ctx.rowOptions);
    while (next.rows.length < old.rows.length) next.addRow(false);
    return next;
  };
  ctx.items.forEach((item) => {
    if (item.type === "exercise") item.sets = rebuild(item.exercise, item.sets, plainSetSaver_(ctx, item));
    else if (item.type === "superset") item.members.forEach((m) => { m.sets = rebuild(m.exercise, m.sets, (row) => ctx.saveSet(row)); });
  });
  ctx.activeSnapshot = null;
  if (ctx.currentView === "simple") {
    ctx.simpleSteps = buildSimpleSteps_(ctx.items); // same steps in the same order, so they stay where they were
    layoutSimple_(ctx);
  } else {
    relayoutCurrentView_(ctx);
  }
}

// ---- Top-level render ---------------------------------------------------

// Built once during the initial load (card/muscle-map.js's
// buildExerciseIndex_, from the Exercises tab) so exercise bodies can show
// which muscles an exercise works — and the review screen can resolve a
// saved set's exercise name to its muscles — without an extra fetch.
let exerciseIndex_ = { byExact: {}, byNormalized: {} };
let hiddenFromProgress_ = new Set(); // exercises marked "Hide From Progress" on the Exercises tab (no personal-best card for them)
let sharedExercises_ = new Set(); // free-weight and bodyweight exercises: their numbers carry across gyms (card/sheet.js)

/** Everything that isn't a free weight or bodyweight is compared gym by gym. */
function isPerGym_(name) {
  return !sharedExercises_.has(String(name || "").trim().toLowerCase());
}

// "BW" only for a real bodyweight move (2026-11-19 fix) — the Exercises
// tab's Equipment column is the source of truth; a handful of exercises
// still have it blank (a known data gap), so a small name-keyword list
// catches the common bodyweight ones in that case. Everything else needs a
// typed weight, even at 0 — a blank "Default Starting Weight" cell used to
// read as a real 0 (Number("") === 0 in JS), which is the actual bug: every
// exercise with no starting weight filled in showed "BW" and let a real
// lift save with 0kg with nobody noticing.
let equipmentByName_ = {};
const BODYWEIGHT_NAME_HINTS_ = [
  "push-up", "pushup", "pull-up", "pullup", "chin-up", "chinup", "dip", "plank",
  "dead bug", "hanging leg raise", "sit-up", "situp", "crunch", "burpee",
  "mountain climber", "glute bridge", "wall sit", "superman", "bird dog",
];
function isBodyweightExercise_(name) {
  const key = String(name || "").toLowerCase();
  const equipment = equipmentByName_[key];
  if (equipment) return /^(bodyweight|none)$/.test(equipment);
  return BODYWEIGHT_NAME_HINTS_.some((hint) => key.includes(hint));
}

/**
 * Abs that move for recovery (2026-12-21, card/sheet.js WorkoutSchedule.absWeek): on a day this assigned workout is
 * scheduled, its abs exercises may be left out (they moved to a day with a rest day either side, or don't fit this
 * week), or another workout's abs may be added at the end under "Abs (moved here this week for recovery)". The copies
 * carry absMoved / absHeading and the list carries absNote; the client's program (shared.workoutGroups) is never changed.
 * Anything else (a workout they made up, a day it isn't scheduled, the switch off) comes back exactly as it went in.
 */
function absAdjusted_(shared, workoutName, exercises, dateStr) {
  try {
    if (!exercises || !shared.schedule || !shared.workoutGroups || shared.workoutGroups[workoutName] !== exercises) return exercises;
    if (!WorkoutSchedule.scheduledOn(shared.schedule, dateStr).includes(workoutName)) return exercises;
    const isAbs = (name) => isAbsMuscleList(resolveExerciseMuscles_(name, exerciseIndex_ || { byExact: {}, byNormalized: {} }).primary);
    const plan = WorkoutSchedule.absWeek(shared.schedule, dateStr, isAbs);
    const day = plan && plan.forDay(dateStr, workoutName);
    if (!day) return exercises;
    const drop = new Set(day.drop.map((n) => n.toLowerCase()));
    const kept = [];
    exercises.forEach((e) => {
      if (drop.has(e.name.toLowerCase())) {
        // A superset that ran into this exercise now ends at the one before it (unless this one linked on to the next).
        if (kept.length && kept[kept.length - 1].superset && !e.superset) kept[kept.length - 1].superset = false;
        return;
      }
      kept.push(Object.assign({}, e));
    });
    let out = kept;
    const source = shared.workoutGroups[day.from] || [];
    const moved = day.add
      .map((name) => source.find((e) => e.name === name))
      .filter(Boolean)
      .map((e) => Object.assign({}, e, { workoutName: workoutName, absMoved: true, note: e.note }));
    if (moved.length) {
      if (out.length) out[out.length - 1].superset = false; // nothing of this workout's runs into the abs block
      moved.forEach((e, i) => {
        // Keep a superset between two abs exercises only when they were next to each other in their own workout.
        const here = source.findIndex((x) => x.name === e.name);
        const next = moved[i + 1] ? source.findIndex((x) => x.name === moved[i + 1].name) : -1;
        e.superset = !!e.superset && next === here + 1;
      });
      moved[0].absHeading = true;
      out = out.concat(moved);
    }
    out.absNote = day.note || "";
    return out;
  } catch (err) {
    return exercises; // never stops a workout opening
  }
}

/** "Abs (moved here this week for recovery)" above the first moved abs exercise; null for any other item. */
function absHeadingFor_(item) {
  const first = item.type === "exercise" ? item.exercise : item.type === "superset" ? item.members[0].exercise : null;
  if (!first || !first.absHeading) return null;
  const p = document.createElement("p");
  p.className = "workout__abs-heading";
  p.textContent = "Abs (moved here this week for recovery)";
  return p;
}

/** The one line at the end of a workout whose abs moved away this week. */
function absNoteLine_(ctx) {
  if (!ctx.absNote) return null;
  const p = document.createElement("p");
  p.className = "workout__abs-note";
  p.textContent = ctx.absNote;
  return p;
}

function renderWorkout(shared, workoutName, exercises, opts) {
  const { clientSlug, setRows, setCol, startingWeights, exerciseNameOptions } = shared;
  const dateStr = shared.date;
  const isToday = dateStr === sydneyDateStr();
  sendFinishedInBackground_(shared.currentCtx);
  if (shared.currentCtx) shared.currentCtx.dead = true; // whatever was on screen before is finished with
  shared.current = { workoutName, exercises, opts };
  // Abs that move for recovery (2026-12-21): only how this day is shown and logged; the program itself never changes.
  exercises = absAdjusted_(shared, workoutName, exercises, dateStr);

  els.status.hidden = true;
  els.list.innerHTML = "";
  els.list.hidden = false;
  els.review.hidden = true;
  els.done.hidden = true;
  els.pageTag.textContent = coachMode ? "Coach" : "Workout";

  const key = draftKey(clientSlug, workoutName, dateStr);

  // The only sets ever put back on screen are ones THIS client tapped the
  // tick on, on this phone, today, in this exact workout (the draft's key is
  // client + workout + day). Nothing is read back out of the sheet for
  // display — logged history only shows up as "last time" numbers, and in
  // the calendar.
  const draft = readDraft(key);
  const restored = draft
    ? { sets: draft.sets || [], notes: draft.notes || "" }
    : { sets: [], notes: "" };

  const ctx = {
    clientSlug, workoutName, setRows, setCol, startingWeights,
    exerciseNameOptions,
    exercises,
    drops: new Map(), // "exercise|set" -> drops under that set; never saved (see buildDropRows_)
    dropsSeeded: new Set(),
    currentView: shared.currentView,
    draftKey: key,
    dateStr,
    isToday,
    beforeKey: dateSortKey(dateStr),
    get firstName() { return memberFirstName_; },
    coachNote: shared.workoutNotes ? shared.workoutNotes[workoutName] : "",
    // Warn (never display mid-workout) if finishing this would replace a session already in the sheet.
    alreadyLoggedCount: draft ? 0 : existingLogCount(setRows, setCol, clientSlug, workoutName, dateStr),
    dead: false,
    finalElapsed: undefined,
    // "Log something else" (2026-11-08): a one-off workout the client typed
    // a name for, or set up on the spot (a solo boxing session) — same
    // rendering, saving and review pipeline as an assigned workout in every
    // way; the only thing this flag changes is "+ Add Exercise" offering the
    // real exercise picker instead of free text (addExerciseToWorkout_).
    isCustomWorkout: !!(opts && opts.isCustom),
    absNote: (exercises && exercises.absNote) || "", // "Abs moved to Friday this week, so they get a day to recover."
  };
  shared.currentCtx = ctx;
  // Where they're training: picked just now (the boxing setup screen), else
  // what this session already says, else the gym they used last.
  ctx.needsGym = workoutNeedsGym_(exercises) || restored.sets.some((s) => s.type !== "pads");
  // Picked a moment ago (the boxing setup screen asks itself) or picked earlier in this very workout (a draft).
  const gymSettled = !!((opts && opts.gym) || draft);
  ctx.gym = (opts && opts.gym) || (draft && draft.gym) || GymPicker.defaultGym(shared, coachMode);
  if (opts) delete opts.gym;
  ctx.needGym = () => {
    ctx.needsGym = true;
    if (ctx.gymPillEl) ctx.gymPillEl.hidden = false;
    if (!ctx.gym) changeGym_(ctx, shared);
  };

  /** Every set they've tapped the tick on, in on-screen order — using the numbers as last saved, not whatever's typed in the box right now. */
  ctx.collectSets = () => {
    // Grouped by exercise, so a superset's rounds give the same order as any other exercise.
    // Reads every row that exists (allRows_), not just whichever ones the
    // current view happens to have mounted — Checklist only mounts the one
    // open item's rows, so a DOM-only scan would drop anything saved in a
    // collapsed item.
    const byExercise = new Map();
    allRows_(ctx).forEach((row) => {
      if (!row._saved) return;
      if (!byExercise.has(row.dataset.exercise)) byExercise.set(row.dataset.exercise, []);
      const entry = { exercise: row.dataset.exercise, setNumber: Number(row.dataset.setNumber), weight: row._saved.weight, reps: row._saved.reps };
      // Only a boxing round carries these (buildBoxingItem_/ctx.saveRound) — undefined on every normal set, which postSession already treats as "not there".
      if (row._duration !== undefined && row._duration !== null) entry.duration = row._duration;
      if (row._type) entry.type = row._type;
      if (row._gym && row._type !== "pads") entry.gym = row._gym; // pad work isn't tied to a gym
      byExercise.get(row.dataset.exercise).push(entry);
    });
    return Array.from(byExercise.values()).flat();
  };

  /**
   * Writes the current saved sets + notes to this phone. Returns null when
   * there's nothing yet to keep (no sets, no notes, no earlier draft), and
   * returns the stored draft untouched when nothing has changed since — so
   * calling it "just in case" never flips a draft that has already been sent
   * back to unsent, which would make it get sent again later.
   */
  ctx.persist = () => {
    const sets = ctx.collectSets();
    const notes = ctx.notesInput ? ctx.notesInput.value.trim() : (readDraft(key) ? readDraft(key).notes : "");
    const previous = readDraft(key);
    if (!sets.length && !notes && !previous) return null;
    if (previous && previous.notes === notes && JSON.stringify(previous.sets) === JSON.stringify(sets)) return previous;
    const next = {
      schema: DRAFT_SCHEMA,
      clientSlug, workoutName, date: dateStr, sets, notes,
      gym: ctx.gym,
      startedAt: ctx.startedAt,
      rev: (previous ? previous.rev || 0 : 0) + 1,
      pending: sets.length > 0,
      updatedAt: Date.now(),
    };
    if (ctx.reviewOpen) next.finished = true; // a note typed on the review screen doesn't reopen it
    writeDraft(key, next);
    return next;
  };

  /** Returns whether it saved. A superset / Simple view pass noRest and run their own rest logic. */
  ctx.saveSet = (row, options) => {
    const values = rowValues(row);
    if (!values.valid) {
      const needsWeight = !Number.isFinite(values.weight) || values.weight < 0;
      const message = needsWeight ? "Type the weight, then tap the tick." : "Type your reps, then tap the tick.";
      // Compact rows (Checklist/Show all) get the inline red-outline + hint
      // line; Simple view has neither a tick nor those field wrappers, so it
      // keeps the toast it always had.
      if (row.classList.contains("workout__set--compact")) markSetInvalid_(row, needsWeight ? "weight" : "reps", message);
      else flashStatus(message, true);
      return false;
    }
    clearSetInvalid_(row);
    row._saved = { weight: values.weight, reps: values.reps };
    if (!row._gym) row._gym = ctx.gym; // set once: editing a saved set never moves it to another gym
    if (isToday && row._gym) GymPicker.remember(clientSlug, row._gym);
    // A blank box that saved via its grey suggestion now shows that
    // confirmed number as a real value, not an empty placeholder.
    const weightInput = row.querySelector(".workout__weight-input");
    const repsInput = row.querySelector(".workout__reps-input");
    if (weightInput.value.trim() === "") weightInput.value = formatWeight(values.weight);
    if (repsInput.value.trim() === "") repsInput.value = String(values.reps);
    refreshRowState(row);
    row.classList.add("workout__set--just-saved");
    setTimeout(() => row.classList.remove("workout__set--just-saved"), 500);
    if (navigator.vibrate) navigator.vibrate(12);
    const before = readDraft(key);
    const after = ctx.persist();
    if (!before || !after || after.rev !== before.rev) els.done.hidden = true; // changed since it was logged — needs logging again
    updateProgress_(ctx);
    if (!(options && options.noRest)) startRestTimer();
    return true;
  };

  /** A client-run round (timer finished, ended early, or ticked by hand — durationSeconds decides which): same draft/persist pipeline as ctx.saveSet, just no weight/reps to validate. */
  ctx.saveRound = (item, round, durationSeconds) => {
    round._saved = { weight: 0, reps: 0 };
    round._duration = Math.max(0, Math.round(durationSeconds));
    round._touched = true;
    if (!round._gym && round._type !== "pads") round._gym = ctx.gym;
    if (isToday && round._gym) GymPicker.remember(clientSlug, round._gym);
    const before = readDraft(key);
    const after = ctx.persist();
    if (!before || !after || after.rev !== before.rev) els.done.hidden = true;
    updateProgress_(ctx);
    if (ctx.onItemChanged) ctx.onItemChanged(item);
    return true;
  };

  /** Un-ticking a manually-ticked round (tap it again). */
  ctx.unsaveRound = (item, round) => {
    round._saved = null;
    round._duration = null;
    round._gym = "";
    round._touched = false;
    ctx.persist();
    updateProgress_(ctx);
    if (ctx.onItemChanged) ctx.onItemChanged(item);
  };

  // The sets they'd already saved today for this exact workout+day, restored from the draft.
  ctx.savedByExercise = buildSavedByExercise_(restored.sets);

  const headWrap = buildWorkoutHead_(ctx, shared, workoutName);
  const oldHead = document.querySelector(".workout__head");
  if (oldHead) oldHead.remove();
  document.querySelector(".card__top").insertAdjacentElement("afterend", headWrap);

  // Coming back to one that's part-way through: the clock carries on.
  const carriedOn = draft && draft.pending && draft.startedAt && Date.now() - draft.startedAt < 4 * 3600000;
  ctx.startedAt = carriedOn ? draft.startedAt : Date.now();
  if (isToday && !coachMode) {
    startWorkoutTimer(ctx.timerValueEl, Date.now() - ctx.startedAt);
  } else {
    stopWorkoutTimer();
  }
  rememberOpenWorkout_(workoutName);
  document.body.classList.add("is-training");

  renderCurrentView(ctx, takeTypedTrip_(key));
  // Where are you training? Asked at the start of every workout (2026-12-14, Max), with the usual gym
  // already highlighted so it's one tap. The very first time it has to be answered; after that, closing
  // the sheet keeps the usual gym. Not asked again when carrying on a workout they've already saved sets in.
  if (ctx.needsGym && (!ctx.gym || !gymSettled)) {
    ctx.askWeightAtStart = true; // then "Weigh in?" (skipped without a Fuel link, in coach mode, or if already logged today)
    changeGym_(ctx, shared);
  } else GymPicker.close();

  // Pre-fill the notes box (built fresh on the review screen) from the draft;
  // actual persistence of typed notes happens when the review screen opens
  // or Finish is tapped, same draft shape as before.

  // Arrived from the Exercise Library's "Add to Today's Workout" (?addExercise=).
  // Only once per page load — not on a later renderWorkout (changing the date,
  // or opening a different workout from the picker) — and only if it isn't
  // already in this workout under another name.
  const pendingAdd = !pendingAddExerciseHandled_ && (params.get("addExercise") || "").trim();
  if (pendingAdd) {
    pendingAddExerciseHandled_ = true;
    const url = new URL(window.location.href);
    url.searchParams.delete("addExercise");
    history.replaceState(null, "", url.toString());
    const already = ctx.items.some((it) => it.type === "exercise" && it.exercise.name.toLowerCase() === pendingAdd.toLowerCase());
    if (!already) {
      const exercise = { name: pendingAdd, sets: 1, reps: "" };
      const item = { type: "exercise", exercise, isExtra: true };
      item.sets = buildExerciseSets_(ctx, exercise, new Map(), (row) => {
        if (!ctx.saveSet(row)) return;
        if (ctx.onItemChanged) ctx.onItemChanged(item);
      }, ctx.rowOptions);
      ctx.items.push(item);
      relayoutCurrentView_(ctx);
      ctx.needGym();
    }
  }
}

/** "Logging for <client>" — shown in coach mode so it's always obvious whose workout is being filled in. Text only, never markup. */
function buildCoachBanner(name) {
  const box = document.createElement("div");
  box.className = "workout__coach-banner";

  const label = document.createElement("span");
  label.className = "workout__coach-banner-label";
  label.textContent = "Logging for";
  box.appendChild(label);

  const who = document.createElement("span");
  who.className = "workout__coach-banner-name";
  who.textContent = name || "this client";
  box.appendChild(who);
  return box;
}

/** The coach's note for the whole workout — plain text, line breaks kept. */
function buildCoachNote(text) {
  const box = document.createElement("div");
  box.className = "workout__coach-note";

  const label = document.createElement("span");
  label.className = "workout__coach-note-label";
  label.textContent = "Coach's note";
  box.appendChild(label);

  const body = document.createElement("p");
  body.className = "workout__coach-note-text";
  body.textContent = text;
  box.appendChild(body);
  return box;
}

// ---- Log something else (2026-11-08) -------------------------------------
//
// Three extra entry points below the client's assigned workouts, on the
// picker screen: a run or walk, a one-off custom workout, or a solo boxing
// session. None of them change how an assigned workout behaves.
//
// - A run/walk and a solo boxing session (the "I've already done it" path)
//   are quick, single-screen saves: saveSimpleSession_ writes a draft and
//   posts it straight away, the same draft-first/offline pipeline every
//   normal workout uses (ctx.persist/postSession in renderWorkout above),
//   just without a whole ctx/renderWorkout around one or two rows.
// - "Log my own workout" and a solo boxing session's "START" path instead
//   go straight through the real renderWorkout — a custom workout is
//   nothing but an assigned workout with an empty exercise list, and a solo
//   boxing session is nothing but an assigned workout with exactly one
//   boxing block in it, so both get every existing view, the real round
//   timer, Finish -> review -> Save & Close for free. Neither ever writes a
//   Workout Exercises row — renderWorkout only ever reads its `exercises`
//   argument, the Sheet is never touched until a set is actually logged.

const RUN_ICON_SVG = '<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="16.3" cy="4.6" r="1.8" fill="currentColor" stroke="none"/><path d="M13.2 8.3l1.8 2.9 3 1.3M10 21l2.6-4.8 2-2.1-1.4-3.8-3.6 1.4M6.2 14.2l2.4-2.1M14.6 11.2l2.8 1.5 3-1"/></svg>';
const CUSTOM_WORKOUT_ICON_SVG = '<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 12h16M4 9v6M8 7v10M16 7v10M20 9v6"/></svg>';
const LOG_BOXING_ICON_SVG = '<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 13V8.3a3 3 0 0 1 6 0v.9a3 3 0 0 1 3 3V15a4.3 4.3 0 0 1-4.3 4.3h-1.4A5.3 5.3 0 0 1 6 14V12a2 2 0 0 1 2-2z"/><path d="M8 12.3V9"/></svg>';

/** The "LOG SOMETHING ELSE" buttons, appended at the bottom of the picker's option list (so showPicker's own `els.pickerList.innerHTML = ""` clears a stale copy for free — no separate cleanup needed here). */
function buildLogElseSection_(shared) {
  const wrap = document.createElement("div");
  wrap.className = "workout__log-else";

  const label = document.createElement("p");
  label.className = "workout__log-else-label";
  label.textContent = "Log something else";
  wrap.appendChild(label);

  const list = document.createElement("div");
  list.className = "workout__log-else-list";
  // Mix it up sits first, as its own standout button (mixitup.js owns everything behind it).
  if (typeof openMixItUp_ === "function") {
    const mix = document.createElement("button");
    mix.type = "button";
    mix.className = "workout__mix-btn";
    mix.innerHTML = '<span class="workout__mix-title">Mix it up</span><span class="workout__mix-sub">A surprise HIIT session</span>';
    mix.addEventListener("click", () => openMixItUp_(shared));
    list.appendChild(mix);
  }
  // The three choices are one row of equal tiles, icon over label (2026-11-24, like the home screen's Progress / Refer / Help row).
  const tiles = document.createElement("div");
  tiles.className = "workout__log-else-tiles";
  [
    { title: "Run / walk", aria: "Log a run or walk", icon: RUN_ICON_SVG, onPick: () => openRunWalkSetup_(shared) },
    { title: "My own workout", aria: "Log my own workout", icon: CUSTOM_WORKOUT_ICON_SVG, onPick: () => openCustomWorkoutPrompt_(shared) },
    { title: "Boxing", aria: "Log a boxing session", icon: LOG_BOXING_ICON_SVG, onPick: () => openBoxingSessionSetup_(shared) },
  ].forEach((opt) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "workout__log-else-btn";
    btn.setAttribute("aria-label", opt.aria);
    btn.innerHTML = `<span class="workout__log-else-icon">${opt.icon}</span><span class="workout__log-else-title">${opt.title}</span>`;
    btn.addEventListener("click", opt.onPick);
    tiles.appendChild(btn);
  });
  list.appendChild(tiles);
  wrap.appendChild(list);
  return wrap;
}

// ---- A shared full-screen overlay (setup sheets, the run timer, the two
// quick "done" screens) — one lazily-created element reused by all of them,
// same singleton pattern as roundTimerEl_ above.

let elseOverlayEl_ = null;
function elseOverlay_() {
  if (!elseOverlayEl_) {
    elseOverlayEl_ = document.createElement("div");
    elseOverlayEl_.className = "workout__else-overlay";
    elseOverlayEl_.hidden = true;
    document.body.appendChild(elseOverlayEl_);
  }
  return elseOverlayEl_;
}
function closeElseOverlay_() {
  if (elseOverlayEl_) elseOverlayEl_.hidden = true;
}
/** options.onClose, when given, replaces the default close behaviour (e.g. to confirm before discarding a running timer) — it's responsible for calling closeElseOverlay_() itself if it decides to go ahead. options.hideClose skips the X entirely (the "done" screens — "Back to my card" is the only way out). */
function showElseOverlay_(innerNode, options) {
  const el = elseOverlay_();
  el.innerHTML = "";
  if (!(options && options.hideClose)) {
    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "workout__else-close";
    closeBtn.setAttribute("aria-label", "Close");
    closeBtn.innerHTML = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M5 5l14 14M19 5L5 19"/></svg>';
    closeBtn.addEventListener("click", () => {
      if (options && options.onClose) options.onClose();
      else closeElseOverlay_();
    });
    el.appendChild(closeBtn);
  }
  el.appendChild(innerNode);
  el.hidden = false;
}

function elseFieldLabel_(text) {
  const el = document.createElement("span");
  el.className = "workout__else-field-label";
  el.textContent = text;
  return el;
}

/** A labelled ± stepper reading/writing through get/set rather than its own state — used for the run/walk distance box and the boxing setup's rounds/work/rest. */
function elseStepperField_(labelText, get, set, step, min, max, format) {
  const field = document.createElement("div");
  field.className = "workout__else-field";
  field.appendChild(elseFieldLabel_(labelText));
  const row = document.createElement("div");
  row.className = "workout__else-stepper";
  const minus = document.createElement("button");
  minus.type = "button";
  minus.className = "workout__else-step";
  minus.setAttribute("aria-label", `Less ${labelText.toLowerCase()}`);
  minus.textContent = "−";
  const value = document.createElement("span");
  value.className = "workout__else-step-value";
  const plus = document.createElement("button");
  plus.type = "button";
  plus.className = "workout__else-step";
  plus.setAttribute("aria-label", `More ${labelText.toLowerCase()}`);
  plus.textContent = "+";
  function paint() {
    value.textContent = format(get());
  }
  minus.addEventListener("click", () => {
    set(Math.max(min, Math.round((get() - step) * 100) / 100));
    paint();
  });
  plus.addEventListener("click", () => {
    set(Math.min(max, Math.round((get() + step) * 100) / 100));
    paint();
  });
  paint();
  row.append(minus, value, plus);
  field.appendChild(row);
  return field;
}

/** Writes a draft (same shape ctx.persist builds) and tries to send it immediately — the one-or-two-row equivalent of ctx.persist + postSession, for a flow with no exercise rows and no ctx around it. Returns whether it reached the server; either way the draft is on the phone, so a failure here isn't a lost session — reopening this same log and tapping Save again will retry (and a later day's page load flushes it like any other unsent draft, see flushOldDrafts). */
async function saveSimpleSession_(shared, workoutName, sets, notes) {
  const key = draftKey(shared.clientSlug, workoutName, shared.date);
  const previous = readDraft(key);
  const draft = {
    schema: DRAFT_SCHEMA,
    clientSlug: shared.clientSlug,
    workoutName,
    date: shared.date,
    sets,
    notes: notes || "",
    rev: (previous ? previous.rev || 0 : 0) + 1,
    pending: true,
    finished: true, // a whole run / walk log, never "in progress" (a failed send goes on the next open)
    updatedAt: Date.now(),
  };
  writeDraft(key, draft);
  try {
    await postSession(draft);
    const latest = readDraft(key);
    if (latest && latest.rev === draft.rev) writeDraft(key, { ...latest, pending: false });
    return true;
  } catch (err) {
    return false;
  }
}

let memberFirstName_ = ""; // from the CRM, once it's loaded

function elseFirstName_() {
  return (coachClientName || memberFirstName_ || "").split(/\s+/)[0] || "there";
}

function paceText_(distanceKm, totalSeconds) {
  if (!(distanceKm > 0) || !(totalSeconds > 0)) return "—:— /km";
  const perKm = totalSeconds / distanceKm;
  const m = Math.floor(perKm / 60);
  const s = Math.round(perKm % 60);
  return `${m}:${String(s).padStart(2, "0")} /km`;
}

// ---- Run / walk -----------------------------------------------------------

function openRunWalkSetup_(shared) {
  const wrap = document.createElement("div");
  wrap.className = "workout__else-body";

  const title = document.createElement("h2");
  title.className = "workout__else-title";
  title.textContent = "Log a run or walk";
  wrap.appendChild(title);

  let kind = "Run";
  const seg = document.createElement("div");
  seg.className = "workout__else-seg";
  seg.setAttribute("role", "group");
  seg.setAttribute("aria-label", "Run or walk");
  const runBtn = document.createElement("button");
  runBtn.type = "button";
  runBtn.className = "is-active";
  runBtn.textContent = "Run";
  const walkBtn = document.createElement("button");
  walkBtn.type = "button";
  walkBtn.textContent = "Walk";
  runBtn.addEventListener("click", () => {
    kind = "Run";
    runBtn.classList.add("is-active");
    walkBtn.classList.remove("is-active");
  });
  walkBtn.addEventListener("click", () => {
    kind = "Walk";
    walkBtn.classList.add("is-active");
    runBtn.classList.remove("is-active");
  });
  seg.append(runBtn, walkBtn);
  wrap.appendChild(seg);

  const startBtn = document.createElement("button");
  startBtn.type = "button";
  startBtn.className = "workout__else-primary-btn";
  startBtn.textContent = "Start timer";
  startBtn.addEventListener("click", () => openRunWalkTimer_(shared, kind));
  wrap.appendChild(startBtn);

  const doneBtn = document.createElement("button");
  doneBtn.type = "button";
  doneBtn.className = "workout__else-secondary-btn";
  doneBtn.textContent = "I've already done it";
  doneBtn.addEventListener("click", () => openRunWalkForm_(shared, kind, null));
  wrap.appendChild(doneBtn);

  showElseOverlay_(wrap);
}

/** Full-screen count-up, same visual family as the boxing round timer, just no rounds/rest/sound — a run or walk is one continuous block. Wall-clock based (startedAt), same reason as the round timer: stays right through throttling with the screen locked. */
function openRunWalkTimer_(shared, kind) {
  const wrap = document.createElement("div");
  wrap.className = "workout__else-body workout__else-timer";

  const tag = document.createElement("span");
  tag.className = "workout__else-timer-tag";
  tag.textContent = kind === "Walk" ? "WALK" : "RUN";
  wrap.appendChild(tag);

  const digits = document.createElement("div");
  digits.className = "workout__else-timer-digits";
  digits.textContent = "0:00";
  wrap.appendChild(digits);

  const pauseBtn = document.createElement("button");
  pauseBtn.type = "button";
  pauseBtn.className = "workout__else-secondary-btn";
  pauseBtn.textContent = "Pause";
  wrap.appendChild(pauseBtn);

  const finishBtn = document.createElement("button");
  finishBtn.type = "button";
  finishBtn.className = "workout__else-primary-btn";
  finishBtn.textContent = "Finish";
  wrap.appendChild(finishBtn);

  const startedAt = Date.now();
  let pausedAt = null;
  let pausedMs = 0;
  function elapsedMs() {
    return (pausedAt || Date.now()) - startedAt - pausedMs;
  }
  function tick() {
    digits.textContent = formatElapsed(elapsedMs());
  }
  const handle = setInterval(tick, 500);
  tick();

  pauseBtn.addEventListener("click", () => {
    if (pausedAt) {
      pausedMs += Date.now() - pausedAt;
      pausedAt = null;
      pauseBtn.textContent = "Pause";
    } else {
      pausedAt = Date.now();
      pauseBtn.textContent = "Resume";
    }
  });

  function stop() {
    clearInterval(handle);
    releaseWakeLock_();
  }

  finishBtn.addEventListener("click", () => {
    const ms = elapsedMs();
    stop();
    openRunWalkForm_(shared, kind, ms);
  });

  acquireWakeLock_();
  showElseOverlay_(wrap, {
    onClose: () => {
      if (!window.confirm("Stop the timer? This run won't be saved.")) return;
      stop();
      closeElseOverlay_();
    },
  });
}

function openRunWalkForm_(shared, kind, elapsedMsFromTimer) {
  const wrap = document.createElement("div");
  wrap.className = "workout__else-body";

  const title = document.createElement("h2");
  title.className = "workout__else-title";
  title.textContent = kind === "Walk" ? "Log your walk" : "Log your run";
  wrap.appendChild(title);

  let distanceKm = 0;
  const distField = document.createElement("div");
  distField.className = "workout__else-field";
  distField.appendChild(elseFieldLabel_("Distance (km)"));
  const distRow = document.createElement("div");
  distRow.className = "workout__else-stepper";
  const distMinus = document.createElement("button");
  distMinus.type = "button";
  distMinus.className = "workout__else-step";
  distMinus.textContent = "−";
  const distInput = document.createElement("input");
  distInput.type = "text";
  distInput.inputMode = "decimal";
  distInput.className = "workout__else-number-input";
  distInput.value = "0.0";
  const distPlus = document.createElement("button");
  distPlus.type = "button";
  distPlus.className = "workout__else-step";
  distPlus.textContent = "+";
  distRow.append(distMinus, distInput, distPlus);
  distField.appendChild(distRow);
  wrap.appendChild(distField);

  function readDistanceInput() {
    const n = Number(distInput.value);
    return Number.isFinite(n) && n >= 0 ? n : 0;
  }
  function setDistance(n) {
    distanceKm = Math.max(0, Math.round(n * 10) / 10);
    distInput.value = distanceKm.toFixed(1);
    updatePace();
  }
  distMinus.addEventListener("click", () => setDistance(readDistanceInput() - 0.1));
  distPlus.addEventListener("click", () => setDistance(readDistanceInput() + 0.1));
  distInput.addEventListener("input", () => { distanceKm = readDistanceInput(); updatePace(); });
  distInput.addEventListener("blur", () => setDistance(readDistanceInput()));

  const timeField = document.createElement("div");
  timeField.className = "workout__else-field";
  timeField.appendChild(elseFieldLabel_("Time"));
  const timeRow = document.createElement("div");
  timeRow.className = "workout__else-time-row";
  function timeBox(placeholder) {
    const inp = document.createElement("input");
    inp.type = "text";
    inp.inputMode = "numeric";
    inp.maxLength = 2;
    inp.className = "workout__else-time-input";
    inp.placeholder = placeholder;
    return inp;
  }
  const hInput = timeBox("h");
  const mInput = timeBox("mm");
  const sInput = timeBox("ss");
  const colon = () => { const s = document.createElement("span"); s.className = "workout__else-time-colon"; s.textContent = ":"; return s; };
  timeRow.append(hInput, colon(), mInput, colon(), sInput);
  timeField.appendChild(timeRow);
  wrap.appendChild(timeField);

  function totalSeconds() {
    return (Number(hInput.value) || 0) * 3600 + (Number(mInput.value) || 0) * 60 + (Number(sInput.value) || 0);
  }
  [hInput, mInput, sInput].forEach((inp) => inp.addEventListener("input", updatePace));

  if (elapsedMsFromTimer != null) {
    const totalSec = Math.round(elapsedMsFromTimer / 1000);
    const h = Math.floor(totalSec / 3600);
    hInput.value = h > 0 ? String(h) : "";
    mInput.value = String(Math.floor((totalSec % 3600) / 60)).padStart(2, "0");
    sInput.value = String(totalSec % 60).padStart(2, "0");
  }

  const paceLine = document.createElement("p");
  paceLine.className = "workout__else-pace";
  wrap.appendChild(paceLine);
  function updatePace() {
    paceLine.textContent = totalSeconds() > 0 && readDistanceInput() > 0 ? paceText_(readDistanceInput(), totalSeconds()) : "";
  }
  updatePace();

  wrap.appendChild(elseFieldLabel_("Effort (optional)"));
  const effortRow = document.createElement("div");
  effortRow.className = "workout__else-chip-row";
  let effort = "";
  ["Easy", "Moderate", "Hard"].forEach((e) => {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "workout__else-chip";
    chip.textContent = e;
    chip.addEventListener("click", () => {
      effort = effort === e ? "" : e;
      effortRow.querySelectorAll(".workout__else-chip").forEach((c) => c.classList.toggle("is-on", c.textContent === effort));
    });
    effortRow.appendChild(chip);
  });
  wrap.appendChild(effortRow);

  const notesInput = document.createElement("textarea");
  notesInput.className = "workout__else-notes";
  notesInput.placeholder = "Notes (optional)";
  wrap.appendChild(notesInput);

  const errorEl = document.createElement("p");
  errorEl.className = "workout__else-error";
  errorEl.hidden = true;
  wrap.appendChild(errorEl);

  const saveBtn = document.createElement("button");
  saveBtn.type = "button";
  saveBtn.className = "workout__else-primary-btn";
  const saveLabel = kind === "Walk" ? "SAVE WALK" : "SAVE RUN";
  saveBtn.textContent = saveLabel;
  wrap.appendChild(saveBtn);

  saveBtn.addEventListener("click", async () => {
    const dist = readDistanceInput();
    const secs = totalSeconds();
    if (dist <= 0 || secs <= 0) {
      errorEl.textContent = "Add a distance and a time first.";
      errorEl.hidden = false;
      return;
    }
    errorEl.hidden = true;
    saveBtn.disabled = true;
    saveBtn.textContent = "Saving…";
    const notes = [effort, notesInput.value.trim()].filter(Boolean).join(" — ");
    const sets = [{ exercise: kind, setNumber: 1, weight: 0, reps: 0, duration: secs, type: kind.toLowerCase(), distance: dist }];
    const ok = await saveSimpleSession_(shared, kind, sets, notes);
    if (ok) {
      showRunWalkDone_(kind, dist, secs);
    } else {
      saveBtn.disabled = false;
      saveBtn.textContent = saveLabel;
      errorEl.textContent = "Couldn't reach the server — saved on this phone. Tap Save again when you have signal.";
      errorEl.hidden = false;
    }
  });

  showElseOverlay_(wrap);
}

function showRunWalkDone_(kind, distanceKm, totalSeconds) {
  const wrap = document.createElement("div");
  wrap.className = "workout__review workout__review-inner";

  const head = document.createElement("div");
  head.className = "workout__review-head";
  head.innerHTML =
    `<div class="workout__review-tick">${CHECK_CIRCLE_SVG}</div>` +
    `<p class="workout__review-title">${kind === "Walk" ? "Walk saved" : "Run saved"}</p>` +
    `<p class="workout__review-sub">Nice work, ${libEscApp_(elseFirstName_())}.</p>`;
  wrap.appendChild(head);

  const tiles = document.createElement("div");
  tiles.className = "workout__review-tiles";
  tiles.innerHTML = [
    ["Distance", `${distanceKm.toFixed(1)} km`],
    ["Time", formatElapsed(totalSeconds * 1000)],
    ["Pace", paceText_(distanceKm, totalSeconds)],
  ].map(([lab, val]) => `<div class="workout__review-tile"><span class="workout__review-tile-label">${lab}</span><span class="workout__review-tile-value">${val}</span></div>`).join("");
  wrap.appendChild(tiles);

  const backBtn = document.createElement("button");
  backBtn.type = "button";
  backBtn.className = "workout__review-save";
  backBtn.textContent = "Back to my card";
  backBtn.addEventListener("click", () => { window.location.href = homeHref(); });
  wrap.appendChild(backBtn);

  showElseOverlay_(wrap, { hideClose: true });
}

// ---- Log my own workout ----------------------------------------------------

function openCustomWorkoutPrompt_(shared) {
  const wrap = document.createElement("div");
  wrap.className = "workout__else-body";

  const title = document.createElement("h2");
  title.className = "workout__else-title";
  title.textContent = "Log my own workout";
  wrap.appendChild(title);

  wrap.appendChild(elseFieldLabel_("Name it (optional)"));
  const input = document.createElement("input");
  input.type = "text";
  input.className = "workout__else-text-input";
  input.placeholder = "My workout";
  wrap.appendChild(input);

  const startBtn = document.createElement("button");
  startBtn.type = "button";
  startBtn.className = "workout__else-primary-btn";
  startBtn.textContent = "Start";
  function go() {
    const name = input.value.trim() || "My workout";
    closeElseOverlay_();
    els.picker.hidden = true;
    els.backLink.href = "#";
    els.backLink.onclick = (event) => {
      event.preventDefault();
      showPicker(shared);
    };
    renderWorkout(shared, name, [], { isCustom: true });
  }
  startBtn.addEventListener("click", go);
  input.addEventListener("keydown", (event) => { if (event.key === "Enter") go(); });
  wrap.appendChild(startBtn);

  showElseOverlay_(wrap);
  input.focus();
}

// ---- Log a boxing session ---------------------------------------------------

// Max's letters (2026-11-14): tapping one adds its letter straight onto the combo ("LRBBUR"), no hyphens needed.
const BOXING_SESSION_COMBO_CHIPS_ = [["L", "Left (L)"], ["R", "Right (R)"], ["U", "Uppercut (U)"], ["B", "Body (B)"], ["S", "Slip (S)"], ["D", "Duck (D)"]];

function openBoxingSessionSetup_(shared) {
  const wrap = document.createElement("div");
  wrap.className = "workout__else-body";

  const title = document.createElement("h2");
  title.className = "workout__else-title";
  title.textContent = "Log a boxing session";
  wrap.appendChild(title);

  wrap.appendChild(elseFieldLabel_("Training at"));
  let gym = GymPicker.defaultGym(shared, coachMode);
  let gymAsked = false; // START asks where they're training once per setup, so the pill's default is always confirmed
  const gymRow = document.createElement("div");
  gymRow.className = "workout__pills";
  /** then: carry on with what they tapped, once a gym is chosen. */
  const pickGym = (then) => GymPicker.open({
    shared,
    current: gym,
    onPick: (name) => {
      gym = name;
      GymPicker.remember(shared.clientSlug, name);
      gymPill.setGym(name);
      // From START, the weigh-in comes next; changing gym from the pill doesn't ask.
      if (then) GymPicker.askWeight({ gym: name, skip: coachMode, onDone: then });
    },
  });
  const gymPill = GymPicker.pill(() => pickGym());
  gymPill.setGym(gym);
  gymRow.appendChild(gymPill);
  wrap.appendChild(gymRow);

  let exerciseName = "Heavy Bag";
  wrap.appendChild(elseFieldLabel_("Exercise"));
  const exRow = document.createElement("div");
  exRow.className = "workout__else-chip-row";
  ["Heavy Bag", "Shadow Boxing", "Skipping"].forEach((name) => {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "workout__else-chip" + (name === exerciseName ? " is-on" : "");
    chip.textContent = name;
    chip.addEventListener("click", () => {
      exerciseName = name;
      exRow.querySelectorAll(".workout__else-chip").forEach((c) => c.classList.toggle("is-on", c === chip));
    });
    exRow.appendChild(chip);
  });
  wrap.appendChild(exRow);

  // Same stepper ranges as the builder's boxing block editor (workout/builder.js).
  let rounds = 3, workSeconds = 120, restSeconds = 60;
  wrap.appendChild(elseStepperField_("Rounds", () => rounds, (v) => (rounds = v), 1, 1, 12, (v) => String(v)));
  wrap.appendChild(elseStepperField_("Work", () => workSeconds, (v) => (workSeconds = v), 15, 30, 300, workSecondsText_));
  wrap.appendChild(elseStepperField_("Rest", () => restSeconds, (v) => (restSeconds = v), 15, 15, 180, workSecondsText_));

  wrap.appendChild(elseFieldLabel_("Combo (optional, same every round)"));
  const comboInput = document.createElement("input");
  comboInput.type = "text";
  comboInput.className = "workout__else-text-input";
  comboInput.placeholder = "e.g. LRUR (blank = Freestyle)";
  wrap.appendChild(comboInput);
  const comboChipRow = document.createElement("div");
  comboChipRow.className = "workout__else-chip-row";
  BOXING_SESSION_COMBO_CHIPS_.forEach(([token, label]) => {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "workout__else-chip";
    chip.textContent = label;
    chip.addEventListener("click", () => {
      comboInput.value = comboInput.value + token;
    });
    comboChipRow.appendChild(chip);
  });
  wrap.appendChild(comboChipRow);

  const errorEl = document.createElement("p");
  errorEl.className = "workout__else-error";
  errorEl.hidden = true;
  wrap.appendChild(errorEl);

  const startBtn = document.createElement("button");
  startBtn.type = "button";
  startBtn.className = "workout__else-primary-btn";
  startBtn.textContent = "START";
  startBtn.addEventListener("click", function start() {
    if (!gym || !gymAsked) {
      gymAsked = true; // asked every time, with the usual one highlighted
      pickGym(start);
      return;
    }
    const combo = comboInput.value.trim();
    const exercise = {
      workoutName: "Boxing", name: exerciseName, sets: rounds, reps: "",
      order: 0, workoutOrder: NaN, note: "", workoutNote: "",
      superset: false, supersetRest: NaN,
      blockType: "Rounds", workSeconds, restSeconds,
      combos: combo ? [combo] : [], runBy: "Client", easierOption: false,
    };
    closeElseOverlay_();
    els.picker.hidden = true;
    els.backLink.href = "#";
    els.backLink.onclick = (event) => {
      event.preventDefault();
      showPicker(shared);
    };
    renderWorkout(shared, "Boxing", [exercise], { isCustom: true, gym });
  });
  wrap.appendChild(startBtn);

  const alreadyBtn = document.createElement("button");
  alreadyBtn.type = "button";
  alreadyBtn.className = "workout__else-secondary-btn";
  alreadyBtn.textContent = "I've already done it";
  alreadyBtn.addEventListener("click", async function already() {
    if (!gym || !gymAsked) {
      gymAsked = true;
      pickGym(already);
      return;
    }
    errorEl.hidden = true;
    alreadyBtn.disabled = true;
    alreadyBtn.textContent = "Saving…";
    const sets = [];
    for (let n = 1; n <= rounds; n++) {
      sets.push({ exercise: exerciseName, setNumber: n, weight: 0, reps: 0, duration: workSeconds, type: "round", gym });
    }
    const ok = await saveSimpleSession_(shared, "Boxing", sets, "");
    if (ok) {
      showBoxingDone_(exerciseName, rounds, workSeconds);
    } else {
      alreadyBtn.disabled = false;
      alreadyBtn.textContent = "I've already done it";
      errorEl.textContent = "Couldn't reach the server — saved on this phone. Try again when you have signal.";
      errorEl.hidden = false;
    }
  });
  wrap.appendChild(alreadyBtn);

  showElseOverlay_(wrap);
}

function showBoxingDone_(exerciseName, rounds, workSeconds) {
  const wrap = document.createElement("div");
  wrap.className = "workout__review workout__review-inner";

  const head = document.createElement("div");
  head.className = "workout__review-head";
  head.innerHTML =
    `<div class="workout__review-tick">${CHECK_CIRCLE_SVG}</div>` +
    `<p class="workout__review-title">Boxing done</p>` +
    `<p class="workout__review-sub">Nice work, ${libEscApp_(elseFirstName_())}.</p>`;
  wrap.appendChild(head);

  const tiles = document.createElement("div");
  tiles.className = "workout__review-tiles";
  const minutes = Math.round(((rounds * workSeconds) / 60) * 10) / 10;
  tiles.innerHTML = [["Rounds", String(rounds)], ["Minutes", String(minutes)]]
    .map(([lab, val]) => `<div class="workout__review-tile"><span class="workout__review-tile-label">${lab}</span><span class="workout__review-tile-value">${val}</span></div>`).join("");
  wrap.appendChild(tiles);

  const muscleSection = document.createElement("div");
  muscleSection.className = "workout__review-section";
  const muscleLabel = document.createElement("span");
  muscleLabel.className = "workout__review-section-label";
  muscleLabel.textContent = "Muscles Worked";
  const figsEl = document.createElement("div");
  const listEl = document.createElement("div");
  const sets = [];
  for (let n = 0; n < rounds; n++) sets.push({ exercise: exerciseName, type: "round" });
  renderMuscleReview_(figsEl, listEl, sets);
  muscleSection.append(muscleLabel, figsEl, listEl);
  wrap.appendChild(muscleSection);

  const backBtn = document.createElement("button");
  backBtn.type = "button";
  backBtn.className = "workout__review-save";
  backBtn.textContent = "Back to my card";
  backBtn.addEventListener("click", () => { window.location.href = homeHref(); });
  wrap.appendChild(backBtn);

  showElseOverlay_(wrap, { hideClose: true });
}

/**
 * Opens a workout by name: an assigned one, or one they made up today (its
 * sets are in the draft). From inside it, "back" returns to the list, so it's
 * easy to switch if they tapped the wrong one. False if there's no such thing.
 */
function openNamedWorkout_(shared, name) {
  const match = shared.workoutNames.find((n) => n.toLowerCase() === name.toLowerCase());
  let exercises = match ? shared.workoutGroups[match] : null;
  let opts;
  if (!match) {
    const draft = readDraft(draftKey(shared.clientSlug, name, shared.date));
    if (!draft || !draft.sets.length) return false;
    opts = { isCustom: true };
    exercises = [];
    // A boxing session of their own: put the round block back.
    if (draft.sets.every((s) => s.type === "round")) {
      exercises = [{
        workoutName: name, name: draft.sets[0].exercise, sets: Math.max(...draft.sets.map((s) => s.setNumber)), reps: "",
        order: 0, workoutOrder: NaN, note: "", workoutNote: "", superset: false, supersetRest: NaN,
        blockType: "Rounds", workSeconds: draft.sets[0].duration || 120, restSeconds: 60, combos: [], runBy: "Client", easierOption: false,
      }];
    }
  }
  els.picker.hidden = true;
  els.backLink.href = "#";
  els.backLink.onclick = (event) => {
    event.preventDefault();
    showPicker(shared);
    window.scrollTo(0, 0);
  };
  renderWorkout(shared, match || name, exercises, opts);
  window.scrollTo(0, 0);
  return true;
}

function showPicker(shared) {
  const { workoutGroups, workoutNames } = shared;
  sendFinishedInBackground_(shared.currentCtx);
  if (shared.currentCtx) shared.currentCtx.dead = true;
  shared.current = null;
  shared.currentCtx = null;
  els.status.hidden = true;
  els.list.hidden = true;
  els.review.hidden = true;
  els.done.hidden = true;
  stopWorkoutTimer();
  stopRestTimer();
  GymPicker.close();
  rememberOpenWorkout_(null);
  document.body.classList.remove("is-training");
  const oldHead = document.querySelector(".workout__head");
  if (oldHead) oldHead.remove();
  els.pageTag.textContent = coachMode ? "Coach" : "Workout";
  els.picker.hidden = false;
  els.pickerList.innerHTML = "";
  const pickerHint = els.picker.querySelector(".workout__picker-hint");
  if (pickerHint) {
    // A big heading when there are workouts to pick from; a plain sentence when there aren't (2026-11-24 restyle).
    pickerHint.textContent = workoutNames.length
      ? (coachMode ? "Which workout did they do?" : "Pick today's workout")
      : (coachMode ? "Nothing assigned yet — log something below." : "No workout assigned yet — check with Max, or log something below.");
    pickerHint.classList.toggle("workout__picker-hint--note", !workoutNames.length);
  }
  els.backLink.href = homeHref();
  els.backLink.onclick = null;

  const active = !coachMode && window.MaxShell ? MaxShell.activeWorkout(shared.clientSlug) : null;
  if (active) {
    const resume = document.createElement("button");
    resume.type = "button";
    resume.className = "workout__resume";
    resume.innerHTML = `<span class="workout__resume-text"><b></b><small></small></span><span>Resume</span>${MaxSvg("arrow-right", 20)}`;
    resume.querySelector("b").textContent = `${active.name} in progress`;
    resume.querySelector("small").textContent = `${active.sets} set${active.sets === 1 ? "" : "s"} logged, not finished yet`;
    resume.addEventListener("click", () => openNamedWorkout_(shared, active.name));
    els.pickerList.appendChild(resume);
  }

  // The workouts go in their own box, so "This week" below can rebuild just them when the week changes.
  const options = document.createElement("div");
  options.className = "workout__picker-options";
  els.pickerList.appendChild(options);
  appendPickerOptions_(shared, options);

  // "This week" (2026-12-21): an A/B client picks this week's A or B (and an A week's order) here, under their workouts;
  // the Today pill and the order above follow it straight away.
  if (!coachMode && shared.schedule && shared.schedule.ab && typeof WeekChoice !== "undefined") {
    const pick = WeekChoice.build({
      slug: shared.clientSlug,
      schedule: shared.schedule,
      apiUrl: APPS_SCRIPT_URL,
      onChange: () => {
        const names = WorkoutSchedule.scheduledOn(shared.schedule, sydneyDateStr());
        shared.todayWorkouts = new Set(shared.workoutNames.filter((n) => names.includes(n)));
        options.innerHTML = "";
        appendPickerOptions_(shared, options);
      },
    });
    if (pick) {
      pick.classList.add("workout__weekpick");
      pick.id = "thisWeek";
      els.pickerList.appendChild(pick);
      if (window.location.hash === "#thisWeek") requestAnimationFrame(() => pick.scrollIntoView({ block: "start" }));
    }
  }

  els.pickerList.appendChild(buildLogElseSection_(shared));
}

/** The assigned workouts as buttons, today's first with a Today pill. */
function appendPickerOptions_(shared, into) {
  const { workoutGroups, workoutNames } = shared;
  // Scheduled-for-today first (builder order kept inside each group).
  const today = shared.todayWorkouts || new Set();
  const pickerOrder = workoutNames.filter((n) => today.has(n)).concat(workoutNames.filter((n) => !today.has(n)));
  for (const name of pickerOrder) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "workout__picker-option";

    const label = document.createElement("span");
    label.className = "workout__picker-option-name";
    label.textContent = name;
    if (today.has(name) && !coachMode) {
      const pill = document.createElement("span");
      pill.className = "workout__picker-today";
      pill.textContent = "Today";
      label.appendChild(pill);
    }
    button.appendChild(label);

    const count = document.createElement("span");
    count.className = "workout__picker-option-count";
    const exerciseCount = workoutGroups[name].length;
    count.textContent = `${exerciseCount} exercise${exerciseCount === 1 ? "" : "s"}`;
    button.appendChild(count);
    const chev = document.createElement("span");
    chev.className = "workout__picker-chev";
    chev.setAttribute("aria-hidden", "true");
    chev.innerHTML = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6l6 6-6 6"/></svg>';
    button.appendChild(chev);

    button.addEventListener("click", () => openNamedWorkout_(shared, name));

    into.appendChild(button);
  }
}

async function init() {
  document.querySelectorAll("[data-icon]").forEach((el) => { el.innerHTML = MaxSvg(el.dataset.icon, el.classList.contains("workout__rest-icon") ? 30 : 22); });
  if (!memberId) {
    showStatus("Open this from your membership card.", true);
    return;
  }

  els.backLink.href = homeHref();
  els.historyLink.href = `calendar.html?id=${encodeURIComponent(memberId)}`;
  els.progressLink.href = `progress.html?id=${encodeURIComponent(memberId)}`;
  document.getElementById("libraryLink").href = `library.html?id=${encodeURIComponent(memberId)}`;
  const clientSlug = slugify(memberId);

  let workoutGroups;
  let workoutOrderByName;
  let workoutNotes;
  let setRows, setCol;
  let startingWeights;
  let exerciseNameOptions;
  let todaySchedule = { ab: false, anchor: "", workouts: [] }; // A/B weeks (2026-12-18)

  try {
    BodyWeight.load(); // for the "last at this gym" hint on the review screen; never waited for, never fails
    const [workout, sets, exerciseDefaults, , weekChoices] = await Promise.all([
      fetchWorkoutExercises(),
      fetchLoggedSets(clientSlug),
      fetchExercises(),
      GymPicker.load(), // never fails: no list still leaves Home, Park and Add my gym
      fetchWeekChoices(), // never fails: [] = no week picked (2026-12-21)
    ]);
    sharedExercises_ = sharedExerciseNames(exerciseDefaults);
    todaySchedule = WorkoutSchedule.fromRows(workout.rows, workout.col, clientSlug, weekChoices);

    const clientExercises = workout.rows
      .filter((r) => String(r[workout.col.client] || "").trim().toLowerCase() === clientSlug)
      .map((r) => ({
        workoutName: (workout.col.workoutName >= 0 ? r[workout.col.workoutName] : "") || "Today's Workout",
        name: (r[workout.col.exercise] || "").trim(),
        sets: parseSessions(r[workout.col.sets], 0),
        reps: (r[workout.col.reps] || "").trim(),
        order: parseSessions(r[workout.col.order], 0),
        workoutOrder: workout.col.workoutOrder >= 0 ? Number(r[workout.col.workoutOrder]) : NaN,
        note: workout.col.notes >= 0 ? String(r[workout.col.notes] || "").trim() : "",
        workoutNote: workout.col.workoutNotes >= 0 ? String(r[workout.col.workoutNotes] || "").trim() : "",
        days: workout.col.days >= 0 ? String(r[workout.col.days] || "").split(",").map((d) => d.trim()) : [],
        superset: workout.col.superset >= 0 && String(r[workout.col.superset] || "").trim().toUpperCase() === "Y",
        supersetRest: workout.col.supersetRest >= 0 ? Number(r[workout.col.supersetRest]) : NaN,
        dropSets: workout.col.dropSets >= 0 ? Number(r[workout.col.dropSets]) || 0 : 0,
        // Boxing rounds (2026-11-07): sets above IS the round count for one of these. A block is never a superset member, whatever its own Superset cell says.
        blockType: workout.col.blockType >= 0 ? String(r[workout.col.blockType] || "").trim() : "",
        workSeconds: workout.col.workSeconds >= 0 ? Number(r[workout.col.workSeconds]) || 120 : 120,
        restSeconds: workout.col.restSeconds >= 0 ? Number(r[workout.col.restSeconds]) || 60 : 60,
        combos: workout.col.combos >= 0 ? String(r[workout.col.combos] || "").split(" | ").map((c) => c.trim()).filter(Boolean) : [],
        runBy: workout.col.runBy >= 0 && String(r[workout.col.runBy] || "").trim() === "Coach" ? "Coach" : "Client",
        easierOption: workout.col.easierOption >= 0 && String(r[workout.col.easierOption] || "").trim().toUpperCase() === "Y",
      }))
      .filter((ex) => ex.name && ex.sets > 0);
    clientExercises.forEach((ex) => {
      if (ex.blockType === "Rounds") ex.superset = false; // a boxing block can never be a superset member
    });

    workoutGroups = {};
    workoutOrderByName = {};
    workoutNotes = {};
    for (const ex of clientExercises) {
      if (!workoutGroups[ex.workoutName]) workoutGroups[ex.workoutName] = [];
      workoutGroups[ex.workoutName].push(ex);
      if (ex.workoutNote && !workoutNotes[ex.workoutName]) workoutNotes[ex.workoutName] = ex.workoutNote;
      if (Number.isFinite(ex.workoutOrder) && workoutOrderByName[ex.workoutName] === undefined) {
        workoutOrderByName[ex.workoutName] = ex.workoutOrder;
      }
    }
    for (const name of Object.keys(workoutGroups)) {
      workoutGroups[name].sort((a, b) => a.order - b.order);
    }

    // Mix it up rows (2026-11-09) never feed "last time", the personal-best check or the "already logged" count: they have no weight, and an AMRAP row's Reps is rounds, not reps.
    setRows = sets.col.type >= 0
      ? sets.rows.filter((r) => { const t = String(r[sets.col.type] || "").trim().toLowerCase(); return t !== "interval" && t !== "amrap"; })
      : sets.rows;
    setCol = sets.col;

    startingWeights = {};
    exerciseNameOptions = [];
    equipmentByName_ = {};
    for (const row of exerciseDefaults.rows) {
      const rawName = (row[exerciseDefaults.col.name] || "").trim();
      if (!rawName) continue;
      exerciseNameOptions.push(rawName);
      // A blank cell must stay "no starting weight", not become a real 0 —
      // Number("") is 0 in JS, which Number.isFinite happily accepts.
      const rawWeight = (row[exerciseDefaults.col.startingWeight] || "").trim();
      const weight = rawWeight === "" ? NaN : Number(rawWeight);
      if (Number.isFinite(weight)) startingWeights[rawName.toLowerCase()] = weight;
      const equipment = exerciseDefaults.col.equipment >= 0 ? (row[exerciseDefaults.col.equipment] || "").trim().toLowerCase() : "";
      if (equipment) equipmentByName_[rawName.toLowerCase()] = equipment;
      if (exerciseDefaults.col.hideFromProgress >= 0 && String(row[exerciseDefaults.col.hideFromProgress] || "").trim().toUpperCase() === "Y") hiddenFromProgress_.add(rawName.toLowerCase());
    }
    // Shared resolver (card/muscle-map.js), not a plain exact-lowercase
    // lookup (2026-10-09 fix) — see workout/heatmap.js's header comment for
    // why: the old matching silently dropped most of what clients actually
    // logged, here too (this is what the review screen's muscle summary reads).
    exerciseIndex_ = buildExerciseIndex_(exerciseDefaults.rows, exerciseDefaults.col);
  } catch (err) {
    showStatus("Couldn't load your workout. Check your connection and reopen.", true);
    return;
  }

  // Send off anything from an earlier day that was saved but never sent.
  flushOldDrafts(sydneyDateStr());
  GymPicker.flush(); // and any gym added while offline

  // Infinity - Infinity is NaN, an invalid sort comparator result — a
  // large finite fallback keeps unordered workouts tied (and stable)
  // instead of relying on how a given engine happens to handle NaN here.
  const UNORDERED = Number.MAX_SAFE_INTEGER;
  const workoutNames = Object.keys(workoutGroups).sort(
    (a, b) => (workoutOrderByName[a] ?? UNORDERED) - (workoutOrderByName[b] ?? UNORDERED)
  );
  // Workouts the builder scheduled for today's weekday ("Days" column) go first in the picker with a Today pill (2026-11-24).
  // With A/B weeks (2026-12-18) today's workout depends on which week it is: WorkoutSchedule in sheet.js.
  // A week picked from the "This week" control (2026-12-21) is in todaySchedule.choices, so it counts here too.
  const todayScheduled = WorkoutSchedule.scheduledOn(todaySchedule, sydneyDateStr());
  const todayWorkouts = new Set(workoutNames.filter((n) => todayScheduled.includes(n)));
  // No early return for an empty list any more (2026-11-08) — "Log
  // something else" below still needs to show even with nothing assigned.

  // date = the day being logged (today unless changed); current/currentCtx =
  // whichever workout is open, so changing the date can reload it for the
  // new day; currentView = the client's remembered view, shared so switching
  // views or re-rendering for a new date doesn't reset it.
  const shared = {
    clientSlug, setRows, setCol, startingWeights, exerciseNameOptions, workoutNotes,
    workoutGroups, workoutNames, todayWorkouts, schedule: todaySchedule,
    date: sydneyDateStr(), current: null, currentCtx: null, currentView: readViewPref_(),
  };
  openShared_ = shared;
  if (coachMode) document.querySelector(".card__top").insertAdjacentElement("afterend", buildCoachBanner(coachClientName || memberId));
  // Their first name, for "Nice work, Sam." Never holds anything up.
  fetchSheet()
    .then(({ rows, col }) => {
      const mine = rows.find((r) => slugify(String(r[col.name] || "")) === clientSlug);
      if (mine) memberFirstName_ = String(mine[col.name]).trim().split(/\s+/)[0];
    })
    .catch(() => {});

  // Sent here for one particular workout (the check-in page's buttons): open
  // it straight away. The back arrow already points home, so it returns to
  // the check-in screen to pick a different one.
  if (presetWorkoutName) {
    if (coachMode) {
      // From check-in: the back arrow stays pointed at the check-in screen.
      const match = workoutNames.find((n) => n.toLowerCase() === presetWorkoutName.toLowerCase());
      if (match) {
        renderWorkout(shared, match, workoutGroups[match]);
        return;
      }
    } else {
      showPicker(shared); // so the list is there to go back to
      if (openNamedWorkout_(shared, new URLSearchParams(window.location.search).get("workout") || presetWorkoutName)) return;
    }
  }

  // Always the picker now (2026-11-08), even for a client with exactly one
  // assigned workout — "Log something else" lives there, and skipping
  // straight past it (the old single-workout shortcut) would hide it from
  // exactly the clients who only have one program.
  showPicker(shared);
}

// A refresh, or the phone dropping the page in the background: numbers typed but not ticked come back too.
let openShared_ = null;
window.addEventListener("pagehide", () => {
  if (openShared_ && openShared_.currentCtx && !openShared_.currentCtx.dead) {
    stashTyped_(openShared_.currentCtx);
    sendFinishedOnLeave_(openShared_.currentCtx);
  }
});

// The version number used to be printed at the bottom of the page; clients don't need it, so it's hidden (APP_VERSION stays for debugging).

init();
