-- MaxFit on Supabase, stage 1: the training tabs (2026-12-20, Week Choices and two
-- Workout Exercises columns added 2026-12-22).
--
-- Runs inside the BinBright Supabase project, in its own "maxfit" schema,
-- so it never touches BinBright's tables. Paste it all into the SQL editor
-- (Supabase dashboard > SQL Editor > New query) and press Run. Safe to run
-- again: it only creates what isn't there yet.
--
-- Who can read and write: nobody through Supabase's public API. MaxFit
-- doesn't use Supabase logins, so the "anon" and "authenticated" roles (which
-- BinBright's users and visitors get) have no access to this schema at all,
-- and row level security is switched on with no policies as a second lock.
-- Only the maxfit-api Edge Function reaches these tables, over its own
-- direct database connection, and it does the same PIN and link checks the
-- Apps Script backend does today. The schema is NOT added to the API's
-- exposed schemas, and doesn't need to be.

create schema if not exists maxfit;

-- One row per tab: its header row, in the sheet's column order. A tab with no row here
-- doesn't exist yet (the backend creates it the first time it's needed, as it did in Sheets).
create table if not exists maxfit.tabs (
  name text primary key,
  headers jsonb not null default '[]'::jsonb,
  updated_at timestamptz not null default now()
);
alter table maxfit.tabs enable row level security;

-- "Exercises" tab
create table if not exists maxfit.exercises (
  id bigint generated always as identity primary key,
  row_no numeric not null,
  name text,
  movement text,
  body_part text,
  default_starting_weight_kg numeric,
  equipment text,
  primary_muscles text,
  secondary_muscles text,
  best_view text,
  aliases text,
  muscle_weights text,
  hide_from_progress text,
  extra jsonb not null default '{}'::jsonb
);
create index if not exists exercises_row_no on maxfit.exercises (row_no);
alter table maxfit.exercises enable row level security;

-- "Workout Exercises" tab
create table if not exists maxfit.workout_exercises (
  id bigint generated always as identity primary key,
  row_no numeric not null,
  client text,
  workout_name text,
  exercise_order numeric,
  exercise text,
  target_sets numeric,
  target_reps text,
  days text,
  workout_order numeric,
  exercise_notes text,
  workout_notes text,
  superset text,
  superset_rest numeric,
  block_type text,
  work_seconds numeric,
  rest_seconds numeric,
  combos text,
  run_by text,
  easier_option text,
  drop_sets numeric,
  days_b text,
  week_a_start text,
  days_a2 text,
  move_abs text,
  extra jsonb not null default '{}'::jsonb
);
-- Added 2026-12-22 (an A week's second order, abs that move): also for a database made from an older copy of this file.
alter table maxfit.workout_exercises add column if not exists days_a2 text;
alter table maxfit.workout_exercises add column if not exists move_abs text;
create index if not exists workout_exercises_row_no on maxfit.workout_exercises (row_no);
create index if not exists workout_exercises_client on maxfit.workout_exercises (lower(client));
alter table maxfit.workout_exercises enable row level security;

-- "Logged Sets" tab
create table if not exists maxfit.logged_sets (
  id bigint generated always as identity primary key,
  row_no numeric not null,
  client text,
  workout_name text,
  exercise text,
  set_number numeric,
  weight_kg numeric,
  reps numeric,
  date date,
  logged_at timestamptz,
  notes text,
  duration_s numeric,
  type text,
  distance_km numeric,
  gym text,
  extra jsonb not null default '{}'::jsonb
);
create index if not exists logged_sets_row_no on maxfit.logged_sets (row_no);
create index if not exists logged_sets_client on maxfit.logged_sets (lower(client));
alter table maxfit.logged_sets enable row level security;

-- "Logged Sets Archive" tab
create table if not exists maxfit.logged_sets_archive (
  id bigint generated always as identity primary key,
  row_no numeric not null,
  client text,
  workout_name text,
  exercise text,
  set_number numeric,
  weight_kg numeric,
  reps numeric,
  date date,
  logged_at timestamptz,
  notes text,
  duration_s numeric,
  type text,
  distance_km numeric,
  gym text,
  extra jsonb not null default '{}'::jsonb
);
create index if not exists logged_sets_archive_row_no on maxfit.logged_sets_archive (row_no);
create index if not exists logged_sets_archive_client on maxfit.logged_sets_archive (lower(client));
alter table maxfit.logged_sets_archive enable row level security;

-- "Gyms" tab
create table if not exists maxfit.gyms (
  id bigint generated always as identity primary key,
  row_no numeric not null,
  is_on text,
  gym text,
  suburb text,
  added_by text,
  added date,
  old_names text,
  extra jsonb not null default '{}'::jsonb
);
create index if not exists gyms_row_no on maxfit.gyms (row_no);
alter table maxfit.gyms enable row level security;

-- "Week Choices" tab (2026-12-22): this week's A or B (and an A week's order), one row per client per week
create table if not exists maxfit.week_choices (
  id bigint generated always as identity primary key,
  row_no numeric not null,
  slug text,
  week_monday text,
  week text,
  week_order numeric,
  set_at text,
  extra jsonb not null default '{}'::jsonb
);
create index if not exists week_choices_row_no on maxfit.week_choices (row_no);
create index if not exists week_choices_client on maxfit.week_choices (lower(slug));
alter table maxfit.week_choices enable row level security;

-- "Mix It Up" tab
create table if not exists maxfit.mix_it_up (
  id bigint generated always as identity primary key,
  row_no numeric not null,
  is_on text,
  workout text,
  style text,
  equipment text,
  minutes numeric,
  block_order numeric,
  block_type text,
  block_name text,
  rounds numeric,
  work_seconds numeric,
  rest_seconds numeric,
  rest_between_rounds numeric,
  block_minutes numeric,
  exercise_order numeric,
  exercise text,
  easier text,
  target_reps text,
  combos text,
  extra jsonb not null default '{}'::jsonb
);
create index if not exists mix_it_up_row_no on maxfit.mix_it_up (row_no);
alter table maxfit.mix_it_up enable row level security;

-- Lock the schema away from the public API roles (BinBright's visitors and users).
revoke all on schema maxfit from public, anon, authenticated;
revoke all on all tables in schema maxfit from public, anon, authenticated;
revoke all on all sequences in schema maxfit from public, anon, authenticated;
alter default privileges in schema maxfit revoke all on tables from public, anon, authenticated;
alter default privileges in schema maxfit revoke all on sequences from public, anon, authenticated;

-- Settings Apps Script sends over (2026-12-30): the coach PIN, so nobody types a secret into Supabase.
create table if not exists maxfit.settings (
  key text primary key,
  value text not null,
  updated_at timestamptz not null default now()
);
alter table maxfit.settings enable row level security;
revoke all on maxfit.settings from public, anon, authenticated;

-- Stage 2 (2026-12-30): fast copies of Sheets tabs that stay in Google (Max edits them there).
-- Apps Script sends each one whole; the pages read it from here.
create table if not exists maxfit.mirrors (
  name text primary key,
  headers jsonb not null,
  rows jsonb not null,
  updated_at timestamptz not null default now()
);
alter table maxfit.mirrors enable row level security;
revoke all on maxfit.mirrors from public, anon, authenticated;
