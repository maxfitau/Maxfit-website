/*
 * Progress — the fourth tab (progress.html?id=<slug>). Same identity
 * resolution as the rest of the workout pages: ?id= in the URL, falling
 * back to whatever the card last remembered in localStorage.
 *
 * Everything on it is real: training volume, days trained and personal
 * records from Logged Sets; the strength chart per exercise; and, for someone
 * with Fuel on this phone, their weigh-ins, days on target and monthly goal.
 * A section with nothing to show stays hidden.
 *
 * Reads the full "Logged Sets" history for this client (same read-only CSV
 * fetch the calendar page already uses) and turns it into one strength
 * trend per exercise. This is a "look back at history" page like the
 * calendar, not the live logger — it's fine for it to read Logged Sets;
 * the live workout page (app.js) is the one that must never do that.
 *
 * Gyms (2026-12-10): free-weight and bodyweight exercises are one line, as
 * ever. Anything else is a different machine at each gym, so it gets a line
 * per gym and switching gyms never looks like going backwards.
 */
const MEMBER_ID_STORAGE_KEY = "maxfitMemberId"; // shared with card/app.js

const params = new URLSearchParams(window.location.search);
let memberId = params.get("id");
if (!memberId) {
  try {
    memberId = localStorage.getItem(MEMBER_ID_STORAGE_KEY);
  } catch (err) {
    // Ignore — memberId stays null, handled below.
  }
}

const els = {
  backLink: document.getElementById("backLink"),
  pickerRow: document.getElementById("pickerRow"),
  select: document.getElementById("exerciseSelect"),
  empty: document.getElementById("progressEmpty"),
  content: document.getElementById("progressContent"),
  metricLabel: document.getElementById("metricLabel"),
  headlineValue: document.getElementById("headlineValue"),
  headlineDelta: document.getElementById("headlineDelta"),
  chartWrap: document.getElementById("chartWrap"),
  singleHint: document.getElementById("singleHint"),
  note: document.getElementById("progressNote"),
  legend: document.getElementById("gymLegend"),
  others: document.getElementById("gymOthers"),
  status: document.getElementById("status"),
  tiles: document.getElementById("summaryTiles"),
  strengthPanel: document.getElementById("strengthPanel"),
  strengthEmpty: document.getElementById("strengthEmpty"),
};

const MONTH_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// These mirror the color tokens in card/styles.css :root — kept as literal
// hex here (rather than var()) because SVG presentation attributes aren't
// reliably themed via custom properties across older mobile Safari/Chrome.
// Update both places together if the palette ever changes.
const COLOR_RED = "#e00000";
const COLOR_DIM = "#999999";
const COLOR_GRID = "rgba(255,255,255,0.08)";
const COLOR_DOT_FILL = "#1c1c1c";
// One per gym on the same chart: red first, then white and grey, solid then dashed, so they differ by more than colour.
const GYM_LINE_STYLES = [
  { color: COLOR_RED, dash: "" },
  { color: "#ffffff", dash: "" },
  { color: COLOR_DIM, dash: "6 4" },
  { color: "#ffffff", dash: "2 3" },
  { color: COLOR_RED, dash: "6 4" },
];
const NO_GYM_LABEL = "Before gyms were saved";

function showStatus(message, isError) {
  els.status.textContent = message;
  els.status.hidden = false;
  els.status.classList.toggle("status--error", Boolean(isError));
}

function formatNum(n) {
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
}

/** "yyyy-M-d" or "yyyy-MM-dd", whatever the sheet has — normalized to "yyyy-M-d" (no leading zeros), same helper as calendar.js. */
function normalizeDateKey(raw) {
  const parts = String(raw || "").trim().split("-");
  if (parts.length !== 3) return null;
  const [y, m, d] = parts.map((p) => parseInt(p, 10));
  if (!y || !m || !d) return null;
  return `${y}-${m}-${d}`;
}

function dateKeyToDate_(dateKey) {
  const [y, m, d] = dateKey.split("-").map(Number);
  return new Date(y, m - 1, d);
}

function dateKeyCompare_(a, b) {
  return dateKeyToDate_(a) - dateKeyToDate_(b);
}

function formatAxisDate_(dateKey) {
  const [y, m, d] = dateKey.split("-").map(Number);
  return `${MONTH_SHORT[m - 1]} ${d}`;
}

/** Epley estimated 1-rep max — heavier weight for fewer reps, or the same weight for more reps, both push this up. */
function epley1RM(weight, reps) {
  return weight * (1 + reps / 30);
}

/**
 * Groups this client's logged sets into one strength trend per exercise.
 * Exercise identity matches by name only (trimmed, case-insensitive) —
 * the same rule the workout page's "last time" prefill uses — so an
 * exercise logged under two differently-named workouts is still one trend.
 * Each calendar day collapses to a single point: the best set logged that
 * day. For an exercise nobody has ever logged a weight for (bodyweight
 * moves saved as 0kg), the trend falls back to best reps that day instead
 * of a flat, meaningless "0kg" line.
 *
 * `shared` is the set of exercise names whose weights carry across gyms; any
 * other exercise also gets `gyms`: the same points split by where they were
 * done, with older rows (no gym saved) kept apart from every real gym.
 */
