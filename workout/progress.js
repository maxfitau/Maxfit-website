/*
 * Strength progress — opened from the workout history calendar
 * (workout/calendar.html -> progress.html?id=<slug>). Same identity
 * resolution as the rest of the workout pages: ?id= in the URL, falling
 * back to whatever the card last remembered in localStorage.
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

async function init() {
  if (!memberId) {
    showStatus("Open this from your membership card.", true);
    return;
  }

  const clientSlug = slugify(memberId);
  els.backLink.href = `calendar.html?id=${encodeURIComponent(memberId)}`;

  let exercises;
  try {
    const [{ rows, col }, { hidden, shared }] = await Promise.all([fetchLoggedSets(clientSlug), exerciseInfo_()]);
    // Exercises Max marked "Leave out of Strength Progress" in the builder (weights not comparable session to session).
    exercises = buildSeries_(rows, col, clientSlug, shared).filter((ex) => !hidden.has(ex.key));
  } catch (err) {
    showStatus("Couldn't load your workout history. Check your connection and reopen.", true);
    return;
  }

  if (!exercises.length) {
    els.empty.hidden = false;
    return;
  }

  // Max's call: a lift that's net down since its first logged session (same
  // comparison as the headline "-X kg since ..." delta) just doesn't show
  // here at all, rather than surfacing a decrease. A single-session exercise
  // has no earlier point to compare against, so it's never "decreased" —
  // it stays. Matches the site's existing no-shaming rule (CLAUDE.md).
  const visible = exercises.filter(isShown_);

  if (!visible.length) {
    els.empty.hidden = false;
    els.empty.querySelector(".progress__empty-text").textContent =
      "Nothing trending up right now — once a lift ticks back up, it'll show here.";
    return;
  }

  const exercisesByKey = new Map(visible.map((ex) => [ex.key, ex]));
  populatePicker_(visible);
  els.pickerRow.hidden = false;
  els.select.value = visible[0].key;
  els.content.hidden = false;
  renderExercise_(visible[0]);

  els.select.addEventListener("change", () => {
    const ex = exercisesByKey.get(els.select.value);
    if (ex) renderExercise_(ex);
  });
}

init();
