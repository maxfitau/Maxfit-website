# MaxFit on Supabase

MaxFit is moving off Google Sheets into its own `maxfit` schema inside the
**BinBright** Supabase project, in three stages:

1. **Training (this folder, 2026-12-20, updated 2026-12-22):** Exercises,
   Workout Exercises, Logged Sets (and its archive), Gyms, Mix It Up, Week Choices.
2. **Clients and bookings (next):** Sessions Remaining, check-ins, sign-ups,
   leads, bookings, Stripe, booking emails, the calendar.
3. **Fuel (last):** everything in `apps-script/macros/Macros.gs`, including the AI.

Until a stage moves, its part keeps running on Google exactly as before.

## How stage 1 works

- **Tables:** `migrations/20261220000000_maxfit_training.sql` makes one table
  per training tab in the `maxfit` schema, in the sheet's row order, with real
  columns (numbers, dates, text). Anything that doesn't fit a column is kept
  exactly in that row's `extra` JSON, so nothing is ever lost.
- **Who can get in:** nobody through Supabase's public API. BinBright's
  visitors and users (`anon`, `authenticated`) have no access to the schema,
  and row level security is on with no policies. Only the `maxfit-api` Edge
  Function reaches the tables, over its own database connection.
- **The Edge Function** (`functions/maxfit-api`) runs the **same
  `apps-script/Code.gs`** on a pretend spreadsheet (`demo/gas-fake.js`) that
  it loads from Postgres and saves back, so every training action behaves
  exactly as it did on Apps Script, minus the wait. `build-gas.mjs` bundles
  those two files into `gas.generated.js`.
- **The pages** read the training tabs from the function (the same CSV the
  sheet export gave) and post the training actions to it. That switch is the
  `MAXFIT_API_URL` line in `card/sheet.js`. Until it holds the real project URL,
  every page keeps using Google.
- **Apps Script** keeps everything else. With `MAXFIT_TRAINING_ON_SUPABASE` set
  to `yes`, it passes any training action it still receives (an old copy of a
  page) on to Supabase, and the weekly roll-up of old sets runs there too.
  Fuel reads training data from Supabase once its `MAXFIT_SUPABASE_URL` is set.

## Moving stage 1 (about 20 minutes, at a quiet time)

Use the branch **`supabase-stage1-v2`**. It holds everything live on `main`
as of 30 Dec 2026 (phone notifications and session reminders, the A/B week picker, the Fuel days/cardio work with the
scale offer and shoes, the floating bar fix, the BinBright offer) plus stage 1. **Don't use the older
`supabase-stage1-training` branch:** its Code.gs and Macros.gs would undo both.

Do it when nobody is training, because a workout saved between steps 8 and 10
would stay in the sheet. You need the Supabase CLI (`npx supabase`), signed in
with `npx supabase login`, and your BinBright project's **Project URL** and
**Reference ID** (Supabase dashboard > Project Settings > General).

1. **Send Claude the Project URL**, so it goes into `card/sheet.js`
   (`MAXFIT_API_URL`). Or put it there yourself in step 9.
2. **Get the branch:** `git fetch && git checkout supabase-stage1-v2`
3. **Make the tables:** Supabase dashboard > BinBright > **SQL Editor** > New
   query. Paste all of `supabase/migrations/20261220000000_maxfit_training.sql`,
   press **Run**. It should say "Success. No rows returned". BinBright's own
   tables aren't touched. (Safe to run again.)
4. **Make a secret:** in Terminal run `openssl rand -hex 24` and copy what it prints.
5. **Save two secrets on Supabase:** dashboard > **Edge Functions** > **Secrets**:
   - `STAFF_PIN`: your coach PIN, the same as the Apps Script `STAFF_PIN`
   - `MAXFIT_IMPORT_SECRET`: the string from step 4
6. **Deploy the function:** in Terminal, in the repo:
   ```
   node supabase/build-gas.mjs --check
   npx supabase functions deploy maxfit-api --project-ref YOUR_REFERENCE_ID --no-verify-jwt --use-api
   ```
   Then open `https://YOUR_REFERENCE_ID.supabase.co/functions/v1/maxfit-api`
   in a browser. It should say "MaxFit API (Supabase) is running."
7. **Update the CRM Apps Script** (the one inside the CRM sheet: Extensions >
   Apps Script): paste `apps-script/Code.gs` from this branch (**`BACKEND_VERSION
   2026-12-30s`**), Save. Project Settings > Script Properties > add:
   - `MAXFIT_SUPABASE_URL` = `https://YOUR_REFERENCE_ID.supabase.co/functions/v1/maxfit-api`
   - `MAXFIT_IMPORT_SECRET` = the string from step 4

   Then Deploy > Manage deployments > pencil > Version: New version > Deploy.
   Nothing changes for anyone yet.
8. **Copy your data:** in the editor's toolbar pick `copyTrainingToSupabase`,
   press **Run**. The log should say "Copied to Supabase: Exercises … rows, …".
   You can run it again; the last copy wins.
9. **Switch the site:** with the Project URL in `card/sheet.js`, merge this
   branch into `main` and push:
   ```
   git checkout main && git merge supabase-stage1-v2 && git push
   ```
10. **Switch Apps Script:** Script Properties > add
    `MAXFIT_TRAINING_ON_SUPABASE` = `yes`.
11. **Update Fuel** (the MaxFit Macros Apps Script project): paste
    `apps-script/macros/Macros.gs` from this branch (**`MACROS_VERSION
    2026-12-30s`**), Save, add the Script Property `MAXFIT_SUPABASE_URL` (same
    URL as step 7), Deploy > Manage deployments > pencil > New version > Deploy.
    `MacrosCore.gs` is unchanged from what's live (core `20261222a`).
12. **Check:** open your own workout page, save a set, and refresh. In the
    Supabase dashboard > **Table Editor**, pick the `maxfit` schema: the set is
    in `logged_sets`. Picking Week A or B on the Train tab lands in `week_choices`.

**Going back:** set `MAXFIT_TRAINING_ON_SUPABASE` to `no` and revert the
`main` commit. Anything saved on Supabase in between won't be in the sheet.

## After the move

- Edit exercises, gyms, Mix It Up workouts and week choices in Supabase's **Table Editor**
  (schema `maxfit`), not in the sheet: the old tabs are no longer read. Keep
  the header names in `maxfit.tabs` as they are.
- Changed `apps-script/Code.gs`? Run `node supabase/build-gas.mjs`, then deploy
  the function again (step 5) as well as Apps Script.
- The Apps Script setup helpers for these tabs (`seedGyms`, `seedMixItUp`,
  `seedExercises` and the like) still write to the sheet, not to Supabase.

## Tests

Against a throwaway local Postgres (never the real project):

```
cd supabase/tests && npm install
MAXFIT_TEST_DB=postgres://postgres@localhost:5432/postgres node run.mjs
```

They run every training action on the real Code.gs twice, once on the
in-memory demo spreadsheet and once through Postgres, and check every tab ends
up the same; plus the copy from Apps Script, the hand-off switch, `card/sheet.js`
reading through the function, the weekly roll-up and 12 saves at once.