function buildSeries_(rows, col, clientSlug, shared) {
  const byExercise = new Map();

  for (const r of rows) {
    if (String(r[col.client] || "").trim().toLowerCase() !== clientSlug) continue;

    const exerciseRaw = (col.exercise >= 0 ? r[col.exercise] : "").trim();
    if (!exerciseRaw) continue;

    const dateKey = normalizeDateKey(col.date >= 0 ? r[col.date] : "");
    if (!dateKey) continue;

    // Timed work (Mix it up intervals, EMOM minutes, AMRAP rounds, boxing rounds) is never strength progress.
    const rowType = col.type >= 0 ? String(r[col.type] || "").trim().toLowerCase() : "";
    if (rowType === "interval" || rowType === "amrap" || rowType === "round" || rowType === "pads") continue;
    const weight = Number(col.weight >= 0 ? r[col.weight] : NaN);
    const reps = Number(col.reps >= 0 ? r[col.reps] : NaN);
    if (!Number.isFinite(weight) || !Number.isFinite(reps) || weight < 0 || reps <= 0) continue;

    const key = exerciseRaw.toLowerCase();
    if (!byExercise.has(key)) byExercise.set(key, { displayName: exerciseRaw, byDate: new Map() });
    const entry = byExercise.get(key);
    entry.displayName = exerciseRaw; // rows are roughly oldest-first, so the latest spelling/casing wins
    if (!entry.byDate.has(dateKey)) entry.byDate.set(dateKey, []);
    const gym = col.gym >= 0 ? String(r[col.gym] || "").trim() : "";
    entry.byDate.get(dateKey).push({ weight, reps, gym });
  }

  const exercises = [];
  for (const [key, entry] of byExercise) {
    const dates = [...entry.byDate.keys()].sort(dateKeyCompare_);
    const usesReps = dates.every((d) => entry.byDate.get(d).every((s) => s.weight === 0));
    const best = (sets) => (usesReps
      ? Math.max(...sets.map((s) => s.reps))
      : Math.max(...sets.map((s) => epley1RM(s.weight, s.reps))));
    const points = dates.map((dateKey) => ({ dateKey, value: best(entry.byDate.get(dateKey)) }));
    const exercise = { key, displayName: entry.displayName, usesReps, points };

    if (!shared.has(key)) {
      const byGym = new Map(); // gymKey -> { name, points }
      for (const dateKey of dates) {
        const today = new Map();
        for (const s of entry.byDate.get(dateKey)) {
          const k = gymKey(s.gym);
          if (!today.has(k)) today.set(k, { name: s.gym, sets: [] });
          today.get(k).sets.push(s);
        }
        for (const [k, day] of today) {
          if (!byGym.has(k)) byGym.set(k, { name: day.name, points: [] });
          byGym.get(k).name = day.name; // latest spelling
          byGym.get(k).points.push({ dateKey, value: best(day.sets) });
        }
      }
      exercise.gyms = Array.from(byGym, ([k, g]) => ({ known: k !== "", name: k ? g.name : NO_GYM_LABEL, points: g.points }))
        .sort((a, b) => dateKeyCompare_(b.points[b.points.length - 1].dateKey, a.points[a.points.length - 1].dateKey));
    }
    exercises.push(exercise);
  }

  // Whatever this client logged most recently comes first in the picker.
  exercises.sort((a, b) => dateKeyCompare_(b.points[b.points.length - 1].dateKey, a.points[a.points.length - 1].dateKey));
  return exercises;
}

/** Not net down since its first session (a single session can't be down). */
function holdingUp_(points) {
  return points.length < 2 || points[points.length - 1].value >= points[0].value;
}

/**
 * For a per-gym exercise: which gyms get a line, and which are listed under
 * the chart. A gym needs 2 sessions for a line. Older sessions with no gym
 * only get one while no real gym has enough yet. A gym that's net down is left
 * off, same rule as everything else on this page.
 */
function gymLines_(ex) {
  const known = ex.gyms.filter((g) => g.known);
  const older = ex.gyms.find((g) => !g.known) || null;
  let lines = known.filter((g) => g.points.length >= 2 && holdingUp_(g.points));
  if (!lines.length && older && older.points.length >= 2 && holdingUp_(older.points)) lines = [older];
  const listed = known.filter((g) => g.points.length < 2);
  if (older && lines.indexOf(older) < 0 && holdingUp_(older.points)) listed.push(older);
  return { lines, listed };
}

/** Whether there's anything to show for this exercise. */
function isShown_(ex) {
  if (!ex.gyms) return holdingUp_(ex.points);
  const { lines, listed } = gymLines_(ex);
  return lines.length > 0 || listed.length > 0;
}

