/**
 * MaxFit check-in — Apps Script Web App.
 *
 * Bound to the "Sessions Remaining" / attendance-log spreadsheet (open it
 * from Extensions > Apps Script to paste this in). Deployed as a Web App
 * with "Anyone" access so the static checkin.html page can POST to it with
 * no login — this script runs under the sheet owner's own Apps Script
 * authorization, so no credentials ever need to live in client-side code.
 *
 * Sheets are looked up by gid (sheetId), not by tab name, so renaming a tab
 * in the Sheets UI doesn't break this.
 */

const SESSIONS_SHEET_GID = 1169726169; // "Sessions Remaining"
const ATTENDANCE_SHEET_GID = 902061668; // attendance log
const LEADS_SHEET_GID = 846176456; // "Leads"
const TIMEZONE = "Australia/Sydney";

// Workout builder/logger tabs — looked up by NAME rather than gid, unlike
// everything above. They don't exist until setupWorkoutSheets() creates
// them (see below), so there's no gid to hardcode ahead of time the way the
// other tabs do — and since nothing else in the sheet references these by
// gid either, a name lookup is fine here specifically.
const EXERCISES_SHEET_NAME = "Exercises";
const WORKOUT_EXERCISES_SHEET_NAME = "Workout Exercises";
const LOGGED_SETS_SHEET_NAME = "Logged Sets";

// Family grocery list — same by-name lookup as the workout tabs above, for
// the same reason (setupGrocerySheet() creates it, so there's no gid yet).
const GROCERY_SHEET_NAME = "Grocery Items";
const GYMS_SHEET_NAME = "Gyms";
// Old Names (2026-12-13): earlier spellings of this gym, comma separated, so a phone still holding the old name lands on the new one.
const GYMS_HEADER_ = ["On", "Gym", "Suburb", "Added By", "Added", "Old Names"];
const GYM_ALWAYS_ = ["Home", "Park / outdoors"]; // always offered by the app; never rows on the tab

// Changes whenever this file does, and is shown when you open the deployed
// URL in a browser (see doGet) — the quick way to tell whether a redeploy
// actually took, instead of guessing from behaviour.
const BACKEND_VERSION = "2026-12-30t"; // "t": stage 2, the fast copy of Sessions Remaining for the pages (Sheets stays the record)

function getSheetByGid_(gid) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = ss.getSheets().find((s) => s.getSheetId() === gid);
  if (!sheet) throw new Error("Sheet with gid " + gid + " not found");
  return sheet;
}

/** Case/whitespace-insensitive header lookup, 0-indexed — mirrors card/sheet.js's findColumn(). */
function findColumn_(header, name) {
  const target = name.toLowerCase();
  for (let i = 0; i < header.length; i++) {
    if (String(header[i]).trim().toLowerCase() === target) return i;
  }
  return -1;
}

function jsonResponse_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

/**
 * One-time helper — run manually from the Apps Script editor (pick this
 * function in the toolbar dropdown, then Run) to backfill a unique,
 * unguessable Check-in Token into every existing row that doesn't have one.
 * Safe to re-run any time a new member is added — it only fills blanks,
 * never overwrites an existing token.
 */
function backfillTokens() {
  const sheet = getSheetByGid_(SESSIONS_SHEET_GID);
  const data = sheet.getDataRange().getValues();
  const header = data[0];
  const nameCol = findColumn_(header, "Name");
  const tokenCol = findColumn_(header, "Check-in Token");

  if (tokenCol < 0) {
    throw new Error('Add a "Check-in Token" column to the sheet first, then run this again.');
  }

  let filled = 0;
  for (let row = 1; row < data.length; row++) {
    if (!data[row][nameCol]) continue; // skip blank rows
    if (data[row][tokenCol]) continue; // already has a token

    sheet.getRange(row + 1, tokenCol + 1).setValue(Utilities.getUuid());
    filled++;
  }
  Logger.log("Backfilled " + filled + " token(s).");
}

/**
 * One-time helper — run manually from the Apps Script editor (pick this
 * function in the toolbar dropdown, then Run) to create the three tabs the
 * workout builder/logger needs, headers already in place. Safe to re-run —
 * it only creates a tab if one by that exact name doesn't already exist yet.
 */
function setupWorkoutSheets() {
  getOrCreateSheetByName_(EXERCISES_SHEET_NAME, ["Name", "Movement", "Body Part", "Default Starting Weight (kg)"]);
  getOrCreateSheetByName_(WORKOUT_EXERCISES_SHEET_NAME, ["Client", "Workout Name", "Order", "Exercise", "Target Sets", "Target Reps", "Days", "Workout Order", "Exercise Notes", "Workout Notes", "Superset", "Superset Rest", "Block Type", "Work Seconds", "Rest Seconds", "Combos", "Run By", "Easier Option", "Drop Sets", "Days B", "Week A Start", "Days A2", "Move Abs"]);
  getOrCreateSheetByName_(LOGGED_SETS_SHEET_NAME, ["Client", "Workout Name", "Exercise", "Set Number", "Weight (kg)", "Reps", "Date", "Timestamp", "Notes", "Duration (s)", "Type", "Distance (km)", "Gym"]);
  Logger.log("Workout sheets ready.");
}

/**
 * One-time helper — run manually from the Apps Script editor. Adds the
 * "Days" column to an existing Workout Exercises tab that was created
 * before that column existed (setupWorkoutSheets only creates a tab if it's
 * missing entirely, it never adds columns to one that's already there).
 * Safe to re-run — does nothing if the column already exists.
 */
function addDaysColumnToWorkoutExercises() {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(WORKOUT_EXERCISES_SHEET_NAME);
  if (!sheet) {
    Logger.log("No Workout Exercises tab yet — run setupWorkoutSheets first.");
    return;
  }
  const lastCol = sheet.getLastColumn();
  const header = sheet.getRange(1, 1, 1, lastCol).getValues()[0];
  if (findColumn_(header, "Days") >= 0) {
    Logger.log("Days column already exists.");
    return;
  }
  sheet.getRange(1, lastCol + 1).setValue("Days");
  Logger.log("Added Days column.");
}

/**
 * One-time helper — run manually from the Apps Script editor. Adds the
 * "Workout Order" column an existing Workout Exercises tab predates —
 * lets the client card / builder chips show workouts in whatever order
 * you've dragged them into, instead of an arbitrary sheet order. Safe to
 * re-run.
 */
function addWorkoutOrderColumnToWorkoutExercises() {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(WORKOUT_EXERCISES_SHEET_NAME);
  if (!sheet) {
    Logger.log("No Workout Exercises tab yet — run setupWorkoutSheets first.");
    return;
  }
  const lastCol = sheet.getLastColumn();
  const header = sheet.getRange(1, 1, 1, lastCol).getValues()[0];
  if (findColumn_(header, "Workout Order") >= 0) {
    Logger.log("Workout Order column already exists.");
    return;
  }
  sheet.getRange(1, lastCol + 1).setValue("Workout Order");
  Logger.log("Added Workout Order column.");
}

/**
 * One-time helper — run manually from the Apps Script editor. Adds the
 * "Notes" column to an existing Logged Sets tab that predates it, same
 * reasoning as addDaysColumnToWorkoutExercises above. Safe to re-run.
 */
function addNotesColumnToLoggedSets() {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(LOGGED_SETS_SHEET_NAME);
  if (!sheet) {
    Logger.log("No Logged Sets tab yet — run setupWorkoutSheets first.");
    return;
  }
  const lastCol = sheet.getLastColumn();
  const header = sheet.getRange(1, 1, 1, lastCol).getValues()[0];
  if (findColumn_(header, "Notes") >= 0) {
    Logger.log("Notes column already exists.");
    return;
  }
  sheet.getRange(1, lastCol + 1).setValue("Notes");
  Logger.log("Added Notes column.");
}

/**
 * One-time helper — run manually from the Apps Script editor. Adds the
 * "Movement" and "Body Part" columns to an existing Exercises tab that
 * predates them (the exercise picker's three steps — movement, then body
 * part, then the exercise itself — read these two columns; a row with
 * either blank falls back to "Other" in the picker). Safe to re-run.
 */
function addCategoryColumnsToExercises() {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(EXERCISES_SHEET_NAME);
  if (!sheet) {
    Logger.log("No Exercises tab yet — run setupWorkoutSheets first.");
    return;
  }
  ensureExerciseColumns_(sheet);
  Logger.log("Movement and Body Part columns ready.");
}

// [name, movement, body part] — a starting library for the exercise picker,
// covering common gym equipment. Add more any time straight in the sheet,
// or with "+ Add your own" in the picker itself; this seed never overwrites
// those.
const EXERCISE_SEED_ = [
  ["Barbell Bench Press", "Push", "Chest"],
  ["Incline Dumbbell Press", "Push", "Chest"],
  ["Dumbbell Bench Press", "Push", "Chest"],
  ["Push-Up", "Push", "Chest"],
  ["Cable Chest Fly", "Push", "Chest"],
  ["Overhead Press", "Push", "Shoulders"],
  ["Dumbbell Shoulder Press", "Push", "Shoulders"],
  ["Arnold Press", "Push", "Shoulders"],
  ["Lateral Raise", "Push", "Shoulders"],
  ["Front Raise", "Push", "Shoulders"],
  ["Tricep Pushdown", "Push", "Triceps"],
  ["Overhead Tricep Extension", "Push", "Triceps"],
  ["Close-Grip Bench Press", "Push", "Triceps"],
  ["Dips", "Push", "Triceps"],
  ["Lat Pulldown", "Pull", "Back"],
  ["Barbell Row", "Pull", "Back"],
  ["Seated Cable Row", "Pull", "Back"],
  ["Pull-Up", "Pull", "Back"],
  ["Single-Arm Dumbbell Row", "Pull", "Back"],
  ["Deadlift", "Pull", "Back"],
  ["Barbell Curl", "Pull", "Biceps"],
  ["Dumbbell Curl", "Pull", "Biceps"],
  ["Hammer Curl", "Pull", "Biceps"],
  ["Cable Curl", "Pull", "Biceps"],
  ["Barbell Squat", "Legs", "Quads"],
  ["Leg Press", "Legs", "Quads"],
  ["Leg Extension", "Legs", "Quads"],
  ["Walking Lunge", "Legs", "Quads"],
  ["Goblet Squat", "Legs", "Quads"],
  ["Romanian Deadlift", "Legs", "Hamstrings"],
  ["Leg Curl", "Legs", "Hamstrings"],
  ["Good Morning", "Legs", "Hamstrings"],
  ["Hip Thrust", "Legs", "Glutes"],
  ["Glute Bridge", "Legs", "Glutes"],
  ["Cable Kickback", "Legs", "Glutes"],
  ["Standing Calf Raise", "Legs", "Calves"],
  ["Seated Calf Raise", "Legs", "Calves"],
  ["Plank", "Core", "Abs"],
  ["Cable Crunch", "Core", "Abs"],
  ["Hanging Leg Raise", "Core", "Abs"],
  ["Sit-Up", "Core", "Abs"],
  ["Russian Twist", "Core", "Obliques"],
  ["Side Plank", "Core", "Obliques"],
  ["Woodchopper", "Core", "Obliques"],
  ["Back Extension", "Core", "Lower Back"],
  ["Superman", "Core", "Lower Back"],
];

/**
 * One-time helper — run manually from the Apps Script editor, after
 * addCategoryColumnsToExercises. Fills the Exercises tab with a starting
 * library (EXERCISE_SEED_ above) so the picker has something in it from day
 * one. Safe to re-run: skips any name already on the sheet (case-insensitive),
 * so it only ever fills in what's missing and never touches a row you've
 * since edited.
 */
function seedExercises() {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(EXERCISES_SHEET_NAME);
  if (!sheet) {
    Logger.log("No Exercises tab yet — run setupWorkoutSheets first.");
    return;
  }
  const header = ensureExerciseColumns_(sheet);
  const col = {
    name: findColumn_(header, "Name"),
    movement: findColumn_(header, "Movement"),
    bodyPart: findColumn_(header, "Body Part"),
  };

  const lastRow = sheet.getLastRow();
  const existingNames = new Set();
  if (lastRow >= 2) {
    const existing = sheet.getRange(2, 1, lastRow - 1, header.length).getDisplayValues();
    for (const row of existing) {
      const n = String(row[col.name] || "").trim().toLowerCase();
      if (n) existingNames.add(n);
    }
  }

  const newRows = EXERCISE_SEED_
    .filter(([name]) => !existingNames.has(name.toLowerCase()))
    .map(([name, movement, bodyPart]) => {
      const row = new Array(header.length).fill("");
      row[col.name] = name;
      row[col.movement] = movement;
      row[col.bodyPart] = bodyPart;
      return row;
    });

  if (newRows.length) {
    sheet.getRange(sheet.getLastRow() + 1, 1, newRows.length, header.length).setValues(newRows);
  }
  Logger.log("Added " + newRows.length + " exercise(s); " + (EXERCISE_SEED_.length - newRows.length) + " already there.");
}

/**
 * category (from EXERCISE_MUSCLE_DATA_ below) + its primary muscle keys ->
 * the existing picker buckets (MOVEMENTS/BODY_PARTS_BY_MOVEMENT in
 * exercise-picker.js, which this mirrors — keep the two in step). Most
 * categories map straight across; "Shoulders & Traps" and "Hamstrings &
 * Glutes" each cover two picker body parts, split by whichever muscle is
 * actually primary for that exercise. Only used for a name that ISN'T
 * already on the sheet — see seedExerciseMuscleData_ below for why.
 */
function exerciseMovementBodyPart_(category, primary) {
  const first = primary[0] || "";
  switch (category) {
    case "Chest": return ["Push", "Chest"];
    case "Back": return ["Pull", "Back"];
    case "Shoulders & Traps":
      return primary.length === 1 && first === "traps" ? ["Pull", "Traps"] : ["Push", "Shoulders"];
    case "Biceps": return ["Pull", "Biceps"];
    case "Triceps": return ["Push", "Triceps"];
    case "Forearms & Grip": return ["Pull", "Forearms"];
    case "Quads": return ["Legs", "Quads"];
    case "Hamstrings & Glutes": return first === "glutes" ? ["Legs", "Glutes"] : ["Legs", "Hamstrings"];
    case "Calves": return ["Legs", "Calves"];
    case "Core":
      if (first === "obliques") return ["Core", "Obliques"];
      if (first === "lowerback") return ["Core", "Lower Back"];
      return ["Core", "Abs"];
    case "Full Body & Conditioning": return ["Conditioning", "Full Body"];
    default: return ["", ""];
  }
}

// [name, category, equipment, primary muscle keys, secondary muscle keys,
// best view] — Max's fuller exercise library (2026-10-02). category drives
// exerciseMovementBodyPart_ above for any of these NOT already on the
// sheet; see seedExerciseMuscleData_ for how an overlapping name (e.g.
// "Pull-Up", already in EXERCISE_SEED_) is handled instead.
//
// v2 (2026-10-04, "hyperrealistic" per Max — e.g. "incline press does upper
// chest"): keys are now a MIX of the original 14 broad groups (e.g. "chest")
// and the ~50 fine-grained v2 figure keys (e.g. "chest-upper",
// "triceps-lateral" — see maxfit-muscle-keys.json, card/muscle-map.js's
// header comment). paintMuscleFigure/paintMuscleCrop/paintMuscleHeat match
// BOTH a shape's data-muscle (fine) and data-group (broad), so either kind
// of key works and they can mix freely in one exercise's lists. Fine keys
// are used where the variation genuinely targets a specific head/region
// (angle, grip, or joint-position driven — exactly Max's incline-press
// example); genuinely compound, multi-joint lifts (squats, deadlifts, rows,
// pull-ups, the Conditioning movements) are left at the broad group level,
// since they don't actually isolate one sub-region — giving them fine keys
// would be false precision, not more realism. A few keys here (e.g.
// infraspinatus/teres-minor on Face Pull, hip-flexors) have NO broad-group
// equivalent at all — real anatomy the old 14-key system couldn't express.
const EXERCISE_MUSCLE_DATA_ = [
  ["Barbell Bench Press", "Chest", "Barbell", ["chest-mid"], ["chest-lower", "delts-front", "triceps-lateral", "triceps-long"], "front"],
  ["Incline Barbell Bench Press", "Chest", "Barbell", ["chest-upper"], ["delts-front", "triceps-lateral", "triceps-long"], "front"],
  ["Decline Barbell Bench Press", "Chest", "Barbell", ["chest-lower"], ["triceps-lateral", "triceps-long", "delts-front"], "front"],
  ["Dumbbell Bench Press", "Chest", "Dumbbell", ["chest-mid"], ["chest-lower", "delts-front", "triceps-lateral"], "front"],
  ["Incline Dumbbell Press", "Chest", "Dumbbell", ["chest-upper"], ["delts-front", "triceps-lateral"], "front"],
  ["Machine Chest Press", "Chest", "Machine", ["chest-mid"], ["chest-lower", "delts-front", "triceps-lateral"], "front"],
  ["Smith Machine Bench Press", "Chest", "Smith machine", ["chest-mid"], ["chest-lower", "delts-front", "triceps-lateral"], "front"],
  ["Dumbbell Fly", "Chest", "Dumbbell", ["chest-mid"], ["delts-front"], "front"],
  ["Incline Dumbbell Fly", "Chest", "Dumbbell", ["chest-upper"], ["delts-front"], "front"],
  ["High-to-Low Cable Fly", "Chest", "Cable", ["chest-lower"], ["delts-front"], "front"],
  ["Low-to-High Cable Fly", "Chest", "Cable", ["chest-upper"], ["delts-front"], "front"],
  ["Pec Deck", "Chest", "Machine", ["chest-mid"], ["delts-front"], "front"],
  ["Push-Up", "Chest", "Bodyweight", ["chest-mid", "chest-lower"], ["delts-front", "triceps-lateral", "abs-upper"], "front"],
  // Push-up incline/decline is the OPPOSITE of bench-press terminology: hands
  // raised (incline) is the easier variant and shifts emphasis to the lower
  // chest, same role a decline bench press plays; feet raised (decline) is
  // harder and shifts emphasis to the upper chest, like an incline press.
  ["Incline Push-Up", "Chest", "Bodyweight", ["chest-lower"], ["triceps-lateral", "delts-front"], "front"],
  ["Decline Push-Up", "Chest", "Bodyweight", ["chest-upper"], ["delts-front", "triceps-lateral", "abs-upper"], "front"],
  ["Chest Dip", "Chest", "Dip bars", ["chest-lower"], ["triceps-lateral", "triceps-long", "delts-front"], "front"],

  ["Conventional Deadlift", "Back", "Barbell", ["glutes-max", "erector-spinae", "hamstrings-biceps-femoris"], ["vastus-lateralis", "vastus-medialis", "traps-upper", "forearm-flexors"], "back"],
  ["Pull-Up", "Back", "Pull-up bar", ["lats"], ["biceps-long", "biceps-short", "delts-rear", "forearm-flexors"], "back"],
  ["Chin-Up", "Back", "Pull-up bar", ["lats", "biceps-short"], ["biceps-long", "forearm-flexors"], "front"],
  ["Assisted Pull-Up", "Back", "Machine", ["lats"], ["biceps-short", "delts-rear"], "back"],
  ["Wide-Grip Lat Pulldown", "Back", "Cable", ["lats"], ["biceps-long", "delts-rear", "traps-mid", "forearm-flexors"], "back"],
  ["Close-Grip Lat Pulldown", "Back", "Cable", ["lats"], ["biceps-short", "forearm-flexors"], "back"],
  ["Straight-Arm Cable Pulldown", "Back", "Cable", ["lats"], ["triceps-long", "abs-upper"], "back"],
  ["Barbell Bent-Over Row", "Back", "Barbell", ["lats", "traps-mid"], ["biceps-long", "delts-rear", "erector-spinae", "forearm-flexors"], "back"],
  ["Pendlay Row", "Back", "Barbell", ["lats", "traps-mid"], ["biceps-long", "erector-spinae"], "back"],
  ["Single-Arm Dumbbell Row", "Back", "Dumbbell", ["lats"], ["biceps-long", "delts-rear", "traps-mid"], "back"],
  ["Chest-Supported Dumbbell Row", "Back", "Dumbbell", ["lats", "traps-mid"], ["biceps-long", "delts-rear"], "back"],
  ["T-Bar Row", "Back", "Barbell", ["lats", "traps-mid"], ["biceps-long", "erector-spinae"], "back"],
  ["Meadows Row", "Back", "Landmine", ["lats"], ["biceps-long", "traps-mid", "forearm-flexors"], "back"],
  ["Seated Cable Row", "Back", "Cable", ["lats", "traps-mid"], ["biceps-long", "delts-rear"], "back"],
  ["Machine Row", "Back", "Machine", ["lats", "traps-mid"], ["biceps-short"], "back"],
  ["Inverted Row", "Back", "Barbell", ["lats", "traps-mid"], ["biceps-long", "abs-upper"], "back"],
  ["Rack Pull", "Back", "Barbell", ["traps-upper", "erector-spinae", "glutes-max"], ["hamstrings-biceps-femoris", "forearm-flexors"], "back"],
  ["Back Extension", "Back", "Hyperextension bench", ["erector-spinae"], ["glutes-max", "hamstrings-biceps-femoris"], "back"],
  ["Good Morning", "Back", "Barbell", ["hamstrings-biceps-femoris", "erector-spinae"], ["glutes-max"], "back"],
  ["Superman", "Back", "Bodyweight", ["erector-spinae"], ["glutes-max"], "back"],

  ["Barbell Overhead Press", "Shoulders & Traps", "Barbell", ["delts-front"], ["triceps-lateral", "traps-upper", "abs-upper"], "front"],
  ["Seated Dumbbell Shoulder Press", "Shoulders & Traps", "Dumbbell", ["delts-front"], ["delts-side", "triceps-lateral"], "front"],
  ["Arnold Press", "Shoulders & Traps", "Dumbbell", ["delts-front", "delts-side"], ["triceps-lateral"], "front"],
  ["Machine Shoulder Press", "Shoulders & Traps", "Machine", ["delts-front"], ["triceps-lateral"], "front"],
  ["Push Press", "Shoulders & Traps", "Barbell", ["delts-front"], ["triceps-lateral", "vastus-lateralis", "glutes-max"], "front"],
  ["Landmine Press", "Shoulders & Traps", "Landmine", ["delts-front", "chest-upper"], ["triceps-lateral", "abs-upper"], "front"],
  ["Dumbbell Lateral Raise", "Shoulders & Traps", "Dumbbell", ["delts-side"], ["traps-upper"], "front"],
  ["Cable Lateral Raise", "Shoulders & Traps", "Cable", ["delts-side"], ["traps-upper"], "front"],
  ["Machine Lateral Raise", "Shoulders & Traps", "Machine", ["delts-side"], ["traps-upper"], "front"],
  ["Dumbbell Front Raise", "Shoulders & Traps", "Dumbbell", ["delts-front"], ["chest-upper"], "front"],
  ["Dumbbell Rear Delt Fly", "Shoulders & Traps", "Dumbbell", ["delts-rear"], ["traps-mid"], "front"],
  ["Reverse Pec Deck", "Shoulders & Traps", "Machine", ["delts-rear"], ["traps-mid"], "front"],
  // The classic rotator-cuff/rear-delt move — real anatomy with no broad-group equivalent at all in the old 14-key system.
  ["Face Pull", "Shoulders & Traps", "Cable", ["delts-rear"], ["infraspinatus", "teres-minor", "traps-mid"], "back"],
  ["Upright Row", "Shoulders & Traps", "Barbell", ["delts-side", "traps-upper"], ["biceps-short"], "back"],
  ["Barbell Shrug", "Shoulders & Traps", "Barbell", ["traps-upper"], ["forearm-flexors"], "back"],
  ["Dumbbell Shrug", "Shoulders & Traps", "Dumbbell", ["traps-upper"], ["forearm-flexors"], "back"],

  ["Barbell Curl", "Biceps", "Barbell", ["biceps-long", "biceps-short"], ["brachialis", "brachioradialis"], "front"],
  ["EZ-Bar Curl", "Biceps", "EZ bar", ["biceps-long", "biceps-short"], ["brachialis"], "front"],
  ["Dumbbell Curl", "Biceps", "Dumbbell", ["biceps-long", "biceps-short"], ["brachialis"], "front"],
  ["Hammer Curl", "Biceps", "Dumbbell", ["brachialis", "brachioradialis"], ["biceps-short"], "front"],
  ["Incline Dumbbell Curl", "Biceps", "Dumbbell", ["biceps-long"], ["brachialis"], "front"],
  ["Preacher Curl", "Biceps", "Barbell", ["biceps-short"], ["brachialis"], "front"],
  ["Concentration Curl", "Biceps", "Dumbbell", ["biceps-short"], ["biceps-long"], "front"],
  ["Cable Curl", "Biceps", "Cable", ["biceps-long", "biceps-short"], ["brachialis"], "front"],
  ["Bayesian Cable Curl", "Biceps", "Cable", ["biceps-long"], ["biceps-short"], "front"],
  ["Spider Curl", "Biceps", "Dumbbell", ["biceps-short"], ["brachialis"], "front"],
  ["Reverse Curl", "Biceps", "Barbell", ["brachioradialis", "forearm-extensors"], ["biceps-short"], "front"],

  ["Close-Grip Bench Press", "Triceps", "Barbell", ["triceps-long", "triceps-lateral"], ["chest-mid", "delts-front"], "front"],
  ["EZ-Bar Skull Crusher", "Triceps", "EZ bar", ["triceps-long", "triceps-medial"], ["triceps-lateral"], "back"],
  ["Overhead Dumbbell Extension", "Triceps", "Dumbbell", ["triceps-long"], ["triceps-lateral"], "back"],
  ["Overhead Cable Extension", "Triceps", "Cable", ["triceps-long"], ["triceps-lateral"], "back"],
  ["Rope Pushdown", "Triceps", "Cable", ["triceps-lateral", "triceps-medial"], ["triceps-long"], "back"],
  ["Straight-Bar Pushdown", "Triceps", "Cable", ["triceps-lateral"], ["triceps-long"], "back"],
  ["Bench Dip", "Triceps", "Bench", ["triceps-lateral"], ["chest-lower", "delts-front"], "back"],
  ["Parallel Bar Dip (upright)", "Triceps", "Dip bars", ["triceps-lateral", "triceps-long"], ["chest-lower", "delts-front"], "back"],
  ["Dumbbell Kickback", "Triceps", "Dumbbell", ["triceps-lateral"], ["triceps-medial"], "back"],
  ["Diamond Push-Up", "Triceps", "Bodyweight", ["triceps-lateral"], ["chest-mid", "delts-front"], "back"],
  ["JM Press", "Triceps", "Barbell", ["triceps-long", "triceps-lateral"], ["chest-mid"], "back"],

  ["Wrist Curl", "Forearms & Grip", "Dumbbell", ["forearm-flexors"], [], "front"],
  ["Reverse Wrist Curl", "Forearms & Grip", "Dumbbell", ["forearm-extensors"], [], "front"],
  ["Farmer's Carry", "Forearms & Grip", "Dumbbell", ["forearm-flexors", "traps-upper"], ["abs-upper", "obliques-external", "vastus-lateralis", "glutes-max"], "back"],
  ["Dead Hang", "Forearms & Grip", "Pull-up bar", ["forearm-flexors"], ["lats", "delts-side"], "front"],

  ["Back Squat", "Quads", "Barbell", ["vastus-lateralis", "vastus-medialis", "glutes-max"], ["hamstrings-biceps-femoris", "erector-spinae", "abs-upper"], "front"],
  ["Front Squat", "Quads", "Barbell", ["rectus-femoris", "vastus-medialis"], ["glutes-max", "abs-upper", "erector-spinae"], "front"],
  ["Goblet Squat", "Quads", "Dumbbell", ["vastus-medialis", "glutes-max"], ["abs-upper"], "front"],
  ["Box Squat", "Quads", "Barbell", ["vastus-lateralis", "glutes-max"], ["hamstrings-biceps-femoris", "erector-spinae"], "front"],
  ["Pause Squat", "Quads", "Barbell", ["vastus-lateralis", "vastus-medialis", "glutes-max"], ["erector-spinae", "abs-upper"], "front"],
  ["Smith Machine Squat", "Quads", "Smith machine", ["vastus-lateralis", "vastus-medialis", "glutes-max"], ["hamstrings-biceps-femoris"], "front"],
  ["Hack Squat", "Quads", "Machine", ["vastus-lateralis", "vastus-medialis"], ["glutes-max"], "front"],
  ["Leg Press", "Quads", "Machine", ["vastus-lateralis", "vastus-medialis", "glutes-max"], ["hamstrings-biceps-femoris"], "front"],
  ["Bulgarian Split Squat", "Quads", "Dumbbell", ["rectus-femoris", "vastus-medialis", "glutes-max"], ["hamstrings-biceps-femoris"], "front"],
  ["Walking Lunge", "Quads", "Dumbbell", ["vastus-medialis", "glutes-max"], ["hamstrings-biceps-femoris", "calves-gastroc-medial"], "front"],
  ["Reverse Lunge", "Quads", "Dumbbell", ["glutes-max", "vastus-medialis"], ["hamstrings-biceps-femoris"], "front"],
  ["Step-Up", "Quads", "Dumbbell", ["vastus-medialis", "glutes-max"], ["hamstrings-biceps-femoris"], "front"],
  ["Leg Extension", "Quads", "Machine", ["rectus-femoris", "vastus-medialis", "vastus-lateralis"], [], "front"],
  ["Sissy Squat", "Quads", "Bodyweight", ["rectus-femoris", "vastus-medialis"], [], "front"],
  ["Pistol Squat", "Quads", "Bodyweight", ["vastus-medialis", "glutes-max"], ["abs-upper"], "front"],
  ["Wall Sit", "Quads", "Bodyweight", ["vastus-lateralis", "vastus-medialis"], ["glutes-max"], "front"],
  ["Jump Squat", "Quads", "Bodyweight", ["vastus-lateralis", "glutes-max"], ["calves-gastroc-medial"], "front"],
  ["Box Jump", "Quads", "Plyo box", ["vastus-lateralis", "glutes-max"], ["calves-gastroc-medial"], "front"],

  ["Romanian Deadlift", "Hamstrings & Glutes", "Barbell", ["hamstrings-biceps-femoris", "hamstrings-semitendinosus", "glutes-max"], ["erector-spinae", "forearm-flexors"], "back"],
  ["Stiff-Leg Deadlift", "Hamstrings & Glutes", "Barbell", ["hamstrings-biceps-femoris", "hamstrings-semitendinosus"], ["glutes-max", "erector-spinae"], "back"],
  ["Sumo Deadlift", "Hamstrings & Glutes", "Barbell", ["glutes-max", "vastus-medialis"], ["hamstrings-biceps-femoris", "erector-spinae", "forearm-flexors"], "back"],
  ["Trap Bar Deadlift", "Hamstrings & Glutes", "Trap bar", ["vastus-lateralis", "glutes-max"], ["hamstrings-biceps-femoris", "erector-spinae", "traps-upper"], "front"],
  ["Single-Leg Romanian Deadlift", "Hamstrings & Glutes", "Dumbbell", ["hamstrings-biceps-femoris", "glutes-max"], ["erector-spinae"], "back"],
  ["Lying Leg Curl", "Hamstrings & Glutes", "Machine", ["hamstrings-biceps-femoris", "hamstrings-semitendinosus"], ["calves-gastroc-medial"], "back"],
  ["Seated Leg Curl", "Hamstrings & Glutes", "Machine", ["hamstrings-biceps-femoris", "hamstrings-semitendinosus"], [], "back"],
  ["Nordic Hamstring Curl", "Hamstrings & Glutes", "Bodyweight", ["hamstrings-biceps-femoris", "hamstrings-semitendinosus"], ["glutes-max"], "back"],
  ["Barbell Hip Thrust", "Hamstrings & Glutes", "Barbell", ["glutes-max"], ["hamstrings-biceps-femoris"], "back"],
  ["Glute Bridge", "Hamstrings & Glutes", "Bodyweight", ["glutes-max"], ["hamstrings-biceps-femoris"], "back"],
  ["Single-Leg Glute Bridge", "Hamstrings & Glutes", "Bodyweight", ["glutes-max"], ["hamstrings-biceps-femoris", "abs-upper"], "back"],
  ["Cable Kickback", "Hamstrings & Glutes", "Cable", ["glutes-max"], ["hamstrings-biceps-femoris"], "back"],
  ["Cable Pull-Through", "Hamstrings & Glutes", "Cable", ["glutes-max", "hamstrings-biceps-femoris"], ["erector-spinae"], "back"],
  ["Kettlebell Swing", "Hamstrings & Glutes", "Kettlebell", ["glutes-max", "hamstrings-biceps-femoris"], ["erector-spinae", "delts-front", "abs-upper"], "back"],
  // Glute Medius — the only one of these that targets the SIDE of the hip, not the main glute mass.
  ["Hip Abduction Machine", "Hamstrings & Glutes", "Machine", ["glutes-med"], [], "back"],

  ["Standing Calf Raise", "Calves", "Machine", ["calves-gastroc-medial", "calves-gastroc-lateral"], [], "front"],
  ["Seated Calf Raise", "Calves", "Machine", ["calves-soleus"], [], "front"],
  ["Leg Press Calf Raise", "Calves", "Machine", ["calves-gastroc-medial"], ["calves-soleus"], "front"],
  ["Single-Leg Calf Raise", "Calves", "Bodyweight", ["calves-gastroc-medial", "calves-gastroc-lateral"], [], "front"],
  ["Jump Rope", "Calves", "Jump rope", ["calves-gastroc-medial"], ["delts-side", "vastus-lateralis"], "front"],

  ["Plank", "Core", "Bodyweight", ["abs-upper", "abs-mid"], ["obliques-external", "delts-front"], "front"],
  ["Side Plank", "Core", "Bodyweight", ["obliques-external"], ["abs-mid"], "front"],
  ["Crunch", "Core", "Bodyweight", ["abs-upper"], [], "front"],
  ["Cable Crunch", "Core", "Cable", ["abs-upper"], ["obliques-external"], "front"],
  ["Decline Sit-Up", "Core", "Decline bench", ["abs-upper", "abs-mid"], ["obliques-external", "hip-flexors"], "front"],
  ["Bicycle Crunch", "Core", "Bodyweight", ["abs-upper", "obliques-external"], [], "front"],
  // Any leg-raise pattern tilts the pelvis posteriorly, which is what actually loads the LOWER abs, not the upper.
  ["Hanging Leg Raise", "Core", "Pull-up bar", ["abs-lower", "abs-infra"], ["obliques-external", "hip-flexors", "forearm-flexors"], "front"],
  ["Hanging Knee Raise", "Core", "Pull-up bar", ["abs-lower"], ["hip-flexors", "forearm-flexors"], "front"],
  ["Lying Leg Raise", "Core", "Bodyweight", ["abs-lower", "abs-infra"], ["hip-flexors"], "front"],
  ["V-Up", "Core", "Bodyweight", ["abs-upper", "abs-lower"], ["hip-flexors"], "front"],
  ["Hollow Body Hold", "Core", "Bodyweight", ["abs-lower", "abs-infra"], ["abs-upper"], "front"],
  ["Dragon Flag", "Core", "Bodyweight", ["abs-lower", "abs-infra"], ["lats", "erector-spinae"], "front"],
  ["Ab Wheel Rollout", "Core", "Ab wheel", ["abs-upper", "abs-mid"], ["lats", "delts-front"], "front"],
  ["Russian Twist", "Core", "Bodyweight", ["obliques-external"], ["abs-mid"], "front"],
  ["Cable Woodchopper", "Core", "Cable", ["obliques-external"], ["abs-mid", "delts-side"], "front"],
  ["Pallof Press", "Core", "Cable", ["obliques-external", "abs-mid"], [], "front"],
  ["Dead Bug", "Core", "Bodyweight", ["abs-lower", "abs-infra"], [], "front"],
  ["Bird Dog", "Core", "Bodyweight", ["erector-spinae", "abs-mid"], ["glutes-max"], "front"],

  // Conditioning stays at the broad-group level throughout — these move too
  // many joints at once for any one sub-region to be "the" target.
  ["Burpee", "Full Body & Conditioning", "Bodyweight", ["quads", "chest"], ["delts", "triceps", "abs"], "front"],
  ["Thruster", "Full Body & Conditioning", "Barbell", ["quads", "delts"], ["glutes", "triceps", "abs"], "front"],
  ["Power Clean", "Full Body & Conditioning", "Barbell", ["glutes", "hamstrings", "traps"], ["quads", "delts", "lowerback"], "back"],
  ["Hang Clean", "Full Body & Conditioning", "Barbell", ["traps", "glutes", "hamstrings"], ["delts", "forearms"], "back"],
  ["Clean and Press", "Full Body & Conditioning", "Barbell", ["delts", "glutes", "quads"], ["traps", "triceps"], "front"],
  ["Dumbbell Snatch", "Full Body & Conditioning", "Dumbbell", ["delts", "glutes"], ["hamstrings", "traps"], "back"],
  ["Man Maker", "Full Body & Conditioning", "Dumbbell", ["delts", "chest", "quads"], ["lats", "triceps", "abs"], "front"],
  ["Turkish Get-Up", "Full Body & Conditioning", "Kettlebell", ["delts", "abs"], ["glutes", "obliques"], "front"],
  ["Wall Ball", "Full Body & Conditioning", "Medicine ball", ["quads", "delts"], ["glutes"], "front"],
  ["Mountain Climber", "Full Body & Conditioning", "Bodyweight", ["abs"], ["delts", "quads"], "front"],
  ["Bear Crawl", "Full Body & Conditioning", "Bodyweight", ["delts", "abs"], ["quads"], "front"],
  ["Battle Ropes", "Full Body & Conditioning", "Battle ropes", ["delts"], ["forearms", "abs"], "front"],
  ["Sled Push", "Full Body & Conditioning", "Sled", ["quads", "glutes"], ["calves"], "front"],
  ["Rowing Machine", "Full Body & Conditioning", "Rower", ["lats", "quads"], ["hamstrings", "biceps", "glutes"], "front"],
  ["Assault Bike", "Full Body & Conditioning", "Air bike", ["quads"], ["hamstrings", "delts"], "front"],
  ["Sprint", "Full Body & Conditioning", "Bodyweight", ["hamstrings", "glutes"], ["quads", "calves"], "back"],

  // Boxing (2026-11-07) — broad 14-key muscles, same call as the rest of
  // this Conditioning block: a punch combo or a skip isn't isolating one
  // sub-region, so a fine v2 key would be false precision.
  ["Heavy Bag", "Full Body & Conditioning", "Heavy bag", ["delts", "obliques"], ["triceps", "chest", "abs", "calves"], "front"],
  ["Shadow Boxing", "Full Body & Conditioning", "Bodyweight", ["delts", "obliques"], ["triceps", "abs", "calves"], "front"],
  ["Pad Work", "Full Body & Conditioning", "Pads (with coach)", ["delts", "obliques"], ["triceps", "chest", "abs"], "front"],
  ["Skipping", "Full Body & Conditioning", "Skipping rope", ["calves"], ["delts", "forearms", "abs"], "front"],

  // Mix it up (2026-11-09): exercises Max's 14 Mix It Up workouts use that weren't on the sheet yet.
  // seedMixItUp() runs seedExerciseMuscleData(), so these land on the Exercises tab (only blank cells are ever filled).
  ["Bag: fast L-Rs", "Full Body & Conditioning", "Heavy bag", ["delts", "obliques"], ["triceps", "chest", "abs", "calves"], "front"],
  ["Bag: hooks", "Full Body & Conditioning", "Heavy bag", ["delts", "obliques"], ["triceps", "chest", "abs", "calves"], "front"],
  ["Bag: uppercuts", "Full Body & Conditioning", "Heavy bag", ["delts", "obliques"], ["biceps", "abs", "quads", "glutes"], "front"],
  ["Bag: speed punches", "Full Body & Conditioning", "Heavy bag", ["delts", "obliques"], ["triceps", "chest", "abs", "calves"], "front"],
  ["Bag: power hooks and uppercuts", "Full Body & Conditioning", "Heavy bag", ["delts", "obliques"], ["triceps", "chest", "biceps", "abs"], "front"],
  ["Shadow boxing speed punches", "Full Body & Conditioning", "Bodyweight", ["delts", "obliques"], ["triceps", "abs", "calves"], "front"],
  ["Bodyweight squat", "Quads", "Bodyweight", ["quads", "glutes"], ["hamstrings", "lowerback"], "front"],
  ["Plank knee-ins", "Core", "Bodyweight", ["abs"], ["hip-flexors", "delts"], "front"],
  ["Standing knee drives", "Core", "Bodyweight", ["hip-flexors"], ["abs", "quads"], "front"],
  ["Wall push-ups", "Chest", "Bodyweight", ["chest-mid"], ["delts-front", "triceps-lateral"], "front"],
  ["Squat to punch", "Full Body & Conditioning", "Bodyweight", ["quads", "glutes"], ["delts", "obliques"], "front"],
  ["Skater steps", "Full Body & Conditioning", "Bodyweight", ["glutes", "quads"], ["calves", "obliques"], "front"],
  ["Side steps", "Full Body & Conditioning", "Bodyweight", ["glutes-med"], ["quads", "calves"], "front"],
  ["Sit-up punches", "Core", "Bodyweight", ["abs-upper", "abs-mid"], ["delts", "obliques-external", "hip-flexors"], "front"],
  ["Seated punches", "Core", "Bodyweight", ["abs"], ["delts", "triceps"], "front"],
  ["Plank shoulder taps", "Core", "Bodyweight", ["abs"], ["delts-front", "obliques-external"], "front"],
  ["Wall plank taps", "Core", "Bodyweight", ["abs"], ["delts-front"], "front"],
  ["Crunch punches", "Core", "Bodyweight", ["abs-upper", "abs-mid"], ["obliques-external", "delts"], "front"],
  ["Seated knee tucks", "Core", "Bodyweight", ["abs-lower", "abs-infra"], ["hip-flexors"], "front"],
  ["Step jacks", "Full Body & Conditioning", "Bodyweight", ["quads", "calves"], ["glutes", "delts"], "front"],
  ["Heel taps", "Core", "Bodyweight", ["obliques"], ["abs-lower"], "front"],
  ["Step-back with chair support", "Quads", "Chair", ["quads", "glutes"], ["hamstrings"], "front"],
  ["Bent-over dumbbell rows", "Back", "Dumbbell", ["lats", "traps-mid"], ["biceps-long", "delts-rear", "erector-spinae", "forearm-flexors"], "back"],
  ["Dumbbell push press", "Shoulders & Traps", "Dumbbell", ["delts-front"], ["triceps-lateral", "quads", "traps-upper"], "front"],
  ["Sit-to-stands", "Quads", "Chair", ["quads", "glutes"], ["hamstrings"], "front"],
  ["Kettlebell deadlift", "Hamstrings & Glutes", "Kettlebell", ["glutes", "hamstrings"], ["lowerback", "forearms", "traps"], "back"],
  ["Kettlebell halo", "Shoulders & Traps", "Kettlebell", ["delts"], ["traps", "triceps", "abs"], "front"],
  ["Suitcase march", "Core", "Kettlebell", ["obliques"], ["abs", "forearms", "glutes"], "front"],
  ["Farmer carry march", "Forearms & Grip", "Kettlebell", ["forearms"], ["traps", "abs", "glutes"], "front"],
  ["Kettlebell floor press", "Chest", "Kettlebell", ["chest-mid"], ["delts-front", "triceps-lateral"], "front"],
  ["Bike", "Full Body & Conditioning", "Exercise bike", ["quads"], ["hamstrings", "calves", "glutes"], "front"],
  ["Ski erg", "Full Body & Conditioning", "Ski erg", ["lats", "triceps"], ["abs", "delts", "quads"], "front"],
  ["Box step-ups", "Quads", "Box", ["quads", "glutes"], ["hamstrings", "calves"], "front"],
  ["Dumbbell thrusters", "Full Body & Conditioning", "Dumbbell", ["quads", "glutes", "delts"], ["triceps", "hamstrings", "abs"], "front"],
  ["Dumbbell squat", "Quads", "Dumbbell", ["quads", "glutes"], ["hamstrings", "abs"], "front"],
  ["Med ball slams", "Full Body & Conditioning", "Medicine ball", ["delts", "abs"], ["lats", "triceps", "glutes"], "front"],
  ["Dumbbell woodchops", "Core", "Dumbbell", ["obliques"], ["abs", "delts-side"], "front"],
  ["Band pull-aparts", "Back", "Resistance band", ["delts-rear", "traps-mid"], ["rhomboids"], "back"],
  ["Dumbbell high pulls", "Shoulders & Traps", "Dumbbell", ["traps"], ["delts", "biceps", "glutes"], "front"],
  ["March on the spot", "Full Body & Conditioning", "Bodyweight", ["quads", "calves"], ["glutes", "hip-flexors"], "front"],
  ["Side plank left", "Core", "Bodyweight", ["obliques"], ["abs", "glutes-med", "delts-side"], "front"],
  ["Side plank right", "Core", "Bodyweight", ["obliques"], ["abs", "glutes-med", "delts-side"], "front"],
  ["Lateral lunge", "Quads", "Bodyweight", ["quads", "glutes"], ["adductors", "hamstrings"], "front"],
  ["Calf raises", "Calves", "Bodyweight", ["calves"], [], "back"],
  ["Bike sprint", "Full Body & Conditioning", "Exercise bike", ["quads"], ["hamstrings", "glutes", "calves"], "front"],
  ["Fast feet", "Full Body & Conditioning", "Bodyweight", ["calves", "quads"], ["hamstrings", "glutes"], "front"],
  ["Brisk march", "Full Body & Conditioning", "Bodyweight", ["quads", "calves"], ["glutes", "hamstrings"], "front"],
  ["Dumbbell rows", "Back", "Dumbbell", ["lats"], ["biceps-long", "delts-rear", "traps-mid", "forearm-flexors"], "back"],
  ["Dumbbell curl to press", "Biceps", "Dumbbell", ["biceps"], ["delts", "triceps"], "front"],

  // Top-up (2026-10-02): exact names from the original ~45-exercise seed
  // (EXERCISE_SEED_ above) that don't share a name with any of the 150
  // above, so seedExerciseMuscleData_ would otherwise leave them with no
  // muscle data even though a client may already have them assigned. Two
  // of these (Lat Pulldown, Overhead Press) are exactly Max's own example
  // exercises from his muscle-map brief.
  ["Lat Pulldown", "Back", "Cable", ["lats"], ["biceps-long", "delts-rear", "traps-mid", "forearm-flexors"], "back"],
  ["Overhead Press", "Shoulders & Traps", "Barbell", ["delts-front"], ["triceps-lateral", "traps-upper", "abs-upper"], "front"],
  ["Barbell Row", "Back", "Barbell", ["lats", "traps-mid"], ["biceps-long", "delts-rear", "erector-spinae", "forearm-flexors"], "back"],
  ["Tricep Pushdown", "Triceps", "Cable", ["triceps-lateral"], ["triceps-long"], "back"],
  ["Dumbbell Shoulder Press", "Shoulders & Traps", "Dumbbell", ["delts-front"], ["delts-side", "triceps-lateral"], "front"],
  ["Lateral Raise", "Shoulders & Traps", "Dumbbell", ["delts-side"], ["traps-upper"], "front"],
  ["Front Raise", "Shoulders & Traps", "Dumbbell", ["delts-front"], ["chest-upper"], "front"],
  ["Overhead Tricep Extension", "Triceps", "Dumbbell", ["triceps-long"], ["triceps-lateral"], "back"],
  ["Dips", "Triceps", "Dip bars", ["triceps-lateral"], ["chest-lower", "delts-front"], "back"],
  ["Deadlift", "Back", "Barbell", ["glutes-max", "erector-spinae", "hamstrings-biceps-femoris"], ["vastus-lateralis", "traps-upper", "lats", "forearm-flexors"], "back"],
  ["Leg Curl", "Hamstrings & Glutes", "Machine", ["hamstrings-biceps-femoris", "hamstrings-semitendinosus"], ["calves-gastroc-medial"], "back"],
  ["Hip Thrust", "Hamstrings & Glutes", "Barbell", ["glutes-max"], ["hamstrings-biceps-femoris"], "back"],
  ["Sit-Up", "Core", "Bodyweight", ["abs-upper", "abs-mid"], ["obliques-external", "hip-flexors"], "front"],
  ["Woodchopper", "Core", "Cable", ["obliques-external"], ["abs-mid", "delts-side"], "front"],
];

/**
 * One-time helper — run manually from the Apps Script editor, after
 * addCategoryColumnsToExercises. Brings in Max's fuller exercise library
 * (EXERCISE_MUSCLE_DATA_ above): equipment, and which muscles each one
 * works (primary and secondary — the muscle diagram on the client card and
 * the builder reads these, see card/muscle-map.js). Safe to re-run.
 *
 * A name already on the sheet (case-insensitive — plenty of these overlap
 * with the original seedExercises() library, e.g. "Pull-Up") only gets its
 * BLANK Equipment/Primary/Secondary/Best View cells filled in: its existing
 * Movement and Body Part are never touched, so nothing already assigned to
 * a client moves to a different picker bucket underneath them. A genuinely
 * new name is added as a new row, with Movement/Body Part worked out from
 * its category (exerciseMovementBodyPart_ above).
 */
function seedExerciseMuscleData() {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(EXERCISES_SHEET_NAME);
  if (!sheet) {
    Logger.log("No Exercises tab yet — run setupWorkoutSheets first.");
    return;
  }
  const header = ensureExerciseColumns_(sheet);
  const col = {
    name: findColumn_(header, "Name"),
    movement: findColumn_(header, "Movement"),
    bodyPart: findColumn_(header, "Body Part"),
    equipment: findColumn_(header, "Equipment"),
    primary: findColumn_(header, "Primary Muscles"),
    secondary: findColumn_(header, "Secondary Muscles"),
    bestView: findColumn_(header, "Best View"),
  };

  const lastRow = sheet.getLastRow();
  const existingByName = {}; // lowercased name -> { row, values }
  if (lastRow >= 2) {
    const existing = sheet.getRange(2, 1, lastRow - 1, header.length).getDisplayValues();
    existing.forEach((row, i) => {
      const n = String(row[col.name] || "").trim().toLowerCase();
      if (n) existingByName[n] = { row: i + 2, values: row };
    });
  }

  let filled = 0;
  let added = 0;
  const newRows = [];
  EXERCISE_MUSCLE_DATA_.forEach(([name, category, equipment, primary, secondary, bestView]) => {
    const found = existingByName[name.toLowerCase()];
    if (found) {
      const patches = [];
      if (col.equipment >= 0 && !String(found.values[col.equipment] || "").trim()) patches.push([col.equipment, equipment]);
      if (col.primary >= 0 && !String(found.values[col.primary] || "").trim()) patches.push([col.primary, primary.join(",")]);
      if (col.secondary >= 0 && !String(found.values[col.secondary] || "").trim()) patches.push([col.secondary, secondary.join(",")]);
      if (col.bestView >= 0 && !String(found.values[col.bestView] || "").trim()) patches.push([col.bestView, bestView]);
      patches.forEach(([c, v]) => sheet.getRange(found.row, c + 1).setValue(v));
      if (patches.length) filled++;
      return;
    }
    const [movement, bodyPart] = exerciseMovementBodyPart_(category, primary);
    const row = new Array(header.length).fill("");
    row[col.name] = name;
    row[col.movement] = movement;
    row[col.bodyPart] = bodyPart;
    row[col.equipment] = equipment;
    row[col.primary] = primary.join(",");
    row[col.secondary] = secondary.join(",");
    row[col.bestView] = bestView;
    newRows.push(row);
    added++;
  });

  if (newRows.length) {
    sheet.getRange(sheet.getLastRow() + 1, 1, newRows.length, header.length).setValues(newRows);
  }
  Logger.log("Added " + added + " exercise(s); filled in muscle data on " + filled + " existing one(s).");
}

/**
 * One-time helper — run manually from the Apps Script editor, after pasting
 * the v2 (hyperrealistic) EXERCISE_MUSCLE_DATA_ above. Unlike
 * seedExerciseMuscleData() (which only fills BLANK cells), this OVERWRITES
 * Primary/Secondary Muscles on any existing row whose name matches one in
 * EXERCISE_MUSCLE_DATA_ — that's the whole point this time, since every one
 * of those 150 rows already has v1 (broad-key) data in it. Movement/Body
 * Part/Equipment/Best View are left untouched (nothing changed there), and
 * a name NOT in EXERCISE_MUSCLE_DATA_ (something Max typed in himself) is
 * left completely alone. Safe to re-run.
 */
function upgradeExerciseMuscleDataV2() {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(EXERCISES_SHEET_NAME);
  if (!sheet) {
    Logger.log("No Exercises tab yet — run setupWorkoutSheets first.");
    return;
  }
  const header = ensureExerciseColumns_(sheet);
  const col = {
    name: findColumn_(header, "Name"),
    primary: findColumn_(header, "Primary Muscles"),
    secondary: findColumn_(header, "Secondary Muscles"),
  };

  const lastRow = sheet.getLastRow();
  const rowByName = {};
  if (lastRow >= 2) {
    const names = sheet.getRange(2, col.name + 1, lastRow - 1, 1).getDisplayValues();
    names.forEach((r, i) => {
      const n = String(r[0] || "").trim().toLowerCase();
      if (n) rowByName[n] = i + 2;
    });
  }

  let updated = 0;
  EXERCISE_MUSCLE_DATA_.forEach(([name, , , primary, secondary]) => {
    const row = rowByName[name.toLowerCase()];
    if (!row) return; // not on the sheet yet — seedExerciseMuscleData() handles adding it
    sheet.getRange(row, col.primary + 1).setValue(primary.join(","));
    sheet.getRange(row, col.secondary + 1).setValue(secondary.join(","));
    updated++;
  });
  Logger.log("Upgraded Primary/Secondary Muscles on " + updated + " exercise(s) to the v2 fine-grained keys.");
}

/**
 * One-time helper — run manually from the Apps Script editor to create the
 * "Grocery Items" tab the family grocery list needs. Safe to re-run.
 */
function setupGrocerySheet() {
  getOrCreateSheetByName_(GROCERY_SHEET_NAME, ["ID", "Surname", "Item", "Added By", "Added At"]);
  Logger.log("Grocery sheet ready.");
}

function getOrCreateSheetByName_(name, headers) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(name);
  if (!sheet) {
    sheet = ss.insertSheet(name);
    sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
    sheet.setFrozenRows(1);
  }
  return sheet;
}

/** Visiting the deployed URL directly in a browser hits this — confirms the deployment is live. */
function doGet(e) {
  if (e && e.parameter && e.parameter.supabaseNonce) return jsonResponse_(supabaseNonceReply_(e.parameter.supabaseNonce, e.parameter.action));
  return jsonResponse_({ status: "ok", message: "MaxFit check-in API is running.", version: BACKEND_VERSION });
}

// Which sheet column each check-in "sessionType" decrements.
const SESSION_TYPE_COLUMNS = {
  "group": "Group Sessions Remaining",
  "one-on-one": "1 on 1 Remaining",
  "duo": "Duo Remaining", // two people, one coach; its own balance, bought and booked separately from 1-on-1s
};
const SESSION_TYPE_NOTES = {
  "group": "Group",
  "one-on-one": "1-on-1",
  "duo": "Duo",
};

/**
 * The real PIN value is never in this file — this repo is public on
 * GitHub, so anything written here is world-readable. It's stored instead
 * as a Script Property, set via Project Settings > Script Properties in
 * the Apps Script editor (key: STAFF_PIN), which lives only in your
 * Google account, not in git.
 */
function checkPin_(pin) {
  const expected = PropertiesService.getScriptProperties().getProperty("STAFF_PIN");
  if (!expected) return true; // no PIN configured yet — don't lock everyone out by accident
  return String(pin || "").trim() === expected;
}

/**
 * Same idea as checkPin_ but a separate Script Property (key: GROCERY_CODE)
 * — one shared code the whole family uses, unrelated to staff PIN access.
 */
function checkGroceryCode_(code) {
  const expected = PropertiesService.getScriptProperties().getProperty("GROCERY_CODE");
  if (!expected) return true; // not configured yet — don't lock everyone out by accident
  return String(code || "").trim() === expected;
}

/**
 * Single POST endpoint, dispatched by payload.action. checkin.js doesn't
 * send an action (predates this), so "checkin" is the default — anything
 * else (currently just "signup") must say so explicitly.
 */
// Stage 2 (2026-12-30, Max: "Keep the sheet"): the Sheet stays where Max edits clients; Supabase holds a fast
// copy of Sessions Remaining that the pages read. These actions change that tab, so the copy is refreshed
// straight after them; hand edits and other scripts are caught by syncClientsMirror() (installClientsMirror()).
const CLIENT_MIRROR_ACTIONS_ = ["checkin", "selfSignup", "setClientStatus", "addClient", "paymentReturn"];

function doPost(e) {
  const out = doPostRoute_(e);
  try {
    const action = JSON.parse(e.postData.contents).action || "checkin";
    if (CLIENT_MIRROR_ACTIONS_.indexOf(action) >= 0) pushClientsMirror_(false);
  } catch (err) {
    // never fails the request it follows
  }
  return out;
}

function doPostRoute_(e) {
  let payload;
  try {
    payload = JSON.parse(e.postData.contents);
  } catch (err) {
    return jsonResponse_({ status: "error", message: "Bad request." });
  }

  const action = payload.action || "checkin";
  // Training lives on Supabase once Max flips the switch (stage 1, 2026-12-20): a page
  // that still posts here (an old copy, a phone that hasn't refreshed) is passed along,
  // so nothing gets written to the old tabs by mistake.
  if (SUPABASE_TRAINING_ACTIONS_.indexOf(action) >= 0 && trainingOnSupabase_()) {
    return ContentService.createTextOutput(supabasePost_(payload)).setMimeType(ContentService.MimeType.JSON);
  }
  if (action === "signup") {
    return withLock_(() => handleSignup_(payload));
  }
  if (action === "selfSignup") {
    return withLock_(() => handleSelfSignup_(payload));
  }
  // Clients vs app members (2026-11-05): Max's PIN-gated Make client / Move to
  // app members, the PIN-gated list of who asked to train, and an app member
  // tapping "Become a member" (public, like sign-up; it only appends a log row).
  if (action === "setClientStatus") {
    return withLock_(() => handleSetClientStatus_(payload));
  }
  if (action === "peopleInfo") {
    return handlePeopleInfo_(payload); // read-only, so no lock
  }
  if (action === "memberRequest") {
    return withLock_(() => handleMemberRequest_(payload));
  }
  // Max (PIN) adds a person from the coach "Add a client" page (2026-11-18).
  if (action === "addClient") {
    return withLock_(() => handleAddClient_(payload));
  }
  if (action === "assignWorkout") {
    return withLock_(() => handleAssignWorkout_(payload));
  }
  if (action === "addExercise") {
    return withLock_(() => handleAddExercise_(payload));
  }
  if (action === "setProgramWeek") {
    return withLock_(() => handleSetProgramWeek_(payload));
  }
  // A client picks THIS week's A or B (and an A week's order) from their own app (2026-12-21): no PIN, like saving sets.
  if (action === "setWeekChoice") {
    return withLock_(() => handleSetWeekChoice_(payload));
  }
  if (action === "reorderWorkouts") {
    return withLock_(() => handleReorderWorkouts_(payload));
  }
  if (action === "deleteWorkout") {
    return withLock_(() => handleDeleteWorkout_(payload));
  }
  if (action === "saveWorkoutSession") {
    return withLock_(() => handleSaveWorkoutSession_(payload));
  }
  if (action === "addGym") {
    return withLock_(() => handleAddGym_(payload));
  }
  if (action === "bookingInfo") {
    return handleBookingInfo_(payload); // read-only, so no lock
  }
  if (action === "paymentReturn") {
    return handlePaymentReturn_(payload); // asks Stripe first, then takes the lock itself for the sheet work
  }
  if (action === "bookSession") {
    return withLock_(() => handleBookSession_(payload));
  }
  if (action === "cancelBooking") {
    return withLock_(() => handleCancelBooking_(payload));
  }
  // Max creating a booking himself (card/book-staff.html, his card's Coach
  // Tools only) — STAFF_PIN + any client by slug, same slot/eligibility
  // rules and the same client confirmation email as self-service.
  if (action === "coachBookingInfo") {
    return handleCoachBookingInfo_(payload);
  }
  if (action === "coachBookSession") {
    return withLock_(() => handleCoachBookSession_(payload));
  }
  // The coach overview's upcoming sessions (staff PIN, read-only).
  if (action === "coachUpcoming") {
    return handleCoachUpcoming_(payload);
  }
  // The client's booking code for the check-in screen (staff PIN, read-only).
  if (action === "checkinBookingCode") {
    return handleCheckinBookingCode_(payload);
  }
  if (action === "checkGroceryCode") {
    return handleCheckGroceryCode_(payload);
  }
  if (action === "addGroceryItem") {
    return withLock_(() => handleAddGroceryItem_(payload));
  }
  if (action === "deleteGroceryItem") {
    return withLock_(() => handleDeleteGroceryItem_(payload));
  }
  // Only the check-in page sends no action at all, so that's the only thing
  // that should ever land in the check-in handler. Anything else is a page
  // asking for an action this deployment doesn't know — better an honest
  // error than quietly being treated as a check-in.
  if (action !== "checkin") {
    return jsonResponse_({ status: "error", message: "Unknown action." });
  }
  return withLock_(() => handleCheckIn_(payload));
}

/**
 * Every handler above that mutates the sheet does a read, then a delete,
 * then a write, as separate steps — if two requests overlap (a client
 * saving a workout while the coach edits it in the builder, two family
 * members hitting the grocery list at once, even just a page firing a
 * request twice), the second one can act on row numbers the first one just
 * shifted or deleted out from under it. That's exactly the shape of an
 * intermittent, hard-to-reproduce "it just didn't save" bug. A script-wide
 * lock serializes every write so only one request touches the sheet at a
 * time; the rest queue briefly rather than racing. If the wait times out
 * (10s — should only happen under genuinely heavy concurrent load), it
 * fails with a clear, visible error instead of silently corrupting data.
 */
function withLock_(fn) {
  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(10000);
  } catch (err) {
    return jsonResponse_({ status: "error", message: "Server's busy right now — try again in a moment." });
  }
  try {
    return fn();
  } finally {
    lock.releaseLock();
  }
}

function handleCheckIn_(payload) {
  if (!checkPin_(payload.pin)) {
    return jsonResponse_({ status: "unauthorized" });
  }

  const token = String(payload.token || "").trim();
  const sessionType = String(payload.sessionType || "").trim();
  const freeSession = Boolean(payload.freeSession);
  if (!token) {
    return jsonResponse_({ status: "error", message: "Missing token." });
  }
  if (!SESSION_TYPE_COLUMNS[sessionType]) {
    return jsonResponse_({ status: "error", message: "Missing or invalid sessionType." });
  }

  const sheet = getSheetByGid_(SESSIONS_SHEET_GID);
  const data = sheet.getDataRange().getValues();
  const header = data[0];
  const col = {
    name: findColumn_(header, "Name"),
    package: findColumn_(header, "Package Type"),
    sessions: findColumn_(header, SESSION_TYPE_COLUMNS[sessionType]),
    lastAttended: findColumn_(header, "Last Attended"),
    checkInToken: findColumn_(header, "Check-in Token"),
    totalAttended: findColumn_(header, "Total Classes Attended"),
    paidSessions: findColumn_(header, "Paid Sessions"),
    freeOwed: findColumn_(header, "Free Session Owed"), // set by a Fuel or referral punch
  };

  if (col.checkInToken < 0) {
    return jsonResponse_({ status: "error", message: 'Sheet has no "Check-in Token" column.' });
  }
  if (col.sessions < 0) {
    return jsonResponse_({ status: "error", message: 'Sheet has no "' + SESSION_TYPE_COLUMNS[sessionType] + '" column.' });
  }

  let rowIndex = -1;
  for (let i = 1; i < data.length; i++) {
    if (String(data[i][col.checkInToken]).trim() === token) {
      rowIndex = i;
      break;
    }
  }

  if (rowIndex < 0) {
    return jsonResponse_({ status: "invalid" });
  }

  const row = data[rowIndex];
  const today = Utilities.formatDate(new Date(), TIMEZONE, "yyyy-MM-dd");

  // Guards once per day, not once per session type — a member checking in
  // for both a group class and a 1-on-1 on the same day would incorrectly
  // get blocked on the second one. Simpler tradeoff accepted for now;
  // revisit with a per-type guard (e.g. scanning the attendance log
  // instead of this single cell) if that turns out to matter in practice.
  const lastAttendedRaw = col.lastAttended >= 0 ? row[col.lastAttended] : "";
  const lastAttendedStr = lastAttendedRaw instanceof Date
    ? Utilities.formatDate(lastAttendedRaw, TIMEZONE, "yyyy-MM-dd")
    : String(lastAttendedRaw || "").trim();

  if (lastAttendedStr === today) {
    return jsonResponse_({ status: "already-checked-in" });
  }

  const packageType = String(row[col.package] || "").toLowerCase();
  const isUnlimited = packageType.indexOf("unlimited") >= 0;
  const sessionsRaw = String(row[col.sessions] || "").trim();
  const sessionsNum = Number(sessionsRaw);
  const hasNumericSessions = sessionsRaw !== "" && Number.isFinite(sessionsNum);

  let newSessions = null;
  if (!freeSession && !isUnlimited && hasNumericSessions) {
    if (sessionsNum <= 0) {
      return jsonResponse_({ status: "no-sessions" });
    }
    newSessions = sessionsNum - 1;
    sheet.getRange(rowIndex + 1, col.sessions + 1).setValue(newSessions);
  } else if (hasNumericSessions) {
    newSessions = sessionsNum; // free session, or unlimited — count stays as-is
  }
  // Unlimited plan, free session, or blank for this session type: skip the
  // decrement, still log the visit below.

  if (col.lastAttended >= 0) {
    sheet.getRange(rowIndex + 1, col.lastAttended + 1).setValue(today);
  }

  // A bonus punch (FUEL or a referral) completed their card and this is the
  // free session it earned — it's been used now.
  if (freeSession && col.freeOwed >= 0 && String(row[col.freeOwed] || "").trim().toUpperCase() === "Y") {
    sheet.getRange(rowIndex + 1, col.freeOwed + 1).setValue("");
  }

  let totalAttended = null;
  if (col.totalAttended >= 0) {
    const totalRaw = String(row[col.totalAttended] || "").trim();
    const totalNum = Number(totalRaw);
    totalAttended = (totalRaw !== "" && Number.isFinite(totalNum) ? totalNum : 0) + 1;
    sheet.getRange(rowIndex + 1, col.totalAttended + 1).setValue(totalAttended);
  }

  // Duo: who trained with them. A member (picked by slug) also gets a loyalty
  // punch on their own card; someone who isn't a member is just named in the note.
  let partnerName = "";
  let partnerRowIndex = -1;
  if (sessionType === "duo") {
    const partnerSlug = String(payload.partner || "").trim().toLowerCase();
    const ownSlug = slugify_(row[col.name]);
    if (partnerSlug && partnerSlug !== ownSlug) {
      for (let i = 1; i < data.length; i++) {
        if (slugify_(data[i][col.name]) === partnerSlug) {
          partnerRowIndex = i;
          partnerName = String(data[i][col.name]).trim();
          break;
        }
      }
    }
    if (!partnerName) partnerName = cleanNote_(String(payload.partnerName || "").trim(), 60);
  }

  const attendanceSheet = getSheetByGid_(ATTENDANCE_SHEET_GID);
  const attendanceHeader = attendanceSheet.getDataRange().getValues()[0];
  const aCol = {
    date: findColumn_(attendanceHeader, "Date"),
    clientName: findColumn_(attendanceHeader, "Client Name"),
    attended: findColumn_(attendanceHeader, "Attended (Y/N)"),
    notes: findColumn_(attendanceHeader, "Notes"),
  };
  // Class Time and Location are deliberately left blank — this is a walk-in
  // scan check-in, not tied to a scheduled class slot. Flagged back to Max
  // to confirm whether those columns should apply here at all.
  const newRow = new Array(attendanceHeader.length).fill("");
  if (aCol.date >= 0) newRow[aCol.date] = today;
  if (aCol.clientName >= 0) newRow[aCol.clientName] = row[col.name];
  if (aCol.attended >= 0) newRow[aCol.attended] = "Y";
  if (aCol.notes >= 0) {
    newRow[aCol.notes] = SESSION_TYPE_NOTES[sessionType] + (partnerName ? " with " + partnerName : "") + (freeSession ? " — Free Session" : "");
  }
  attendanceSheet.appendRow(newRow);

  // "Paid Sessions" only counts real, paid attendance — a free bonus
  // session (freeSession) doesn't pay their referrer anything. The referral
  // payout runs right here, once per paid session, group or 1-on-1.
  let paidSessionsCount = null;
  if (!freeSession && col.paidSessions >= 0) {
    const paidRaw = String(row[col.paidSessions] || "").trim();
    const paidNum = Number(paidRaw);
    paidSessionsCount = (paidRaw !== "" && Number.isFinite(paidNum) ? paidNum : 0) + 1;
    sheet.getRange(rowIndex + 1, col.paidSessions + 1).setValue(paidSessionsCount);

    maybeApplyReferralBonus_(sheet, rowIndex + 1);
    markReferralCounted_(sheet, rowIndex + 1, paidSessionsCount);
  }

  let partnerPunched = false;
  if (partnerRowIndex >= 0) {
    try {
      const partnerHeader = ensureColumns_(sheet, [MANUAL_PUNCHES_COLUMN, "Free Session Owed"]);
      addManualSessionPunch_(sheet, sessionsReferralColumns_(partnerHeader), partnerRowIndex + 1);
      partnerPunched = true;
    } catch (err) {
      Logger.log("Duo partner punch failed: " + err); // the check-in itself is done
    }
  }

  // Down to their last session (2026-12-25): a phone notification to the client, held until Max turns client notices on.
  if (newSessions === 1 && !freeSession && !isUnlimited) {
    const lowSlug = slugify_(row[col.name]);
    pushQueue_([{ key: "low:" + lowSlug + ":" + today, to: lowSlug, kind: "low", title: "1 session left",
      body: "You have one session left with Max. You can buy more on your booking page whenever you're ready.", url: bookingPageUrl_(lowSlug) }]);
  }

  return jsonResponse_({
    status: "success",
    sessionsRemaining: newSessions,
    totalAttended: totalAttended,
    freeSession: freeSession,
    partnerPunched: partnerPunched,
  });
}

/**
 * Public sign-up form submission (join.html). Adds a new row to a
 * dedicated "Leads" tab — Name/Phone/Email, today's date, and Referred By
 * — kept entirely separate from Sessions Remaining, which stays paying
 * clients only. A lead with Referred By filled in is owed a free 1-on-1
 * in person; Max delivers that, then manually creates their real row in
 * Sessions Remaining afterward (typing Referred By in himself at that
 * point), same as any other new member.
 *
 */
function handleSignup_(payload) {
  // Honeypot: a real visitor never fills this (it's not a visible field
  // in join.html). A bot filling every field blind will. Pretend success
  // so it doesn't learn to try something else.
  if (payload.website) {
    return jsonResponse_({ status: "success" });
  }

  const name = String(payload.name || "").trim();
  const phone = String(payload.phone || "").trim();
  const email = String(payload.email || "").trim();
  const goals = String(payload.goals || "").trim();
  const referralCode = String(payload.referralCode || "").trim();
  const program = LEAD_INTERESTS[String(payload.interest || "").trim()] || "";
  const extraKeys = (Array.isArray(payload.extras) ? payload.extras : []).map((k) => String(k)).filter((k, i, all) => LEAD_EXTRAS[k] && all.indexOf(k) === i);
  // Interested In reads like "Boxing coaching + Mobile (at their home or a park) + Gloves or MaxFit gear".
  const interest = [program].concat(extraKeys.map((k) => LEAD_EXTRAS[k])).filter(Boolean).join(" + ");
  const suburb = extraKeys.indexOf("mobile") >= 0 ? cleanNote_(String(payload.suburb || "").trim(), 60) : "";
  const partnerName = cleanNote_(String(payload.partnerName || "").trim(), 80);
  // join.js also says which tagged link (?src=) and which site the visitor
  // came from; the wording for Max is worked out below, after the referrer
  // has been looked up.
  const cameFrom = {
    referralCode: referralCode,
    src: payload.src,
    fromHost: payload.fromHost,
  };

  if (!name || (!phone && !email)) {
    return jsonResponse_({ status: "error", message: "Missing name and contact details." });
  }

  const leadsSheet = getSheetByGid_(LEADS_SHEET_GID);
  const leadsHeader = leadsSheet.getRange(1, 1, 1, leadsSheet.getLastColumn()).getValues()[0];
  const col = {
    name: findColumn_(leadsHeader, "Name"),
    phone: findColumn_(leadsHeader, "Phone"),
    email: findColumn_(leadsHeader, "Email"),
    signupDate: findColumn_(leadsHeader, "Sign-up Date"),
    referredBy: findColumn_(leadsHeader, "Referred By"),
    goals: findColumn_(leadsHeader, "Goals / Notes"),
  };

  // Duplicate check spans both Leads and Sessions Remaining, so someone
  // who's already a client (or already enquired) doesn't get a second
  // lead entry just because a friend sent them the link too.
  if (email && isEmailAlreadyPresent_(leadsSheet, col.email, email)) {
    return jsonResponse_({ status: "duplicate" });
  }
  if (email) {
    const sessionsSheet = getSheetByGid_(SESSIONS_SHEET_GID);
    const sessionsHeader = sessionsSheet.getRange(1, 1, 1, sessionsSheet.getLastColumn()).getValues()[0];
    const sessionsEmailCol = findColumn_(sessionsHeader, "Email");
    if (isEmailAlreadyPresent_(sessionsSheet, sessionsEmailCol, email)) {
      return jsonResponse_({ status: "duplicate" });
    }
  }

  // ?ref= is a client's card id (the Refer a Friend QR on every client's
  // card). The Lead gets that client's name in Referred By.
  const referrerName = referralCode ? findClientNameBySlug_(referralCode) : "";
  cameFrom.referrerName = referrerName;
  const source = describeLeadSource_(cameFrom);

  // A "Source" column on the Leads tab records it for good (the email is
  // only a notification). It's added the first time it's needed; if that
  // ever fails the sign-up still goes through, just without the column.
  let header = leadsHeader;
  try {
    header = ensureColumns_(leadsSheet, [LEADS_SOURCE_COLUMN, LEADS_INTEREST_COLUMN, LEADS_PARTNER_COLUMN, LEADS_SUBURB_COLUMN]);
  } catch (err) {
    header = leadsHeader;
  }
  col.source = findColumn_(header, LEADS_SOURCE_COLUMN);
  col.interest = findColumn_(header, LEADS_INTEREST_COLUMN);
  col.partner = findColumn_(header, LEADS_PARTNER_COLUMN);
  col.suburb = findColumn_(header, LEADS_SUBURB_COLUMN);

  const today = Utilities.formatDate(new Date(), TIMEZONE, "yyyy-MM-dd");
  const newRow = new Array(header.length).fill("");
  if (col.name >= 0) newRow[col.name] = name;
  if (col.phone >= 0) newRow[col.phone] = phone;
  if (col.email >= 0) newRow[col.email] = email;
  if (col.signupDate >= 0) newRow[col.signupDate] = today;
  if (col.referredBy >= 0) newRow[col.referredBy] = referrerName;
  if (col.goals >= 0) newRow[col.goals] = goals;
  if (col.source >= 0) newRow[col.source] = source.label;
  if (col.interest >= 0) newRow[col.interest] = interest;
  if (col.partner >= 0) newRow[col.partner] = program === LEAD_INTERESTS.duo ? partnerName : "";
  if (col.suburb >= 0) newRow[col.suburb] = suburb;
  leadsSheet.appendRow(newRow);

  notifyNewLead_({ name, phone, email, goals, referrerName, source, interest, suburb, mobile: extraKeys.indexOf("mobile") >= 0, partnerName: program === LEAD_INTERESTS.duo ? partnerName : "" });

  return jsonResponse_({ status: "success", referrerName: referrerName });
}

/**
 * Self-serve account creation (signup.html, 2026-10-26) — for "people I
 * don't know or train" to get a real, working account with zero manual
 * work from Max, not an enquiry he reviews first (that's handleSignup_,
 * above — a different page, a different intent). This is the automated
 * version of the three things Max used to do by hand for every new client:
 * type their row into Sessions Remaining, run backfillTokens() for their
 * Check-in Token, and run issueBookingCodes() for their personal code.
 * They start at 0 sessions — buying their first package happens from their
 * own card afterward (the Buy-anytime booking flow), same as any client
 * topping up, not as part of signing up.
 */
// ---------------------------------------------------------------------------
// Clients vs app members (2026-11-05, Max). Max decides who is a client: a
// "Client" column (Yes / No) on the Sessions Remaining tab, changed only by
// him (in the Sheet, or Make client / Move to app members on the coach pages,
// which need STAFF_PIN). Nothing moves tabs and nothing is automatic. A
// "Joined Via" column says how an app member arrived (self sign-up writes it).
// "Become a member" taps are logged on a private Member Requests tab in the
// MaxFit Bookings sheet, so names and times aren't on the public CRM.
// ---------------------------------------------------------------------------

const CLIENT_COLUMN = "Client";
const JOINED_VIA_COLUMN = "Joined Via";
const MEMBER_REQUESTS_TAB = "Member Requests";
const MEMBER_REQUESTS_HEADER = ["When", "Slug", "Name", "Timestamp"];
const MEMBER_REQUEST_REPEAT_MS = 10 * 60 * 1000; // a second tap inside this window isn't logged again
const FIRST_CLIENT_SLUGS = ["beccampbell", "seancampbell"];

/**
 * One-time sort, run from the editor. Adds the Client and Joined Via columns,
 * marks Bec Campbell and Sean Campbell as clients (Yes) and every other named
 * row as an app member (No). Only fills cells that are blank, so running it
 * again never undoes a choice Max has made since.
 */
function setupClientStatus() {
  const sheet = getSheetByGid_(SESSIONS_SHEET_GID);
  const header = ensureColumns_(sheet, [CLIENT_COLUMN, JOINED_VIA_COLUMN]);
  const nameCol = findColumn_(header, "Name");
  const clientCol = findColumn_(header, CLIENT_COLUMN);
  const lastRow = sheet.getLastRow();
  let clients = 0;
  let members = 0;
  if (lastRow >= 2) {
    const names = sheet.getRange(2, nameCol + 1, lastRow - 1, 1).getValues();
    const current = sheet.getRange(2, clientCol + 1, lastRow - 1, 1).getValues();
    const next = current.map(function (cell, i) {
      const name = String(names[i][0] || "").trim();
      if (!name) return [cell[0]];
      if (String(cell[0] || "").trim()) return [cell[0]];
      return [FIRST_CLIENT_SLUGS.indexOf(slugify_(name)) >= 0 ? "Yes" : "No"];
    });
    sheet.getRange(2, clientCol + 1, lastRow - 1, 1).setValues(next);
    next.forEach(function (cell, i) {
      if (!String(names[i][0] || "").trim()) return;
      if (String(cell[0]).trim().toLowerCase() === "yes") clients++;
      else members++;
    });
    sheet.getRange(2, clientCol + 1, lastRow - 1, 1).setDataValidation(
      SpreadsheetApp.newDataValidation().requireValueInList(["Yes", "No"], true).setAllowInvalid(true).build()
    );
  }
  const book = bookingBook_();
  if (book) bookingEnsureTab_(book, MEMBER_REQUESTS_TAB, MEMBER_REQUESTS_HEADER, [], ["When", "Slug", "Timestamp"]);
  Logger.log("Client status ready: " + clients + " client(s), " + members + " app member(s)." + (book ? "" : " (Run setupBooking first to get the Member Requests tab.)"));
}

/** Max (PIN) sets one person's Client cell to Yes or No. Nothing else about them changes. */
function handleSetClientStatus_(payload) {
  if (!checkPin_(payload.pin)) return jsonResponse_({ status: "unauthorized" });
  const slug = slugify_(payload.slug);
  if (!slug) return jsonResponse_({ status: "error", message: "Missing client." });
  const sheet = getSheetByGid_(SESSIONS_SHEET_GID);
  const header = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
  const col = { name: findColumn_(header, "Name"), client: findColumn_(header, CLIENT_COLUMN) };
  if (col.client < 0) return jsonResponse_({ status: "error", message: "Run setupClientStatus once first (Apps Script editor)." });
  const row = findClientRowBySlug_(sheet, col, slug);
  if (row < 0) return jsonResponse_({ status: "error", message: "Couldn't find that person on the sheet." });
  const isClient = payload.client === true || payload.client === "true";
  sheet.getRange(row, col.client + 1).setValue(isClient ? "Yes" : "No");
  SpreadsheetApp.flush();
  return jsonResponse_({ status: "success", client: isClient });
}

/** Max (PIN): each app member's latest "Become a member" tap, so the coach page can put them at the top. */
function handlePeopleInfo_(payload) {
  if (!checkPin_(payload.pin)) return jsonResponse_({ status: "unauthorized" });
  const requests = {};
  const book = bookingBook_();
  const sheet = book ? book.getSheetByName(MEMBER_REQUESTS_TAB) : null;
  if (sheet && sheet.getLastRow() >= 2) {
    const rows = sheet.getRange(2, 1, sheet.getLastRow() - 1, MEMBER_REQUESTS_HEADER.length).getValues();
    rows.forEach(function (r) {
      const slug = String(r[1] || "").trim();
      if (!slug) return;
      const when = String(r[3] || "").trim();
      const cur = requests[slug] || { count: 0, last: "" };
      cur.count++;
      if (when > cur.last) cur.last = when;
      requests[slug] = cur;
    });
  }
  return jsonResponse_({ status: "success", requests: requests });
}

/**
 * An app member taps "Become a member" on their card. Public (no PIN) like
 * sign-up, and it can only append one row to a private tab: it checks the
 * person exists and isn't a client, and ignores a repeat tap inside 10 minutes.
 * Never fails the page, since the message to Max opens either way.
 */
function handleMemberRequest_(payload) {
  const slug = slugify_(payload.slug);
  if (!slug) return jsonResponse_({ status: "success" });
  try {
    const sheet = getSheetByGid_(SESSIONS_SHEET_GID);
    const header = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
    const col = { name: findColumn_(header, "Name"), client: findColumn_(header, CLIENT_COLUMN) };
    const row = findClientRowBySlug_(sheet, col, slug);
    if (row < 0) return jsonResponse_({ status: "success" });
    if (col.client >= 0 && String(sheet.getRange(row, col.client + 1).getValue()).trim().toLowerCase() === "yes") {
      return jsonResponse_({ status: "success" }); // clients never see the button; ignore a stray tap
    }
    const name = String(sheet.getRange(row, col.name + 1).getValue() || "").trim();
    const book = bookingBook_();
    if (!book) return jsonResponse_({ status: "success" });
    const tab = bookingEnsureTab_(book, MEMBER_REQUESTS_TAB, MEMBER_REQUESTS_HEADER, [], ["When", "Slug", "Timestamp"]).sheet;
    const now = new Date();
    const last = tab.getLastRow();
    if (last >= 2) {
      const recent = tab.getRange(Math.max(2, last - 49), 1, last - Math.max(2, last - 49) + 1, MEMBER_REQUESTS_HEADER.length).getValues();
      const dupe = recent.some(function (r) {
        return String(r[1]) === slug && now.getTime() - new Date(String(r[3])).getTime() < MEMBER_REQUEST_REPEAT_MS;
      });
      if (dupe) return jsonResponse_({ status: "success" });
    }
    tab.getRange(last + 1, 1, 1, MEMBER_REQUESTS_HEADER.length).setValues([[Utilities.formatDate(now, TIMEZONE, "yyyy-MM-dd HH:mm"), slug, name, now.toISOString()]]);
    SpreadsheetApp.flush();
  } catch (err) {
    Logger.log("memberRequest failed: " + err);
  }
  return jsonResponse_({ status: "success" });
}

function handleSelfSignup_(payload) {
  // Honeypot, same idea as handleSignup_: invisible to a real visitor, so a
  // bot that fills every field blind trips it. Pretend success either way.
  if (payload.website) {
    return jsonResponse_({ status: "success" });
  }

  const name = cleanNote_(payload.name, 80);
  const email = bookingCleanEmail_(payload.email);
  const phone = cleanNote_(payload.phone, 30);

  if (!name) return jsonResponse_({ status: "error", message: "Enter your name." });
  if (!email) return jsonResponse_({ status: "error", message: "Enter a valid email." });

  const slug = slugify_(name);
  if (!slug) return jsonResponse_({ status: "error", message: "Enter your name." });

  const sheet = getSheetByGid_(SESSIONS_SHEET_GID);
  const header = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
  const col = {
    name: findColumn_(header, "Name"),
    signupDate: findColumn_(header, "Sign-up Date"),
    packageType: findColumn_(header, "Package Type"),
    groupRemaining: findColumn_(header, "Group Sessions Remaining"),
    oneOnOne: findColumn_(header, "1 on 1 Remaining"),
    token: findColumn_(header, "Check-in Token"),
    phone: findColumn_(header, "Phone"),
    email: findColumn_(header, "Email"),
    client: findColumn_(header, CLIENT_COLUMN), // -1 until setupClientStatus() has run
    joinedVia: findColumn_(header, JOINED_VIA_COLUMN),
  };
  if (col.name < 0 || col.token < 0) {
    return jsonResponse_({ status: "error", message: "Sign-ups aren't set up yet. Please message Max." });
  }

  // Same duplicate rule as handleSignup_: an existing client (by name-slug
  // or by email) gets told so, not a second row.
  const lastRow = sheet.getLastRow();
  if (lastRow >= 2) {
    const names = sheet.getRange(2, col.name + 1, lastRow - 1, 1).getValues().flat();
    if (names.some(function (n) { return n && slugify_(n) === slug; })) {
      return jsonResponse_({ status: "duplicate", message: "Looks like you already have an account — check your email for your card link, or message Max." });
    }
  }
  if (isEmailAlreadyPresent_(sheet, col.email, email)) {
    return jsonResponse_({ status: "duplicate", message: "That email already has an account — check your inbox for your card link, or message Max." });
  }

  const row = header.map(function () { return ""; });
  row[col.name] = name;
  if (col.signupDate >= 0) row[col.signupDate] = Utilities.formatDate(new Date(), TIMEZONE, "yyyy-MM-dd");
  if (col.packageType >= 0) row[col.packageType] = "Casual";
  if (col.groupRemaining >= 0) row[col.groupRemaining] = 0;
  if (col.oneOnOne >= 0) row[col.oneOnOne] = 0;
  row[col.token] = Utilities.getUuid();
  if (col.phone >= 0 && phone) row[col.phone] = phone;
  if (col.email >= 0) row[col.email] = email;
  // A stranger who signs up is an app member until Max says otherwise.
  if (col.client >= 0) row[col.client] = "No";
  if (col.joinedVia >= 0) row[col.joinedVia] = "Self sign-up";

  const target = sheet.getRange(sheet.getLastRow() + 1, 1, 1, row.length);
  target.setNumberFormat("@");
  target.setValues([row]);
  SpreadsheetApp.flush();

  // The row is saved, so nothing from here on may fail the signup — the
  // booking code, and both emails, only report back, same spirit as
  // bookSessionCore_'s "booking is saved, everything after just reports."
  let bookingCode = "";
  try {
    issueBookingCodes(); // re-scans the whole CRM; picks up this new row along with anyone else missing a code
    const book = bookingBook_();
    if (book) bookingCode = bookingStoredCode_(book, slug);
  } catch (err) {
    Logger.log("Self-signup booking code provisioning failed: " + err);
  }

  const cardUrl = bookingCode ? bookingCardLink_(slug, bookingCode, "") : BOOKING_SITE_URL + "/card/?id=" + encodeURIComponent(slug);
  try {
    MailApp.sendEmail({
      to: email,
      subject: "Welcome to MaxFit — your card is ready",
      body: [
        "Hi " + name.split(" ")[0] + ",",
        "",
        "You're all set. Here's your MaxFit card — open it and add it to your home screen so it's always one tap away:",
        cardUrl,
        "",
        bookingCode ? "This link remembers your booking code (" + bookingCode + "), so please keep it to yourself." : "",
        "",
        "See you soon,",
        "Max",
      ].filter(function (line) { return line !== ""; }).join("\n"),
    });
  } catch (err) {
    Logger.log("Self-signup welcome email failed: " + err);
  }

  try {
    MailApp.sendEmail({
      to: BOOKING_NOTIFY_DEFAULT,
      subject: "New sign-up: " + name,
      body: [
        name + " created their own MaxFit account — nothing for you to do.",
        "Card: " + cardUrl,
        email ? "Email: " + email : "",
        phone ? "Phone: " + phone : "",
      ].filter(function (line) { return line !== ""; }).join("\n"),
    });
  } catch (err) {
    Logger.log("Self-signup notify failed: " + err);
  }
  pushToMax_("signup", "signup:" + slug, "New sign-up: " + name, "Made their own MaxFit account. Nothing for you to do.", PUSH_COACH_URL_ + "clients.html");

  return jsonResponse_({ status: "success", cardUrl: cardUrl });
}

/**
 * Max (PIN) adds one person from the coach "Add a client" page (2026-11-18):
 * the same row a self sign-up makes, plus the choices Max makes at the door.
 * Everything after the row is saved only reports back (booking code, welcome
 * email), so a hiccup there never loses the person.
 *
 *   name (required), email, phone, client (true = Client Yes, false = app
 *   member), oneOnOne / group (starting sessions, 0-200 each),
 *   firstFree (true sets Free Session Owed = Y, so check-in offers the free
 *   session), referredBy (an existing person's name; written to the Referred
 *   By cell so their paid sessions earn that person punches), sendEmail.
 * A duplicate name (by slug) or email is refused, like self sign-up.
 */
function handleAddClient_(payload) {
  if (!checkPin_(payload.pin)) return jsonResponse_({ status: "unauthorized" });

  const name = cleanNote_(payload.name, 80);
  const emailRaw = String(payload.email || "").trim();
  const email = emailRaw ? bookingCleanEmail_(emailRaw) : "";
  const phone = cleanNote_(payload.phone, 30);
  if (!name) return jsonResponse_({ status: "error", message: "Enter their name." });
  if (emailRaw && !email) return jsonResponse_({ status: "error", message: "That email doesn't look right." });
  const slug = slugify_(name);
  if (!slug) return jsonResponse_({ status: "error", message: "Enter their name." });

  const count = function (v) {
    const n = Math.floor(Number(v) || 0);
    return n < 0 ? 0 : n > 200 ? 200 : n;
  };
  const oneOnOne = count(payload.oneOnOne);
  const group = count(payload.group);
  const isClient = payload.client === true || payload.client === "true";
  const firstFree = payload.firstFree === true || payload.firstFree === "true";
  const wantEmail = payload.sendEmail !== false && payload.sendEmail !== "false";
  const referredByRaw = cleanNote_(payload.referredBy, 80);

  const sheet = getSheetByGid_(SESSIONS_SHEET_GID);
  // The columns this adds to (they self-heal like everywhere else).
  const extra = [CLIENT_COLUMN, JOINED_VIA_COLUMN];
  if (firstFree) extra.push("Free Session Owed");
  if (referredByRaw) extra.push("Referred By");
  const header = ensureColumns_(sheet, extra);
  const col = {
    name: findColumn_(header, "Name"),
    signupDate: findColumn_(header, "Sign-up Date"),
    packageType: findColumn_(header, "Package Type"),
    groupRemaining: findColumn_(header, "Group Sessions Remaining"),
    oneOnOneCol: findColumn_(header, "1 on 1 Remaining"),
    token: findColumn_(header, "Check-in Token"),
    phone: findColumn_(header, "Phone"),
    email: findColumn_(header, "Email"),
    client: findColumn_(header, CLIENT_COLUMN),
    joinedVia: findColumn_(header, JOINED_VIA_COLUMN),
    freeOwed: findColumn_(header, "Free Session Owed"),
    referredBy: findColumn_(header, "Referred By"),
  };
  if (col.name < 0 || col.token < 0) {
    return jsonResponse_({ status: "error", message: "The Sessions Remaining tab needs Name and Check-in Token columns." });
  }

  const lastRow = sheet.getLastRow();
  if (lastRow >= 2) {
    const names = sheet.getRange(2, col.name + 1, lastRow - 1, 1).getValues().flat();
    if (names.some(function (n) { return n && slugify_(n) === slug; })) {
      return jsonResponse_({ status: "duplicate", message: "Someone called " + name + " is already on the sheet." });
    }
  }
  if (email && isEmailAlreadyPresent_(sheet, col.email, email)) {
    return jsonResponse_({ status: "duplicate", message: "That email is already on the sheet for someone else." });
  }

  // Who referred them: must be a real person already on the sheet, so a typo
  // never silently earns nobody anything.
  let referrerName = "";
  if (referredByRaw) {
    const refRow = findClientRowBySlug_(sheet, col, referredByRaw);
    if (refRow < 0) {
      return jsonResponse_({ status: "error", message: "I can't find " + referredByRaw + " on the sheet. Check the spelling, or clear that box." });
    }
    referrerName = String(sheet.getRange(refRow, col.name + 1).getValue() || "").trim();
    if (slugify_(referrerName) === slug) {
      return jsonResponse_({ status: "error", message: "They can't refer themselves." });
    }
  }

  const row = header.map(function () { return ""; });
  row[col.name] = name;
  if (col.signupDate >= 0) row[col.signupDate] = Utilities.formatDate(new Date(), TIMEZONE, "yyyy-MM-dd");
  if (col.packageType >= 0) row[col.packageType] = "Casual";
  if (col.groupRemaining >= 0) row[col.groupRemaining] = group;
  if (col.oneOnOneCol >= 0) row[col.oneOnOneCol] = oneOnOne;
  row[col.token] = Utilities.getUuid();
  if (col.phone >= 0 && phone) row[col.phone] = phone;
  if (col.email >= 0 && email) row[col.email] = email;
  if (col.client >= 0) row[col.client] = isClient ? "Yes" : "No";
  if (col.joinedVia >= 0) row[col.joinedVia] = "Added by Max";
  if (col.freeOwed >= 0 && firstFree) row[col.freeOwed] = "Y";
  if (col.referredBy >= 0 && referrerName) row[col.referredBy] = referrerName;

  const target = sheet.getRange(sheet.getLastRow() + 1, 1, 1, row.length);
  target.setNumberFormat("@");
  target.setValues([row]);
  SpreadsheetApp.flush();

  // Saved. From here nothing may fail the add.
  let bookingCode = "";
  try {
    issueBookingCodes();
    const book = bookingBook_();
    if (book) bookingCode = bookingStoredCode_(book, slug);
  } catch (err) {
    Logger.log("Add client: booking code provisioning failed: " + err);
  }
  const cardUrl = bookingCode ? bookingCardLink_(slug, bookingCode, "") : BOOKING_SITE_URL + "/card/?id=" + encodeURIComponent(slug);

  let emailed = false;
  if (email && wantEmail) {
    try {
      MailApp.sendEmail({
        to: email,
        subject: "Welcome to MaxFit — your card is ready",
        body: [
          "Hi " + name.split(" ")[0] + ",",
          "",
          "Max has set up your MaxFit card. Open this link and add it to your home screen so it's always one tap away:",
          cardUrl,
          "",
          firstFree ? "Your first session is free." : "",
          bookingCode ? "The link remembers your booking code (" + bookingCode + "), so please keep it to yourself." : "",
          "",
          "See you soon,",
          "Max",
        ].filter(function (line, i, all) { return line !== "" || (i > 0 && all[i - 1] !== ""); }).join("\n"),
      });
      emailed = true;
    } catch (err) {
      Logger.log("Add client: welcome email failed: " + err);
    }
  }

  return jsonResponse_({
    status: "success",
    name: name,
    slug: slug,
    client: isClient,
    cardUrl: cardUrl,
    bookingCode: bookingCode,
    emailed: emailed,
    text: "Hi " + name.split(" ")[0] + ", here's your MaxFit card. Open it and add it to your home screen: " + cardUrl,
  });
}

// Header of the Leads column that records where each sign-up came from.
const LEADS_SOURCE_COLUMN = "Source";
// What the visitor said they are after (join.html), and for a duo the second person's name.
const LEADS_INTEREST_COLUMN = "Interested In";
const LEADS_PARTNER_COLUMN = "Duo Partner";
const LEAD_INTERESTS = {
  "one-on-one": "One-on-one",
  "duo": "Duo",
  "group": "Group classes",
  "online": "Online coaching",
  "boxing": "Boxing coaching",
};
// Ticks beside it on join.html (2026-12-13). Both are written into Interested In after the program.
const LEAD_EXTRAS = {
  mobile: "Mobile (at their home or a park)",
  gear: "Gloves or MaxFit gear",
};
// Where Max would travel to, only when Mobile is ticked. Never blocks a sign-up: Max decides.
const LEADS_SUBURB_COLUMN = "Suburb";

// ?src=<tag> on a link Max shares himself (join.html?src=instagram) shows up
// in the lead email under the name here. A tag that isn't listed still works:
// it's shown as typed, so no code change is needed to start using a new one.
const LEAD_SOURCE_TAGS = {
  instagram: "Instagram",
  ig: "Instagram",
  facebook: "Facebook",
  fb: "Facebook",
  google: "Google Business Profile",
  gbp: "Google Business Profile",
  maps: "Google Maps",
  flyer: "Flyer",
  poster: "Poster",
  businesscard: "Business card",
  text: "Text message",
  sms: "Text message",
  whatsapp: "WhatsApp",
  email: "Email",
  tiktok: "TikTok",
  boxing: "Boxing section",
  mobile: "I come to you section",
};

/**
 * Where a sign-up came from, in plain words, for the lead email and the
 * Leads tab. `info` is { referralCode, referrerName, src, fromHost }:
 *   - referralCode: ?ref= on the link, i.e. a client's Refer a Friend QR
 *     code or share link. referrerName is who it belongs to ("" if the code
 *     doesn't match a client, for example after a client was renamed).
 *   - src: a ?src= tag on a link Max made himself.
 *   - fromHost: the site the visitor's browser says they clicked from
 *     ("" when it says nothing, which is normal for QR codes and texts).
 *     undefined means an older copy of the sign-up page that doesn't send it.
 * Returns { label, text }: label is short (the Source cell, the email
 * subject), text is the full sentence for the email body.
 *
 * Everything from the visitor is cut down to letters, digits and . _ - before
 * it is used, since this endpoint is public and these values go into a sheet
 * cell and an email.
 */
function describeLeadSource_(info) {
  const clean = function (value, maxLen) {
    return String(value == null ? "" : value).toLowerCase().replace(/[^a-z0-9._-]/g, "").slice(0, maxLen);
  };
  const code = clean(info.referralCode, 40);
  const tag = clean(info.src, 30);
  const host = clean(info.fromHost, 60);

  if (code) {
    if (info.referrerName) {
      return {
        label: "QR code (" + info.referrerName + ")",
        text: "Scanned " + info.referrerName + "'s Refer a Friend QR code (or tapped their share link)",
      };
    }
    return {
      label: "QR code (client not found)",
      text: "A Refer a Friend QR code or share link that doesn't match any client (code: " + code + ")",
    };
  }

  if (tag) {
    const named = LEAD_SOURCE_TAGS[tag];
    if (named) return { label: named, text: named + ' (a link you tagged "' + tag + '")' };
    return { label: "Tag: " + tag, text: 'A link you tagged "' + tag + '"' };
  }

  if (host === "maxfit.now" || host === "www.maxfit.now") {
    return { label: "Website", text: "Filled out the form on the maxfit.now website" };
  }
  if (host === "mail.google.com") {
    return { label: "Gmail", text: "A link in an email (opened from Gmail)" };
  }
  if (/(^|\.)instagram\.com$/.test(host)) {
    return { label: "Instagram", text: "A link on Instagram (not tagged, so it could be your bio or someone's post)" };
  }
  if (/(^|\.)facebook\.com$/.test(host)) {
    return { label: "Facebook", text: "A link on Facebook (not tagged, so it could be a post or a message)" };
  }
  if (/(^|\.)google\.[a-z.]+$/.test(host)) {
    return { label: "Google", text: "Google (search or Maps)" };
  }
  if (host) {
    return { label: "Link on " + host, text: "A link on " + host };
  }

  if (info.fromHost === undefined) {
    return { label: "Unknown", text: "Unknown (sent from an older copy of the sign-up page)" };
  }
  return {
    label: "Direct link",
    text: "Opened the sign-up link directly (typed in, sent in a message, or a QR code that isn't a client's), so the exact source isn't known",
  };
}

/**
 * Emails Max the moment someone signs up, so a new lead shows up as a phone
 * notification instead of something he only discovers next time he happens
 * to open the sheet. Uses MailApp (no setup, no API keys — it's just his own
 * Google account sending itself mail) rather than a paid SMS service.
 *
 * Wrapped so a failure here (quota, transient error) never blocks the
 * actual sign-up from succeeding — worst case, he misses the notification
 * but the lead is still safely in the sheet.
 */
function notifyNewLead_(lead) {
  const NOTIFY_EMAIL = "max.french28@gmail.com";
  // Phone notification too (2026-12-25). No phone number or email on a lock screen: those stay in the email.
  const leadFrom = lead.source && lead.source.label ? lead.source.label : "";
  pushToMax_("signup", "lead:" + slugify_(lead.name) + ":" + bookingNow_().dateKey, "New lead: " + lead.name,
    [lead.interest ? "Interested in " + lead.interest : "Wants to train with you", leadFrom ? "came from " + leadFrom : ""].filter(Boolean).join(", ") + ". Details are in your email.",
    PUSH_COACH_URL_ + "clients.html");
  try {
    const source = lead.source || { label: "", text: "" };
    const lines = [
      "New sign-up on maxfit.now:",
      "",
    ];
    if (source.text) lines.push("Came from: " + source.text, "");
    lines.push("Name: " + lead.name);
    if (lead.phone) lines.push("Phone: " + lead.phone);
    if (lead.email) lines.push("Email: " + lead.email);
    if (lead.referrerName) lines.push("Referred by: " + lead.referrerName);
    if (lead.interest) lines.push("Interested in: " + lead.interest);
    if (lead.partnerName) lines.push("Duo partner: " + lead.partnerName);
    if (lead.mobile) lines.push("Suburb: " + (lead.suburb || "not given") + "  (mobile: Max comes to them, about a 20-minute ride of Leichhardt, travel fee to confirm)");
    if (lead.goals) lines.push("Goals: " + lead.goals);

    // The "New MaxFit lead: <name>" start is unchanged, so anything matching
    // on it (a Gmail filter, a label) keeps working; the source is added after.
    MailApp.sendEmail({
      to: NOTIFY_EMAIL,
      subject: "New MaxFit lead: " + lead.name + (source.label ? " - " + source.label : ""),
      body: lines.join("\n"),
    });
  } catch (err) {
    // Never let a notification failure break the actual sign-up.
  }
}

function isEmailAlreadyPresent_(sheet, emailCol, email) {
  if (emailCol < 0) return false;
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return false;
  const values = sheet.getRange(2, emailCol + 1, lastRow - 1, 1).getValues().flat();
  return values.some((v) => String(v || "").trim().toLowerCase() === email.toLowerCase());
}

/**
 * Pays the referrer for ONE paid session by the client on `row` (Max's rule,
 * 2026-09-28 — every paid session counts the same, group or 1-on-1): the
 * client named in this row's "Referred By" cell (capitals, spaces and
 * punctuation don't matter) gets 1 punch on their loyalty card, +1 in their
 * "Referral Punches" cell (Max doesn't give clients cash). If that completes
 * a card of 10, "Free Session Owed" = Y, the same way a Fuel punch does, so
 * check-in offers the free session next visit. A blank Referred By, or a name
 * that isn't a client, pays nothing — only clients refer.
 *
 * Called once per paid session, from a check-in scan and from a hand edit of
 * Paid Sessions (onEdit); both keep "Referral Sessions Counted" up to date,
 * so no session is ever paid for twice.
 */
function maybeApplyReferralBonus_(sheet, row) {
  const header = ensureColumns_(sheet, [REFERRAL_PUNCHES_COLUMN, "Free Session Owed"]);
  const col = sessionsReferralColumns_(header);
  const referredBy = col.referredBy >= 0
    ? String(sheet.getRange(row, col.referredBy + 1).getValue() || "").trim()
    : "";
  if (!referredBy) return;

  const referrerRow = findClientRowBySlug_(sheet, col, referredBy);
  if (referrerRow > 0 && referrerRow !== row) addReferralPunch_(sheet, col, referrerRow); // nobody earns from their own sessions
}

/** +1 Referral Punch for the client on `row`; sets "Free Session Owed" when that takes the card to exactly 10 (class visits + Fuel + referral + manual punches). The card is one-time: past 10 nothing is owed (Max, 2026-12-19). */
function addReferralPunch_(sheet, col, row) {
  const cell = sheet.getRange(row, col.referralPunches + 1);
  const punches = toSessionCount_(cell.getValue()) + 1;
  cell.setValue(punches);
  const count = (c) => (c >= 0 ? toSessionCount_(sheet.getRange(row, c + 1).getValue()) : 0);
  if ((count(col.totalAttended) + count(col.nutritionPunches) + count(col.manualPunches) + punches) === 10) { // the card fills once (2026-12-19)
    sheet.getRange(row, col.freeOwed + 1).setValue("Y");
  }
}

/**
 * +1 Manual Session Punch for the client on `row` themselves — called once
 * per paid session added by hand-editing their own Paid Sessions, the same
 * way addReferralPunch_ above is called once per paid session for whoever
 * referred them. Sets "Free Session Owed" on the same all-sources total
 * (class visits + Fuel + referral + manual punches) reaching exactly 10: the free session is a one-time bonus, so nothing is owed at 20 or 30.
 */
function addManualSessionPunch_(sheet, col, row) {
  if (col.manualPunches < 0 || col.freeOwed < 0) return;
  const cell = sheet.getRange(row, col.manualPunches + 1);
  const punches = toSessionCount_(cell.getValue()) + 1;
  cell.setValue(punches);
  const count = (c) => (c >= 0 ? toSessionCount_(sheet.getRange(row, c + 1).getValue()) : 0);
  if ((count(col.totalAttended) + count(col.nutritionPunches) + count(col.referralPunches) + punches) === 10) { // the card fills once (2026-12-19)
    sheet.getRange(row, col.freeOwed + 1).setValue("Y");
  }
}

// ---- Referral payout when Paid Sessions is edited BY HAND ------------------
//
// The payout above also runs off a hand-typed Paid Sessions number, so a
// client who was marked up by hand (or never scanned) still earns their
// referrer the same. "Referral Sessions Counted" (Sessions Remaining, created
// on demand) holds the highest paid-session count already paid for: it's
// what stops any session being paid twice — correcting 5 -> 4 -> 5 by hand,
// or a check-in followed by a manual edit, only ever pays above it.

const REFERRAL_COUNTER_COLUMN = "Referral Sessions Counted";
const REFERRAL_PUNCHES_COLUMN = "Referral Punches";

// A hand-raised Paid Sessions is itself a loyalty punch for the CLIENT it
// belongs to, same idea as a referral punch but for themselves instead of
// whoever referred them — Max's call (2026-10-01): check-in scans probably
// won't be his most common way of recording a session, so that can't be the
// only way a client's own card fills up.
const MANUAL_PUNCHES_COLUMN = "Manual Session Punches";

// A hand edit that raises Paid Sessions by more than this in one go is far
// more likely a typo (30 for 3) than a real catch-up, and paying out for a
// slip of the finger isn't something to do silently.
const MAX_MANUAL_CATCH_UP = 10;

function sessionsReferralColumns_(header) {
  return {
    name: findColumn_(header, "Name"),
    paidSessions: findColumn_(header, "Paid Sessions"),
    referredBy: findColumn_(header, "Referred By"),
    counter: findColumn_(header, REFERRAL_COUNTER_COLUMN),
    referralPunches: findColumn_(header, REFERRAL_PUNCHES_COLUMN),
    manualPunches: findColumn_(header, MANUAL_PUNCHES_COLUMN),
    totalAttended: findColumn_(header, "Total Classes Attended"),
    nutritionPunches: findColumn_(header, "Nutrition Punches"),
    freeOwed: findColumn_(header, "Free Session Owed"),
  };
}

/** A cell's value as a whole number of sessions — blank, text and negatives all count as 0. */
function toSessionCount_(value) {
  const n = Number(String(value == null ? "" : value).trim());
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/**
 * Runs by itself whenever the spreadsheet is edited by hand — a "simple
 * trigger", so there's nothing to set up: it works as soon as this code is
 * saved in the Apps Script project. (It does not fire for changes the
 * check-in script itself makes, which already run the payout directly.)
 *
 * Only a single-cell edit to Paid Sessions on Sessions Remaining does
 * anything. Pastes and fills across several cells are ignored on purpose —
 * with no per-cell "before" value there's no safe way to tell what changed.
 */
function onEdit(e) {
  try {
    if (!e || !e.range) return;
    const range = e.range;
    const sheet = range.getSheet();
    if (sheet.getSheetId() !== SESSIONS_SHEET_GID) return;
    if (range.getNumRows() !== 1 || range.getNumColumns() !== 1) return;
    const row = range.getRow();
    if (row < 2) return;

    const header = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
    const paidCol = findColumn_(header, "Paid Sessions");
    if (paidCol < 0 || range.getColumn() - 1 !== paidCol) return;

    const oldCount = toSessionCount_(e.oldValue);
    const newCount = toSessionCount_(range.getValue());

    // Take the same lock check-ins use, so a hand edit can't interleave with a
    // scan. If a lock isn't available to a simple trigger (or is busy for 10s),
    // carry on without one — a missed payout is worse than a tiny race.
    let lock = null;
    let locked = false;
    try {
      lock = LockService.getScriptLock();
      lock.waitLock(10000);
      locked = true;
    } catch (err) {
      locked = false;
    }
    try {
      applyPaidSessionsEdit_(sheet, row, oldCount, newCount, range);
    } finally {
      if (locked) {
        try {
          lock.releaseLock();
        } catch (err) {
          // Already released — nothing to do.
        }
      }
    }
  } catch (err) {
    Logger.log("Referral payout after a manual edit failed: " + err);
  }
}

/**
 * For every paid session above what's already been counted for this client,
 * one session at a time: pays the referrer who sent them (same rule as a
 * check-in) AND punches this client's own card once (Manual Session
 * Punches) — a hand-raised Paid Sessions counts toward their own free-every-
 * 10th the same way an attended check-in does.
 *
 * The first time a client is seen here their counter is blank; it's taken to
 * be whatever the cell held BEFORE this edit, on the basis that everything up
 * to then was already handled by check-ins. That's what keeps clients who
 * already have paid sessions from being paid (or punched) for them all over
 * again.
 */
function applyPaidSessionsEdit_(sheet, row, oldCount, newCount, editedRange) {
  const header = ensureColumns_(sheet, [REFERRAL_COUNTER_COLUMN, MANUAL_PUNCHES_COLUMN, "Free Session Owed"]);
  const col = sessionsReferralColumns_(header);
  const counterCell = sheet.getRange(row, col.counter + 1);
  const rawValue = counterCell.getValue();
  const rawCounter = rawValue === "" || rawValue == null ? "" : String(rawValue).trim();
  const counted = rawCounter !== "" && Number.isFinite(Number(rawCounter)) ? Number(rawCounter) : oldCount;

  if (newCount > counted) {
    if (newCount - counted > MAX_MANUAL_CATCH_UP) {
      // Pay nothing. A blank counter is pinned to the value from BEFORE this
      // edit, otherwise the correction that follows (30 -> 3) would be measured
      // against the typo and never pay. A counter that already has a value is
      // left alone, so the corrected number picks up from where it should.
      if (rawCounter === "") counterCell.setValue(counted);
      if (editedRange && editedRange.setNote) {
        editedRange.setNote("Referral payout skipped: Paid Sessions jumped by more than " + MAX_MANUAL_CATCH_UP
          + " in one edit, which looks like a typo. Fix the number, or set '" + REFERRAL_COUNTER_COLUMN + "' by hand if it's right.");
      }
      return;
    }
    for (let k = counted + 1; k <= newCount; k++) {
      maybeApplyReferralBonus_(sheet, row); // pays whoever referred THIS client, if anyone
      addManualSessionPunch_(sheet, col, row); // punches THIS client's own card
    }
  }

  const target = Math.max(counted, newCount);
  if (rawCounter === "" || target !== counted) counterCell.setValue(target);
}

/** Called after a check-in has run the payout, so a later manual edit only pays for sessions beyond this one. */
function markReferralCounted_(sheet, row, count) {
  const header = ensureColumns_(sheet, [REFERRAL_COUNTER_COLUMN]);
  const counterCol = findColumn_(header, REFERRAL_COUNTER_COLUMN);
  const cell = sheet.getRange(row, counterCol + 1);
  const raw = cell.getValue();
  const current = raw === "" || raw == null ? 0 : Number(raw);
  if (!Number.isFinite(current) || count > current) cell.setValue(count);
}

/** The Sessions Remaining row (1-based) of the client whose name matches `name` once lowercased and stripped of spaces and punctuation, or -1. */
function findClientRowBySlug_(sheet, col, name) {
  const wanted = slugify_(name);
  const lastRow = sheet.getLastRow();
  if (!wanted || col.name < 0 || lastRow < 2) return -1;
  const names = sheet.getRange(2, col.name + 1, lastRow - 1, 1).getValues().flat();
  const idx = names.findIndex((n) => slugify_(n) === wanted);
  return idx < 0 ? -1 : idx + 2;
}

/** The name of the client whose card id is `slug` (join.html?ref=<card id>), or "". */
function findClientNameBySlug_(slug) {
  const sheet = getSheetByGid_(SESSIONS_SHEET_GID);
  const header = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
  const col = { name: findColumn_(header, "Name") };
  const row = findClientRowBySlug_(sheet, col, slug);
  return row > 0 ? String(sheet.getRange(row, col.name + 1).getValue() || "").trim() : "";
}

/**
 * Optional helper — run manually from the Apps Script editor after pasting
 * new code. Adds the columns the referral payout uses ("Referral Sessions
 * Counted" and "Referral Punches" on Sessions Remaining) and sets every
 * existing client's counter to their current Paid Sessions, so sessions paid
 * before today are never paid out again. The payout works without running
 * this (it creates what it needs the first time it fires). Safe to re-run.
 */
function setupReferralTracking() {
  const sessions = getSheetByGid_(SESSIONS_SHEET_GID);
  const header = ensureColumns_(sessions, [REFERRAL_COUNTER_COLUMN, REFERRAL_PUNCHES_COLUMN, "Free Session Owed"]);
  const col = sessionsReferralColumns_(header);
  const lastRow = sessions.getLastRow();
  if (lastRow >= 2 && col.paidSessions >= 0) {
    const paid = sessions.getRange(2, col.paidSessions + 1, lastRow - 1, 1).getValues();
    const counters = sessions.getRange(2, col.counter + 1, lastRow - 1, 1).getValues();
    const filled = counters.map((c, i) => (c[0] === "" || c[0] == null ? [toSessionCount_(paid[i][0])] : [c[0]]));
    sessions.getRange(2, col.counter + 1, lastRow - 1, 1).setValues(filled);
  }
  Logger.log("Referral tracking ready.");
}

/**
 * Coach builder (workout/builder.html) saving one named workout for a
 * client — e.g. a client on a push/pull/legs split has three separate rows
 * of these, "Push", "Pull", "Legs", each with its own exercise list. Keyed
 * on (client, workout name) together, so saving "Push" never touches that
 * same client's "Pull" or "Legs" rows — only replaces the one named
 * workout being edited, outright rather than versioning it.
 *
 * PIN-gated — this is the one write path in the whole workout feature that
 * isn't link-only, since it can rewrite any client's assigned exercises.
 */
function handleAssignWorkout_(payload) {
  if (!checkPin_(payload.pin)) {
    return jsonResponse_({ status: "unauthorized" });
  }

  const clientSlug = String(payload.clientSlug || "").trim().toLowerCase();
  const workoutName = String(payload.workoutName || "").trim();
  const exercises = Array.isArray(payload.exercises) ? payload.exercises : [];
  const days = Array.isArray(payload.days) ? payload.days.map((d) => String(d).trim()).filter(Boolean) : [];
  const workoutNote = cleanNote_(payload.workoutNote, 1000);
  // A/B weeks: daysB is an array when this workout has its own B-week days, otherwise (null/missing) it runs the same every week.
  const daysBIn = cleanDaysB_(payload.daysB);
  // Order 2 of an A week (2026-12-21): an array = this workout's days in order 2 ([] = rests then); null/missing = no change to order 2.
  const daysA2In = cleanDaysB_(payload.daysA2);
  // Move abs for recovery, per client: true/false sets it on all their rows; missing leaves it as it is.
  const moveAbsIn = typeof payload.moveAbs === "boolean" ? payload.moveAbs : null;
  const thisWeek = payload.thisWeek === "B" ? "B" : payload.thisWeek === "A" ? "A" : "";
  if (!clientSlug || !workoutName || !exercises.length) {
    return jsonResponse_({ status: "error", message: "Missing client, workout name, or exercises." });
  }

  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(WORKOUT_EXERCISES_SHEET_NAME);
  if (!sheet) {
    return jsonResponse_({ status: "error", message: "Run setupWorkoutSheets first." });
  }

  const lastRow = sheet.getLastRow();
  const header = ensureWorkoutExercisesColumns_(sheet);
  const col = {
    client: findColumn_(header, "Client"),
    workoutName: findColumn_(header, "Workout Name"),
    order: findColumn_(header, "Order"),
    exercise: findColumn_(header, "Exercise"),
    sets: findColumn_(header, "Target Sets"),
    reps: findColumn_(header, "Target Reps"),
    days: findColumn_(header, "Days"),
    workoutOrder: findColumn_(header, "Workout Order"),
    exerciseNotes: findColumn_(header, "Exercise Notes"),
    workoutNotes: findColumn_(header, "Workout Notes"),
    superset: findColumn_(header, "Superset"),
    supersetRest: findColumn_(header, "Superset Rest"),
    blockType: findColumn_(header, "Block Type"),
    workSeconds: findColumn_(header, "Work Seconds"),
    restSeconds: findColumn_(header, "Rest Seconds"),
    combos: findColumn_(header, "Combos"),
    runBy: findColumn_(header, "Run By"),
    easierOption: findColumn_(header, "Easier Option"),
    dropSets: findColumn_(header, "Drop Sets"),
    daysB: findColumn_(header, "Days B"),
    weekAStart: findColumn_(header, "Week A Start"),
    daysA2: findColumn_(header, "Days A2"),
    moveAbs: findColumn_(header, "Move Abs"),
  };

  // Does this client already train in A/B weeks? (Any of their rows has Days B.) Read before this workout's rows go.
  let clientIsAB = false;
  let clientHasA2 = false; // any of their rows has Days A2 = they have an order 2
  let oldA2 = ""; // this workout's own Days A2 before the save, kept when the builder sends none
  if (col.daysB >= 0 && lastRow >= 2) {
    sheet.getRange(2, 1, lastRow - 1, header.length).getValues().forEach((r) => {
      if (String(r[col.client] || "").trim().toLowerCase() !== clientSlug) return;
      if (String(r[col.daysB] || "").trim()) clientIsAB = true;
      if (col.daysA2 >= 0 && String(r[col.daysA2] || "").trim()) {
        clientHasA2 = true;
        if (!oldA2 && String(r[col.workoutName] || "").trim() === workoutName) oldA2 = String(r[col.daysA2]).trim();
      }
    });
  }

  // A resave keeps this workout's existing position in the chip/picker
  // order; a genuinely new workout goes on the end (one past whatever the
  // client's highest workout order currently is), rather than defaulting
  // to 0 and jumping to the front.
  let existingWorkoutOrder = null;
  let maxWorkoutOrder = -1;
  if (col.workoutOrder >= 0 && lastRow >= 2) {
    const allRows = sheet.getRange(2, 1, lastRow - 1, header.length).getValues();
    for (const r of allRows) {
      if (String(r[col.client] || "").trim().toLowerCase() !== clientSlug) continue;
      const orderVal = Number(r[col.workoutOrder]);
      if (Number.isFinite(orderVal) && orderVal > maxWorkoutOrder) maxWorkoutOrder = orderVal;
      if (existingWorkoutOrder === null && Number.isFinite(orderVal) && String(r[col.workoutName] || "").trim() === workoutName) {
        existingWorkoutOrder = orderVal;
      }
    }
  }
  const workoutOrderValue = existingWorkoutOrder !== null ? existingWorkoutOrder : maxWorkoutOrder + 1;

  deleteMatchingRows_(sheet, lastRow, col.client, clientSlug, col.workoutName, workoutName);

  // The same Days/Workout Order values are repeated on every exercise row
  // of this workout — matches the existing pattern (Workout Name is
  // repeated the same way) rather than needing a separate one-row-per-
  // workout summary tab.
  const daysStr = days.join(",");
  // Days B for this workout: its own B days, or (the client trains A/B but this one is "same every week") the same days. Blank when the client has no B week.
  const goesAB = daysBIn !== null || clientIsAB;
  const daysBStr = !goesAB ? "" : (daysBIn !== null ? daysBIn : days).join(",") || "none";
  // Days A2: its own order-2 days when sent; else what it had; else (the client has an order 2) the same as its A days. Only for an A/B client.
  const goesA2 = goesAB && (daysA2In !== null || clientHasA2);
  const daysA2Str = !goesA2 ? "" : daysA2In !== null ? daysA2In.join(",") || "none" : oldA2 || days.join(",") || "none";

  const newRows = exercises.map((ex, i) => {
    const row = new Array(header.length).fill("");
    row[col.client] = clientSlug;
    row[col.workoutName] = workoutName;
    row[col.order] = i + 1;
    row[col.exercise] = String((ex && ex.name) || "").trim();
    row[col.sets] = Number(ex && ex.sets) || 0;
    row[col.reps] = String((ex && ex.reps) || "").trim();
    if (col.days >= 0) row[col.days] = daysStr;
    if (col.daysB >= 0) row[col.daysB] = daysBStr;
    if (col.daysA2 >= 0) row[col.daysA2] = daysA2Str;
    if (col.workoutOrder >= 0) row[col.workoutOrder] = workoutOrderValue;
    // The workout-level note is repeated on every row, same as Days.
    row[col.exerciseNotes] = cleanNote_(ex && ex.note, 300);
    row[col.workoutNotes] = workoutNote;
    // "Y" means this exercise and the NEXT one (by Order) are a superset —
    // done back-to-back with minimal rest before moving on. Chains for a
    // tri-set etc. by just marking each exercise but the last in the chain.
    // Lives on the exercise, not a separate group id, so reordering rows in
    // the builder can't leave a stale/mismatched group label behind.
    if (col.superset >= 0) row[col.superset] = (ex && ex.superset) ? "Y" : "";
    // Seconds of rest after each round of a superset, on its FIRST exercise
    // only. Blank anywhere else, and blank means 90s to the workout page.
    if (col.supersetRest >= 0) {
      const rest = Math.round(Number(ex && ex.supersetRest));
      row[col.supersetRest] = rest >= 15 && rest <= 600 ? rest : "";
    }
    // Drops planned on the last set (1-3). The drops a client does aren't saved anywhere — Max's call.
    if (col.dropSets >= 0) {
      const drops = Math.round(Number(ex && ex.dropSets));
      row[col.dropSets] = drops >= 1 && drops <= 3 ? drops : "";
    }
    // A boxing rounds block: Block Type = "Rounds", Target Sets above IS the
    // round count (ex.sets), and these extra columns carry the rest of the
    // block's setup. Blank Block Type (every normal exercise row) leaves all
    // of them blank, so nothing changes for a workout with no boxing in it.
    if (col.blockType >= 0 && ex && ex.blockType === "Rounds") {
      row[col.blockType] = "Rounds";
      if (col.workSeconds >= 0) {
        const work = Math.round(Number(ex.workSeconds));
        row[col.workSeconds] = work >= 15 && work <= 600 ? work : "";
      }
      if (col.restSeconds >= 0) {
        const rest = Math.round(Number(ex.restSeconds));
        row[col.restSeconds] = rest >= 0 && rest <= 600 ? rest : "";
      }
      // One combo per round, separated by " | " — the client page splits
      // this back apart; a single value (no " | ") means every round.
      if (col.combos >= 0) {
        row[col.combos] = (Array.isArray(ex.combos) ? ex.combos : [])
          .map((c) => cleanNote_(c, 200))
          .join(" | ");
      }
      if (col.runBy >= 0) row[col.runBy] = ex.runBy === "Coach" ? "Coach" : "Client";
      if (col.easierOption >= 0) row[col.easierOption] = ex.easierOption ? "Y" : "";
    }
    return row;
  });
  sheet.getRange(sheet.getLastRow() + 1, 1, newRows.length, header.length).setValues(newRows);

  // The client just became an A/B client: their other workouts have no Days B yet, so they'd vanish from B weeks. They run the same both weeks until edited.
  if (goesAB && !clientIsAB && col.daysB >= 0) {
    const last = sheet.getLastRow();
    const rng = sheet.getRange(2, 1, last - 1, header.length);
    const all = rng.getValues();
    let touched = false;
    all.forEach((r) => {
      if (String(r[col.client] || "").trim().toLowerCase() !== clientSlug || String(r[col.workoutName] || "").trim() === workoutName) return;
      if (String(r[col.daysB] || "").trim()) return;
      r[col.daysB] = String(r[col.days] || "").trim() || "none";
      touched = true;
    });
    if (touched) {
      const daysBRange = sheet.getRange(2, col.daysB + 1, last - 1, 1);
      daysBRange.setValues(all.map((r) => [r[col.daysB]]));
    }
  }
  // The client just got an order 2: their other workouts get Days A2 = their A days, so nothing vanishes from an order-2 week.
  if (goesA2 && !clientHasA2 && col.daysA2 >= 0) {
    const last = sheet.getLastRow();
    const all = sheet.getRange(2, 1, last - 1, header.length).getValues();
    let touched = false;
    all.forEach((r) => {
      if (String(r[col.client] || "").trim().toLowerCase() !== clientSlug || String(r[col.workoutName] || "").trim() === workoutName) return;
      if (String(r[col.daysA2] || "").trim()) return;
      r[col.daysA2] = String(r[col.days] || "").trim() || "none";
      touched = true;
    });
    if (touched) sheet.getRange(2, col.daysA2 + 1, last - 1, 1).setValues(all.map((r) => [r[col.daysA2]]));
  }
  // Move abs for recovery: one value on all of the client's rows (sent), else copied from their other rows onto the new ones.
  if (col.moveAbs >= 0) {
    let value = moveAbsIn === null ? null : moveAbsIn ? "Y" : "N";
    if (value === null) {
      const last = sheet.getLastRow();
      const who = sheet.getRange(2, col.client + 1, last - 1, 1).getValues();
      const vals = sheet.getRange(2, col.moveAbs + 1, last - 1, 1).getValues();
      who.forEach((r, i) => {
        if (value === null && String(r[0] || "").trim().toLowerCase() === clientSlug && String(vals[i][0] || "").trim()) value = String(vals[i][0]).trim().toUpperCase();
      });
    }
    if (value) setClientColumn_(sheet, col.moveAbs, col.client, clientSlug, value);
  }
  // Which weeks are A: the one asked for, else the client's saved start (copied onto the new rows), else this week is A.
  if (goesAB && col.weekAStart >= 0) {
    const lastNow = sheet.getLastRow();
    let saved = "";
    if (lastNow >= 2) {
      const who = sheet.getRange(2, col.client + 1, lastNow - 1, 1).getValues();
      const starts = sheet.getRange(2, col.weekAStart + 1, lastNow - 1, 1).getValues();
      who.forEach((r, i) => {
        if (!saved && String(r[0] || "").trim().toLowerCase() === clientSlug && /^\d{4}-\d{2}-\d{2}/.test(String(starts[i][0] || "").trim())) saved = String(starts[i][0]).trim().slice(0, 10);
      });
    }
    setClientColumn_(sheet, col.weekAStart, col.client, clientSlug, thisWeek ? weekAStartFor_(thisWeek) : saved || weekAStartFor_("A"));
  }

  // notesSupported/boxingSupported let the builder tell a deployment that
  // stored the tips/boxing fields from an older one that would have
  // quietly ignored them.
  // "Leave out of Strength Progress" is per exercise, for every client, so it
  // lives on the Exercises tab rather than on this workout's rows.
  setHideFromProgress_(exercises.filter((ex) => ex && typeof ex.hideFromProgress === "boolean" && String(ex.name || "").trim()));

  return jsonResponse_({ status: "success", notesSupported: true, supersetRestSupported: true, boxingSupported: col.blockType >= 0, dropSetsSupported: col.dropSets >= 0, progressFlagSupported: true, abWeeksSupported: col.daysB >= 0 && col.weekAStart >= 0, weekChoicesSupported: true, order2Supported: col.daysA2 >= 0, moveAbsSupported: col.moveAbs >= 0 });
}

// ---------------------------------------------------------------------------
// A/B training weeks (2026-12-18). "Days" are a workout's days in an A week, "Days B" in a B week
// ("none" = rests that week); no Days B anywhere for a client = the same every week. "Week A Start"
// (the Monday of an A week, repeated on every one of the client's rows) says which weeks are A.
// ---------------------------------------------------------------------------

function sydneyYmd_() {
  return Utilities.formatDate(new Date(), TIMEZONE, "yyyy-MM-dd");
}

/** The Monday on or before a "YYYY-MM-DD" date, plus `shift` days. */
function mondayOfYmd_(ymd, shift) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
  const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  const dow = new Date(t).getUTCDay();
  return Utilities.formatDate(new Date(t - ((dow + 6) % 7) * 86400000 + (shift || 0) * 86400000), "UTC", "yyyy-MM-dd");
}

/** The Monday to store so that THIS week is an A week or a B week. */
function weekAStartFor_(thisWeek) {
  return mondayOfYmd_(sydneyYmd_(), thisWeek === "B" ? -7 : 0);
}

function cleanDaysB_(value) {
  const ok = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  return Array.isArray(value) ? value.map((d) => String(d).trim()).filter((d) => ok.indexOf(d) >= 0) : null;
}

/** Writes one value into one column for all of a client's rows (text, so a date stays "2026-12-14"). */
function setClientColumn_(sheet, col, clientCol, clientSlug, value) {
  const last = sheet.getLastRow();
  if (col < 0 || last < 2) return;
  const clients = sheet.getRange(2, clientCol + 1, last - 1, 1).getValues();
  const range = sheet.getRange(2, col + 1, last - 1, 1);
  range.setNumberFormat("@");
  const cells = range.getValues();
  clients.forEach((r, i) => {
    if (String(r[0] || "").trim().toLowerCase() === clientSlug) cells[i][0] = value;
  });
  range.setValues(cells);
}

/** Max (PIN): "this week is an A week / a B week" for one client, without saving a workout. */
function handleSetProgramWeek_(payload) {
  if (!checkPin_(payload.pin)) return jsonResponse_({ status: "unauthorized" });
  const clientSlug = String(payload.clientSlug || "").trim().toLowerCase();
  const thisWeek = payload.thisWeek === "B" ? "B" : payload.thisWeek === "A" ? "A" : "";
  if (!clientSlug || !thisWeek) return jsonResponse_({ status: "error", message: "Missing client or week." });
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(WORKOUT_EXERCISES_SHEET_NAME);
  if (!sheet) return jsonResponse_({ status: "error", message: "Run setupWorkoutSheets first." });
  ensureWorkoutExercisesColumns_(sheet);
  // Since 2026-12-21 this changes THIS week only (a Week Choices row, the same one the client's own app writes); next Monday
  // goes back to alternating from Week A Start, which is left as it is. An A week keeps the order already picked for it.
  const before = weekChoiceFor_(clientSlug, mondayOfYmd_(sydneyYmd_(), 0));
  const choice = writeWeekChoice_(clientSlug, thisWeek, thisWeek === "A" && before && before.week === "A" ? before.order : 1);
  return jsonResponse_({ status: "success", choice: choice, weekAStart: "" });
}

// ---------------------------------------------------------------------------
// Week Choices (2026-12-21): "this week is week B", or "this A week runs order 2", for ONE week. One row per client per
// week; the newest set_at wins if there are more. Same kind of information as the program, so it lives in the public CRM.
// The pages (card/sheet.js WorkoutSchedule) and Fuel (Macros.gs scheduleWeek_) read it.
// ---------------------------------------------------------------------------

const WEEK_CHOICES_SHEET_NAME = "Week Choices";
const WEEK_CHOICES_HEADER_ = ["slug", "week_monday", "week", "order", "set_at"];

function weekChoicesSheet_() {
  const sheet = getOrCreateSheetByName_(WEEK_CHOICES_SHEET_NAME, WEEK_CHOICES_HEADER_);
  // week_monday and set_at stay text ("2026-12-21", an ISO time), never dates Sheets reformats.
  sheet.getRange(1, 2, Math.max(sheet.getMaxRows(), 2), 1).setNumberFormat("@");
  sheet.getRange(1, 5, Math.max(sheet.getMaxRows(), 2), 1).setNumberFormat("@");
  return sheet;
}

/** The newest choice for one client and week: { week, order } or null. */
function weekChoiceFor_(clientSlug, monday) {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(WEEK_CHOICES_SHEET_NAME);
  if (!sheet || sheet.getLastRow() < 2) return null;
  const values = sheet.getRange(2, 1, sheet.getLastRow() - 1, 5).getValues();
  let best = null;
  let bestAt = "";
  values.forEach((r) => {
    if (String(r[0] || "").trim().toLowerCase() !== clientSlug) return;
    const m = r[1] instanceof Date ? Utilities.formatDate(r[1], TIMEZONE, "yyyy-MM-dd") : String(r[1] || "").trim().slice(0, 10);
    if (m !== monday) return;
    const at = r[4] instanceof Date ? r[4].toISOString() : String(r[4] || "");
    if (best && at < bestAt) return;
    best = { week: String(r[2] || "").trim().toUpperCase() === "B" ? "B" : "A", order: Number(r[3]) === 2 ? 2 : 1 };
    bestAt = at;
  });
  return best;
}

/** Writes this Sydney week's choice for a client (replacing the row for that week if there is one). */
function writeWeekChoice_(clientSlug, week, order) {
  const sheet = weekChoicesSheet_();
  const monday = mondayOfYmd_(sydneyYmd_(), 0);
  const row = [clientSlug, monday, week, week === "A" && order === 2 ? 2 : 1, new Date().toISOString()];
  const last = sheet.getLastRow();
  let target = -1;
  if (last >= 2) {
    sheet.getRange(2, 1, last - 1, 2).getValues().forEach((r, i) => {
      const m = r[1] instanceof Date ? Utilities.formatDate(r[1], TIMEZONE, "yyyy-MM-dd") : String(r[1] || "").trim().slice(0, 10);
      if (String(r[0] || "").trim().toLowerCase() === clientSlug && m === monday) target = i + 2;
    });
  }
  if (target < 0) target = last + 1;
  sheet.getRange(target, 1, 1, 5).setValues([row]);
  return { slug: row[0], week_monday: row[1], week: row[2], order: row[3], set_at: row[4] };
}

/**
 * The client's own app: { clientSlug, week: "A"|"B", order: 1|2 } for THIS week. No PIN, the same as saving their sets
 * (the card link is who they are). Only for an A/B client; order 2 only when their program has one.
 */
function handleSetWeekChoice_(payload) {
  const clientSlug = String(payload.clientSlug || "").trim().toLowerCase();
  const week = payload.week === "B" ? "B" : payload.week === "A" ? "A" : "";
  if (!clientSlug || !week) return jsonResponse_({ status: "error", message: "Missing client or week." });
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(WORKOUT_EXERCISES_SHEET_NAME);
  if (!sheet || sheet.getLastRow() < 2) return jsonResponse_({ status: "error", message: "Your program doesn't have A and B weeks." });
  const header = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
  const col = { client: findColumn_(header, "Client"), daysB: findColumn_(header, "Days B"), daysA2: findColumn_(header, "Days A2") };
  let isAB = false;
  let hasA2 = false;
  if (col.client >= 0 && col.daysB >= 0) {
    sheet.getRange(2, 1, sheet.getLastRow() - 1, header.length).getValues().forEach((r) => {
      if (String(r[col.client] || "").trim().toLowerCase() !== clientSlug) return;
      if (String(r[col.daysB] || "").trim()) isAB = true;
      if (col.daysA2 >= 0 && String(r[col.daysA2] || "").trim()) hasA2 = true;
    });
  }
  if (!isAB) return jsonResponse_({ status: "error", message: "Your program doesn't have A and B weeks." });
  const order = week === "A" && hasA2 && Number(payload.order) === 2 ? 2 : 1;
  return jsonResponse_({ status: "success", choice: writeWeekChoice_(clientSlug, week, order) });
}

/**
 * Exercises tab "Hide From Progress" = "Y" keeps that exercise off every
 * client's Strength Progress page and out of the personal-best card (for
 * lifts whose weights aren't comparable session to session, like a cable
 * back extension). Only rows whose value actually changes are written.
 */
function setHideFromProgress_(list) {
  if (!list.length) return;
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(EXERCISES_SHEET_NAME);
  if (!sheet || sheet.getLastRow() < 2) return;
  const header = ensureColumns_(sheet, ["Hide From Progress"]);
  const nameCol = findColumn_(header, "Name");
  const flagCol = findColumn_(header, "Hide From Progress");
  if (nameCol < 0 || flagCol < 0) return;
  const want = new Map(list.map((ex) => [String(ex.name).trim().toLowerCase(), ex.hideFromProgress ? "Y" : ""]));
  const count = sheet.getLastRow() - 1;
  const names = sheet.getRange(2, nameCol + 1, count, 1).getValues();
  const flags = sheet.getRange(2, flagCol + 1, count, 1).getValues();
  let changed = false;
  for (let i = 0; i < count; i++) {
    const key = String(names[i][0] || "").trim().toLowerCase();
    if (!want.has(key)) continue;
    const value = want.get(key);
    if (String(flags[i][0] || "").trim().toUpperCase() !== value) {
      flags[i][0] = value;
      changed = true;
    }
  }
  if (changed) sheet.getRange(2, flagCol + 1, count, 1).setValues(flags);
}

/**
 * Adds a new exercise to the Exercises tab — "add your own" at the end of
 * the exercise picker's list, for whenever the one a coach or client wants
 * isn't curated yet. No PIN: a client can hit this from the "+ Add
 * Exercise" ad-hoc flow on their own workout page, same as the builder.
 * Case-insensitive duplicate check: if the name's already there (under
 * whatever Movement/Body Part it was filed under before), nothing new is
 * added — the existing categorisation comes back instead, so two people
 * adding "bench press" around the same time can't fork it into two rows
 * that then split its logged-set history between them.
 *
 * Optional primaryMuscles / secondaryMuscles ("quads,glutes"), from the
 * builder's "what does it work?" step (2026-10-10): written on a new row,
 * and filled in on an existing row only while both its muscle cells are
 * blank, so nobody (there's no PIN) can overwrite curated muscle data.
 * musclesSaved in the reply tells the builder whether they went in.
 *
 * overwrite: true (2026-11-06, Max: "you should be able to override this")
 * is the builder Exercises tab's "Change muscles": it needs the staff PIN,
 * and replaces an existing row's Movement, Body Part and both muscle cells
 * with what was sent. The Name cell is never changed, so logged sets (keyed
 * by name) stay with it. overwritten: true in the reply says it happened,
 * so a page talking to an older backend can tell nothing changed.
 */
function handleAddExercise_(payload) {
  const name = String(payload.name || "").trim().slice(0, 120);
  const movement = String(payload.movement || "").trim().slice(0, 60);
  const bodyPart = String(payload.bodyPart || "").trim().slice(0, 60);
  const muscleList = (raw) =>
    String(raw || "")
      .split(",")
      .map((k) => k.trim().toLowerCase())
      .filter((k) => /^[a-z][a-z-]{0,40}$/.test(k))
      .slice(0, 12);
  const primary = muscleList(payload.primaryMuscles);
  const secondary = muscleList(payload.secondaryMuscles).filter((k) => primary.indexOf(k) < 0);
  if (!name || !movement || !bodyPart) {
    return jsonResponse_({ status: "error", message: "Missing exercise name, movement or body part." });
  }
  const overwrite = payload.overwrite === true || payload.overwrite === "true";
  if (overwrite && !checkPin_(payload.pin)) {
    return jsonResponse_({ status: "unauthorized" });
  }
  if (overwrite && !primary.length) {
    return jsonResponse_({ status: "error", message: "Choose at least one main muscle." });
  }

  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(EXERCISES_SHEET_NAME);
  if (!sheet) {
    return jsonResponse_({ status: "error", message: "Run setupWorkoutSheets first." });
  }

  const header = ensureExerciseColumns_(sheet);
  const col = {
    name: findColumn_(header, "Name"),
    movement: findColumn_(header, "Movement"),
    bodyPart: findColumn_(header, "Body Part"),
    primary: findColumn_(header, "Primary Muscles"),
    secondary: findColumn_(header, "Secondary Muscles"),
  };
  const split = (cell) => String(cell || "").split(",").map((k) => k.trim()).filter(Boolean);

  const lastRow = sheet.getLastRow();
  if (lastRow >= 2) {
    const existing = sheet.getRange(2, 1, lastRow - 1, header.length).getDisplayValues();
    for (let i = 0; i < existing.length; i++) {
      const row = existing[i];
      if (String(row[col.name] || "").trim().toLowerCase() !== name.toLowerCase()) continue;
      if (overwrite) {
        const at = i + 2;
        sheet.getRange(at, col.movement + 1).setValue(movement);
        sheet.getRange(at, col.bodyPart + 1).setValue(bodyPart);
        sheet.getRange(at, col.primary + 1).setValue(primary.join(", "));
        sheet.getRange(at, col.secondary + 1).setValue(secondary.join(", "));
        return jsonResponse_({
          status: "success",
          musclesSaved: true,
          overwritten: true,
          exercise: { name: row[col.name], movement, bodyPart, primaryMuscles: primary, secondaryMuscles: secondary },
        });
      }
      let rowPrimary = split(row[col.primary]);
      let rowSecondary = split(row[col.secondary]);
      let musclesSaved = false;
      if (primary.length && !rowPrimary.length && !rowSecondary.length) {
        sheet.getRange(i + 2, col.primary + 1).setValue(primary.join(", "));
        sheet.getRange(i + 2, col.secondary + 1).setValue(secondary.join(", "));
        rowPrimary = primary;
        rowSecondary = secondary;
        musclesSaved = true;
      }
      return jsonResponse_({
        status: "success",
        // True when the row now has muscles: just filled in, or already had them.
        musclesSaved: musclesSaved || rowPrimary.length > 0 || rowSecondary.length > 0,
        exercise: {
          name: row[col.name],
          movement: row[col.movement] || movement,
          bodyPart: row[col.bodyPart] || bodyPart,
          primaryMuscles: rowPrimary,
          secondaryMuscles: rowSecondary,
        },
      });
    }
  }

  const newRow = new Array(header.length).fill("");
  newRow[col.name] = name;
  newRow[col.movement] = movement;
  newRow[col.bodyPart] = bodyPart;
  newRow[col.primary] = primary.join(", ");
  newRow[col.secondary] = secondary.join(", ");
  sheet.getRange(sheet.getLastRow() + 1, 1, 1, header.length).setValues([newRow]);

  return jsonResponse_({
    status: "success",
    musclesSaved: primary.length > 0,
    exercise: { name, movement, bodyPart, primaryMuscles: primary, secondaryMuscles: secondary },
  });
}

/**
 * Persists the order the coach dragged a client's workout chips into —
 * every row of each named workout gets that workout's new index written
 * to "Workout Order", so the client card and picker (and the builder's own
 * chips, next time they're loaded) all show them in the same order.
 */
function handleReorderWorkouts_(payload) {
  if (!checkPin_(payload.pin)) {
    return jsonResponse_({ status: "unauthorized" });
  }

  const clientSlug = String(payload.clientSlug || "").trim().toLowerCase();
  const order = Array.isArray(payload.order) ? payload.order.map((n) => String(n).trim()).filter(Boolean) : [];
  if (!clientSlug || !order.length) {
    return jsonResponse_({ status: "error", message: "Missing client or order." });
  }

  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(WORKOUT_EXERCISES_SHEET_NAME);
  if (!sheet) {
    return jsonResponse_({ status: "error", message: "Run setupWorkoutSheets first." });
  }

  const lastRow = sheet.getLastRow();
  const header = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
  const col = {
    client: findColumn_(header, "Client"),
    workoutName: findColumn_(header, "Workout Name"),
    workoutOrder: findColumn_(header, "Workout Order"),
  };
  if (col.workoutOrder < 0) {
    return jsonResponse_({ status: "error", message: "Run addWorkoutOrderColumnToWorkoutExercises first." });
  }
  if (lastRow < 2) {
    return jsonResponse_({ status: "success" });
  }

  const orderIndex = {};
  order.forEach((name, i) => {
    orderIndex[name.toLowerCase()] = i;
  });

  const values = sheet.getRange(2, 1, lastRow - 1, header.length).getValues();
  for (let i = 0; i < values.length; i++) {
    const row = values[i];
    if (String(row[col.client] || "").trim().toLowerCase() !== clientSlug) continue;
    const idx = orderIndex[String(row[col.workoutName] || "").trim().toLowerCase()];
    if (idx === undefined) continue;
    sheet.getRange(i + 2, col.workoutOrder + 1).setValue(idx);
  }

  return jsonResponse_({ status: "success" });
}

/**
 * Deletes the given 1-based sheet rows (ascending order). Every Sheets call
 * is its own round trip and that's what makes a save slow — deleting a
 * 25-set session one row at a time was ~25 of them — so each contiguous run
 * of rows goes in a single deleteRows call instead. Bottom-up, so removing a
 * run never shifts the row numbers of the runs still waiting above it.
 */
function deleteRowNumbers_(sheet, rowNumbers) {
  let runEnd = rowNumbers.length - 1;
  while (runEnd >= 0) {
    let runStart = runEnd;
    while (runStart > 0 && rowNumbers[runStart - 1] === rowNumbers[runStart] - 1) runStart--;
    const firstRow = rowNumbers[runStart];
    const count = runEnd - runStart + 1;
    try {
      sheet.deleteRows(firstRow, count);
    } catch (err) {
      // Sheets refuses to delete every non-frozen row on a tab (these tabs
      // freeze their header). That only happens when the rows being removed
      // are ALL the data there is, so blanking them is equivalent — the
      // next append reuses the space, and readers skip rows with no client.
      sheet.getRange(firstRow, 1, count, sheet.getMaxColumns()).clearContent();
    }
    runEnd = runStart - 1;
  }
}

/**
 * Deletes every row where column `matchCol` equals `matchValue` (case-
 * insensitive) and, if `matchCol2` >= 0, column `matchCol2` also equals
 * `matchValue2`.
 */
function deleteMatchingRows_(sheet, lastRow, matchCol, matchValue, matchCol2, matchValue2) {
  if (lastRow < 2) return;
  const numCols = sheet.getLastColumn();
  const values = sheet.getRange(2, 1, lastRow - 1, numCols).getValues();
  const matchingRows = [];
  for (let i = 0; i < values.length; i++) {
    const matches1 = String(values[i][matchCol] || "").trim().toLowerCase() === matchValue;
    const matches2 = matchCol2 < 0 || String(values[i][matchCol2] || "").trim().toLowerCase() === matchValue2.toLowerCase();
    if (matches1 && matches2) matchingRows.push(i + 2);
  }
  deleteRowNumbers_(sheet, matchingRows);
}

/**
 * Removes one named workout entirely — the builder's "Delete this workout"
 * button. PIN-gated for the same reason as assigning one.
 */
function handleDeleteWorkout_(payload) {
  if (!checkPin_(payload.pin)) {
    return jsonResponse_({ status: "unauthorized" });
  }

  const clientSlug = String(payload.clientSlug || "").trim().toLowerCase();
  const workoutName = String(payload.workoutName || "").trim();
  if (!clientSlug || !workoutName) {
    return jsonResponse_({ status: "error", message: "Missing client or workout name." });
  }

  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(WORKOUT_EXERCISES_SHEET_NAME);
  if (!sheet) {
    return jsonResponse_({ status: "error", message: "Run setupWorkoutSheets first." });
  }

  const header = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
  const col = {
    client: findColumn_(header, "Client"),
    workoutName: findColumn_(header, "Workout Name"),
  };
  deleteMatchingRows_(sheet, sheet.getLastRow(), col.client, clientSlug, col.workoutName, workoutName);

  return jsonResponse_({ status: "success" });
}

/**
 * Makes sure the Logged Sets tab has every column the current code reads and
 * writes, adding any that are missing at the end of the header (everything
 * looks columns up by NAME, so where they sit doesn't matter).
 *
 * The live tab was created before "Workout Name" and "Notes" existed, and
 * setupWorkoutSheets only creates a tab that's missing entirely — it never
 * adds columns to one that's already there. Without them, every save
 * silently dropped the session notes, and there was no workout name on any
 * row to tell one workout's sets from another's, so replacing a session
 * could never find the rows it was meant to replace. Doing this on demand
 * means no manual migration step to remember.
 */
function ensureLoggedSetsColumns_(sheet) {
  return ensureColumns_(sheet, [
    "Workout Name", "Notes",
    // Boxing rounds (2026-11-07): a round row still has a Set Number/Weight
    // (always 0)/Reps (always 0), plus how long it actually ran and which
    // kind it was — see handleSaveWorkoutSession_ and the "skip round/pads"
    // rule everywhere else that reads this tab (muscle map, weekly recap,
    // Strength Progress, personal bests, "last time" prefill).
    "Duration (s)", "Type",
    // "Log something else" (2026-11-08): a run/walk row's Type is "run"/
    // "walk", Weight/Reps still 0, Duration still the time — this is just
    // the extra number neither of those already carries.
    "Distance (km)",
    // Which gym the set was done at (2026-12-10). Blank on older rows, and
    // on runs, walks and pad rounds.
    "Gym",
  ]);
}

/**
 * One-time (safe to re-run): run from the editor. Creates the Gyms tab with its
 * headers only, and adds the Gym column to Logged Sets. Never overwrites or
 * removes anything already there. Clients add the gyms themselves from the app;
 * set On to N to stop one being offered (sets logged there keep its name).
 */
function seedGyms() {
  getOrCreateSheetByName_(GYMS_SHEET_NAME, GYMS_HEADER_);
  const logged = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(LOGGED_SETS_SHEET_NAME);
  if (logged) ensureLoggedSetsColumns_(logged);
  Logger.log("Gyms tab ready.");
}

/** "Anytime Leichhardt" and "anytime-leichhardt" are the same gym. Same rule as gymKey in card/sheet.js. */
function gymKey_(name) {
  return String(name || "").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

/**
 * One-time (safe to re-run): make the gym names uniform, "Plus Glebe", "Plus Dulwich Hill" and so on
 * (Max, 2026-12-13). Renames the gym on the Gyms tab (and fills a blank Suburb), keeps the old spelling
 * in Old Names so phones still holding it resolve to the new name, and rewrites the Gym on every logged
 * set so history, personal bests and Strength Progress stay attached to the same gym. Anything else is
 * left alone. Run it again after adding to GYM_RENAMES_.
 */
const GYM_RENAMES_ = [
  { from: "Plus Fitness", to: "Plus Glebe", suburb: "Glebe" },
  { from: "Plus Dulwich", to: "Plus Dulwich Hill", suburb: "Dulwich Hill" },
  { from: "Tuggeranong", to: "Plus Tuggeranong", suburb: "Tuggeranong" },
  { from: "Plus Leichhardt", to: "Plus Leichhardt", suburb: "Leichhardt" },
];

function renameGymsUniform() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = getOrCreateSheetByName_(GYMS_SHEET_NAME, GYMS_HEADER_);
  const header = ensureColumns_(sheet, GYMS_HEADER_);
  const col = { gym: findColumn_(header, "Gym"), suburb: findColumn_(header, "Suburb"), oldNames: findColumn_(header, "Old Names") };
  let renamedGyms = 0;
  if (sheet.getLastRow() >= 2) {
    const range = sheet.getRange(2, 1, sheet.getLastRow() - 1, header.length);
    const rows = range.getDisplayValues();
    rows.forEach((r) => {
      const rule = GYM_RENAMES_.find((x) => gymKey_(x.from) === gymKey_(r[col.gym]) || gymKey_(x.to) === gymKey_(r[col.gym]));
      if (!rule) return;
      if (r[col.gym] !== rule.to) {
        const olds = String(r[col.oldNames] || "").split(",").map((n) => n.trim()).filter(Boolean);
        if (!olds.some((n) => gymKey_(n) === gymKey_(r[col.gym]))) olds.push(r[col.gym]);
        r[col.oldNames] = olds.join(", ");
        r[col.gym] = rule.to;
        renamedGyms++;
      }
      if (!String(r[col.suburb]).trim()) r[col.suburb] = rule.suburb;
    });
    range.setValues(rows);
  }
  let renamedSets = 0;
  const logged = ss.getSheetByName(LOGGED_SETS_SHEET_NAME);
  if (logged && logged.getLastRow() >= 2) {
    const lh = logged.getRange(1, 1, 1, logged.getLastColumn()).getValues()[0];
    const gc = findColumn_(lh, "Gym");
    if (gc >= 0) {
      const range = logged.getRange(2, gc + 1, logged.getLastRow() - 1, 1);
      const values = range.getValues();
      values.forEach((v) => {
        const rule = GYM_RENAMES_.find((x) => gymKey_(x.from) === gymKey_(v[0]));
        if (rule && v[0] !== rule.to) {
          v[0] = rule.to;
          renamedSets++;
        }
      });
      range.setValues(values);
    }
  }
  Logger.log("Gyms renamed: " + renamedGyms + ". Logged set rows updated: " + renamedSets + ".");
  return { renamedGyms: renamedGyms, renamedSets: renamedSets };
}

/**
 * A client adding the gym they train at ("+ Add my gym"). No PIN, like adding
 * an exercise. A near-duplicate (same name ignoring capitals, spaces and
 * punctuation) is never added twice: the one already there is sent back, even
 * if Max has switched it off (it stays off).
 */
function handleAddGym_(payload) {
  const name = String(payload.name || "").replace(/\s+/g, " ").trim().slice(0, 40);
  const suburb = String(payload.suburb || "").replace(/\s+/g, " ").trim().slice(0, 40);
  const key = gymKey_(name);
  if (!key) return jsonResponse_({ status: "error", message: "Type the gym's name." });

  const always = GYM_ALWAYS_.find((n) => gymKey_(n) === key);
  if (always) return jsonResponse_({ status: "success", existing: true, gym: { name: always, suburb: "" } });

  const sheet = getOrCreateSheetByName_(GYMS_SHEET_NAME, GYMS_HEADER_);
  const header = ensureColumns_(sheet, GYMS_HEADER_);
  const col = {
    on: findColumn_(header, "On"),
    gym: findColumn_(header, "Gym"),
    suburb: findColumn_(header, "Suburb"),
    addedBy: findColumn_(header, "Added By"),
    added: findColumn_(header, "Added"),
    oldNames: findColumn_(header, "Old Names"),
  };
  const lastRow = sheet.getLastRow();
  if (lastRow >= 2) {
    const rows = sheet.getRange(2, 1, lastRow - 1, header.length).getDisplayValues();
    // An old spelling of a renamed gym finds the renamed one too.
    const matches = rows.filter((r) => gymKey_(r[col.gym]) === key || String(r[col.oldNames] || "").split(",").some((n) => gymKey_(n) === key));
    // Prefer one that's switched on.
    const match = matches.find((r) => !/^n/i.test(String(r[col.on]).trim())) || matches[0];
    if (match) {
      return jsonResponse_({ status: "success", existing: true, gym: { name: String(match[col.gym]).trim(), suburb: String(match[col.suburb]).trim() } });
    }
  }

  const row = new Array(header.length).fill("");
  row[col.on] = "Y";
  row[col.gym] = cleanNote_(name, 40);
  row[col.suburb] = cleanNote_(suburb, 40);
  row[col.addedBy] = String(payload.addedBy || "").toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 60);
  row[col.added] = Utilities.formatDate(new Date(), TIMEZONE, "yyyy-MM-dd");
  sheet.getRange(sheet.getLastRow() + 1, 1, 1, header.length).setValues([row]);
  return jsonResponse_({ status: "success", existing: false, gym: { name, suburb } });
}

/**
 * Same idea for the Workout Exercises tab: the coach's per-exercise tips
 * ("Exercise Notes") and the note shown at the top of a workout ("Workout
 * Notes"). Older tabs don't have them, so they're added the first time a
 * workout is saved rather than needing a manual migration.
 */
function ensureWorkoutExercisesColumns_(sheet) {
  return ensureColumns_(sheet, [
    "Exercise Notes", "Workout Notes", "Superset", "Superset Rest",
    // Boxing rounds (2026-11-07): a block is one exercise row with Block
    // Type = "Rounds" instead of the usual blank. Target Sets doubles as
    // the round count for a Rounds block, same column either way.
    "Block Type", "Work Seconds", "Rest Seconds", "Combos", "Run By", "Easier Option",
    // Drop sets (2026-11-17): how many drops the coach planned on this exercise's last set, 1-3; blank = none.
    "Drop Sets",
    // A/B training weeks (2026-12-18): Days B = the days in a B week ("none" = rests that week); Week A Start = a date in an A week, weeks alternate from there.
    "Days B", "Week A Start",
    // Picking the week, and a second A-week order (2026-12-21): Days A2 = the days of an A week run in order 2
    // (blank on every row = no order 2); Move Abs = "Y"/"N" (blank = on for an A/B client): abs move for recovery.
    "Days A2", "Move Abs",
  ]);
}

function ensureExerciseColumns_(sheet) {
  return ensureColumns_(sheet, ["Movement", "Body Part", "Equipment", "Primary Muscles", "Secondary Muscles", "Best View", "Aliases", "Muscle Weights"]);
}

/** Adds any of `names` that are missing from the sheet's header row (at the end — everything looks columns up by NAME, so position doesn't matter) and returns the up-to-date header. */
function ensureColumns_(sheet, names) {
  const header = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
  for (const name of names) {
    if (findColumn_(header, name) >= 0) continue;
    if (sheet.getMaxColumns() < header.length + 1) {
      sheet.insertColumnsAfter(sheet.getMaxColumns(), header.length + 1 - sheet.getMaxColumns());
    }
    sheet.getRange(1, header.length + 1).setValue(name);
    header.push(name);
  }
  return header;
}

/**
 * Coach-typed text (an exercise tip, a workout note) made safe to store in a
 * cell: line endings normalised, trimmed, capped at maxLen. Sheets reads
 * anything starting with = + - or @ as a formula rather than text, so those
 * get a leading apostrophe, which forces plain text (and isn't stored).
 */
function cleanNote_(value, maxLen) {
  const text = String(value == null ? "" : value).replace(/\r\n?/g, "\n").trim().slice(0, maxLen);
  return /^[=+\-@]/.test(text) ? "'" + text : text;
}

/**
 * A "Date" cell as "yyyy-MM-dd". The column holds real dates, not text —
 * Sheets turns "2026-09-16" into a date the moment it's written — so
 * getValues() hands back Date objects, and comparing String(thatDate) to
 * "2026-09-16" can never be equal. That mismatch is why a re-save used to
 * pile a second copy of the session on top of the first instead of
 * replacing it. Date cells are read in the spreadsheet's own time zone,
 * which is what they were interpreted in when written.
 */
function dateCellToString_(value, spreadsheetTimeZone) {
  if (value instanceof Date) {
    return Utilities.formatDate(value, spreadsheetTimeZone, "yyyy-MM-dd");
  }
  const text = String(value || "").trim();
  const m = text.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  return m ? `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}` : text;
}

/**
 * The workout logger saving a session — "Log Workout" on workout/index.html —
 * and also the endpoint the workout-history editor (calendar.html) uses to
 * auto-save edits to a PAST day: same shape, plus an explicit `date`.
 * Deliberately no PIN, same link-only trust model as the rest of the
 * client-facing card.
 *
 * Replaces the whole saved session for this (client, workout, date) rather
 * than patching individual rows: the caller always submits the complete
 * current state, so swapping whatever was there for a fresh copy is both
 * simpler and far faster than hunting down and rewriting matching rows one
 * at a time. `sets` may legitimately be empty — that's how the history
 * editor clears a day down to nothing (e.g. removing its last exercise).
 * Other days/workouts are never touched. Rows logged before the Workout
 * Name column existed have it blank; there's no telling which workout they
 * were, so they count as part of whichever session is replacing that day.
 *
 * The new rows are appended BEFORE the old ones are deleted, so a failure
 * part-way through leaves a duplicate that the next save cleans up, rather
 * than a session that has vanished.
 *
 * The lookup for "does this day's row already exist" only scans the last
 * MAX_SCAN_ROWS of the sheet when saving TODAY — since new saves are always
 * appended at the bottom, today's own rows (if any exist from an earlier
 * save today) are always near the current end, no matter how many months
 * of history sit above them. That bound would be wrong for an edit to an
 * OLDER date though — those rows are NOT near the end, they're wherever
 * they were originally appended — so a historical edit (date != today)
 * scans the whole sheet instead. Slower, but correctness matters more than
 * speed for what's a rare, manual action, and skipping the bound entirely
 * for a past-date edit would otherwise leave the original rows in place
 * untouched while the "edit" just appends a duplicate copy alongside them.
 */
function handleSaveWorkoutSession_(payload) {
  const clientSlug = String(payload.clientSlug || "").trim().toLowerCase();
  const workoutName = String(payload.workoutName || "").trim();
  const sets = Array.isArray(payload.sets) ? payload.sets : [];
  const notes = String(payload.notes || "").trim();
  if (!clientSlug || !workoutName) {
    return jsonResponse_({ status: "error", message: "Missing client or workout name." });
  }

  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = ss.getSheetByName(LOGGED_SETS_SHEET_NAME);
  if (!sheet) {
    return jsonResponse_({ status: "error", message: "Run setupWorkoutSheets first." });
  }

  const header = ensureLoggedSetsColumns_(sheet);
  const col = {
    client: findColumn_(header, "Client"),
    workoutName: findColumn_(header, "Workout Name"),
    exercise: findColumn_(header, "Exercise"),
    setNumber: findColumn_(header, "Set Number"),
    weight: findColumn_(header, "Weight (kg)"),
    reps: findColumn_(header, "Reps"),
    date: findColumn_(header, "Date"),
    timestamp: findColumn_(header, "Timestamp"),
    notes: findColumn_(header, "Notes"),
    duration: findColumn_(header, "Duration (s)"),
    type: findColumn_(header, "Type"),
    distance: findColumn_(header, "Distance (km)"),
    gym: findColumn_(header, "Gym"),
  };

  const now = new Date();
  const todayStr = Utilities.formatDate(now, TIMEZONE, "yyyy-MM-dd");
  const requestedDate = String(payload.date || "").trim();
  const isPastDateEdit = /^\d{4}-\d{2}-\d{2}$/.test(requestedDate) && requestedDate !== todayStr;
  const targetDateStr = isPastDateEdit ? requestedDate : todayStr;

  const lastRow = sheet.getLastRow();
  let scanStart, scanCount;
  if (isPastDateEdit) {
    scanStart = 2;
    scanCount = Math.max(lastRow - 1, 0);
  } else {
    const MAX_SCAN_ROWS = 1000;
    scanCount = Math.min(lastRow - 1, MAX_SCAN_ROWS);
    scanStart = lastRow - scanCount + 1;
  }
  const existing = scanCount > 0 ? sheet.getRange(scanStart, 1, scanCount, header.length).getValues() : [];

  const spreadsheetTimeZone = ss.getSpreadsheetTimeZone();
  const wantedWorkout = workoutName.toLowerCase();
  const oldRows = [];
  for (let i = 0; i < existing.length; i++) {
    const r = existing[i];
    if (dateCellToString_(r[col.date], spreadsheetTimeZone) !== targetDateStr) continue;
    if (String(r[col.client] || "").trim().toLowerCase() !== clientSlug) continue;
    const rowWorkout = String(r[col.workoutName] || "").trim().toLowerCase();
    if (rowWorkout && rowWorkout !== wantedWorkout) continue;
    oldRows.push(scanStart + i);
  }

  const newRows = [];
  for (const s of sets) {
    const exercise = String(s.exercise || "").trim();
    const setNumber = Number(s.setNumber);
    const weight = Number(s.weight);
    const reps = Number(s.reps);
    if (!exercise || !Number.isFinite(setNumber) || !Number.isFinite(weight) || !Number.isFinite(reps)) continue;

    const rowValues = new Array(header.length).fill("");
    rowValues[col.client] = clientSlug;
    rowValues[col.workoutName] = workoutName;
    rowValues[col.exercise] = exercise;
    rowValues[col.setNumber] = setNumber;
    rowValues[col.weight] = weight;
    rowValues[col.reps] = reps;
    rowValues[col.date] = targetDateStr;
    rowValues[col.timestamp] = now;
    // Repeated on every row of this save, same as Workout Name — a session
    // note isn't per-set, but there's no separate per-session tab, so it
    // rides along on each of that session's own rows instead.
    rowValues[col.notes] = notes;
    // Boxing rounds (2026-11-07): weight/reps above are always 0 for these;
    // Duration is the seconds actually done (ended early counts less than a
    // full round), and Type tells a "round" (client-run, counts on the
    // muscle map) from "pads" (coach-run, session history only). Blank Type
    // is every ordinary set, unchanged.
    if (col.duration >= 0) {
      const duration = Number(s.duration);
      if (Number.isFinite(duration) && duration >= 0) rowValues[col.duration] = Math.round(duration);
    }
    if (col.type >= 0 && (s.type === "round" || s.type === "pads" || s.type === "run" || s.type === "walk" || s.type === "interval" || s.type === "amrap")) rowValues[col.type] = s.type;
    // "Log something else" (2026-11-08): a run/walk's distance. Weight/Reps
    // above are already 0 for these, same shape as a boxing round.
    if (col.distance >= 0) {
      const distance = Number(s.distance);
      if (Number.isFinite(distance) && distance >= 0) rowValues[col.distance] = distance;
    }
    // Where this set was done. Pad work, runs and walks aren't tied to a gym.
    if (col.gym >= 0 && s.type !== "pads" && s.type !== "run" && s.type !== "walk") rowValues[col.gym] = cleanNote_(s.gym, 40);
    newRows.push(rowValues);
  }

  if (newRows.length) {
    sheet.getRange(lastRow + 1, 1, newRows.length, header.length).setValues(newRows);
  }
  deleteRowNumbers_(sheet, oldRows);

  return jsonResponse_({ status: "success" });
}

function handleCheckGroceryCode_(payload) {
  if (!checkGroceryCode_(payload.code)) {
    return jsonResponse_({ status: "unauthorized" });
  }
  return jsonResponse_({ status: "success" });
}

function handleAddGroceryItem_(payload) {
  if (!checkGroceryCode_(payload.code)) {
    return jsonResponse_({ status: "unauthorized" });
  }

  const surname = String(payload.surname || "").trim();
  const item = String(payload.item || "").trim();
  if (!surname || !item) {
    return jsonResponse_({ status: "error", message: "Missing surname or item." });
  }

  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(GROCERY_SHEET_NAME);
  if (!sheet) {
    return jsonResponse_({ status: "error", message: "Run setupGrocerySheet first." });
  }

  const header = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
  const col = {
    id: findColumn_(header, "ID"),
    surname: findColumn_(header, "Surname"),
    item: findColumn_(header, "Item"),
    addedAt: findColumn_(header, "Added At"),
  };

  const id = Utilities.getUuid();
  const newRow = new Array(header.length).fill("");
  if (col.id >= 0) newRow[col.id] = id;
  if (col.surname >= 0) newRow[col.surname] = surname;
  if (col.item >= 0) newRow[col.item] = item;
  if (col.addedAt >= 0) newRow[col.addedAt] = new Date();
  sheet.appendRow(newRow);

  return jsonResponse_({ status: "success", id });
}

/** Double-tap/double-click removal on the client side lands here — deletes the row outright rather than marking it done, matching the brief. */
function handleDeleteGroceryItem_(payload) {
  if (!checkGroceryCode_(payload.code)) {
    return jsonResponse_({ status: "unauthorized" });
  }

  const id = String(payload.id || "").trim().toLowerCase();
  if (!id) {
    return jsonResponse_({ status: "error", message: "Missing id." });
  }

  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(GROCERY_SHEET_NAME);
  if (!sheet) {
    return jsonResponse_({ status: "error", message: "Run setupGrocerySheet first." });
  }

  const lastRow = sheet.getLastRow();
  const header = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
  const idCol = findColumn_(header, "ID");
  deleteMatchingRows_(sheet, lastRow, idCol, id, -1, "");

  return jsonResponse_({ status: "success" });
}

// ===========================================================================
// 1-ON-1 BOOKING — clients book from their membership card (card/book.html)
// ===========================================================================
//
// The bookings live in a SEPARATE, PRIVATE Google Sheet ("MaxFit Bookings")
// that setupBooking() creates — not in the CRM. The CRM is shared "Anyone with
// the link" and the pages read it directly, so a Bookings tab there would show
// every client's name and session times to anyone holding the sheet id (which
// is in this public repo). The card never reads the booking sheet: it asks this
// script, which only ever hands a client their OWN bookings plus anonymous free
// times.
//
// Tabs in that sheet:
//   Availability  Max's weekly 1-on-1 hours. Edited by hand.
//   Time Off      Days Max is away. Edited by hand.
//   Settings      Notice and cancellation rules, who gets emailed, how clients
//                 message Max, and whether a booking code is required.
//   Clients       Each client's personal booking code, with a ready-made text
//                 to send them, and their email. issueBookingCodes() fills it in.
//   Bookings      One row per booking. This script writes it; Max can change a
//                 Status to Cancelled to free a slot.
//   Upcoming      A read-only list of what's coming up (a formula).
//   Prices        What a client with no sessions left can buy, and its Stripe Pay link.
//   Payments      A ledger of every Stripe payment credited, written by this script.
//
// A time is only offered if it sits on the grid an Availability row generates,
// isn't inside Time Off, isn't too soon or too far ahead, and doesn't overlap an
// active booking. Booking re-checks all of that under the script lock, so two
// people can't take the same time. Booking doesn't use up a session — that still
// happens at check-in — but a client can't hold more bookings than they have
// sessions left (Settings can switch that off).
//
// WHO IS ASKING. A client's slug and Check-in Token are both readable in the
// public CRM, so they prove nothing. Instead each client gets a personal
// booking code that lives only in the private Clients tab; Max texts it to
// them and they type it once per phone. Five wrong codes for one slug locks
// that slug out for 15 minutes (CacheService). Settings > "Require booking
// code" = No goes back to slug + Check-in Token for anyone who wants that.
//
// EMAILS. Max is emailed on every booking and cancel. A client with an address
// in the Clients tab's Email column is emailed too: a confirmation with a
// calendar file when they book, and a note when they cancel (Settings > "Email
// clients" switches it off; "Meeting place" goes in the email). The address is
// copied from the CRM by issueBookingCodes() when it has one, or typed by the
// client in the Book page's email box the first time, and kept only in the
// private Clients tab. An email can never fail a booking.
//
// PAYING. A client with no sessions left can buy more on Stripe (see "Online
// payments" below): singles or 6-packs from the Prices tab, credited to
// "1 on 1 Remaining" automatically once Stripe says they've paid.

const BOOKING_SHEET_ID_PROPERTY = "BOOKING_SHEET_ID";
const BOOKING_SELFTEST_SHEET_ID_PROPERTY = "BOOKING_SELFTEST_SHEET_ID";
const BOOKING_SHEET_TITLE = "MaxFit Bookings";
// The private "MaxFit Macros" sheet's id (Script Properties, pasted by Max —
// see the "MaxFit Macros" sheet's own url). Optional: lets issueBookingCodes
// fill in each client's Fuel Link automatically; blank just leaves that
// column empty rather than breaking anything (same fail-open spirit as
// every other optional cross-project read in this file).
const MACRO_SHEET_ID_PROPERTY = "MACRO_SHEET_ID";
const BOOKING_NOTIFY_DEFAULT = "max.french28@gmail.com";
const BOOKING_SITE_URL = "https://maxfit.now"; // where the Book page lives, for the link in a client's confirmation email
const BOOKING_DEFAULT_MINUTES = 45;

// No I, L, O, 0 or 1, so a code is easy to read out and to type.
const BOOKING_CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const BOOKING_CODE_LENGTH = 6;
const BOOKING_MAX_WRONG_CODES = 5;
const BOOKING_LOCKOUT_SECONDS = 900;

const BOOKING_TABS = {
  availability: "Availability",
  timeOff: "Time Off",
  settings: "Settings",
  clients: "Clients",
  bookings: "Bookings",
  upcoming: "Upcoming",
  prices: "Prices",
  payments: "Payments",
  locations: "Locations",
};
const BOOKING_AVAILABILITY_HEADER = ["On", "Day", "Start", "End", "Session Minutes", "Buffer Minutes"];
const BOOKING_TIME_OFF_HEADER = ["From", "To", "Note"];
const BOOKING_SETTINGS_HEADER = ["Setting", "Value", "What it does"];
const BOOKING_CLIENTS_HEADER = ["Name", "Slug", "Booking Code", "Text to send", "Email", "Fuel Link", "Card Link"];
// Column 12 (Location), deliberately past the first ten the Upcoming tab's
// formula reads by letter — same reasoning as Calendar Event Id at 11.
// Columns 13 and 14 (Type: 1-on-1 or Duo; Partner: the second person's name for a duo).
const BOOKINGS_HEADER = ["Booking ID", "Date", "Start", "End", "Minutes", "Client", "Client Slug", "Status", "Booked At", "Cancelled At", "Calendar Event Id", "Location", "Type", "Partner", "Notes"];
// Empty by default — unlike Prices, there's no sensible generic starting
// row here, Max adds his own real places. A client only sees a location
// step at all once at least one row here is On.
const BOOKING_LOCATIONS_HEADER = ["On", "Name", "Address"];
// Adds to: "1-on-1" (the default, blank means this) or "Duo". Only for / Replaces
// are for a client on a special rate (Bec and Sean): a row with Only for set is
// shown ONLY to the clients listed there (card ids, comma separated), and the
// row named in Replaces (a lookup key) is hidden from them, so they see their own
// price instead of the standard one.
const BOOKING_PRICES_HEADER = ["On", "Name", "Sessions", "Price", "Stripe lookup key", "Pay link", "Adds to", "Only for", "Replaces"];
const BOOKING_PAYMENTS_HEADER = ["Stripe Session", "Paid At", "Client", "Slug", "Item", "Sessions", "Amount", "Before", "After", "Status", "Note"];

// Online payments (Stripe). The key is a Script Property, never in this file.
const BOOKING_STRIPE_KEY_PROPERTY = "STRIPE_SECRET_KEY";
const BOOKING_STRIPE_SYNCED_PROPERTY = "STRIPE_BOOKING_SYNCED_TO";
const BOOKING_STRIPE_LAST_SYNC_PROPERTY = "STRIPE_BOOKING_LAST_SYNC_AT";
const BOOKING_PAY_REF_PREFIX = "pt-"; // client_reference_id on our Payment Links is pt-<slug>. FUEL's are fuel-<slug>.
const BOOKING_PAY_LINK_PREFIX = "https://buy.stripe.com/";
const BOOKING_SYNC_OVERLAP_SECONDS = 172800; // each sync looks back two days, so a slow or failed run can't lose a payment
const BOOKING_PAY_CHECKS_PER_MINUTE = 30; // how many "did my payment arrive?" questions to put to Stripe per minute, whoever asks
const BOOKING_MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

// The Settings tab starts with these rows; a re-run of setupBooking() adds any that are missing.
const BOOKING_SETTING_DEFAULTS = [
  ["Notify email", BOOKING_NOTIFY_DEFAULT, "Who is emailed for every booking and cancellation. Leave blank for no emails."],
  ["Min notice hours", 12, "Clients can't book a time closer than this."],
  ["Book ahead days", 28, "How far ahead clients can book."],
  ["Cancel notice hours", 24, "Clients can cancel up to this many hours before. After that they have to message you."],
  ["Require session left", "Yes", "Yes: a client needs a 1-on-1 session left (not already booked) to book. No: anyone can book."],
  ["Max active bookings", 6, "The most upcoming bookings one client can hold at once."],
  ["Require booking code", "Yes", "Yes: a client types their personal code (Clients tab) once per phone. No: anyone with a client's card link can book as them."],
  ["Contact link", "", "How clients message you. Put {message} where the ready-typed message goes. WhatsApp: https://wa.me/61400000000?text={message}   Text: sms:+61400000000?&body={message}. Leave blank to hide the Message Max buttons."],
  ["Email clients", "Yes", "Yes: a client with an email on the Clients tab gets a confirmation (with a calendar file) when they book, and a note when they cancel. No: only you are emailed."],
  ["Meeting place", "", "Where you meet clients, e.g. Petersham Park by the rotunda. It goes in the confirmation email and the calendar file. Leave blank to leave it out."],
  ["Arrive early (minutes)", 10, "How many minutes before the session you want clients there to warm up on their own, so you can get straight into training. Goes in the confirmation email. 0 leaves it out."],
  ["Online payments", "No", "Yes: a client with no 1-on-1 sessions left sees Buy buttons (from the Prices tab) instead of \"message Max\". Needs the Stripe key in Script Properties and a Pay link on the Prices tab. No: they're told to message you."],
];

// The Prices tab starts with these rows. The Price is only what the button says: Stripe charges what the Pay link says.
// Prices from 27 Oct 2026 (Max's decision): one-on-one $70 / $90 / $110, duo $50 / $60 / $75 each,
// no packs. Bec and Sean stay on $50 for 45 minutes for good. A row with no Pay link isn't shown to clients.
const BOOKING_PRICE_DEFAULTS = [
  ["Yes", "1-on-1 session, 30 min", 1, "$70", "pt_single_30", "", "1-on-1", "", ""],
  ["Yes", "1-on-1 session, 45 min", 1, "$90", "pt_single_45", "", "1-on-1", "", ""],
  ["Yes", "1-on-1 session, 60 min", 1, "$110", "pt_single_60", "", "1-on-1", "", ""],
  ["Yes", "Duo session, 30 min", 1, "$100 for two", "pt_duo_30", "", "Duo", "", ""],
  ["Yes", "Duo session, 45 min", 1, "$120 for two", "pt_duo_45", "", "Duo", "", ""],
  ["Yes", "Duo session, 60 min", 1, "$150 for two", "pt_duo_60", "", "Duo", "", ""],
  ["Yes", "1-on-1 session, 45 min (your rate)", 1, "$50", "pt_single_45_founding", "", "1-on-1", "beccampbell,seancampbell", "pt_single_45"],
];
// Rows from the old price list that stop being offered (anyone who already holds 6-pack sessions keeps them).
const BOOKING_RETIRED_PRICE_KEYS = ["pt_pack6_30", "pt_pack6_45"];

// Set only by bookingSelfTest(), and only for that one run: every run of the
// script starts with a fresh copy of this file's globals, so the self-test
// pointing at its scratch sheet can never redirect a real client's request.
let bookingSheetOverride_ = null;

// Set only by bookingSelfTest(), same spirit as bookingSheetOverride_ above
// (2026-10-08) — the self-test's slot-count checks assume a clean slate
// with nothing else in the way, but Max's actual Google Calendar is real
// and has whatever's really on it that day, which there's no scratch
// version of the way there's a scratch spreadsheet. Without this, the
// self-test can fail not because anything's broken but because Max
// genuinely has something on at the exact time it tries to book — and it
// would also leave real, if short-lived, test events on his actual
// calendar every run. Checked by bookingApplyCalendarBusy_,
// bookingSyncCalendarCreate_ and bookingSyncCalendarDelete_.
let bookingSkipCalendarSync_ = false;

/**
 * One-time helper — run it from the Apps Script editor (pick setupBooking in
 * the toolbar dropdown, then Run). Creates the private "MaxFit Bookings"
 * sheet with its tabs and remembers it, and emails Max the link. Safe to
 * re-run: it only adds what's missing and never touches existing rows.
 */
function setupBooking() {
  let ss = bookingBook_();
  let created = false;
  if (!ss) {
    ss = SpreadsheetApp.create(BOOKING_SHEET_TITLE);
    PropertiesService.getScriptProperties().setProperty(BOOKING_SHEET_ID_PROPERTY, ss.getId());
    ss.getSheets()[0].setName(BOOKING_TABS.availability); // a new sheet starts with one empty tab
    created = true;
  }
  ss.setSpreadsheetTimeZone(TIMEZONE);

  const yesNo = SpreadsheetApp.newDataValidation().requireValueInList(["Yes", "No"], true).setAllowInvalid(true).build();
  const weekdays = SpreadsheetApp.newDataValidation().requireValueInList(["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"], true).setAllowInvalid(true).build();

  // Every example row starts switched OFF, so nothing is offered to clients
  // until Max has set his real hours and turned rows on.
  const availability = bookingEnsureTab_(ss, BOOKING_TABS.availability, BOOKING_AVAILABILITY_HEADER, [
    ["No", "Mon", "16:00", "19:00", 45, 0],
    ["No", "Tue", "06:00", "09:00", 45, 0],
    ["No", "Wed", "16:00", "19:00", 45, 0],
    ["No", "Thu", "16:00", "19:00", 45, 0],
    ["No", "Sat", "09:00", "11:00", 45, 0],
  ], ["Start", "End"]);
  if (availability.isNew) {
    availability.sheet.getRange(2, 1, 60, 1).setDataValidation(yesNo);
    availability.sheet.getRange(2, 2, 60, 1).setDataValidation(weekdays);
    availability.sheet.setColumnWidth(8, 560);
    availability.sheet.getRange(1, 8, 6, 1).setValues([
      ["How this tab works"],
      ["One row per block of time you take 1-on-1s. Set On to Yes to offer a row to clients (the examples are all No)."],
      ["Day is Mon, Tue, Wed... Start and End can be typed 06:00 or 6:00 AM. Clients can book any slot inside the block."],
      ["Session Minutes is how long each session is (45 if you leave it blank). Buffer Minutes is an optional gap after each one."],
      ["Turn a row off any time by setting On to No. Delete a row to remove it."],
      ["Days you're away go on the Time Off tab."],
    ]);
  }

  const timeOff = bookingEnsureTab_(ss, BOOKING_TABS.timeOff, BOOKING_TIME_OFF_HEADER, [
    ["2026-12-25", "2026-12-26", "Example: Christmas. Change or delete this row."],
  ], ["From", "To"]);
  if (timeOff.isNew) {
    timeOff.sheet.getRange(1, 1).setNote("Type dates like 2026-12-25. Leave To blank for a single day. Clients can't book these days.");
    timeOff.sheet.setColumnWidth(3, 320);
  }

  const settings = bookingEnsureTab_(ss, BOOKING_TABS.settings, BOOKING_SETTINGS_HEADER, BOOKING_SETTING_DEFAULTS, []);
  if (settings.isNew) {
    settings.sheet.setColumnWidth(1, 190);
    settings.sheet.setColumnWidth(2, 220);
    settings.sheet.setColumnWidth(3, 620);
  } else {
    bookingEnsureSettingRows_(settings.sheet); // settings added in a later version
  }

  const clients = bookingEnsureTab_(ss, BOOKING_TABS.clients, BOOKING_CLIENTS_HEADER, [], ["Slug", "Booking Code", "Email", "Fuel Link", "Card Link"]);
  if (clients.isNew) {
    clients.sheet.getRange(1, 3).setNote("Each client's personal booking code. Text it to them: they type it once on each phone. To give someone a new code, clear their cell and run issueBookingCodes.");
    clients.sheet.getRange(1, 5).setNote("Where this client's booking confirmations go. Copied from the CRM when it has one, or typed by the client the first time they book. Clear it to stop their emails.");
    clients.sheet.setColumnWidth(1, 200);
    clients.sheet.setColumnWidth(2, 170);
    clients.sheet.setColumnWidth(3, 120);
    clients.sheet.setColumnWidth(4, 620);
    clients.sheet.setColumnWidth(5, 240);
  }

  const bookings = bookingEnsureTab_(ss, BOOKING_TABS.bookings, BOOKINGS_HEADER, [], ["Date", "Start", "End", "Minutes", "Booked At", "Cancelled At"]);
  if (bookings.isNew) {
    bookings.sheet.getRange(1, 8).setNote("Booked = holds the slot. To cancel one yourself, change this to Cancelled. To block a slot, add a row with Status Booked. Keep the first ten columns in this order (the Upcoming tab reads them).");
    bookings.sheet.setColumnWidth(6, 180);
  }

  const upcoming = bookingEnsureTab_(ss, BOOKING_TABS.upcoming, ["Date", "Start", "End", "Minutes", "Client"], [], []);
  if (upcoming.isNew) {
    upcoming.sheet.getRange("A2").setFormula('=IFNA(SORT(FILTER(Bookings!B2:F, Bookings!H2:H="Booked", Bookings!B2:B>=TEXT(TODAY(),"yyyy-mm-dd")), 1, TRUE, 2, TRUE), "Nothing booked yet")');
    upcoming.sheet.setColumnWidth(5, 180);
  }

  const prices = bookingEnsureTab_(ss, BOOKING_TABS.prices, BOOKING_PRICES_HEADER, BOOKING_PRICE_DEFAULTS, ["Stripe lookup key", "Pay link"]);
  if (prices.isNew) {
    prices.sheet.getRange(1, 3).setNote("How many 1-on-1 sessions this adds to the client's \"1 on 1 Remaining\" when it's bought.");
    prices.sheet.getRange(1, 4).setNote("Only what the button says. Stripe charges what the Pay link is set to.");
    prices.sheet.getRange(1, 5).setNote("The lookup key on the Stripe price. It is how a payment is matched to this row, so it has to match exactly.");
    prices.sheet.getRange(1, 6).setNote("The Stripe Payment Link (https://buy.stripe.com/...). A row with no link isn't shown to clients.");
    prices.sheet.setColumnWidth(1, 60);
    prices.sheet.setColumnWidth(2, 220);
    prices.sheet.setColumnWidth(5, 170);
    prices.sheet.setColumnWidth(6, 380);
  }

  const locations = bookingEnsureTab_(ss, BOOKING_TABS.locations, BOOKING_LOCATIONS_HEADER, [], ["Name", "Address"]);
  if (locations.isNew) {
    locations.sheet.getRange(1, 1).setNote("Yes/blank to offer it. Add a row per place you train. Leave the whole tab empty to keep the old single \"Meeting place\" (Settings tab) behaviour — clients only see a location to pick once a row here is On.");
    locations.sheet.getRange(1, 3).setNote("Optional extra detail shown with the name, e.g. \"by the rotunda\". Leave blank to show just the name.");
    locations.sheet.setColumnWidth(1, 60);
    locations.sheet.setColumnWidth(2, 220);
    locations.sheet.setColumnWidth(3, 380);
  }

  const payments = bookingEnsureTab_(ss, BOOKING_TABS.payments, BOOKING_PAYMENTS_HEADER, [], ["Stripe Session", "Paid At", "Slug", "Amount", "Before", "After"]);
  if (payments.isNew) {
    payments.sheet.getRange(1, 1).setNote("One row per Stripe payment, written by the script. Please don't edit it: it is how a payment is only ever counted once.");
    payments.sheet.setColumnWidth(1, 300);
    payments.sheet.setColumnWidth(5, 220);
    payments.sheet.setColumnWidth(11, 420);
  }

  // Every client in the CRM gets a personal booking code (existing ones are left alone).
  const codes = issueBookingCodes();

  if (created) {
    try {
      MailApp.sendEmail({
        to: BOOKING_NOTIFY_DEFAULT,
        subject: "Your MaxFit booking sheet is ready",
        body: [
          "Your private booking sheet is ready:",
          ss.getUrl(),
          "",
          "1. Availability tab: set your real 1-on-1 hours, then change On to Yes on the rows you want to offer.",
          "2. Time Off tab: add any days you're away.",
          "3. Settings tab: check the rules, put your Contact link in so clients can message you from the page, and say where you meet clients (Meeting place) so it goes in their confirmation email.",
          "4. Clients tab: every client has a personal booking code and a ready-made text. Send each client theirs. They type it once on each phone. Clients with an email get a booking confirmation.",
          "5. Back in Apps Script, run bookingSelfTest once. It tries the whole booking flow on real Google and emails you the result.",
          "",
          "Bookings and the Upcoming list fill in here as clients book from their card.",
        ].join("\n"),
      });
    } catch (err) {
      // The link is in the log below either way.
    }
  }
  Logger.log((created ? "Created the booking sheet: " : "Booking sheet is already set up: ") + ss.getUrl());
  Logger.log("Booking codes: " + codes.added + " new, " + codes.filled + " filled in. Client emails copied from the CRM: " + codes.emails + ". Next: run bookingSelfTest.");
}

/** Adds any setting from BOOKING_SETTING_DEFAULTS that isn't on the Settings tab yet (matched by name), leaving everything Max has edited alone. */
function bookingEnsureSettingRows_(sheet) {
  const table = bookingTable_(sheet);
  const keyCol = findColumn_(table.header, "Setting");
  if (keyCol < 0) return;
  const have = {};
  table.rows.forEach(function (r) { have[String(r[keyCol]).trim().toLowerCase()] = true; });
  BOOKING_SETTING_DEFAULTS.forEach(function (row) {
    if (have[row[0].toLowerCase()]) return;
    sheet.getRange(sheet.getLastRow() + 1, 1, 1, row.length).setValues([row]);
  });
}

/** Gets (or creates) a tab. A NEW tab gets its header, example rows and plain-text columns; an existing one only gets any missing header columns. */
function bookingEnsureTab_(ss, name, header, seedRows, textColumns) {
  let sheet = ss.getSheetByName(name);
  let isNew = false;
  if (!sheet) {
    sheet = ss.insertSheet(name);
    isNew = true;
  } else if (sheet.getLastRow() === 0 && sheet.getLastColumn() === 0) {
    isNew = true;
  }
  if (isNew) {
    // Plain text first, so "06:00" and "2026-12-25" stay exactly as written
    // instead of turning into time and date values.
    textColumns.forEach(function (h) {
      const i = header.indexOf(h);
      if (i >= 0) sheet.getRange(2, i + 1, Math.max(sheet.getMaxRows() - 1, 1), 1).setNumberFormat("@");
    });
    sheet.getRange(1, 1, 1, header.length).setValues([header]);
    if (seedRows.length) sheet.getRange(2, 1, seedRows.length, header.length).setValues(seedRows);
    sheet.setFrozenRows(1);
    sheet.getRange(1, 1, 1, header.length).setFontWeight("bold");
  } else {
    ensureColumns_(sheet, header);
  }
  return { sheet: sheet, isNew: isNew };
}

/** The private booking spreadsheet, or null if setupBooking() hasn't run (or the sheet was deleted). */
function bookingBook_() {
  if (bookingSheetOverride_) return bookingSheetOverride_;
  const id = PropertiesService.getScriptProperties().getProperty(BOOKING_SHEET_ID_PROPERTY);
  if (!id) return null;
  try {
    return SpreadsheetApp.openById(id);
  } catch (err) {
    return null;
  }
}

/** The private "MaxFit Macros" sheet, or null if MACRO_SHEET_ID isn't set (or can't be opened) — fails open, same spirit as bookingBook_ above and the calendar sync. */
function macroBook_() {
  const id = PropertiesService.getScriptProperties().getProperty(MACRO_SHEET_ID_PROPERTY);
  if (!id) return null;
  try {
    return SpreadsheetApp.openById(id);
  } catch (err) {
    return null;
  }
}

/** slug -> Fuel key, read from the Macros sheet's Members tab (issueBookingCodes uses this to fill in Fuel Link). Empty map if MACRO_SHEET_ID isn't set, the sheet can't be opened, or it has no Members tab yet — never throws. */
function macroKeysBySlug_() {
  const book = macroBook_();
  if (!book) return {};
  try {
    const sheet = book.getSheetByName("Members");
    if (!sheet) return {};
    const values = sheet.getDataRange().getDisplayValues();
    const header = values[0] || [];
    const slugCol = findColumn_(header, "slug");
    const keyCol = findColumn_(header, "key");
    if (slugCol < 0 || keyCol < 0) return {};
    const out = {};
    for (let i = 1; i < values.length; i++) {
      const slug = slugify_(values[i][slugCol]);
      const key = String(values[i][keyCol] || "").trim();
      if (slug && key) out[slug] = key;
    }
    return out;
  } catch (err) {
    return {};
  }
}

// ---- Small pure helpers (no Sheets calls) ---------------------------------

function slugify_(name) {
  return String(name || "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** "Mon", "monday", "TUES" -> 0-6 (Sunday = 0), or -1. */
function bookingParseDay_(text) {
  return ["sun", "mon", "tue", "wed", "thu", "fri", "sat"].indexOf(String(text || "").trim().slice(0, 3).toLowerCase());
}

/** "06:00", "6:00 AM", "6am", "18:30", "6:00:00 PM" -> minutes after midnight, or -1. */
function bookingParseTime_(text) {
  const m = /^(\d{1,2})(?::(\d{2}))?(?::\d{2})?\s*([ap])?\.?m?\.?$/i.exec(String(text == null ? "" : text).trim());
  if (!m) return -1;
  let hour = Number(m[1]);
  const minute = m[2] === undefined ? 0 : Number(m[2]);
  const meridiem = (m[3] || "").toLowerCase();
  if (minute > 59) return -1;
  if (meridiem) {
    if (hour < 1 || hour > 12) return -1;
    hour = (hour % 12) + (meridiem === "p" ? 12 : 0);
  } else if (hour > 23) {
    return -1;
  }
  return hour * 60 + minute;
}

/** Minutes after midnight -> "06:30" (how times are stored and sent). */
function bookingFormatMinutes_(minutes) {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return (h < 10 ? "0" : "") + h + ":" + (m < 10 ? "0" : "") + m;
}

/** Minutes after midnight -> "6:30 AM" (for emails). */
function bookingClock12_(minutes) {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return ((h % 12) || 12) + ":" + (m < 10 ? "0" : "") + m + " " + (h < 12 ? "AM" : "PM");
}

/** A date typed or displayed in a cell -> "yyyy-MM-dd", or "" if it can't be read. d/M/yyyy is read day-first (Australia). */
function bookingParseDateKey_(text) {
  const s = String(text == null ? "" : text).trim();
  let y;
  let m;
  let d;
  let hit;
  if ((hit = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T].*)?$/.exec(s))) {
    y = Number(hit[1]); m = Number(hit[2]); d = Number(hit[3]);
  } else if ((hit = /^(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{4})$/.exec(s))) {
    d = Number(hit[1]); m = Number(hit[2]); y = Number(hit[3]);
  } else if ((hit = /^(\d{1,2})\s+([A-Za-z]{3,})\.?,?\s+(\d{4})$/.exec(s))) {
    d = Number(hit[1]); m = BOOKING_MONTHS.indexOf(hit[2].slice(0, 3).toLowerCase()) + 1; y = Number(hit[3]);
  } else if ((hit = /^([A-Za-z]{3,})\.?\s+(\d{1,2}),?\s+(\d{4})$/.exec(s))) {
    m = BOOKING_MONTHS.indexOf(hit[1].slice(0, 3).toLowerCase()) + 1; d = Number(hit[2]); y = Number(hit[3]);
  } else {
    return "";
  }
  if (!(y >= 2000 && y <= 2100 && m >= 1 && m <= 12 && d >= 1 && d <= 31)) return "";
  if (new Date(Date.UTC(y, m - 1, d)).getUTCMonth() !== m - 1) return ""; // 31 Feb and friends
  return y + "-" + (m < 10 ? "0" : "") + m + "-" + (d < 10 ? "0" : "") + d;
}

// Calendar-date arithmetic done in UTC, so daylight saving can never shift a date.
function bookingKeyToUtc_(key) {
  const p = key.split("-");
  return Date.UTC(Number(p[0]), Number(p[1]) - 1, Number(p[2]));
}

function bookingAddDays_(key, days) {
  const d = new Date(bookingKeyToUtc_(key) + days * 86400000);
  const m = d.getUTCMonth() + 1;
  const day = d.getUTCDate();
  return d.getUTCFullYear() + "-" + (m < 10 ? "0" : "") + m + "-" + (day < 10 ? "0" : "") + day;
}

function bookingWeekday_(key) {
  return new Date(bookingKeyToUtc_(key)).getUTCDay();
}

/** "Tue 30 Sep, 6:30 AM" */
function bookingLabel_(dateKey, startMinutes) {
  const d = new Date(bookingKeyToUtc_(dateKey));
  const dows = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return dows[d.getUTCDay()] + " " + d.getUTCDate() + " " + months[d.getUTCMonth()] + ", " + bookingClock12_(startMinutes);
}

function bookingNumber_(raw, fallback, min, max) {
  const text = String(raw == null ? "" : raw).trim();
  const n = Number(text);
  if (text === "" || !isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function bookingIsNo_(raw) {
  return /^(no|n|false|off|0)$/i.test(String(raw == null ? "" : raw).trim());
}

/** Sydney "now": the instant, today's date, and a timestamp for the Bookings tab. */
function bookingNow_() {
  const now = new Date();
  return {
    ms: now.getTime(),
    dateKey: Utilities.formatDate(now, TIMEZONE, "yyyy-MM-dd"),
    stamp: Utilities.formatDate(now, TIMEZONE, "yyyy-MM-dd HH:mm"),
  };
}

/** The real instant a Sydney wall-clock date + time falls on. */
function bookingStartMs_(dateKey, startMinutes) {
  return Utilities.parseDate(dateKey + " " + bookingFormatMinutes_(startMinutes), TIMEZONE, "yyyy-MM-dd HH:mm").getTime();
}

// ---- Reading the booking sheet --------------------------------------------

/** A tab as { header, rows } of displayed text, so nothing depends on how Sheets decided to type a cell. */
function bookingTable_(sheet) {
  if (!sheet || sheet.getLastRow() < 1 || sheet.getLastColumn() < 1) return { header: [], rows: [] };
  const values = sheet.getRange(1, 1, sheet.getLastRow(), sheet.getLastColumn()).getDisplayValues();
  return { header: values[0], rows: values.slice(1) };
}

function bookingSettings_(ss) {
  const s = { notifyEmail: BOOKING_NOTIFY_DEFAULT, minNoticeHours: 12, bookAheadDays: 28, cancelNoticeHours: 24, requireSession: true, maxActive: 6, requireCode: true, contactLink: "", emailClients: true, meetingPlace: "", arriveEarlyMinutes: 10, onlinePayments: false };
  const table = bookingTable_(ss.getSheetByName(BOOKING_TABS.settings));
  const keyCol = findColumn_(table.header, "Setting");
  const valueCol = findColumn_(table.header, "Value");
  if (keyCol < 0 || valueCol < 0) return s;
  const map = {};
  table.rows.forEach(function (r) {
    const key = String(r[keyCol]).trim().toLowerCase();
    if (key) map[key] = String(r[valueCol]).trim();
  });
  if (map["notify email"] !== undefined) s.notifyEmail = map["notify email"]; // blank on purpose = no emails
  s.minNoticeHours = bookingNumber_(map["min notice hours"], s.minNoticeHours, 0, 1440);
  s.bookAheadDays = Math.floor(bookingNumber_(map["book ahead days"], s.bookAheadDays, 1, 120));
  s.cancelNoticeHours = bookingNumber_(map["cancel notice hours"], s.cancelNoticeHours, 0, 1440);
  if (map["require session left"]) s.requireSession = !bookingIsNo_(map["require session left"]);
  s.maxActive = Math.floor(bookingNumber_(map["max active bookings"], s.maxActive, 1, 50));
  if (map["require booking code"]) s.requireCode = !bookingIsNo_(map["require booking code"]);
  s.contactLink = bookingSafeLink_(map["contact link"]);
  if (map["email clients"]) s.emailClients = !bookingIsNo_(map["email clients"]);
  s.meetingPlace = bookingOneLine_(map["meeting place"], 160);
  s.arriveEarlyMinutes = Math.floor(bookingNumber_(map["arrive early (minutes)"], s.arriveEarlyMinutes, 0, 120));
  s.onlinePayments = Boolean(map["online payments"]) && !bookingIsNo_(map["online payments"]); // off unless it says so
  return s;
}

/** Text on a single line, trimmed and capped, for putting in an email or calendar file. */
function bookingOneLine_(text, maxLen) {
  return String(text == null ? "" : text).replace(/\s+/g, " ").trim().slice(0, maxLen);
}

/** A contact link Max typed, or "" if it isn't a web, text, phone or email link (so a typo can never become a script link). */
function bookingSafeLink_(text) {
  const link = String(text == null ? "" : text).trim();
  return link.length <= 400 && /^(https:\/\/|sms:|tel:|mailto:)/i.test(link) ? link : "";
}

/** Max's weekly hours as { day, start, end, minutes, buffer } blocks. Rows that are off, or that can't be read, are skipped. */
function bookingWindows_(ss) {
  const table = bookingTable_(ss.getSheetByName(BOOKING_TABS.availability));
  const c = {
    on: findColumn_(table.header, "On"),
    day: findColumn_(table.header, "Day"),
    start: findColumn_(table.header, "Start"),
    end: findColumn_(table.header, "End"),
    minutes: findColumn_(table.header, "Session Minutes"),
    buffer: findColumn_(table.header, "Buffer Minutes"),
  };
  if (c.day < 0 || c.start < 0 || c.end < 0) return [];
  const out = [];
  table.rows.forEach(function (r) {
    if (c.on >= 0 && bookingIsNo_(r[c.on])) return;
    const day = bookingParseDay_(r[c.day]);
    const start = bookingParseTime_(r[c.start]);
    const end = bookingParseTime_(r[c.end]);
    const minutesText = c.minutes >= 0 ? String(r[c.minutes]).trim() : "";
    const minutes = minutesText === "" ? BOOKING_DEFAULT_MINUTES : Number(minutesText);
    let buffer = c.buffer >= 0 && String(r[c.buffer]).trim() !== "" ? Number(r[c.buffer]) : 0;
    if (day < 0 || start < 0 || end <= start) return;
    if (!isFinite(minutes) || minutes < 5 || minutes > 240) return;
    if (!isFinite(buffer) || buffer < 0 || buffer > 120) buffer = 0;
    out.push({ day: day, start: start, end: end, minutes: minutes, buffer: buffer });
  });
  return out;
}

function bookingTimeOff_(ss) {
  const table = bookingTable_(ss.getSheetByName(BOOKING_TABS.timeOff));
  const fromCol = findColumn_(table.header, "From");
  const toCol = findColumn_(table.header, "To");
  if (fromCol < 0) return [];
  const out = [];
  table.rows.forEach(function (r) {
    const from = bookingParseDateKey_(r[fromCol]);
    if (!from) return;
    let to = toCol >= 0 ? bookingParseDateKey_(r[toCol]) : "";
    if (!to || to < from) to = from;
    out.push({ from: from, to: to });
  });
  return out;
}

/** Every row of the Bookings tab that has a readable date and start time. `active` means Status is "Booked". */
function bookingRows_(ss) {
  const sheet = ss.getSheetByName(BOOKING_TABS.bookings);
  const table = bookingTable_(sheet);
  const c = bookingColumns_(table.header);
  const out = [];
  table.rows.forEach(function (r, i) {
    const date = bookingParseDateKey_(r[c.date]);
    const startMin = bookingParseTime_(r[c.start]);
    if (!date || startMin < 0) return;
    let endMin = bookingParseTime_(r[c.end]);
    const minutes = Number(r[c.minutes]);
    if (endMin <= startMin) endMin = startMin + (isFinite(minutes) && minutes > 0 ? minutes : BOOKING_DEFAULT_MINUTES);
    const status = String(r[c.status]).trim();
    out.push({
      row: i + 2,
      id: String(r[c.id]).trim(),
      date: date,
      startMin: startMin,
      endMin: endMin,
      minutes: endMin - startMin,
      client: String(r[c.client]).trim(),
      slug: String(r[c.slug]).trim().toLowerCase(),
      active: status.toLowerCase() === "booked",
      calendarEventId: c.calendarEventId >= 0 ? String(r[c.calendarEventId] || "").trim() : "",
      location: c.location >= 0 ? String(r[c.location] || "").trim() : "",
      type: c.type >= 0 && /duo/i.test(String(r[c.type] || "")) ? "duo" : "one-on-one",
      partner: c.partner >= 0 ? String(r[c.partner] || "").trim() : "",
    });
  });
  return out;
}

/** Column positions in the Bookings tab, found by header NAME so reordering or adding columns can't make a write land in the wrong cell. */
function bookingColumns_(header) {
  const c = {
    id: findColumn_(header, "Booking ID"),
    date: findColumn_(header, "Date"),
    start: findColumn_(header, "Start"),
    end: findColumn_(header, "End"),
    minutes: findColumn_(header, "Minutes"),
    client: findColumn_(header, "Client"),
    slug: findColumn_(header, "Client Slug"),
    status: findColumn_(header, "Status"),
    bookedAt: findColumn_(header, "Booked At"),
    cancelledAt: findColumn_(header, "Cancelled At"),
  };
  Object.keys(c).forEach(function (k) {
    if (c[k] < 0) throw new Error("The Bookings tab is missing a column (" + k + "). Run setupBooking to repair it.");
  });
  // Added later (2026-10-08) for the Calendar sync — deliberately NOT in the
  // required check above, so a sheet that hasn't had setupBooking re-run yet
  // still works exactly as before; the sync just can't record or find an
  // event id until it has (bookingSyncCalendarCreate_/_Delete_ already treat
  // a missing column as "nothing to sync," same as any other gap).
  c.calendarEventId = findColumn_(header, "Calendar Event Id");
  // Same "added later, not required" treatment (2026-10-25, Locations).
  c.location = findColumn_(header, "Location");
  // Duo (2026-10-27): same treatment, a sheet without them is all 1-on-1s.
  c.type = findColumn_(header, "Type");
  c.partner = findColumn_(header, "Partner");
  // "Pay on the day" note (2026-11-02): self-healed via ensureBookingsColumns_
  // right before this is called at the one write site, so it's always there.
  c.notes = findColumn_(header, "Notes");
  return c;
}

/** Adds the Bookings tab's "Notes" column if an existing sheet predates it — same on-demand migration as ensureLoggedSetsColumns_ above, so there's no manual step to remember. */
function ensureBookingsColumns_(sheet) {
  return ensureColumns_(sheet, ["Notes"]);
}

// ---- Working out which times to offer -------------------------------------

/**
 * Every slot the Availability blocks would offer from today to the booking
 * horizon, each flagged tooSoon and/or taken. Pure: everything it needs is
 * passed in. Sessions run back to back inside a block (plus any buffer), and
 * only ones that finish before the block ends are made.
 */
function bookingCandidates_(windows, timeOff, activeBookings, settings, now) {
  const out = [];
  const seen = {};
  const noticeDays = Math.ceil(settings.minNoticeHours / 24) + 1;
  for (let i = 0; i <= settings.bookAheadDays; i++) {
    const date = bookingAddDays_(now.dateKey, i);
    if (timeOff.some(function (t) { return date >= t.from && date <= t.to; })) continue;
    const weekday = bookingWeekday_(date);
    const dayBookings = activeBookings.filter(function (b) { return b.date === date; });
    windows.forEach(function (w) {
      if (w.day !== weekday) return;
      for (let t = w.start; t + w.minutes <= w.end; t += w.minutes + w.buffer) {
        const key = date + "|" + t;
        if (seen[key]) continue; // two blocks covering the same start time
        seen[key] = true;
        const end = t + w.minutes;
        out.push({
          date: date,
          startMin: t,
          endMin: end,
          minutes: w.minutes,
          tooSoon: i <= noticeDays && bookingStartMs_(date, t) - now.ms < settings.minNoticeHours * 3600000,
          taken: dayBookings.some(function (b) { return b.startMin < end && t < b.endMin; }),
        });
      }
    });
  }
  out.sort(function (a, b) {
    return a.date < b.date ? -1 : a.date > b.date ? 1 : a.startMin - b.startMin;
  });
  return out;
}

function bookingPublicSlot_(c) {
  return { date: c.date, start: bookingFormatMinutes_(c.startMin), end: bookingFormatMinutes_(c.endMin), minutes: c.minutes };
}

/**
 * Marks `calendarBusy: true` on any candidate whose time overlaps an event
 * on Max's own Google Calendar (2026-10-07) — his real day job, appointments,
 * whatever else is actually on it, the same account Notion Calendar shows
 * him. Deliberately kept OUTSIDE bookingCandidates_, which stays pure and
 * testable with fake data — this is the one place in the booking flow that
 * reaches out to a live Google service the test harness can't fake, so it's
 * isolated here and both call sites (handleBookingInfo_, handleBookSession_)
 * filter on the same flag bookingCandidates_'s own tooSoon/taken already use.
 *
 * Any event counts as busy, full stop — no "free vs busy" event setting, no
 * title matching. If Max wants travel time or getting-ready time blocked
 * too, he just adds an event for it on his own calendar; it's treated
 * exactly like any other commitment. An all-day event blocks the whole day.
 *
 * Fails OPEN on any error (not yet authorised, Calendar having a moment) —
 * candidates come back unchanged, same as bookingTimeOff_ above when its
 * sheet can't be read. A broken calendar check must never be able to take
 * the whole booking page down; Max can watch for this once after deploying
 * (see CLAUDE.md) rather than this silently paging him on every page view.
 */
/**
 * Diagnostic only — run this one directly from the editor (select it in the
 * function dropdown, press Run), not called from anywhere else. Unlike
 * bookingApplyCalendarBusy_ above, this does NOT catch its own errors, so
 * if Calendar access isn't actually authorised yet, running this is what
 * triggers that permission prompt — and either way, check View > Logs (or
 * the "Execution log" panel that opens) afterwards to see what it found.
 */
function testCalendarAccess() {
  const cal = CalendarApp.getDefaultCalendar();
  Logger.log("Calendar: " + cal.getName() + " <" + cal.getId() + ">");
  const from = new Date();
  const to = new Date(from.getTime() + 10 * 86400000);
  const events = cal.getEvents(from, to);
  Logger.log("Events in the next 10 days: " + events.length);
  events.forEach(function (e) {
    Logger.log(" - " + (e.isAllDayEvent() ? "[all-day] " : "") + e.getTitle() + " | " + e.getStartTime() + " -> " + e.getEndTime());
  });
}

function bookingApplyCalendarBusy_(candidates) {
  if (!candidates.length || bookingSkipCalendarSync_) return candidates;
  let events;
  try {
    const cal = CalendarApp.getDefaultCalendar();
    const rangeStart = new Date(bookingStartMs_(candidates[0].date, 0));
    const rangeEnd = new Date(bookingStartMs_(candidates[candidates.length - 1].date, 0) + 86400000);
    events = cal.getEvents(rangeStart, rangeEnd);
  } catch (err) {
    return candidates;
  }

  const busyByDate = {};
  function addBusy(dateKey, startMin, endMin) {
    (busyByDate[dateKey] = busyByDate[dateKey] || []).push({ startMin: startMin, endMin: endMin });
  }
  events.forEach(function (ev) {
    if (ev.isAllDayEvent()) {
      let d = Utilities.formatDate(ev.getAllDayStartDate(), TIMEZONE, "yyyy-MM-dd");
      const endKey = Utilities.formatDate(ev.getAllDayEndDate(), TIMEZONE, "yyyy-MM-dd"); // exclusive
      while (d < endKey) {
        addBusy(d, 0, 1440);
        d = bookingAddDays_(d, 1);
      }
      return;
    }
    const startDate = Utilities.formatDate(ev.getStartTime(), TIMEZONE, "yyyy-MM-dd");
    const endDate = Utilities.formatDate(ev.getEndTime(), TIMEZONE, "yyyy-MM-dd");
    if (startDate === endDate) {
      const startMin = Number(Utilities.formatDate(ev.getStartTime(), TIMEZONE, "H")) * 60 + Number(Utilities.formatDate(ev.getStartTime(), TIMEZONE, "m"));
      const endMin = Number(Utilities.formatDate(ev.getEndTime(), TIMEZONE, "H")) * 60 + Number(Utilities.formatDate(ev.getEndTime(), TIMEZONE, "m"));
      addBusy(startDate, startMin, Math.max(endMin, startMin + 1));
    } else {
      // Spans midnight (or several days) — block every day it touches in
      // full, rather than work out partial minutes either end. Simpler, and
      // errs toward blocking more, not less.
      let d = startDate;
      while (d <= endDate) {
        addBusy(d, 0, 1440);
        d = bookingAddDays_(d, 1);
      }
    }
  });

  if (!Object.keys(busyByDate).length) return candidates;
  return candidates.map(function (c) {
    const busy = busyByDate[c.date];
    if (!busy) return c;
    const overlaps = busy.some(function (b) { return b.startMin < c.endMin && c.startMin < b.endMin; });
    return overlaps ? Object.assign({}, c, { calendarBusy: true }) : c;
  });
}

/**
 * Creates a real event on Max's own Google Calendar for a just-made booking
 * (2026-10-08) — the reverse direction of bookingApplyCalendarBusy_ above:
 * that one reads his calendar to block the card, this one writes to it so
 * a booking shows up there too, alongside everything else he tracks on it.
 * One-way each direction, not a loop: this never re-reads what it just
 * wrote, and bookingApplyCalendarBusy_ will see it on the NEXT request same
 * as any other event, not this one. Returns the new event's id (to store on
 * the booking row, so bookingSyncCalendarDelete_ can find it again on
 * cancel), or "" on any failure. Called only after the booking row is
 * already written and flushed — exactly like the confirmation email right
 * beside this call site, a calendar-sync failure must never fail a booking
 * that's already safely saved.
 */
function bookingSyncCalendarCreate_(clientName, date, startMin, endMin, meetingPlace) {
  if (bookingSkipCalendarSync_) return "";
  try {
    const cal = CalendarApp.getDefaultCalendar();
    const start = new Date(bookingStartMs_(date, startMin));
    const end = new Date(bookingStartMs_(date, endMin));
    const event = cal.createEvent("PT session — " + clientName, start, end);
    if (meetingPlace) event.setLocation(meetingPlace);
    return event.getId();
  } catch (err) {
    // Swallowed on purpose (a calendar failure must never fail a booking
    // that's already saved) — but logged, because a silently-caught error
    // used to mean this was undiagnosable even from the Executions panel.
    // console.error (not Logger.log) because the Executions page's Cloud
    // logs panel only shows console output, not the old Logger transcript.
    console.error("bookingSyncCalendarCreate_ failed: " + err);
    return "";
  }
}

/** Removes the calendar event for a just-cancelled booking, if it has one and it can still be found. Same spirit as the create side: a failure here must never fail the cancellation itself, which is already saved by the time this runs. */
function bookingSyncCalendarDelete_(eventId) {
  if (!eventId || bookingSkipCalendarSync_) return;
  try {
    const cal = CalendarApp.getDefaultCalendar();
    const event = cal.getEventById(eventId);
    if (event) event.deleteEvent();
  } catch (err) {
    console.error("bookingSyncCalendarDelete_ failed: " + err);
  }
}

/** The client's own upcoming bookings, soonest first, each with whether they can still cancel it. */
function bookingMine_(rows, member, settings, now) {
  return rows
    .filter(function (b) { return b.active && b.slug === member.slug && b.date >= now.dateKey; })
    .map(function (b) { return { b: b, ms: bookingStartMs_(b.date, b.startMin) }; })
    .filter(function (x) { return x.ms > now.ms; })
    .sort(function (a, b) { return a.ms - b.ms; })
    .map(function (x) {
      return {
        id: x.b.id,
        date: x.b.date,
        start: bookingFormatMinutes_(x.b.startMin),
        end: bookingFormatMinutes_(x.b.endMin),
        minutes: x.b.minutes,
        canCancel: (x.ms - now.ms) / 3600000 >= settings.cancelNoticeHours,
        location: x.b.location,
        type: x.b.type,
        partner: x.b.partner,
      };
    });
}

/** Whether this client may hold another booking right now, and if not, a friendly reason. */
function bookingEligibility_(member, settings, mine, type) {
  const isDuo = type === "duo";
  const label = isDuo ? "duo" : "1-on-1";
  const left = isDuo ? member.duoLeft : member.sessionsLeft;
  const unlimited = !isDuo && member.unlimited; // an unlimited plan covers 1-on-1s, not duo sessions
  const upcomingOfType = mine.filter(function (b) { return (b.type === "duo") === isDuo; }).length;
  if (settings.requireSession && !unlimited) {
    if (left === null || left === undefined || left <= 0) {
      return { canBook: false, code: isDuo ? "no-duo-sessions" : "no-sessions", message: "You don't have any " + label + " sessions left. Message Max to top up." };
    }
    if (upcomingOfType >= left) {
      return { canBook: false, code: "all-booked", message: "All of your remaining " + label + " sessions are already booked." };
    }
  }
  if (mine.length >= settings.maxActive) {
    return { canBook: false, code: "too-many", message: "You already have " + mine.length + " sessions booked. Once one is done you can book another." };
  }
  return { canBook: true, code: "", message: "" };
}

/**
 * Whether this booking attempt should be let through anyway on "pay on the
 * day" (2026-11-02). Pure, like bookingEligibility_ above — true only when
 * ALL of: it's genuinely a staff request (ctx.isStaff, which only
 * bookingStaffContext_ ever sets — a self-service payload can claim
 * payOnDay all it wants and this still returns false), Max actually ticked
 * the box (payload.payOnDay), and the only reason they can't book is an
 * empty balance. Any other reason (too-many, all-booked) still blocks him,
 * same as a client booking themselves.
 */
function bookingPayOnDay_(ctx, payload, eligibility) {
  return Boolean(ctx.isStaff && payload.payOnDay && (eligibility.code === "no-sessions" || eligibility.code === "no-duo-sessions"));
}

const DUO_COLUMN = "Duo Remaining";

/** A Duo Remaining cell as a number of sessions: a blank or missing column is 0 (they have none), never an error. */
function duoLeftOf_(raw) {
  const text = String(raw == null ? "" : raw).trim();
  const n = Number(text);
  return text !== "" && isFinite(n) ? n : 0;
}

/** A client's row in Sessions Remaining: name, Check-in Token, 1-on-1 sessions left and plan, or null if there's no such client. */
function bookingCrmMember_(slug) {
  if (!slug) return null;
  const data = getSheetByGid_(SESSIONS_SHEET_GID).getDataRange().getValues();
  const header = data[0];
  const col = {
    name: findColumn_(header, "Name"),
    token: findColumn_(header, "Check-in Token"),
    package: findColumn_(header, "Package Type"),
    oneOnOne: findColumn_(header, "1 on 1 Remaining"),
    duo: findColumn_(header, DUO_COLUMN),
  };
  if (col.name < 0) return null;
  for (let i = 1; i < data.length; i++) {
    const name = String(data[i][col.name] || "").trim();
    if (!name || slugify_(name) !== slug) continue;
    const raw = col.oneOnOne >= 0 ? String(data[i][col.oneOnOne] || "").trim() : "";
    const n = Number(raw);
    const packageType = col.package >= 0 ? String(data[i][col.package] || "").toLowerCase() : "";
    return {
      name: name,
      slug: slug,
      rowToken: col.token >= 0 ? String(data[i][col.token] || "").trim() : "",
      sessionsLeft: raw !== "" && isFinite(n) ? n : null,
      duoLeft: duoLeftOf_(col.duo >= 0 ? data[i][col.duo] : ""),
      unlimited: packageType.indexOf("unlimited") >= 0,
    };
  }
  return null;
}

/**
 * Run ONCE from the editor (Run button) after pasting this code and deploying (safe to run again).
 * Sets up duo sessions and the 27 Oct 2026 price list:
 *  - adds a "Duo Remaining" column to Sessions Remaining
 *  - runs setupBooking() so the Bookings tab gets Type and Partner and the Prices tab gets
 *    Adds to, Only for and Replaces
 *  - stops offering the 6-packs (anyone who already holds 6-pack sessions keeps them)
 *  - adds the new price rows (1-on-1 30/45/60, duo 30/45/60, and the $50 rate for Bec and Sean)
 *    with NO pay links, so nothing is shown to clients until you paste each new Stripe link
 *  - clears the pay link on the two old single-session rows, because those links charge the old
 *    $39 and $49. Paste the new link on each, then set On to Yes.
 * It never touches a Stripe setting and never changes anyone's session balance.
 */
function setupDuoAndPricing() {
  ensureColumns_(getSheetByGid_(SESSIONS_SHEET_GID), [DUO_COLUMN]);
  setupBooking();
  const ss = bookingBook_();
  const sheet = ss.getSheetByName(BOOKING_TABS.prices);
  const header = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
  const col = {};
  BOOKING_PRICES_HEADER.forEach(function (h) { col[h] = findColumn_(header, h); });
  const lookups = sheet.getLastRow() > 1 ? sheet.getRange(2, col["Stripe lookup key"] + 1, sheet.getLastRow() - 1, 1).getValues() : [];
  const rowOf = {};
  lookups.forEach(function (r, i) { const k = String(r[0] || "").trim().toLowerCase(); if (k) rowOf[k] = i + 2; });
  const log = [];

  // 1. retire the packs
  BOOKING_RETIRED_PRICE_KEYS.forEach(function (k) {
    if (rowOf[k]) { sheet.getRange(rowOf[k], col["On"] + 1).setValue("No"); log.push("Switched off " + k); }
  });
  // 2. new rows, and tidy the two old single rows
  BOOKING_PRICE_DEFAULTS.forEach(function (d) {
    const key = d[4];
    const values = {};
    BOOKING_PRICES_HEADER.forEach(function (h, i) { values[h] = d[i]; });
    if (rowOf[key]) {
      const r = rowOf[key];
      ["Name", "Price", "Adds to", "Only for", "Replaces"].forEach(function (h) { sheet.getRange(r, col[h] + 1).setNumberFormat("@").setValue(values[h]); });
      if (key === "pt_single_30" || key === "pt_single_45") {
        sheet.getRange(r, col["Pay link"] + 1).setValue("");
        sheet.getRange(r, col["On"] + 1).setValue("Yes");
        log.push("Cleared the old pay link on " + key + ": paste the NEW link, which must charge " + values["Price"]);
      }
    } else {
      const target = sheet.getRange(sheet.getLastRow() + 1, 1, 1, header.length);
      const row = header.map(function (h) { return values[h] === undefined ? "" : values[h]; });
      target.setNumberFormat("@");
      target.setValues([row]);
      log.push("Added " + key + " (" + values["Price"] + "), no pay link yet");
    }
  });
  SpreadsheetApp.flush();
  Logger.log(log.join("\n"));
  return log;
}

// ---- Personal booking codes -----------------------------------------------

/** A code as typed: upper case, letters and digits only ("k7m-4qx " -> "K7M4QX"). */
function bookingNormalizeCode_(text) {
  return String(text == null ? "" : text).toUpperCase().replace(/[^A-Z0-9]/g, "");
}

/** A new random code. Bytes come from Utilities.getUuid(), which is backed by a secure random generator. */
function bookingNewCode_() {
  const hex = Utilities.getUuid().replace(/-/g, "");
  let code = "";
  for (let i = 0; i < BOOKING_CODE_LENGTH; i++) {
    code += BOOKING_CODE_ALPHABET.charAt(parseInt(hex.substr(i * 2, 2), 16) % BOOKING_CODE_ALPHABET.length);
  }
  return code;
}

/** Wrong-code attempts against one slug in the last 15 minutes. Kept in the script cache, which expires by itself. */
function bookingWrongCodes_(slug) {
  return Number(CacheService.getScriptCache().get("bookfail:" + slug)) || 0;
}

function bookingNoteWrongCode_(slug) {
  CacheService.getScriptCache().put("bookfail:" + slug, String(bookingWrongCodes_(slug) + 1), BOOKING_LOCKOUT_SECONDS);
}

function bookingClearWrongCodes_(slug) {
  CacheService.getScriptCache().remove("bookfail:" + slug);
}

/** The client's code from the private Clients tab, normalised, or "" if they have none yet. */
function bookingStoredCode_(ss, slug) {
  const table = bookingTable_(ss.getSheetByName(BOOKING_TABS.clients));
  const slugCol = findColumn_(table.header, "Slug");
  const codeCol = findColumn_(table.header, "Booking Code");
  if (slugCol < 0 || codeCol < 0) return "";
  for (let i = 0; i < table.rows.length; i++) {
    if (slugify_(table.rows[i][slugCol]) === slug) return bookingNormalizeCode_(table.rows[i][codeCol]);
  }
  return "";
}

/**
 * Gives every client in the CRM a personal booking code, on the private Clients
 * tab, next to a ready-made text to send them. Run from the Apps Script editor
 * whenever a new client joins (setupBooking runs it too). Existing codes are
 * never changed. To give someone a new code, clear their Booking Code cell and
 * run this again.
 *
 * Also fills in Fuel Link for anyone who already has a Fuel key (via
 * macroKeysBySlug_, which needs MACRO_SHEET_ID set — see that function).
 * Same never-overwrite rule as everything else here: a blank cell gets
 * filled in, one that already has something in it is left alone.
 *
 * Card Link and Text to send are the exception (2026-10-31): they are worked
 * out from the name, code and Fuel key, so they are rewritten whenever they
 * differ. The Card Link carries the booking code (&b=) and the Fuel key, so a
 * phone that wipes its storage (iPhone Safari does after about a week) still
 * knows who the client is and their code. It is as private as a Fuel link.
 */
/** A client's own card link: who they are, their booking code and (if they have one) their Fuel key, so nothing has to be typed. */
function bookingCardLink_(slug, code, fuelKey) {
  return BOOKING_SITE_URL + "/card/?id=" + slug + "&b=" + code + (fuelKey ? "&k=" + fuelKey : "");
}

function issueBookingCodes() {
  const ss = bookingBook_();
  if (!ss) throw new Error("Run setupBooking first.");
  const sheet = ss.getSheetByName(BOOKING_TABS.clients) || bookingEnsureTab_(ss, BOOKING_TABS.clients, BOOKING_CLIENTS_HEADER, [], ["Slug", "Booking Code", "Email", "Fuel Link", "Card Link"]).sheet;
  if (sheet.getLastColumn() > 0) ensureColumns_(sheet, ["Email", "Fuel Link", "Card Link"]); // a sheet set up before confirmation emails/Fuel Link/Card Link existed
  const table = bookingTable_(sheet);
  const c = {
    name: findColumn_(table.header, "Name"),
    slug: findColumn_(table.header, "Slug"),
    code: findColumn_(table.header, "Booking Code"),
    text: findColumn_(table.header, "Text to send"),
    email: findColumn_(table.header, "Email"),
    fuelLink: findColumn_(table.header, "Fuel Link"),
    cardLink: findColumn_(table.header, "Card Link"),
  };
  if (c.slug < 0 || c.code < 0) throw new Error("The Clients tab is missing its Slug or Booking Code column.");
  const fuelKeys = macroKeysBySlug_();
  const fuelLinkFor = function (slug) {
    const key = fuelKeys[slug];
    return key ? BOOKING_SITE_URL + "/card/?id=" + slug + "&k=" + key : "";
  };

  const rowBySlug = {};
  const taken = {};
  table.rows.forEach(function (r, i) {
    const slug = slugify_(r[c.slug]);
    if (slug) rowBySlug[slug] = i + 2;
    const code = bookingNormalizeCode_(r[c.code]);
    if (code) taken[code] = true;
  });

  const crm = getSheetByGid_(SESSIONS_SHEET_GID).getDataRange().getValues();
  const nameCol = findColumn_(crm[0], "Name");
  if (nameCol < 0) throw new Error('The Sessions Remaining tab has no "Name" column.');
  const crmEmailCol = findColumn_(crm[0], "Email"); // where a client already gave one; copied here so confirmations can go to it

  const textFor = function (name, slug, code) {
    return "Hi " + name.split(" ")[0] + ", here's your own MaxFit card link: " + bookingCardLink_(slug, code, fuelKeys[slug]) +
      " Open it on your phone and add it to your home screen (on an iPhone: open it in Safari, tap Share, then Add to Home Screen). It remembers who you are and your booking code (" + code + "), so there's nothing to type when you book. Please keep it to yourself.";
  };
  const newUniqueCode = function () {
    let code = bookingNewCode_();
    while (taken[code]) code = bookingNewCode_();
    taken[code] = true;
    return code;
  };

  let added = 0;
  let filled = 0;
  let emails = 0;
  let fuelLinks = 0;
  const seen = {};
  for (let i = 1; i < crm.length; i++) {
    const name = String(crm[i][nameCol] || "").trim();
    const slug = slugify_(name);
    if (!slug || seen[slug]) continue;
    seen[slug] = true;
    const crmEmail = crmEmailCol >= 0 ? bookingCleanEmail_(crm[i][crmEmailCol]) : "";
    const row = rowBySlug[slug];
    if (!row) {
      const code = newUniqueCode();
      const values = table.header.map(function () { return ""; });
      if (c.name >= 0) values[c.name] = cleanNote_(name, 80);
      values[c.slug] = slug;
      values[c.code] = code;
      if (c.text >= 0) values[c.text] = textFor(name, slug, code);
      if (c.cardLink >= 0) values[c.cardLink] = bookingCardLink_(slug, code, fuelKeys[slug]);
      if (c.email >= 0 && crmEmail) {
        values[c.email] = crmEmail;
        emails++;
      }
      if (c.fuelLink >= 0) {
        const link = fuelLinkFor(slug);
        if (link) {
          values[c.fuelLink] = link;
          fuelLinks++;
        }
      }
      const target = sheet.getRange(sheet.getLastRow() + 1, 1, 1, values.length);
      target.setNumberFormat("@");
      target.setValues([values]);
      added++;
      continue;
    }
    if (!bookingNormalizeCode_(sheet.getRange(row, c.code + 1).getDisplayValue())) {
      const code = newUniqueCode();
      sheet.getRange(row, c.code + 1).setNumberFormat("@").setValue(code);
      filled++;
    }
    // Card Link and Text to send follow the code and Fuel key, so they're rewritten when they differ (see above).
    const rowCode = bookingNormalizeCode_(sheet.getRange(row, c.code + 1).getDisplayValue());
    if (rowCode && c.cardLink >= 0) {
      const link = bookingCardLink_(slug, rowCode, fuelKeys[slug]);
      if (String(table.rows[row - 2][c.cardLink] || "").trim() !== link) sheet.getRange(row, c.cardLink + 1).setNumberFormat("@").setValue(link);
    }
    if (rowCode && c.text >= 0) {
      const text = textFor(name, slug, rowCode);
      if (String(table.rows[row - 2][c.text] || "") !== text) sheet.getRange(row, c.text + 1).setValue(text);
    }
    // A client who has an email in the CRM but none here gets it copied over. One already here is never overwritten.
    if (c.email >= 0 && crmEmail && !bookingCleanEmail_(table.rows[row - 2][c.email])) {
      sheet.getRange(row, c.email + 1).setNumberFormat("@").setValue(crmEmail);
      emails++;
    }
    // Same never-overwrite rule: only fill a blank Fuel Link cell, and only
    // once a Fuel key actually exists for them (Max creates it on the coach
    // page) — missing entirely until then, not an error.
    if (c.fuelLink >= 0 && !String(table.rows[row - 2][c.fuelLink] || "").trim()) {
      const link = fuelLinkFor(slug);
      if (link) {
        sheet.getRange(row, c.fuelLink + 1).setNumberFormat("@").setValue(link);
        fuelLinks++;
      }
    }
  }
  SpreadsheetApp.flush();
  return { added: added, filled: filled, emails: emails, fuelLinks: fuelLinks };
}

/**
 * Who is asking, or why not. Returns { member } or { error: { code, message } }.
 *
 * Booking code required (the default): the slug must be a real client, and the
 * code must match the one on the Clients tab. Wrong codes are counted per slug,
 * and five of them lock that slug out for 15 minutes (the count comes off by
 * itself; a right code clears it). Otherwise it's the old slug + Check-in
 * Token check.
 */
function bookingAuthenticate_(ss, settings, payload) {
  const slug = slugify_(payload.clientSlug);
  if (!slug) return { error: { code: "unknown-member", message: "We couldn't match your membership. Open booking from your card." } };

  if (!settings.requireCode) {
    const crm = bookingCrmMember_(slug);
    const token = String(payload.token || "").trim();
    // A row with no token yet is identified by the slug, which is what the card puts in its QR code then.
    if (crm && token && (crm.rowToken ? crm.rowToken === token : token === slug)) return { member: crm };
    return { error: { code: "unknown-member", message: "We couldn't match your membership. Open booking from your card." } };
  }

  if (bookingWrongCodes_(slug) >= BOOKING_MAX_WRONG_CODES) {
    return { error: { code: "locked", message: "Too many wrong codes. Please wait 15 minutes and try again, or message Max." } };
  }
  const given = bookingNormalizeCode_(payload.code);
  if (!given) return { error: { code: "code-required", message: "Enter your booking code to continue." } };

  const crm = bookingCrmMember_(slug);
  if (!crm) {
    bookingNoteWrongCode_(slug);
    return { error: { code: "unknown-member", message: "We couldn't match your membership. Open booking from your card." } };
  }
  const stored = bookingStoredCode_(ss, slug);
  if (!stored) return { error: { code: "no-code", message: "You don't have a booking code yet. Message Max and he'll send it." } };
  if (stored !== given) {
    bookingNoteWrongCode_(slug);
    return { error: { code: "bad-code", message: "That code isn't right. Check it and try again." } };
  }
  bookingClearWrongCodes_(slug);
  return { member: crm };
}

/** Everything a booking request needs, or { error } holding the response to send back. */
function bookingContext_(payload) {
  const ss = bookingBook_();
  if (!ss) {
    return { error: { status: "error", code: "not-set-up", message: "Booking isn't switched on yet. Please message Max." } };
  }
  const settings = bookingSettings_(ss);
  const auth = bookingAuthenticate_(ss, settings, payload);
  if (auth.error) {
    return { error: { status: "error", code: auth.error.code, message: auth.error.message } };
  }
  return { ss: ss, member: auth.member, settings: settings, now: bookingNow_() };
}

/**
 * Same shape as bookingContext_, for Max creating a booking himself rather
 * than a client self-identifying (2026-10-25, "I create it, it notifies
 * them" — the staff-mode side of card/book.html). STAFF_PIN instead of a
 * booking code, and any client picked straight off the CRM by slug rather
 * than whoever the card link belongs to. Same eligibility rules (sessions
 * left, max active bookings), same slot/calendar-busy checks as
 * self-service, so Max can't accidentally double-book himself — with one
 * deliberate exception (2026-11-02): isStaff lets bookingInfoCore_ and
 * bookSessionCore_ offer and accept a "pay on the day" override when the
 * only problem is an empty session balance, so Max can pre-book a client in
 * before they've paid. See bookingEligibility_'s call sites for the exact,
 * narrow carve-out — everything else (too-soon, taken, calendar-busy,
 * max-active) still blocks him exactly like a client booking themselves.
 */
function bookingStaffContext_(payload) {
  if (!checkPin_(payload.pin)) {
    return { error: { status: "error", code: "bad-pin", message: "Wrong PIN." } };
  }
  const ss = bookingBook_();
  if (!ss) {
    return { error: { status: "error", code: "not-set-up", message: "Booking isn't switched on yet. Run setupBooking first." } };
  }
  const slug = slugify_(payload.clientSlug);
  const member = bookingCrmMember_(slug);
  if (!member) {
    return { error: { status: "error", code: "unknown-member", message: "No client with that name on Sessions Remaining." } };
  }
  return { ss: ss, member: member, settings: bookingSettings_(ss), now: bookingNow_(), isStaff: true };
}

function bookingFail_(code, message) {
  return jsonResponse_({ status: "error", code: code, message: message });
}

function bookingServerError_(what, err) {
  Logger.log("Booking " + what + " failed: " + err);
  return bookingFail_("server", "Something went wrong on our side. Please try again in a moment.");
}

/** Emails Max. A failure here (quota, bad address) never blocks the booking itself. */
function bookingNotify_(settings, subject, lines) {
  if (!settings.notifyEmail) return;
  try {
    MailApp.sendEmail({ to: settings.notifyEmail, subject: subject, body: lines.join("\n") });
  } catch (err) {
    Logger.log("Booking email failed: " + err);
  }
}

// ---- Emails to clients ----------------------------------------------------

/**
 * A client's email address as typed, or "" if it doesn't look like one. Strict
 * on purpose, because it goes straight into a To field and into a cell: no
 * spaces, commas, quotes or angle brackets, and it can't start with a symbol
 * (which a spreadsheet could read as a formula).
 */
function bookingCleanEmail_(text) {
  const email = String(text == null ? "" : text).trim();
  return email.length <= 120 && /^[A-Za-z0-9][A-Za-z0-9._%+'-]*@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$/.test(email) ? email : "";
}

/** The email on this client's row of the private Clients tab, or "" if they have none (or the tab has no Email column yet). */
function bookingClientEmail_(ss, slug) {
  const table = bookingTable_(ss.getSheetByName(BOOKING_TABS.clients));
  const slugCol = findColumn_(table.header, "Slug");
  const emailCol = findColumn_(table.header, "Email");
  if (slugCol < 0 || emailCol < 0) return "";
  for (let i = 0; i < table.rows.length; i++) {
    if (slugify_(table.rows[i][slugCol]) === slug) return bookingCleanEmail_(table.rows[i][emailCol]);
  }
  return "";
}

/** Saves a client's email on their Clients row, adding the Email column first if the sheet was set up before it existed. False if they have no row. */
function bookingSaveClientEmail_(ss, slug, email) {
  const sheet = ss.getSheetByName(BOOKING_TABS.clients);
  if (!sheet || sheet.getLastColumn() < 1) return false;
  ensureColumns_(sheet, ["Email"]);
  const table = bookingTable_(sheet);
  const slugCol = findColumn_(table.header, "Slug");
  const emailCol = findColumn_(table.header, "Email");
  if (slugCol < 0 || emailCol < 0) return false;
  for (let i = 0; i < table.rows.length; i++) {
    if (slugify_(table.rows[i][slugCol]) === slug) {
      sheet.getRange(i + 2, emailCol + 1).setNumberFormat("@").setValue(email);
      return true;
    }
  }
  return false;
}

function bookingHoursText_(hours) {
  const n = Math.round(hours * 10) / 10;
  return n + (n === 1 ? " hour" : " hours");
}

/** Where a client goes to see, book or cancel their sessions. */
function bookingPageUrl_(slug) {
  return BOOKING_SITE_URL + "/card/book.html?id=" + encodeURIComponent(slug);
}

/** A moment in the form calendar files want: 20261001T063000Z. */
function bookingIcsStamp_(ms) {
  return new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
}

/** Calendar files break long lines with a CRLF and a space. */
function bookingIcsFold_(line) {
  const parts = [];
  for (let i = 0; i < line.length; i += 73) parts.push(line.slice(i, i + 73));
  return parts.join("\r\n ");
}

/** A one-event calendar file for a booking (its times are the real instants, so daylight saving is already handled). */
function bookingIcs_(booking, settings, nowMs) {
  const startMs = bookingStartMs_(booking.date, booking.startMin);
  const endMs = startMs + booking.minutes * 60000;
  const esc = function (text) {
    return String(text).replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");
  };
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//MaxFit//Booking//EN",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    "BEGIN:VEVENT",
    "UID:" + booking.id + "@maxfit.now",
    "DTSTAMP:" + bookingIcsStamp_(nowMs),
    "DTSTART:" + bookingIcsStamp_(startMs),
    "DTEND:" + bookingIcsStamp_(endMs),
    "SUMMARY:" + (booking.duo ? "MaxFit duo session" : "MaxFit 1-on-1 session"),
  ];
  if (settings.meetingPlace) lines.push("LOCATION:" + esc(settings.meetingPlace));
  lines.push("STATUS:CONFIRMED", "END:VEVENT", "END:VCALENDAR");
  return lines.map(bookingIcsFold_).join("\r\n") + "\r\n";
}

/** The confirmation a client gets after booking: { subject, body, attachments }. Plain text, in Max's voice, with the calendar file attached. */
function bookingConfirmationEmail_(booking, member, settings, nowMs) {
  const when = bookingLabel_(booking.date, booking.startMin);
  const first = String(member.name || "").split(" ")[0] || "there";
  const lines = [
    "Hi " + first + ",",
    "",
    "You're booked in for a " + booking.minutes + "-minute " + (booking.duo ? "duo session" + (booking.partner ? " with " + booking.partner : "") : "1-on-1 session") + ".",
    "",
    "When: " + when + " to " + bookingClock12_(booking.endMin),
  ];
  if (settings.meetingPlace) lines.push("Where: " + settings.meetingPlace);
  if (settings.arriveEarlyMinutes > 0) {
    lines.push("Get there " + settings.arriveEarlyMinutes + " minutes early if you can, so you can warm up on your own and we can get straight into the session.");
  }
  lines.push(
    "",
    "Need to change it? You can cancel for free up to " + bookingHoursText_(settings.cancelNoticeHours) + " before, from your card:",
    bookingPageUrl_(member.slug),
    "After that, just reply to this email.",
    "",
    "The attached calendar file adds it to your calendar.",
    "",
    "See you there,",
    "Max"
  );
  return {
    subject: "You're booked: " + when,
    body: lines.join("\n"),
    attachments: [Utilities.newBlob(bookingIcs_(booking, settings, nowMs), "text/calendar", "maxfit-session.ics")],
  };
}

/** The note a client gets when they cancel: { subject, body }. */
function bookingCancellationEmail_(booking, member) {
  const when = bookingLabel_(booking.date, booking.startMin);
  const first = String(member.name || "").split(" ")[0] || "there";
  return {
    subject: "Cancelled: " + when,
    body: [
      "Hi " + first + ",",
      "",
      "Your " + (booking.type === "duo" ? "duo" : "1-on-1") + " session on " + when + " to " + bookingClock12_(booking.endMin) + " is cancelled, and that time is open again.",
      "",
      "Want another time? You can book one from your card:",
      bookingPageUrl_(member.slug),
      "",
      "Max",
    ].join("\n"),
  };
}

/**
 * Builds and sends one email to a client. True if it went out. A failure (quota,
 * a bad address) is logged and never blocks the booking. During the self-test
 * the subject says so, because the "client" is really a real one being used as
 * a sample and the email goes to Max.
 */
function bookingTryEmail_(to, build) {
  try {
    const mail = build();
    const message = { to: to, subject: (bookingSheetOverride_ ? "[Self-test sample] " : "") + mail.subject, body: mail.body, name: "MaxFit" };
    if (mail.attachments && mail.attachments.length) message.attachments = mail.attachments;
    MailApp.sendEmail(message);
    return true;
  } catch (err) {
    Logger.log("Client email failed: " + err);
    return false;
  }
}

/**
 * Which address a confirmation goes to. `typed` is what the Book page's email
 * box sent: a good address is used and remembered on the client's row, a blank
 * box means "not this time", and a missing or unusable one falls back to the
 * address already on file. Returns "" for no email.
 */
function bookingResolveEmail_(ctx, typed) {
  if (!ctx.settings.emailClients) return "";
  const stored = bookingClientEmail_(ctx.ss, ctx.member.slug);
  if (typed === undefined || typed === null) return stored;
  const text = String(typed).trim();
  if (text === "") return "";
  const clean = bookingCleanEmail_(text);
  if (!clean) return stored;
  if (clean.toLowerCase() !== stored.toLowerCase()) {
    try {
      bookingSaveClientEmail_(ctx.ss, ctx.member.slug, clean);
    } catch (err) {
      Logger.log("Couldn't save a client's email: " + err); // they still get this confirmation
    }
  }
  return clean;
}

/** Sends the client their booking confirmation. Returns the address it went to, or "". Never throws: by now the booking is saved. */
function bookingConfirmClient_(ctx, typed, booking) {
  try {
    const to = bookingResolveEmail_(ctx, typed);
    if (!to) return "";
    return bookingTryEmail_(to, function () { return bookingConfirmationEmail_(booking, ctx.member, ctx.settings, ctx.now.ms); }) ? to : "";
  } catch (err) {
    Logger.log("Client confirmation failed: " + err);
    return "";
  }
}

/** Tells the client their cancellation went through. Returns the address it went to, or "". Never throws. */
function bookingCancelNoteClient_(ctx, booking) {
  try {
    if (!ctx.settings.emailClients) return "";
    const to = bookingClientEmail_(ctx.ss, ctx.member.slug);
    if (!to) return "";
    return bookingTryEmail_(to, function () { return bookingCancellationEmail_(booking, ctx.member); }) ? to : "";
  } catch (err) {
    Logger.log("Client cancellation note failed: " + err);
    return "";
  }
}

/** The line in Max's own notification that says whether the client was emailed. Nothing if client emails are switched off. */
function bookingEmailedLine_(settings, emailedTo) {
  if (!settings.emailClients) return [];
  return [emailedTo ? "Emailed to the client: " + emailedTo : "No email went to the client (none on file)."];
}

// ---- Online payments (Stripe) ---------------------------------------------
//
// A client with no 1-on-1 sessions left can buy some on Stripe instead of
// messaging Max. The Book page shows a Buy button for each row of the Prices
// tab that has a Pay link (a Stripe Payment Link) and adds
// client_reference_id=pt-<slug> to it, which is how a payment finds its client.
//
// Stripe is never called by webhook: Apps Script can't read a webhook's
// headers, so it can't check who sent it. Instead this script asks Stripe,
// with a READ-ONLY restricted key kept in the STRIPE_SECRET_KEY Script
// Property (Checkout Sessions: Read is all it needs):
//   - when the client lands back on the Book page (the Payment Link's "after
//     payment" address is .../card/book.html?paid={CHECKOUT_SESSION_ID}), the
//     page sends that id to paymentReturn, and
//   - every 10 minutes on a trigger (installBookingPaymentSync), which catches
//     anyone who paid and then closed the tab.
//
// A paid session adds what it bought (matched on the price's lookup key, via
// the Prices tab) to "1 on 1 Remaining" on the CRM: the same number check-in
// already uses and counts down. "Paid sessions" and the referral payout are
// deliberately NOT touched, because they happen at check-in, when the session
// is actually had. Each Stripe session is credited exactly once: the Payments
// tab is the ledger, and a session's row is written before the balance moves,
// so a run that dies halfway can be finished later without paying twice.

function bookingStripeKey_() {
  return String(PropertiesService.getScriptProperties().getProperty(BOOKING_STRIPE_KEY_PROPERTY) || "").trim();
}

/** Anything that looks like a Stripe key, blanked out, so a key can never end up in a log, an email or a reply. */
function bookingScrub_(text) {
  return String(text == null ? "" : text).replace(/\b[rs]k_(test|live)_[A-Za-z0-9]+/g, "[key]");
}

/** One read-only GET to the Stripe API. Throws (with the key scrubbed out) if Stripe says no. */
function bookingStripeGet_(path, params) {
  const key = bookingStripeKey_();
  if (!key) throw new Error("STRIPE_SECRET_KEY is not set.");
  const qs = Object.keys(params || {})
    .map(function (k) { return encodeURIComponent(k) + "=" + encodeURIComponent(params[k]); })
    .join("&");
  const res = UrlFetchApp.fetch("https://api.stripe.com/v1/" + path + (qs ? "?" + qs : ""), {
    headers: { Authorization: "Bearer " + key },
    muteHttpExceptions: true,
  });
  let body = null;
  try {
    body = JSON.parse(res.getContentText());
  } catch (err) {
    body = null;
  }
  if (res.getResponseCode() !== 200 || !body) {
    const msg = body && body.error && body.error.message ? body.error.message : "HTTP " + res.getResponseCode();
    throw new Error("Stripe " + path + ": " + bookingScrub_(msg));
  }
  return body;
}

/** Every page of a Stripe list (capped, to stay well inside Apps Script's time limit). */
function bookingStripeList_(path, params, maxPages) {
  const out = [];
  let after = null;
  for (let page = 0; page < (maxPages || 5); page++) {
    const p = Object.assign({ limit: 100 }, params || {});
    if (after) p.starting_after = after;
    const res = bookingStripeGet_(path, p);
    (res.data || []).forEach(function (x) { out.push(x); });
    if (!res.has_more || !res.data || !res.data.length) break;
    after = res.data[res.data.length - 1].id;
  }
  return out;
}

/** Whether clients may be sent to Stripe: switched on in Settings, and there is a key to check payments with. */
function bookingPaymentsOn_(settings) {
  return Boolean(settings.onlinePayments && bookingStripeKey_());
}

/** A Pay link Max pasted, or "" unless it's a Stripe Payment Link (so a typo can never send a client somewhere else). */
function bookingSafePayLink_(text) {
  const link = String(text == null ? "" : text).trim();
  return link.length <= 300 && link.indexOf(BOOKING_PAY_LINK_PREFIX) === 0 && !/\s/.test(link) ? link : "";
}

/** The Prices tab as { on, name, sessions, price, lookup, link } rows. A row with no name or lookup key can't be used and is skipped. */
function bookingPrices_(ss) {
  const table = bookingTable_(ss.getSheetByName(BOOKING_TABS.prices));
  const c = {
    on: findColumn_(table.header, "On"),
    name: findColumn_(table.header, "Name"),
    sessions: findColumn_(table.header, "Sessions"),
    price: findColumn_(table.header, "Price"),
    lookup: findColumn_(table.header, "Stripe lookup key"),
    link: findColumn_(table.header, "Pay link"),
    kind: findColumn_(table.header, "Adds to"),
    onlyFor: findColumn_(table.header, "Only for"),
    replaces: findColumn_(table.header, "Replaces"),
  };
  if (c.name < 0 || c.sessions < 0 || c.lookup < 0) return [];
  return table.rows
    .map(function (r) {
      return {
        on: c.on < 0 ? true : !bookingIsNo_(r[c.on]),
        name: bookingOneLine_(r[c.name], 80),
        sessions: Math.floor(bookingNumber_(r[c.sessions], 0, 0, 1000)),
        price: c.price < 0 ? "" : bookingOneLine_(r[c.price], 20),
        lookup: bookingOneLine_(r[c.lookup], 80),
        link: c.link < 0 ? "" : String(r[c.link] || "").trim(),
        kind: c.kind >= 0 && /duo/i.test(String(r[c.kind] || "")) ? "duo" : "one-on-one",
        // card ids (e.g. beccampbell), comma separated; empty = everyone
        onlyFor: c.onlyFor < 0 ? [] : String(r[c.onlyFor] || "").split(",").map(function (t) { return slugify_(t); }).filter(Boolean),
        replaces: c.replaces < 0 ? "" : String(r[c.replaces] || "").trim().toLowerCase(),
      };
    })
    .filter(function (p) { return p.name && p.lookup; });
}

/**
 * Every active place to train, as [{ name, address }], in sheet order.
 * Empty if the Locations tab doesn't exist yet or nothing on it is On —
 * which is exactly the signal the client page uses to skip the location
 * step entirely and fall back to the single Settings "Meeting place",
 * same as before Locations existed. Not folded into bookingPrices_'s
 * pattern 1:1 because there's no lookup key here, just name + address.
 */
function bookingLocations_(ss) {
  const table = bookingTable_(ss.getSheetByName(BOOKING_TABS.locations));
  const c = {
    on: findColumn_(table.header, "On"),
    name: findColumn_(table.header, "Name"),
    address: findColumn_(table.header, "Address"),
  };
  if (c.name < 0) return [];
  return table.rows
    .map(function (r) {
      return {
        on: c.on < 0 ? true : !bookingIsNo_(r[c.on]),
        name: bookingOneLine_(r[c.name], 80),
        address: c.address < 0 ? "" : bookingOneLine_(r[c.address], 160),
      };
    })
    .filter(function (l) { return l.on && l.name; });
}

/** What a client with no sessions left can buy: [{ name, sessions, price, url }], only rows that are on, add a session and have a Stripe Pay link. */
function bookingBuyOptions_(ss, member, email) {
  const offered = bookingPrices_(ss)
    .filter(function (p) { return p.on && p.sessions >= 1 && bookingSafePayLink_(p.link); })
    // a row with "Only for" set is only for the clients listed there
    .filter(function (p) { return !p.onlyFor.length || p.onlyFor.indexOf(member.slug) >= 0; });
  // ...and it replaces the standard row named in "Replaces", so a client on their own rate never sees both
  const replaced = {};
  offered.forEach(function (p) { if (p.onlyFor.length && p.replaces) replaced[p.replaces] = true; });
  return offered
    .filter(function (p) { return p.onlyFor.length || !replaced[p.lookup.toLowerCase()]; })
    .map(function (p) {
      const link = bookingSafePayLink_(p.link);
      const extra = ["client_reference_id=" + encodeURIComponent(BOOKING_PAY_REF_PREFIX + member.slug)];
      if (email) extra.push("prefilled_email=" + encodeURIComponent(email));
      return { name: p.name, sessions: p.sessions, price: p.price, kind: p.kind, url: link + (link.indexOf("?") >= 0 ? "&" : "?") + extra.join("&") };
    });
}

/** A paid, finished, one-off Checkout Session carrying one of our client references. */
function bookingIsOurs_(session) {
  return Boolean(session && session.mode === "payment" && session.status === "complete" && session.payment_status === "paid"
    && /^pt-[a-z0-9]+$/.test(String(session.client_reference_id || "")));
}

/**
 * A paid, finished, one-off Checkout Session with NO client reference at all: a Payment Link opened
 * directly (for example one Max texted from the handbook) instead of through the Book page. Anything
 * carrying a reference of its own (FUEL's "fuel-...", or anything else) is never an orphan.
 */
function bookingIsOrphan_(session) {
  return Boolean(session && session.mode === "payment" && session.status === "complete" && session.payment_status === "paid"
    && !String(session.client_reference_id || "").trim());
}

/** Whether any line of a paid session is a price on the Prices tab (by lookup key): the only thing that makes an orphan payment ours. */
function bookingLinesAreOurs_(lines, prices) {
  return lines.some(function (l) {
    const lookup = String((l.price && l.price.lookup_key) || "").trim().toLowerCase();
    return lookup && prices.some(function (p) { return p.lookup.toLowerCase() === lookup; });
  });
}

/**
 * Which client an email address belongs to: { state: "one", slug, source } for exactly one client,
 * { state: "none" } or { state: "many" } otherwise. The private Clients tab's Email column is
 * asked first, then the CRM's Email column. Exact address only, capitals ignored; never a guess by name.
 */
function bookingClientsByEmail_(ss, email) {
  const want = String(email || "").trim().toLowerCase();
  if (!want) return { state: "none" };
  const found = function (slugs) {
    const distinct = [];
    slugs.forEach(function (sl) { if (sl && distinct.indexOf(sl) < 0) distinct.push(sl); });
    return distinct;
  };
  const table = bookingTable_(ss.getSheetByName(BOOKING_TABS.clients));
  const slugCol = findColumn_(table.header, "Slug");
  const emailCol = findColumn_(table.header, "Email");
  const nameCol = findColumn_(table.header, "Name");
  if (emailCol >= 0) {
    const hits = found(table.rows
      .filter(function (r) { return String(r[emailCol] || "").trim().toLowerCase() === want; })
      .map(function (r) { return slugCol >= 0 && String(r[slugCol] || "").trim() ? slugify_(r[slugCol]) : (nameCol >= 0 ? slugify_(r[nameCol]) : ""); }));
    if (hits.length === 1) return { state: "one", slug: hits[0], source: "the Clients tab" };
    if (hits.length > 1) return { state: "many" };
  }
  const crm = getSheetByGid_(SESSIONS_SHEET_GID);
  const data = crm ? crm.getDataRange().getValues() : [];
  const header = data.length ? data[0] : [];
  const crmName = findColumn_(header, "Name");
  const crmEmail = findColumn_(header, "Email");
  if (crmName >= 0 && crmEmail >= 0) {
    const hits = found(data.slice(1)
      .filter(function (r) { return String(r[crmEmail] || "").trim().toLowerCase() === want; })
      .map(function (r) { return slugify_(r[crmName]); }));
    if (hits.length === 1) return { state: "one", slug: hits[0], source: "the CRM" };
    if (hits.length > 1) return { state: "many" };
  }
  return { state: "none" };
}

/** A dollar amount for a subject line: "$90" or "$90.50". */
function bookingMoneyText_(session) {
  const n = Number(session.amount_total) / 100;
  return "$" + (n % 1 === 0 ? String(n) : n.toFixed(2));
}

/** What a paid session bought: { slug, sessions, item }, or { slug, problem } saying why it can't be credited automatically. */
function bookingPurchaseOf_(session, lines, prices, slugOverride) {
  const slug = slugOverride !== undefined ? slugOverride : String(session.client_reference_id || "").slice(BOOKING_PAY_REF_PREFIX.length);
  let sessions = 0;
  let kind = "";
  const names = [];
  for (let i = 0; i < lines.length; i++) {
    const lookup = String((lines[i].price && lines[i].price.lookup_key) || "").trim().toLowerCase();
    const row = lookup ? prices.filter(function (p) { return p.lookup.toLowerCase() === lookup; })[0] : null;
    if (!row) return { slug: slug, problem: "an item on it isn't on the Prices tab (" + bookingOneLine_(lookup || lines[i].description || "no lookup key", 60) + ")" };
    if (row.sessions < 1) return { slug: slug, problem: "the Prices tab row \"" + row.name + "\" has no number of sessions" };
    if (kind && kind !== row.kind) return { slug: slug, problem: "it mixes 1-on-1 and duo sessions, which are counted separately" };
    kind = row.kind;
    const qty = Math.max(1, Math.floor(Number(lines[i].quantity) || 1));
    sessions += row.sessions * qty;
    names.push((qty > 1 ? qty + " x " : "") + row.name);
  }
  if (!sessions) return { slug: slug, problem: "it has no items" };
  return { slug: slug, sessions: sessions, kind: kind || "one-on-one", item: names.join(", ") };
}

/** A client's row in Sessions Remaining, with what they have left: { sheet, row, col, name, current }, or null if there's no such client. Throws if the balance can't be read. */
function bookingCrmRow_(slug, kind) {
  const sheet = getSheetByGid_(SESSIONS_SHEET_GID);
  const columnName = kind === "duo" ? DUO_COLUMN : "1 on 1 Remaining";
  if (kind === "duo") ensureColumns_(sheet, [DUO_COLUMN]); // the first duo purchase adds the column if setup hasn't
  const data = sheet.getDataRange().getValues();
  const header = data[0];
  const nameCol = findColumn_(header, "Name");
  const col = findColumn_(header, columnName);
  if (nameCol < 0 || col < 0) throw new Error("The Sessions Remaining tab has no Name or \"" + columnName + "\" column");
  for (let i = 1; i < data.length; i++) {
    if (slugify_(data[i][nameCol]) !== slug) continue;
    const raw = String(data[i][col] == null ? "" : data[i][col]).trim();
    const n = raw === "" ? 0 : Number(raw);
    if (!isFinite(n)) throw new Error("the " + columnName + " cell for " + slug + " isn't a number (it says \"" + bookingOneLine_(raw, 30) + "\")");
    return { sheet: sheet, row: i + 1, col: col, name: String(data[i][nameCol]).trim(), current: n };
  }
  return null;
}

// -- The Payments ledger ----------------------------------------------------

function bookingLedger_(ss) {
  const sheet = ss.getSheetByName(BOOKING_TABS.payments)
    || bookingEnsureTab_(ss, BOOKING_TABS.payments, BOOKING_PAYMENTS_HEADER, [], ["Stripe Session", "Paid At", "Slug", "Amount", "Before", "After"]).sheet;
  const table = bookingTable_(sheet);
  const c = {
    id: findColumn_(table.header, "Stripe Session"),
    paidAt: findColumn_(table.header, "Paid At"),
    client: findColumn_(table.header, "Client"),
    slug: findColumn_(table.header, "Slug"),
    item: findColumn_(table.header, "Item"),
    sessions: findColumn_(table.header, "Sessions"),
    amount: findColumn_(table.header, "Amount"),
    before: findColumn_(table.header, "Before"),
    after: findColumn_(table.header, "After"),
    status: findColumn_(table.header, "Status"),
    note: findColumn_(table.header, "Note"),
  };
  Object.keys(c).forEach(function (k) {
    if (c[k] < 0) throw new Error("The Payments tab is missing a column (" + k + ")");
  });
  return { sheet: sheet, table: table, c: c };
}

/** The ledger row for a Stripe session, or null. */
function bookingLedgerFind_(led, id) {
  for (let i = 0; i < led.table.rows.length; i++) {
    const r = led.table.rows[i];
    if (String(r[led.c.id]).trim() !== id) continue;
    return {
      row: i + 2,
      status: String(r[led.c.status]).trim(),
      slug: String(r[led.c.slug]).trim(),
      sessions: Number(r[led.c.sessions]) || 0,
      before: r[led.c.before] === "" ? NaN : Number(r[led.c.before]),
      after: r[led.c.after] === "" ? NaN : Number(r[led.c.after]),
      note: String(r[led.c.note]),
    };
  }
  return null;
}

/** Adds a ledger row (plain text, like the other tabs) and returns its row number. */
function bookingLedgerAppend_(led, v) {
  const values = led.table.header.map(function () { return ""; });
  Object.keys(led.c).forEach(function (k) {
    if (v[k] !== undefined) values[led.c[k]] = v[k];
  });
  const target = led.sheet.getRange(led.sheet.getLastRow() + 1, 1, 1, values.length);
  target.setNumberFormat("@");
  target.setValues([values]);
  return target.getRow();
}

function bookingLedgerUpdate_(led, row, patch) {
  Object.keys(patch).forEach(function (k) {
    led.sheet.getRange(row, led.c[k] + 1).setNumberFormat("@").setValue(patch[k]);
  });
}

// -- Crediting a payment ------------------------------------------------------

/**
 * Runs `fn` under the script lock and says whether it got the lock: { ok, value }.
 * (withLock_ answers a web request; a background sync needs to know it was too busy and try again later.)
 */
function bookingWithLock_(fn) {
  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(10000);
  } catch (err) {
    return { ok: false };
  }
  try {
    return { ok: true, value: fn() };
  } finally {
    lock.releaseLock();
  }
}

/**
 * Credits one paid Stripe session to its client, exactly once, and records it in the ledger.
 * Must run under the script lock. `purchase` comes from bookingPurchaseOf_.
 * Returns { state: "credited" | "already" | "unmatched", slug, sessions, after, note, fresh }; `fresh`
 * is true only for the call that actually did the work, so the emails go out once.
 */
function bookingRecordPayment_(ss, session, purchase) {
  const led = bookingLedger_(ss);
  const known = bookingLedgerFind_(led, session.id);
  if (known && known.status === "Credited") {
    return { state: "already", slug: known.slug, sessions: known.sessions, after: known.after, fresh: false };
  }
  if (known && known.status === "Unmatched") {
    return { state: "unmatched", slug: known.slug, sessions: 0, note: known.note, fresh: false };
  }

  const paidAt = Utilities.formatDate(new Date(Number(session.created) * 1000), TIMEZONE, "yyyy-MM-dd HH:mm");
  const amount = (Number(session.amount_total) / 100).toFixed(2) + " " + String(session.currency || "").toUpperCase();

  let crm = null;
  let problem = purchase.problem || "";
  if (!problem) {
    try {
      crm = bookingCrmRow_(purchase.slug, purchase.kind);
      if (!crm) problem = "there is no client called " + purchase.slug;
    } catch (err) {
      problem = bookingScrub_(err && err.message ? err.message : err);
    }
  }

  if (problem) {
    const cols = { id: session.id, paidAt: paidAt, slug: purchase.slug || "", item: purchase.item || "", sessions: purchase.sessions ? String(purchase.sessions) : "", amount: amount, status: "Unmatched", note: problem };
    if (known) bookingLedgerUpdate_(led, known.row, { status: "Unmatched", note: problem });
    else bookingLedgerAppend_(led, cols);
    SpreadsheetApp.flush();
    return { state: "unmatched", slug: purchase.slug || "", sessions: 0, note: problem, fresh: true };
  }

  let ledgerRow = known ? known.row : 0;
  if (known && known.status === "Crediting" && crm.current !== known.before) {
    // An earlier run wrote this row and moved the balance, then stopped before it could say so. Don't pay it twice.
    bookingLedgerUpdate_(led, known.row, { after: String(crm.current), status: "Credited", note: (purchase.matchedBy ? purchase.matchedBy + "; " : "") + "finished on a retry" });
    SpreadsheetApp.flush();
    return { state: "credited", slug: purchase.slug, sessions: purchase.sessions, after: crm.current, name: crm.name, fresh: true };
  }
  if (!known) {
    // The ledger row goes in first, with the balance as it is right now.
    ledgerRow = bookingLedgerAppend_(led, {
      id: session.id, paidAt: paidAt, client: cleanNote_(crm.name, 80), slug: purchase.slug, item: purchase.item,
      sessions: String(purchase.sessions), amount: amount, before: String(crm.current), status: "Crediting", note: purchase.matchedBy || "",
    });
    SpreadsheetApp.flush();
  }

  const after = crm.current + purchase.sessions;
  crm.sheet.getRange(crm.row, crm.col + 1).setValue(after);
  SpreadsheetApp.flush();
  bookingLedgerUpdate_(led, ledgerRow, { after: String(after), status: "Credited", note: purchase.matchedBy || "" });
  SpreadsheetApp.flush();
  return { state: "credited", slug: purchase.slug, sessions: purchase.sessions, after: after, name: crm.name, kind: purchase.kind, fresh: true };
}

/**
 * Deals with one paid session that carries our client reference. The Stripe call happens
 * before the lock is taken; only the sheet work is inside it. Throws if it couldn't finish
 * (Stripe hiccup, script busy), so the caller can try again later.
 */
function bookingHandlePaidSession_(ss, session) {
  const led = bookingLedger_(ss);
  const known = bookingLedgerFind_(led, session.id);
  // Already dealt with: costs no Stripe call.
  if (known && known.status === "Credited") return { state: "already", slug: known.slug, sessions: known.sessions, after: known.after, fresh: false };
  if (known && known.status === "Unmatched") return { state: "unmatched", slug: known.slug, sessions: 0, note: known.note, fresh: false };

  const lines = bookingStripeList_("checkout/sessions/" + encodeURIComponent(session.id) + "/line_items", {}, 1);
  const purchase = bookingPurchaseOf_(session, lines, bookingPrices_(ss));
  const locked = bookingWithLock_(function () { return bookingRecordPayment_(ss, session, purchase); });
  if (!locked.ok) throw new Error("the script was busy, so this payment will be tried again");
  const result = locked.value;
  if (result.fresh) bookingAnnouncePayment_(ss, session, purchase, result);
  return result;
}

/**
 * A paid session with no client reference. Ours only if an item on it is on the Prices tab; anything
 * else is ignored (and remembered for six hours so the 10-minute check doesn't ask Stripe about it
 * every time). Ours: matched to a client by the payer's email, and credited exactly like a "pt-"
 * payment; no match, or more than one, is recorded as Unmatched and Max is told. Never credits a guess.
 */
function bookingHandleOrphanSession_(ss, session) {
  const led = bookingLedger_(ss);
  const known = bookingLedgerFind_(led, session.id);
  if (known && known.status === "Credited") return { state: "already", slug: known.slug, sessions: known.sessions, after: known.after, fresh: false };
  if (known && known.status === "Unmatched") return { state: "unmatched", slug: known.slug, sessions: 0, note: known.note, fresh: false };

  const cache = CacheService.getScriptCache();
  const ignoreKey = "bookignore:" + session.id;
  if (!known && cache.get(ignoreKey)) return { state: "ignored", fresh: false };

  const lines = bookingStripeList_("checkout/sessions/" + encodeURIComponent(session.id) + "/line_items", {}, 1);
  const prices = bookingPrices_(ss);
  if (!known && !bookingLinesAreOurs_(lines, prices)) {
    cache.put(ignoreKey, "1", 21600);
    return { state: "ignored", fresh: false };
  }

  const payerEmail = session.customer_details ? String(session.customer_details.email || "").trim() : "";
  const match = bookingClientsByEmail_(ss, payerEmail);
  let purchase;
  if (match.state === "one") {
    purchase = bookingPurchaseOf_(session, lines, prices, match.slug);
    purchase.matchedBy = "matched by email (" + match.source + ")";
  } else {
    purchase = bookingPurchaseOf_(session, lines, prices, "");
    purchase.slug = "";
    purchase.problem = !payerEmail
      ? "Stripe didn't give an email address for the payer"
      : match.state === "many"
        ? "more than one client has the email address " + payerEmail
        : "no client has the email address " + payerEmail;
  }
  const locked = bookingWithLock_(function () { return bookingRecordPayment_(ss, session, purchase); });
  if (!locked.ok) throw new Error("the script was busy, so this payment will be tried again");
  const result = locked.value;
  if (result.fresh) bookingAnnouncePayment_(ss, session, purchase, result);
  return result;
}

/** Tells Max (and the client) about a payment that was just credited, or that couldn't be. Never throws: the sheet is already right. */
function bookingAnnouncePayment_(ss, session, purchase, result) {
  try {
    const settings = bookingSettings_(ss);
    const tag = session.livemode === false ? "[TEST] " : "";
    const amount = (Number(session.amount_total) / 100).toFixed(2) + " " + String(session.currency || "").toUpperCase();
    const payerEmail = session.customer_details ? bookingCleanEmail_(session.customer_details.email) : "";
    const payerName = session.customer_details ? bookingOneLine_(session.customer_details.name, 80) : "";

    if (result.state === "unmatched") {
      const column = purchase.kind === "duo" ? DUO_COLUMN : "1 on 1 Remaining";
      const lines = ["A payment came in that wasn't added to anyone's sessions, because " + result.note + ".", "", "Amount: " + amount];
      if (purchase.item) lines.push("Item: " + purchase.item);
      if (purchase.sessions) lines.push("Sessions bought: " + purchase.sessions + (purchase.kind === "duo" ? " (duo)" : " (1-on-1)"));
      if (payerEmail) lines.push("Paid by: " + payerEmail);
      if (payerName) lines.push("Name on the payment: " + payerName);
      lines.push(
        "Stripe session: " + session.id,
        "",
        "To add the sessions by hand: open the Sessions Remaining tab of your CRM sheet, find the client's row, and add " + (purchase.sessions || "the number of sessions they bought") + " to their \"" + column + "\" cell. It's listed on the Payments tab as Unmatched and won't be tried again, so nothing else needs doing."
      );
      bookingNotify_(settings, tag + "A Stripe payment I couldn't match", lines);
      return;
    }

    const lines = [
      result.name + " paid " + amount + " for " + purchase.item + ".",
      "",
      result.sessions + " added to their " + (purchase.kind === "duo" ? DUO_COLUMN : "1 on 1 Remaining") + ". They now have " + result.after + ".",
    ];
    if (purchase.matchedBy) lines.push("They paid through a link opened directly, so this was " + purchase.matchedBy + (payerEmail ? ": " + payerEmail : "") + ".");
    lines.push(
      "Stripe session: " + session.id,
      "",
      "Nothing else was changed: Paid sessions and referral rewards happen at check-in, as usual."
    );
    bookingNotify_(settings, tag + "Paid: " + result.name + " — " + purchase.item + " (" + bookingMoneyText_(session) + ")", lines);
    pushToMax_("payment", "paid:" + session.id, tag + "Paid: " + result.name,
      bookingMoneyText_(session) + " for " + purchase.item + ". They now have " + result.after + (purchase.kind === "duo" ? " duo" : "") + " session" + (result.after === 1 ? "" : "s") + ".",
      PUSH_COACH_URL_ + "coach-home.html");

    if (!settings.emailClients) return;
    let to = bookingClientEmail_(ss, purchase.slug);
    if (!to && payerEmail) {
      to = payerEmail;
      try {
        bookingSaveClientEmail_(ss, purchase.slug, payerEmail); // they gave it to pay, so it can be used for their bookings too
      } catch (err) {
        Logger.log("Couldn't save a client's email: " + err);
      }
    }
    if (!to) return;
    const first = String(result.name || "").split(" ")[0] || "there";
    bookingTryEmail_(to, function () {
      return {
        subject: "Payment received: " + result.sessions + " session" + (result.sessions === 1 ? "" : "s") + " added",
        body: [
          "Hi " + first + ",",
          "",
          "Thanks, your payment of " + amount + " went through and " + result.sessions + " session" + (result.sessions === 1 ? " was" : "s were") + " added to your account (" + purchase.item + ").",
          "You now have " + result.after + (purchase.kind === "duo" ? " duo" : " 1-on-1") + " session" + (result.after === 1 ? "" : "s") + " left.",
          "",
          "Pick a time here:",
          bookingPageUrl_(purchase.slug),
          "",
          "Max",
        ].join("\n"),
      };
    });
  } catch (err) {
    Logger.log("Payment announcement failed: " + bookingScrub_(err));
  }
}

/** Puts a ceiling on how many payment checks strangers can make Stripe do. True means "not now". */
function bookingPayThrottled_() {
  const cache = CacheService.getScriptCache();
  const key = "bookpaycheck:" + Math.floor(bookingNow_().ms / 60000);
  const n = (Number(cache.get(key)) || 0) + 1;
  cache.put(key, String(n), 120);
  return n > BOOKING_PAY_CHECKS_PER_MINUTE;
}

/**
 * The client has come back from Stripe. The Book page sends the Checkout Session id from the address; it is
 * fetched from Stripe here (so it can't be faked), and if it's a paid booking payment the sessions are
 * added straight away. No booking code is needed: the id is the proof, and all it can do is credit
 * a payment that really happened, once.
 */
function handlePaymentReturn_(payload) {
  try {
    const id = String(payload.sessionId || "").trim();
    if (!/^cs_(test|live)_[A-Za-z0-9]{8,200}$/.test(id)) return bookingFail_("bad-request", "That payment link didn't come back properly.");
    const ss = bookingBook_();
    if (!ss) return bookingFail_("not-set-up", "Booking isn't switched on yet. Please message Max.");
    if (!bookingPaymentsOn_(bookingSettings_(ss))) return bookingFail_("payments-off", "Online payments aren't switched on yet. Please message Max.");
    if (bookingPayThrottled_()) return jsonResponse_({ status: "success", state: "waiting" });

    let session;
    try {
      session = bookingStripeGet_("checkout/sessions/" + id, {});
    } catch (err) {
      Logger.log("Payment return: " + bookingScrub_(err));
      return bookingFail_("stripe", "We couldn't check your payment just now. Please try again in a minute.");
    }
    const ref = /^pt-([a-z0-9]+)$/.exec(String(session.client_reference_id || ""));
    if (!ref && bookingIsOrphan_(session)) {
      // Paid through a link opened directly: matched by email, same as the background check.
      const direct = bookingHandleOrphanSession_(ss, session);
      if (direct.state === "ignored") return bookingFail_("not-ours", "That payment isn't for a 1-on-1 booking. Please message Max.");
      return jsonResponse_({ status: "success", state: direct.state, slug: direct.slug || "", sessions: direct.sessions });
    }
    if (!ref || session.mode !== "payment") return bookingFail_("not-ours", "That payment isn't for a 1-on-1 booking. Please message Max.");
    if (session.status !== "complete" || session.payment_status !== "paid") return jsonResponse_({ status: "success", state: "waiting", slug: ref[1] });

    const result = bookingHandlePaidSession_(ss, session);
    return jsonResponse_({ status: "success", state: result.state, slug: result.slug || ref[1], sessions: result.sessions });
  } catch (err) {
    return bookingServerError_("payment return", err);
  }
}

// -- Checking Stripe in the background --------------------------------------

/** Looks at Stripe for paid booking payments that haven't been credited yet. Returns { checked, credited, unmatched, errors } or { skipped }. */
function syncBookingPayments_() {
  const ss = bookingBook_();
  if (!ss) return { skipped: "booking isn't set up" };
  if (!bookingPaymentsOn_(bookingSettings_(ss))) return { skipped: "online payments are off, or there is no Stripe key" };

  const props = PropertiesService.getScriptProperties();
  const startedAt = Math.floor(bookingNow_().ms / 1000);
  const since = Number(props.getProperty(BOOKING_STRIPE_SYNCED_PROPERTY)) || startedAt;
  const sessions = bookingStripeList_("checkout/sessions", { status: "complete", "created[gte]": Math.max(0, since - BOOKING_SYNC_OVERLAP_SECONDS) }, 5);

  const out = { checked: 0, credited: 0, unmatched: 0, errors: 0 };
  sessions.forEach(function (session) {
    const orphan = bookingIsOrphan_(session);
    if (!bookingIsOurs_(session) && !orphan) return;
    try {
      const r = orphan ? bookingHandleOrphanSession_(ss, session) : bookingHandlePaidSession_(ss, session);
      if (r.state !== "ignored") out.checked++;
      if (r.fresh && r.state === "credited") out.credited++;
      if (r.fresh && r.state === "unmatched") out.unmatched++;
    } catch (err) {
      out.errors++;
      Logger.log("Payment sync: " + bookingScrub_(err));
    }
  });
  if (!out.errors) {
    // Only move the marker on when every payment was dealt with; otherwise the next run looks at the same stretch again.
    props.setProperty(BOOKING_STRIPE_SYNCED_PROPERTY, String(startedAt));
    props.setProperty(BOOKING_STRIPE_LAST_SYNC_PROPERTY, bookingNow_().stamp);
  }
  return out;
}

/** What the 10-minute trigger runs (and safe to run by hand from the editor). */
function syncBookingPayments() {
  try {
    return JSON.stringify(syncBookingPayments_());
  } catch (err) {
    Logger.log("Payment sync failed: " + bookingScrub_(err));
    return "failed: " + bookingScrub_(err);
  }
}

/** Run ONCE from the Apps Script editor: checks Stripe for booking payments every 10 minutes from now on. */
function installBookingPaymentSync() {
  ScriptApp.getProjectTriggers()
    .filter(function (t) { return t.getHandlerFunction() === "syncBookingPayments"; })
    .forEach(function (t) { ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger("syncBookingPayments").timeBased().everyMinutes(10).create();
  Logger.log("Booking payments will be checked every 10 minutes.");
  return "Booking payments will be checked every 10 minutes.";
}

/**
 * Run from the editor any time: checks the payments set-up (Settings, the Stripe key, the Prices tab, the trigger,
 * the last check and the ledger), logs it and emails it to Max. Reads only; changes nothing.
 */
function checkBookingPayments() {
  const ss = bookingBook_();
  if (!ss) throw new Error("Run setupBooking first.");
  const settings = bookingSettings_(ss);
  const lines = [];
  let allGood = true;
  const flag = function (ok, text) {
    if (!ok) allGood = false;
    lines.push((ok ? "OK      " : "TO DO   ") + text);
  };

  flag(settings.onlinePayments, 'Settings > "Online payments" is ' + (settings.onlinePayments ? "Yes" : "No (clients aren't sent to Stripe until it's Yes)"));

  const key = bookingStripeKey_();
  const mode = /^[rs]k_live_/.test(key) ? "LIVE" : /^[rs]k_test_/.test(key) ? "TEST" : "unknown";
  if (!key) {
    flag(false, "STRIPE_SECRET_KEY isn't set. Add it in Project Settings > Script Properties (a read-only restricted key).");
  } else {
    try {
      bookingStripeGet_("checkout/sessions", { limit: 1 });
      flag(true, "The Stripe key works (" + mode + " mode).");
    } catch (err) {
      flag(false, "Stripe refused the key (" + mode + " mode): " + bookingScrub_(err && err.message ? err.message : err));
    }
    if (/^sk_/.test(key)) flag(false, "That's a full secret key. A restricted key (rk_...) that can only READ Checkout Sessions is safer.");
  }

  const prices = bookingPrices_(ss);
  const live = prices.filter(function (p) { return p.on; });
  flag(live.length > 0, live.length + " row" + (live.length === 1 ? "" : "s") + " switched on in the Prices tab.");
  live.forEach(function (p) {
    const link = bookingSafePayLink_(p.link);
    flag(Boolean(link) && p.sessions >= 1, p.name + " (" + p.lookup + ", " + p.sessions + " session" + (p.sessions === 1 ? "" : "s") + "): " + (link ? "has a Pay link" : "NO Pay link yet (it needs to start with " + BOOKING_PAY_LINK_PREFIX + "), so clients aren't offered it"));
    // A test-mode link only ever shows up to a test-mode key, and a live link to a live one. Mixing them means payments are never found.
    const linkIsTest = /^https:\/\/buy\.stripe\.com\/test_/.test(link);
    if (link && mode !== "unknown") flag((mode === "TEST") === linkIsTest, p.name + ": " + ((mode === "TEST") === linkIsTest ? "the link and the key are both " + mode : "its Pay link is a " + (linkIsTest ? "TEST" : "LIVE") + " link but the key is a " + mode + " key, so its payments would never be found"));
  });

  const hasTrigger = ScriptApp.getProjectTriggers().some(function (t) { return t.getHandlerFunction() === "syncBookingPayments"; });
  flag(hasTrigger, hasTrigger ? "The 10-minute Stripe check is installed." : "The 10-minute Stripe check isn't installed. Run installBookingPaymentSync once.");
  const last = PropertiesService.getScriptProperties().getProperty(BOOKING_STRIPE_LAST_SYNC_PROPERTY);
  lines.push("        Last Stripe check: " + (last || "never"));

  try {
    const led = bookingLedger_(ss);
    const count = function (status) { return led.table.rows.filter(function (r) { return String(r[led.c.status]).trim() === status; }).length; };
    lines.push("        Payments so far: " + count("Credited") + " credited, " + count("Unmatched") + " unmatched, " + count("Crediting") + " half-finished.");
    flag(count("Unmatched") === 0 && count("Crediting") === 0, "No payments are waiting for you to look at.");
  } catch (err) {
    flag(false, "The Payments tab: " + err);
  }

  const summary = allGood ? "ALL GOOD" : "NEEDS ATTENTION";
  Logger.log("Booking payments check: " + summary);
  lines.forEach(function (l) { Logger.log(l); });
  try {
    MailApp.sendEmail({ to: BOOKING_NOTIFY_DEFAULT, subject: "MaxFit booking payments: " + summary, body: lines.join("\n") });
  } catch (err) {
    Logger.log("Couldn't email the result: " + err);
  }
  return summary;
}

// ---- The three actions ----------------------------------------------------

/** What the Book page needs in one go: the client's own bookings, whether they can book, and the times on offer. Read-only. */
function handleBookingInfo_(payload) {
  const ctx = bookingContext_(payload);
  if (ctx.error) return jsonResponse_(ctx.error);
  return bookingInfoCore_(ctx);
}

function handleCoachBookingInfo_(payload) {
  const ctx = bookingStaffContext_(payload);
  if (ctx.error) return jsonResponse_(ctx.error);
  return bookingInfoCore_(ctx);
}

/** Who is asking (self-service booking code, or Max's PIN picking any client) is already decided by the time ctx gets here — everything below is identical either way. */
function bookingInfoCore_(ctx) {
  try {
    const rows = bookingRows_(ctx.ss);
    const mine = bookingMine_(rows, ctx.member, ctx.settings, ctx.now);
    const eligibility = bookingEligibility_(ctx.member, ctx.settings, mine, "one-on-one");
    const duoEligibility = bookingEligibility_(ctx.member, ctx.settings, mine, "duo");

    // Buying is never gated on the client's current balance (2026-10-26, Max's
    // call) — someone can top up whether they're out, running low, or just
    // want to stock up ahead of time. Only switched off entirely when Max
    // hasn't turned online payments on, or hasn't given any Price row a Pay link.
    let buy = [];
    if (bookingPaymentsOn_(ctx.settings)) {
      buy = bookingBuyOptions_(ctx.ss, ctx.member, bookingClientEmail_(ctx.ss, ctx.member.slug));
    }

    // The Duo choice is offered to a client who has duo sessions, has one booked, or can buy one.
    const duoAvailable = ctx.member.duoLeft > 0 || mine.some(function (b) { return b.type === "duo"; }) || buy.some(function (o) { return o.kind === "duo"; });

    let slots = [];
    // Staff always sees slots, even for a client who can't book themselves
    // right now (no sessions left) — Max is the one deciding whether to
    // pre-book them in with "pay on the day"; a self-service client with
    // nothing to book never reaches this branch, since ctx.isStaff is only
    // ever set by bookingStaffContext_.
    if (ctx.isStaff || eligibility.canBook || duoEligibility.canBook) {
      const active = rows.filter(function (b) { return b.active && b.date >= ctx.now.dateKey; });
      const candidates = bookingCandidates_(bookingWindows_(ctx.ss), bookingTimeOff_(ctx.ss), active, ctx.settings, ctx.now);
      slots = bookingApplyCalendarBusy_(candidates)
        .filter(function (c) { return !c.tooSoon && !c.taken && !c.calendarBusy; })
        .map(bookingPublicSlot_);
    }
    return jsonResponse_({
      status: "success",
      client: {
        name: ctx.member.name,
        sessionsLeft: ctx.member.unlimited ? null : ctx.member.sessionsLeft,
        unlimited: ctx.member.unlimited,
        canBook: eligibility.canBook,
        reason: eligibility.code,
        message: eligibility.message,
        // Duo sessions are counted separately from 1-on-1s.
        duoLeft: ctx.member.duoLeft,
        duoAvailable: duoAvailable,
        duo: { canBook: duoEligibility.canBook, reason: duoEligibility.code, message: duoEligibility.message },
        // Their own address, so the page can fill in the email box. Only given to someone who has proved who they are.
        email: ctx.settings.emailClients ? bookingClientEmail_(ctx.ss, ctx.member.slug) : "",
      },
      policy: { cancelHours: ctx.settings.cancelNoticeHours, minNoticeHours: ctx.settings.minNoticeHours, bookAheadDays: ctx.settings.bookAheadDays, emailClients: ctx.settings.emailClients },
      today: ctx.now.dateKey,
      // Only handed to someone who has proved who they are, so Max's number isn't given to anyone who asks.
      contact: ctx.settings.contactLink,
      buy: buy,
      bookings: mine,
      slots: slots,
      // [] when the Locations tab is empty/unused — the page's cue to skip
      // the location step and keep today's single-"Meeting place" behaviour.
      locations: bookingLocations_(ctx.ss),
    });
  } catch (err) {
    return bookingServerError_("info", err);
  }
}

/** Books one slot. Runs under the script lock, and re-checks everything, because the page's list may be a few seconds old. */
function handleBookSession_(payload) {
  const ctx = bookingContext_(payload);
  if (ctx.error) return jsonResponse_(ctx.error);
  return bookSessionCore_(ctx, payload);
}

function handleCoachBookSession_(payload) {
  const ctx = bookingStaffContext_(payload);
  if (ctx.error) return jsonResponse_(ctx.error);
  return bookSessionCore_(ctx, payload);
}

/** Same deal as bookingInfoCore_ — identity is already settled, everything here runs the same for a client booking themselves or Max booking on their behalf. */
function bookSessionCore_(ctx, payload) {
  try {
    const date = bookingParseDateKey_(payload.date);
    const startMin = bookingParseTime_(payload.start);
    if (!date || startMin < 0) return bookingFail_("bad-request", "That time isn't valid. Please pick another.");

    const rows = bookingRows_(ctx.ss);
    const mine = bookingMine_(rows, ctx.member, ctx.settings, ctx.now);

    // The same booking asked for twice (a double tap, or a retry after the
    // connection dropped) is one booking, not an error.
    const startText = bookingFormatMinutes_(startMin);
    const existing = mine.filter(function (b) { return b.date === date && b.start === startText; })[0];
    if (existing) return jsonResponse_({ status: "success", booking: existing, already: true });

    // A duo is two people, one coach: it comes off the booker's own duo balance.
    const type = String(payload.type || "") === "duo" ? "duo" : "one-on-one";
    const partner = type === "duo" ? cleanNote_(String(payload.partner || "").trim(), 80) : "";
    if (type === "duo" && !partner) return bookingFail_("bad-request", "Add the name of the person training with you.");
    const eligibility = bookingEligibility_(ctx.member, ctx.settings, mine, type);
    // The one narrow override (2026-11-02): staff, explicitly asking, and
    // the ONLY reason they can't book is an empty balance — not too-many,
    // not all-booked, which stay blocked exactly like self-service. A
    // self-service client can never reach this: payOnDay only does anything
    // when ctx.isStaff, which only bookingStaffContext_ ever sets.
    const payOnDay = bookingPayOnDay_(ctx, payload, eligibility);
    if (!eligibility.canBook && !payOnDay) return bookingFail_(eligibility.code, eligibility.message);

    // A location must be chosen once any are configured (Locations tab has
    // at least one On row) — the client page always sends one then. With
    // none configured, payload.location is ignored and the single Settings
    // "Meeting place" is used instead, exactly as before Locations existed.
    const locations = bookingLocations_(ctx.ss);
    let location = null;
    if (locations.length) {
      location = locations.filter(function (l) { return l.name === bookingOneLine_(payload.location, 80); })[0];
      if (!location) return bookingFail_("bad-request", "Pick where you'll meet.");
    }
    const place = location ? (location.address ? location.name + " — " + location.address : location.name) : ctx.settings.meetingPlace;

    const active = rows.filter(function (b) { return b.active && b.date >= ctx.now.dateKey; });
    const candidates = bookingCandidates_(bookingWindows_(ctx.ss), bookingTimeOff_(ctx.ss), active, ctx.settings, ctx.now);
    const candidate = bookingApplyCalendarBusy_(candidates)
      .filter(function (c) { return c.date === date && c.startMin === startMin; })[0];
    if (!candidate) return bookingFail_("unavailable", "That time isn't available any more. Please pick another.");
    if (candidate.tooSoon) {
      return bookingFail_("too-soon", "Bookings need at least " + ctx.settings.minNoticeHours + " hours' notice. Please pick a later time.");
    }
    if (candidate.taken) return bookingFail_("taken", "Someone just took that time. Please pick another.");
    if (candidate.calendarBusy) return bookingFail_("unavailable", "That time isn't available any more. Please pick another.");

    const sheet = ctx.ss.getSheetByName(BOOKING_TABS.bookings);
    ensureBookingsColumns_(sheet); // adds "Notes" to an existing tab that predates it
    const table = bookingTable_(sheet);
    const c = bookingColumns_(table.header);
    const id = "B" + Utilities.getUuid().replace(/-/g, "").slice(0, 8).toUpperCase();
    const endText = bookingFormatMinutes_(candidate.endMin);
    const row = table.header.map(function () { return ""; });
    row[c.id] = id;
    row[c.date] = date;
    row[c.start] = startText;
    row[c.end] = endText;
    row[c.minutes] = String(candidate.minutes);
    row[c.client] = cleanNote_(ctx.member.name, 80);
    row[c.slug] = ctx.member.slug;
    row[c.status] = "Booked";
    row[c.bookedAt] = ctx.now.stamp;
    if (payOnDay && c.notes >= 0) row[c.notes] = "Pay on the day";
    if (type === "duo" && c.type < 0) return bookingFail_("bad-request", "Duo sessions aren't set up yet. Please message Max.");
    if (c.type >= 0) row[c.type] = type === "duo" ? "Duo" : "1-on-1";
    if (c.partner >= 0) row[c.partner] = partner;
    if (c.location >= 0 && location) row[c.location] = location.name;
    const target = sheet.getRange(sheet.getLastRow() + 1, 1, 1, row.length);
    target.setNumberFormat("@");
    target.setValues([row]);
    SpreadsheetApp.flush(); // commit before the lock is released, or the next request could still read the slot as free

    // The booking is saved, so nothing from here on may fail it: emails and
    // the calendar sync only report back. `place` (the chosen location, or
    // the old single Meeting place when none are configured) stands in for
    // ctx.settings.meetingPlace here, so bookingConfirmationEmail_/bookingIcs_
    // need no changes of their own — they already just read settings.meetingPlace.
    const effectiveSettings = Object.assign({}, ctx.settings, { meetingPlace: place });
    const emailedTo = bookingConfirmClient_(
      Object.assign({}, ctx, { settings: effectiveSettings }),
      payload.email,
      { id: id, date: date, startMin: startMin, endMin: candidate.endMin, minutes: candidate.minutes, duo: type === "duo", partner: partner }
    );
    if (c.calendarEventId >= 0) {
      const eventId = bookingSyncCalendarCreate_(type === "duo" ? ctx.member.name + " + " + partner + " (duo)" : ctx.member.name, date, startMin, candidate.endMin, place);
      if (eventId) sheet.getRange(target.getRow(), c.calendarEventId + 1).setNumberFormat("@").setValue(eventId);
    }

    const when = bookingLabel_(date, candidate.startMin);
    pushBookingMade_(ctx, { id: id, date: date, startMin: startMin, endMin: candidate.endMin, duo: type === "duo", partner: partner, location: location ? location.name : "" });
    bookingNotify_(ctx.settings, "New booking: " + ctx.member.name + " — " + when, [
      ctx.member.name + (type === "duo" ? " booked a duo session with " + partner + "." : " booked a 1-on-1 session."),
      "",
      "When: " + when + " to " + bookingClock12_(candidate.endMin) + " (" + candidate.minutes + " min)",
      type === "duo"
        ? "Duo sessions left: " + ctx.member.duoLeft
        : (ctx.member.unlimited ? "Plan: unlimited" : "1-on-1 sessions left: " + (ctx.member.sessionsLeft === null ? "not set" : ctx.member.sessionsLeft)),
    ].concat(payOnDay ? ["Note: Pay on the day — they had no sessions left when you booked this in."] : [], location ? ["Location: " + location.name] : [], bookingEmailedLine_(ctx.settings, emailedTo), [
      "",
      "To cancel it yourself, change its Status to Cancelled in the Bookings tab:",
      ctx.ss.getUrl(),
    ]));

    return jsonResponse_({
      status: "success",
      booking: {
        id: id,
        date: date,
        start: startText,
        end: endText,
        minutes: candidate.minutes,
        canCancel: (bookingStartMs_(date, startMin) - ctx.now.ms) / 3600000 >= ctx.settings.cancelNoticeHours,
        type: type,
        partner: partner,
      },
      emailedTo: emailedTo,
    });
  } catch (err) {
    return bookingServerError_("book", err);
  }
}

/** Cancels the client's own booking, if it's far enough away. */
function handleCancelBooking_(payload) {
  try {
    const ctx = bookingContext_(payload);
    if (ctx.error) return jsonResponse_(ctx.error);
    const id = String(payload.id || "").trim();
    if (!id) return bookingFail_("bad-request", "Which booking? Please try again.");

    const rows = bookingRows_(ctx.ss);
    const target = rows.filter(function (b) { return b.id === id && b.slug === ctx.member.slug; })[0];
    if (!target) return bookingFail_("not-found", "We couldn't find that booking. It may already be cancelled.");
    if (!target.active) return jsonResponse_({ status: "success", already: true });

    const hoursAway = (bookingStartMs_(target.date, target.startMin) - ctx.now.ms) / 3600000;
    if (hoursAway < ctx.settings.cancelNoticeHours) {
      return bookingFail_("too-late", "That session is less than " + ctx.settings.cancelNoticeHours + " hours away, so it can't be cancelled here. Please message Max.");
    }

    const sheet = ctx.ss.getSheetByName(BOOKING_TABS.bookings);
    const c = bookingColumns_(bookingTable_(sheet).header);
    sheet.getRange(target.row, c.status + 1).setValue("Cancelled");
    sheet.getRange(target.row, c.cancelledAt + 1).setNumberFormat("@").setValue(ctx.now.stamp);
    SpreadsheetApp.flush();

    bookingSyncCalendarDelete_(target.calendarEventId);

    const emailedTo = bookingCancelNoteClient_(ctx, target);

    const when = bookingLabel_(target.date, target.startMin);
    pushBookingCancelled_(ctx.member, target);
    bookingNotify_(ctx.settings, "Cancelled: " + ctx.member.name + " — " + when, [
      ctx.member.name + " cancelled their " + (target.type === "duo" ? "duo" : "1-on-1") + " session.",
      "",
      "Was: " + when + " to " + bookingClock12_(target.endMin) + " (" + target.minutes + " min)",
      "That time is open again.",
    ].concat(bookingEmailedLine_(ctx.settings, emailedTo), [
      "",
      ctx.ss.getUrl(),
    ]));
    return jsonResponse_({ status: "success", emailedTo: emailedTo });
  } catch (err) {
    return bookingServerError_("cancel", err);
  }
}

// ---- Self-test ------------------------------------------------------------

/**
 * Run this once from the Apps Script editor after setupBooking (pick
 * bookingSelfTest in the toolbar dropdown, then Run). It tries the whole
 * booking flow on REAL Google — building the tabs, typing hours into them,
 * booking, cancelling, wrong codes, the Upcoming formula — in a scratch
 * spreadsheet of its own. Nothing in your real booking sheet, your CRM or a
 * client's card is changed: a real client's row is only READ. Then it emails
 * you PASSED or FAILED with the details. If anything fails, send that email
 * back.
 *
 * The scratch spreadsheet is called "MaxFit booking self-test (safe to delete)".
 * It's reused on later runs, so there is only ever one.
 */
function bookingSelfTest() {
  const results = [];
  const step = function (label, fn) {
    try {
      const detail = fn();
      results.push({ label: label, ok: true, detail: detail ? String(detail) : "" });
    } catch (err) {
      results.push({ label: label, ok: false, detail: String(err && err.message ? err.message : err) });
    }
  };
  const call = function (payload) {
    return JSON.parse(doPost({ postData: { contents: JSON.stringify(payload) } }).getContent());
  };
  const expect = function (cond, message) {
    if (!cond) throw new Error(message);
  };

  const state = {};
  let scratch = null;
  try {
    step("Open or create the scratch spreadsheet", function () {
      scratch = bookingScratchBook_();
      state.keep = bookingResetScratch_(scratch);
      bookingSheetOverride_ = scratch; // this run only: a real client's request never sees it
      bookingSkipCalendarSync_ = true; // this run only: the slot-count checks don't get thrown off by whatever's really on Max's calendar today, and it doesn't leave real test events on it either
      return scratch.getUrl();
    });

    if (scratch) {
      step("setupBooking builds every tab", function () {
        setupBooking();
        scratch.deleteSheet(state.keep);
        const have = scratch.getSheets().map(function (s) { return s.getName(); });
        [BOOKING_TABS.availability, BOOKING_TABS.timeOff, BOOKING_TABS.settings, BOOKING_TABS.clients, BOOKING_TABS.bookings, BOOKING_TABS.upcoming, BOOKING_TABS.prices, BOOKING_TABS.payments].forEach(function (n) {
          expect(have.indexOf(n) >= 0, "the " + n + " tab is missing");
        });
        const start = scratch.getSheetByName(BOOKING_TABS.availability).getRange(2, 3);
        expect(typeof start.getValue() === "string" && start.getDisplayValue() === "16:00", 'the example Start "16:00" came back as ' + typeof start.getValue() + " " + start.getDisplayValue() + " instead of plain text");
        const formula = scratch.getSheetByName(BOOKING_TABS.upcoming).getRange("A2").getFormula();
        expect(/IFNA\(SORT\(FILTER/.test(formula), "the Upcoming formula wasn't saved");
        return have.join(", ");
      });

      step("Every client gets a code, and a second run changes nothing", function () {
        const table = bookingTable_(scratch.getSheetByName(BOOKING_TABS.clients));
        expect(table.rows.length > 0, "no client got a code (is Sessions Remaining empty?)");
        const c = { name: findColumn_(table.header, "Name"), slug: findColumn_(table.header, "Slug"), code: findColumn_(table.header, "Booking Code") };
        const shape = new RegExp("^[" + BOOKING_CODE_ALPHABET + "]{" + BOOKING_CODE_LENGTH + "}$");
        table.rows.forEach(function (r) { expect(shape.test(r[c.code]), "a code looks wrong: " + r[c.code]); });
        state.member = { name: table.rows[0][c.name], slug: table.rows[0][c.slug], code: table.rows[0][c.code] };
        const again = issueBookingCodes();
        expect(again.added === 0 && again.filled === 0 && again.emails === 0, "running it again changed " + (again.added + again.filled + again.emails) + " rows");
        return table.rows.length + " clients have codes";
      });

      step("Hours, days off and settings typed into real cells are read correctly", function () {
        const now = bookingNow_();
        const timeOff = bookingTimeOff_(scratch);
        let offset = 3;
        while (offset < 12 && timeOff.some(function (t) { const d = bookingAddDays_(now.dateKey, offset); return d >= t.from && d <= t.to; })) offset++;
        state.date = bookingAddDays_(now.dateKey, offset);
        const dayNames = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
        scratch.getSheetByName(BOOKING_TABS.availability).getRange(2, 1, 1, 6).setValues([["Yes", dayNames[bookingWeekday_(state.date)], "06:00", "09:00", 45, 0]]);
        bookingSetSetting_(scratch, "Notify email", "");
        bookingSetSetting_(scratch, "Require session left", "No");
        const windows = bookingWindows_(scratch);
        expect(windows.length === 1 && windows[0].start === 360 && windows[0].end === 540 && windows[0].minutes === 45, "the availability row was read as " + JSON.stringify(windows));
        expect(timeOff.length >= 1 && timeOff[0].from === "2026-12-25", "the example Time Off row was read as " + JSON.stringify(timeOff));
        expect(bookingSettings_(scratch).requireSession === false && bookingSettings_(scratch).notifyEmail === "", "the Settings changes weren't read back");
        return state.date + " (" + dayNames[bookingWeekday_(state.date)] + ") 06:00-09:00";
      });

      step("A wrong code is refused, and doesn't count against a real client", function () {
        const r = call({ action: "bookingInfo", clientSlug: state.member.slug, code: "000000" });
        bookingClearWrongCodes_(state.member.slug);
        expect(r.status === "error" && r.code === "bad-code", "expected bad-code, got " + r.status + "/" + r.code);
        const none = call({ action: "bookingInfo", clientSlug: state.member.slug });
        expect(none.code === "code-required", "expected code-required with no code, got " + none.code);
      });

      step("Five wrong codes lock a slug out", function () {
        const slug = "selftestlockout"; // made up, so no real client is ever locked
        try {
          for (let i = 0; i < BOOKING_MAX_WRONG_CODES; i++) call({ action: "bookingInfo", clientSlug: slug, code: "000000" });
          const r = call({ action: "bookingInfo", clientSlug: slug, code: "000000" });
          expect(r.code === "locked", "expected locked on the next try, got " + r.code);
        } finally {
          bookingClearWrongCodes_(slug);
        }
      });

      step("The right code shows the times", function () {
        const r = call({ action: "bookingInfo", clientSlug: state.member.slug, code: state.member.code });
        expect(r.status === "success", "expected success, got " + r.status + "/" + r.code + " " + (r.message || ""));
        const onDay = r.slots.filter(function (s) { return s.date === state.date; });
        expect(onDay.length === 4 && onDay[0].start === "06:00", "expected 4 slots on " + state.date + " from 06:00, got " + JSON.stringify(onDay));
        state.first = onDay[0];
        return r.slots.length + " times on offer";
      });

      step("Booking a time works and writes plain text", function () {
        // The email box holds Max's own address here, so the confirmation is a real sample he can look at.
        const r = call({ action: "bookSession", clientSlug: state.member.slug, code: state.member.code, date: state.date, start: state.first.start, email: BOOKING_NOTIFY_DEFAULT });
        expect(r.status === "success", "expected success, got " + r.status + "/" + r.code + " " + (r.message || ""));
        expect(r.emailedTo === BOOKING_NOTIFY_DEFAULT, "the confirmation email wasn't sent (emailedTo is '" + r.emailedTo + "'). Check the log for 'Client email failed'.");
        state.bookingId = r.booking.id;
        const sheet = scratch.getSheetByName(BOOKING_TABS.bookings);
        expect(typeof sheet.getRange(2, 2).getValue() === "string" && sheet.getRange(2, 2).getDisplayValue() === state.date, "the Date cell came back as " + typeof sheet.getRange(2, 2).getValue());
        const rows = bookingRows_(scratch).filter(function (b) { return b.active; });
        expect(rows.length === 1 && rows[0].date === state.date && rows[0].startMin === 360, "the Bookings tab holds " + JSON.stringify(rows));
      });

      step("The booked time is no longer offered", function () {
        const r = call({ action: "bookingInfo", clientSlug: state.member.slug, code: state.member.code });
        expect(r.bookings.length === 1, "expected 1 booking, got " + r.bookings.length);
        expect(!r.slots.some(function (s) { return s.date === state.date && s.start === state.first.start; }), "the booked time is still on offer");
      });

      step("The client's email is remembered on their Clients row", function () {
        const r = call({ action: "bookingInfo", clientSlug: state.member.slug, code: state.member.code });
        expect(r.client.email === BOOKING_NOTIFY_DEFAULT, "bookingInfo gave the email as '" + r.client.email + "'");
        expect(bookingClientEmail_(scratch, state.member.slug) === BOOKING_NOTIFY_DEFAULT, "the Clients tab doesn't hold the email");
        return "the Clients tab has an Email column";
      });

      step("The Upcoming tab shows the booking", function () {
        const row = bookingUpcomingRow_(scratch, function (r) { return r[0] === state.date; });
        expect(row[0] === state.date && row[1] === "06:00" && String(row[4]).replace(/^'/, "") === state.member.name, "Upcoming shows " + JSON.stringify(row));
        return row.join(" | ");
      });

      step("Cancelling works and the time comes back", function () {
        const r = call({ action: "cancelBooking", clientSlug: state.member.slug, code: state.member.code, id: state.bookingId });
        expect(r.status === "success", "expected success, got " + r.status + "/" + r.code + " " + (r.message || ""));
        expect(r.emailedTo === BOOKING_NOTIFY_DEFAULT, "the cancellation email wasn't sent (emailedTo is '" + r.emailedTo + "')");
        expect(bookingRows_(scratch).filter(function (b) { return b.active; }).length === 0, "the booking is still active");
        const info = call({ action: "bookingInfo", clientSlug: state.member.slug, code: state.member.code });
        expect(info.slots.some(function (s) { return s.date === state.date && s.start === state.first.start; }), "the time didn't come back");
      });

      step("The Upcoming tab empties again", function () {
        const row = bookingUpcomingRow_(scratch, function (r) { return r[0] === "Nothing booked yet"; });
        expect(row[0] === "Nothing booked yet", "Upcoming shows " + JSON.stringify(row));
      });

      step("Pay on the day only overrides for staff, only when ticked, and only for an empty balance", function () {
        const noSessions = { canBook: false, code: "no-sessions", message: "" };
        const allBooked = { canBook: false, code: "all-booked", message: "" };
        expect(bookingPayOnDay_({ isStaff: true }, { payOnDay: true }, noSessions) === true, "staff + ticked + no-sessions should override");
        expect(bookingPayOnDay_({ isStaff: true }, { payOnDay: true }, allBooked) === false, "all-booked must never be overridden");
        expect(bookingPayOnDay_({ isStaff: true }, { payOnDay: false }, noSessions) === false, "unticked must not override");
        expect(bookingPayOnDay_({}, { payOnDay: true }, noSessions) === false, "a self-service payload (no isStaff) must never override, however it's phrased");
        const zeroBalance = bookingEligibility_({ sessionsLeft: 0, duoLeft: 0, unlimited: false }, { requireSession: true, maxActive: 6 }, [], "one-on-one");
        expect(zeroBalance.code === "no-sessions", "a zero-balance member should get reason no-sessions, got " + zeroBalance.code);
      });

      step("The Bookings tab grows a Notes column on demand, and a pay-on-the-day note is stored as plain text", function () {
        const sheet = scratch.getSheetByName(BOOKING_TABS.bookings);
        const before = bookingTable_(sheet).header;
        expect(findColumn_(before, "Notes") < 0, "the scratch Bookings tab already has Notes — this check needs a sheet without it");
        ensureBookingsColumns_(sheet);
        const after = bookingTable_(sheet).header;
        const notesCol = findColumn_(after, "Notes");
        expect(notesCol >= 0, "ensureBookingsColumns_ didn't add Notes");
        sheet.appendRow(after.map(function (name) { return name === "Notes" ? "Pay on the day" : ""; }));
        const cell = sheet.getRange(sheet.getLastRow(), notesCol + 1);
        expect(typeof cell.getValue() === "string" && cell.getValue() === "Pay on the day", "the note came back as " + typeof cell.getValue() + " " + cell.getValue());
        sheet.deleteRow(sheet.getLastRow()); // tidy up: it's only a test row
        ensureBookingsColumns_(sheet); // a second run must change nothing further
        expect(bookingTable_(sheet).header.length === after.length, "re-running ensureBookingsColumns_ added another column");
      });

      step("The Message Max link is passed on, and only if it's safe", function () {
        bookingSetSetting_(scratch, "Contact link", "https://wa.me/61400000000?text={message}");
        const ok = call({ action: "bookingInfo", clientSlug: state.member.slug, code: state.member.code });
        expect(ok.contact === "https://wa.me/61400000000?text={message}", "the link came back as " + ok.contact);
        bookingSetSetting_(scratch, "Contact link", "javascript:alert(1)");
        const bad = call({ action: "bookingInfo", clientSlug: state.member.slug, code: state.member.code });
        expect(bad.contact === "", "an unsafe link was passed on: " + bad.contact);
        bookingSetSetting_(scratch, "Contact link", "");
      });

      step("The Prices and Payments tabs are there, with four prices", function () {
        const prices = bookingPrices_(scratch);
        expect(prices.length === 4 && prices[0].sessions === 1 && prices[2].sessions === 6, "the Prices tab was read as " + JSON.stringify(prices));
        const led = bookingLedger_(scratch);
        expect(led.c.id === 0 && led.c.status === 9, "the Payments tab has its columns in an unexpected order");
        return prices.length + " prices";
      });

      step("A Pay link becomes a Buy option for the right client, and only if it's a Stripe link", function () {
        const sheet = scratch.getSheetByName(BOOKING_TABS.prices);
        sheet.getRange(2, 6).setValue("https://buy.stripe.com/test_selftest");
        sheet.getRange(3, 6).setValue("http://not-stripe.example/pay");
        const options = bookingBuyOptions_(scratch, { slug: state.member.slug }, "");
        sheet.getRange(2, 6).setValue("");
        sheet.getRange(3, 6).setValue("");
        expect(options.length === 1 && options[0].url === "https://buy.stripe.com/test_selftest?client_reference_id=pt-" + state.member.slug, "the Buy options were " + JSON.stringify(options));
      });

      step("The Payments ledger keeps a row as plain text and can update it", function () {
        const led = bookingLedger_(scratch);
        const row = bookingLedgerAppend_(led, { id: "cs_test_selftest0001", paidAt: "2026-01-01 09:00", slug: "selftest", sessions: "1", before: "0", status: "Crediting" });
        const found = bookingLedgerFind_(bookingLedger_(scratch), "cs_test_selftest0001");
        expect(found && found.status === "Crediting" && found.before === 0 && found.row === row, "the row came back as " + JSON.stringify(found));
        bookingLedgerUpdate_(led, row, { after: "1", status: "Credited" });
        const done = bookingLedgerFind_(bookingLedger_(scratch), "cs_test_selftest0001");
        expect(done && done.status === "Credited" && done.after === 1, "the update came back as " + JSON.stringify(done));
        const sheet = scratch.getSheetByName(BOOKING_TABS.payments);
        expect(typeof sheet.getRange(row, 1).getValue() === "string", "the session id cell isn't plain text");
        sheet.getRange(row, 1, 1, led.table.header.length).setValues([led.table.header.map(function () { return ""; })]); // tidy up: it's only a test row
      });

      step("The Stripe key, if you've added one, can read your payments", function () {
        const key = bookingStripeKey_();
        if (!key) return "no key yet (fine until you switch on online payments)";
        bookingStripeGet_("checkout/sessions", { limit: 1 });
        return (/^[rs]k_live_/.test(key) ? "LIVE" : "TEST") + " mode key works";
      });
    }
  } catch (err) {
    results.push({ label: "The self-test itself crashed", ok: false, detail: String(err && err.stack ? err.stack : err) });
  } finally {
    bookingSheetOverride_ = null;
    bookingSkipCalendarSync_ = false;
  }

  const failed = results.filter(function (r) { return !r.ok; });
  const summary = failed.length ? "FAILED (" + failed.length + " of " + results.length + " checks)" : "PASSED (all " + results.length + " checks)";
  const lines = results.map(function (r) { return (r.ok ? "PASS  " : "FAIL  ") + r.label + (r.detail ? "  -  " + r.detail : ""); });
  Logger.log("Booking self-test " + summary);
  lines.forEach(function (l) { Logger.log(l); });
  try {
    MailApp.sendEmail({
      to: BOOKING_NOTIFY_DEFAULT,
      subject: "MaxFit booking self-test: " + summary,
      body: [
        "Booking self-test " + summary,
        "",
        lines.join("\n"),
        "",
        failed.length ? "Send this email back and it can be fixed." : "Booking works on real Google. Nothing in your real booking sheet or CRM was changed.",
        failed.length ? "" : "Two emails marked [Self-test sample] came just before this one: the booking confirmation and the cancellation note a client gets. Have a look at them (the confirmation has the calendar file attached).",
        scratch ? "The scratch spreadsheet it used (safe to delete): " + scratch.getUrl() : "",
      ].join("\n"),
    });
  } catch (err) {
    Logger.log("Couldn't email the result: " + err);
  }
  return summary;
}

/** The one scratch spreadsheet the self-test uses, created the first time and reused after. */
function bookingScratchBook_() {
  const props = PropertiesService.getScriptProperties();
  const id = props.getProperty(BOOKING_SELFTEST_SHEET_ID_PROPERTY);
  if (id) {
    try {
      return SpreadsheetApp.openById(id);
    } catch (err) {
      // It was deleted from Drive; make a new one below.
    }
  }
  const ss = SpreadsheetApp.create("MaxFit booking self-test (safe to delete)");
  props.setProperty(BOOKING_SELFTEST_SHEET_ID_PROPERTY, ss.getId());
  return ss;
}

/** Empties the scratch spreadsheet down to one blank tab (a spreadsheet must keep one) and returns that tab. */
function bookingResetScratch_(ss) {
  const keep = ss.insertSheet("reset-" + new Date().getTime());
  ss.getSheets().forEach(function (s) {
    if (s.getSheetId() !== keep.getSheetId()) ss.deleteSheet(s);
  });
  return keep;
}

function bookingSetSetting_(ss, key, value) {
  const sheet = ss.getSheetByName(BOOKING_TABS.settings);
  const table = bookingTable_(sheet);
  const keyCol = findColumn_(table.header, "Setting");
  const valueCol = findColumn_(table.header, "Value");
  for (let i = 0; i < table.rows.length; i++) {
    if (String(table.rows[i][keyCol]).trim().toLowerCase() === key.toLowerCase()) {
      sheet.getRange(i + 2, valueCol + 1).setValue(value);
      return;
    }
  }
  throw new Error("no setting called " + key);
}

/** The first row on the Upcoming tab, re-read for a few seconds because a formula can take a moment to catch up with an edit. */
function bookingUpcomingRow_(ss, isWanted) {
  const sheet = ss.getSheetByName(BOOKING_TABS.upcoming);
  let row = [];
  for (let i = 0; i < 6; i++) {
    SpreadsheetApp.flush();
    row = sheet.getRange("A2:E2").getDisplayValues()[0];
    if (isWanted(row)) break;
    Utilities.sleep(800);
  }
  return row;
}

// ---------------------------------------------------------------------------
// Booking code on the check-in screen (2026-10-29, Max's request)
// ---------------------------------------------------------------------------

/**
 * When Max scans a client's QR, checkin.js asks for that client's booking
 * code so he can tell them. Staff PIN only: the code is what lets a client
 * book or cancel, and the Check-in Token it's looked up by sits in the
 * public CRM. Read-only.
 */
function handleCoachUpcoming_(payload) {
  if (!checkPin_(payload.pin)) return jsonResponse_({ status: "unauthorized" });
  const ss = bookingBook_();
  if (!ss || !ss.getSheetByName(BOOKING_TABS.bookings)) return jsonResponse_({ status: "success", bookings: [] });
  const now = bookingNow_();
  const lastDay = Utilities.formatDate(new Date(now.ms + 14 * 86400000), TIMEZONE, "yyyy-MM-dd");
  const bookings = bookingRows_(ss)
    // Still to come, or on right now; the next two weeks.
    .filter((b) => b.active && b.date <= lastDay && bookingStartMs_(b.date, b.endMin) > now.ms)
    .sort((a, b) => (a.date === b.date ? a.startMin - b.startMin : a.date < b.date ? -1 : 1))
    .slice(0, 20)
    .map((b) => ({ date: b.date, start: bookingFormatMinutes_(b.startMin), minutes: b.minutes, client: b.client, slug: b.slug, type: b.type, partner: b.partner, location: b.location }));
  return jsonResponse_({ status: "success", bookings });
}

function handleCheckinBookingCode_(payload) {
  if (!checkPin_(payload.pin)) return jsonResponse_({ status: "unauthorized" });
  const token = String(payload.token || "").trim();
  if (!token) return jsonResponse_({ status: "error", message: "Missing token." });
  const crm = getSheetByGid_(SESSIONS_SHEET_GID).getDataRange().getValues();
  const nameCol = findColumn_(crm[0], "Name");
  const tokenCol = findColumn_(crm[0], "Check-in Token");
  if (nameCol < 0 || tokenCol < 0) return jsonResponse_({ status: "error", message: "Sessions Remaining is missing Name or Check-in Token." });
  let slug = "";
  for (let i = 1; i < crm.length; i++) {
    if (String(crm[i][tokenCol] || "").trim() === token) {
      slug = slugify_(crm[i][nameCol]);
      break;
    }
  }
  if (!slug) return jsonResponse_({ status: "not-found" });
  const ss = bookingBook_();
  const sheet = ss && ss.getSheetByName(BOOKING_TABS.clients);
  if (!sheet || sheet.getLastColumn() < 1) return jsonResponse_({ status: "no-code" });
  const table = bookingTable_(sheet);
  const slugCol = findColumn_(table.header, "Slug");
  const codeCol = findColumn_(table.header, "Booking Code");
  if (slugCol < 0 || codeCol < 0) return jsonResponse_({ status: "no-code" });
  for (let i = 0; i < table.rows.length; i++) {
    if (slugify_(table.rows[i][slugCol]) === slug) {
      const code = bookingNormalizeCode_(table.rows[i][codeCol]);
      return jsonResponse_(code ? { status: "ok", code: code } : { status: "no-code" });
    }
  }
  return jsonResponse_({ status: "no-code" });
}

// ---------------------------------------------------------------------------
// Rolling up old logged sets (2026-10-29, Max's request)
// ---------------------------------------------------------------------------
//
// Logged Sets grows every session, and every page reads it. Once a session
// is more than 3 months old, its set-by-set detail is copied to a "Logged
// Sets Archive" tab (nothing is ever lost), and Logged Sets keeps one row per
// client, date, workout and exercise: the best set (highest estimated
// one-rep max, or most reps for bodyweight work). Strength progress, last
// time's weights, personal bests and the calendar all keep working from that
// best set. Runs weekly once Max runs installSetRollup().

const SET_ROLLUP_DAYS = 90;
const LOGGED_SETS_ARCHIVE_NAME = "Logged Sets Archive";
const ROLLUP_NOTE_PREFIX = "Best of ";

/** A Date cell or "2026-09-09…" text -> "2026-09-09", or "". */
function setRollupYmd_(v) {
  if (v instanceof Date && !isNaN(v)) return Utilities.formatDate(v, TIMEZONE, "yyyy-MM-dd");
  const m = String(v || "").match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  return m ? m[1] + "-" + ("0" + m[2]).slice(-2) + "-" + ("0" + m[3]).slice(-2) : "";
}

/** How good a set is: estimated one-rep max (Epley), or reps when there's no weight. */
function setRollupScore_(kg, reps) {
  const w = Number(kg) || 0;
  const r = Number(reps) || 0;
  return w > 0 ? w * (1 + r / 30) : r / 1000;
}

/**
 * The work itself, on a Logged Sets sheet and its archive. Returns a summary.
 * dryRun: count only, change nothing.
 */
function rollUpOldSets_(sheet, archiveFor, today, dryRun) {
  const values = sheet.getDataRange().getValues();
  if (values.length < 2) return { rolledGroups: 0, archivedRows: 0, rowsBefore: 0, rowsAfter: 0 };
  const header = values[0].map(function (h) { return String(h).trim(); });
  const col = {
    client: findColumn_(header, "Client"),
    workout: findColumn_(header, "Workout Name"),
    exercise: findColumn_(header, "Exercise"),
    setNumber: findColumn_(header, "Set Number"),
    weight: findColumn_(header, "Weight (kg)"),
    reps: findColumn_(header, "Reps"),
    date: findColumn_(header, "Date"),
    notes: findColumn_(header, "Notes"),
  };
  if (col.client < 0 || col.exercise < 0 || col.date < 0) throw new Error("Logged Sets needs Client, Exercise and Date columns.");
  const [y, mo, d] = today.split("-").map(Number);
  const cutoff = Utilities.formatDate(new Date(Date.UTC(y, mo - 1, d - SET_ROLLUP_DAYS, 12)), "UTC", "yyyy-MM-dd");

  // Old rows, grouped; everything else stays exactly where it is.
  const groups = {};
  const order = [];
  const keep = [];
  for (let i = 1; i < values.length; i++) {
    const row = values[i];
    const date = setRollupYmd_(row[col.date]);
    if (!date || date >= cutoff) {
      keep.push({ row: row, at: i });
      continue;
    }
    const key = [String(row[col.client]).trim().toLowerCase(), date, col.workout >= 0 ? String(row[col.workout]).trim() : "", String(row[col.exercise]).trim().toLowerCase()].join("|");
    if (!groups[key]) {
      groups[key] = [];
      order.push(key);
    }
    groups[key].push({ row: row, at: i });
  }

  const archived = [];
  let rolledGroups = 0;
  order.forEach(function (key) {
    const g = groups[key];
    if (g.length < 2) {
      keep.push(g[0]); // already one row (or rolled up before): nothing to do
      return;
    }
    let best = g[0];
    g.forEach(function (s) {
      if (setRollupScore_(s.row[col.weight], s.row[col.reps]) > setRollupScore_(best.row[col.weight], best.row[col.reps])) best = s;
    });
    const merged = best.row.slice();
    if (col.setNumber >= 0) merged[col.setNumber] = 1;
    if (col.notes >= 0) {
      const old = String(best.row[col.notes] || "").trim();
      merged[col.notes] = ROLLUP_NOTE_PREFIX + g.length + " sets (rolled up; every set is in " + LOGGED_SETS_ARCHIVE_NAME + ")" + (old ? " · " + old : "");
    }
    keep.push({ row: merged, at: g[0].at });
    g.forEach(function (s) { archived.push(s.row); });
    rolledGroups++;
  });

  const summary = { rolledGroups: rolledGroups, archivedRows: archived.length, rowsBefore: values.length - 1, rowsAfter: keep.length, cutoff: cutoff };
  if (dryRun || !rolledGroups) return summary;

  // 1. Archive first, so the detail is safe before anything is removed.
  const archive = archiveFor(header);
  const start = archive.getLastRow() + 1;
  archive.getRange(start, 1, archived.length, header.length).setValues(archived.map(function (r) { return r.slice(0, header.length); }));
  if (archive.getLastRow() < start + archived.length - 1) throw new Error("The archive didn't save, so Logged Sets was left as it was.");

  // 2. Rewrite Logged Sets in its original order, then clear what's left below.
  keep.sort(function (a, b) { return a.at - b.at; });
  const out = keep.map(function (k) { return k.row.slice(0, header.length); });
  sheet.getRange(2, 1, out.length, header.length).setValues(out);
  const spare = values.length - 1 - out.length;
  if (spare > 0) sheet.getRange(2 + out.length, 1, spare, header.length).clearContent();
  return summary;
}

function setRollupArchiveSheet_(header) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let archive = ss.getSheetByName(LOGGED_SETS_ARCHIVE_NAME);
  if (!archive) {
    archive = ss.insertSheet(LOGGED_SETS_ARCHIVE_NAME);
    archive.getRange(1, 1, 1, header.length).setValues([header]).setFontWeight("bold");
    archive.setFrozenRows(1);
  }
  return archive;
}

/** The weekly job (and safe to run by hand): rolls up sets older than 3 months. */
function rollUpOldSets() {
  if (trainingOnSupabase_()) return supabaseAdmin_("rollUpOldSets"); // the sets live on Supabase now
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(LOGGED_SETS_SHEET_NAME);
    if (!sheet) return "No Logged Sets tab.";
    const today = Utilities.formatDate(new Date(), TIMEZONE, "yyyy-MM-dd");
    const s = rollUpOldSets_(sheet, setRollupArchiveSheet_, today, false);
    const msg = s.rolledGroups
      ? "Rolled up " + s.archivedRows + " sets older than " + s.cutoff + " into " + s.rolledGroups + " best-set rows. Logged Sets went from " + s.rowsBefore + " to " + s.rowsAfter + " rows. Every set is kept in " + LOGGED_SETS_ARCHIVE_NAME + "."
      : "Nothing to roll up yet: no session older than " + s.cutoff + " has more than one set per exercise.";
    Logger.log(msg);
    return msg;
  } finally {
    lock.releaseLock();
  }
}

/** Run from the editor to see what the next roll-up would do. Changes nothing. */
function previewSetRollup() {
  if (trainingOnSupabase_()) return supabaseAdmin_("previewSetRollup");
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(LOGGED_SETS_SHEET_NAME);
  const s = rollUpOldSets_(sheet, setRollupArchiveSheet_, Utilities.formatDate(new Date(), TIMEZONE, "yyyy-MM-dd"), true);
  const msg = "Preview: " + s.archivedRows + " sets older than " + s.cutoff + " would become " + s.rolledGroups + " best-set rows (" + s.rowsBefore + " rows now, " + s.rowsAfter + " after).";
  Logger.log(msg);
  return msg;
}

/** Run ONCE from the Apps Script editor: rolls up old sets every Sunday at about 3am. */
function installSetRollup() {
  ScriptApp.getProjectTriggers()
    .filter(function (t) { return t.getHandlerFunction() === "rollUpOldSets"; })
    .forEach(function (t) { ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger("rollUpOldSets").timeBased().onWeekDay(ScriptApp.WeekDay.SUNDAY).atHour(3).create();
  Logger.log("Old sets will be rolled up every Sunday around 3am.");
  return "Old sets will be rolled up every Sunday around 3am.";
}

/**
 * Lays out a spreadsheet's tabs: the ones Max reads on the left in MaxFit red,
 * the ones only the app reads on the right in grey, anything else (his own
 * tabs) in between, untouched. Order and colour never change how anything
 * works: every tab is found by its name or gid. Names are matched ignoring
 * case; a name that isn't there is skipped.
 */
function arrangeTabs_(ss, yours, app) {
  const sheets = ss.getSheets();
  const byName = {};
  sheets.forEach(function (s) { byName[s.getName().toLowerCase()] = s; });
  const pick = function (names) { return names.map(function (n) { return byName[n.toLowerCase()]; }).filter(Boolean); };
  const first = pick(yours);
  const last = pick(app);
  const placed = first.concat(last);
  const middle = sheets.filter(function (s) { return placed.indexOf(s) < 0; });
  const order = first.concat(middle, last);
  order.forEach(function (s, i) {
    ss.setActiveSheet(s);
    ss.moveActiveSheet(i + 1);
  });
  first.forEach(function (s) { s.setTabColor("#E00000"); });
  last.forEach(function (s) { s.setTabColor("#555555"); });
  if (order.length) ss.setActiveSheet(order[0]);
  return order.map(function (s) { return s.getName(); });
}

/**
 * Run from the editor (2026-10-31): tidies the CRM's and the MaxFit Bookings
 * sheet's tabs. In the CRM, what Max checks goes left in red and what only the
 * app reads goes right in grey. Every Bookings tab is one he uses, so they're
 * all red, most-checked first. Safe to run again.
 */
function arrangeSheetTabs() {
  const crm = arrangeTabs_(SpreadsheetApp.getActiveSpreadsheet(),
    ["Client cards", "Sessions Remaining", "Leads", "Attendance Log", "Client Details", "Instructions"],
    ["Exercises", "Workout Exercises", "Logged Sets", LOGGED_SETS_ARCHIVE_NAME, "Grocery Items", "Refferals"]);
  const book = bookingBook_();
  const bookings = book ? arrangeTabs_(book,
    ["Upcoming", "Bookings", "Clients", "Availability", "Time Off", "Prices", "Payments", "Settings"], []) : [];
  Logger.log("CRM: " + crm.join(", ") + "\nBookings: " + bookings.join(", "));
  return { crm: crm, bookings: bookings };
}

// =============================================================================
// Mix it up (2026-11-09): surprise HIIT sessions the client shuffles on the
// Train tab. Max's workouts live in a "Mix It Up" tab of this sheet, one row
// per exercise, so he can edit or add workouts without a coder. The page
// (workout/mixitup.js) reads the tab, shuffles one workout and plays it;
// nothing here runs per client, only seedMixItUp() (one time, safe to re-run).
// =============================================================================

const MIX_IT_UP_SHEET_NAME = "Mix It Up";
const MIX_IT_UP_HEADER_ = [
  "On", "Workout", "Style", "Equipment", "Minutes", "Block Order", "Block Type", "Block Name",
  "Rounds", "Work Seconds", "Rest Seconds", "Rest Between Rounds", "Block Minutes",
  "Exercise Order", "Exercise", "Easier", "Target Reps", "Combos",
];

// A move is [exercise ("A / B / C" = one is picked each shuffle), easier option, target reps].
function mixBlock_(type, name, o, moves) {
  return Object.assign({ type, name, moves: moves || [] }, o || {});
}
function mixWarmup_(name, moves) {
  return mixBlock_("Warm-up", name, { rounds: 1, work: 45, rest: 0 }, moves.map((m) => [m]));
}
function mixIntervals_(name, rounds, work, rest, between, moves) {
  return mixBlock_("Intervals", name, { rounds, work, rest, between: between || "" }, moves);
}
function mixRounds_(name, rounds, work, rest, exercise, combos) {
  return mixBlock_("Rounds", name, { rounds, work, rest, combos: combos || "" }, [[exercise]]);
}
function mixTimed_(type, name, minutes, moves) {
  return mixBlock_(type, name, { minutes }, moves);
}

function mixBoxingWarmup_() {
  return mixWarmup_("Warm-up", ["March on the spot", "Arm circles", "Bodyweight squats", "Torso twists", "Light shadow boxing"]);
}
function mixBootcampWarmup_() {
  return mixWarmup_("Warm-up", ["March on the spot", "Arm circles", "Bodyweight squats", "Hip hinges", "Step jacks"]);
}
function mixCooldown_() {
  return mixBlock_("Cool-down", "Cool-down", { rounds: 1, work: 45, rest: 0 }, [["Chest stretch"], ["Hamstring stretch"], ["Quad stretch"], ["Slow deep breathing"]]);
}

// Max's starting 14. Every workout starts with the matching warm-up and ends with the cool-down.
function mixItUpWorkouts_() {
  const box = mixBoxingWarmup_, boot = mixBootcampWarmup_, cool = mixCooldown_;
  const pushups = ["Push-ups / Incline push-ups", "Wall push-ups"];
  return [
    { name: "Bag Basics", style: "Boxing", equipment: "Bag", minutes: 30, blocks: [
      box(),
      mixRounds_("Bag rounds", 5, 120, 60, "Heavy Bag"),
      mixIntervals_("Finisher", 2, 40, 20, "", [["Glute bridge"], ["Dead bug"], ["Bird dog"]]),
      cool() ] },
    { name: "Fight Night", style: "Boxing", equipment: "Bag", minutes: 30, blocks: [
      box(),
      mixIntervals_("Bag circuit", 3, 60, 15, 60, [
        ["Bag: fast L-Rs"], ["Bodyweight squat / Goblet squat"], ["Bag: hooks"],
        ["Mountain climbers / Plank knee-ins", "Standing knee drives"], ["Bag: uppercuts"], pushups ]),
      cool() ] },
    { name: "Shadow & Burn", style: "Boxing", equipment: "None", minutes: 25, blocks: [
      box(),
      mixRounds_("Shadow rounds", 4, 120, 60, "Shadow Boxing"),
      mixIntervals_("Burn", 3, 40, 20, "", [
        ["Squat to punch"], ["Skater steps", "Side steps"], ["Sit-up punches", "Seated punches"], ["Plank shoulder taps", "Wall plank taps"] ]),
      cool() ] },
    { name: "Speed & Power", style: "Boxing", equipment: "Bag", minutes: 30, blocks: [
      box(),
      mixIntervals_("Bag speed and power", 4, 30, 30, "", [["Bag: speed punches"], ["Bag: power hooks and uppercuts"]]),
      mixTimed_("AMRAP", "Core AMRAP", 6, [["Russian twists", "", "10"], ["Crunch punches", "Seated knee tucks", "10"], ["Plank", "", "20s"]]),
      cool() ] },
    { name: "Footwork & Core", style: "Boxing", equipment: "Bag", minutes: 30, blocks: [
      box(),
      mixIntervals_("Skipping", 3, 120, 60, "", [["Skipping", "Step jacks"]]),
      mixRounds_("Bag rounds", 3, 120, 60, "Heavy Bag", "LR, pivot | LRUR, step back | Freestyle"),
      mixIntervals_("Core", 2, 40, 20, "", [["Dead bug"], ["Bicycle crunch", "Heel taps"], ["Plank"]]),
      cool() ] },
    { name: "Twelve Rounds", style: "Boxing", equipment: "Bag", minutes: 35, blocks: [
      box(),
      mixRounds_("Bag rounds", 12, 60, 30, "Heavy Bag"),
      cool() ] },
    { name: "Full Body Tabata", style: "Bootcamp", equipment: "None", minutes: 25, blocks: [
      boot(),
      mixIntervals_("Tabata: squats", 6, 20, 10, "", [["Bodyweight squat"]]),
      mixIntervals_("Tabata: push-ups", 6, 20, 10, "", [pushups]),
      mixIntervals_("Tabata: lunges", 6, 20, 10, "", [["Reverse lunge", "Step-back with chair support"]]),
      mixIntervals_("Tabata: climbers", 6, 20, 10, "", [["Mountain climbers", "Standing knee drives"]]),
      cool() ] },
    { name: "Dumbbell EMOM", style: "Bootcamp", equipment: "Dumbbells", minutes: 25, blocks: [
      boot(),
      mixTimed_("EMOM", "EMOM", 20, [
        ["Goblet squats", "", "10"], ["Bent-over dumbbell rows", "", "10"],
        ["Dumbbell push press / Dumbbell shoulder press", "", "8"], ["Reverse lunges", "Sit-to-stands", "10"] ]),
      cool() ] },
    { name: "Kettlebell Circuit", style: "Bootcamp", equipment: "Kettlebell", minutes: 30, blocks: [
      boot(),
      mixIntervals_("Kettlebell circuit", 3, 40, 20, 60, [
        ["Kettlebell swing", "Kettlebell deadlift"], ["Goblet squat"], ["Kettlebell halo"],
        ["Suitcase march / Farmer carry march"], ["Kettlebell floor press"] ]),
      cool() ] },
    { name: "Engine Builder", style: "Bootcamp", equipment: "Machine", minutes: 30, blocks: [
      boot(),
      mixIntervals_("Engine", 6, 60, 60, "", [["Bike / Rowing Machine / Ski erg"]]),
      mixIntervals_("Finisher", 2, 40, 20, "", [["Bodyweight squat"], pushups, ["Plank"]]),
      cool() ] },
    { name: "Bootcamp Stations", style: "Bootcamp", equipment: "Dumbbells", minutes: 35, blocks: [
      boot(),
      mixIntervals_("Stations", 3, 45, 15, 60, [
        ["Box step-ups / Step-ups"], ["Dumbbell thrusters", "Dumbbell squat"], ["Plank shoulder taps", "Wall plank taps"],
        ["Med ball slams / Dumbbell woodchops"], ["Battle Ropes", "Band pull-aparts"], ["Skater steps", "Side steps"] ]),
      cool() ] },
    { name: "The Big AMRAP", style: "Bootcamp", equipment: "Dumbbells, Machine", minutes: 30, blocks: [
      boot(),
      mixTimed_("AMRAP", "The Big AMRAP", 15, [
        ["Bodyweight squats", "", "10"], ["Push-ups", "Incline push-ups", "8"],
        ["Dumbbell snatch", "Dumbbell high pulls", "6 each side"], ["Rowing Machine / March on the spot", "", "200 m / 30s"] ]),
      mixIntervals_("Core finisher", 2, 30, 15, "", [["Dead bug"], ["Glute bridge"], ["Side plank left"], ["Side plank right"]]),
      cool() ] },
    { name: "Legs & Lungs", style: "Bootcamp", equipment: "Dumbbells, Machine", minutes: 30, blocks: [
      boot(),
      mixIntervals_("Legs", 4, 40, 20, "", [["Goblet squat"], ["Reverse lunge"], ["Lateral lunge"], ["Calf raises"]]),
      mixIntervals_("Lungs", 4, 30, 30, "", [["Bike sprint / Fast feet", "Brisk march"]]),
      cool() ] },
    { name: "Upper Body Blast", style: "Bootcamp", equipment: "Dumbbells", minutes: 30, blocks: [
      boot(),
      mixTimed_("EMOM", "EMOM", 16, [
        ["Dumbbell rows", "", "10"], ["Push-ups / Incline push-ups", "Wall push-ups", "10"],
        ["Dumbbell curl to press", "", "10"], ["Band pull-aparts", "", "15"] ]),
      mixIntervals_("Finisher", 2, 30, 15, "", [["Shadow boxing speed punches"], ["Plank"]]),
      cool() ] },
  ];
}

/** One sheet row per exercise, in the tab's column order (MIX_IT_UP_HEADER_). */
function mixItUpRows_(w) {
  const rows = [];
  w.blocks.forEach((b, bi) => {
    b.moves.forEach((m, mi) => {
      rows.push([
        "Y", w.name, w.style, w.equipment, w.minutes, bi + 1, b.type, b.name,
        b.rounds || "", b.work || "", b.rest === undefined ? "" : b.rest, b.between || "",
        mi === 0 && b.minutes ? b.minutes : "", mi + 1, m[0], m[1] || "", m[2] || "", b.combos || "",
      ]);
    });
  });
  return rows;
}

/**
 * One-time (safe to re-run): creates the Mix It Up tab and adds Max's 14
 * starting workouts. A workout name already on the tab is left completely
 * alone (never overwritten, never duplicated), so Max's edits survive. Also
 * runs seedExerciseMuscleData() so every exercise the workouts use is on the
 * Exercises tab with muscles (that's what puts a finished interval on the
 * muscle map). Changes nothing else.
 */
function seedMixItUp() {
  const sheet = getOrCreateSheetByName_(MIX_IT_UP_SHEET_NAME, MIX_IT_UP_HEADER_);
  const lastRow = sheet.getLastRow();
  const header = sheet.getRange(1, 1, 1, Math.max(sheet.getLastColumn(), 1)).getDisplayValues()[0];
  const wCol = findColumn_(header, "Workout");
  const existing = new Set();
  if (lastRow >= 2 && wCol >= 0) {
    sheet.getRange(2, wCol + 1, lastRow - 1, 1).getDisplayValues().forEach((r) => {
      const n = String(r[0] || "").trim().toLowerCase();
      if (n) existing.add(n);
    });
  }
  let added = 0;
  const out = [];
  mixItUpWorkouts_().forEach((w) => {
    if (existing.has(w.name.toLowerCase())) return;
    // Rows follow the tab's own header order, so a column Max has moved still gets the right value.
    mixItUpRows_(w).forEach((r) => {
      const row = new Array(header.length).fill("");
      MIX_IT_UP_HEADER_.forEach((h, i) => {
        const c = findColumn_(header, h);
        if (c >= 0) row[c] = r[i];
      });
      out.push(row);
    });
    added++;
  });
  if (out.length) sheet.getRange(sheet.getLastRow() + 1, 1, out.length, header.length).setValues(out);
  seedExerciseMuscleData();
  Logger.log("Mix It Up: added " + added + " workout(s); " + (mixItUpWorkouts_().length - added) + " already there.");
}

// ---------------------------------------------------------------------------
// Supabase, stage 1: training (2026-12-20). See supabase/README.md.
//
// The training tabs (Exercises, Workout Exercises, Logged Sets and its
// archive, Gyms, Mix It Up, and since 2026-12-22 Week Choices) move to the "maxfit" schema of the BinBright
// Supabase project, where the maxfit-api Edge Function runs this same file.
// Two Script Properties (Project Settings > Script Properties):
//   MAXFIT_SUPABASE_URL           https://<project-ref>.supabase.co/functions/v1/maxfit-api
//   (no secret: Supabase checks each admin call by asking this web app, see supabaseAdmin_)
//   MAXFIT_TRAINING_ON_SUPABASE   "yes" once the copy is done: training actions and the
//                                 weekly roll-up then go to Supabase, not these tabs
// Inside the Edge Function none of these are set, so it does the work itself.
// ---------------------------------------------------------------------------

const SUPABASE_TRAINING_ACTIONS_ = ["assignWorkout", "addExercise", "setProgramWeek", "reorderWorkouts", "deleteWorkout", "saveWorkoutSession", "addGym", "setWeekChoice"];
const SUPABASE_TRAINING_TABS_ = [EXERCISES_SHEET_NAME, WORKOUT_EXERCISES_SHEET_NAME, LOGGED_SETS_SHEET_NAME, "Logged Sets Archive", GYMS_SHEET_NAME, "Mix It Up", WEEK_CHOICES_SHEET_NAME];

function trainingOnSupabase_() {
  const props = PropertiesService.getScriptProperties();
  return String(props.getProperty("MAXFIT_TRAINING_ON_SUPABASE") || "").trim().toLowerCase() === "yes" && !!props.getProperty("MAXFIT_SUPABASE_URL");
}

function supabaseUrl_() {
  const url = String(PropertiesService.getScriptProperties().getProperty("MAXFIT_SUPABASE_URL") || "").trim();
  if (!/^https:\/\/[a-z0-9-]+\.supabase\.co\/functions\/v1\/maxfit-api$/.test(url)) {
    throw new Error("Set the MAXFIT_SUPABASE_URL script property to https://<project-ref>.supabase.co/functions/v1/maxfit-api first.");
  }
  return url;
}

/** Posts to the maxfit-api Edge Function and returns its reply text. */
function supabasePost_(payload) {
  const res = UrlFetchApp.fetch(supabaseUrl_(), {
    method: "post",
    contentType: "text/plain",
    payload: JSON.stringify(payload),
    muteHttpExceptions: true,
  });
  if (res.getResponseCode() !== 200) {
    return JSON.stringify({ status: "error", message: "Couldn't reach the MaxFit server. Try again." });
  }
  return res.getContentText();
}

function supabaseAdmin_(action, extra) {
  const props = PropertiesService.getScriptProperties();
  // No shared secret to type anywhere (2026-12-30): each admin call carries a one-time code that Supabase checks by
  // asking this web app (doGet ?supabaseNonce=...) whether it really issued it. MAXFIT_IMPORT_SECRET still works if set.
  const nonce = Utilities.getUuid();
  CacheService.getScriptCache().put("sbnonce:" + nonce, action, 600);
  const body = Object.assign({ action: action, nonce: nonce }, extra || {});
  const secret = String(props.getProperty("MAXFIT_IMPORT_SECRET") || "");
  if (secret.length >= 16) body.secret = secret;
  // The coach PIN lives here; Supabase keeps a copy so the coach pages' PIN keeps working there (synced on every admin call).
  const pin = String(props.getProperty("STAFF_PIN") || "");
  if (pin) body.staffPin = pin;
  const reply = JSON.parse(supabasePost_(body));
  if (reply.status !== "success") throw new Error("Supabase said: " + (reply.message || reply.status));
  if (reply.message) Logger.log(reply.message);
  return reply.message || reply;
}

/** Supabase's check that an admin call came from this script: true once per code, within 10 minutes. */
function supabaseNonceReply_(nonce, action) {
  const key = "sbnonce:" + String(nonce || "");
  if (!/^[0-9a-f-]{36}$/i.test(String(nonce || ""))) return { ok: false };
  const cache = CacheService.getScriptCache();
  const issued = cache.get(key);
  if (!issued || issued !== String(action || "")) return { ok: false };
  cache.remove(key);
  return { ok: true, action: issued };
}

/**
 * Run by hand from the editor (pick it in the toolbar, then Run): copies every
 * training tab to Supabase, replacing what's there. Safe to run again; the
 * last run wins. Run it right before setting MAXFIT_TRAINING_ON_SUPABASE to
 * "yes", so nothing logged in between is left behind. Changes nothing here.
 */
function copyTrainingToSupabase() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const enc = function (v) { return v instanceof Date ? { $d: v.getTime() } : v; };
  const tabs = [];
  SUPABASE_TRAINING_TABS_.forEach(function (name) {
    const sheet = ss.getSheetByName(name);
    if (!sheet || sheet.getLastRow() < 1) return; // a tab that isn't here yet isn't copied; Supabase makes it when it's first needed
    const values = sheet.getRange(1, 1, sheet.getLastRow(), Math.max(1, sheet.getLastColumn())).getValues();
    tabs.push({ name: name, headers: values[0].map(String), rows: values.slice(1).map(function (r) { return r.map(enc); }) });
  });
  const reply = supabaseAdmin_("importTabs", { tabs: tabs });
  const counts = reply.counts || {};
  const msg = "Copied to Supabase: " + Object.keys(counts).map(function (k) { return k + " " + counts[k] + " rows"; }).join(", ") + ".";
  Logger.log(msg);
  return msg;
}

// ---------------------------------------------------------------------------
// Phone notifications (2026-12-25, Max: "MaxFit gives no notifications ... make MaxFit also give notifications").
//
// The phones and the push key live in the Fuel (Macros) project, which already sends Fuel reminders. So this
// script never sends a push itself: it adds a row to the "Push Outbox" tab of the private Macros sheet (the one
// MACRO_SHEET_ID points at, already used for Fuel links), and the Fuel script's 5-minute reminder trigger sends it.
// Only ever appends rows; never fails what it's attached to (no Macros sheet = nothing is queued).
//
// To Max (slug maxfrench): new bookings and cancellations by clients, new sign-ups and leads, payments, and the
// morning list of today's sessions. To clients: "You're booked", on the day of a session a morning heads-up and a
// "ready to start?" at its start time (2026-12-27, Max), and "1 session left". Client ones only go once Max has turned
// client notifications on in the Fuel script; each client can switch any off.
//
// The morning list and the day's session reminders come from queueDailyNotices(), on a daily trigger:
// run installNotificationTrigger() once from the editor.
// ---------------------------------------------------------------------------

const PUSH_OUTBOX_TAB_ = "Push Outbox";
const PUSH_OUTBOX_HEADER_ = ["id", "key", "to", "kind", "title", "body", "url", "send_at", "expires_at", "created_at", "sent_at", "result"];
const PUSH_COACH_SLUG_ = "maxfrench";
const PUSH_COACH_URL_ = "https://maxfit.now/card/";
const PUSH_MORNING_AT_ = "05:00"; // when the morning list arrives
const PUSH_DAY_AT_MIN_ = 7 * 60; // a client's "session later today" heads-up: 7am...
const PUSH_DAY_EARLIEST_MIN_ = 5 * 60; // ...or an hour before an early session, never before 5am
const PUSH_WORKOUT_URL_ = "https://maxfit.now/workout/";

/** Adds notices to the Fuel script's outbox. items: [{ key, to, kind, title, body, url, send_at?, expires_at? }]. Returns how many were queued; never throws. */
function pushQueue_(items) {
  try {
    if (!items || !items.length) return 0;
    if (bookingSheetOverride_) return 0; // bookingSelfTest's pretend bookings never reach a real phone
    const book = macroBook_();
    if (!book) return 0;
    let sheet = book.getSheetByName(PUSH_OUTBOX_TAB_);
    if (!sheet) {
      sheet = book.insertSheet(PUSH_OUTBOX_TAB_);
      sheet.getRange(1, 1, 1, PUSH_OUTBOX_HEADER_.length).setValues([PUSH_OUTBOX_HEADER_]);
    }
    const header = sheet.getRange(1, 1, 1, Math.max(1, sheet.getLastColumn())).getValues()[0].map(function (h) { return String(h).trim(); });
    const stamp = bookingNow_().stamp;
    const rows = items.map(function (it) {
      const full = {
        id: "N" + Utilities.getUuid().replace(/-/g, "").slice(0, 10).toUpperCase(),
        key: String(it.key || ""),
        to: String(it.to || "").toLowerCase(),
        kind: String(it.kind || ""),
        title: String(it.title || "").slice(0, 80),
        body: String(it.body || "").slice(0, 200),
        url: String(it.url || ""),
        send_at: String(it.send_at || stamp),
        expires_at: String(it.expires_at || ""),
        created_at: stamp,
        sent_at: "",
        result: "",
      };
      return header.map(function (h) { return full[h] === undefined ? "" : full[h]; });
    });
    const target = sheet.getRange(sheet.getLastRow() + 1, 1, rows.length, header.length);
    target.setNumberFormat("@");
    target.setValues(rows);
    return rows.length;
  } catch (err) {
    Logger.log("Couldn't queue a phone notification: " + err);
    return 0;
  }
}

function pushToMax_(kind, key, title, body, url) {
  return pushQueue_([{ key: key, to: PUSH_COACH_SLUG_, kind: kind, title: title, body: body, url: url || PUSH_COACH_URL_ + "coach-home.html" }]);
}

function pushDateKeyPlus_(dateKey, days) {
  return Utilities.formatDate(new Date(bookingKeyToUtc_(dateKey) + days * 86400000 + 12 * 3600000), "UTC", "yyyy-MM-dd");
}

/** When the "session later today" heads-up goes: 7am, or an hour before a session that starts before 8am (not before 5am). */
function pushDayMinutes_(startMin) {
  return startMin >= PUSH_DAY_AT_MIN_ + 60 ? PUSH_DAY_AT_MIN_ : Math.max(PUSH_DAY_EARLIEST_MIN_, startMin - 60);
}

/**
 * The two reminders a client gets on the day of a booked session (Max, 2026-12-27): a heads-up in the morning ("Hey! You
 * have a session with Max later at 6:00 PM") and one at the start time ("Ready to start your workout? Tap me and log it!").
 * Returns [] once the session has started; the heads-up is left out when it's within 30 minutes of the start.
 */
function pushSessionReminders_(b, nowStamp) {
  const start = b.date + " " + bookingFormatMinutes_(b.startMin);
  if (start <= nowStamp) return [];
  const out = [];
  const dayAt = b.date + " " + bookingFormatMinutes_(pushDayMinutes_(b.startMin));
  const nowMin = nowStamp.slice(0, 10) === b.date ? bookingParseTime_(nowStamp.slice(11, 16)) : -1;
  const headsUpAt = dayAt > nowStamp ? dayAt : nowMin >= 0 && b.startMin - nowMin > 30 ? nowStamp : "";
  const withWho = "with Max" + (b.type === "duo" && b.partner ? " and " + b.partner : "");
  if (headsUpAt) {
    out.push({
      key: "session:" + b.id,
      to: b.slug,
      kind: "session",
      title: "Session today",
      body: "Hey! You have a session " + withWho + " later at " + bookingClock12_(b.startMin) + (b.location ? " at " + b.location : "") + ".",
      url: bookingPageUrl_(b.slug),
      send_at: headsUpAt,
      expires_at: start,
    });
  }
  out.push({
    key: "start:" + b.id,
    to: b.slug,
    kind: "start",
    title: "Session time",
    body: "Ready to start your workout? Tap me and log it!",
    url: PUSH_WORKOUT_URL_ + "?id=" + encodeURIComponent(b.slug),
    send_at: start,
    expires_at: b.date + " " + bookingFormatMinutes_(Math.min(b.startMin + 45, 23 * 60 + 59)),
  });
  return out;
}

/** After a booking is saved: Max hears when a client picked a day and time themselves; the client gets "You're booked". */
function pushBookingMade_(ctx, b) {
  try {
    const now = bookingNow_();
    const when = bookingLabel_(b.date, b.startMin);
    const slug = String(ctx.member.slug).toLowerCase();
    const items = [{
      key: "booked:" + b.id,
      to: slug,
      kind: "booked",
      title: "You're booked",
      body: when + " with Max" + (b.location ? " at " + b.location : "") + ".",
      url: bookingPageUrl_(slug),
    }];
    if (!ctx.isStaff) {
      items.push({
        key: "booking:" + b.id,
        to: PUSH_COACH_SLUG_,
        kind: "booking",
        title: "New booking: " + ctx.member.name,
        body: when + (b.duo ? ", duo with " + b.partner : ", 1-on-1") + (b.location ? " at " + b.location : "") + ".",
        url: PUSH_COACH_URL_ + "coach-home.html",
      });
    }
    // Today's sessions are queued by the early-morning run; one booked for today after it gets its reminders here.
    if (b.date === now.dateKey) {
      pushSessionReminders_({ id: b.id, slug: slug, date: b.date, startMin: b.startMin, location: b.location, type: b.duo ? "duo" : "one-on-one", partner: b.partner }, now.stamp).forEach(function (r) { items.push(r); });
    }
    pushQueue_(items);
  } catch (err) {
    Logger.log("Booking notification failed: " + err);
  }
}

/** After a client cancels: Max hears, and any reminder already queued for that session is called off. */
function pushBookingCancelled_(member, target) {
  try {
    pushQueue_([
      {
        key: "cancel:" + target.id,
        to: PUSH_COACH_SLUG_,
        kind: "booking",
        title: "Cancelled: " + member.name,
        body: "Was " + bookingLabel_(target.date, target.startMin) + ". That time is open again.",
        url: PUSH_COACH_URL_ + "coach-home.html",
      },
      { key: "session:" + target.id, to: String(member.slug).toLowerCase(), kind: "void" },
      { key: "start:" + target.id, to: String(member.slug).toLowerCase(), kind: "void" },
      { key: "booked:" + target.id, to: String(member.slug).toLowerCase(), kind: "void" },
    ]);
  } catch (err) {
    Logger.log("Cancel notification failed: " + err);
  }
}

/** The day's list for Max (for a date) as one notice, or null when nothing is booked. */
function pushMorningList_(rows, dateKey) {
  const today = rows
    .filter(function (b) { return b.active && b.date === dateKey; })
    .sort(function (a, b) { return a.startMin - b.startMin; });
  if (!today.length) return null;
  const parts = today.map(function (b) {
    return bookingClock12_(b.startMin) + " " + (b.client || b.slug) + (b.type === "duo" && b.partner ? " + " + b.partner : "") + (b.location ? " (" + b.location + ")" : "");
  });
  return {
    key: "morning:" + dateKey,
    to: PUSH_COACH_SLUG_,
    kind: "morning",
    title: "Today: " + today.length + " session" + (today.length === 1 ? "" : "s"),
    body: parts.join(", "),
    url: PUSH_COACH_URL_ + "coach-home.html",
    send_at: dateKey + " " + PUSH_MORNING_AT_,
    expires_at: dateKey + " 12:00",
  };
}

/** Runs early each morning (installNotificationTrigger): queues Max's list for today and clients' reminders for today's sessions. Safe to run by hand: nothing goes twice. */
function queueDailyNotices() {
  const ss = bookingBook_();
  if (!ss || !ss.getSheetByName(BOOKING_TABS.bookings)) return "No booking sheet, so nothing to queue.";
  const now = bookingNow_();
  const rows = bookingRows_(ss);
  const items = [];
  const morning = pushMorningList_(rows, now.dateKey);
  if (morning) items.push(morning);
  rows.filter(function (b) { return b.active && b.date === now.dateKey && b.slug; }).forEach(function (b) {
    pushSessionReminders_(b, now.stamp).forEach(function (r) { items.push(r); });
  });
  const queued = pushQueue_(items);
  return "Queued " + queued + " notification" + (queued === 1 ? "" : "s") + (macroBook_() ? "." : " (MACRO_SHEET_ID isn't set, so none could be).");
}

/** Run ONCE from the editor: queues the morning list and the day's session reminders every day between 4 and 5am. */
function installNotificationTrigger() {
  ScriptApp.getProjectTriggers()
    .filter(function (t) { return t.getHandlerFunction() === "queueDailyNotices"; })
    .forEach(function (t) { ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger("queueDailyNotices").timeBased().everyDays(1).atHour(4).inTimezone(TIMEZONE).create();
  return "The morning list and session reminders will be queued every day at about 4am.";
}

/** Run from the editor to check the wiring: sends Max one test notification through the Fuel script (within 5 minutes). */
function testPhoneNotification() {
  const n = pushToMax_("booking", "test:" + bookingNow_().stamp, "Test from the CRM", "If this reached your phone, booking notifications will too.", PUSH_COACH_URL_ + "coach-home.html");
  return n ? "Queued. It should reach your phone within 5 minutes (not between 9pm and 5am)." : "Couldn't queue it: MACRO_SHEET_ID isn't set in this project's Script Properties, or the Macros sheet can't be opened.";
}

// ---------------------------------------------------------------------------
// Supabase, stage 2: a fast copy of Sessions Remaining (2026-12-30, Max chose "Keep the sheet").
// The Sheet is still the record and where Max edits; the copy is what card/sheet.js fetchSheet()
// reads, with Google as the fallback. Pushed after the actions above, on any edit (installable
// onChange trigger) and every 5 minutes (catches Fuel's punches and Stripe credits); unchanged data
// is re-sent at most every 30 minutes so Supabase can tell a live copy from a stuck one.
// The Email column is left out (no page reads it). Needs only MAXFIT_SUPABASE_URL.
// ---------------------------------------------------------------------------

const CLIENT_MIRROR_TAB_ = "Sessions Remaining";
const CLIENT_MIRROR_SKIP_ = ["email"];

function clientsMirrorTable_() {
  const sheet = getSheetByGid_(SESSIONS_SHEET_GID);
  const lastRow = sheet.getLastRow(), lastCol = sheet.getLastColumn();
  if (lastRow < 1 || lastCol < 1) return null;
  const values = sheet.getRange(1, 1, lastRow, lastCol).getDisplayValues();
  const keep = values[0].map(function (h, i) { return CLIENT_MIRROR_SKIP_.indexOf(String(h).trim().toLowerCase()) < 0 ? i : -1; }).filter(function (i) { return i >= 0; });
  const pick = function (r) { return keep.map(function (i) { return String(r[i] == null ? "" : r[i]); }); };
  return { name: CLIENT_MIRROR_TAB_, headers: pick(values[0]), rows: values.slice(1).map(pick) };
}

/** Sends the copy when it changed, when force is true, or when the last send was 30+ minutes ago. Never throws. */
function pushClientsMirror_(force) {
  try {
    const props = PropertiesService.getScriptProperties();
    if (!props.getProperty("MAXFIT_SUPABASE_URL")) return "MAXFIT_SUPABASE_URL isn't set, so nothing was sent.";
    const table = clientsMirrorTable_();
    if (!table) return "Sessions Remaining is empty.";
    const digest = Utilities.base64Encode(Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, JSON.stringify(table)));
    const lastDigest = props.getProperty("MAXFIT_MIRROR_DIGEST") || "";
    const lastAt = Number(props.getProperty("MAXFIT_MIRROR_AT") || 0);
    if (!force && digest === lastDigest && Date.now() - lastAt < 30 * 60 * 1000) return "No change.";
    supabaseAdmin_("mirrorTabs", { tabs: [table] });
    props.setProperty("MAXFIT_MIRROR_DIGEST", digest);
    props.setProperty("MAXFIT_MIRROR_AT", String(Date.now()));
    return "Sent " + table.rows.length + " rows.";
  } catch (err) {
    Logger.log("Clients copy not sent: " + (err && err.message ? err.message : err));
    return "Not sent: " + (err && err.message ? err.message : err);
  }
}

/** Run by the 5-minute trigger and the onChange trigger. */
function syncClientsMirror() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) return "Busy, will try on the next run.";
  try {
    return pushClientsMirror_(false);
  } finally {
    lock.releaseLock();
  }
}

/** Run once from the editor: sends the copy now and adds the two triggers (safe to run again). */
function installClientsMirror() {
  ScriptApp.getProjectTriggers()
    .filter(function (t) { return t.getHandlerFunction() === "syncClientsMirror"; })
    .forEach(function (t) { ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger("syncClientsMirror").timeBased().everyMinutes(5).create();
  ScriptApp.newTrigger("syncClientsMirror").forSpreadsheet(SpreadsheetApp.getActive()).onChange().create();
  const msg = pushClientsMirror_(true);
  Logger.log(msg);
  return msg;
}
