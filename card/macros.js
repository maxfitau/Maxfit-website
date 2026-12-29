/*
 * MaxFit membership card — FUEL tab (macro tracker, Phase 1).
 *
 * Draws everything inside #panelFuel plus the bottom sheet (#fuelSheet):
 *   home     — the rings header (day switcher, plan button, protein/
 *              carbs/fat rings, calorie bar), LOG FOOD + Food Q&A, the
 *              four meals, and meal plan/shopping/progress/settings tiles
 *   scan     — Photo (AI), Barcode (Open Food Facts) or Label (AI)
 *   confirm  — editable grams per item, live macros, ADD TO TODAY
 *   edit     — change grams/meal/name, favourite, delete
 *   targets  — the client's own daily targets, with the general ranges
 *              as information (scope of practice, 2026-10-29)
 *   settings — hide calories, Fuel AI plan, disclaimer
 *   snacks   — general snack ideas at standard serves (free, no AI)
 *   fridge   — What can I make? photos of the fridge/cupboard → 3 ideas
 *              that fit what's left today (Gold and Diamond, 2 AI uses)
 *   chat     — Food Q&A: general healthy-eating questions (Diamond only)
 *   note     — the first-open "Before you start" note, saved as accepted
 *   upsell   — Fuel plans: Silver free, Gold $5.99 or Diamond
 *              $9.99 a month (or yearly) via Stripe
 *   progress — weight trend vs goal, calorie target steps, last 14 days
 *              with green days and the nutrition punches (free)
 *
 * Talks to the server only through MacroApi (macros-api.js); maths come
 * from MacroCore (macros-core.js). Photos are shrunk to 1024px JPEG in the
 * browser and never stored. The CARD tab (app.js) is untouched.
 */