/** Builds a small responsive line chart as an SVG string. Every value plugged in is a number this file computed itself (never raw sheet text), so building it as a template string is safe. series: one { points, color, dash } per line. */
function buildChartSvg_(series) {
  const W = 320;
  const H = 160;
  const padL = 30;
  const padR = 10;
  const padT = 14;
  const padB = 22;

  const values = series.flatMap((s) => s.points.map((p) => p.value));
  let min = Math.min(...values);
  let max = Math.max(...values);
  if (min === max) {
    min -= Math.max(1, Math.abs(min) * 0.1);
    max += Math.max(1, Math.abs(max) * 0.1);
  } else {
    const pad = (max - min) * 0.15;
    min -= pad;
    max += pad;
  }

  const innerW = W - padL - padR;
  const innerH = H - padT - padB;
  // One line: sessions evenly spaced. Several: placed by date, so gyms visited in different months line up truthfully.
  const dates = [...new Set(series.flatMap((s) => s.points.map((p) => p.dateKey)))].sort(dateKeyCompare_);
  const first = dateKeyToDate_(dates[0]);
  const span = dateKeyToDate_(dates[dates.length - 1]) - first;
  const xFor = (dateKey) => {
    if (dates.length < 2) return padL + innerW / 2;
    const along = series.length > 1 ? (dateKeyToDate_(dateKey) - first) / span : dates.indexOf(dateKey) / (dates.length - 1);
    return padL + along * innerW;
  };
  const yFor = (v) => padT + (1 - (v - min) / (max - min)) * innerH;

  const gridLines = [0, 0.5, 1]
    .map((f) => {
      const y = (padT + f * innerH).toFixed(1);
      return `<line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="${COLOR_GRID}" stroke-width="1" />`;
    })
    .join("");

  const yLabels = `<text x="0" y="${(padT + 8).toFixed(1)}" font-size="9" fill="${COLOR_DIM}" font-family="Barlow, sans-serif">${formatNum(max)}</text>` +
    `<text x="0" y="${(H - padB + 4).toFixed(1)}" font-size="9" fill="${COLOR_DIM}" font-family="Barlow, sans-serif">${formatNum(min)}</text>`;

  const drawn = series
    .map(({ points, color, dash }) => {
      const linePoints = points.map((p) => `${xFor(p.dateKey).toFixed(1)},${yFor(p.value).toFixed(1)}`).join(" ");
      const dots = points
        .map((p, i) => {
          const isLast = i === points.length - 1;
          return `<circle cx="${xFor(p.dateKey).toFixed(1)}" cy="${yFor(p.value).toFixed(1)}" r="${isLast ? 4.5 : 3}" fill="${isLast ? color : COLOR_DOT_FILL}" stroke="${color}" stroke-width="2" />`;
        })
        .join("");
      return `<polyline points="${linePoints}" fill="none" stroke="${color}" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round"${dash ? ` stroke-dasharray="${dash}"` : ""} />${dots}`;
    })
    .join("");

  const xLabelIdxs = dates.length === 1 ? [0] : [0, dates.length - 1];
  const xLabels = xLabelIdxs
    .map((i) => {
      const anchor = i === 0 ? "start" : "end";
      return `<text x="${xFor(dates[i]).toFixed(1)}" y="${H - 4}" font-size="9" fill="${COLOR_DIM}" font-family="Barlow, sans-serif" text-anchor="${anchor}">${formatAxisDate_(dates[i])}</text>`;
    })
    .join("");

  return `<svg viewBox="0 0 ${W} ${H}" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Strength trend over time">` +
    gridLines +
    drawn +
    yLabels +
    xLabels +
    `</svg>`;
}

/** The key under a per-gym chart, and the gyms that aren't on it. Gym names are typed by clients, so they only ever go in as text. */
function renderGyms_(ex, lines, listed) {
  const unit = ex.usesReps ? "reps" : "kg";
  const latest = (g) => `${formatNum(g.points[g.points.length - 1].value)} ${unit}`;
  const row = (g, swatch, detail) => {
    const li = document.createElement("li");
    li.className = "progress__gym";
    if (swatch) li.insertAdjacentHTML("beforeend", `<svg class="progress__gym-swatch" width="28" height="8" viewBox="0 0 28 8" aria-hidden="true"><line x1="1" y1="4" x2="27" y2="4" stroke="${swatch.color}" stroke-width="3"${swatch.dash ? ` stroke-dasharray="${swatch.dash}"` : ""} /></svg>`);
    const name = document.createElement("span");
    name.className = "progress__gym-name";
    name.textContent = g.name;
    const value = document.createElement("span");
    value.className = "progress__gym-value";
    value.textContent = detail;
    li.append(name, value);
    return li;
  };

  els.legend.replaceChildren(...lines.map((g, i) => row(g, GYM_LINE_STYLES[i % GYM_LINE_STYLES.length], latest(g))));
  els.legend.hidden = !lines.length;

  els.others.replaceChildren();
  els.others.hidden = !listed.length;
  if (!listed.length) return;
  const title = document.createElement("p");
  title.className = "progress__gym-title";
  title.textContent = lines.length ? "Not on the chart" : "Your gyms so far";
  const ul = document.createElement("ul");
  ul.className = "progress__gym-list";
  listed.forEach((g) => ul.appendChild(row(g, null, `${g.points.length} session${g.points.length === 1 ? "" : "s"} · ${latest(g)}`)));
  els.others.append(title, ul);
}

