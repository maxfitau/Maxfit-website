/*
 * MaxFit on Supabase: which Google Sheets tabs live in Postgres, and how
 * each tab's header maps to a column of its table in the "maxfit" schema.
 *
 * Stage 1 (2026-12-20) moves the training tabs. Each tab is one table, one
 * row per sheet row, in the sheet's order (row_no). A column's type says
 * what Sheets would have held there: "num" (a number), "date" (a date cell,
 * which Apps Script reads as a Date at midnight Sydney time), "ts" (a date
 * and time) or "text". A value that doesn't fit its column (text in a
 * number column, a date in a text column, a header nobody listed here) is
 * kept as-is in the row's "extra" JSON, under its header, so nothing the
 * backend writes is ever lost or changed. Keep this file and
 * supabase/migrations/*_maxfit_training.sql in step (supabase/tests checks).
 * `client` names the column that holds the client's slug, for one-client reads.
 */

export const TABS = {
  "Exercises": {
    table: "exercises",
    columns: [
      ["Name", "name", "text"],
      ["Movement", "movement", "text"],
      ["Body Part", "body_part", "text"],
      ["Default Starting Weight (kg)", "default_starting_weight_kg", "num"],
      ["Equipment", "equipment", "text"],
      ["Primary Muscles", "primary_muscles", "text"],
      ["Secondary Muscles", "secondary_muscles", "text"],
      ["Best View", "best_view", "text"],
      ["Aliases", "aliases", "text"],
      ["Muscle Weights", "muscle_weights", "text"],
      ["Hide From Progress", "hide_from_progress", "text"],
    ],
  },
  "Workout Exercises": {
    table: "workout_exercises",
    client: "client",
    columns: [
      ["Client", "client", "text"],
      ["Workout Name", "workout_name", "text"],
      ["Order", "exercise_order", "num"],
      ["Exercise", "exercise", "text"],
      ["Target Sets", "target_sets", "num"],
      ["Target Reps", "target_reps", "text"],
      ["Days", "days", "text"],
      ["Workout Order", "workout_order", "num"],
      ["Exercise Notes", "exercise_notes", "text"],
      ["Workout Notes", "workout_notes", "text"],
      ["Superset", "superset", "text"],
      ["Superset Rest", "superset_rest", "num"],
      ["Block Type", "block_type", "text"],
      ["Work Seconds", "work_seconds", "num"],
      ["Rest Seconds", "rest_seconds", "num"],
      ["Combos", "combos", "text"],
      ["Run By", "run_by", "text"],
      ["Easier Option", "easier_option", "text"],
      ["Drop Sets", "drop_sets", "num"],
      ["Days B", "days_b", "text"],
      ["Week A Start", "week_a_start", "text"],
      // 2026-12-21: an A week's second order, and abs that move for recovery.
      ["Days A2", "days_a2", "text"],
      ["Move Abs", "move_abs", "text"],
    ],
  },
  "Logged Sets": {
    table: "logged_sets",
    client: "client",
    columns: LOGGED_SETS_COLUMNS_(),
  },
  "Logged Sets Archive": {
    table: "logged_sets_archive",
    client: "client",
    columns: LOGGED_SETS_COLUMNS_(),
  },
  "Gyms": {
    table: "gyms",
    columns: [
      ["On", "is_on", "text"],
      ["Gym", "gym", "text"],
      ["Suburb", "suburb", "text"],
      ["Added By", "added_by", "text"],
      ["Added", "added", "date"],
      ["Old Names", "old_names", "text"],
    ],
  },
  // 2026-12-21: "this week is week B" (or "this A week runs order 2"), one row per client per week.
  "Week Choices": {
    table: "week_choices",
    client: "slug",
    columns: [
      ["slug", "slug", "text"],
      ["week_monday", "week_monday", "text"],
      ["week", "week", "text"],
      ["order", "week_order", "num"],
      ["set_at", "set_at", "text"],
    ],
  },
  "Mix It Up": {
    table: "mix_it_up",
    columns: [
      ["On", "is_on", "text"],
      ["Workout", "workout", "text"],
      ["Style", "style", "text"],
      ["Equipment", "equipment", "text"],
      ["Minutes", "minutes", "num"],
      ["Block Order", "block_order", "num"],
      ["Block Type", "block_type", "text"],
      ["Block Name", "block_name", "text"],
      ["Rounds", "rounds", "num"],
      ["Work Seconds", "work_seconds", "num"],
      ["Rest Seconds", "rest_seconds", "num"],
      ["Rest Between Rounds", "rest_between_rounds", "num"],
      ["Block Minutes", "block_minutes", "num"],
      ["Exercise Order", "exercise_order", "num"],
      ["Exercise", "exercise", "text"],
      ["Easier", "easier", "text"],
      ["Target Reps", "target_reps", "text"],
      ["Combos", "combos", "text"],
    ],
  },
};

function LOGGED_SETS_COLUMNS_() {
  return [
    ["Client", "client", "text"],
    ["Workout Name", "workout_name", "text"],
    ["Exercise", "exercise", "text"],
    ["Set Number", "set_number", "num"],
    ["Weight (kg)", "weight_kg", "num"],
    ["Reps", "reps", "num"],
    ["Date", "date", "date"],
    ["Timestamp", "logged_at", "ts"],
    ["Notes", "notes", "text"],
    ["Duration (s)", "duration_s", "num"],
    ["Type", "type", "text"],
    ["Distance (km)", "distance_km", "num"],
    ["Gym", "gym", "text"],
  ];
}

/** The tabs the backend may read or write in stage 1, in the order they load. */
export const TAB_NAMES = Object.keys(TABS);

/** The POST actions answered from Supabase in stage 1. Everything else still goes to Apps Script. */
export const TRAINING_ACTIONS = [
  "assignWorkout", "addExercise", "setProgramWeek", "reorderWorkouts", "deleteWorkout", "saveWorkoutSession", "addGym", "setWeekChoice",
];

/** Header lookup the way Code.gs's findColumn_ does it: trimmed, case-insensitive. */
export function headerKey(h) {
  return String(h == null ? "" : h).trim().toLowerCase();
}