(function () {
  const $ = (id) => document.getElementById(id);
  const els = {
    panelCard: $("panelCard"),
    panelFuel: $("panelFuel"),
    sheet: $("fuelSheet"),
    sheetBody: $("fuelSheetBody"),
    toast: $("fuelToast"),
    photoInput: $("fuelPhotoInput"),
    backlogInput: $("fuelBacklogInput"),
    libraryInput: $("fuelLibraryInput"),
  };
  if (!els.panelFuel || !els.sheet) return;

  const MEAL_LABELS = { breakfast: "Breakfast", lunch: "Lunch", dinner: "Dinner", snack: "Snacks" };
  const MEAL_SHORT = { breakfast: "Brekky", lunch: "Lunch", dinner: "Dinner", snack: "Snack" };

  // Every loading moment in FUEL (initial load, AI scans, barcode lookups,
  // suggestions, progress) shares this one spinner markup — swapping it here
  // swaps the animation everywhere at once. All three layers are the SAME
  // flame outline at three sizes, anchored to the same base, so every stage
  // of the build is a complete flame, not a slice of one (see macros.css).
  const FUEL_FLAME_PATH =
    "M12 2 C 9.8 6, 6.5 9.5, 6.5 14 C 6.5 18.5, 8.8 22, 12 22 " +
    "C 15.2 22, 17.5 18.5, 17.5 14 C 17.5 10.5, 15.5 8.5, 14.8 6 " +
    "C 14.5 8, 13.2 9, 12.3 8 C 11.7 7.2, 12 4.5, 12 2 Z";
  const FUEL_FLAME_SVG =
    '<svg class="fuel-flame" viewBox="0 0 24 24" aria-hidden="true">' +
    `<path class="flame__layer flame__layer--1" d="${FUEL_FLAME_PATH}"/>` +
    `<path class="flame__layer flame__layer--2" d="${FUEL_FLAME_PATH}"/>` +
    `<path class="flame__layer flame__layer--3" d="${FUEL_FLAME_PATH}"/>` +
    "</svg>";

  /** Shared markup for every one of Fuel's loading moments (renderLoading, sheetLoading) — the flame, a percentage and a few "what's happening" lines (window.startFakeProgress, app.js). */
  function fuelLoadingHtml_(text) {
    return (
      '<div class="fuel-loading">' +
      `<div class="fuel-spinner">${FUEL_FLAME_SVG}</div>` +
      `<span class="fuel-loading__text">${esc(text)}</span>` +
      '<div class="load-pct" aria-hidden="true"><span class="load-pct__num">0</span><span class="load-pct__sign">%</span></div>' +
      '<p class="load-msg" role="status"></p>' +
      "</div>"
    );
  }

  const state = {
    loaded: false,
    loading: false,
    stale: false, // the day on screen is the copy saved on this phone, not yet the server's
    member: null,
    targets: null,
    day: null,
    viewDate: MacroCore.sydneyDate(),
    recent: [],
    favourites: [],
    meals: [], // saved meals: { id, name, items }
    aiToday: null, // { tier, used, limit, left, credits } from the server
    toBuy: null, // shopping list items not yet ticked (week.js and mealplan.js tell us)
    addMeal: null, // the meal whose + was tapped, until that food is logged
    busy: false,
    confirm: null,
    pendingPhotoMode: null,
    loadedOn: null,
    aiEnabled: true,
    plan: null, // { access, tier, kind, until, daysLeft, interval, links: { gold: { month, year }, … }, portalUrl, aiPerDay } from the server
    foods: [],
    moreIdeas: false,
    chat: [], // Food Q&A / copilot messages for today (kept on this phone until midnight): { role, content } (+ copilot: proposal, id, applied, dismissed, note)
    chatId: 0,
    openGroups: new Set(), // logged meals (more than one food) shown opened out, by group key
    dayTargets: null,
    dayTargetsDate: null, // the date dayTargets was worked out for
    dayPlan: null, // 2026-12-21: { date: what counts that day } from last Monday to a week ahead (server's dayPlanFor_)
    weekLine: null, // { eaten, target, weekStart }: this week so far against the week's own targets
    cardio: [], // cardio sessions from last Monday on: { id, date, activity, zone, minutes, kcal }
    cardioKg: null, // the weigh-in cardio estimates use (exempt members only)
    scaleOffer: null, // 2026-12-22: { direction, kcal, weeks, pace, now, next } when the weight trend suggests a 100 kcal change
    versions: { backend: "", core: "" }, // the live Fuel backend and its MacrosCore.gs, for the line at the bottom of Settings
    restPlan: null,
    awaitingUpgrade: false,
    weightTrend: null, // { kg, date, change7 } from the server
    progress: null, // the last `progress` response
    progressRange: 84, // days shown on the weight chart; 0 = all
    progressWeek: "this", // which week the Progress week chart shows: "this" or "last"
  };

  // Back from Stripe checkout: the Payment Link redirects to
  // /card/?paid={CHECKOUT_SESSION_ID}. Take it off the address straight away
  // so it never ends up in a home-screen icon's start URL.
  const returnedSession = (() => {
    const params = new URLSearchParams(window.location.search);
    const id = params.get("paid");
    if (!id) return null;
    params.delete("paid");
    const rest = params.toString();
    try {
      history.replaceState(null, "", window.location.pathname + (rest ? "?" + rest : "") + window.location.hash);
    } catch (err) {
      // ignore
    }
    return /^cs_[A-Za-z0-9_]+$/.test(id) ? id : null;
  })();

  // ---------------------------------------------------------------------------
  // Small helpers
  // ---------------------------------------------------------------------------

  function esc(value) {
    return String(value == null ? "" : value).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  }

  function int(n) {
    return Math.round(Number(n) || 0).toLocaleString("en-AU");
  }

  function hideKcal() {
    return !!(state.member && state.member.hide_kcal);
  }

  /** Max has personally exempted this client from Fuel's scope-of-practice limits (2026-11-09, coach clients page). */
  function scopeExempt() {
    return !!(state.member && state.member.scope_exempt);
  }

  /** "32P · 45C · 12F · 420 kcal" (kcal left off when the client hides calories). */
  function macroLine(m, { bold = false } = {}) {
    const b = (v) => (bold ? `<b>${v}</b>` : v);
    const parts = [
      `${b(int(m.protein_g))}P`,
      `${b(int(m.carbs_g))}C`,
      `${b(int(m.fat_g))}F`,
    ];
    if (!hideKcal()) parts.push(`${b(int(m.kcal))} kcal`);
    return parts.join(" · ");
  }

  function sydneyHour() {
    return Number(
      new Intl.DateTimeFormat("en-AU", { timeZone: "Australia/Sydney", hour: "numeric", hourCycle: "h23" }).format(new Date())
    );
  }

  function shiftDate(ymd, days) {
    const [y, m, d] = ymd.split("-").map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d + days));
    return dt.toISOString().slice(0, 10);
  }

  function dayLabel(ymd) {
    const today = MacroCore.sydneyDate();
    if (ymd === today) return "Today";
    if (ymd === shiftDate(today, -1)) return "Yesterday";
    const [y, m, d] = ymd.split("-").map(Number);
    return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("en-AU", {
      weekday: "short",
      day: "numeric",
      month: "short",
      timeZone: "UTC",
    });
  }

  function isToday() {
    return state.viewDate === MacroCore.sydneyDate();
  }

  /** The meal a new log goes into: the one whose + was tapped, else by the time of day. */
  function defaultMeal() {
    if (state.addMeal) return state.addMeal;
    return isToday() ? MacroCore.mealForHour(sydneyHour()) : "snack";
  }

  const ICONS = {
    camera:
      '<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 8a2 2 0 0 1 2-2h2l2-2h6l2 2h2a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><circle cx="12" cy="13" r="3.5"/></svg>',
    // Log Food on the home screen: a plus, not a camera, since it opens every way in (photo, describe, label, barcode, search).
    add: '<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 8v8M8 12h8"/></svg>',
    fridge:
      '<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="2.5" width="14" height="19" rx="2.5"/><path d="M5 9.5h14M8.5 5.5v2M8.5 12.5v3"/></svg>',
    // Food Q&A on the home screen: a chat bubble with a sparkle, so it reads as the AI.
    askFuel:
      '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 12.5a7.5 7.5 0 0 1-11.1 6.6L4 20.5l1.4-4.6A7.5 7.5 0 1 1 20 12.5z"/><path d="M12.5 8.5l.9 2.1 2.1.9-2.1.9-.9 2.1-.9-2.1-2.1-.9 2.1-.9z" fill="currentColor" stroke="none"/></svg>',
    barcode:
      '<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M4 5v14M7 5v14M11 5v14M14 5v14M18 5v14M20 5v14"/></svg>',
    label:
      '<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="3" width="14" height="18" rx="2"/><path d="M8 8h8M8 12h8M8 16h5"/></svg>',
    pen:
      '<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 20h4L19 9l-4-4L4 16z"/><path d="M13.5 6.5l4 4"/></svg>',
    bowl:
      '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 11h18a9 9 0 0 1-18 0z"/><path d="M8 7c0-1 1-2 2-2M13 7c0-1 1-2 2-2"/></svg>',
    search:
      '<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="6.5"/><path d="M16 16l4.5 4.5"/></svg>',
    plus: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>',
    gear:
      '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/></svg>',
    left: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" aria-hidden="true"><path d="M15 18l-6-6 6-6"/></svg>',
    right: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" aria-hidden="true"><path d="M9 18l6-6-6-6"/></svg>',
    x: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>',
    spark:
      '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z"/><path d="M19 16l.8 2.2L22 19l-2.2.8L19 22l-.8-2.2L16 19l2.2-.8z"/></svg>',
    chart:
      '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 19V5M4 19h16"/><path d="M7 15l4-4 3 3 5-6"/></svg>',
    lock: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" aria-hidden="true"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>',
    star: '<svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 2l3 6.9 7.5.7-5.7 5 1.7 7.4L12 18l-6.5 4 1.7-7.4-5.7-5 7.5-.7z"/></svg>',
    chat: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>',
    calendar: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3.5" y="5" width="17" height="15.5" rx="2.5"/><path d="M3.5 10h17M8 3v4M16 3v4"/></svg>',
    cart: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="9" cy="20" r="1.4"/><circle cx="18" cy="20" r="1.4"/><path d="M2.5 3.5h2.8l2.4 11.2a1.5 1.5 0 0 0 1.5 1.2h8.4a1.5 1.5 0 0 0 1.5-1.1l1.7-6.8H6.4"/></svg>',
  };

  // ---------------------------------------------------------------------------
  // Tabs
  // ---------------------------------------------------------------------------

  /** Which panel shows — picked once on load from the URL (see the bottom of this file), no in-page switcher any more. */
  function showTab(name) {
    const fuel = name === "fuel";
    document.body.classList.toggle("is-fuel", fuel); // full-bleed Fuel layout, see macros.css
    els.panelCard.hidden = fuel;
    els.panelFuel.hidden = !fuel;
    if (fuel && !state.loaded && !state.loading) load(returnedSession ? { sync: true } : undefined);
  }

  // ---------------------------------------------------------------------------
  // Loading
  // ---------------------------------------------------------------------------

  function renderNotice(title, body, actionHtml) {
    els.panelFuel.innerHTML = `
      <div class="fuel-panel fuel-notice">
        <h2 class="fuel-notice__title">${esc(title)}</h2>
        <p>${body}</p>
        ${actionHtml || ""}
      </div>`;
  }

  /**
   * "Paste the link Max sent you": for a home-screen icon that opened without
   * the personal link (an older iPhone icon keeps its own storage, separate
   * from Safari). Saves it on this phone and reloads, so the card follows too.
   */
  function renderUnlock(message) {
    renderNotice(
      "Unlock Fuel",
      esc(message),
      `<form class="fuel-field" data-link-form autocomplete="off">
         <span class="card__label">Your link from Max</span>
         <input class="fuel-input" name="link" type="text" inputmode="url" autocapitalize="off" autocorrect="off" spellcheck="false" placeholder="maxfit.now/card/?id=…" aria-label="Your link from Max" />
         <button class="fuel-btn" type="submit">Unlock Fuel</button>
         <p class="fuel-error" data-link-error hidden>That doesn't look like your MaxFit link. Copy the whole link from Max's message and try again.</p>
       </form>`
    );
    const form = els.panelFuel.querySelector("[data-link-form]");
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      if (MacroApi.saveLink(form.elements.link.value)) window.location.reload();
      else form.querySelector("[data-link-error]").hidden = false;
    });
  }

  function renderLoading(text, kind) {
    els.panelFuel.innerHTML = fuelLoadingHtml_(text || "Loading");
    if (window.startFakeProgress) window.startFakeProgress(els.panelFuel.querySelector(".fuel-loading"), kind || "fuel");
  }

  function applyMe(data) {
    state.member = data.member;
    state.targets = data.targets;
    state.dayTargets = data.dayTargets || null; // what counts on the day shown (rest day, one-day change), else null
    state.dayTargetsDate = data.day ? data.day.date : state.viewDate;
    state.dayPlan = data.dayPlan || null;
    state.weekLine = data.weekLine || null;
    state.cardio = data.cardio || [];
    state.cardioKg = data.cardioKg || null;
    state.scaleOffer = data.scaleOffer || null;
    state.versions = { backend: String(data.version || ""), core: String(data.coreVersion || "") };
    state.restPlan = data.restPlan || null;
    state.day = data.day;
    state.recent = data.recent || [];
    state.favourites = data.favourites || [];
    state.meals = data.meals || [];
    state.foods = data.foods || [];
    state.aiToday = data.aiToday || null;
    state.aiEnabled = data.aiEnabled !== false;
    state.plan = data.plan || null;
    state.weightTrend = data.weightTrend || null;
  }

  async function load(opts) {
    if (!MacroApi.configured()) {
      renderNotice("Fuel is coming soon", "Macro tracking isn't switched on for the card yet. Max will let you know when it's ready.");
      return;
    }
    const who = MacroApi.identity();
    // The last 3 days of meal photos live on this phone; they appear on the diary panels once loaded.
    if (who.id && window.MealPhotos) MealPhotos.init(who.id).then(() => { if (state.loaded) render(); });
    if (!who.id || !who.k) {
      if (returnedSession) {
        // Paid in a browser that doesn't hold their card (e.g. Safari
        // instead of the home-screen app): switch Fuel AI on anyway.
        renderLoading("Switching on Fuel AI", "plans");
        await confirmStripeReturn();
        renderNotice(
          "Payment received",
          "Thanks! Fuel AI is being switched on. Go back to your MaxFit app from your home screen and open the Fuel tab."
        );
        return;
      }
      renderUnlock("Macro tracking needs your personal link from Max. Paste it below to unlock Fuel on this phone. You only need to do this once.");
      return;
    }
    state.loading = true;
    // Last time's reply first, so Fuel is on screen straight away; the
    // server's fresh copy (a few seconds) then replaces it.
    const cached = !returnedSession && state.viewDate === MacroCore.sydneyDate() ? readMeCache() : null;
    if (returnedSession) renderLoading("Switching on Fuel AI", "plans");
    else if (cached) {
      applyMe(cached);
      state.stale = true; // the saved copy only, until the server answers
      state.loaded = true;
      state.loadedOn = MacroCore.sydneyDate();
      render();
    } else renderSkeleton();
    const dayAtStart = state.day;
    try {
      if (returnedSession) await confirmStripeReturn();
      const data = await MacroApi.call("me", { date: state.viewDate, sync: !!(opts && opts.sync) });
      saveMeCache(data);
      // Anything logged, edited or day-switched while this was on its way
      // already holds the newer day: keep it.
      const keepDay = cached && state.day !== dayAtStart ? state.day : null;
      applyMe(data);
      state.stale = false;
      if (keepDay) state.day = keepDay;
      state.loaded = true;
      state.loadedOn = MacroCore.sydneyDate();
      render();
      if (returnedSession && returnedPending) toast("Thanks! Max will check this top-up and add your AI uses soon.");
      else if (returnedSession && returnedTopUp) toast(`Thanks! You have ${credits()} pay-as-you-go AI uses`);
      else if (returnedSession && state.plan && state.plan.kind === "paid") toast(`${TIER_NAMES[tier()]} is on. Welcome!`);
      startFirstOpen();
      if (window.Reminders) Reminders.sync(MacroApi.identity().id); // keep this phone's notification sign-up current
      openNotificationsFromLink();
    } catch (err) {
      if (err.code === "bad_key") {
        clearMeCache();
        state.loaded = false;
        renderUnlock(err.message + " If Max has sent you one, paste it below.");
      } else if (cached) {
        toast("Couldn't refresh just now. Showing what's saved on this phone.");
      } else {
        renderNotice("Couldn't load", esc(err.message), '<button class="fuel-btn fuel-btn--ghost" type="button" data-act="retry">Try again</button>');
      }
    } finally {
      state.loading = false;
      if (state.stale) {
        // The refresh failed: keep the saved copy, but stop shimmering.
        state.stale = false;
        if (state.loaded) render();
      }
    }
  }

  // The last `me` reply, saved on this phone (Speed, 2026-10-15). Only for
  // the same person's link; a saved copy from an earlier day keeps their
  // targets, foods and plan but starts the day empty with all AI uses back.
  const ME_CACHE_KEY = "maxfitFuelMe";

  function readMeCache() {
    try {
      const c = JSON.parse(localStorage.getItem(ME_CACHE_KEY) || "null");
      if (!c || !c.data || c.id !== MacroApi.identity().id) return null;
      const data = c.data;
      if (c.date !== MacroCore.sydneyDate()) {
        data.day = { date: state.viewDate, entries: [], totals: MacroCore.sumTotals([]) };
        data.dayTargets = null; // it was worked out for another day
        if (data.aiToday) data.aiToday = Object.assign({}, data.aiToday, { used: 0, left: data.aiToday.limit });
      }
      return data;
    } catch (err) {
      return null;
    }
  }

  function saveMeCache(data) {
    try {
      localStorage.setItem(ME_CACHE_KEY, JSON.stringify({ id: MacroApi.identity().id, date: MacroCore.sydneyDate(), data }));
    } catch (err) {
      // Full or blocked storage: Fuel just loads the slow way next time.
    }
  }

  function clearMeCache() {
    try {
      localStorage.removeItem(ME_CACHE_KEY);
    } catch (err) {
      // ignore
    }
  }

  /** Tells the server which Stripe checkout just finished, so it can link it straight away. */
  let returnedTopUp = false; // the checkout was a pay-as-you-go top-up, not a plan
  let returnedPending = false; // a friends pack waiting for Max to approve
  async function confirmStripeReturn() {
    try {
      const res = await MacroApi.call("stripeReturn", { session_id: returnedSession });
      returnedTopUp = !!(res && res.topUp);
      returnedPending = !!(res && res.pendingApproval);
    } catch (err) {
      // The 15-minute sync will pick it up anyway.
    }
  }

  async function changeDay(delta) {
    return goToDay(shiftDate(state.viewDate, delta));
  }

  async function goToDay(next) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(next) || next > MacroCore.sydneyDate() || next === state.viewDate) return;
    state.viewDate = next;
    state.day = { date: next, entries: [], totals: MacroCore.sumTotals([]) };
    render();
    try {
      const data = await MacroApi.call("getDay", { date: next });
      if (state.viewDate === next) {
        state.day = data.day;
        // 2026-12-21: the day's own numbers too (before, the ring kept the first day's numbers on every day).
        if (data.dayTargets !== undefined) {
          state.dayTargets = data.dayTargets || null;
          state.dayTargetsDate = next;
        }
        (data.cardio || []).forEach((c) => {
          if (!state.cardio.some((x) => x.id === c.id)) state.cardio.push(c);
        });
        render();
      }
    } catch (err) {
      toast(err.message);
    }
  }

  // ---------------------------------------------------------------------------
  // The Fuel screen (MaxFit 2.0): title and week strip, what's left today in a
  // ring, the three macros as bars, the food diary by meal, then Log food.
  // Styled in card/fuel.css. Nothing here works anything out that Fuel didn't
  // already: it's the client's own targets and what they've logged.
  // ---------------------------------------------------------------------------

  const TIER_OUTLINES = {
    silver: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" aria-hidden="true"><path d="M12 2.5 L19 5.5 V11 C19 15.8 15.8 19.6 12 21.5 C8.2 19.6 5 15.8 5 11 V5.5 Z"/></svg>',
    gold: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" aria-hidden="true"><path d="M12 2.8 L14.6 9 L21.2 9.5 L16.2 13.9 L17.8 20.5 L12 16.9 L6.2 20.5 L7.8 13.9 L2.8 9.5 L9.4 9 Z"/></svg>',
    diamond: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 9 L7.5 4 H16.5 L20.5 9 L12 20.5 Z M3.5 9 H20.5 M9.5 4 L8 9 L12 20.5 L16 9 L14.5 4"/></svg>',
  };

  const MACROS_ROW = [
    { key: "protein_g", id: "p", label: "Protein", icon: "beef" },
    { key: "carbs_g", id: "c", label: "Carbohydrates", icon: "wheat" },
    { key: "fat_g", id: "f", label: "Fat", icon: "droplet" },
  ];
  const MEAL_ICONS = { breakfast: "soup", lunch: "utensils", dinner: "utensils-crossed", snack: "apple" };
  const RING_R = 70;

  // What the ring and bars last showed. A re-render (food logged, edited or
  // undone) starts from these, so they glide to the new value instead of
  // refilling from empty.
  const shown = { k: 0, p: 0, c: 0, f: 0 };

  function dayText(ymd, opts) {
    const [y, m, d] = ymd.split("-").map(Number);
    return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("en-AU", Object.assign({ timeZone: "UTC" }, opts)).replace(",", "");
  }

  /** "7:40am" from an entry's created_at ("2026-10-13 07:40:00", or a date the sheet turned it into). */
  function firstTime(items) {
    const times = items
      .map((e) => String(e.created_at || "").match(/(\d{1,2}):(\d{2})/))
      .filter(Boolean)
      .map((m) => m[1].padStart(2, "0") + ":" + m[2])
      .sort();
    if (!times.length) return "";
    const h = Number(times[0].slice(0, 2));
    return `${h % 12 || 12}:${times[0].slice(3)}${h < 12 ? "am" : "pm"}`;
  }

  /** Monday to Sunday of the week being looked at; days still to come can't be picked. */
  function weekStripHtml(skeleton) {
    const today = MacroCore.sydneyDate();
    const monday = MacroCore.mondayOf(state.viewDate);
    const days = [0, 1, 2, 3, 4, 5, 6].map((i) => {
      const date = shiftDate(monday, i);
      const on = date === state.viewDate;
      const label = dayText(date, { weekday: "long", day: "numeric", month: "long" });
      return `<button class="fx-week__day${on ? " is-on" : ""}${date === today ? " is-today" : ""}" type="button" data-act="day-pick" data-date="${date}" aria-label="${esc(label)}"${on ? ' aria-current="date"' : ""}${date > today || skeleton ? " disabled" : ""}>
        <span>${esc(dayText(date, { weekday: "narrow" }))}</span><b class="num">${Number(date.slice(8))}</b></button>`;
    });
    return `<div class="fx-week" role="group" aria-label="Pick a day">${days.join("")}</div>`;
  }

  /** The numbers the shown day is judged against: a rest day or one-day change if there is one, else the main targets. */
  function goalNow() {
    const d = planOn(state.viewDate);
    return d && d.kcal > 0 ? Object.assign({}, state.targets || {}, d) : state.targets;
  }

  /**
   * What counts on a date (2026-12-21): the server's per-day map first (so every day in the week strip has its own
   * numbers, and tomorrow's first open is right before the server answers), else dayTargets if it's for that date.
   */
  function planOn(date) {
    const p = state.dayPlan && state.dayPlan[date];
    if (p) return p;
    return state.dayTargets && state.dayTargetsDate === date ? state.dayTargets : null;
  }

  /** Takes the numbers a save sent back: the day shown, the per-day map and the week line. */
  function applyPlan(data) {
    if (!data) return;
    if (data.dayPlan) state.dayPlan = data.dayPlan;
    if (data.weekLine) state.weekLine = data.weekLine;
    if (data.cardio) state.cardio = data.cardio;
    if (data.dayTargets !== undefined) {
      state.dayTargets = data.dayTargets || null;
      state.dayTargetsDate = state.viewDate;
    }
  }

  /**
   * The tags under the ring: what kind of day it is and why ("Training day · Upper · week B", "Rest day · week B"),
   * cardio added, and the weekly balance (tap for how it works). Calories hidden: no numbers in them.
   */
  function dayTagHtml() {
    const d = planOn(state.viewDate);
    if (!d) return "";
    const tags = [];
    const week = d.week ? ` · week ${esc(d.week)}` : "";
    if (d.type === "custom") tags.push(`<p class="fx-daytag">${esc(d.label || "Changed for today")} · today only</p>`);
    else if (d.type === "rest") tags.push(`<p class="fx-daytag">Rest day${week}</p>`);
    else if (state.restPlan || d.cardio_kcal || d.balance) {
      const what = d.workouts && d.workouts.length ? ` · ${esc(d.workouts.join(" + "))}` : "";
      tags.push(`<p class="fx-daytag">Training day${what}${week}</p>`);
    }
    if (d.cardio_kcal > 0) tags.push(`<p class="fx-daytag">${hideKcal() ? "Cardio added" : `+${int(d.cardio_kcal)} kcal cardio`}</p>`);
    if (d.balance && isToday() && !hideKcal()) {
      const delta = Number(d.balance.delta) || 0;
      const text = delta ? `Weekly balance ${delta > 0 ? "+" : "−"}${int(Math.abs(delta))} kcal` : "Weekly balance on";
      tags.push(`<button class="fx-daytag fx-daytag--btn" type="button" data-act="balance-info">${text}</button>`);
    }
    return tags.length ? `<div class="fx-daytags">${tags.join("")}</div>` : "";
  }

  /** "This week: 9,840 of 15,750 kcal" under the week strip: tracking only, for anyone without the weekly balance on. */
  function weekLineHtml() {
    const w = state.weekLine;
    if (!w || !(w.target > 0) || hideKcal() || state.viewDate < w.weekStart) return "";
    const today = planOn(MacroCore.sydneyDate());
    if (today && today.balance) return "";
    return `<p class="fx-weekline">This week: <b class="num">${int(w.eaten)}</b> of ${int(w.target)} kcal</p>`;
  }

  /** The title row, week strip and today's numbers. `skeleton` draws the same shapes empty while the day loads, so nothing jumps when it arrives. */
  function headerHtml(skeleton) {
    const g = skeleton ? null : goalNow();
    const t = state.day && !skeleton ? state.day.totals : MacroCore.sumTotals([]);
    const hide = !skeleton && hideKcal();
    const main = hide
      ? { eaten: t.protein_g, goal: g && g.protein_g, unit: "g", what: "protein" }
      : { eaten: t.kcal, goal: g && g.kcal, unit: "kcal", what: "" };
    const left = g ? Math.round(main.goal - main.eaten) : 0;
    const frac = g && main.goal > 0 ? Math.max(0, main.eaten / main.goal) : 0;
    const c = 2 * Math.PI * RING_R;

    const tierBtn = skeleton
      ? '<span class="fx-tier fx-tier--skel" aria-hidden="true"></span>'
      : state.aiEnabled
      ? `<button class="fx-tier fx-tier--${tier()}" type="button" data-act="plans" aria-label="${TIER_NAMES[tier()]} membership">${TIER_OUTLINES[tier()]}</button>`
      : "";

    const centre = skeleton
      ? '<span class="skeleton fx-skel-num"></span>'
      : g
      ? `<b class="fx-ring__num num">${int(Math.abs(left))}</b><span>${main.unit} ${main.what}</span><span>${left >= 0 ? "remaining" : "over"}</span>`
      : '<b class="fx-ring__num">–</b><span>No targets yet</span>';

    const side = skeleton
      ? '<div class="fx-totals"><span class="skeleton fx-skel-line"></span><span class="skeleton fx-skel-line"></span></div>'
      : g
      ? `<dl class="fx-totals">
           <div><dt>Consumed</dt><dd class="num">${int(main.eaten)} <small>${main.unit}</small></dd></div>
           <div><dt>${hide ? "Protein target" : "Daily target"}</dt><dd class="num">${int(main.goal)} <small>${main.unit}</small></dd></div>
         </dl>`
      : `<div class="fx-totals"><p>Set your daily targets and this fills in as you log.</p><button class="fx-settargets btn btn--secondary" type="button" data-act="targets">Set targets</button></div>`;

    const macros = MACROS_ROW.map((m) => {
      const eaten = Math.round(t[m.key]);
      const goal = g ? Math.round(g[m.key]) : 0;
      const f = goal > 0 ? Math.min(1, eaten / goal) : 0;
      const over = goal && eaten > goal ? eaten - goal : 0;
      return `
        <div class="fx-macro fx-macro--${m.id}">
          <span class="fx-macro__icon">${MaxSvg(m.icon, 24)}</span>
          <span class="fx-macro__row">
            <span>${m.label}</span>
            <span class="num">${skeleton ? "–" : g ? `<b>${int(eaten)}</b> / ${int(goal)} g${over ? ` <span class="fx-over">+${int(over)}</span>` : ""}` : `<b>${int(eaten)}</b> g`}</span>
          </span>
          <span class="bar"><span data-seg="${m.id}" data-frac="${f.toFixed(4)}" style="width:${(shown[m.id] * 100).toFixed(2)}%"></span></span>
        </div>`;
    }).join("");

    return `
      <header class="fx-title">
        <h1>Nutrition</h1>
        ${tierBtn}
        ${skeleton ? "" : `<button class="fx-sharebtn" type="button" data-act="share-day" aria-label="Share my day">${MaxSvg("share-2", 22)}</button>`}
        <label class="fx-datebtn" aria-label="Pick any date">${MaxSvg("calendar-days", 22)}
          <input type="date" max="${MacroCore.sydneyDate()}" value="${state.viewDate}" data-date-input${skeleton ? " disabled" : ""} />
        </label>
      </header>
      ${weekStripHtml(skeleton)}
      ${skeleton ? "" : weekLineHtml()}
      <section class="panel fx-summary" aria-label="${isToday() ? "Today" : esc(dayText(state.viewDate, { weekday: "long" }))}'s total">
        <div class="fx-ring" data-frac="${Math.min(1, frac).toFixed(4)}">
          <svg viewBox="0 0 160 160" aria-hidden="true">
            <circle class="fx-ring__track" cx="80" cy="80" r="${RING_R}"></circle>
            <circle class="fx-ring__bar" data-ring="k" cx="80" cy="80" r="${RING_R}" stroke-dasharray="${c.toFixed(2)}" transform="rotate(-90 80 80)" style="stroke-dashoffset:${(c * (1 - shown.k)).toFixed(2)}"></circle>
          </svg>
          <div class="fx-ring__centre">${centre}</div>
        </div>
        ${side}
      </section>
      ${skeleton ? "" : dayTagHtml()}
      ${skeleton ? "" : scaleOfferHtml()}
      <section class="panel fx-macros" aria-label="Protein, carbohydrates and fat">${macros}</section>
      ${skeleton ? "" : cardioPanelHtml()}`;
  }

  /** Moves the ring and bars from where they were drawn to their real values (CSS animates it). */
  function paintRings() {
    const ring = els.panelFuel.querySelector("[data-ring]");
    if (!ring) return;
    ring.getBoundingClientRect(); // commit the starting point first, or there's nothing to animate from
    const k = Number(ring.closest("[data-frac]").dataset.frac) || 0;
    ring.style.strokeDashoffset = (2 * Math.PI * RING_R * (1 - k)).toFixed(2);
    shown.k = k;
    els.panelFuel.querySelectorAll("[data-seg]").forEach((el) => {
      const f = Math.min(1, Number(el.dataset.frac) || 0);
      el.style.width = (f * 100).toFixed(2) + "%";
      shown[el.dataset.seg] = f;
    });
  }

  /** Log food (every way in), Food Q&A, and today's AI uses left. */
  function actionsHtml(skeleton) {
    const ai = state.aiEnabled;
    const usedUp = !skeleton && aiUsedUp();
    let caption = "";
    if (skeleton) caption = "&nbsp;";
    else if (ai && !fuelAi()) caption = "Barcode and search are free · AI scans come with Gold";
    else if (usedUp) caption = state.aiToday && state.aiToday.limit ? "Out of AI uses · resets at midnight, or top up" : "Out of AI uses · top up to keep going";
    else if (ai) caption = [paygOnly() ? planText() : "", aiLeftText()].filter(Boolean).join(" · ");
    // Out of AI scans still opens the chooser: barcode and search are free.
    return `
      <div class="fx-actions">
        <button class="fx-scan btn btn--primary${usedUp ? " is-out" : ""}" type="button" data-act="scan"${skeleton ? " disabled" : ""}>${MaxSvg("plus", 24)}<span>Log food</span></button>
        ${ai || skeleton ? `<button class="fx-ask btn btn--secondary" type="button" data-act="ask" aria-label="${scopeExempt() ? "Fuel copilot: talk through your goals and targets" : "Food Q&amp;A: general questions about healthy eating"}"${skeleton ? " disabled" : ""}>${MaxSvg("message-circle", 22)}<span>${scopeExempt() ? "Copilot" : "Q&amp;A"}</span></button>` : ""}
      </div>
      ${caption ? `<p class="fx-caption">${caption}</p>` : ""}`;
  }

  /** A stamp like 2026-12-13 07:42:11 (or a date the sheet turned into one) in seconds, or null. */
  function stampSecs(value) {
    const text = String(value || "");
    const m = text.match(/(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/);
    if (m) return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) / 1000;
    const t = Date.parse(text);
    return Number.isNaN(t) ? null : t / 1000;
  }

  /**
   * One slot's foods split into the logged meals they came in: foods added together share a group id
   * (2026-12-15) and the name they were logged under ("Chicken salad"). Older foods have no id, so those
   * are grouped by time as before: foods added together share a time (within a few seconds).
   * Oldest first.
   */
  function logGroups(items) {
    const byId = new Map();
    const loose = [];
    items.forEach((e) => {
      if (e.group_id) {
        if (!byId.has(e.group_id)) byId.set(e.group_id, []);
        byId.get(e.group_id).push(e);
      } else loose.push(e);
    });
    const sorted = loose.map((e, i) => ({ e, i, t: stampSecs(e.created_at) })).sort((a, b) => (a.t === b.t ? a.i - b.i : a.t == null ? 1 : b.t == null ? -1 : a.t - b.t));
    const groups = [];
    let last = null;
    sorted.forEach((x) => {
      const same = last && ((x.t == null && last.t == null) || (x.t != null && last.t != null && x.t - last.t <= 3));
      if (same) groups[groups.length - 1].push(x.e);
      else groups.push([x.e]);
      last = x;
    });
    byId.forEach((g) => groups.push(g));
    const start = (g) => Math.min(...g.map((e) => stampSecs(e.created_at) ?? Infinity));
    return groups.sort((a, b) => start(a) - start(b));
  }

  /** What a logged meal is called: the name it was logged under, else what's in it. */
  function groupTitle(group) {
    const named = group.find((e) => e.group_name);
    if (named) return named.group_name;
    return group.length === 1 ? group[0].name : `${MEAL_SHORT[group[0].meal] || "Meal"} · ${group.length} foods`;
  }

  const groupKey = (group) => group[0].group_id || "t" + group[0].id;

  /** A row you can swipe left to delete: the red Delete sits behind it (and stays reachable by keyboard). */
  function swipeRow(ids, inner, label) {
    return `<div class="fx-swipe"><button class="fx-swipe__del" type="button" data-act="swipe-del" data-ids="${esc(ids)}" aria-label="${esc(label)}">${MaxSvg("trash-2", 20)}<span>Delete</span></button><div class="fx-swipe__face">${inner}</div></div>`;
  }

  function foodRowHtml(e, extra) {
    return `
      <button class="fx-food" type="button" data-act="food-edit" data-id="${esc(e.id)}">
        <span class="fx-food__main"><span class="fx-food__name">${esc(e.name)}</span><span class="fx-food__meta">${extra ? esc(extra) + " · " : ""}${amountText(e)} · ${int(e.protein_g)}P · ${int(e.carbs_g)}C · ${int(e.fat_g)}F</span></span>
        ${hideKcal() ? "" : `<span class="fx-food__kcal num">${int(e.kcal)}<small>kcal</small></span>`}
      </button>`;
  }

  /**
   * One logged meal. A single food is just its row. Several foods are one panel with the meal's name, time
   * and total, tap to open out the foods inside (each opens the editor). Swipe a row left to delete it:
   * the whole meal from the panel, one food from inside. Undo brings it back.
   */
  function logPanelHtml(group) {
    const sum = MacroCore.sumTotals(group);
    const time = firstTime(group);
    const ids = group.map((e) => e.id).join(",");
    const total = hideKcal() ? `${int(sum.protein_g)}g protein` : `${int(sum.kcal)} kcal`;
    const photo = window.MealPhotos ? MealPhotos.forIds(group.map((e) => e.id)) : null;
    const photoBtn = photo ? `<button class="fx-log-card__photo" type="button" data-act="photo-view" data-photo="${esc(photo.id)}" aria-label="See the photo of this meal"><img src="${esc(photo.url)}" alt="" /></button>` : "";
    const cls = `fx-log-card${photo ? " fx-log-card--photo" : ""}`;
    if (group.length === 1) {
      const e = group[0];
      return `<div class="${cls} fx-log-card--single">${photoBtn}${swipeRow(ids, foodRowHtml(e, time), `Delete ${e.name}`)}</div>`;
    }
    const key = groupKey(group);
    const open = state.openGroups.has(key);
    const head = `
      <button class="fx-log-card__main" type="button" data-act="log-toggle" data-key="${esc(key)}" aria-expanded="${open}">
        <span class="fx-log-card__text"><span class="fx-log-card__title">${esc(groupTitle(group))}</span><span class="fx-log-card__sub">${time ? esc(time) + " · " : ""}${group.length} foods</span></span>
        <span class="fx-log-card__total num">${total}</span>
        <span class="fx-log-card__chev" aria-hidden="true">${MaxSvg("chevron-down", 18)}</span>
      </button>`;
    return `
      <div class="${cls}${open ? " is-open" : ""}">
        ${photoBtn}
        ${swipeRow(ids, head, `Delete ${groupTitle(group)}`)}
        ${open ? `<div class="fx-log-card__items">${group.map((e) => swipeRow(e.id, foodRowHtml(e), `Delete ${e.name}`)).join("")}</div>` : ""}
      </div>`;
  }

  /**
   * The food diary: Breakfast, Lunch, Dinner, Snacks. Each logged meal is its own
   * panel under its heading (tap a food to edit it, the bin deletes that whole log).
   * An empty heading adds straight into that meal. While the day on screen is only
   * the copy saved on this phone, empty headings shimmer instead of saying
   * "Nothing logged", so a meal logged elsewhere isn't added twice.
   */
  function mealListHtml(skeleton) {
    const entries = state.day && !skeleton ? state.day.entries : [];
    const rows = MacroCore.MEALS.map((meal) => {
      const name = MEAL_LABELS[meal];
      const icon = `<span class="fx-meal__icon">${MaxSvg(MEAL_ICONS[meal] || "utensils", 24)}</span>`;
      const items = entries.filter((e) => e.meal === meal);
      if (skeleton || (state.stale && !items.length)) {
        return `<div class="fx-meal" aria-hidden="true">${icon}<span class="fx-meal__main"><span class="skeleton fx-skel-line"></span></span></div>`;
      }
      if (!items.length) {
        return `
          <button class="fx-meal fx-meal--empty" type="button" data-act="meal-add" data-meal="${meal}" aria-label="Add ${name}">
            ${icon}
            <span class="fx-meal__main"><span class="fx-meal__name">${name}</span><span class="fx-meal__foods">Nothing logged</span></span>
            <span class="fx-meal__go">${MaxSvg("plus", 22)}</span>
          </button>`;
      }
      const sum = MacroCore.sumTotals(items);
      return `
        <div class="fx-slot">
          <div class="fx-slot__head">
            ${icon}
            <span class="fx-meal__main"><span class="fx-meal__name">${name}</span></span>
            <span class="fx-meal__kcal num">${hideKcal() ? `${int(sum.protein_g)}<small>g protein</small>` : `${int(sum.kcal)}<small>kcal</small>`}</span>
            <button class="fx-slot__add" type="button" data-act="meal-add" data-meal="${meal}" aria-label="Add to ${name}">${MaxSvg("plus", 22)}</button>
          </div>
          ${logGroups(items).map(logPanelHtml).join("")}
        </div>`;
    }).join("");
    return `
      <section class="fx-meals" aria-label="Food diary">
        <div class="fx-diary-head">
          <h2>Food diary</h2>
          <div class="fx-daynav">
            <button type="button" data-act="day-prev" aria-label="Previous day"${skeleton ? " disabled" : ""}>${MaxSvg("chevron-left", 20)}</button>
            <span>${esc(isToday() ? "Today" : dayText(state.viewDate, { weekday: "short", day: "numeric", month: "short" }))}</span>
            <button type="button" data-act="day-next" aria-label="Next day"${isToday() || skeleton ? " disabled" : ""}>${MaxSvg("chevron-right", 20)}</button>
          </div>
        </div>
        ${state.stale ? '<p class="fx-updating">Updating your diary…</p>' : ""}
        ${rows}
      </section>`;
  }

  function tileHtml(act, tone, icon, title, sub) {
    return `
      <button class="fx-tile fx-tile--${tone}" type="button" data-act="${act}">
        <span class="fx-tile__icon">${icon}</span>
        <span class="fx-tile__text">
          <span class="fx-tile__title">${title}</span>
          <span class="fx-tile__sub">${esc(sub)}</span>
        </span>
      </button>`;
  }

  /**
   * PlanAhead: meal plan (Diamond) and shopping list (Gold and Diamond),
   * then Progress and Settings, which used to live in Today's Log. Locked
   * tiles name the plan they come with and open the plans sheet. The
   * screens are card/mealplan.js.
   */
  function planAheadHtml() {
    let html = "";
    if (state.aiEnabled && typeof MealPlan !== "undefined") {
      const t = tier();
      const planOn = diamondOn();
      const listOn = goldOn();
      const n = state.toBuy;
      const listSub = !listOn ? "Gold plan" : n == null ? "Your list" : n ? `${n} item${n === 1 ? "" : "s"}` : "Empty";
      html += `
        <section class="fx-tiles" aria-label="Plan ahead">
          ${tileHtml("mealplan", "plan", ICONS.calendar, "Meal plan", planOn ? "Plan my week" : "Diamond plan")}
          ${tileHtml("shopping", "list", ICONS.cart, "Shopping", listSub)}
        </section>`;
    }
    const w = state.weightTrend;
    const weight = w && w.kg ? `${kgText(w.kg)} kg${w.change7 != null && Math.abs(w.change7) >= 0.1 ? ` · ${w.change7 < 0 ? "↓" : "↑"}${kgText(Math.abs(w.change7))}` : ""}` : "Weight & streaks";
    html += `
      <nav class="fx-tiles" aria-label="More">
        ${tileHtml("progress", "progress", ICONS.chart, "Progress", weight)}
        ${tileHtml("settings", "settings", ICONS.gear, "Settings", "Targets & favourites")}
      </nav>`;
    return html;
  }

  /**
   * Typed-in numbers ("Enter the numbers") are per serve: grams 100 means
   * 1 serve, and per100 holds the per-serve values. Everything else is grams.
   */
  function isServes(item) {
    return item && item.source === "quick";
  }

  function servesText(grams) {
    const n = Math.round(Number(grams)) / 100;
    const shown = n === 0.5 ? "½" : String(n);
    return `${shown} serve${n > 1 ? "s" : ""}`;
  }

  /** "150g", "250ml" or "1 serve". */
  function amountText(item) {
    return isServes(item) ? servesText(item.grams) : `${int(item.grams)}${item.unit || "g"}`;
  }

  function mealTotals(meal) {
    return MacroCore.sumTotals(meal.items.map((it) => MacroCore.scale(it.per100, it.grams)));
  }

  /** What mealplan.js needs from Fuel: hidden calories, logging, the plans sheet and the list count. */
  function mealPlanCtx() {
    return {
      hideKcal: hideKcal(),
      // Full access (2026-12-09): the backend sizes AI ideas to this
      // client's own targets instead of generic serves (Macros.gs
      // actionMealIdeas_); mealplan.js doesn't need to know, since the
      // numbers it shows (kcal/protein per serve) are already correct
      // either way — kept here for any future UI that wants to say so.
      exempt: scopeExempt(),
      // For the planner: the client's own targets (to add a day up against),
      // and their saved meals, favourites, recent foods and Max's Foods list
      // to pick from, besides the AI ideas.
      targets: state.targets,
      meals: state.meals || [],
      favourites: state.favourites || [],
      recent: state.recent || [],
      foods: state.foods || [],
      today: MacroCore.sydneyDate(),
      logMeal: (items, slot) => addItems(items, slot),
      upsell: (reason, message) => openUpsell({ reason, message }),
      onChange: (toBuy) => {
        state.toBuy = toBuy;
        render();
      },
      onAi: setAiToday,
    };
  }

  /** The daily share card (2026-12-13): a picture of the day's totals to send to friends. Drawn here on the phone by share-day.js, never uploaded. */
  async function openShareDay() {
    if (!window.ShareDay) return;
    const items = (state.day && state.day.entries) || [];
    if (!items.length) {
      openSheet(`<h2 class="fuel-sheet__title" id="fuelSheetTitle">Share your day</h2><p class="fuel-sheet__sub">Log something first, then your card for the day appears here to send to friends.</p>`);
      return;
    }
    const g = goalNow();
    const d = state.dayTargets;
    const totals = state.day.totals;
    openSheet(`<h2 class="fuel-sheet__title" id="fuelSheetTitle">Share your day</h2><p class="fuel-sheet__sub" data-sd-status>Making your card…</p><div class="sd-preview" data-sd-preview></div><div class="fuel-sheet__row" data-sd-actions hidden></div><p class="fuel-disclaimer">The card only shows the totals above: no foods, weight or link to your Fuel.</p>`);
    let blob;
    try {
      blob = await ShareDay.render({
        name: state.member && state.member.name,
        date: state.viewDate,
        totals: totals,
        goal: g,
        hideKcal: hideKcal(),
        green: !!(g && MacroCore.isGreenDay(totals, g)),
        tag: d && d.type === "rest" ? "Rest day" : d && d.type === "custom" ? d.label || "Changed for today" : "",
        foods: items.length,
      });
    } catch (err) {
      const status = els.sheetBody.querySelector("[data-sd-status]");
      if (status) status.textContent = "Couldn't make the card. Try again in a moment.";
      return;
    }
    const body = els.sheetBody;
    const box = body.querySelector("[data-sd-preview]");
    if (!box) return; // the sheet was closed meanwhile
    const url = URL.createObjectURL(blob);
    const file = new File([blob], `maxfit-fuel-${state.viewDate}.png`, { type: "image/png" });
    box.innerHTML = `<img src="${url}" alt="Your day on MaxFit Fuel" />`;
    const canShare = !!(navigator.canShare && navigator.canShare({ files: [file] }));
    const actions = body.querySelector("[data-sd-actions]");
    actions.innerHTML = `${canShare ? `<button class="fuel-btn" type="button" data-sd="share">${MaxSvg("share-2", 20)}Share</button>` : ""}<button class="fuel-btn${canShare ? " fuel-btn--ghost" : ""}" type="button" data-sd="save">Save image</button>`;
    actions.hidden = false;
    body.querySelector("[data-sd-status]").textContent = canShare ? "Send it to your friends, or save it." : "Save it, then send it to your friends.";
    actions.addEventListener("click", async (e) => {
      const b = e.target.closest("[data-sd]");
      if (!b) return;
      if (b.dataset.sd === "share") {
        try {
          await navigator.share({ files: [file], title: "My day on MaxFit Fuel" });
        } catch (err) {
          // Closed the share sheet: nothing to do.
        }
        return;
      }
      const a = document.createElement("a");
      a.href = url;
      a.download = file.name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      toast("Saved your card");
    });
  }

  /** A saved meal photo, full size. They only live on this phone, for 3 days. */
  function openMealPhoto(id) {
    const p = window.MealPhotos && MealPhotos.all().find((x) => x.id === id);
    if (!p) return;
    openSheet(`<h2 class="fuel-sheet__title" id="fuelSheetTitle">${esc(MEAL_SHORT[p.meal] || "Meal")} · ${esc(dayLabel(p.date))}</h2>
       <img class="fuel-photo" src="${esc(p.url)}" alt="Your meal photo" />
       <p class="fuel-disclaimer">Kept on this phone for 3 days, then removed. It's never uploaded unless you attach it to a Copilot message.</p>
       <button class="fuel-btn" type="button" data-close>Close</button>`);
  }

  /** "+" on a meal: the usual Add food chooser, with that meal already picked on the confirm screen. */
  function addToMeal(meal) {
    state.addMeal = meal;
    openScanChooser();
  }

  function render() {
    if (!state.loaded) return;
    els.panelFuel.innerHTML = `
      <div class="fx">
        ${headerHtml(false)}
        ${remindOfferHtml()}
        ${mealListHtml(false)}
        <div class="fx-log">${actionsHtml(false)}</div>
        ${planAheadHtml()}
      </div>`;
    paintRings();
    // Home shows today's food too (home.js).
    if (isToday()) document.dispatchEvent(new CustomEvent("maxfit:fuel", { detail: { targets: goalNow(), day: state.day, member: state.member } }));
  }

  /** The one-time "Want reminders?" card (reminders.js): shown until they choose or say not now. */
  function remindOfferHtml() {
    if (!window.Reminders || state.stale || !Reminders.offer(MacroApi.identity().id)) return "";
    return `<section class="fuel-panel rm-offer" aria-label="Reminders">
      <p class="rm-offer__title">Want reminders?</p>
      <p class="rm-offer__text">Pick what you'd like a nudge about and when. You decide everything, and you can change it any time.</p>
      <div class="rm-actions">
        <button class="fuel-btn" type="button" data-act="remind-open">Choose reminders</button>
        <button class="fuel-btn fuel-btn--quiet" type="button" data-act="remind-later">Not now</button>
      </div></section>`;
  }

  function openReminders() {
    Reminders.open({ openSheet: openSheet, closeSheet: closeSheet, toast: toast });
  }

  /** The menu's Notifications row lands on #notifications: open the Reminders sheet (once Fuel has loaded), then go back to #fuel. */
  function openNotificationsFromLink() {
    if (window.location.hash !== "#notifications" || !window.Reminders || !state.loaded) return;
    history.replaceState(null, "", window.location.pathname + window.location.search + "#fuel");
    openReminders();
  }

  /** The same layout, empty, while the day loads. */
  function renderSkeleton() {
    els.panelFuel.innerHTML = `
      <div class="fx" aria-busy="true">
        ${headerHtml(true)}
        ${mealListHtml(true)}
        <div class="fx-log">${actionsHtml(true)}</div>
      </div>`;
  }

  // The shopping list count comes with the card's weekly tiles (week.js
  // already asks the server for it on every load), so Fuel doesn't ask twice.
  document.addEventListener("maxfit:tobuy", (e) => {
    state.toBuy = Number(e.detail) || 0;
    if (state.loaded) render();
  });

  els.panelFuel.addEventListener("change", (e) => {
    if (e.target.matches("[data-date-input]") && e.target.value) goToDay(e.target.value);
  });

  // ---------------------------------------------------------------------------
  // Swipe a food or a logged meal left to delete it (2026-12-15). A short swipe shows the red Delete, a
  // long one deletes straight away, and Undo is always in the toast. Touch and mouse both work; a swipe
  // never also counts as a tap (swipedRecently); scrolling up and down is untouched (touch-action: pan-y).
  // ---------------------------------------------------------------------------

  const SWIPE_REVEAL = 88; // px the Delete button takes
  let swipedRecently = false;
  let swipe = null;

  function closeSwipes(except) {
    els.panelFuel.querySelectorAll(".fx-swipe.is-revealed").forEach((w) => {
      if (w === except) return;
      w.classList.remove("is-revealed");
      w.querySelector(".fx-swipe__face").style.transform = "";
    });
  }

  /** Slides a row away, then deletes (the delete itself shows the Undo). */
  function removeRow(wrap, ids) {
    if (wrap) {
      wrap.classList.add("is-removing");
      wrap.querySelector(".fx-swipe__face").style.transform = "translateX(-110%)";
    }
    setTimeout(() => deleteLog(ids), wrap ? 180 : 0);
  }

  els.panelFuel.addEventListener("pointerdown", (e) => {
    const face = e.target.closest(".fx-swipe__face");
    if (!face || (e.pointerType === "mouse" && e.button !== 0)) {
      if (!e.target.closest(".fx-swipe")) closeSwipes();
      return;
    }
    const wrap = face.parentElement;
    closeSwipes(wrap);
    swipe = { face, wrap, x0: e.clientX, y0: e.clientY, base: wrap.classList.contains("is-revealed") ? -SWIPE_REVEAL : 0, dx: 0, moved: false };
  });

  els.panelFuel.addEventListener("pointermove", (e) => {
    if (!swipe) return;
    const dx = e.clientX - swipe.x0;
    const dy = e.clientY - swipe.y0;
    if (!swipe.moved) {
      if (Math.abs(dy) > 10 && Math.abs(dy) > Math.abs(dx)) {
        swipe = null; // they're scrolling
        return;
      }
      if (Math.abs(dx) < 8) return;
      swipe.moved = true;
      swipe.wrap.classList.add("is-dragging");
      try {
        swipe.face.setPointerCapture(e.pointerId);
      } catch (err) {
        // A mouse drag still works without capture.
      }
    }
    swipe.dx = dx;
    const width = swipe.face.offsetWidth;
    const x = Math.max(-width, Math.min(0, swipe.base + dx));
    swipe.face.style.transform = `translateX(${x}px)`;
  });

  function endSwipe(e) {
    if (!swipe) return;
    const s2 = swipe;
    swipe = null;
    if (!s2.moved) return;
    s2.wrap.classList.remove("is-dragging");
    swipedRecently = true;
    setTimeout(() => (swipedRecently = false), 350); // the click that follows a swipe is not a tap
    const x = s2.base + s2.dx;
    const width = s2.face.offsetWidth;
    if (x < -width * 0.55) {
      removeRow(s2.wrap, s2.wrap.querySelector(".fx-swipe__del").dataset.ids.split(","));
    } else if (x < -SWIPE_REVEAL / 2) {
      s2.wrap.classList.add("is-revealed");
      s2.face.style.transform = `translateX(${-SWIPE_REVEAL}px)`;
    } else {
      s2.wrap.classList.remove("is-revealed");
      s2.face.style.transform = "";
    }
  }
  els.panelFuel.addEventListener("pointerup", endSwipe);
  els.panelFuel.addEventListener("pointercancel", endSwipe);

  els.panelFuel.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-act]");
    if (!btn) return;
    const act = btn.dataset.act;
    if (act === "retry") load();
    else if (act === "day-prev" || act === "day-next") changeDay(act === "day-prev" ? -1 : 1);
    else if (act === "day-pick") goToDay(btn.dataset.date);
    else if (act === "scan") {
      state.addMeal = null;
      openScanChooser();
    } else if (act === "meal-add") addToMeal(btn.dataset.meal);
    else if (act === "food-edit") {
      if (swipedRecently) return;
      const entry = state.day && state.day.entries.find((x) => x.id === btn.dataset.id);
      if (entry) openEdit(entry);
    } else if (act === "log-toggle") {
      if (swipedRecently) return;
      const k = btn.dataset.key;
      if (state.openGroups.has(k)) state.openGroups.delete(k);
      else state.openGroups.add(k);
      render();
    } else if (act === "swipe-del") removeRow(btn.closest(".fx-swipe"), btn.dataset.ids.split(","));
    else if (act === "ask") openChat();
    else if (act === "share-day") openShareDay();
    else if (act === "photo-view") openMealPhoto(btn.dataset.photo);
    else if (act === "mealplan") {
      if (diamondOn()) MealPlan.open(mealPlanCtx());
      else openUpsell({ reason: "plan" });
    } else if (act === "shopping") {
      if (goldOn()) MealPlan.openList(mealPlanCtx());
      else openUpsell({ reason: "list" });
    }
    else if (act === "progress") openProgress();
    else if (act === "settings") openSettings();
    else if (act === "remind-open") {
      Reminders.dismissOffer(MacroApi.identity().id);
      render();
      openReminders();
    } else if (act === "remind-later") {
      Reminders.dismissOffer(MacroApi.identity().id);
      render();
    }
    else if (act === "targets") openTargets();
    else if (act === "plans") openUpsell();
    else if (act === "balance-info") openBalanceInfo();
    else if (act === "scale-yes" || act === "scale-no") answerScale(act === "scale-yes", btn);
    else if (act === "cardio-add") openCardio();
    else if (act === "cardio-del") removeCardio(btn.dataset.id);
  });

  // ---------------------------------------------------------------------------
  // Cardio (2026-12-21, Max: "a cardio slider... I played touch footy for 45 minutes on a training day, that should give
  // me a little more leniency"). It lives in Fuel, not Train, because it changes Fuel's numbers and Fuel's sheet is the
  // private one. Everyone can log a session; only members exempt from the scope-of-practice limits get an estimate
  // added to that day's target (MacroCore.cardioKcal, worked out on the server from their latest weigh-in).
  // ---------------------------------------------------------------------------
  const CARDIO_ACTIVITIES = ["Touch footy", "Run", "Bike", "Swim", "Walk", "Boxing", "Sport", "Other"];

  function cardioOn(date) {
    return (state.cardio || []).filter((c) => c.date === date);
  }

  /** The Cardio panel under the macro bars: the day's sessions and "Add cardio" (today and the 7 days before only). */
  function cardioPanelHtml() {
    const today = MacroCore.sydneyDate();
    if (state.viewDate < MacroCore.addDays(today, -7)) return "";
    const list = cardioOn(state.viewDate);
    const extraOn = scopeExempt() && !hideKcal();
    const rows = list
      .map((c) => {
        const z = MacroCore.CARDIO_ZONES[c.zone - 1];
        return `<li class="fx-cardio__row">
          <span class="fx-cardio__what"><b>${esc(c.activity)}</b><span>${int(c.minutes)} min · ${esc(z ? z.name : "Zone " + c.zone)}${extraOn && c.kcal > 0 ? ` · +${int(c.kcal)} kcal` : ""}</span></span>
          <button class="fx-cardio__del" type="button" data-act="cardio-del" data-id="${esc(c.id)}" aria-label="Remove ${esc(c.activity)}">${MaxSvg("x", 22)}</button>
        </li>`;
      })
      .join("");
    return `<section class="panel fx-cardio" aria-label="Cardio">
      <div class="fx-cardio__head"><h2>Cardio</h2>
        <button class="fx-cardio__add" type="button" data-act="cardio-add">${MaxSvg("plus", 20)} Add cardio</button></div>
      ${rows ? `<ul class="fx-cardio__list">${rows}</ul>` : `<p class="fx-cardio__empty">Played sport or did some cardio? Add it here.</p>`}
    </section>`;
  }

  /** The "Log cardio" sheet: what, how long (slider and steppers), how hard (zone slider), with a live estimate. */
  function openCardio() {
    const date = state.viewDate;
    const extraOn = scopeExempt() && !hideKcal();
    const zoneTicks = MacroCore.CARDIO_ZONES.map((z) => `<span>${z.zone}</span>`).join("");
    openSheet(
      `<h2 class="fuel-sheet__title" id="fuelSheetTitle">Log cardio</h2>
       <p class="tg-info">${isToday() ? "For today." : `For ${esc(dayText(date, { weekday: "long", day: "numeric", month: "long" }))}.`}</p>
       <p class="card__label">What was it?</p>
       <div class="rm-days cd-acts">${CARDIO_ACTIVITIES.map((a, i) => `<button class="rm-day" type="button" data-cd-act="${esc(a)}" aria-pressed="${i === 0}">${esc(a)}</button>`).join("")}</div>
       <input class="fuel-input cd-name" data-cd-name type="text" maxlength="40" value="${esc(CARDIO_ACTIVITIES[0])}" aria-label="Activity name" hidden />
       <p class="card__label">How long?</p>
       <div class="cd-mins">
         <button class="cd-step" type="button" data-cd-step="-5" aria-label="5 minutes less">−</button>
         <b class="num cd-mins__num" data-cd-mins-text>45 min</b>
         <button class="cd-step" type="button" data-cd-step="5" aria-label="5 minutes more">+</button>
       </div>
       <input class="cd-range" data-cd-mins type="range" min="5" max="180" step="5" value="45" aria-label="Minutes" />
       <p class="card__label">How hard?</p>
       <input class="cd-range cd-range--zone" data-cd-zone type="range" min="1" max="5" step="1" value="3" aria-label="Intensity zone" />
       <div class="cd-ticks" aria-hidden="true">${zoneTicks}</div>
       <p class="cd-zone" data-cd-zone-text></p>
       <p class="tg-info cd-est" data-cd-est></p>
       <p class="fuel-error" data-cd-err hidden></p>
       <button class="fuel-btn" type="button" data-cd-save>Save cardio</button>
       <button class="fuel-btn fuel-btn--quiet" type="button" data-close>Cancel</button>`,
      (body) => {
        const name = body.querySelector("[data-cd-name]");
        const mins = body.querySelector("[data-cd-mins]");
        const minsText = body.querySelector("[data-cd-mins-text]");
        const zone = body.querySelector("[data-cd-zone]");
        const zoneText = body.querySelector("[data-cd-zone-text]");
        const est = body.querySelector("[data-cd-est]");
        const err = body.querySelector("[data-cd-err]");
        const acts = Array.from(body.querySelectorAll("[data-cd-act]"));
        const paint = () => {
          const m = Number(mins.value);
          const z = MacroCore.CARDIO_ZONES[Number(zone.value) - 1];
          minsText.textContent = `${m} min`;
          zoneText.innerHTML = `<b>${esc(z.name)}</b>: ${esc(z.feel)}`;
          if (!scopeExempt()) est.textContent = "Saved for your own records. It doesn't change your daily targets.";
          else if (!extraOn) est.textContent = "Fuel adds a little to this day's targets for it.";
          else if (!(state.cardioKg > 0)) est.textContent = "Weigh in once and Fuel can add an estimate for cardio to your targets.";
          else est.textContent = `Adds about ${int(MacroCore.cardioKcal({ zone: z.zone, minutes: m }, state.cardioKg))} kcal to this day's target. An estimate from the zone, the time and your latest weigh-in.`;
        };
        acts.forEach((b) =>
          b.addEventListener("click", () => {
            acts.forEach((x) => x.setAttribute("aria-pressed", String(x === b)));
            const other = b.dataset.cdAct === "Other";
            name.hidden = !other;
            name.value = other ? "" : b.dataset.cdAct;
            if (other) name.focus();
          })
        );
        body.querySelectorAll("[data-cd-step]").forEach((b) =>
          b.addEventListener("click", () => {
            mins.value = String(Math.min(180, Math.max(5, Number(mins.value) + Number(b.dataset.cdStep))));
            paint();
          })
        );
        mins.addEventListener("input", paint);
        zone.addEventListener("input", paint);
        paint();
        body.querySelector("[data-cd-save]").addEventListener("click", async (e) => {
          const btn = e.currentTarget;
          const activity = name.value.trim() || "Cardio";
          btn.disabled = true;
          btn.textContent = "Saving…";
          try {
            const data = await MacroApi.call("cardioSave", { date: date, activity: activity, zone: Number(zone.value), minutes: Number(mins.value) });
            if (state.viewDate === date) applyPlan(data);
            else if (data.cardio) state.cardio = data.cardio;
            closeSheet();
            render();
            toast(data.noWeight ? `${activity} saved. Weigh in so Fuel can add it to your targets.` : `${activity} saved`);
          } catch (err2) {
            btn.disabled = false;
            btn.textContent = "Save cardio";
            err.textContent = err2.message;
            err.hidden = false;
          }
        });
      }
    );
  }

  /** Removes one session, with Undo (it's saved again as it was). */
  async function removeCardio(id) {
    const c = (state.cardio || []).find((x) => x.id === id);
    if (!c) return;
    const date = state.viewDate;
    try {
      const data = await MacroApi.call("cardioDelete", { cardio_id: id, date: date });
      if (state.viewDate === date) applyPlan(data);
      render();
      toast(`Removed ${c.activity}`, async () => {
        try {
          const back = await MacroApi.call("cardioSave", { date: c.date, activity: c.activity, zone: c.zone, minutes: c.minutes });
          if (state.viewDate === date) applyPlan(back);
          render();
        } catch (err2) {
          toast(err2.message);
        }
      });
    } catch (err) {
      toast(err.message);
    }
  }

  // ---------------------------------------------------------------------------
  // Scale check (2026-12-22, Max said yes): the server offers 100 kcal a day more or less when the 7-day average weight has
  // been more than 0.25 kg a week off their goal pace for two weeks running. Nothing changes until they accept it.
  // ---------------------------------------------------------------------------
  function paceText(pace) {
    if (!pace) return "holding steady";
    return `${pace < 0 ? "losing" : "gaining"} ${kgText(Math.abs(pace))} kg a week`;
  }

  function weekMoveText(kg) {
    if (Math.abs(kg) < 0.05) return "no change";
    return `${kg < 0 ? "down" : "up"} ${kgText(Math.abs(kg))} kg`;
  }

  function scaleOfferHtml() {
    const o = state.scaleOffer;
    if (!o || !isToday()) return "";
    const more = o.direction === "up";
    const amount = hideKcal() ? (more ? "a little more food each day" : "a little less food each day") : `${int(o.kcal)} kcal ${more ? "more" : "less"} a day`;
    const nums =
      hideKcal() || !o.next
        ? ""
        : `<p class="fx-scale__nums">Training days ${int(o.now.kcal)} → <b>${int(o.next.kcal)}</b> kcal${o.next.rest_kcal ? ` · rest days ${int(o.now.rest_kcal)} → <b>${int(o.next.rest_kcal)}</b> kcal` : ""}</p>`;
    return `<section class="panel fx-scale" aria-label="Weight trend">
      <h2>Your weight trend</h2>
      <p>Your 7-day average was ${weekMoveText(o.weeks[0])} and then ${weekMoveText(o.weeks[1])} over the last two weeks. Your goal is ${paceText(o.pace)}. Fuel suggests ${amount}, from carbs and fat.</p>
      ${nums}
      <div class="fx-scale__actions">
        <button class="fuel-btn" type="button" data-act="scale-yes">${hideKcal() ? (more ? "Eat a little more" : "Eat a little less") : `${more ? "Add" : "Take off"} ${int(o.kcal)} kcal`}</button>
        <button class="fuel-btn fuel-btn--quiet" type="button" data-act="scale-no">Not now</button>
      </div>
    </section>`;
  }

  async function answerScale(accept, btn) {
    btn.disabled = true;
    try {
      const data = await MacroApi.call("scaleCheckAnswer", { accept: accept, date: state.viewDate });
      if (data.targets) state.targets = data.targets;
      if (data.restPlan !== undefined) state.restPlan = data.restPlan || null;
      applyPlan(data);
      state.scaleOffer = null;
      render();
      toast(accept ? "Targets updated. Fuel will check your trend again in two weeks." : "No change. Fuel will check again in two weeks.");
    } catch (err) {
      btn.disabled = false;
      toast(err.message);
    }
  }

  /** What the weekly balance tag means, in plain numbers. Neutral words only. */
  function openBalanceInfo() {
    const d = planOn(MacroCore.sydneyDate());
    const b = d && d.balance;
    if (!b) return;
    const today = MacroCore.sydneyDate();
    const monday = MacroCore.mondayOf(today);
    const dayName = (ymd) => dayText(ymd, { weekday: "long" });
    const before =
      today === monday
        ? "It's Monday, so the week starts fresh: today is your normal number."
        : `This week: ${int(b.weekEatenBefore)} kcal eaten ${today === MacroCore.addDays(monday, 1) ? "Monday" : `Monday to ${esc(dayName(MacroCore.addDays(today, -1)))}`}, of ${int(b.weekTarget)} for the whole week. Days with nothing logged count as on target.`;
    const after = today === monday ? "" : `<p class="tg-info">The rest is spread over ${today === MacroCore.addDays(monday, 6) ? "today" : `${esc(dayName(today))} to Sunday`}, never more than 10% off a normal day. Today is ${int(b.adjusted)} kcal instead of ${int(b.base)}.</p>`;
    openSheet(
      `<h2 class="fuel-sheet__title" id="fuelSheetTitle">Weekly balance</h2>
       <p class="tg-info">${before}</p>
       ${after}
       <p class="tg-info">Each day still counts as a green day against its own normal number. You can switch this off in Settings, Your targets.</p>
       <button class="fuel-btn fuel-btn--quiet" type="button" data-close>Close</button>`
    );
  }

  // ---------------------------------------------------------------------------
  // Snack ideas (free, no AI). Rebuilt 2026-10-29 for scope of practice:
  // a fixed list of general healthy snacks at standard serves, in line with
  // the Australian Dietary Guidelines. Nothing here is sized to the client's
  // targets or to what's left today; they log a standard serve and can
  // change the amount on the confirm screen.
  // ---------------------------------------------------------------------------

  // [name, standard serve, grams, kcal, protein, carbs, fat] (FSANZ values, rounded)
  const SNACK_IDEAS = [
    ["Apple", "1 medium", 150, 78, 0.5, 18, 0.2],
    ["Banana", "1 medium", 120, 107, 1.3, 24, 0.4],
    ["Greek yoghurt, natural", "1 tub (170 g)", 170, 165, 15, 7, 8.5],
    ["Boiled eggs", "2 eggs", 100, 140, 12.5, 0.5, 10],
    ["Unsalted mixed nuts", "small handful (30 g)", 30, 180, 6, 4, 16],
    ["Veggie sticks with hummus", "1 cup veg, 2 tbsp hummus", 140, 130, 3.8, 11, 7.7],
    ["Wholegrain crackers with cheese", "4 crackers, 1 slice cheese", 40, 165, 7, 13, 9.6],
    ["Reduced-fat milk", "1 glass (250 mL)", 250, 118, 8.5, 12.5, 3],
    ["Wholegrain toast with peanut butter", "1 slice, 1 tbsp", 60, 220, 9, 19, 11],
    ["Tuna in springwater", "1 small tin (95 g)", 95, 105, 24, 0, 1],
  ];

  let shownIdeas = []; // the snack ideas currently on screen, for their Log buttons

  function ideaMacros(t) {
    return `${int(t.protein_g)}g protein${hideKcal() ? "" : ` · ${int(t.kcal)} kcal`}`;
  }

  /** Four general snack ideas, a different four each day. */
  function suggestionsHtml(limit) {
    const n = Math.min(limit || 4, SNACK_IDEAS.length);
    const day = Number(String(MacroCore.sydneyDate()).replace(/-/g, "")) || 0;
    shownIdeas = [];
    for (let i = 0; i < n; i++) {
      const [name, serve, grams, kcal, p, c, f] = SNACK_IDEAS[(day + i * 3) % SNACK_IDEAS.length];
      const per100 = MacroCore.per100From({ kcal: kcal, protein_g: p, carbs_g: c, fat_g: f }, grams);
      shownIdeas.push({ label: `${name} (${serve})`, items: [{ name: name, grams: grams, per100: per100 }], totals: { kcal, protein_g: p, carbs_g: c, fat_g: f } });
    }
    return `
      <div class="fuel-panel fuel-ideas">
        <span class="card__label card__label--red">Snack ideas</span>
        <p class="fuel-ideas__headline">General ideas at standard serves. Change the amount when you log it.</p>
        ${shownIdeas
          .map(
            (idea, i) => `
          <div class="fuel-idea">
            <span>
              <span class="fuel-idea__label">${esc(idea.label)}</span>
              <span class="fuel-entry__meta">${ideaMacros(idea.totals)}</span>
            </span>
            <button class="fuel-idea__log" type="button" data-act="log-idea" data-i="${i}">Log</button>
          </div>`
          )
          .join("")}
      </div>`;
  }

  async function logIdea(btn) {
    const idea = shownIdeas[Number(btn.dataset.i)];
    if (!idea || state.busy) return;
    state.busy = true;
    btn.disabled = true;
    const meal = defaultMeal();
    try {
      const items = idea.items.map((p) => ({ name: p.name, grams: p.grams, per100: p.per100, source: "suggestion" }));
      const ids = await addItems(items, meal, undefined, { name: idea.name });
      toast(`Added to ${MEAL_SHORT[meal]}`, () => undoAdd(ids));
    } catch (err) {
      btn.disabled = false;
      toast(err.message);
    } finally {
      state.busy = false;
    }
  }

  // ---------------------------------------------------------------------------
  // Toast
  // ---------------------------------------------------------------------------

  let toastTimer;
  function toast(message, undo) {
    clearTimeout(toastTimer);
    els.toast.innerHTML = `<span>${esc(message)}</span>${undo ? '<button type="button">Undo</button>' : ""}`;
    els.toast.hidden = false;
    if (undo) {
      els.toast.querySelector("button").addEventListener("click", () => {
        els.toast.hidden = true;
        undo();
      });
    }
    toastTimer = setTimeout(() => {
      els.toast.hidden = true;
    }, undo ? 5000 : 3000);
  }

  // ---------------------------------------------------------------------------
  // Logging
  // ---------------------------------------------------------------------------

  function payloadItem(item) {
    return {
      name: item.name,
      grams: Number(item.grams),
      per100: item.per100,
      source: item.source || "manual",
      confidence: item.confidence || "",
    };
  }

  /** Adds items to the day on screen. Returns the ids of the new entries (for Undo). */
  async function addItems(items, meal, date, group) {
    // The day still on its way from the server may already hold this meal: let it land first.
    for (let waited = 0; state.loading && state.stale && waited < 12000; waited += 150) await new Promise((r) => setTimeout(r, 150));
    const before = new Set((state.day ? state.day.entries : []).map((x) => x.id));
    const data = await MacroApi.call("addEntries", {
      log_date: date || state.viewDate,
      meal: meal,
      items: items.map(payloadItem),
      // The foods added together are one logged meal: the name it was logged under, and (for an Undo) the id it had.
      ...(group && group.name ? { group: group.name } : {}),
      ...(group && group.id ? { group_id: group.id } : {}),
    });
    state.day = data.day;
    state.addMeal = null;
    if (data.recent) state.recent = data.recent;
    render();
    return data.day.entries.filter((x) => !before.has(x.id)).map((x) => x.id);
  }

  /** Deletes a whole logged meal (the bin on its panel). Undo puts the same foods back in the same meal and day. */
  async function deleteLog(ids) {
    const day = state.day;
    const gone = day ? day.entries.filter((e) => ids.includes(e.id)) : [];
    if (!gone.length) return;
    const date = state.viewDate;
    const meal = gone[0].meal;
    const items = gone.map((e) => ({ name: e.name, grams: e.grams, per100: e.per100, source: e.source, confidence: e.confidence }));
    const group = { name: gone[0].group_name || "", id: gone[0].group_id || "" };
    // The photo belongs to the whole meal: it goes only when every food of that meal is deleted.
    const photoOf = window.MealPhotos ? MealPhotos.forIds(ids) : null;
    const keptPhoto = photoOf && photoOf.ids.every((i) => ids.includes(i)) ? await MealPhotos.take(ids) : null;
    try {
      for (const id of ids) {
        const data = await MacroApi.call("deleteEntry", { entryId: id });
        if (state.viewDate === date) state.day = data.day;
      }
    } catch (err) {
      toast(err.message);
    }
    render();
    toast(gone.length === 1 ? `Deleted ${gone[0].name}` : `Deleted ${group.name || MEAL_SHORT[meal]}`, async () => {
      try {
        const back = await addItems(items, meal, date, group);
        if (keptPhoto && back.length) await MealPhotos.restore(keptPhoto, back);
        render();
      } catch (err) {
        toast(err.message);
      }
    });
  }

  async function undoAdd(ids) {
    for (const id of ids) {
      try {
        const data = await MacroApi.call("deleteEntry", { entryId: id });
        state.day = data.day;
      } catch (err) {
        // Already gone is fine.
      }
    }
    render();
  }

  // ---------------------------------------------------------------------------
  // Bottom sheet
  // ---------------------------------------------------------------------------

  let sheetCleanup = null;

  function openSheet(html, onMount) {
    if (sheetCleanup) {
      sheetCleanup();
      sheetCleanup = null;
    }
    delete els.sheet.dataset.locked;
    // A fresh element each time, so listeners from the previous sheet
    // (added in onMount) can't pile up and fire twice.
    const fresh = els.sheetBody.cloneNode(false);
    els.sheetBody.replaceWith(fresh);
    els.sheetBody = fresh;
    els.sheetBody.innerHTML = html;
    els.sheet.hidden = false;
    document.body.style.overflow = "hidden";
    if (onMount) sheetCleanup = onMount(els.sheetBody) || null;
  }

  function closeSheet() {
    delete els.sheet.dataset.locked;
    if (sheetCleanup) {
      sheetCleanup();
      sheetCleanup = null;
    }
    els.sheet.hidden = true;
    els.sheetBody.innerHTML = "";
    document.body.style.overflow = "";
    state.confirm = null;
    if (!state.keepBacklog) state.backlog = null; // closing the sheet by hand stops the run of photos
  }

  // A locked sheet (the first-open note) only closes from its own button.
  els.sheet.addEventListener("click", (e) => {
    if (els.sheet.dataset.locked && e.target.closest(".fuel-sheet__backdrop")) return;
    if (e.target.closest("[data-close]")) closeSheet();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !els.sheet.hidden && !els.sheet.dataset.locked) closeSheet();
  });

  function sheetLoading(text, kind) {
    openSheet(fuelLoadingHtml_(text));
    if (window.startFakeProgress) window.startFakeProgress(els.sheetBody.querySelector(".fuel-loading"), kind);
  }

  function sheetError(title, message, buttons) {
    openSheet(
      `<h2 class="fuel-sheet__title" id="fuelSheetTitle">${esc(title)}</h2>
       <p class="fuel-error">${esc(message)}</p>
       ${buttons || ""}
       <button class="fuel-btn fuel-btn--quiet" type="button" data-close>Close</button>`,
      (body) => {
        body.querySelectorAll("[data-retry]").forEach((b) =>
          b.addEventListener("click", () => {
            const kind = b.dataset.retry;
            if (kind === "barcode") openBarcode();
            else if (kind === "describe") openDescribe(lastDescribed);
            else if (kind === "scantype") openScanForm(null);
            else pickPhoto(kind, true);
          })
        );
      }
    );
  }

  // ---------------------------------------------------------------------------
  // Scan chooser + photos
  // ---------------------------------------------------------------------------

  /** Fuel AI (scans, Describe it): API key on the server AND Gold or Diamond (paid, free month or trial), or pay-as-you-go uses. */
  function fuelAi() {
    return state.aiEnabled && (!!(state.plan && state.plan.access) || credits() > 0);
  }

  /** Pay-as-you-go AI uses left (2026-11-02). They never run out by date. */
  function credits() {
    const a = state.aiToday;
    if (a && a.credits != null) return Number(a.credits) || 0;
    return (state.plan && Number(state.plan.credits)) || 0;
  }

  /** Diamond's features (Food Q&A, the meal planner): Diamond, while they have pay-as-you-go uses, or "Full access, no client guardrails" (2026-12-09 — that switch means full access, not just looser content). */
  function diamondOn() {
    return scopeExempt() || (fuelAi() && (tier() === "diamond" || credits() > 0));
  }

  /** No plan of their own, just pay-as-you-go uses. */
  function paygOnly() {
    return credits() > 0 && !(state.plan && state.plan.access);
  }

  /** The shopping list: Gold and up, pay-as-you-go uses, or full access. */
  function goldOn() {
    return scopeExempt() || (fuelAi() && (MacroCore.tierRank(tier()) >= MacroCore.tierRank("gold") || credits() > 0));
  }

  const TIER_NAMES = { silver: "Silver", gold: "Gold", diamond: "Diamond" };
  // What the plans sheet shows. Yearly is 3 months free (pay for 9, get 12);
  // `save` is 12 months minus the yearly price. Keep in step with Stripe.
  const TIER_PRICES = {
    gold: { month: "$5.99", year: "$53.99", save: "$17.89" },
    diamond: { month: "$9.99", year: "$89.99", save: "$29.89" },
  };
  const PAID_TIERS = ["gold", "diamond"];

  /** "silver" | "gold" | "diamond". An old "platinum" (retired 10 Oct 2026) is Diamond. */
  function tier() {
    const t = (state.plan && state.plan.tier) || (fuelAi() ? "gold" : "silver");
    return t === "platinum" ? "diamond" : t;
  }

  /** Food Q&A is Diamond (paying, a free month from Max, or the free week) or pay as you go. */
  function askFuelOn() {
    return diamondOn();
  }

  /** None of today's plan uses left and no pay-as-you-go uses either. */
  function aiUsedUp() {
    return fuelAi() && !!state.aiToday && state.aiToday.left <= 0 && credits() <= 0;
  }

  /** After any AI call: the server's fresh count, onto the meter. */
  function setAiToday(ai) {
    if (!ai) return;
    state.aiToday = ai;
    if (state.plan && ai.tier) state.plan.tier = ai.tier;
    render();
  }

  /** "3 of 5 AI uses left today", plus any pay-as-you-go uses. */
  function aiLeftText() {
    const a = state.aiToday;
    if (a && a.unlimited) return "Unlimited AI uses";
    const n = credits();
    const payg = n ? `${n} pay-as-you-go use${n === 1 ? "" : "s"}` : "";
    if (!a || !a.limit) return n ? `${n} AI use${n === 1 ? "" : "s"} left` : "";
    const daily = a.left > 0 ? `${a.left} of ${a.limit} AI uses left today` : `All ${a.limit} AI uses used today`;
    return payg ? `${daily} · ${payg}` : a.left > 0 ? daily : daily + " · back at midnight";
  }

  /** "23 Oct", or "23 Oct 2027" when it isn't this year (yearly plans). */
  function fmtDate(ymd) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(ymd || ""))) return "";
    const [y, m, d] = ymd.split("-").map(Number);
    const opts = { day: "numeric", month: "short", timeZone: "UTC" };
    if (String(y) !== MacroCore.sydneyDate().slice(0, 4)) opts.year = "numeric";
    return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("en-AU", opts);
  }

  /** "Diamond free trial · 5 days left", "Gold · renews 23 Oct", … or "" when Fuel AI is off for everyone. */
  function planText() {
    const p = state.plan;
    if (!state.aiEnabled || !p) return "";
    if (p.friend) return "Friend" + (credits() > 0 ? " · pay as you go" : "");
    if (p.kind === "owner") return "Owner · unlimited";
    const name = TIER_NAMES[tier()] || "Gold";
    if (p.kind === "paid") {
      const yearly = p.interval === "year" ? " · yearly" : "";
      return p.until ? `${name} · renews ${fmtDate(p.until)}${yearly}` : `${name} is on${yearly}`;
    }
    if (p.kind === "comp") return `${name} · free until ${fmtDate(p.until)} (from Max)`;
    if (p.kind === "trial") return `${name} free trial · ${p.daysLeft} day${p.daysLeft === 1 ? "" : "s"} left`;
    if (credits() > 0) return "Pay as you go";
    if (p.kind === "lapsed") return "Your subscription has ended, so you're on Silver";
    if (p.kind === "trial_over") return "Your free week has finished, so you're on Silver";
    return "Silver";
  }

  function openScanChooser() {
    // Photo, label and Describe it need the Claude API key on the server;
    // without it only the free ways in (barcode and search) are shown.
    const ai = state.aiEnabled;
    const locked = ai && !fuelAi();
    const usedUp = aiUsedUp();
    const sub = !ai
      ? "Scan a barcode, or search for it and set the amount."
      : locked
      ? "Barcodes, search and saved meals are free. Photo, label and Describe it come with Gold, or pay as you go."
      : [planText(), aiLeftText()].filter(Boolean).join(" · ");
    const aiTag = (label) => (locked ? "Gold" : usedUp ? "None left today" : label);
    const aiClass = locked || usedUp ? " is-locked" : "";
    openSheet(
      `<h2 class="fuel-sheet__title" id="fuelSheetTitle">Add food</h2>
       <p class="fuel-sheet__sub">${esc(sub)}</p>
       <div class="fuel-modes">
         ${ai ? `<button class="fuel-mode${aiClass}" type="button" data-mode="meal">${ICONS.camera}Photo<small>${aiTag("Snap your meal")}</small></button>` : ""}
         ${ai ? `<button class="fuel-mode${aiClass}" type="button" data-mode="describe">${ICONS.pen}Describe<small>${aiTag("Type what you ate")}</small></button>` : ""}
         ${ai ? `<button class="fuel-mode${aiClass}" type="button" data-mode="label">${ICONS.label}Label<small>${aiTag("Nutrition panel")}</small></button>` : ""}
         <button class="fuel-mode" type="button" data-mode="barcode">${ICONS.barcode}Barcode<small>Packaged food</small></button>
         <button class="fuel-mode" type="button" data-mode="search">${ICONS.search}Search<small>Foods &amp; saved meals</small></button>
         ${ai ? `<button class="fuel-mode${aiClass}" type="button" data-mode="fridge">${ICONS.fridge}What can I make?<small>${aiTag("Photo of your fridge")}</small></button>` : ""}
       </div>
       ${ai && !locked && !usedUp ? '<button class="fuel-btn fuel-btn--quiet" type="button" data-mode="library">Upload meal photos, to log earlier meals</button>' : ""}`,
      (body) => {
        body.querySelectorAll("[data-mode]").forEach((b) =>
          b.addEventListener("click", () => {
            const mode = b.dataset.mode;
            // input.click() has to happen inside this tap handler, or
            // iOS Safari won't open the camera.
            if (mode === "barcode") openBarcode();
            else if (mode === "search") openSearch();
            else if (locked || usedUp) openUpsell(usedUp ? { reason: "limit" } : undefined);
            else if (mode === "fridge") openFridge();
            else if (mode === "describe") openDescribe();
            else if (mode === "library") pickBacklog();
            else pickPhoto(mode, true);
          })
        );
      }
    );
  }

  /** "Describe it": type what you ate, and the AI estimates it (1 AI use, the cheaper text model). */
  function openDescribe(text) {
    openSheet(
      `<h2 class="fuel-sheet__title" id="fuelSheetTitle">Describe it</h2>
       <p class="fuel-sheet__sub">What did you eat? Add amounts or where it's from if you know them.</p>
       <textarea class="fuel-input fuel-note" data-describe rows="3" maxlength="300" placeholder="e.g. Chicken wrap from Subway and a large flat white" aria-label="What you ate">${esc(text || "")}</textarea>
       <button class="fuel-btn" type="button" data-go>Work it out</button>
       <p class="fuel-disclaimer">${esc(aiLeftText())}</p>`,
      (body) => {
        const box = body.querySelector("[data-describe]");
        body.querySelector("[data-go]").addEventListener("click", () => {
          const t = box.value.trim();
          if (!t) {
            box.focus();
            return;
          }
          describeMeal(t);
        });
      }
    );
  }

  let lastDescribed = ""; // so "Try again" keeps what they typed

  async function describeMeal(text) {
    lastDescribed = text;
    sheetLoading("Working it out", "describe");
    let data;
    try {
      data = await MacroApi.call("describe", { text: text }, { timeoutMs: 60000 });
    } catch (err) {
      if (err.code === "no_plan" || err.code === "limit") {
        if (err.code === "no_plan" && state.plan) state.plan.access = false;
        openUpsell({ reason: err.code === "limit" ? "limit" : "", message: err.message });
        return;
      }
      sheetError("Hmm", err.message, '<button class="fuel-btn" type="button" data-retry="describe">Try again</button>');
      return;
    }
    setAiToday(data.aiToday);
    const meal = data.meal;
    if (!meal.items.length) {
      sheetError("Nothing to log", meal.meal_guess || "Couldn't find any food in that.", '<button class="fuel-btn" type="button" data-retry="describe">Try again</button>');
      return;
    }
    openConfirm({ title: meal.meal_guess || "Your meal", source: "describe", items: meal.items });
  }

  // ---------------------------------------------------------------------------
  // Search and "Enter the numbers" (free, no AI)
  // ---------------------------------------------------------------------------

  /** Saved meals, favourites, recent foods, then Max's Foods list, each name once. */
  function searchPool() {
    const seen = {};
    const out = [];
    (state.meals || []).forEach((m) => out.push({ kind: "meal", name: m.name, meal: m }));
    const add = (kind, name, item, meta) => {
      const key = String(name).toLowerCase();
      if (!name || seen[key]) return;
      seen[key] = true;
      out.push({ kind: kind, name: String(name), item: item, meta: meta });
    };
    const fromLog = (x) => ({ name: x.name, grams: x.grams, per100: x.per100, source: isServes(x) ? "quick" : "manual" });
    (state.favourites || []).forEach((f) => add("fav", f.name, fromLog(f)));
    (state.recent || []).forEach((r) => add("recent", r.name, fromLog(r)));
    (state.foods || []).forEach((f) =>
      add(
        "food",
        f.name,
        { name: f.name, grams: f.serve_g || 100, per100: f.per100, serving_g: f.serve_g || 0, source: "manual" },
        f.serve_label || ""
      )
    );
    return out;
  }

  function searchRowHtml(row, i) {
    if (row.kind === "meal") {
      const t = mealTotals(row.meal);
      return `
      <button class="fuel-entry" type="button" data-pick="${i}">
        <span>
          <span class="fuel-entry__name"><span style="color:var(--red)">${ICONS.bowl}</span> ${esc(row.name)}</span>
          <span class="fuel-entry__meta">Saved meal · ${row.meal.items.length} food${row.meal.items.length === 1 ? "" : "s"}${hideKcal() ? "" : ` · ${int(t.kcal)} kcal`}</span>
        </span>
        <span class="fuel-entry__p">${int(t.protein_g)}<small>P</small></span>
      </button>`;
    }
    const m = MacroCore.scale(row.item.per100, row.item.grams);
    const amount = row.meta ? `${row.meta} (${amountText(row.item)})` : amountText(row.item);
    return `
      <button class="fuel-entry" type="button" data-pick="${i}">
        <span>
          <span class="fuel-entry__name">${row.kind === "fav" ? `<span style="color:var(--red)">${ICONS.star}</span> ` : ""}${esc(row.name)}</span>
          <span class="fuel-entry__meta">${esc(amount)}${hideKcal() ? "" : ` · ${int(m.kcal)} kcal`}</span>
        </span>
        <span class="fuel-entry__p">${int(m.protein_g)}<small>P</small></span>
      </button>`;
  }

  /**
   * Search favourites, recent foods and Max's Foods list. opts.into = add the
   * pick to the confirm sheet that's already open ("+ Add another food").
   */
  function openSearch(opts) {
    const into = !!(opts && opts.into && state.confirm);
    const pool = searchPool();
    let shown = [];
    openSheet(
      `<h2 class="fuel-sheet__title" id="fuelSheetTitle">${into ? "Add another food" : "Search food"}</h2>
       <input class="fuel-input" type="search" data-q placeholder="Chicken, rice, banana…" aria-label="Search foods" autocomplete="off" autocapitalize="off" spellcheck="false" />
       <div class="fuel-panel fuel-search" data-results></div>
       <button class="fuel-btn fuel-btn--ghost" type="button" data-quick>Can't find it? Enter the numbers</button>
       <button class="fuel-btn fuel-btn--quiet" type="button" data-back>${into ? "Back" : "Cancel"}</button>`,
      (body) => {
        const q = body.querySelector("[data-q]");
        const results = body.querySelector("[data-results]");
        const draw = () => {
          const words = q.value.toLowerCase().split(/\s+/).filter(Boolean);
          if (words.length) {
            shown = pool.filter((r) => words.every((w) => r.name.toLowerCase().indexOf(w) >= 0)).slice(0, 40);
          } else {
            const mine = pool.filter((r) => r.kind !== "food").slice(0, 8);
            shown = mine.concat(pool.filter((r) => r.kind === "food"));
          }
          results.innerHTML = shown.length
            ? shown.map(searchRowHtml).join("")
            : `<p class="fuel-empty">Nothing called "${esc(q.value.trim())}" yet. Enter the numbers below.</p>`;
        };
        draw();
        q.addEventListener("input", draw);
        results.addEventListener("click", (e) => {
          const b = e.target.closest("[data-pick]");
          const row = b && shown[Number(b.dataset.pick)];
          if (row && row.kind === "meal") openSavedMeal(row.meal, into);
          else if (row) pickFood(Object.assign({}, row.item), into);
        });
        body.querySelector("[data-quick]").addEventListener("click", () => openQuickAdd({ into: into, name: q.value.trim() }));
        body.querySelector("[data-back]").addEventListener("click", () => (into ? renderConfirm() : closeSheet()));
      }
    );
  }

  /** A food from search or "Enter the numbers": into the open confirm sheet, or a new one. */
  function pickFood(item, into) {
    if (into && state.confirm) {
      const c = state.confirm;
      // A one-food confirm is titled after that food; with more, it's a meal.
      if (c.items.length === 1 && c.title === c.items[0].name) c.title = "Your meal";
      c.items.push(Object.assign({}, item, { grams: Math.round(Number(item.grams) || 100) }));
      renderConfirm();
    } else {
      openConfirm({ title: item.name, source: "manual", items: [item] });
    }
  }

  /** A saved meal into the confirm sheet, so today's amounts can differ. */
  function openSavedMeal(meal, into) {
    const items = meal.items.map((it) => Object.assign({}, it, { per100: Object.assign({}, it.per100) }));
    if (into && state.confirm) {
      const c = state.confirm;
      if (c.items.length === 1 && c.title === c.items[0].name) c.title = "Your meal";
      items.forEach((it) => c.items.push(Object.assign(it, { grams: Math.round(Number(it.grams) || 100) })));
      renderConfirm();
    } else {
      openConfirm({ title: meal.name, source: "manual", items: items, savedMealId: meal.id });
    }
  }

  /** For food that isn't in the list: the numbers for one serve, off a menu or pack. */
  function openQuickAdd(opts) {
    const into = !!(opts && opts.into);
    const kcalField = hideKcal()
      ? ""
      : `<label class="fuel-field"><span class="card__label">Calories</span><input class="fuel-input" name="kcal" type="number" inputmode="decimal" min="0" max="5000" placeholder="kcal" /></label>`;
    openSheet(
      `<h2 class="fuel-sheet__title" id="fuelSheetTitle">Enter the numbers</h2>
       <p class="fuel-sheet__sub">For one serve, as it says on the menu or pack. Leave out anything you don't know.</p>
       <form class="fuel-form" data-quick-form autocomplete="off">
         <label class="fuel-field"><span class="card__label">Food</span><input class="fuel-input" name="name" maxlength="80" placeholder="e.g. Chicken burrito bowl" value="${esc((opts && opts.name) || "")}" /></label>
         ${kcalField}
         <div class="fuel-fields3">
           <label class="fuel-field"><span class="card__label">Protein</span><input class="fuel-input" name="protein_g" type="number" inputmode="decimal" min="0" max="500" placeholder="g" /></label>
           <label class="fuel-field"><span class="card__label">Carbs</span><input class="fuel-input" name="carbs_g" type="number" inputmode="decimal" min="0" max="500" placeholder="g" /></label>
           <label class="fuel-field"><span class="card__label">Fat</span><input class="fuel-input" name="fat_g" type="number" inputmode="decimal" min="0" max="500" placeholder="g" /></label>
         </div>
         <p class="fuel-error" data-quick-error hidden></p>
         <button class="fuel-btn" type="submit">Next</button>
       </form>
       <button class="fuel-btn fuel-btn--quiet" type="button" data-back>Back</button>`,
      (body) => {
        const form = body.querySelector("[data-quick-form]");
        const error = body.querySelector("[data-quick-error]");
        const num = (name, max) => {
          const el = form.elements[name];
          const v = el ? Number(el.value) : 0;
          return v > 0 ? Math.min(max, Math.round(v * 10) / 10) : 0;
        };
        form.addEventListener("submit", (e) => {
          e.preventDefault();
          const name = form.elements.name.value.trim();
          const p = num("protein_g", 500);
          const c = num("carbs_g", 500);
          const f = num("fat_g", 500);
          const kcal = num("kcal", 5000) || Math.round(4 * p + 4 * c + 9 * f);
          const problem = !name ? "Give it a name." : !(kcal > 0) ? "Add the calories, or at least one of protein, carbs or fat." : "";
          if (problem) {
            error.textContent = problem;
            error.hidden = false;
            return;
          }
          pickFood({ name: name, grams: 100, per100: { kcal: kcal, protein_g: p, carbs_g: c, fat_g: f }, source: "quick" }, into);
        });
        body.querySelector("[data-back]").addEventListener("click", () => openSearch({ into: into }));
      }
    );
  }

  // ---------------------------------------------------------------------------
  // Fuel AI upsell (Stripe)
  // ---------------------------------------------------------------------------

  /**
   * The plans: Silver (free), Gold and Diamond, each monthly or yearly
   * (3 months free). opts.reason "limit" = they just ran out of today's AI
   * uses (opts.message is the server's wording); "ask" = they tapped Ask
   * Fuel, which needs Diamond.
   *
   * Anyone not paying buys through that plan's Payment Link. A paying
   * client changes plan (or monthly ↔ yearly) in Stripe's billing page,
   * never through a second checkout, so nobody pays twice.
   */
  let plansInterval = null; // the Monthly / Yearly switch while the sheet is open

  /** A Friend (2026-12-12) has no plans to buy: a few free uses a day, then friends-price top-ups. */
  function openFriendTopUp(opts) {
    const p = state.plan || {};
    const packs = p.friendsPacks || [];
    const n = credits();
    const sub = opts.reason === "limit" ? opts.message || "That's all your free AI uses for today." : "You get a few free AI uses a day. Top up when you want more.";
    openSheet(
      `<h2 class="fuel-sheet__title" id="fuelSheetTitle">AI uses</h2>
       <p class="fuel-sheet__sub">${esc(sub)}</p>
       <div class="fuel-plans">
         <div class="fuel-plan-card fuel-plan-card--payg">
           <div class="fuel-plan-card__head"><span class="fuel-tier fuel-tier--payg">Friends price</span><span class="fuel-plan-card__price">One-off</span></div>
           <p><b>No subscription.</b> Top-ups at about cost. Your free daily uses go first, then these, and they don't expire.</p>
           ${n ? `<span class="fuel-plan-card__badge">You have ${n} AI use${n === 1 ? "" : "s"}</span>` : ""}
           ${
             packs.length
               ? `<div class="fuel-packs">${packs
                   .map((pk) => `<a class="fuel-btn fuel-pack" href="${esc(pk.url)}" target="_blank" rel="noopener" data-upgrade><b>${esc(pk.price)}</b><span>${esc(pk.uses)} AI uses</span></a>`)
                   .join("")}</div>`
               : '<p class="fuel-error">Top-ups open soon. Ask Max.</p>'
           }
         </div>
       </div>
       <button class="fuel-btn fuel-btn--quiet" type="button" data-refresh>Already paid? Tap to refresh</button>`,
      (body) => {
        body.addEventListener("click", (e) => {
          if (e.target.closest("[data-upgrade]")) state.awaitingUpgrade = true;
        });
        body.querySelector("[data-refresh]").addEventListener("click", (e) => refreshPlan(e.target));
      }
    );
  }

  function openUpsell(opts) {
    opts = opts || {};
    const p = state.plan || {};
    if (p.friend) {
      openFriendTopUp(opts);
      return;
    }
    const t = tier();
    const paying = p.kind === "paid";
    const perDay = p.aiPerDay || { gold: 5, diamond: 20 };
    const links = p.links || {};
    const hasYear = PAID_TIERS.some((k) => links[k] && links[k].year);
    plansInterval = hasYear && paying && p.interval === "year" ? "year" : "month";
    const sub =
      opts.reason === "limit"
        ? opts.message || "That's all your AI uses for today."
        : opts.reason === "ask"
        ? "Food Q&A, for general questions about healthy eating, comes with Diamond or pay as you go."
        : opts.reason === "plan"
        ? "The meal planner, with a shopping list, comes with Diamond or pay as you go."
        : opts.reason === "list"
        ? "Your shopping list comes with Gold, Diamond or pay as you go."
        : p.kind === "trial_over" || p.kind === "lapsed"
        ? planText() + "."
        : "Track what you eat with photo scans, and plan ahead. Cancel any time.";
    const badge = (text) => `<span class="fuel-plan-card__badge">${esc(text)}</span>`;
    const days = (n) => `${n} day${n === 1 ? "" : "s"} left`;
    const portalBtn = (k, label) =>
      p.portalUrl ? `<a class="fuel-btn fuel-btn--${k}" href="${esc(p.portalUrl)}" target="_blank" rel="noopener" data-upgrade>${esc(label)}</a>` : "";

    const DESCRIPTIONS = {
      gold: `<p><b>${perDay.gold} AI uses a day:</b> snap a meal, scan a label or Describe it. <b>Plus your shopping list.</b></p>`,
      diamond: `<p><b>${perDay.diamond} AI uses a day, plus Food Q&amp;A</b> for general healthy-eating questions, <b>and the meal planner</b> that fills your shopping list.</p>`,
    };

    function action(k, iv) {
      const name = TIER_NAMES[k];
      const url = links[k] && links[k][iv];
      const buy = (label) =>
        url ? `<a class="fuel-btn fuel-btn--${k}" href="${esc(url)}" target="_blank" rel="noopener" data-upgrade>${esc(label)}</a>` : "";
      if (paying) {
        if (k === t) {
          const mine = badge(p.interval === "year" ? "Your plan · yearly" : "Your plan · monthly");
          return iv === "year" && p.interval !== "year" ? mine + portalBtn(k, "Switch to yearly") : mine;
        }
        return MacroCore.tierRank(k) > MacroCore.tierRank(t) ? portalBtn(k, `Switch to ${name}`) : "";
      }
      if (k === t && p.kind === "trial") return badge(`Free trial · ${days(p.daysLeft)}`) + buy(`Keep ${name}`);
      if (k === t && p.kind === "comp") return badge(`Free from Max until ${fmtDate(p.until)}`) + buy(`Keep ${name}`);
      return buy(`Get ${name}`);
    }

    function cardHtml(k, iv) {
      const price = iv === "year" ? `<b>${TIER_PRICES[k].year}</b> a year` : `<b>${TIER_PRICES[k].month}</b> a month`;
      const save = iv === "year" ? `<p class="fuel-plan-card__save">Save ${TIER_PRICES[k].save} · 3 months free</p>` : "";
      return `
        <div class="fuel-plan-card fuel-plan-card--${k}${t === k ? " is-current" : ""}">
          <div class="fuel-plan-card__head"><span class="fuel-tier fuel-tier--${k}">${TIER_NAMES[k]}</span><span class="fuel-plan-card__price">${price}</span></div>
          ${save}
          ${DESCRIPTIONS[k]}
          ${action(k, iv)}
        </div>`;
    }

    // Pay as you go (2026-11-02): one-off top-ups, for anyone, on any plan.
    function paygHtml() {
      const packs = p.packs || [];
      const friends = p.friendsPacks || []; // only ever sent for someone Max put on friends price
      const n = credits();
      if (!packs.length && !friends.length && !n) return "";
      const packLinks = (list) =>
        `<div class="fuel-packs">${list
          .map(
            (pk) =>
              `<a class="fuel-btn fuel-pack" href="${esc(pk.url)}" target="_blank" rel="noopener" data-upgrade><b>${esc(pk.price)}</b><span>${esc(pk.uses)} AI uses</span></a>`
          )
          .join("")}</div>`;
      const lead = paying || p.kind === "comp" || p.kind === "trial"
        ? `<p><b>Run out of today's uses? Keep going.</b> Your plan's daily uses go first, then these.</p>`
        : `<p><b>No subscription.</b> Everything Diamond has, including Food Q&amp;A and the meal planner. Each AI use takes one.</p>`;
      return `
        <div class="fuel-plan-card fuel-plan-card--payg${n ? " is-current" : ""}">
          <div class="fuel-plan-card__head"><span class="fuel-tier fuel-tier--payg">Pay as you go</span><span class="fuel-plan-card__price">One-off</span></div>
          ${lead}
          <p>Your uses don't expire. A meal idea set takes 3 and What can I make? takes 2.</p>
          ${n ? badge(`You have ${n} AI use${n === 1 ? "" : "s"}`) : ""}
          ${
            friends.length
              ? `<div class="fuel-friends">
                   <p class="fuel-friends__title">Friends price</p>
                   <p class="fuel-friends__text">Max has set you up with top-ups at cost, so you get a lot more AI uses for the same price.</p>
                   ${packLinks(friends)}
                 </div>`
              : ""
          }
          ${packs.length ? `${friends.length ? '<p class="fuel-friends__or">Standard top-ups</p>' : ""}${packLinks(packs)}` : ""}
        </div>`;
    }

    function plansHtml(iv) {
      const anyLink = PAID_TIERS.some((k) => links[k] && links[k][iv]);
      return `
        <div class="fuel-plan-card fuel-plan-card--silver${t === "silver" ? " is-current" : ""}">
          <div class="fuel-plan-card__head"><span class="fuel-tier fuel-tier--silver">Silver</span><span class="fuel-plan-card__price">Free</span></div>
          <p>Barcodes, search, saved meals, typed-in numbers, what-to-eat ideas and your progress.</p>
          ${t === "silver" ? badge("Your plan") : ""}
        </div>
        ${PAID_TIERS.map((k) => cardHtml(k, iv)).join("")}
        ${paygHtml()}
        ${!anyLink && !paying && !(p.packs || []).length && !(p.friendsPacks || []).length ? '<p class="fuel-error">Sign-ups open soon. Ask Max about it at your next session.</p>' : ""}
        ${
          paying && p.portalUrl
            ? '<p class="fuel-plan-card__note">Switching opens Stripe\'s billing page: choose Update plan. Stripe adjusts your bill for the rest of the period.</p>'
            : ""
        }`;
    }

    const toggle = hasYear
      ? `<div class="fuel-interval" role="radiogroup" aria-label="How often you pay">
           <button type="button" role="radio" data-interval="month">Monthly</button>
           <button type="button" role="radio" data-interval="year">Yearly <small>3 months free</small></button>
         </div>`
      : "";

    openSheet(
      `<h2 class="fuel-sheet__title" id="fuelSheetTitle">Fuel plans</h2>
       <p class="fuel-sheet__sub">${esc(sub)}</p>
       ${toggle}
       <div class="fuel-plans" data-plans></div>
       ${paying && p.portalUrl ? `<a class="fuel-link fuel-plans__manage" href="${esc(p.portalUrl)}" target="_blank" rel="noopener">Manage or cancel your subscription</a>` : ""}
       <button class="fuel-btn fuel-btn--quiet" type="button" data-refresh>Already paid? Tap to refresh</button>`,
      (body) => {
        const paint = () => {
          body.querySelector("[data-plans]").innerHTML = plansHtml(plansInterval);
          body.querySelectorAll("[data-interval]").forEach((b) => b.setAttribute("aria-checked", String(b.dataset.interval === plansInterval)));
        };
        body.addEventListener("click", (e) => {
          const iv = e.target.closest("[data-interval]");
          if (iv) {
            plansInterval = iv.dataset.interval;
            paint();
          } else if (e.target.closest("[data-upgrade]")) state.awaitingUpgrade = true;
        });
        body.querySelector("[data-refresh]").addEventListener("click", (e) => refreshPlan(e.target));
        paint();
      }
    );
  }

  /** Re-reads the plan (asking the server to check Stripe first). */
  async function refreshPlan(btn) {
    if (btn) {
      btn.disabled = true;
      btn.textContent = "Checking…";
    }
    try {
      const before = credits();
      const wasPaid = !!(state.plan && state.plan.kind === "paid");
      const data = await MacroApi.call("me", { date: state.viewDate, sync: true });
      applyMe(data);
      render();
      if (credits() > before) {
        closeSheet();
        toast(`You have ${credits()} pay-as-you-go AI uses`);
      } else if (state.plan && state.plan.kind === "paid") {
        closeSheet();
        if (!wasPaid || btn) toast(`${TIER_NAMES[tier()]} is on`);
      } else if (btn) {
        btn.disabled = false;
        btn.textContent = "Not showing yet. Tap to check again";
      }
    } catch (err) {
      if (btn) btn.disabled = false;
      toast(err.message);
    }
  }

  function pickPhoto(mode, useCamera) {
    state.pendingPhotoMode = mode;
    const input = useCamera ? els.photoInput : els.libraryInput;
    input.value = "";
    input.click();
  }

  function onPhotoChosen(e) {
    const file = e.target.files && e.target.files[0];
    const mode = state.pendingPhotoMode;
    state.pendingPhotoMode = null;
    if (!file || !mode) return;
    if (mode === "barcodeImage") decodeBarcodePhoto(file);
    else if (mode === "meal") openPhotoNote(file);
    else if (mode === "fridge") addFridgePhoto(file);
    else if (mode === "bodyscan") readBodyScan(file);
    else if (mode === "copilot") {
      if (state.chatAttach) state.chatAttach.add(file);
    }
    else analysePhoto(file, mode);
  }
  els.photoInput.addEventListener("change", onPhotoChosen);
  els.libraryInput.addEventListener("change", onPhotoChosen);

  /** Before a meal photo goes to the AI: an optional note on what's in it and how much. */
  function openPhotoNote(file) {
    const url = URL.createObjectURL(file);
    openSheet(
      `<h2 class="fuel-sheet__title" id="fuelSheetTitle">What's in it?</h2>
       <p class="fuel-sheet__sub">Optional, but it helps. Name the foods and any amounts you know.</p>
       <img class="fuel-photo" src="${url}" alt="Your meal photo" />
       <textarea class="fuel-input fuel-note" data-note rows="2" maxlength="300" placeholder="e.g. 200g chicken breast, 1 cup rice, cooked in olive oil" aria-label="What's in your meal"></textarea>
       <button class="fuel-btn" type="button" data-go>Read my meal</button>
       <button class="fuel-btn fuel-btn--quiet" type="button" data-retake>Retake photo</button>`,
      (body) => {
        const done = () => URL.revokeObjectURL(url);
        body.querySelector("[data-go]").addEventListener("click", () => {
          const note = body.querySelector("[data-note]").value.trim();
          done();
          analysePhoto(file, "meal", note);
        });
        body.querySelector("[data-retake]").addEventListener("click", () => {
          done();
          pickPhoto("meal", true);
        });
      }
    );
  }

  // ---------------------------------------------------------------------------
  // Logging earlier meals from photos (2026-12-12). Pick several photos from the
  // library; for each one in turn the day and meal come from when it was taken
  // (the person can change the day), then it goes through the same read-and-confirm
  // screens as a snapped meal and is added to that day. Each photo is one AI use.
  // ---------------------------------------------------------------------------

  const BACKLOG_MAX = 8;
  const MEAL_DAY_RANGE = 366; // days back; same limit as weigh-ins

  function pickBacklog() {
    els.backlogInput.value = "";
    els.backlogInput.click();
  }

  els.backlogInput.addEventListener("change", () => {
    const files = Array.from(els.backlogInput.files || []).slice(0, BACKLOG_MAX);
    if (Array.from(els.backlogInput.files || []).length > BACKLOG_MAX) toast(`Doing the first ${BACKLOG_MAX} photos`);
    if (files.length) startBacklog(files);
  });

  function startBacklog(files) {
    state.backlog = { queue: files.slice(), total: files.length };
    nextBacklog();
  }

  /** When a photo was taken, as { date, hour, minute } in the phone's own time, or null. */
  async function photoTaken(file) {
    let taken = null;
    try {
      taken = exifTaken(new DataView(await file.slice(0, 262144).arrayBuffer()));
    } catch (err) {
      taken = null;
    }
    if (!taken && file.lastModified) {
      // No camera data (a screenshot, or a photo that was edited): the file's own date is the best guess, and the person can change the day.
      const p = {};
      new Intl.DateTimeFormat("en-AU", { timeZone: "Australia/Sydney", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
        .formatToParts(new Date(file.lastModified))
        .forEach((x) => (p[x.type] = x.value));
      taken = { date: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour), minute: Number(p.minute), guess: true };
    }
    const today = MacroCore.sydneyDate();
    if (!taken || taken.date > today || taken.date < shiftDate(today, -MEAL_DAY_RANGE)) return null;
    return taken;
  }

  /** Reads DateTimeOriginal (or DateTime) out of a JPEG's EXIF block. */
  function exifTaken(v) {
    if (v.getUint16(0) !== 0xffd8) return null;
    let p = 2;
    while (p + 4 < v.byteLength) {
      const marker = v.getUint16(p);
      if ((marker & 0xff00) !== 0xff00) return null;
      if (marker === 0xffe1 && v.getUint32(p + 4) === 0x45786966) return exifDate(v, p + 10);
      p += 2 + v.getUint16(p + 2);
    }
    return null;
  }

  function exifDate(v, tiff) {
    const little = v.getUint16(tiff) === 0x4949;
    const u16 = (o) => v.getUint16(o, little);
    const u32 = (o) => v.getUint32(o, little);
    const entries = (ifd) => {
      const out = {};
      const n = u16(ifd);
      for (let i = 0; i < n; i++) out[u16(ifd + 2 + i * 12)] = { count: u32(ifd + 2 + i * 12 + 4), value: ifd + 2 + i * 12 + 8 };
      return out;
    };
    const text = (e) => {
      const at = e.count > 4 ? tiff + u32(e.value) : e.value;
      let s = "";
      for (let i = 0; i < Math.min(e.count, 19); i++) s += String.fromCharCode(v.getUint8(at + i));
      return s;
    };
    const ifd0 = entries(tiff + u32(tiff + 4));
    let tag = null;
    if (ifd0[0x8769]) {
      const sub = entries(tiff + u32(ifd0[0x8769].value));
      tag = sub[0x9003] || sub[0x9004] || null;
    }
    tag = tag || ifd0[0x0132];
    const m = tag && /^(\d{4}):(\d\d):(\d\d) (\d\d):(\d\d)/.exec(text(tag));
    return m ? { date: `${m[1]}-${m[2]}-${m[3]}`, hour: Number(m[4]), minute: Number(m[5]) } : null;
  }

  /** The next photo in the run: pick its day, add a note, then read it. */
  async function nextBacklog() {
    const run = state.backlog;
    if (!run || !run.queue.length) return;
    const file = run.queue.shift();
    const position = run.total - run.queue.length;
    const taken = await photoTaken(file);
    if (state.backlog !== run) return; // closed while the photo was being read
    const today = MacroCore.sydneyDate();
    const day = taken ? taken.date : state.viewDate;
    const url = URL.createObjectURL(file);
    const more = run.queue.length > 0;
    openSheet(
      `<h2 class="fuel-sheet__title" id="fuelSheetTitle">${run.total > 1 ? `Photo ${position} of ${run.total}` : "What's in it?"}</h2>
       <p class="fuel-sheet__sub">Check the day, and say what's in it if you know.</p>
       <img class="fuel-photo" src="${url}" alt="Your meal photo" />
       <label class="fuel-field"><span class="card__label">Which day was this meal?</span>
         <input class="fuel-input" type="date" data-day value="${day}" min="${shiftDate(today, -MEAL_DAY_RANGE)}" max="${today}" /></label>
       <textarea class="fuel-input fuel-note" data-note rows="2" maxlength="300" placeholder="e.g. 200g chicken breast, 1 cup rice, cooked in olive oil" aria-label="What's in your meal"></textarea>
       <button class="fuel-btn" type="button" data-go>Read my meal</button>
       ${more ? '<button class="fuel-btn fuel-btn--ghost" type="button" data-skip>Skip this photo</button>' : ""}
       <button class="fuel-btn fuel-btn--quiet" type="button" data-close>${more ? "Stop" : "Cancel"}</button>
       <p class="fuel-disclaimer">Uses 1 AI scan per photo. ${esc(aiLeftText())}</p>`,
      (body) => {
        const done = () => URL.revokeObjectURL(url);
        body.querySelector("[data-go]").addEventListener("click", async (e) => {
          const picked = body.querySelector("[data-day]").value;
          if (!/^\d{4}-\d{2}-\d{2}$/.test(picked) || picked > today || picked < shiftDate(today, -MEAL_DAY_RANGE)) {
            toast("Pick a day from the last year");
            return;
          }
          const note = body.querySelector("[data-note]").value.trim();
          e.target.disabled = true;
          if (picked !== state.viewDate) await goToDay(picked);
          done();
          const before = state.addMeal;
          // The meal follows the time the photo was taken, when the day is still the day it was taken.
          if (taken && !taken.guess && taken.date === picked) state.addMeal = MacroCore.mealForHour(taken.hour);
          state.keepBacklog = true; // analysePhoto may open another sheet; the run carries on
          try {
            await analysePhoto(file, "meal", note);
          } finally {
            state.keepBacklog = false;
            state.addMeal = before;
          }
        });
        const skip = body.querySelector("[data-skip]");
        if (skip) skip.addEventListener("click", () => {
          done();
          nextBacklog();
        });
        body.querySelector("[data-close]").addEventListener("click", done);
      }
    );
  }

  // ---------------------------------------------------------------------------
  // What can I make? (Gold and Diamond, 2026-10-15): photos of the fridge,
  // freezer or cupboard, what it's for, and 3 ideas that fit what's left
  // today. One request counts as 2 AI uses (Macros.gs actionFridgeIdeas_).
  // ---------------------------------------------------------------------------

  const FRIDGE_PURPOSES = [
    ["breakfast", "Breakfast"],
    ["lunch", "Lunch"],
    ["dinner", "Dinner"],
    ["snack", "Snack"],
    ["preworkout", "Before a workout"],
    ["postworkout", "After a workout"],
    ["quick", "Quick (10 min)"],
  ];
  const FRIDGE_AI_USES = 2;
  const FRIDGE_MAX_PHOTOS = 3;
  // Kept for this visit only, so "Try different ideas" can reuse the photos.
  // The photos only ever leave the phone inside the request itself.
  const fridge = { photos: [], purposes: new Set(), note: "", result: null, seen: [] };

  function openFridge() {
    if (!fridge.purposes.size) fridge.purposes.add(defaultMeal());
    openSheet(fridgeSetupHtml(), wireFridgeSetup);
  }

  function fridgeSetupHtml() {
    const a = state.aiToday;
    const photos = fridge.photos
      .map(
        (p, i) => `
        <div class="fr-photo">
          <img src="${p.url}" alt="Photo ${i + 1}" />
          <button class="fr-photo__x" type="button" data-remove="${i}" aria-label="Remove photo ${i + 1}">${ICONS.x}</button>
        </div>`
      )
      .join("");
    const add =
      fridge.photos.length < FRIDGE_MAX_PHOTOS
        ? `<button class="fr-photo fr-photo--add" type="button" data-add><span aria-hidden="true">+</span>${fridge.photos.length ? "Add another" : "Add a photo"}</button>`
        : "";
    return `
      <h2 class="fuel-sheet__title" id="fuelSheetTitle">What can I make?</h2>
      <p class="fr-hint">Take photos of your fridge, freezer or cupboard, up to ${FRIDGE_MAX_PHOTOS}. Open the door wide.</p>
      <div class="fr-photos">${photos}${add}</div>
      <div>
        <p class="mp-q mp-tight">What's it for?</p>
        <div class="mp-chips">${FRIDGE_PURPOSES.map(
          ([key, label]) =>
            `<button class="mp-chip${fridge.purposes.has(key) ? " is-on" : ""}" type="button" data-purpose="${key}" aria-pressed="${fridge.purposes.has(key)}">${label}</button>`
        ).join("")}</div>
      </div>
      <div>
        <p class="mp-q mp-tight">Anything else?</p>
        <input class="fr-text" type="text" data-note maxlength="200" value="${esc(fridge.note)}" placeholder="e.g. I'm training in an hour" aria-label="Anything else" />
      </div>
      <p class="fr-left">General recipe ideas at standard serves. You choose what to make and how much.</p>
      <button class="week-btn" type="button" data-go${fridge.photos.length ? "" : " disabled"}>Find ideas</button>
      <p class="mp-cost">Uses ${FRIDGE_AI_USES} of your AI scans${a && a.limit && !a.unlimited ? ` · ${a.left} left today` : ""}</p>`;
  }

  function wireFridgeSetup(body) {
    body.querySelector("[data-note]").addEventListener("input", (e) => {
      fridge.note = e.target.value;
    });
    body.addEventListener("click", (e) => {
      const b = e.target.closest("button");
      if (!b) return;
      if (b.dataset.remove !== undefined) {
        const [gone] = fridge.photos.splice(Number(b.dataset.remove), 1);
        if (gone) URL.revokeObjectURL(gone.url);
        openFridge();
      } else if (b.dataset.add !== undefined) {
        // No capture attribute, so the phone offers the camera or the photo library.
        pickPhoto("fridge", false);
      } else if (b.dataset.purpose) {
        const key = b.dataset.purpose;
        if (fridge.purposes.has(key)) fridge.purposes.delete(key);
        else fridge.purposes.add(key);
        b.classList.toggle("is-on", fridge.purposes.has(key));
        b.setAttribute("aria-pressed", String(fridge.purposes.has(key)));
      } else if (b.dataset.go !== undefined) findFridgeIdeas(false);
    });
  }

  async function addFridgePhoto(file) {
    try {
      const b64 = await resizeImage(file);
      if (fridge.photos.length < FRIDGE_MAX_PHOTOS) fridge.photos.push({ b64, url: URL.createObjectURL(file) });
    } catch (err) {
      toast("Couldn't read that photo. Try another one.");
    }
    openFridge();
  }

  async function findFridgeIdeas(more) {
    if (state.busy || !fridge.photos.length) return;
    state.busy = true;
    sheetLoading(more ? "Thinking of something different" : "Looking in your fridge", "fridge");
    try {
      const data = await MacroApi.call("fridgeIdeas", {
        images: fridge.photos.map((p) => p.b64),
        purposes: [...fridge.purposes],
        note: fridge.note.trim(),
        avoid: more ? fridge.seen : [],
      });
      fridge.result = data;
      fridge.seen = (more ? fridge.seen : []).concat(data.ideas.map((i) => i.name)).slice(-6);
      setAiToday(data.aiToday);
      showFridgeIdeas();
    } catch (err) {
      if (err.code === "limit" || err.code === "no_plan") openUpsell({ reason: "limit", message: err.message });
      else {
        openSheet(
          `<h2 class="fuel-sheet__title" id="fuelSheetTitle">Couldn't find ideas</h2>
           <p class="fuel-error">${esc(err.message)}</p>
           <button class="fuel-btn" type="button" data-again>Try again</button>
           <button class="fuel-btn fuel-btn--quiet" type="button" data-back>Change photos</button>`,
          (body) => {
            body.querySelector("[data-again]").addEventListener("click", () => findFridgeIdeas(more));
            body.querySelector("[data-back]").addEventListener("click", openFridge);
          }
        );
      }
    } finally {
      state.busy = false;
    }
  }

  function fridgeIdeaHtml(idea, i, listOn) {
    const t = MacroCore.sumTotals(idea.items);
    const meta = [idea.minutes ? `<b>${idea.minutes} min</b>` : "", `${int(t.protein_g)}g protein`, hideKcal() ? "" : `${int(t.kcal)} kcal`]
      .filter(Boolean)
      .join(" · ");
    return `
      <div class="week-card">
        <div class="mp-meal__top">
          <span class="mp-meal__emoji" aria-hidden="true">${MaxIcon("utensils")}</span>
          <div><div class="mp-meal__name">${esc(idea.name)}</div><div class="fr-meta">${meta}</div></div>
        </div>
        ${idea.why ? `<p class="fr-why">${esc(idea.why)}</p>` : ""}
        <ul class="mp-items">${idea.items.map((it) => `<li><span>${esc(it.name)}</span><span>${esc(it.amount_text || `${int(it.grams)}g`)}</span></li>`).join("")}</ul>
        ${idea.need
          .map(
            (n) => `
          <div class="fr-need">
            <span>You'd need: <b>${esc(n)}</b></span>
            ${listOn ? `<button class="mp-btn mp-snack__add" type="button" data-need="${esc(n)}">+ List</button>` : ""}
          </div>`
          )
          .join("")}
        ${idea.steps.length ? `<ol class="fr-steps">${idea.steps.map((s) => `<li>${esc(s)}</li>`).join("")}</ol>` : ""}
        <button class="mp-btn mp-btn--red fr-log" type="button" data-log="${i}">Log it</button>
      </div>`;
  }

  function showFridgeIdeas() {
    const res = fridge.result;
    const listOn = goldOn();
    const shownSpotted = res.spotted.slice(0, 12);
    const moreSpotted = res.spotted.length - shownSpotted.length;
    openSheet(
      `<h2 class="fuel-sheet__title" id="fuelSheetTitle">What you could make</h2>
       ${
         res.spotted.length
           ? `<div>
                <p class="week-dates">Spotted in your photos</p>
                <div class="fr-spotted">${shownSpotted.map((s) => `<span>${esc(s)}</span>`).join("")}${moreSpotted > 0 ? `<span>+${moreSpotted} more</span>` : ""}</div>
              </div>`
           : ""
       }
       ${res.ideas.map((idea, i) => fridgeIdeaHtml(idea, i, listOn)).join("")}
       <button class="week-btn week-btn--ghost" type="button" data-more>Try different ideas</button>
       <p class="mp-cost">Uses ${FRIDGE_AI_USES} more AI scans</p>
       <button class="fuel-btn fuel-btn--quiet" type="button" data-back>Change photos or what it's for</button>`,
      (body) => {
        body.addEventListener("click", async (e) => {
          const b = e.target.closest("button");
          if (!b) return;
          if (b.dataset.log !== undefined) logFridgeIdea(res.ideas[Number(b.dataset.log)]);
          else if (b.dataset.more !== undefined) findFridgeIdeas(true);
          else if (b.dataset.back !== undefined) openFridge();
          else if (b.dataset.need) {
            b.disabled = true;
            try {
              const data = await MacroApi.call("shoppingAdd", { name: b.dataset.need });
              state.toBuy = data.list.filter((i) => !i.done).length;
              b.textContent = "✓ On list";
              b.classList.add("mp-btn--done");
            } catch (err) {
              b.disabled = false;
              toast(err.message);
            }
          }
        });
      }
    );
  }

  /** Into the usual confirm screen, so amounts can change first. A meal they picked goes straight into that meal. */
  function logFridgeIdea(idea) {
    if (!idea) return;
    const slot =
      ["breakfast", "lunch", "dinner", "snack"].find((k) => fridge.purposes.has(k)) ||
      (fridge.purposes.has("preworkout") || fridge.purposes.has("postworkout") ? "snack" : null);
    if (slot) state.addMeal = slot;
    openConfirm({
      title: idea.name,
      source: "fridge",
      items: idea.items.map((it) => ({ name: it.name, grams: it.grams, per100: MacroCore.per100From(it, it.grams), source: "fridge" })),
    });
  }

  /** Shrinks a photo to 1024px on its long edge, JPEG 0.8, and returns the base64 (no data: prefix). */
  function resizeImage(file, maxEdge = 1024, quality = 0.8) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        const scale = Math.min(1, maxEdge / Math.max(img.naturalWidth, img.naturalHeight));
        const w = Math.max(1, Math.round(img.naturalWidth * scale));
        const h = Math.max(1, Math.round(img.naturalHeight * scale));
        const canvas = document.createElement("canvas");
        canvas.width = w;
        canvas.height = h;
        canvas.getContext("2d").drawImage(img, 0, 0, w, h);
        URL.revokeObjectURL(url);
        resolve(canvas.toDataURL("image/jpeg", quality).split(",")[1]);
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error("Couldn't open that photo. Try a different one."));
      };
      img.src = url;
    });
  }

  async function analysePhoto(file, mode, note) {
    sheetLoading(mode === "label" ? "Reading the label" : "Reading your meal", mode === "label" ? "label" : "meal");
    let data;
    try {
      const image = await resizeImage(file);
      const fields = { image: image, mode: mode };
      if (note) fields.note = note;
      data = await MacroApi.call("analyseImage", fields, { timeoutMs: 90000 });
    } catch (err) {
      if (err.code === "no_plan" || err.code === "limit") {
        if (err.code === "no_plan" && state.plan) state.plan.access = false;
        openUpsell({ reason: err.code === "limit" ? "limit" : "", message: err.message });
        return;
      }
      const again = `<button class="fuel-btn" type="button" data-retry="${mode}">Try another photo</button>`;
      const alt = mode === "meal" ? '<button class="fuel-btn fuel-btn--ghost" type="button" data-retry="barcode">Scan a barcode instead</button>' : "";
      sheetError("Hmm", err.message, again + alt);
      return;
    }
    setAiToday(data.aiToday);

    if (mode === "label") {
      const l = data.label;
      openConfirm({
        title: l.name,
        source: "label",
        items: [
          {
            name: l.name,
            grams: l.serving_g || 100,
            per100: l.per100,
            serving_g: l.serving_g,
            unit: l.unit,
            confidence: l.confidence,
            notes: l.notes,
            source: "label",
          },
        ],
      });
      return;
    }
    const meal = data.meal;
    if (!meal.items.length) {
      sheetError(
        "No food spotted",
        meal.meal_guess || "We couldn't see any food in that photo.",
        '<button class="fuel-btn" type="button" data-retry="meal">Try another photo</button>'
      );
      return;
    }
    let photo = null;
    try {
      photo = await resizeImage(file, 800, 0.75); // the copy kept for 3 days, and the one Copilot can look at
    } catch (err) {
      photo = null;
    }
    openConfirm({ title: meal.meal_guess || "Your meal", source: "photo", items: meal.items, photo: photo });
  }

  // ---------------------------------------------------------------------------
  // Barcode scanning
  // ---------------------------------------------------------------------------

  const BARCODE_FORMATS = ["ean_13", "ean_8", "upc_a", "upc_e"];
  let zxingPromise = null;

  function loadZxing() {
    if (window.ZXingBrowser) return Promise.resolve(window.ZXingBrowser);
    if (!zxingPromise) {
      zxingPromise = new Promise((resolve, reject) => {
        const s = document.createElement("script");
        s.src = "vendor/zxing-browser.min.js?v=0.2.1";
        s.onload = () => resolve(window.ZXingBrowser);
        s.onerror = () => {
          zxingPromise = null;
          reject(new Error("Couldn't load the barcode scanner."));
        };
        document.head.appendChild(s);
      });
    }
    return zxingPromise;
  }

  async function nativeDetector() {
    if (!("BarcodeDetector" in window)) return null;
    try {
      const supported = await window.BarcodeDetector.getSupportedFormats();
      const formats = BARCODE_FORMATS.filter((f) => supported.indexOf(f) >= 0);
      return formats.length ? new window.BarcodeDetector({ formats: formats }) : null;
    } catch (err) {
      return null;
    }
  }

  function cameraErrorText(err) {
    if (err && (err.name === "NotAllowedError" || err.name === "SecurityError")) {
      return "Camera access is off for this app. Turn it on in your phone's Settings, or type the number below.";
    }
    if (err && err.name === "NotFoundError") return "No camera found. Type the number below instead.";
    return "The camera didn't start. Type the number below, or take a photo of the barcode.";
  }

  function openBarcode() {
    let stopped = false;
    let stream = null;
    let timer = null;
    let zxControls = null;

    function stop() {
      stopped = true;
      clearTimeout(timer);
      if (zxControls) {
        try {
          zxControls.stop();
        } catch (err) {
          // ignore
        }
      }
      if (stream) stream.getTracks().forEach((t) => t.stop());
      stream = null;
    }

    openSheet(
      `<h2 class="fuel-sheet__title" id="fuelSheetTitle">Scan a barcode</h2>
       <p class="fuel-sheet__sub">Line the barcode up inside the red box.</p>
       <div class="fuel-camera">
         <video playsinline muted autoplay></video>
         <div class="fuel-camera__frame" data-cam-frame aria-hidden="true"></div>
         <div class="fuel-camera__msg" data-cam-msg>Starting camera…</div>
       </div>
       <form class="fuel-inline" data-code-form autocomplete="off">
         <input class="fuel-input" name="code" inputmode="numeric" pattern="[0-9]*" placeholder="Or type the barcode number" aria-label="Barcode number" />
         <button class="fuel-btn" type="submit">Look up</button>
       </form>
       <button class="fuel-btn fuel-btn--quiet" type="button" data-photo-barcode>Take a photo of the barcode instead</button>`,
      (body) => {
        const video = body.querySelector("video");
        const msg = body.querySelector("[data-cam-msg]");
        const frame = body.querySelector("[data-cam-frame]");
        const cameraFailed = (text) => {
          msg.hidden = false;
          msg.textContent = text;
          frame.hidden = true;
        };
        body.querySelector("[data-code-form]").addEventListener("submit", (e) => {
          e.preventDefault();
          const code = e.target.code.value.replace(/\D/g, "");
          if (code.length < 6) {
            msg.textContent = "That number looks too short.";
            return;
          }
          stop();
          lookupBarcode(code);
        });
        body.querySelector("[data-photo-barcode]").addEventListener("click", () => {
          stop();
          pickPhoto("barcodeImage", true);
        });

        const found = (code) => {
          if (stopped) return;
          stop();
          if (navigator.vibrate) navigator.vibrate(40);
          lookupBarcode(code);
        };

        (async () => {
          if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
            cameraFailed("Live scanning isn't available here. Type the number, or take a photo of the barcode.");
            return;
          }
          const detector = await nativeDetector();
          try {
            if (detector) {
              stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: "environment" } }, audio: false });
              if (stopped) return stop();
              video.srcObject = stream;
              await video.play();
              msg.hidden = true;
              const tick = async () => {
                if (stopped) return;
                try {
                  const codes = await detector.detect(video);
                  if (codes.length) return found(codes[0].rawValue);
                } catch (err) {
                  // Frame not ready yet — keep going.
                }
                timer = setTimeout(tick, 200);
              };
              tick();
            } else {
              // iPhone Safari has no BarcodeDetector — ZXing does it in JS.
              const ZX = await loadZxing();
              if (stopped) return;
              const reader = new ZX.BrowserMultiFormatReader();
              zxControls = await reader.decodeFromConstraints(
                { video: { facingMode: { ideal: "environment" } }, audio: false },
                video,
                (result) => {
                  if (result) found(result.getText());
                }
              );
              if (stopped) return stop();
              msg.hidden = true;
            }
          } catch (err) {
            cameraFailed(cameraErrorText(err));
          }
        })();

        return stop;
      }
    );
  }

  async function decodeBarcodePhoto(file) {
    sheetLoading("Reading the barcode", "barcode");
    const url = URL.createObjectURL(file);
    let code = null;
    try {
      const detector = await nativeDetector();
      if (detector) {
        const bitmap = await createImageBitmap(file);
        const codes = await detector.detect(bitmap);
        if (codes.length) code = codes[0].rawValue;
      } else {
        const ZX = await loadZxing();
        const result = await new ZX.BrowserMultiFormatReader().decodeFromImageUrl(url);
        code = result && result.getText();
      }
    } catch (err) {
      code = null;
    } finally {
      URL.revokeObjectURL(url);
    }
    if (code) lookupBarcode(code);
    else
      sheetError(
        "Couldn't read that barcode",
        "Try again with the barcode flat and filling more of the photo, or type the number in.",
        '<button class="fuel-btn" type="button" data-retry="barcode">Back to barcode</button>'
      );
  }

  async function lookupBarcode(code) {
    sheetLoading("Looking it up", "lookup");
    let data;
    try {
      data = await MacroApi.call("barcode", { code: code });
    } catch (err) {
      sheetError(
        "Lookup failed",
        err.message,
        '<button class="fuel-btn" type="button" data-retry="barcode">Try again</button>' +
          (fuelAi()
            ? '<button class="fuel-btn fuel-btn--ghost" type="button" data-retry="label">Snap the nutrition label instead</button>'
            : "")
      );
      return;
    }
    const p = data.product;
    if (!p.found) {
      openSheet(
        `<h2 class="fuel-sheet__title" id="fuelSheetTitle">Not in the database yet</h2>
         <p class="fuel-sheet__sub">Barcode ${esc(code)}${p.name ? ` · ${esc(p.name)}` : ""}</p>
         ${
           fuelAi()
             ? `<p class="fuel-disclaimer">No problem. Snap the nutrition panel on the pack and we'll read the numbers from that.</p>
                <button class="fuel-btn" type="button" data-retry="label">Snap the nutrition label instead</button>
                <button class="fuel-btn fuel-btn--ghost" type="button" data-retry="barcode">Scan something else</button>`
             : `<p class="fuel-disclaimer">No problem. Some smaller brands aren't in the free food database yet.</p>
                <button class="fuel-btn" type="button" data-retry="barcode">Scan something else</button>`
         }`,
        (body) => {
          body.querySelectorAll("[data-retry]").forEach((b) =>
            b.addEventListener("click", () => (b.dataset.retry === "barcode" ? openBarcode() : pickPhoto("label", true)))
          );
        }
      );
      return;
    }
    const name = p.brand && p.name.toLowerCase().indexOf(p.brand.toLowerCase()) < 0 ? `${p.brand} ${p.name}` : p.name;
    openConfirm({
      title: name,
      source: "barcode",
      quality: p.quality,
      items: [
        {
          name: name,
          grams: p.serving_g || 100,
          per100: p.per100,
          serving_g: p.serving_g,
          unit: p.unit,
          confidence: "high",
          source: "barcode",
        },
      ],
    });
  }

  // ---------------------------------------------------------------------------
  // Confirm sheet
  // ---------------------------------------------------------------------------

  function rangeMax(item) {
    const base = Math.max(Number(item.grams) || 0, Number(item.serving_g) || 0, 50);
    return Math.min(2000, Math.ceil((base * 2.5) / 10) * 10);
  }

  function itemMacros(item) {
    return MacroCore.scale(item.per100, item.grams);
  }

  function servesHtml(item, i) {
    if (isServes(item)) {
      return `<div class="fuel-serves">
        ${[50, 100, 150, 200].map((g) => `<button type="button" data-serve="${i}" data-g="${g}">${servesText(g)}</button>`).join("")}
      </div>`;
    }
    if (!item.serving_g) {
      return item.source === "barcode" || item.source === "label"
        ? `<div class="fuel-serves"><button type="button" data-serve="${i}" data-g="100">100${item.unit || "g"}</button></div>`
        : "";
    }
    const s = item.serving_g;
    const unit = item.unit || "g";
    const opts = [
      [0.5, `½ serve`],
      [1, `1 serve · ${int(s)}${unit}`],
      [2, "2 serves"],
    ];
    return `<div class="fuel-serves">
      ${opts.map(([mult, label]) => `<button type="button" data-serve="${i}" data-g="${Math.round(s * mult * 10) / 10}">${label}</button>`).join("")}
      <button type="button" data-serve="${i}" data-g="100">100${unit}</button>
    </div>`;
  }

  function confidenceTag(item) {
    if (item.source !== "photo" && item.source !== "describe") return "";
    if (item.confidence === "low") return '<span class="fuel-tag fuel-tag--red">Unsure</span>';
    if (item.confidence === "medium") return '<span class="fuel-tag">Estimate</span>';
    return "";
  }

  function itemHtml(item, i) {
    const max = rangeMax(item);
    const step = max > 400 ? 5 : 1;
    return `
      <div class="fuel-item" data-item="${i}">
        <div class="fuel-item__top">
          <input class="fuel-item__name" value="${esc(item.name)}" data-name="${i}" aria-label="Food name" maxlength="80" />
          ${confidenceTag(item)}
          <button class="fuel-item__remove" type="button" data-remove="${i}" aria-label="Remove ${esc(item.name)}">${ICONS.x}</button>
        </div>
        ${servesHtml(item, i)}
        <div class="fuel-item__grams">
          ${
            isServes(item)
              ? `<label class="fuel-item__gin fuel-item__gin--serves"><input class="fuel-input" type="number" inputmode="decimal" min="0" max="50" step="0.5" value="${item.grams / 100}" data-grams="${i}" data-per="100" aria-label="Serves" /><span>serves</span></label>`
              : `<input class="fuel-range" type="range" min="0" max="${max}" step="${step}" value="${Math.min(max, item.grams)}" data-range="${i}" aria-label="Amount" />
          <label class="fuel-item__gin"><input class="fuel-input" type="number" inputmode="decimal" min="0" max="5000" step="1" value="${item.grams}" data-grams="${i}" aria-label="Grams" /><span>${esc(item.unit || "g")}</span></label>`
          }
        </div>
        <div class="fuel-item__macros" data-macros="${i}">${macroLine(itemMacros(item), { bold: true })}</div>
        ${item.notes ? `<p class="fuel-item__note">${esc(item.notes)}</p>` : ""}
      </div>`;
  }

  function sourceNote(c) {
    if (c.source === "photo") return "Estimates only, typically within about 20% for photos. Slide to adjust.";
    if (c.source === "barcode") {
      return c.quality === "check"
        ? "From the product's label data. These numbers look a little odd, so check them against the pack."
        : "Exact · from the product's label data (Open Food Facts).";
    }
    if (c.source === "label") return "Read from your label photo. Check the numbers match the pack.";
    if (c.source === "manual") return "Set how much you had, then add it.";
    if (c.source === "describe") return "Estimated from your description, so check the amounts. A photo or a search is usually closer.";
    return "";
  }

  function confirmTotals(c) {
    return MacroCore.sumTotals(c.items.map(itemMacros));
  }

  function openConfirm(opts) {
    state.confirm = {
      title: opts.title,
      source: opts.source,
      quality: opts.quality,
      meal: defaultMeal(),
      photo: opts.photo || null,
      items: opts.items.map((it) => Object.assign({}, it, { grams: Math.round(Number(it.grams) || 100) })),
    };
    renderConfirm();
  }

  function renderConfirm() {
    const c = state.confirm;
    if (!c) return;
    if (!c.items.length) {
      closeSheet();
      return;
    }
    const where = isToday() ? "today" : dayLabel(state.viewDate);
    openSheet(
      `<h2 class="fuel-sheet__title" id="fuelSheetTitle">${esc(c.title)}</h2>
       <p class="fuel-disclaimer">${esc(sourceNote(c))}</p>
       ${c.items.map(itemHtml).join("")}
       <button class="fuel-btn fuel-btn--ghost fuel-add-more" type="button" data-more>${ICONS.plus} Add another food</button>
       <div class="fuel-field">
         <span class="card__label">Meal</span>
         <div class="fuel-seg" data-meals>
           ${MacroCore.MEALS.map((m) => `<button type="button" data-meal="${m}" class="${m === c.meal ? "is-on" : ""}">${MEAL_SHORT[m]}</button>`).join("")}
         </div>
       </div>
       <div class="fuel-sum">
         <span class="card__label">Total</span>
         <span class="fuel-sum__nums" data-sum>${macroLine(confirmTotals(c))}</span>
       </div>
       <button class="fuel-btn" type="button" data-add>Add to ${esc(where)}</button>
       <div class="fuel-save-meal" data-save-area>
         <button class="fuel-btn fuel-btn--quiet" type="button" data-save-meal>☆ Save as a meal for next time</button>
       </div>
       <button class="fuel-btn fuel-btn--quiet" type="button" data-close>Cancel</button>`,
      (body) => {
        const refresh = (i) => {
          const item = c.items[i];
          body.querySelector(`[data-macros="${i}"]`).innerHTML = macroLine(itemMacros(item), { bold: true });
          body.querySelector("[data-sum]").innerHTML = macroLine(confirmTotals(c));
        };
        const setGrams = (i, grams, from) => {
          const g = Math.max(0, Math.min(5000, Number(grams) || 0));
          c.items[i].grams = g;
          const range = body.querySelector(`[data-range="${i}"]`);
          const box = body.querySelector(`[data-grams="${i}"]`);
          if (range && from !== "range") range.value = Math.min(Number(range.max), g);
          if (from !== "box") box.value = g / (Number(box.dataset.per) || 1); // serves boxes show grams / 100
          if (from) body.querySelectorAll(`[data-serve="${i}"]`).forEach((b) => b.classList.remove("is-on"));
          refresh(i);
        };
        body.addEventListener("input", (e) => {
          const t = e.target;
          if (t.dataset.range !== undefined) setGrams(Number(t.dataset.range), t.value, "range");
          else if (t.dataset.grams !== undefined) setGrams(Number(t.dataset.grams), t.value * (Number(t.dataset.per) || 1), "box");
          else if (t.dataset.name !== undefined) c.items[Number(t.dataset.name)].name = t.value;
        });
        body.addEventListener("click", async (e) => {
          const serve = e.target.closest("[data-serve]");
          if (serve) {
            const i = Number(serve.dataset.serve);
            setGrams(i, serve.dataset.g);
            body.querySelectorAll(`[data-serve="${i}"]`).forEach((b) => b.classList.toggle("is-on", b === serve));
            return;
          }
          const remove = e.target.closest("[data-remove]");
          if (remove) {
            c.items.splice(Number(remove.dataset.remove), 1);
            renderConfirm();
            return;
          }
          if (e.target.closest("[data-more]")) {
            openSearch({ into: true });
            return;
          }
          if (e.target.closest("[data-save-meal]")) {
            const generic = /^(your meal|food)$/i.test(String(c.title).trim());
            const area = body.querySelector("[data-save-area]");
            area.innerHTML = `
              <form class="fuel-inline" data-save-form autocomplete="off">
                <input class="fuel-input" name="mealName" maxlength="60" placeholder="Name it, e.g. Protein smoothie" value="${esc(generic ? "" : c.title)}" aria-label="Meal name" />
                <button class="fuel-btn" type="submit">Save</button>
              </form>`;
            const form = area.querySelector("[data-save-form]");
            form.elements.mealName.focus();
            form.addEventListener("submit", async (ev) => {
              ev.preventDefault();
              const name = form.elements.mealName.value.trim();
              const items = c.items.filter((it) => Number(it.grams) > 0 && String(it.name).trim());
              if (!name || !items.length) {
                form.elements.mealName.focus();
                return;
              }
              const saveBtn = form.querySelector("button");
              saveBtn.disabled = true;
              try {
                const data = await MacroApi.call("saveMeal", { name: name, items: items.map(payloadItem) });
                state.meals = data.meals || [];
                area.innerHTML = `<p class="fuel-save-meal__done">★ Saved as "${esc(name)}". It's under Tap to log again.</p>`;
                render();
              } catch (err) {
                saveBtn.disabled = false;
                toast(err.message);
              }
            });
            return;
          }
          const meal = e.target.closest("[data-meal]");
          if (meal) {
            c.meal = meal.dataset.meal;
            body.querySelectorAll("[data-meal]").forEach((b) => b.classList.toggle("is-on", b === meal));
            return;
          }
          const add = e.target.closest("[data-add]");
          if (add) {
            const items = c.items.filter((it) => Number(it.grams) > 0 && String(it.name).trim());
            if (!items.length) {
              toast("Set an amount above 0 first");
              return;
            }
            add.disabled = true;
            add.textContent = "Adding…";
            try {
              const mealName = c.meal;
              const photoDate = state.viewDate;
              const ids = await addItems(items, mealName, undefined, { name: c.title });
              if (c.photo && ids.length && window.MealPhotos) MealPhotos.save({ date: photoDate, meal: mealName, ids: ids, b64: c.photo }).then(() => render());
              if (state.backlog && state.backlog.queue.length) {
                state.keepBacklog = true;
                closeSheet();
                state.keepBacklog = false;
                toast("Added. On to the next photo");
                nextBacklog();
              } else {
                state.backlog = null;
                openAfterLog(mealName, ids);
              }
            } catch (err) {
              add.disabled = false;
              add.textContent = `Add to ${where}`;
              toast(err.message);
            }
          }
        });
      }
    );
  }

  /** Straight after logging: what's left today and what would fill it. */
  function openAfterLog(mealName, ids) {
    const ideas = isToday() ? suggestionsHtml(3) : "";
    if (!ideas) {
      closeSheet();
      toast(`Added to ${MEAL_SHORT[mealName]}`, () => undoAdd(ids));
      return;
    }
    openSheet(
      `<h2 class="fuel-sheet__title" id="fuelSheetTitle">Added to ${esc(MEAL_SHORT[mealName])}</h2>
       ${ideas}
       <button class="fuel-btn" type="button" data-close>Done</button>
       <button class="fuel-btn fuel-btn--quiet" type="button" data-undo>Undo</button>`,
      (body) => {
        body.querySelector("[data-undo]").addEventListener("click", async () => {
          closeSheet();
          await undoAdd(ids);
          toast("Removed");
        });
        body.addEventListener("click", async (e) => {
          const btn = e.target.closest('[data-act="log-idea"]');
          if (!btn) return;
          await logIdea(btn);
          closeSheet();
        });
      }
    );
  }

  // ---------------------------------------------------------------------------
  // Food Q&A (was Ask Fuel): general healthy-eating questions (Diamond)
  // ---------------------------------------------------------------------------

  const CHAT_STARTERS = ["What's a good afternoon snack?", "How do I read a food label?", "What counts as a serve of vegetables?"];
  // The Fuel copilot (2026-12-12): Food Q&A for the people Max has given full access. It can propose new targets.
  const COPILOT_STARTERS = [
    "Am I plateauing anywhere?",
    "Review my last week of training",
    "I'm sore and tired, what should I do?",
    "I'm training today, adjust my macros",
    "It's a rest day, adjust my macros",
    "Set lower calories on my rest days",
    "What should I eat before a workout?",
    "Good high-protein snacks?",
    "How many calories in fat, carbs, protein and alcohol?",
    "I want to drop my calories a little",
    "Am I eating enough protein?",
  ];

  // One long chat a day (2026-12-13): the thread is kept on this phone and starts fresh at midnight (Sydney).
  const CHAT_KEY = "maxfitChat";
  function saveChat() {
    try {
      const keep = state.chat.filter((m) => !m.pending).slice(-60);
      localStorage.setItem(CHAT_KEY, JSON.stringify({ id: MacroApi.identity().id, date: MacroCore.sydneyDate(), chat: keep }));
    } catch (err) {
      // Full or blocked storage: the chat just doesn't survive closing the app.
    }
  }
  function restoreChat() {
    if (state.chat.length) return;
    try {
      const c = JSON.parse(localStorage.getItem(CHAT_KEY) || "null");
      if (!c || c.id !== MacroApi.identity().id || c.date !== MacroCore.sydneyDate() || !Array.isArray(c.chat)) {
        if (c) localStorage.removeItem(CHAT_KEY);
        return;
      }
      state.chat = c.chat.filter((m) => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string");
      state.chatId = state.chat.reduce((max, m) => Math.max(max, Number(m.id) || 0), 0);
    } catch (err) {
      // a damaged copy is ignored
    }
  }
  const COPILOT_INTRO = "Tell me what you're after and I'll look at your targets, weight, your training and what you've been eating. I can spot plateaus, talk recovery and suggest changes to your macros. Nothing changes until you tap Apply.";
  const GUIDANCE_LINE = "General guidance only. See a dietitian for a personalised plan.";

  function chatHtml() {
    restoreChat();
    if (!state.chat.length) {
      return `<p class="fuel-disclaimer">${
        scopeExempt() ? COPILOT_INTRO : "Ask general questions about healthy eating: the food groups and serves, reading labels, recipe and snack ideas, cooking and shopping tips, or how to use Fuel."
      }</p>
        <div class="fuel-serves">${(scopeExempt() ? COPILOT_STARTERS : CHAT_STARTERS).map((q) => `<button type="button" data-starter="${esc(q)}">${esc(q)}</button>`).join("")}</div>`;
    }
    return state.chat
      .map((m) => {
        if (m.role === "user") {
          const pics = (m.pics || []).map((u) => `<img src="${esc(u)}" alt="Photo you sent" />`).join("");
          return `<div class="fuel-msg fuel-msg--me">${pics ? `<span class="fuel-msg__pics">${pics}</span>` : ""}${m.noText ? "" : esc(m.content)}</div>`;
        }
        if (m.pending) return `<div class="fuel-msg"><span class="fuel-typing"><i></i><i></i><i></i></span></div>`;
        if (m.note) return `<div class="fuel-msg fuel-msg--note">${esc(m.content)}</div>`;
        if (m.proposal) return `<div class="fuel-msg">${esc(m.content).replace(/\n/g, "<br>")}${proposalHtml(m)}${rememberHtml(m)}</div>`;
        return `<div class="fuel-msg${m.error ? " fuel-msg--error" : ""}">${esc(m.content).replace(/\n/g, "<br>")}${
          m.error || scopeExempt() ? "" : `<span class="fuel-msg__guide">${esc(GUIDANCE_LINE)}</span>`
        }${manualTargetsHtml(m)}${rememberHtml(m)}</div>`;
      })
      .join("");
  }

  /**
   * Under a copilot reply that offered new numbers but couldn't attach them, even after one retry on the server
   * (2026-12-21): where to set them by hand, with a button that opens that part of Your targets.
   */
  function manualTargetsHtml(m) {
    if (!m.manualTargets) return "";
    return `<div class="fuel-manual">
      <p>To set these yourself: Settings → Your targets → Different on rest days.</p>
      <button class="fuel-btn fuel-btn--ghost" type="button" data-manual-targets>Open Your targets</button>
    </div>`;
  }

  /** Under a copilot reply that said something worth keeping: the note it suggests, with Save. Nothing is saved until they tap. */
  function rememberHtml(m) {
    if (!m.remember) return "";
    if (m.remembered) return `<div class="fuel-remember is-done"><p class="fuel-remember__done">${MaxSvg("check", 16)} Saved to memory: ${esc(m.remember)}</p></div>`;
    if (m.rememberNo) return "";
    return `<div class="fuel-remember">
      <p class="fuel-remember__label">Remember this for tomorrow?</p>
      <p class="fuel-remember__note">${esc(m.remember)}</p>
      <div class="fuel-remember__actions">
        <button class="fuel-btn" type="button" data-remember-save="${esc(String(m.id))}">Save to memory</button>
        <button class="fuel-btn fuel-btn--quiet" type="button" data-remember-no="${esc(String(m.id))}">No thanks</button>
      </div></div>`;
  }

  /** The Memory strip above the copilot chat: what's saved, with Remove, and a box to add your own note. */
  function memoryHtml() {
    const mem = state.memory;
    if (!mem || !mem.loaded) return "";
    const n = mem.notes.length;
    const head = `<button class="fuel-memory__toggle" type="button" data-memory-toggle aria-expanded="${mem.open}">${MaxSvg("book-open", 16)} Memory · ${n ? `${n} note${n === 1 ? "" : "s"}` : "nothing saved yet"}<span class="fuel-memory__chev" aria-hidden="true">${mem.open ? "−" : "+"}</span></button>`;
    if (!mem.open) return head;
    const list = n
      ? `<ul class="fuel-memory__list">${mem.notes
          .map((x) => `<li><span>${esc(x.note)}<small>${esc(dayLabel(x.date))}</small></span><button class="fuel-btn fuel-btn--quiet" type="button" data-memory-del="${esc(x.id)}" aria-label="Remove this note">Remove</button></li>`)
          .join("")}</ul>`
      : `<p class="fuel-disclaimer">Nothing yet. When something important comes up in the chat, you'll be offered to save it here.</p>`;
    return `${head}<div class="fuel-memory__body">
      <p class="fuel-disclaimer">Copilot reads these at the start of every day, so you don't have to repeat yourself. Remove anything that's out of date.</p>
      ${list}
      <form class="fuel-inline" data-memory-form autocomplete="off">
        <input class="fuel-input" name="note" maxlength="240" placeholder="Add a note, e.g. I train Mon, Wed, Fri at 6am" aria-label="Add a note for Copilot to remember" />
        <button class="fuel-btn" type="submit">Add</button>
      </form></div>`;
  }

  /** "Training days 2,650 kcal · rest days 2,250 kcal (follows your program)" after applying a rest plan (2026-12-21); "" for anything else. */
  function restPlanLine(t) {
    if (!t || t.applies_to === "today" || !t.rest || t.rest.clear) return "";
    const days = t.rest.days || t.rest.weekdays || [];
    const which = days.indexOf("schedule") >= 0 ? "follows your program" : `on ${days.map((d) => d.charAt(0).toUpperCase() + d.slice(1)).join(", ")}`;
    if (hideKcal()) return `Training days ${int(t.protein_g)}g protein · rest days ${int(t.rest.protein_g)}g protein (${which})`;
    return `Training days ${int(t.kcal)} kcal · rest days ${int(t.rest.kcal)} kcal (${which})`;
  }

  /** The copilot's suggested targets next to today's, with Apply. Nothing changes until it's tapped. */
  function proposalHtml(m) {
    const p = m.proposal;
    const today = p.applies_to === "today";
    const cur = state.dayTargets || state.targets || {};
    const hide = hideKcal();
    const DAY_NAMES = { mon: "Mon", tue: "Tue", wed: "Wed", thu: "Thu", fri: "Fri", sat: "Sat", sun: "Sun" };
    const list = (set, was) =>
      `<ul>${[
        ["kcal", "Calories", ""],
        ["protein_g", "Protein", "g"],
        ["carbs_g", "Carbs", "g"],
        ["fat_g", "Fat", "g"],
      ]
        .filter(([k]) => !(hide && k === "kcal"))
        .map(([k, label, unit]) => {
          const w = was ? was[k] : null;
          const arrow = w != null && Number(w) !== Number(set[k]) ? `<s>${esc(Math.round(w))}</s> ` : "";
          return `<li><span>${label}</span><b>${arrow}${esc(Math.round(set[k]))}${unit}</b></li>`;
        })
        .join("")}</ul>`;
    const rest = p.rest && !p.rest.clear ? p.rest : null;
    const title = today ? `${esc(p.label || "Today")} · today only` : rest ? "Training days" : "Suggested daily targets";
    let body = list(p, m.applied ? m.was : cur);
    if (rest) body += `<p class="fuel-proposal__title">Rest days · ${rest.days.indexOf("schedule") >= 0 ? "follows your program" : rest.days.map((d) => DAY_NAMES[d] || d).join(", ")}</p>${list(rest, null)}`;
    else if (p.rest && p.rest.clear) body += `<p class="fuel-proposal__goal">Also removes your separate rest-day numbers.</p>`;
    let goal = "";
    if (p.change_goal) {
      const bits = [];
      if (p.goal_weight_kg) bits.push(`goal weight ${esc(kgText(p.goal_weight_kg))} kg`);
      if (p.weekly_rate_kg) bits.push(`${p.weekly_rate_kg < 0 ? "lose" : "gain"} ${esc(kgText(Math.abs(p.weekly_rate_kg)))} kg a week`);
      if (bits.length) goal = `<p class="fuel-proposal__goal">Also sets: ${bits.join(", ")}.</p>`;
    }
    const foot = m.applied
      ? `<p class="fuel-proposal__done">${MaxSvg("check", 16)} Applied</p>`
      : m.dismissed
        ? `<p class="fuel-proposal__done">Not applied</p>`
        : `<div class="fuel-proposal__actions"><button class="fuel-btn" type="button" data-apply="${esc(String(m.id))}">${today ? "Use for today" : "Apply these"}</button><button class="fuel-btn fuel-btn--quiet" type="button" data-dismiss="${esc(String(m.id))}">Not now</button></div>`;
    return `<div class="fuel-proposal"><p class="fuel-proposal__title">${title}</p>${body}${goal}${p.why ? `<p class="fuel-proposal__why">${esc(p.why)}</p>` : ""}${foot}</div>`;
  }

  function openChat() {
    if (!askFuelOn()) {
      openUpsell({ reason: "ask" });
      return;
    }
    openSheet(
      `<h2 class="fuel-sheet__title" id="fuelSheetTitle">${scopeExempt() ? "Fuel copilot" : "Ask about healthy eating"}</h2>
       <p class="fuel-sheet__sub" data-chat-left>${esc(aiLeftText() || planText())}</p>
       ${scopeExempt() ? `<div class="fuel-insights" data-insights hidden></div><div class="fuel-memory" data-memory></div>` : ""}
       <div class="fuel-chat" data-chat>${chatHtml()}</div>
       ${scopeExempt() ? `<div class="fuel-attach" data-attach></div>` : ""}
       <form class="fuel-inline" data-chat-form autocomplete="off">
         <input class="fuel-input" name="q" maxlength="500" placeholder="${scopeExempt() ? "Tell me your goal, or ask anything…" : "Ask a healthy-eating question…"}" aria-label="Your question" />
         <button class="fuel-btn" type="submit">Send</button>
       </form>
       ${
         scopeExempt()
           ? ""
           : `<p class="fuel-disclaimer">General information only, based on the Australian Dietary Guidelines. For anything about a health condition, medication, pregnancy, allergies or a special diet, please see your GP or an Accredited Practising Dietitian.</p>`
       }`,
      (body) => {
        const box = body.querySelector("[data-chat]");
        const form = body.querySelector("[data-chat-form]");
        const paint = () => {
          box.innerHTML = chatHtml();
          box.scrollTop = box.scrollHeight;
        };

        // Photos for the next Copilot message (2026-12-14): up to 3, from the camera or library, or from
        // the last 3 days of meal photos kept on this phone. They go with that one message only.
        const attachBox = body.querySelector("[data-attach]");
        let staged = []; // { b64, url, own }
        let picking = false;
        const MAX_PICS = 3;
        const paintAttach = () => {
          if (!attachBox) return;
          const saved = window.MealPhotos ? MealPhotos.all() : [];
          const chips = staged
            .map((p, i) => `<span class="fuel-attach__chip"><img src="${esc(p.url)}" alt="Photo to send" /><button type="button" data-unstage="${i}" aria-label="Remove this photo">${MaxSvg("x", 14)}</button></span>`)
            .join("");
          const recent = picking
            ? `<div class="fuel-attach__recent">${
                saved.length
                  ? saved
                      .map((p) => `<button type="button" class="fuel-attach__pick${staged.some((x) => x.id === p.id) ? " is-on" : ""}" data-pick="${esc(p.id)}" aria-label="${esc((MEAL_SHORT[p.meal] || "Meal") + " " + dayLabel(p.date))}"><img src="${esc(p.url)}" alt="" /><small>${esc(dayLabel(p.date))} · ${esc(MEAL_SHORT[p.meal] || "")}</small></button>`)
                      .join("")
                  : `<p class="fuel-disclaimer">No meal photos yet. When you log a meal from a photo, it's kept here for 3 days.</p>`
              }</div>`
            : "";
          attachBox.innerHTML = `<div class="fuel-attach__row">
              <button class="fuel-btn fuel-btn--ghost fuel-attach__btn" type="button" data-attach-photo${staged.length >= MAX_PICS ? " disabled" : ""}>${ICONS.camera}Photo</button>
              ${saved.length ? `<button class="fuel-btn fuel-btn--ghost fuel-attach__btn${picking ? " is-on" : ""}" type="button" data-attach-recent>${MaxSvg("utensils", 18)}My meals (${saved.length})</button>` : ""}
            </div>
            ${chips ? `<div class="fuel-attach__chips">${chips}</div><p class="fuel-disclaimer">A message with photos uses 2 AI uses. Up to ${MAX_PICS} photos.</p>` : ""}
            ${recent}`;
        };
        if (attachBox) {
          state.chatAttach = {
            add: async (file) => {
              if (staged.length >= MAX_PICS) return toast(`Up to ${MAX_PICS} photos at a time`);
              try {
                const b64 = await resizeImage(file);
                staged.push({ b64: b64, url: "data:image/jpeg;base64," + b64, id: "" });
                paintAttach();
              } catch (err) {
                toast("Couldn't read that photo. Try another one.");
              }
            },
          };
          attachBox.addEventListener("click", async (e) => {
            const b = e.target.closest("button");
            if (!b) return;
            if (b.dataset.attachPhoto !== undefined) pickPhoto("copilot", false);
            else if (b.dataset.attachRecent !== undefined) {
              picking = !picking;
              paintAttach();
            } else if (b.dataset.unstage !== undefined) {
              staged.splice(Number(b.dataset.unstage), 1);
              paintAttach();
            } else if (b.dataset.pick !== undefined) {
              const at = staged.findIndex((x) => x.id === b.dataset.pick);
              if (at >= 0) staged.splice(at, 1);
              else if (staged.length >= MAX_PICS) toast(`Up to ${MAX_PICS} photos at a time`);
              else {
                const photo = MealPhotos.all().find((x) => x.id === b.dataset.pick);
                if (photo) staged.push({ b64: await MealPhotos.b64(photo), url: photo.url, id: photo.id });
              }
              paintAttach();
            }
          });
          paintAttach();
        }
        const smallThumb = (b64) =>
          new Promise((resolve) => {
            const img = new Image();
            img.onload = () => {
              const k = Math.min(1, 96 / Math.max(img.naturalWidth, img.naturalHeight));
              const c = document.createElement("canvas");
              c.width = Math.max(1, Math.round(img.naturalWidth * k));
              c.height = Math.max(1, Math.round(img.naturalHeight * k));
              c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
              resolve(c.toDataURL("image/jpeg", 0.6));
            };
            img.onerror = () => resolve("");
            img.src = "data:image/jpeg;base64," + b64;
          });

        const send = async (text) => {
          let q = String(text || "").trim();
          const sending = attachBox ? staged.slice() : [];
          if ((!q && !sending.length) || state.busy) return;
          const noText = !q;
          if (noText) q = "Here's a photo.";
          state.busy = true;
          const mine = { role: "user", content: q };
          if (sending.length) {
            mine.pics = (await Promise.all(sending.map((p) => smallThumb(p.b64)))).filter(Boolean);
            if (noText) mine.noText = true;
            staged = [];
            picking = false;
            paintAttach();
          }
          state.chat.push(mine);
          const pending = { role: "assistant", pending: true };
          state.chat.push(pending);
          paint();
          // Photos go with this message only; earlier ones are just noted, so the chain stays light.
          const history = state.chat
            .filter((m) => !m.pending && !m.error && !m.note)
            .slice(-40)
            .map((m) => ({ role: m.role, content: m !== mine && m.pics && m.pics.length ? `[Sent ${m.pics.length} photo${m.pics.length === 1 ? "" : "s"} earlier] ${m.content}` : m.content }));
          try {
            const data = await MacroApi.call(scopeExempt() ? "copilot" : "chat", Object.assign({ date: state.viewDate, messages: history }, sending.length ? { images: sending.map((p) => p.b64) } : {}), { timeoutMs: 90000 });
            Object.assign(pending, { pending: false, content: data.reply });
            if (data.proposal) Object.assign(pending, { proposal: data.proposal, id: ++state.chatId });
            if (data.remember) Object.assign(pending, { remember: data.remember, id: pending.id || ++state.chatId });
            if (data.manualTargets && !data.proposal) pending.manualTargets = true;
            if (data.proposalDropped) pending.content += "\n\n(I can't suggest those numbers here. Fuel's safety checks stop changes that are too low or too big in one step.)";
            setAiToday(data.aiToday);
            const left = body.querySelector("[data-chat-left]");
            if (left) left.textContent = aiLeftText();
          } catch (err) {
            // "platinum" is the code an older backend sends for the same thing.
            const needsDiamond = err.code === "diamond" || err.code === "platinum";
            if (err.code === "no_plan" || err.code === "limit" || needsDiamond) {
              state.chat.pop();
              state.chat.pop(); // their question too: it didn't go anywhere
              state.busy = false;
              if (err.code === "no_plan" && state.plan) state.plan.access = false;
              openUpsell({ reason: err.code === "limit" ? "limit" : needsDiamond ? "ask" : "", message: err.message });
              render();
              return;
            }
            Object.assign(pending, { pending: false, error: true, content: err.message });
          } finally {
            state.busy = false;
          }
          saveChat();
          paint();
        };
        form.addEventListener("submit", (e) => {
          e.preventDefault();
          const q = form.q.value;
          form.q.value = "";
          send(q);
        });

        // Training check (2026-12-14): plateaus and recovery flags, worked out on the server from their logged
        // sets. No AI, no AI use. Each chip starts the conversation about it.
        const insightsBox = body.querySelector("[data-insights]");
        if (insightsBox) {
          const paintInsights = (ins) => {
            const chips = [];
            (ins.plateaus || []).slice(0, 2).forEach((l) => {
              const ask = l.trend === "down" ? `${l.name} has slipped from my best over the last ${l.stalledSessions} sessions. Help me work out why.` : `${l.name} hasn't gone up in ${l.stalledSessions} sessions. Help me break through.`;
              chips.push([`${l.name}: ${l.trend === "down" ? "slipping" : "stuck"} for ${l.stalledSessions} sessions`, ask]);
            });
            if (ins.streak >= 5) chips.push([`${ins.streak} training days in a row`, `I've trained ${ins.streak} days in a row. How's my recovery looking?`]);
            if (!chips.length) return;
            insightsBox.innerHTML = `<p class="fuel-insights__title">${MaxSvg("trending-up", 16)} Training check</p>${chips
              .map(([label, ask]) => `<button type="button" class="fuel-insight" data-insight-ask="${esc(ask)}">${esc(label)}<small>Tap to work on it</small></button>`)
              .join("")}`;
            insightsBox.hidden = false;
          };
          insightsBox.addEventListener("click", (e) => {
            const b = e.target.closest("[data-insight-ask]");
            if (b) send(b.dataset.insightAsk);
          });
          const cached = state.insights && state.insights.date === MacroCore.sydneyDate() && Date.now() - state.insights.at < 600000 ? state.insights : null;
          if (cached) paintInsights(cached.data);
          else {
            MacroApi.call("trainingInsights", { date: MacroCore.sydneyDate() })
              .then((r) => {
                state.insights = { date: MacroCore.sydneyDate(), at: Date.now(), data: r.insights || {} };
                paintInsights(state.insights.data);
              })
              .catch(() => {
                // An older backend, or the sheet unreachable: Copilot works without the banner.
              });
          }
        }
        // Memory (2026-12-17): notes they chose to keep, which Copilot reads at the start of every day.
        const memBox = body.querySelector("[data-memory]");
        const paintMemory = () => {
          if (memBox) memBox.innerHTML = memoryHtml();
        };
        if (memBox) {
          if (!state.memory || state.memory.id !== MacroApi.identity().id) state.memory = { id: MacroApi.identity().id, notes: [], loaded: false, open: false };
          paintMemory();
          MacroApi.call("memoryList")
            .then((r) => {
              state.memory.notes = r.notes || [];
              state.memory.loaded = true;
              paintMemory();
            })
            .catch(() => {
              // An older backend: the chat works without memory.
            });
          memBox.addEventListener("click", async (e) => {
            if (e.target.closest("[data-memory-toggle]")) {
              state.memory.open = !state.memory.open;
              paintMemory();
              return;
            }
            const del = e.target.closest("[data-memory-del]");
            if (!del) return;
            del.disabled = true;
            try {
              const r = await MacroApi.call("memoryDelete", { note_id: del.dataset.memoryDel });
              state.memory.notes = r.notes || [];
            } catch (err) {
              toast(err.message);
            }
            paintMemory();
          });
          memBox.addEventListener("submit", async (e) => {
            e.preventDefault();
            const form = e.target.closest("[data-memory-form]");
            const note = form && form.note.value.trim();
            if (!note) return;
            form.querySelector("button").disabled = true;
            try {
              const r = await MacroApi.call("memorySave", { note: note, source: "you" });
              state.memory.notes = r.notes || [];
              toast("Saved to memory");
            } catch (err) {
              toast(err.message);
            }
            paintMemory();
          });
        }
        box.addEventListener("click", async (e) => {
          const keep = e.target.closest("[data-remember-save]");
          const skip = e.target.closest("[data-remember-no]");
          if (keep || skip) {
            const m = state.chat.find((x) => x.remember && String(x.id) === String((keep || skip).dataset[keep ? "rememberSave" : "rememberNo"]));
            if (!m || m.remembered) return;
            if (skip) {
              m.rememberNo = true;
              saveChat();
              paint();
              return;
            }
            keep.disabled = true;
            keep.textContent = "Saving…";
            try {
              const r = await MacroApi.call("memorySave", { note: m.remember, source: "ai" });
              m.remembered = true;
              if (state.memory) {
                state.memory.notes = r.notes || [];
                state.memory.loaded = true;
              }
              paintMemory();
              toast("Saved. Copilot will remember it tomorrow.");
            } catch (err) {
              keep.disabled = false;
              keep.textContent = "Save to memory";
              toast(err.message);
            }
            saveChat();
            paint();
            return;
          }
          const starter = e.target.closest("[data-starter]");
          if (starter) {
            send(starter.dataset.starter);
            return;
          }
          if (e.target.closest("[data-manual-targets]")) {
            openTargets({ rest: true });
            return;
          }
          const apply = e.target.closest("[data-apply]");
          const dismiss = e.target.closest("[data-dismiss]");
          const msg = state.chat.find((m) => m.proposal && String(m.id) === String((apply || dismiss || {}).dataset && (apply || dismiss).dataset[apply ? "apply" : "dismiss"]));
          if (!msg || msg.applied || msg.dismissed) return;
          if (dismiss) {
            msg.dismissed = true;
            saveChat();
            paint();
            return;
          }
          if (!apply || state.busy) return;
          state.busy = true;
          apply.disabled = true;
          apply.textContent = "Applying…";
          try {
            const was = Object.assign({}, state.dayTargets || state.targets);
            const data = await MacroApi.call("copilotApply", { proposal: msg.proposal });
            state.targets = data.targets;
            state.restPlan = data.restPlan || null;
            // The day on screen may not be today: the per-day map covers it; an older backend sends only today's.
            if (data.dayPlan) applyPlan(Object.assign({}, data, { dayTargets: undefined }));
            if (data.dayTargets === undefined) state.dayTargets = null; // an older backend: just the main targets
            else if (isToday()) {
              state.dayTargets = data.dayTargets;
              state.dayTargetsDate = state.viewDate;
            } else if (!data.dayPlan) {
              try {
                const me = await MacroApi.call("me", { date: state.viewDate });
                state.dayTargets = me.dayTargets || null;
                state.dayTargetsDate = state.viewDate;
              } catch (err2) {
                state.dayTargets = null;
              }
            }
            msg.applied = true;
            msg.was = was;
            const t = msg.proposal;
            const nums = hideKcal() ? `${Math.round(t.protein_g)}g protein, ${Math.round(t.carbs_g)}g carbs, ${Math.round(t.fat_g)}g fat` : `${Math.round(t.kcal)} kcal, ${Math.round(t.protein_g)}g protein, ${Math.round(t.carbs_g)}g carbs, ${Math.round(t.fat_g)}g fat`;
            state.chat.push({
              role: "assistant",
              note: true,
              content: t.applies_to === "today" ? `Today's targets are now ${nums}. Tomorrow goes back to normal.` : restPlanLine(t) || `Targets updated: ${nums}.`,
            });
            render();
            toast(t.applies_to === "today" ? "Today's targets updated" : restPlanLine(t) || "Targets updated");
          } catch (err) {
            apply.disabled = false;
            apply.textContent = "Apply these";
            state.chat.push({ role: "assistant", note: true, content: err.message || "Couldn't apply that. Nothing was changed." });
          } finally {
            state.busy = false;
          }
          saveChat();
          paint();
        });
        box.scrollTop = box.scrollHeight;
        return () => {
          state.chatAttach = null; // the sheet closed: no photo picker target any more
        };
      }
    );
  }

  // ---------------------------------------------------------------------------
  // Progress (free): this week (Screen Time style), weight vs goal, punches
  // ---------------------------------------------------------------------------

  const SVGNS = "http://www.w3.org/2000/svg";
  const W = 330; // chart viewBox width

  function svg(parent, tag, attrs, text) {
    const el = document.createElementNS(SVGNS, tag);
    Object.keys(attrs || {}).forEach((k) => el.setAttribute(k, attrs[k]));
    if (text != null) el.textContent = text;
    parent.appendChild(el);
    return el;
  }

  function shortDate(ymd) {
    const [y, m, d] = ymd.split("-").map(Number);
    return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("en-AU", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
  }

  function kgText(kg) {
    return (Math.round(kg * 10) / 10).toFixed(1);
  }

  /** Nice round y-axis ticks between lo and hi. */
  function ticks(lo, hi, count) {
    const span = hi - lo || 1;
    const raw = span / (count || 3);
    const mag = Math.pow(10, Math.floor(Math.log10(raw)));
    const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((m) => m >= raw) || raw;
    const out = [];
    for (let v = Math.ceil(lo / step) * step; v <= hi + 1e-9; v += step) out.push(Math.round(v * 100) / 100);
    return out;
  }

  function drawWeightChart(box, readout) {
    const p = state.progress;
    const all = p.weights || [];
    const trendAll = MacroCore.movingAverage(all, 7);
    const today = p.today;
    const from = state.progressRange ? MacroCore.addDays(today, -state.progressRange) : all.length ? all[0].date : today;
    const pts = all.filter((w) => w.date >= from);
    const trend = trendAll.filter((w) => w.date >= from);
    if (!pts.length) {
      box.innerHTML = `<p class="fuel-empty">Log a weigh-in and your trend line starts here. Weigh yourself first thing in the morning for the fairest comparison.</p>`;
      return;
    }
    // Pace line from the first trend point in view, peeking up to 2 weeks
    // past today — enough to see where it's heading without squashing the data.
    const g = p.goal || {};
    const pace = MacroCore.goalPace(trend[0].date, trend[0].kg, g.weekly_rate_kg, g.goal_weight_kg, MacroCore.addDays(today, 14));
    const x0 = pts[0].date;
    const x1 = pace.length && pace[1].date > today ? pace[1].date : today;
    const values = pts.map((q) => q.kg).concat(trend.map((q) => q.kg), pace.map((q) => q.kg));
    // The goal gets its own line only when it's close; otherwise it's named in the header.
    const goalNear = g.goal_weight_kg && Math.abs(g.goal_weight_kg - trend[trend.length - 1].kg) <= 3;
    if (goalNear) values.push(g.goal_weight_kg);
    const lo = Math.floor(Math.min.apply(null, values) - 0.5);
    const hi = Math.ceil(Math.max.apply(null, values) + 0.5);
    const H = 190, L = 42, R = W - 8, T = 14, B = H - 32;
    const span = Math.max(1, MacroCore.daysBetween(x0, x1));
    const x = (d) => L + ((R - L) * MacroCore.daysBetween(x0, d)) / span;
    const y = (v) => T + ((B - T) * (hi - v)) / (hi - lo || 1);
    const root = svg(box, "svg", { viewBox: `0 0 ${W} ${H}`, width: "100%", role: "img", "aria-label": "Weight trend" });
    ticks(lo, hi, 3).forEach((v) => {
      svg(root, "line", { x1: L, x2: R, y1: y(v), y2: y(v), class: "fuel-grid" });
      svg(root, "text", { x: L - 8, y: y(v) + 5, "text-anchor": "end" }, v);
    });
    if (goalNear) {
      svg(root, "line", { x1: L, x2: R, y1: y(g.goal_weight_kg), y2: y(g.goal_weight_kg), class: "fuel-goal" });
      svg(root, "text", { x: R, y: y(g.goal_weight_kg) - 7, "text-anchor": "end", class: "fuel-chart__strong" }, `Goal ${kgText(g.goal_weight_kg)} kg`);
    }
    if (pace.length) svg(root, "line", { x1: x(pace[0].date), y1: y(pace[0].kg), x2: x(pace[1].date), y2: y(pace[1].kg), class: "fuel-pace" });
    pts.forEach((q) => svg(root, "circle", { cx: x(q.date), cy: y(q.kg), r: 3.5, class: "fuel-dot" }));
    if (trend.length > 1) {
      svg(root, "polyline", { points: trend.map((q) => `${x(q.date)},${y(q.kg)}`).join(" "), class: "fuel-line" });
    }
    const last = trend[trend.length - 1];
    svg(root, "circle", { cx: x(last.date), cy: y(last.kg), r: 6, class: "fuel-dot--now" });
    svg(root, "text", { x: L, y: H - 6 }, shortDate(x0));
    svg(root, "text", { x: x(today), y: H - 6, "text-anchor": x1 > today ? "middle" : "end" }, "Today");
    if (x1 > today) svg(root, "text", { x: R, y: H - 6, "text-anchor": "end" }, pace[1].goalReached ? "Goal" : shortDate(x1));
    // Tap/hover targets bigger than the dots.
    pts.forEach((q) => {
      const avg = trendAll.find((t) => t.date === q.date);
      const hit = svg(root, "circle", { cx: x(q.date), cy: y(q.kg), r: 16, class: "fuel-hit" });
      const show = () => (readout.textContent = `${shortDate(q.date)} · ${kgText(q.kg)} kg${avg ? ` · 7-day average ${kgText(avg.kg)} kg` : ""}${q.by === "coach" ? " · logged by Max" : ""}`);
      hit.addEventListener("pointerenter", show);
      hit.addEventListener("click", show);
    });
  }

  const DAY_NAMES = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

  /** "Thursday 1 Oct" */
  function longDate(ymd) {
    const [y, m, d] = ymd.split("-").map(Number);
    return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("en-AU", { weekday: "long", day: "numeric", month: "short", timeZone: "UTC" });
  }

  /** Monday to Sunday of the week starting `weekStart`, from the last 14 days the server sends (always enough for this week and last). Days after today are `future`. */
  function weekDays(weekStart) {
    const p = state.progress;
    const out = [];
    for (let i = 0; i < 7; i++) {
      const date = MacroCore.addDays(weekStart, i);
      const d = (p.days || []).find((x) => x.date === date);
      out.push(Object.assign({ date: date, kcal: 0, protein_g: 0, target_kcal: null, green: false }, d || {}, { future: date > p.today }));
    }
    return out;
  }

  /** What one day's bar means, in words: shown under the chart when it's tapped. */
  function dayReadout(d) {
    if (!(d.kcal > 0)) return `${longDate(d.date)} · nothing logged`;
    const amount = hideKcal() ? (d.target_kcal ? `${Math.round((d.kcal / d.target_kcal) * 100)}% of your target` : "") : `${int(d.kcal)} kcal`;
    return [longDate(d.date), amount, `${int(d.protein_g)}g protein`, d.green ? "Green day ✓" : ""].filter(Boolean).join(" · ");
  }

  /**
   * The week, like iPhone Screen Time: one bar per day, Monday to Sunday,
   * as tall as what was eaten, green on a green day, grey otherwise, with
   * the target as a dashed line. Tap a day for its numbers. Big text on
   * purpose: plenty of Max's clients don't have young eyes.
   */
  function drawWeek(box) {
    const p = state.progress;
    const hide = hideKcal();
    const last = state.progressWeek === "last";
    const week = last ? p.lastWeek : p.thisWeek;
    const days = weekDays(week.weekStart);
    const logged = days.filter((d) => !d.future && d.kcal > 0);
    const greens = days.filter((d) => d.green).length;
    const withTarget = days.filter((d) => d.target_kcal > 0);
    const target = withTarget.length ? withTarget[withTarget.length - 1].target_kcal : null;
    const top = Math.max(target ? target * 1.2 : 0, ...days.map((d) => d.kcal || 0), 1);
    const frac = (v) => Math.min(1, v / top);
    const avg = logged.length ? logged.reduce((sum, d) => sum + (hide ? d.protein_g : d.kcal), 0) / logged.length : null;
    const cols = days
      .map((d, i) => {
        const bar = d.kcal > 0 ? `<span class="fuel-wk__bar${d.green ? " is-green" : ""}" style="height:${Math.max(2, frac(d.kcal) * 100).toFixed(1)}%"></span>` : "";
        const label = d.date === p.today ? "Today" : DAY_NAMES[i];
        return `<button type="button" class="fuel-wk__col${d.date === p.today ? " is-today" : ""}" data-day="${d.date}"${d.future ? " disabled" : ""} aria-label="${esc(d.future ? `${longDate(d.date)}, still to come` : dayReadout(d))}">
            <span class="fuel-wk__track">${bar}</span>
            <span class="fuel-wk__day">${label}</span>
          </button>`;
      })
      .join("");
    const line = target
      ? `<span class="fuel-wk__target" style="bottom:calc(var(--wk-day) + var(--wk-h) * ${frac(target).toFixed(3)})" aria-hidden="true"><span>${hide ? "Target" : `Target ${int(target)}`}</span></span>`
      : "";
    const startText = days[0].date === p.today ? "" : "Tap a day to see its numbers.";
    box.innerHTML = `
      <div class="fuel-seg fuel-seg--big" data-week-pick>
        <button type="button" data-week="this" class="${last ? "" : "is-on"}">This week</button>
        <button type="button" data-week="last" class="${last ? "is-on" : ""}">Last week</button>
      </div>
      <div class="fuel-wk__head">
        <span class="fuel-wk__big">${greens}<span class="fuel-wk__unit">green day${greens === 1 ? "" : "s"}</span></span>
        <span class="fuel-wk__avg">${avg != null ? `Daily average ${hide ? `${int(avg)}g protein` : `${int(avg)} kcal`}` : last ? "Nothing logged last week" : "Nothing logged yet this week"}</span>
      </div>
      <div class="fuel-wk__plot">${line}${cols}</div>
      <p class="fuel-wk__readout" data-wk-readout aria-live="polite">${esc(startText)}</p>
      <p class="fuel-wk__key"><span class="fuel-wk__swatch" aria-hidden="true"></span>Green day = protein hit and ${hide ? "on target" : "calories within 10% of your target"}.</p>`;
    const readout = box.querySelector("[data-wk-readout]");
    const pick = (date) => {
      const d = days.find((x) => x.date === date);
      if (!d || d.future) return;
      box.querySelectorAll(".fuel-wk__col").forEach((c) => c.classList.toggle("is-picked", c.dataset.day === date));
      readout.textContent = dayReadout(d);
    };
    box.querySelector(".fuel-wk__plot").addEventListener("click", (e) => {
      const col = e.target.closest("[data-day]");
      if (col) pick(col.dataset.day);
    });
    box.querySelector("[data-week-pick]").addEventListener("click", (e) => {
      const b = e.target.closest("[data-week]");
      if (!b || b.dataset.week === state.progressWeek) return;
      state.progressWeek = b.dataset.week;
      drawWeek(box);
    });
    // Open on today, so the numbers you came for are already there.
    if (!last && days.some((d) => d.date === p.today)) pick(p.today);
  }

  function punchText(p) {
    const need = p.punchEvery || 5;
    const lw = p.lastWeek;
    const tw = p.thisWeek;
    const daysLeft = tw.days.filter((d) => d.date >= p.today).length;
    const lines = [];
    // The free session is a one-time bonus: once it's done there are no punches to earn, so the week is just the week.
    if (p.loyalty && p.loyalty.done) {
      if (lw.greenDays > 0) lines.push(`Last week: ${lw.greenDays} green day${lw.greenDays === 1 ? "" : "s"}.`);
      lines.push(tw.greenDays >= need ? "A strong week so far. Nice work." : `This week: ${tw.greenDays} green day${tw.greenDays === 1 ? "" : "s"} so far.`);
      return lines.join(" ");
    }
    if (lw.earnsPunch) {
      lines.push(lw.awarded ? `Last week: ${lw.greenDays} green days = +1 punch.` : `Last week: ${lw.greenDays} green days. Your punch lands on your card by tomorrow morning.`);
    } else if (lw.greenDays > 0) {
      lines.push(`Last week: ${lw.greenDays} green day${lw.greenDays === 1 ? "" : "s"}.`);
    }
    if (tw.greenDays >= need) lines.push("This week's punch is in the bag. Nice work.");
    else if (need - tw.greenDays <= daysLeft) {
      const more = need - tw.greenDays;
      lines.push(`This week: ${more} more green day${more === 1 ? "" : "s"} earns a punch.`);
    } else lines.push("Fresh start Monday. Every green day still counts.");
    return lines.join(" ");
  }

  function pegsHtml(loyalty) {
    if (!loyalty || loyalty.done) return "";
    const filled = loyalty.owed ? 10 : Math.min(10, loyalty.attended + loyalty.punches);
    let pegs = "";
    for (let i = 0; i < 10; i++) {
      pegs += `<div class="card__loyalty-peg${i < filled ? " card__loyalty-peg--filled" : i === 9 ? " card__loyalty-peg--next" : ""}"></div>`;
    }
    return `
      <div class="fuel-punch">
        <div class="card__loyalty-head">
          <span class="card__label card__label--red">Sessions to free</span>
          <span class="card__loyalty-count">${loyalty.owed ? "Free session ready" : `${filled}/10`}</span>
        </div>
        <div class="card__loyalty-bar">${pegs}</div>
        <span class="fuel-row__note">${int(loyalty.attended)} class${loyalty.attended === 1 ? "" : "es"} + ${int(loyalty.punches)} bonus punch${loyalty.punches === 1 ? "" : "es"} (Fuel and referrals)</span>
      </div>`;
  }

  async function openProgress() {
    sheetLoading("Loading your progress", "progress");
    try {
      const data = await MacroApi.call("progress", {});
      state.progress = data.progress;
      renderProgress();
    } catch (err) {
      sheetError("Couldn't load your progress", err.message, "");
    }
  }

  function renderProgress() {
    const p = state.progress;
    const lastTrend = MacroCore.movingAverage(p.weights || [], 7).pop();
    const ranges = [[28, "4 wks"], [84, "12 wks"], [0, "All"]];
    openSheet(
      `<h2 class="fuel-sheet__title" id="fuelSheetTitle">Progress</h2>
       <div class="fuel-panel fuel-chartcard">
         <span class="card__label card__label--red">Your week</span>
         <div class="fuel-wk" data-week-chart></div>
         <p class="fuel-punch__text">${esc(punchText(p))}</p>
         ${pegsHtml(p.loyalty)}
       </div>
       ${
         p.hideWeight
           ? '<div class="fuel-panel"><span class="card__label card__label--red">Weight</span><p class="fuel-empty">Weight is hidden. You can turn it back on in Fuel settings.</p></div>'
           : `<div class="fuel-panel fuel-chartcard">
                <span class="card__label card__label--red">Weight</span>
                <div class="fuel-chartcard__head">
                  <span class="fuel-row__nums">${lastTrend ? kgText(lastTrend.kg) : "–"}<span class="fuel-row__unit">kg</span></span>
                  <span class="fuel-row__note">${lastTrend ? "7-day average" : "No weigh-ins yet"}${p.goal && p.goal.goal_weight_kg ? ` · goal ${kgText(p.goal.goal_weight_kg)} kg` : ""}</span>
                </div>
                <form class="fuel-inline" data-weight-form autocomplete="off">
                  <input class="fuel-input" name="kg" type="number" inputmode="decimal" step="0.1" min="30" max="300" placeholder="Today's weight (kg)" aria-label="Today's weight in kg" />
                  <button class="fuel-btn" type="submit">Log</button>
                </form>
                <label class="fuel-check" data-food-row hidden><input type="checkbox" data-food-adjust checked /><span data-food-text></span></label>
                <label class="fuel-check"><input type="checkbox" data-shoes-adjust /><span>Weighed in shoes: take off ${kgText(state.member && state.member.shoe_kg != null ? state.member.shoe_kg : 0.8)} kg</span></label>
                <p class="fuel-disclaimer" data-food-note hidden></p>
                <div class="fuel-seg fuel-seg--big" data-range>${ranges.map(([d, l]) => `<button type="button" data-days="${d}" class="${state.progressRange === d ? "is-on" : ""}">${l}</button>`).join("")}</div>
                <div class="fuel-chart" data-weight-chart></div>
                <p class="fuel-readout" data-weight-readout>Tap a dot for the details.</p>
                <p class="fuel-legend"><span class="fuel-key fuel-key--line"></span>7-day average <span class="fuel-key fuel-key--dot"></span>weigh-ins ${p.goal && p.goal.weekly_rate_kg ? '<span class="fuel-key fuel-key--pace"></span>goal pace' : ""}</p>
              </div>`
       }
       ${scanPanelHtml(p)}
       <button class="fuel-btn fuel-btn--quiet" type="button" data-close>Done</button>`,
      (body) => {
        wireScanPanel(body);
        const wBox = body.querySelector("[data-weight-chart]");
        if (wBox) drawWeightChart(wBox, body.querySelector("[data-weight-readout]"));
        drawWeek(body.querySelector("[data-week-chart]"));
        const range = body.querySelector("[data-range]");
        if (range) {
          range.addEventListener("click", (e) => {
            const b = e.target.closest("[data-days]");
            if (!b) return;
            state.progressRange = Number(b.dataset.days);
            range.querySelectorAll("button").forEach((x) => x.classList.toggle("is-on", x === b));
            wBox.innerHTML = "";
            drawWeightChart(wBox, body.querySelector("[data-weight-readout]"));
          });
        }
        const form = body.querySelector("[data-weight-form]");
        // Food still on board (2026-12-14): an estimate from what's logged, taken off today's weigh-in.
        let foodQuote = null;
        if (form) {
          MacroApi.call("weightQuote")
            .then((r) => {
              const f = r.food;
              if (!f || !(f.kg >= 0.1)) return;
              foodQuote = f;
              body.querySelector("[data-food-text]").textContent = `Take off food still on board: −${f.kg.toFixed(1)} kg`;
              const note = body.querySelector("[data-food-note]");
              note.textContent = `${f.items} food item${f.items === 1 ? "" : "s"} logged recently, the latest ${f.lastHours === 0 ? "just now" : f.lastHours + " h ago"}. An estimate, so a weigh-in after a meal lines up with one before breakfast.`;
              body.querySelector("[data-food-row]").hidden = false;
              note.hidden = false;
            })
            .catch(() => {});
        }
        if (form) {
          form.addEventListener("submit", async (e) => {
            e.preventDefault();
            const kg = Number(form.kg.value);
            if (!(kg >= 30 && kg <= 300)) {
              toast("Enter your weight in kg");
              return;
            }
            const btn = form.querySelector("button");
            btn.disabled = true;
            try {
              const adjust = !!(foodQuote && body.querySelector("[data-food-adjust]").checked);
              const shoes = !!body.querySelector("[data-shoes-adjust]").checked;
              const data = await MacroApi.call("logWeight", Object.assign({ kg: kg, date: MacroCore.sydneyDate() }, adjust ? { adjust: true } : {}, shoes ? { shoes: true } : {}));
              state.progress.weights = data.weights;
              state.weightTrend = data.weightTrend;
              render();
              renderProgress();
              toast("Weight logged");
            } catch (err) {
              btn.disabled = false;
              toast(err.message);
            }
          });
        }
      }
    );
  }

  // ---------------------------------------------------------------------------
  // Body scans (EVOLT, 2026-11-03): free on every plan. A photo of the report
  // → weight, body fat %, fat mass and muscle mass, which the client checks
  // before saving, then graphed in Progress. Fuel only records the numbers;
  // it never says what they mean (scope of practice).
  // ---------------------------------------------------------------------------

  // "weight" ones are hidden with Hide weight, since fat mass gives weight away.
  const SCAN_METRICS = [
    { key: "body_fat_pct", label: "Body fat", unit: "%", weight: false },
    { key: "muscle_mass_kg", label: "Muscle", unit: "kg", weight: false },
    { key: "fat_mass_kg", label: "Fat mass", unit: "kg", weight: true },
    { key: "weight_kg", label: "Weight", unit: "kg", weight: true },
  ];
  let scanMetric = "body_fat_pct";

  function scanMetrics() {
    const hide = state.progress && state.progress.hideWeight;
    return SCAN_METRICS.filter((m) => !(hide && m.weight));
  }

  function scanDate(ymd) {
    const [y, m, d] = ymd.split("-").map(Number);
    const opts = { day: "numeric", month: "short", timeZone: "UTC" };
    if (String(y) !== MacroCore.sydneyDate().slice(0, 4)) opts.year = "numeric";
    return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("en-AU", opts);
  }

  /** "▼ 0.8 since 3 Oct": the change from the scan before, with no judgement either way. */
  function scanChange(scans, key) {
    const have = scans.filter((s) => s[key] != null);
    if (have.length < 2) return "";
    const last = have[have.length - 1];
    const prev = have[have.length - 2];
    const diff = Math.round((last[key] - prev[key]) * 10) / 10;
    if (!diff) return `Same as ${scanDate(prev.date)}`;
    return `${diff < 0 ? "▼" : "▲"} ${kgText(Math.abs(diff))} since ${scanDate(prev.date)}`;
  }

  function scanPanelHtml(p) {
    const scans = p.bodyScans || [];
    const last = scans[scans.length - 1];
    const ai = state.aiEnabled;
    const metrics = scanMetrics();
    if (!metrics.some((m) => m.key === scanMetric)) scanMetric = metrics[0].key;
    const stats = last
      ? `<div class="fuel-scan-stats">${metrics
          .map((m) => {
            const v = last[m.key];
            return `<div class="fuel-scan-stat">
                <span class="fuel-scan-stat__label">${m.label}</span>
                <span class="fuel-scan-stat__value">${v != null ? kgText(v) : "–"}<small>${m.unit}</small></span>
                <span class="fuel-scan-stat__change">${esc(scanChange(scans, m.key))}</span>
              </div>`;
          })
          .join("")}</div>`
      : "";
    const chart = scans.length
      ? `<div class="fuel-seg fuel-seg--big" data-scan-metric>${metrics
          .map((m) => `<button type="button" data-key="${m.key}" class="${m.key === scanMetric ? "is-on" : ""}">${m.label}</button>`)
          .join("")}</div>
         <div class="fuel-chart" data-scan-chart></div>
         <p class="fuel-readout" data-scan-readout>Tap a dot for the details.</p>`
      : "";
    return `
      <div class="fuel-panel fuel-chartcard">
        <span class="card__label card__label--red">Body scans</span>
        <div class="fuel-chartcard__head">
          <span class="fuel-row__note">${last ? `Last EVOLT scan ${esc(scanDate(last.date))}` : "Had an EVOLT body scan? Snap the report and Fuel reads your numbers, so you can see them change from scan to scan."}</span>
        </div>
        ${stats}
        ${chart}
        ${
          ai
            ? `<div class="fuel-sheet__row">
                 <button class="fuel-btn" type="button" data-scan="camera">${ICONS.camera}Snap my scan</button>
                 <button class="fuel-btn fuel-btn--ghost" type="button" data-scan="library">From photos</button>
               </div>`
            : ""
        }
        <div class="fuel-sheet__row">
          <button class="fuel-btn fuel-btn--quiet" type="button" data-scan="type">Type it in</button>
          ${scans.length ? '<button class="fuel-btn fuel-btn--quiet" type="button" data-scan="list">All scans</button>' : ""}
        </div>
        <p class="fuel-disclaimer">Fuel keeps a copy of the numbers on your report, nothing more. For what they mean for your health, talk to your GP.</p>
      </div>`;
  }

  function wireScanPanel(body) {
    const box = body.querySelector("[data-scan-chart]");
    const readout = body.querySelector("[data-scan-readout]");
    if (box) drawScanChart(box, readout);
    const seg = body.querySelector("[data-scan-metric]");
    if (seg) {
      seg.addEventListener("click", (e) => {
        const b = e.target.closest("[data-key]");
        if (!b) return;
        scanMetric = b.dataset.key;
        seg.querySelectorAll("button").forEach((x) => x.classList.toggle("is-on", x === b));
        box.innerHTML = "";
        readout.textContent = "Tap a dot for the details.";
        drawScanChart(box, readout);
      });
    }
    body.querySelectorAll("[data-scan]").forEach((b) =>
      b.addEventListener("click", () => {
        const how = b.dataset.scan;
        // input.click() has to happen inside this tap handler, or iOS Safari won't open the camera.
        if (how === "camera" || how === "library") pickPhoto("bodyscan", how === "camera");
        else if (how === "type") openScanForm(null);
        else openScanList();
      })
    );
  }

  function drawScanChart(box, readout) {
    const scans = (state.progress.bodyScans || []).filter((s) => s[scanMetric] != null);
    const metric = SCAN_METRICS.find((m) => m.key === scanMetric);
    if (!scans.length) {
      box.innerHTML = `<p class="fuel-empty">No ${metric.label.toLowerCase()} on your scans yet.</p>`;
      return;
    }
    const vals = scans.map((s) => s[scanMetric]);
    const pad = Math.max(0.5, (Math.max.apply(null, vals) - Math.min.apply(null, vals)) * 0.15);
    const lo = Math.floor(Math.min.apply(null, vals) - pad);
    const hi = Math.ceil(Math.max.apply(null, vals) + pad);
    const H = 170, L = 42, R = W - 12, T = 14, B = H - 32;
    const x0 = scans[0].date;
    const x1 = scans[scans.length - 1].date;
    const span = MacroCore.daysBetween(x0, x1);
    const x = (d) => (span ? L + ((R - L) * MacroCore.daysBetween(x0, d)) / span : (L + R) / 2);
    const y = (v) => T + ((B - T) * (hi - v)) / (hi - lo || 1);
    const root = svg(box, "svg", { viewBox: `0 0 ${W} ${H}`, width: "100%", role: "img", "aria-label": metric.label + " over your scans" });
    ticks(lo, hi, 3).forEach((v) => {
      svg(root, "line", { x1: L, x2: R, y1: y(v), y2: y(v), class: "fuel-grid" });
      svg(root, "text", { x: L - 6, y: y(v) + 4, "text-anchor": "end", class: "fuel-axis" }, kgText(v).replace(/\.0$/, ""));
    });
    svg(root, "text", { x: L, y: H - 8, class: "fuel-axis" }, scanDate(x0));
    if (span) svg(root, "text", { x: R, y: H - 8, "text-anchor": "end", class: "fuel-axis" }, scanDate(x1));
    if (scans.length > 1) {
      svg(root, "polyline", { points: scans.map((s) => `${x(s.date)},${y(s[scanMetric])}`).join(" "), class: "fuel-line" });
    }
    scans.forEach((s) => {
      const dot = svg(root, "circle", { cx: x(s.date), cy: y(s[scanMetric]), r: 6, class: "fuel-scan-dot" });
      // A bigger invisible circle on top, so the dot is easy to tap.
      const hit = svg(root, "circle", { cx: x(s.date), cy: y(s[scanMetric]), r: 18, class: "fuel-hit", tabindex: "0", role: "button", "aria-label": shortDate(s.date) });
      const show = () => {
        root.querySelectorAll(".fuel-scan-dot").forEach((d) => d.classList.toggle("is-on", d === dot));
        readout.textContent = `${shortDate(s.date)}: ${kgText(s[scanMetric])}${metric.unit === "%" ? "%" : " kg"} ${metric.label.toLowerCase()}`;
      };
      hit.addEventListener("click", show);
      hit.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") show();
      });
    });
    if (scans.length === 1) readout.textContent = "One scan so far. Your line starts at the next one.";
  }

  async function readBodyScan(file) {
    sheetLoading("Reading your scan", "scan");
    let data;
    try {
      // Reports have small print, so this goes up bigger than a meal photo.
      const image = await resizeImage(file, 1600, 0.85);
      data = await MacroApi.call("analyseBodyScan", { image: image }, { timeoutMs: 90000 });
    } catch (err) {
      sheetError(
        "Couldn't read it",
        err.message,
        (err.code === "scan_limit" ? "" : '<button class="fuel-btn" type="button" data-retry="bodyscan">Try another photo</button>') +
          '<button class="fuel-btn fuel-btn--ghost" type="button" data-retry="scantype">Type the numbers in</button>'
      );
      return;
    }
    openScanForm(data.scan);
  }

  /** Check (or type) a scan's numbers, then save. read = what the AI read, or null to type them in. */
  function openScanForm(read) {
    const v = read || {};
    const field = (key, label, step) =>
      `<label class="fuel-field"><span class="card__label">${label}</span><input class="fuel-input" name="${key}" type="number" inputmode="decimal" step="${step}" value="${v[key] != null ? esc(v[key]) : ""}" placeholder="–" /></label>`;
    openSheet(
      `<h2 class="fuel-sheet__title" id="fuelSheetTitle">${read ? "Check your scan" : "Add a scan"}</h2>
       <p class="fuel-sheet__sub">${read ? "Make sure these match your report, and fix anything that doesn't." : "Copy these from your EVOLT report. Leave any you don't have blank."}</p>
       ${v.warning ? `<p class="fuel-error">${esc(v.warning)}</p>` : ""}
       <form class="fuel-scan-form" data-scan-form autocomplete="off">
         <label class="fuel-field"><span class="card__label">Scan date${read && !v.dateFound ? " (not on the photo, so check it)" : ""}</span><input class="fuel-input" name="date" type="date" max="${MacroCore.sydneyDate()}" value="${esc(v.date || MacroCore.sydneyDate())}" required /></label>
         <div class="fuel-fields2">
           ${field("weight_kg", "Weight (kg)", "0.1")}
           ${field("body_fat_pct", "Body fat (%)", "0.1")}
           ${field("muscle_mass_kg", "Skeletal muscle (kg)", "0.1")}
           ${field("fat_mass_kg", "Fat mass (kg)", "0.1")}
         </div>
         <button class="fuel-btn" type="submit">Save scan</button>
       </form>
       <button class="fuel-btn fuel-btn--quiet" type="button" data-back>Back to progress</button>`,
      (body) => {
        const form = body.querySelector("[data-scan-form]");
        body.querySelector("[data-back]").addEventListener("click", () => renderProgress());
        form.addEventListener("submit", async (e) => {
          e.preventDefault();
          const btn = form.querySelector("button[type=submit]");
          btn.disabled = true;
          const fields = { date: form.date.value, confidence: v.confidence || "" };
          ["weight_kg", "body_fat_pct", "muscle_mass_kg", "fat_mass_kg"].forEach((k) => (fields[k] = form[k].value));
          try {
            const data = await MacroApi.call("saveBodyScan", fields);
            state.progress.bodyScans = data.bodyScans;
            if (!state.progress.hideWeight) state.progress.weights = data.weights;
            state.weightTrend = data.weightTrend;
            render();
            renderProgress();
            toast("Scan saved");
          } catch (err) {
            btn.disabled = false;
            toast(err.message);
          }
        });
      }
    );
  }

  function openScanList() {
    const scans = (state.progress.bodyScans || []).slice().reverse();
    const metrics = scanMetrics();
    openSheet(
      `<h2 class="fuel-sheet__title" id="fuelSheetTitle">All scans</h2>
       <div class="fuel-scan-list">${scans
         .map(
           (s) => `<div class="fuel-panel fuel-scan-row" data-id="${esc(s.id)}">
              <div class="fuel-scan-row__head"><b>${esc(shortDate(s.date))}</b>${s.by === "coach" ? '<span class="fuel-row__note">Added by Max</span>' : ""}</div>
              <p class="fuel-row__note">${metrics
                .filter((m) => s[m.key] != null)
                .map((m) => `${m.label} ${kgText(s[m.key])}${m.unit === "%" ? "%" : " kg"}`)
                .join(" · ")}</p>
              <button class="fuel-btn fuel-btn--quiet" type="button" data-del>Delete</button>
            </div>`
         )
         .join("")}</div>
       <button class="fuel-btn fuel-btn--quiet" type="button" data-back>Back to progress</button>`,
      (body) => {
        body.querySelector("[data-back]").addEventListener("click", () => renderProgress());
        body.querySelectorAll("[data-del]").forEach((b) =>
          b.addEventListener("click", async () => {
            // Two taps, so a stray one can't lose a scan.
            if (!b.dataset.armed) {
              b.dataset.armed = "1";
              b.textContent = "Tap again to delete";
              return;
            }
            b.disabled = true;
            try {
              const data = await MacroApi.call("deleteBodyScan", { scanId: b.closest("[data-id]").dataset.id });
              state.progress.bodyScans = data.bodyScans;
              toast("Scan deleted");
              if (data.bodyScans.length) openScanList();
              else renderProgress();
            } catch (err) {
              b.disabled = false;
              toast(err.message);
            }
          })
        );
      }
    );
  }

  // ---------------------------------------------------------------------------
  // Edit an entry
  // ---------------------------------------------------------------------------

  function isFavourite(name) {
    return state.favourites.find((f) => f.name.toLowerCase() === String(name).toLowerCase());
  }

  function openEdit(entry) {
    const draft = { name: entry.name, grams: entry.grams, meal: entry.meal, per100: entry.per100 };
    const max = Math.min(2000, Math.max(50, Math.ceil((entry.grams * 2.5) / 10) * 10));
    const serves = isServes(entry);
    openSheet(
      `<input class="fuel-item__name fuel-sheet__title" id="fuelSheetTitle" value="${esc(entry.name)}" data-ename aria-label="Food name" maxlength="80" />
       <div class="fuel-item">
         <div class="fuel-item__grams">
           ${
             serves
               ? `<label class="fuel-item__gin fuel-item__gin--serves"><input class="fuel-input" type="number" inputmode="decimal" min="0" max="50" step="0.5" value="${entry.grams / 100}" data-egrams aria-label="Serves" /><span>serves</span></label>`
               : `<input class="fuel-range" type="range" min="0" max="${max}" step="${max > 400 ? 5 : 1}" value="${Math.min(max, entry.grams)}" data-erange aria-label="Amount" />
           <label class="fuel-item__gin"><input class="fuel-input" type="number" inputmode="decimal" min="0" max="5000" value="${entry.grams}" data-egrams aria-label="Grams" /><span>g</span></label>`
           }
         </div>
         <div class="fuel-item__macros" data-emacros>${macroLine(MacroCore.scale(entry.per100, entry.grams), { bold: true })}</div>
       </div>
       <div class="fuel-seg">
         ${MacroCore.MEALS.map((m) => `<button type="button" data-emeal="${m}" class="${m === entry.meal ? "is-on" : ""}">${MEAL_SHORT[m]}</button>`).join("")}
       </div>
       <button class="fuel-btn" type="button" data-esave>Save</button>
       <div class="fuel-sheet__row">
         <button class="fuel-btn fuel-btn--quiet" type="button" data-efav>${isFavourite(entry.name) ? "★ In favourites" : "☆ Add to favourites"}</button>
         <button class="fuel-btn fuel-btn--quiet" type="button" data-edelete>Delete</button>
       </div>`,
      (body) => {
        const range = body.querySelector("[data-erange]");
        const box = body.querySelector("[data-egrams]");
        const macros = body.querySelector("[data-emacros]");
        const per = serves ? 100 : 1; // a serves box shows grams / 100
        const update = (g, from) => {
          draft.grams = Math.max(0, Math.min(5000, Number(g) || 0));
          if (range && from !== "range") range.value = Math.min(Number(range.max), draft.grams);
          if (from !== "box") box.value = draft.grams / per;
          macros.innerHTML = macroLine(MacroCore.scale(draft.per100, draft.grams), { bold: true });
        };
        if (range) range.addEventListener("input", () => update(range.value, "range"));
        box.addEventListener("input", () => update(box.value * per, "box"));
        body.querySelector("[data-ename]").addEventListener("input", (e) => (draft.name = e.target.value));
        body.querySelectorAll("[data-emeal]").forEach((b) =>
          b.addEventListener("click", () => {
            draft.meal = b.dataset.emeal;
            body.querySelectorAll("[data-emeal]").forEach((x) => x.classList.toggle("is-on", x === b));
          })
        );
        body.querySelector("[data-esave]").addEventListener("click", async (e) => {
          if (!(draft.grams > 0)) {
            toast("Set an amount above 0, or delete it");
            return;
          }
          e.target.disabled = true;
          try {
            const data = await MacroApi.call("updateEntry", {
              entryId: entry.id,
              grams: draft.grams,
              meal: draft.meal,
              name: draft.name,
            });
            state.day = data.day;
            render();
            closeSheet();
            toast("Saved");
          } catch (err) {
            e.target.disabled = false;
            toast(err.message);
          }
        });
        const del = body.querySelector("[data-edelete]");
        del.addEventListener("click", async () => {
          if (!del.dataset.armed) {
            del.dataset.armed = "1";
            del.textContent = "Tap again to delete";
            del.style.color = "var(--white)";
            return;
          }
          del.disabled = true;
          try {
            const data = await MacroApi.call("deleteEntry", { entryId: entry.id });
            state.day = data.day;
            render();
            closeSheet();
            toast("Deleted");
          } catch (err) {
            del.disabled = false;
            toast(err.message);
          }
        });
        const fav = body.querySelector("[data-efav]");
        fav.addEventListener("click", async () => {
          fav.disabled = true;
          try {
            const existing = isFavourite(draft.name);
            const data = existing
              ? await MacroApi.call("removeFavourite", { favouriteId: existing.id })
              : await MacroApi.call("addFavourite", {
                  item: { name: draft.name, grams: draft.grams, per100: draft.per100, source: entry.source },
                });
            state.favourites = data.favourites;
            fav.textContent = isFavourite(draft.name) ? "★ In favourites" : "☆ Add to favourites";
            render();
          } catch (err) {
            toast(err.message);
          } finally {
            fav.disabled = false;
          }
        });
      }
    );
  }

  function openFavourites() {
    const list = state.favourites;
    const meals = state.meals || [];
    openSheet(
      `<h2 class="fuel-sheet__title" id="fuelSheetTitle">Favourites</h2>
       <p class="fuel-sheet__sub">Tap a favourite on the Fuel screen to log it in one go. Add more from any logged item.</p>
       <span class="card__label">Saved meals</span>
       <div class="fuel-panel">
         ${
           meals.length
             ? meals
                 .map((m) => {
                   const t = mealTotals(m);
                   return `
           <div class="fuel-entry" style="cursor:default">
             <span><span class="fuel-entry__name">${esc(m.name)}</span><span class="fuel-entry__meta">${esc(m.items.map((it) => it.name).join(", "))} · ${macroLine(t)}</span></span>
             <button class="fuel-item__remove" type="button" data-unmeal="${esc(m.id)}" aria-label="Delete ${esc(m.name)}">${ICONS.x}</button>
           </div>`;
                 })
                 .join("")
             : '<p class="fuel-empty">No saved meals yet. Build one with Add food, then tap "Save as a meal".</p>'
         }
       </div>
       <span class="card__label">Foods</span>
       <div class="fuel-panel">
         ${
           list.length
             ? list
                 .map(
                   (f) => `
           <div class="fuel-entry" style="cursor:default">
             <span><span class="fuel-entry__name">${esc(f.name)}</span><span class="fuel-entry__meta">${amountText(f)} · ${macroLine(MacroCore.scale(f.per100, f.grams))}</span></span>
             <button class="fuel-item__remove" type="button" data-unfav="${esc(f.id)}" aria-label="Remove ${esc(f.name)}">${ICONS.x}</button>
           </div>`
                 )
                 .join("")
             : '<p class="fuel-empty">No favourites yet.</p>'
         }
       </div>
       <button class="fuel-btn fuel-btn--quiet" type="button" data-close>Done</button>`,
      (body) => {
        body.querySelectorAll("[data-unmeal]").forEach((b) =>
          b.addEventListener("click", async () => {
            b.disabled = true;
            try {
              const data = await MacroApi.call("deleteMeal", { mealId: b.dataset.unmeal });
              state.meals = data.meals || [];
              render();
              openFavourites();
            } catch (err) {
              b.disabled = false;
              toast(err.message);
            }
          })
        );
        body.querySelectorAll("[data-unfav]").forEach((b) =>
          b.addEventListener("click", async () => {
            b.disabled = true;
            try {
              const data = await MacroApi.call("removeFavourite", { favouriteId: b.dataset.unfav });
              state.favourites = data.favourites;
              render();
              openFavourites();
            } catch (err) {
              b.disabled = false;
              toast(err.message);
            }
          })
        );
      }
    );
  }

  // ---------------------------------------------------------------------------
  // Targets
  // ---------------------------------------------------------------------------

  const EAT_FOR_HEALTH_CALCULATOR = "https://www.eatforhealth.gov.au/nutrition-calculators/daily-energy-requirements-calculator";

  /**
   * "Calculate for me" (2026-11-09): only ever shown to a client Max has
   * personally exempted from the scope-of-practice rule (himself, family).
   * A plain Mifflin-St Jeor + activity estimate that fills the same target
   * fields below — nothing here is saved or sent anywhere by itself, and
   * the normal checkTargets save path (with the exempt floor waived) still
   * runs when they tap Save.
   */
  const CALC_ACTIVITY = [
    { v: "sedentary", label: "Little to no exercise", mult: 1.2 },
    { v: "light", label: "Light exercise, 1–3x/week", mult: 1.375 },
    { v: "moderate", label: "Moderate exercise, 3–5x/week", mult: 1.55 },
    { v: "active", label: "Hard exercise, 6–7x/week", mult: 1.725 },
    { v: "veryActive", label: "Very hard exercise + physical job", mult: 1.9 },
  ];
  const CALC_GOAL = [
    { v: "lose", label: "Lose weight", pct: -0.2 },
    { v: "maintain", label: "Maintain", pct: 0 },
    { v: "gain", label: "Gain weight", pct: 0.15 },
  ];
  function calcEstimate_(f) {
    const bmr = f.sex === "female" ? 10 * f.weightKg + 6.25 * f.heightCm - 5 * f.age - 161 : 10 * f.weightKg + 6.25 * f.heightCm - 5 * f.age + 5;
    const act = CALC_ACTIVITY.find((a) => a.v === f.activity) || CALC_ACTIVITY[1];
    const goal = CALC_GOAL.find((g) => g.v === f.goal) || CALC_GOAL[1];
    const kcal = Math.max(1, Math.round(bmr * act.mult * (1 + goal.pct)));
    const protein_g = Math.round(f.weightKg * 2);
    const fat_g = Math.round((kcal * 0.25) / 9);
    const carbs_g = Math.max(0, Math.round((kcal - protein_g * 4 - fat_g * 9) / 4));
    return { kcal, protein_g, carbs_g, fat_g };
  }

  /**
   * Your targets (2026-10-29, scope of practice): the client types their own
   * daily calories, protein, carbs and fat. Beside them, what their numbers
   * work out to as a share of their calories, against the general adult
   * ranges from the Nutrient Reference Values, as information only. Nothing
   * is worked out for them. Under 1,200 kcal won't save (Max's call).
   */
  // Rest-day numbers inside "Your targets" (2026-12-18): the numbers above are the training-day numbers; a rest plan is its own four numbers
  // plus which days they apply to: chosen weekdays, or "schedule" = the days their training program has nothing on (A/B weeks included).
  const REST_DAYS = [["mon", "Mon"], ["tue", "Tue"], ["wed", "Wed"], ["thu", "Thu"], ["fri", "Fri"], ["sat", "Sat"], ["sun", "Sun"]];

  function restSectionHtml_() {
    const rp = state.restPlan;
    const v = (k) => (rp && rp[k] > 0 ? Math.round(rp[k]) : "");
    const days = rp ? rp.days : [];
    const field = (k, label, unit) => `
      <div class="tg-field">
        <label class="tg-label" for="tg-rest_${k}">${label}</label>
        <span class="tg-input"><input id="tg-rest_${k}" name="rest_${k}" type="text" inputmode="numeric" value="${esc(v(k))}" /><span>${unit}</span></span>
      </div>`;
    return `<div class="tg-rest" data-rest>
      <label class="fuel-toggle tg-rest__head">Different numbers on rest days <input type="checkbox" data-rest-on ${rp ? "checked" : ""} /></label>
      <div data-rest-body ${rp ? "" : "hidden"}>
        <p class="tg-info">The numbers above are for training days. These are for rest days.</p>
        ${field("kcal", "Calories", "kcal")}${field("protein_g", "Protein", "g")}${field("carbs_g", "Carbs", "g")}${field("fat_g", "Fat", "g")}
        <p class="card__label">Which days are rest days?</p>
        <div class="rm-days">
          <button class="rm-day tg-rest__sched" type="button" data-rest-mode="schedule" aria-pressed="${days.indexOf("schedule") >= 0}">The days I'm not training</button>
        </div>
        <p class="tg-note" data-rest-sched-note>Checking your training program…</p>
        <div data-rest-pick>
          <p class="card__label">Or pick the days yourself</p>
          <div class="rm-days">
            ${REST_DAYS.map(([code, label]) => `<button class="rm-day" type="button" data-rest-day="${code}" aria-pressed="${days.indexOf(code) >= 0}">${label}</button>`).join("")}
          </div>
        </div>
      </div>
    </div>`;
  }

  function openTargets(opts) {
    const g = state.targets || {};
    const val = (k) => (g[k] > 0 ? Math.round(g[k]) : "");
    const rows = [
      ["kcal", "Calories", "per day", "kcal"],
      ["protein_g", "Protein", "", "g"],
      ["carbs_g", "Carbs", "", "g"],
      ["fat_g", "Fat", "", "g"],
    ];
    openSheet(
      `<h2 class="fuel-sheet__title" id="fuelSheetTitle">Your targets</h2>
       <p class="tg-info">Your own daily numbers. Change them any time.</p>
       ${
         scopeExempt()
           ? `<label class="fuel-toggle">Weekly balance <input type="checkbox" data-balance-on ${state.member && state.member.weekly_balance ? "checked" : ""} /></label>
              <p class="tg-info">Today's calories move a little with the rest of your week: after a bigger day, the days left in the week come down slightly, and after a smaller day they go up. Never more than 10% on any one day. Protein stays the same.</p>
              <label class="fuel-field"><span class="card__label">Goal pace</span>
                <select class="fuel-input" data-pace>
                  ${[["", "Not set"], ["-0.75", "Lose 0.75 kg a week"], ["-0.5", "Lose 0.5 kg a week"], ["-0.25", "Lose 0.25 kg a week"], ["0", "Hold steady"], ["0.25", "Gain 0.25 kg a week"], ["0.5", "Gain 0.5 kg a week"]]
                    .map(([v, l]) => `<option value="${v}"${String(state.targets && state.targets.pace != null ? state.targets.pace : "") === v ? " selected" : ""}>${l}</option>`)
                    .join("")}
                </select></label>
              <p class="tg-info">With a goal pace, Fuel checks your weight trend: if your 7-day average is more than 0.25 kg a week off it for two weeks running, it offers 100 kcal a day more or less. Nothing changes until you say yes.</p>`
           : ""
       }
       ${
         scopeExempt()
           ? `<div class="fuel-panel tg-calc">
                <span class="card__label card__label--red">Calculate for me</span>
                <p class="fuel-disclaimer">Fuel's usual client guardrails are off for this account. A quick Mifflin-St Jeor estimate — check it, then adjust anything below before saving.</p>
                <div class="fuel-fields2">
                  <label class="fuel-field"><span class="card__label">Weight (kg)</span><input class="fuel-input" data-calc="weightKg" type="number" inputmode="decimal" step="0.1" /></label>
                  <label class="fuel-field"><span class="card__label">Height (cm)</span><input class="fuel-input" data-calc="heightCm" type="number" inputmode="decimal" step="0.1" /></label>
                  <label class="fuel-field"><span class="card__label">Age</span><input class="fuel-input" data-calc="age" type="number" inputmode="numeric" step="1" /></label>
                  <label class="fuel-field"><span class="card__label">Sex</span>
                    <select class="fuel-input" data-calc="sex">
                      <option value="male" ${state.member.sex !== "F" ? "selected" : ""}>Male</option>
                      <option value="female" ${state.member.sex === "F" ? "selected" : ""}>Female</option>
                    </select>
                  </label>
                </div>
                <label class="fuel-field"><span class="card__label">Activity</span>
                  <select class="fuel-input" data-calc="activity">
                    ${CALC_ACTIVITY.map((a) => `<option value="${a.v}"${a.v === "light" ? " selected" : ""}>${esc(a.label)}</option>`).join("")}
                  </select>
                </label>
                <label class="fuel-field"><span class="card__label">Goal</span>
                  <select class="fuel-input" data-calc="goal">
                    ${CALC_GOAL.map((g) => `<option value="${g.v}"${g.v === "maintain" ? " selected" : ""}>${esc(g.label)}</option>`).join("")}
                  </select>
                </label>
                <p class="fuel-error" data-calc-error hidden></p>
                <button class="fuel-btn fuel-btn--ghost" type="button" data-calc-fill>Fill in targets below</button>
              </div>`
           : ""
       }
       <form class="tg-form" data-targets-form autocomplete="off" novalidate>
         ${rows
           .map(
             ([k, label, sub, unit]) => `
           <div class="tg-field">
             <label class="tg-label" for="tg-${k}">${label}<small data-share="${k}">${esc(sub)}</small></label>
             <span class="tg-input"><input id="tg-${k}" name="${k}" type="text" inputmode="numeric" value="${esc(val(k))}" /><span>${unit}</span></span>
           </div>
           ${k === "kcal" ? "" : `<div class="tg-range" aria-hidden="true"><span class="tg-range__band" style="left:${MacroCore.AMDR[k][0]}%;width:${MacroCore.AMDR[k][1] - MacroCore.AMDR[k][0]}%"></span><span class="tg-range__dot" data-dot="${k}" hidden></span></div>`}`
           )
           .join("")}
         <p class="tg-sum" data-sum hidden></p>
         ${restSectionHtml_()}
         <p class="fuel-error" data-targets-error hidden></p>
         <p class="tg-note"><b>General ranges for adults</b> (share of daily energy): protein ${MacroCore.AMDR.protein_g.join("–")}%, fat ${MacroCore.AMDR.fat_g.join("–")}%, carbs ${MacroCore.AMDR.carbs_g.join("–")}%. Source: Nutrient Reference Values for Australia and New Zealand (eatforhealth.gov.au). This is general information, not a recommendation for you.</p>
         <a class="tg-link" href="${EAT_FOR_HEALTH_CALCULATOR}" target="_blank" rel="noopener">Not sure where to start? Eat for Health's energy calculator gives a general estimate <span aria-hidden="true">↗</span></a>
         <button class="fuel-btn" type="submit" data-save-targets>Save my targets</button>
       </form>
       <button class="fuel-btn fuel-btn--quiet" type="button" data-close>Cancel</button>`,
      (body) => {
        const form = body.querySelector("[data-targets-form]");
        const err = body.querySelector("[data-targets-error]");
        const read = () => {
          const t = {};
          rows.forEach(([k]) => (t[k] = form.elements[k].value.replace(/[^0-9]/g, "")));
          return t;
        };
        const paint = () => {
          const t = read();
          const shares = MacroCore.macroShares(t);
          ["protein_g", "carbs_g", "fat_g"].forEach((k) => {
            const label = body.querySelector(`[data-share="${k}"]`);
            const dot = body.querySelector(`[data-dot="${k}"]`);
            const ok = Number(t.kcal) > 0 && t[k] !== "";
            label.innerHTML = ok ? `<b>${shares[k].pct}%</b> of your calories` : "";
            dot.hidden = !ok;
            if (ok) dot.style.left = `${Math.min(100, Math.max(0, shares[k].pct))}%`;
          });
          const sum = body.querySelector("[data-sum]");
          const all = rows.every(([k]) => t[k] !== "");
          sum.hidden = !all || Math.abs(shares.macroKcal - Number(t.kcal)) <= Number(t.kcal) * 0.05;
          if (!sum.hidden) sum.textContent = `Your protein, carbs and fat add up to about ${int(shares.macroKcal)} kcal.`;
        };
        // Weekly balance (2026-12-21): saved the moment it's switched, like the other switches in Settings.
        const balanceOn = body.querySelector("[data-balance-on]");
        if (balanceOn)
          balanceOn.addEventListener("change", async () => {
            const want = balanceOn.checked;
            try {
              const data = await MacroApi.call("setPrefs", { weekly_balance: want, date: state.viewDate });
              state.member = data.member;
              applyPlan(data);
              render();
              toast(want ? "Weekly balance is on" : "Weekly balance is off");
            } catch (err2) {
              balanceOn.checked = !want;
              toast(err2.message);
            }
          });
        // Rest-day plan (2026-12-18)
        const restOn = body.querySelector("[data-rest-on]");
        const restBody = body.querySelector("[data-rest-body]");
        if (opts && opts.rest) {
          // From the copilot's "set these yourself" button: straight to the rest-day numbers.
          restOn.checked = true;
          restBody.hidden = false;
          const sec = body.querySelector("[data-rest]");
          if (sec && sec.scrollIntoView) sec.scrollIntoView({ block: "start" });
        }
        const schedBtn = body.querySelector("[data-rest-mode]");
        const schedNote = body.querySelector("[data-rest-sched-note]");
        const dayBtns = Array.from(body.querySelectorAll("[data-rest-day]"));
        let scheduleOk = false;
        restOn.addEventListener("change", () => {
          restBody.hidden = !restOn.checked;
          err.hidden = true;
        });
        const setPressed = (btn, on) => btn.setAttribute("aria-pressed", String(on));
        schedBtn.addEventListener("click", () => {
          if (!scheduleOk) return;
          setPressed(schedBtn, schedBtn.getAttribute("aria-pressed") !== "true");
          dayBtns.forEach((b) => setPressed(b, false));
          err.hidden = true;
        });
        dayBtns.forEach((b) =>
          b.addEventListener("click", () => {
            setPressed(b, b.getAttribute("aria-pressed") !== "true");
            setPressed(schedBtn, false);
            err.hidden = true;
          })
        );
        const readRest = () => {
          const t = {};
          ["kcal", "protein_g", "carbs_g", "fat_g"].forEach((k) => (t[k] = form.elements["rest_" + k].value.replace(/[^0-9]/g, "")));
          const days = schedBtn.getAttribute("aria-pressed") === "true" ? ["schedule"] : dayBtns.filter((b) => b.getAttribute("aria-pressed") === "true").map((b) => b.dataset.restDay);
          return { t: t, days: days };
        };
        // Does their program say which days they train? Asked after the sheet is open, so it never delays it.
        schedBtn.setAttribute("aria-disabled", "true");
        MacroApi.call("scheduleInfo", {})
          .then((info) => {
            scheduleOk = !!(info && info.has);
            schedBtn.setAttribute("aria-disabled", String(!scheduleOk));
            if (!scheduleOk) {
              schedNote.textContent = "Your program doesn't have training days set yet. Once it does, you can follow it here. For now, pick the days yourself.";
              return;
            }
            const next = (info.next || []).map((n) => `${n.day} ${n.workouts.length ? n.workouts.join(" + ") : "rest"}`).join(", ");
            // 2026-12-21: with training days in their program, the program always decides (picked weekdays can't follow
            // A and B weeks), so the weekday picker goes and the program choice is on.
            setPressed(schedBtn, true);
            dayBtns.forEach((b) => setPressed(b, false));
            const pick = body.querySelector("[data-rest-pick]");
            if (pick) pick.hidden = true;
            schedNote.textContent = "Rest days follow your training program, so they're right in every week. " + (info.ab && info.week ? `This week is week ${info.week} of your A and B weeks. ` : "") + `Next 7 days: ${next}.`;
          })
          .catch(() => {
            schedNote.textContent = "Couldn't check your program right now. You can still pick the days yourself.";
          });
        const calcFill = body.querySelector("[data-calc-fill]");
        if (calcFill) {
          calcFill.addEventListener("click", () => {
            const getCalc = (k) => body.querySelector(`[data-calc="${k}"]`).value;
            const f = {
              weightKg: Number(getCalc("weightKg")),
              heightCm: Number(getCalc("heightCm")),
              age: Number(getCalc("age")),
              sex: getCalc("sex"),
              activity: getCalc("activity"),
              goal: getCalc("goal"),
            };
            const calcErr = body.querySelector("[data-calc-error]");
            if (!f.weightKg || !f.heightCm || !f.age) {
              calcErr.textContent = "Enter weight, height and age first.";
              calcErr.hidden = false;
              return;
            }
            calcErr.hidden = true;
            const est = calcEstimate_(f);
            Object.keys(est).forEach((k) => (form.elements[k].value = est[k]));
            err.hidden = true;
            paint();
          });
        }
        form.addEventListener("input", () => {
          err.hidden = true;
          paint();
        });
        form.addEventListener("submit", async (e) => {
          e.preventDefault();
          const t = read();
          const check = MacroCore.checkTargets(t, { exempt: scopeExempt() });
          if (!check.ok) {
            err.textContent = check.errors.join(" ");
            err.hidden = false;
            return;
          }
          // Rest-day plan: checked here for a plain message, and again on the server.
          let rest = null;
          if (restOn.checked) {
            const r = readRest();
            const rc = MacroCore.checkTargets(r.t, { exempt: scopeExempt() });
            if (!rc.ok) {
              err.textContent = "Rest days: " + rc.errors.join(" ");
              err.hidden = false;
              return;
            }
            if (!r.days.length) {
              err.textContent = "Pick which days are your rest days.";
              err.hidden = false;
              return;
            }
            rest = Object.assign({}, rc.targets, { days: r.days });
          }
          const btn = body.querySelector("[data-save-targets]");
          btn.disabled = true;
          btn.textContent = "Saving…";
          try {
            const paceSel = body.querySelector("[data-pace]");
            const data = await MacroApi.call("saveTargets", Object.assign({ targets: check.targets, rest: rest, date: state.viewDate }, paceSel ? { pace: paceSel.value } : {}));
            state.targets = data.targets;
            state.restPlan = data.restPlan || null;
            applyPlan(data);
            render();
            closeSheet();
            toast("Targets saved");
          } catch (e2) {
            btn.disabled = false;
            btn.textContent = "Save my targets";
            err.textContent = e2.message;
            err.hidden = false;
          }
        });
        paint();
      }
    );
  }

  // ---------------------------------------------------------------------------
  // "Before you start" (2026-10-29): shown the first time a client opens
  // Fuel, saved as accepted on their Members row. Existing clients see it
  // once too, then a note that the targets they've been using are theirs.
  // ---------------------------------------------------------------------------

  const DISCLAIMER_TEXT = [
    "Fuel's numbers are estimates to help you keep track of what you eat. They're general information based on the Australian Dietary Guidelines, not a personalised diet or medical advice.",
    "If you have a health condition, take regular medication, are pregnant, or want a personalised plan, please talk to your GP or an Accredited Practising Dietitian.",
  ];

  function disclaimerHtml(again) {
    return `<div class="dc-icon" aria-hidden="true">i</div>
      <h2 class="fuel-sheet__title dc-title" id="fuelSheetTitle">${again ? "About Fuel's numbers" : "Before you start"}</h2>
      ${DISCLAIMER_TEXT.map((t) => `<p class="dc-text">${esc(t)}</p>`).join("")}`;
  }

  /** First open: the intro video (once per member, fuel-intro.js), then the scope-of-practice note once it's closed. */
  function startFirstOpen() {
    const who = MacroApi.identity();
    if (window.FuelIntro && who.id && FuelIntro.maybeShow(who.id, maybeFirstOpen)) return;
    maybeFirstOpen();
  }

  function maybeFirstOpen() {
    if (!state.member || state.member.disclaimer_accepted || scopeExempt()) return;
    openSheet(
      `${disclaimerHtml(false)}
       <button class="fuel-btn" type="button" data-understand>I understand</button>
       <p class="dc-small">You'll find this again any time in Settings.</p>`,
      (body) => {
        // Not dismissable by tapping outside: the note needs an answer.
        els.sheet.dataset.locked = "1";
        body.querySelector("[data-understand]").addEventListener("click", async (e) => {
          e.target.disabled = true;
          try {
            const data = await MacroApi.call("acceptDisclaimer", {});
            state.member.disclaimer_accepted = data.disclaimer_accepted;
          } catch (err) {
            e.target.disabled = false;
            toast(err.message);
            return;
          }
          const g = state.targets;
          if (g && g.set_by && g.set_by !== "client") showTargetsAreYours(g);
          else closeSheet();
        });
      }
    );
  }

  function showTargetsAreYours(g) {
    const kcal = hideKcal() ? "" : `${int(g.kcal)} kcal, `;
    openSheet(
      `<h2 class="fuel-sheet__title" id="fuelSheetTitle">Your targets are yours</h2>
       <p class="dc-text">These are the numbers you've been using: ${kcal}${int(g.protein_g)} g protein, ${int(g.carbs_g)} g carbs and ${int(g.fat_g)} g fat a day.</p>
       <p class="dc-text">They're yours now. Keep them or change them any time.</p>
       <button class="fuel-btn" type="button" data-close>Keep these</button>
       <button class="fuel-btn fuel-btn--ghost" type="button" data-change>Change them</button>`,
      (body) => body.querySelector("[data-change]").addEventListener("click", openTargets)
    );
  }

  // ---------------------------------------------------------------------------
  // Settings
  // ---------------------------------------------------------------------------

  /**
   * "Fuel backend 2026-12-21a · core 20261221a" (2026-12-21): what's live, so it's easy to tell whether Macros.gs and
   * MacrosCore.gs were pasted. The core version is the SERVER's copy (MacrosCore.gs); "not pasted" when it's too old to say.
   */
  function versionLine() {
    const v = state.versions || {};
    const core = v.core || "not pasted since 21 Dec";
    const behind = (v.backend && v.backend < "2026-12-22a") || core !== MacroCore.CORE_VERSION;
    return `Fuel backend ${v.backend || "unknown"} · core ${core}${behind ? " · older than this app" : ""}`;
  }

  function openSettings() {
    openSheet(
      `<h2 class="fuel-sheet__title" id="fuelSheetTitle">Fuel settings</h2>
       <label class="fuel-toggle">Hide calories, focus on protein <input type="checkbox" data-hide ${hideKcal() ? "checked" : ""} /></label>
       <label class="fuel-toggle">Hide weight <input type="checkbox" data-hide-weight ${state.member && state.member.hide_weight ? "checked" : ""} /></label>
       ${
         state.member && state.member.hide_weight
           ? ""
           : `<label class="fuel-field"><span class="card__label">Your shoes weigh (kg)</span>
                <input class="fuel-input" data-shoe-kg type="number" inputmode="decimal" step="0.1" min="0" max="2.5" value="${esc(kgText(state.member && state.member.shoe_kg != null ? state.member.shoe_kg : 0.8))}" /></label>
              <p class="tg-info">Taken off weigh-ins done in shoes at the gym. A pair of gym trainers is usually about 0.8 kg.</p>`
       }
       <button class="fuel-btn fuel-btn--ghost" type="button" data-s="targets">Your targets</button>
       <button class="fuel-btn fuel-btn--ghost" type="button" data-s="favs">Favourites &amp; saved meals</button>
       ${window.Reminders ? '<button class="fuel-btn fuel-btn--ghost" type="button" data-s="reminders">Reminders</button>' : ""}
       ${window.FuelIntro ? '<button class="fuel-btn fuel-btn--ghost" type="button" data-s="intro">Watch the Fuel intro</button>' : ""}
       ${
         state.aiEnabled && state.plan
           ? `<div class="fuel-panel fuel-plan">
                <span class="card__label card__label--red">Your plan</span>
                ${
                  paygOnly()
                    ? '<span class="fuel-tier fuel-tier--payg">Pay as you go</span>'
                    : `<span class="fuel-tier fuel-tier--${tier()}">${TIER_NAMES[tier()]}</span>
                <span class="fuel-plan__text">${esc(planText())}</span>`
                }
                ${fuelAi() ? `<span class="fuel-plan__text">${esc(aiLeftText())}</span>` : ""}
                ${
                  state.plan.kind === "paid" && state.plan.portalUrl
                    ? `<a class="fuel-link" href="${esc(state.plan.portalUrl)}" target="_blank" rel="noopener">Manage subscription</a>`
                    : ""
                }
                <button class="fuel-link" type="button" data-s="upgrade">See plans</button>
              </div>`
           : ""
       }
       ${scopeExempt() ? "" : `<button class="fuel-btn fuel-btn--ghost" type="button" data-s="note">About Fuel's numbers</button>
       <p class="fuel-disclaimer">${esc(DISCLAIMER_TEXT[1])}</p>`}
       <button class="fuel-btn fuel-btn--quiet" type="button" data-close>Done</button>
       <p class="fuel-version">${esc(versionLine())}</p>`,
      (body) => {
        body.querySelector("[data-hide]").addEventListener("change", async (e) => {
          const want = e.target.checked;
          state.member.hide_kcal = want;
          render();
          try {
            const data = await MacroApi.call("setPrefs", { hide_kcal: want });
            state.member = data.member;
          } catch (err) {
            state.member.hide_kcal = !want;
            e.target.checked = !want;
            render();
            toast(err.message);
          }
        });
        body.querySelector("[data-hide-weight]").addEventListener("change", async (e) => {
          const want = e.target.checked;
          try {
            const data = await MacroApi.call("setPrefs", { hide_weight: want });
            state.member = data.member;
            if (want) state.weightTrend = null;
            else {
              const me = await MacroApi.call("me", { date: state.viewDate });
              applyMe(me);
            }
            render();
          } catch (err) {
            e.target.checked = !want;
            toast(err.message);
          }
        });
        const shoeKg = body.querySelector("[data-shoe-kg]");
        if (shoeKg)
          shoeKg.addEventListener("change", async () => {
            const kg = Math.round(Number(shoeKg.value) * 10) / 10;
            if (!(kg >= 0 && kg <= 2.5)) {
              toast("Enter what your shoes weigh, 0 to 2.5 kg");
              return;
            }
            try {
              const data = await MacroApi.call("setPrefs", { shoe_kg: kg });
              state.member = data.member;
              toast(`Shoes saved: ${kgText(kg)} kg`);
            } catch (err) {
              toast(err.message);
            }
          });
        body.querySelector('[data-s="targets"]').addEventListener("click", openTargets);
        const up = body.querySelector('[data-s="upgrade"]');
        if (up) up.addEventListener("click", openUpsell);
        body.querySelector('[data-s="favs"]').addEventListener("click", openFavourites);
        const remind = body.querySelector('[data-s="reminders"]');
        if (remind) remind.addEventListener("click", openReminders);
        const intro = body.querySelector('[data-s="intro"]');
        if (intro)
          intro.addEventListener("click", () => {
            closeSheet();
            FuelIntro.show(MacroApi.identity().id);
          });
        const note = body.querySelector('[data-s="note"]');
        if (note)
          note.addEventListener("click", () =>
            openSheet(`${disclaimerHtml(true)}<button class="fuel-btn" type="button" data-close>Close</button>`)
          );
      }
    );
  }

  // ---------------------------------------------------------------------------
  // Start
  // ---------------------------------------------------------------------------

  // A phone left open overnight should roll over to the new day.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible" || !state.loaded) return;
    // Came back from the Stripe checkout tab: check whether it went through.
    if (state.awaitingUpgrade) {
      state.awaitingUpgrade = false;
      refreshPlan(null);
    }
    const today = MacroCore.sydneyDate();
    if (state.loadedOn && state.loadedOn !== today) {
      state.viewDate = today;
      state.loaded = false;
      if (!els.panelFuel.hidden) load();
    }
  });

  // Which view opens is decided entirely by how they got here (the bottom
  // nav's Profile vs Macros link) — never a remembered last tab, which used
  // to mean tapping Profile could land back on Fuel. No in-page Card/Fuel
  // switcher any more either (2026-10-02): the bottom nav already does that.
  // Back from a Fuel checkout (?paid=, booking payments return to book.html) opens Fuel, so the payment is picked up straight away.
  // #notifications (the menu's Notifications row, 2026-12-27) opens Fuel, then its Reminders sheet once Fuel has loaded.
  showTab(window.location.hash === "#fuel" || window.location.hash === "#notifications" || returnedSession ? "fuel" : "card");
  // Tapping Home or Fuel in the bottom nav while already on this page only changes the address after the #.
  window.addEventListener("hashchange", () => {
    if (window.location.hash === "#notifications") {
      if (els.panelFuel.hidden) showTab("fuel");
      openNotificationsFromLink();
      return;
    }
    const fuel = window.location.hash === "#fuel";
    if (fuel === !els.panelFuel.hidden) return;
    closeSheet();
    showTab(fuel ? "fuel" : "card");
    window.scrollTo(0, 0);
  });
})();