function renderExercise_(ex) {
  const unit = ex.usesReps ? "reps" : "kg";
  const metric = ex.usesReps ? "Best Reps" : "Est. 1-Rep Max";
  const perGym = Boolean(ex.gyms);
  const { lines, listed } = perGym ? gymLines_(ex) : { lines: [], listed: [] };
  // The headline follows the gym they were at most recently (of those on the chart).
  const main = perGym ? lines[0] || listed[0] : ex;
  els.metricLabel.textContent = perGym ? `${metric} · ${main.name}` : metric;
  if (perGym) renderGyms_(ex, lines, listed);
  else {
    els.legend.hidden = true;
    els.others.hidden = true;
  }

  const last = main.points[main.points.length - 1];
  els.headlineValue.textContent = `${formatNum(last.value)} ${unit}`;

  const isSingle = main.points.length < 2 || (perGym && !lines.length);
  els.chartWrap.hidden = isSingle;
  els.singleHint.hidden = !isSingle;
  els.headlineDelta.hidden = isSingle;

  if (!isSingle) {
    const first = main.points[0];
    const delta = last.value - first.value;
    els.headlineDelta.classList.toggle("progress__headline-delta--up", delta > 0);
    els.headlineDelta.classList.toggle("progress__headline-delta--down", delta < 0);
    if (delta === 0) {
      els.headlineDelta.textContent = `No change since ${formatAxisDate_(first.dateKey)}`;
    } else {
      const pct = first.value !== 0 ? Math.abs((delta / first.value) * 100) : 0;
      const sign = delta > 0 ? "+" : "-";
      els.headlineDelta.textContent = `${sign}${formatNum(Math.abs(delta))} ${unit} (${sign}${formatNum(pct)}%) since ${formatAxisDate_(first.dateKey)}`;
    }
    els.chartWrap.innerHTML = buildChartSvg_(perGym
      ? lines.map((g, i) => ({ points: g.points, ...GYM_LINE_STYLES[i % GYM_LINE_STYLES.length] }))
      : [{ points: ex.points, ...GYM_LINE_STYLES[0] }]);
  } else {
    // Clear the previous exercise's leftover chart/delta rather than just
    // hiding them — otherwise switching TO a single-session exercise still
    // leaves the old SVG and delta text sitting invisibly in the DOM.
    els.chartWrap.innerHTML = "";
    els.headlineDelta.textContent = "";
  }

  els.singleHint.textContent = perGym
    ? "Log this a couple of times at the same gym to start seeing a trend."
    : "Log a few more sessions with this exercise to start seeing a trend.";
  els.note.textContent = (ex.usesReps
    ? "Estimated from your best rep count each session for this bodyweight move — more reps means more strength."
    : "Estimated from your heaviest set each session — lifting more weight or more reps both count as getting stronger.") +
    (perGym ? " Machines differ from gym to gym, so each gym is tracked on its own." : "");
}

function populatePicker_(exercises) {
  els.select.innerHTML = "";
  for (const ex of exercises) {
    const opt = document.createElement("option");
    opt.value = ex.key;
    opt.textContent = ex.displayName;
    els.select.appendChild(opt);
  }
}

/**
 * From the Exercises tab: the names marked "Hide From Progress", and the ones
 * whose weights carry across gyms. Never blocks the page: no list means
 * nothing is hidden and every exercise is shown gym by gym.
 */
function exerciseInfo_() {
  return fetchExercises()
    .then((exercises) => {
      const { rows, col } = exercises;
      const hidden = new Set(col.hideFromProgress >= 0
        ? rows.filter((r) => String(r[col.hideFromProgress] || "").trim().toUpperCase() === "Y").map((r) => String(r[col.name] || "").trim().toLowerCase())
        : []);
      return { hidden, shared: sharedExerciseNames(exercises) };
    })
    .catch(() => ({ hidden: new Set(), shared: new Set() }));
}

// ---------------------------------------------------------------------------
// The whole-training view
// ---------------------------------------------------------------------------

const DAY_MS = 86400000;
let data_ = null; // { rows, col, slug, hidden, shared }
let rangeDays_ = 91;
let recordsAll_ = false;

const $id = (id) => document.getElementById(id);
const svgIcon = (name, size) => (typeof MaxSvg === "function" ? MaxSvg(name, size) : "");
const thousands = (n) => Math.round(n).toLocaleString("en-AU");
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const isoDay = (date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
const shortDay = (date) => `${date.getDate()} ${MONTH_SHORT[date.getMonth()]}`;

function todayDate_() {
  return dateKeyToDate_(normalizeDateKey(MacroCore.sydneyDate()));
}

function mondayOf_(date) {
  const d = new Date(date);
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  return d;
}

/** This client's rows as { date, exercise, kg, reps, type, gym }. */
function readSets_({ rows, col, slug }) {
  return rows
    .filter((r) => String(r[col.client] || "").trim().toLowerCase() === slug)
    .map((r) => {
      const key = normalizeDateKey(col.date >= 0 ? r[col.date] : "");
      if (!key) return null;
      return {
        date: dateKeyToDate_(key),
        exercise: String(r[col.exercise] || "").trim(),
        kg: Number(r[col.weight]) || 0,
        reps: Number(r[col.reps]) || 0,
        type: col.type >= 0 ? String(r[col.type] || "").trim().toLowerCase() : "",
        gym: col.gym >= 0 ? String(r[col.gym] || "").trim() : "",
      };
    })
    .filter(Boolean);
}

/** Kilos moved: ordinary lifting sets only, the same rule as the card's weekly recap. */
const volumeOf = (sets) => sets.reduce((t, s) => t + (s.type ? 0 : s.kg * s.reps), 0);
const daysOf = (sets) => new Set(sets.map((s) => s.date.getTime())).size;

/**
 * Every time a lift beat all earlier sessions (by estimated one-rep max), newest
 * first. A gym's own machine is compared within that gym only.
 */
function records_(sets) {
  const groups = new Map();
  for (const s of sets) {
    if (s.type || !(s.kg > 0) || !(s.reps > 0)) continue;
    const name = s.exercise.toLowerCase();
    if (data_.hidden.has(name)) continue;
    const perGym = !data_.shared.has(name);
    const key = perGym ? `${name}|${gymKey(s.gym)}` : name;
    if (!groups.has(key)) groups.set(key, new Map());
    const byDay = groups.get(key);
    const e = epley1RM(s.kg, s.reps);
    const t = s.date.getTime();
    if (!byDay.has(t) || e > byDay.get(t).e) byDay.set(t, { e, set: s, perGym });
  }
  const out = [];
  for (const byDay of groups.values()) {
    let best = 0;
    for (const t of [...byDay.keys()].sort((a, b) => a - b)) {
      const day = byDay.get(t);
      if (best && day.e > best + 0.01) out.push({ date: day.set.date, exercise: day.set.exercise, kg: day.set.kg, reps: day.set.reps, gym: day.perGym ? day.set.gym : "" });
      best = Math.max(best, day.e);
    }
  }
  return out.sort((a, b) => b.date - a.date);
}

/** Weeks for the shorter ranges, months for a year. The first and last may be part-periods. */
function buckets_(since, today) {
  const out = [];
  if (rangeDays_ > 100) {
    for (let d = new Date(since.getFullYear(), since.getMonth(), 1); d <= today; d = new Date(d.getFullYear(), d.getMonth() + 1, 1)) {
      out.push({ from: d, to: new Date(d.getFullYear(), d.getMonth() + 1, 0), label: MONTH_SHORT[d.getMonth()], name: `${MONTH_SHORT[d.getMonth()]} ${d.getFullYear()}` });
    }
  } else {
    for (let d = mondayOf_(since); d <= today; d = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 7)) {
      out.push({ from: d, to: new Date(d.getFullYear(), d.getMonth(), d.getDate() + 6), label: shortDay(d), name: `Week of ${shortDay(d)}` });
    }
  }
  return out;
}

/** A top-of-axis number that's easy to read: 1, 2, 2.5 or 5 times a power of ten. */
function niceMax_(value) {
  if (value <= 0) return 1;
  const p = Math.pow(10, Math.floor(Math.log10(value)));
  return [1, 2, 2.5, 5, 10].map((m) => m * p).find((m) => m >= value);
}

/** A bar chart from zero, with a labelled scale. Tapping a bar says what it is in the readout. */
function drawBars_(box, readout, items, format, max) {
  const top = max || niceMax_(Math.max(...items.map((i) => i.value)));
  const say = (i) => {
    readout.textContent = `${items[i].name}: ${format(items[i].value)}`;
    box.querySelectorAll(".progress__bar").forEach((b, n) => b.setAttribute("aria-pressed", String(n === i)));
  };
  const mid = Math.floor((items.length - 1) / 2);
  box.innerHTML = `
    <div class="progress__scale num" aria-hidden="true"><span>${thousands(top)}</span><span>${top % 2 ? "" : thousands(top / 2)}</span><span>0</span></div>
    <div class="progress__plot">
      <div class="progress__cols">${items.map((it, i) => `<button type="button" class="progress__bar" data-i="${i}" aria-label="${it.name}: ${format(it.value)}" aria-pressed="false"><span style="height:${((it.value / top) * 100).toFixed(1)}%"></span></button>`).join("")}</div>
      <div class="progress__xlabels" aria-hidden="true"><span>${items[0].label}</span>${items.length > 2 ? `<span>${items[mid].label}</span>` : ""}<span>${items.length > 1 ? items[items.length - 1].label : ""}</span></div>
    </div>`;
  box.onclick = (e) => {
    const bar = e.target.closest(".progress__bar");
    if (bar) say(Number(bar.dataset.i));
  };
  say(items.length - 1);
}

function renderTraining_(all, since, today) {
  const inRange = all.filter((s) => s.date >= since && s.date <= today);
  const before = all.filter((s) => s.date >= new Date(since.getTime() - rangeDays_ * DAY_MS) && s.date < since);
  const prs = records_(all).filter((r) => r.date >= since);
  const volume = volumeOf(inRange);
  const was = volumeOf(before);
  // Only compared when it's gone up (no shaming), and only when there's a whole earlier period to compare with.
  const up = was > 0 && volume > was && all.some((s) => s.date < new Date(since.getTime() - rangeDays_ * DAY_MS)) ? Math.round((volume / was - 1) * 100) : 0;
  const tile = (icon, label, value, note) => `<div class="panel stat"><span class="stat__label">${svgIcon(icon, 18)}${label}</span><span class="stat__value">${value}</span>${note || ""}</div>`;
  els.tiles.innerHTML =
    tile("calendar-check", "Days trained", daysOf(inRange)) +
    tile("dumbbell", "Volume", volume >= 10000 ? `${(volume / 1000).toFixed(volume >= 100000 ? 0 : 1)}<small>t</small>` : `${thousands(volume)}<small>kg</small>`, up ? `<span class="stat__note stat__note--up">\u25b2 +${up}%</span>` : "") +
    tile("trophy", "Records", prs.length);
  els.tiles.hidden = false;

  const buckets = buckets_(since, today).map((b) => {
    const sets = inRange.filter((s) => s.date >= b.from && s.date <= b.to);
    return { label: b.label, name: b.name, volume: volumeOf(sets), days: daysOf(sets) };
  });
  const anyVolume = buckets.some((b) => b.volume > 0);
  $id("volumePanel").hidden = !anyVolume;
  if (anyVolume) drawBars_($id("volumeChart"), $id("volumeReadout"), buckets.map((b) => ({ label: b.label, name: b.name, value: Math.round(b.volume) })), (v) => `${thousands(v)} kg`);
  const anyDays = buckets.some((b) => b.days > 0);
  $id("frequencyPanel").hidden = !anyDays;
  if (anyDays) drawBars_($id("frequencyChart"), $id("frequencyReadout"), buckets.map((b) => ({ label: b.label, name: b.name, value: b.days })), (v) => plural(v, "day"), rangeDays_ > 100 ? null : 7);

  const list = $id("recordsList");
  $id("recordsPanel").hidden = !prs.length;
  list.replaceChildren(...prs.slice(0, recordsAll_ ? 100 : 5).map((r) => {
    const li = document.createElement("li");
    li.innerHTML = `<span class="progress__record-icon">${svgIcon("trophy", 18)}</span><span class="progress__record-name"><b></b><small></small></span><span class="progress__record-value num"></span>`;
    li.querySelector("b").textContent = r.exercise;
    li.querySelector("small").textContent = [shortDay(r.date), r.gym].filter(Boolean).join(" · ");
    li.querySelector(".progress__record-value").textContent = `${formatNum(r.kg)} kg × ${r.reps}`;
    return li;
  }));
  const more = $id("recordsMore");
  more.hidden = prs.length <= 5;
  more.textContent = recordsAll_ ? "Show fewer" : `Show all ${prs.length}`;
}

/** The per-exercise strength chart, for the chosen range. */
function renderStrength_(since) {
  const { rows, col, slug, hidden, shared } = data_;
  const recent = rows.filter((r) => {
    const key = normalizeDateKey(col.date >= 0 ? r[col.date] : "");
    return key && dateKeyToDate_(key) >= since;
  });
  // Exercises Max marked "Leave out of Strength Progress" in the builder (weights not comparable session to session).
  const exercises = buildSeries_(recent, col, slug, shared).filter((ex) => !hidden.has(ex.key));
  // Max's call: a lift that's net down since its first session in view just doesn't show, rather than surfacing a decrease.
  const visible = exercises.filter(isShown_);

  els.strengthPanel.hidden = false;
  els.pickerRow.hidden = !visible.length;
  els.content.hidden = !visible.length;
  els.strengthEmpty.hidden = visible.length > 0;
  if (!visible.length) {
    els.strengthEmpty.textContent = exercises.length
      ? "Nothing trending up right now — once a lift ticks back up, it'll show here."
      : "Nothing to chart in this period. Try a longer range.";
    return;
  }
  const byKey = new Map(visible.map((ex) => [ex.key, ex]));
  // Opens on the most recent weighted lift (a bodyweight hold makes a dull first chart).
  const keep = byKey.has(els.select.value) ? els.select.value : (visible.find((ex) => !ex.usesReps) || visible[0]).key;
  populatePicker_(visible);
  els.select.value = keep;
  renderExercise_(byKey.get(keep));
  els.select.onchange = () => {
    const ex = byKey.get(els.select.value);
    if (ex) renderExercise_(ex);
  };
}

function renderRange_() {
  const today = todayDate_();
  const since = new Date(today.getFullYear(), today.getMonth(), today.getDate() - rangeDays_ + 1);
  renderTraining_(readSets_(data_), since, today);
  renderStrength_(since);
  renderWeight_(since);
}

// ---------------------------------------------------------------------------
// From Fuel: bodyweight, days on target, the monthly goal. Only on a phone
// that holds this person's Fuel link; never worked out here, only shown.
// ---------------------------------------------------------------------------

let fuel_ = null; // the "progress" reply

let weightSince_ = new Date(0);
let weightGym_ = "all"; // "all", or one gym's key (gymKey)

/**
 * Bodyweight, one scale at a time (workout/weighin.js). Each gym's scale reads a
 * little differently, so readings are never blended into one line: "All gyms"
 * draws one line per gym, styled like the strength chart, and a gym's own view
 * compares like with like. Needs the Fuel link on this phone (readings are kept
 * privately there); without it nothing is shown or invented.
 */
function renderWeight_(since) {
  weightSince_ = since;
  if (!BodyWeight.linked()) {
    $id("weightPanel").hidden = true;
    return;
  }
  paintWeight_();
  BodyWeight.load().then(paintWeight_);
}

function paintWeight_() {
  const panel = $id("weightPanel");
  if (!BodyWeight.available()) {
    panel.hidden = true;
    return;
  }
  const everything = BodyWeight.readings().filter((r) => r.kg > 0);
  const inRange = everything.filter((r) => dateKeyToDate_(normalizeDateKey(r.date)) >= weightSince_);
  panel.hidden = !inRange.length;
  if (!inRange.length) return;

  // Gyms, most recently weighed first; a gym keeps its line style whichever range or view is on.
  const gyms = [];
  everything.slice().reverse().forEach((r) => {
    if (!gyms.some((g) => gymKey(g) === gymKey(r.gym))) gyms.push(r.gym);
  });
  const styleOf = (gym) => GYM_LINE_STYLES[gyms.findIndex((g) => gymKey(g) === gymKey(gym)) % GYM_LINE_STYLES.length];
  const inView = inRange.filter((r) => weightGym_ === "all" || gymKey(r.gym) === weightGym_);
  if (!inView.length) {
    weightGym_ = "all";
    paintWeight_();
    return;
  }
  const shownGyms = gyms.filter((g) => inView.some((r) => gymKey(r.gym) === gymKey(g)));

  panel.replaceChildren();
  const h = document.createElement("h2");
  h.textContent = "Bodyweight";
  panel.appendChild(h);

  if (gyms.length > 1) {
    const chips = document.createElement("div");
    chips.className = "bw-chips";
    const chip = (text, key) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "bw-chip" + (weightGym_ === key ? " is-on" : "");
      b.textContent = text;
      b.setAttribute("aria-pressed", String(weightGym_ === key));
      b.addEventListener("click", () => {
        weightGym_ = key;
        paintWeight_();
      });
      return b;
    };
    chips.appendChild(chip("All gyms", "all"));
    gyms.forEach((g) => chips.appendChild(chip(BodyWeight.label(g), gymKey(g))));
    panel.appendChild(chips);
  }

  // The latest reading in this view, and which scale it was on.
  const latest = inView[inView.length - 1];
  const sameScale = inView.filter((r) => gymKey(r.gym) === gymKey(latest.gym));
  const first = sameScale[0];
  const change = Math.round((latest.kg - first.kg) * 10) / 10;
  const big = document.createElement("p");
  big.className = "progress__big num";
  big.innerHTML = `${latest.kg.toFixed(1)} <small>kg</small>`;
  const readout = document.createElement("p");
  readout.className = "progress__readout";
  const bits = [`${gyms.length > 1 ? "Latest, at " + BodyWeight.label(latest.gym) + ", " : "Last weighed "}${BodyWeight.dayText(latest.date)}`];
  if (sameScale.length > 1 && change !== 0) bits.push(`${change > 0 ? "+" : "−"}${formatNum(Math.abs(change))} kg on this scale since ${BodyWeight.dayText(first.date)}`);
  readout.textContent = bits.join(" · ");
  panel.append(big, readout);

  if (inView.length > 1) {
    const wrap = document.createElement("div");
    wrap.className = "progress__chart-wrap";
    const series = shownGyms.map((g) => ({
      points: inView.filter((r) => gymKey(r.gym) === gymKey(g)).map((r) => ({ dateKey: normalizeDateKey(r.date), value: r.kg })),
      ...styleOf(g),
    }));
    wrap.innerHTML = buildChartSvg_(series).replace("Strength trend over time", "Bodyweight over time");
    panel.appendChild(wrap);
  }

  if (shownGyms.length > 1) {
    const legend = document.createElement("ul");
    legend.className = "bw-legend";
    shownGyms.forEach((g) => {
      const mine = inView.filter((r) => gymKey(r.gym) === gymKey(g));
      const last = mine[mine.length - 1];
      const st = styleOf(g);
      const li = document.createElement("li");
      li.innerHTML = `<svg viewBox="0 0 28 10" aria-hidden="true"><line x1="1" y1="5" x2="27" y2="5" stroke="${st.color}" stroke-width="3" stroke-linecap="round"${st.dash ? ` stroke-dasharray="${st.dash}"` : ""} /></svg>`;
      const name = document.createElement("span");
      name.textContent = BodyWeight.label(g);
      const small = document.createElement("small");
      small.textContent = `${BodyWeight.fmt(last.kg)} kg · ${mine.length} reading${mine.length === 1 ? "" : "s"}`;
      li.append(name, small);
      legend.appendChild(li);
    });
    panel.appendChild(legend);
    const note = document.createElement("p");
    note.className = "bw-note";
    note.textContent = "Each line is one gym's scale. Scales read a little differently, so compare readings on the same line.";
    panel.appendChild(note);
  }

  const list = document.createElement("div");
  list.className = "bw-list";
  inView
    .slice()
    .reverse()
    .forEach((r) => list.appendChild(BodyWeight.rowEl(r, { onChange: paintWeight_ })));
  panel.appendChild(list);
}

function renderNutrition_() {
  const panel = $id("nutritionPanel");
  const days = fuel_ ? fuel_.days || [] : [];
  const logged = days.filter((d) => d.kcal > 0);
  panel.hidden = !logged.length;
  if (!logged.length) return;
  const green = days.filter((d) => d.green).length;
  panel.innerHTML = `<h2>Nutrition</h2>
    <p class="progress__big num">${green} <small>of the last 14 days on target</small></p>
    <div class="progress__dots" role="img" aria-label="${green} of the last 14 days on target, ${logged.length} days logged">
      ${days.map((d) => `<span class="${d.green ? "is-green" : d.kcal > 0 ? "is-logged" : ""}" title="${d.date}"></span>`).join("")}
    </div>
    <ul class="progress__key"><li class="is-green">On target</li><li class="is-logged">Logged</li><li>Not logged</li></ul>
    <p class="progress__note">On target means protein at least 90% of yours and calories within 10%.</p>`;
}

function renderGoal_(reply, sets) {
  const panel = $id("goalPanel");
  const goal = reply && reply.goal;
  const today = MacroCore.sydneyDate();
  if (!goal || goal.locked || goal.end_date < today) return;
  const fuel = reply.fuel || {};
  const p = MacroCore.goalProgress(goal, {
    sets: sets.filter((s) => !s.type).map((s) => ({ date: isoDay(s.date), exercise: s.exercise, kg: s.kg, reps: s.reps })),
    weights: fuel.weights || [],
    kcal: fuel.kcal || null,
    greenWeeks: fuel.greenWeeks || [],
  }, today);
  panel.innerHTML = `<h2>This month's goal</h2><p class="progress__goal"></p>
    <span class="bar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${p.pct}"><span style="width:${p.pct}%"></span></span>
    <p class="progress__readout"></p>`;
  panel.querySelector(".progress__goal").textContent = MacroCore.goalTitle(goal);
  panel.querySelector(".progress__readout").textContent = [p.short, p.statusText].filter(Boolean).join(" · ");
  panel.hidden = false;
}

function loadFuel_() {
  if (typeof MacroApi === "undefined" || !MacroApi.configured()) return;
  const sets = readSets_(data_);
  MacroApi.call("goal", { id: data_.slug }).then((reply) => renderGoal_(reply, sets)).catch(() => {});
  const who = MacroApi.identity();
  if (!who.id || !who.k || slugify(who.id) !== data_.slug) return;
  MacroApi.call("progress")
    .then((reply) => {
      fuel_ = reply.progress;
      renderRange_();
      renderNutrition_();
    })
    .catch(() => {});
}

async function init() {
  document.querySelectorAll("[data-icon]").forEach((el) => { el.innerHTML = svgIcon(el.dataset.icon, 20); });
  if (!memberId) {
    showStatus("Open this from your membership card.", true);
    return;
  }

  const clientSlug = slugify(memberId);
  const qs = `?id=${encodeURIComponent(memberId)}`;
  els.backLink.href = `calendar.html${qs}`;
  $id("historyLink").href = `calendar.html${qs}`;
  $id("musclesLink").href = `library.html${qs}`;
  $id("startLink").href = `./${qs}`;
  $id("progress").classList.add("is-loading");

  try {
    const [{ rows, col }, { hidden, shared }] = await Promise.all([fetchLoggedSets(clientSlug), exerciseInfo_()]);
    data_ = { rows, col, slug: clientSlug, hidden, shared };
  } catch (err) {
    showStatus("Couldn't load your workout history. Check your connection and reopen.", true);
    return;
  } finally {
    $id("progress").classList.remove("is-loading");
  }

  const range = document.querySelector(".progress__range");
  range.addEventListener("click", (e) => {
    const b = e.target.closest("[data-days]");
    if (!b) return;
    rangeDays_ = Number(b.dataset.days);
    range.querySelectorAll("button").forEach((x) => x.setAttribute("aria-pressed", String(x === b)));
    renderRange_();
  });
  $id("recordsMore").addEventListener("click", () => {
    recordsAll_ = !recordsAll_;
    renderRange_();
  });

  if (!readSets_(data_).length) {
    els.empty.hidden = false;
    range.hidden = true;
  } else {
    renderRange_();
  }
  loadFuel_();
}

init();
