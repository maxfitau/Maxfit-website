/*
 * "This week" control (2026-12-21): a client with A and B weeks picks whether THIS week is their A week or their B week,
 * and (when their program has one) which order an A week runs in, from their own app. Used on the Train tab
 * (workout/app.js) and under the Home Today card (card/app.js). Needs card/sheet.js (WorkoutSchedule, rememberWeekChoice).
 *
 * Only this week changes: next Monday goes back to alternating. Changing it after Monday asks first, in the control itself
 * (no browser pop-ups). The choice shows at once (kept on this phone) and is saved with Code.gs `setWeekChoice` (no PIN,
 * the same as saving sets). If that can't be sent it stays on this phone and is sent again the next time the control opens.
 *
 *   WeekChoice.build({ slug, schedule, apiUrl, onChange(schedule) }) -> element (or null for a client without A/B weeks)
 */
const WeekChoice = (function () {
  const PENDING_KEY = "maxfitWeekChoicePending|";

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }

  /** "Push first" for the workout that opens an A week in that order, or "Order 1" when the two can't be told apart. */
  function orderLabels_(schedule) {
    const first = (order) => {
      const days = WorkoutSchedule.layoutLists(schedule, "A", order, () => false);
      const day = days.find((d) => d.length);
      return day ? day[0].name : "";
    };
    const one = first(1);
    const two = first(2);
    if (!one || !two || one.toLowerCase() === two.toLowerCase()) return ["Order 1", "Order 2"];
    return [one + " first", two + " first"];
  }

  function post_(apiUrl, body) {
    return fetch(apiUrl, { method: "POST", headers: { "Content-Type": "text/plain;charset=utf-8" }, body: JSON.stringify(body) }).then((res) => res.json());
  }

  /** A choice that couldn't be sent earlier this week goes now (older weeks are dropped). Never throws. */
  function flushPending(slug, apiUrl) {
    try {
      const raw = localStorage.getItem(PENDING_KEY + slug);
      if (!raw) return;
      const pending = JSON.parse(raw);
      if (!pending || pending.week_monday !== WorkoutSchedule.mondayOf(WorkoutSchedule.today())) {
        localStorage.removeItem(PENDING_KEY + slug);
        return;
      }
      post_(apiUrl, { action: "setWeekChoice", clientSlug: slug, week: pending.week, order: pending.order })
        .then((res) => { if (res && (res.status === "success" || res.status === "error")) localStorage.removeItem(PENDING_KEY + slug); })
        .catch(() => {});
    } catch (err) {
      // Nothing to send.
    }
  }

  function build(opts) {
    const schedule = opts.schedule;
    if (!schedule || !schedule.ab) return null;
    const slug = opts.slug;
    flushPending(slug, opts.apiUrl);

    const box = el("section", "weekpick");
    box.setAttribute("aria-label", "This week");
    let confirmFor = null; // { week, order } waiting for "Switch"
    let message = "";

    function paint() {
      const today = WorkoutSchedule.today();
      const week = WorkoutSchedule.weekOn(schedule, today);
      const order = WorkoutSchedule.orderOn(schedule, today);
      box.innerHTML = "";

      const head = el("div", "weekpick__head");
      head.append(el("p", "weekpick__title", "This week"));
      box.appendChild(head);

      const weeks = el("div", "weekpick__seg");
      weeks.setAttribute("role", "group");
      weeks.setAttribute("aria-label", "Which week is this week");
      ["A", "B"].forEach((w) => {
        const b = el("button", "weekpick__opt", "Week " + w);
        b.type = "button";
        b.dataset.week = w;
        b.setAttribute("aria-pressed", String(week === w));
        if (week === w) b.classList.add("is-on");
        b.addEventListener("click", () => ask({ week: w, order: w === "A" ? order : 1 }));
        weeks.appendChild(b);
      });
      box.appendChild(weeks);

      if (week === "A" && schedule.order2) {
        const labels = orderLabels_(schedule);
        const orders = el("div", "weekpick__seg");
        orders.setAttribute("role", "group");
        orders.setAttribute("aria-label", "Which order this A week runs in");
        [1, 2].forEach((o) => {
          const b = el("button", "weekpick__opt", labels[o - 1]);
          b.type = "button";
          b.dataset.order = String(o);
          b.setAttribute("aria-pressed", String(order === o));
          if (order === o) b.classList.add("is-on");
          b.addEventListener("click", () => ask({ week: "A", order: o }));
          orders.appendChild(b);
        });
        box.appendChild(orders);
      }

      if (confirmFor) {
        const c = el("div", "weekpick__confirm");
        c.setAttribute("role", "alert");
        const what = confirmFor.week !== week ? "week " + confirmFor.week : orderLabels_(schedule)[confirmFor.order - 1].toLowerCase();
        c.appendChild(el("p", "weekpick__confirm-text", `Switch this week to ${what}? Workouts already done this week stay as they are.`));
        const row = el("div", "weekpick__confirm-row");
        const yes = el("button", "btn btn--primary weekpick__yes", "Switch");
        yes.type = "button";
        yes.addEventListener("click", () => { const pick = confirmFor; confirmFor = null; apply(pick); });
        const no = el("button", "btn btn--secondary weekpick__no", "Keep it");
        no.type = "button";
        no.addEventListener("click", () => { confirmFor = null; paint(); });
        row.append(yes, no);
        c.appendChild(row);
        box.appendChild(c);
      }

      // The next 7 days, so they can see what the choice does straight away.
      const list = el("ul", "weekpick__days");
      for (let i = 0; i < 7; i++) {
        const d = WorkoutSchedule.addDays(today, i);
        const names = WorkoutSchedule.scheduledOn(schedule, d);
        const li = el("li", "weekpick__day" + (i === 0 ? " is-today" : "") + (names.length ? "" : " is-rest"));
        const dow = new Date(d + "T00:00:00Z").getUTCDay();
        li.append(el("span", "weekpick__dow", i === 0 ? "Today" : WorkoutSchedule.ABBR[dow]), el("span", "weekpick__what", names.join(" + ") || "Rest"));
        // Next Monday starts a new week, which goes back to alternating.
        if (i > 0 && dow === 1) li.classList.add("is-newweek");
        list.appendChild(li);
      }
      box.appendChild(list);
      box.appendChild(el("p", "weekpick__note", "Only this week changes. Next week goes back to taking turns."));
      if (message) {
        const m = el("p", "weekpick__msg", message);
        m.setAttribute("role", "status");
        box.appendChild(m);
      }
    }

    function ask(pick) {
      const today = WorkoutSchedule.today();
      const week = WorkoutSchedule.weekOn(schedule, today);
      const order = WorkoutSchedule.orderOn(schedule, today);
      if (pick.week === week && (pick.week === "B" || pick.order === order)) return;
      message = "";
      // Monday is the start of the week: nothing done yet to think about. Later in the week, ask first.
      if (new Date(today + "T00:00:00Z").getUTCDay() !== 1) {
        confirmFor = pick;
        paint();
        const yes = box.querySelector(".weekpick__yes");
        if (yes) yes.focus();
        return;
      }
      apply(pick);
    }

    function apply(pick) {
      const monday = WorkoutSchedule.mondayOf(WorkoutSchedule.today());
      const choice = { slug: slug, week_monday: monday, week: pick.week, order: pick.week === "A" ? pick.order : 1, set_at: new Date().toISOString() };
      schedule.choices = schedule.choices || {};
      schedule.choices[monday] = { week: choice.week, order: choice.order };
      rememberWeekChoice(choice);
      message = "";
      paint();
      if (typeof opts.onChange === "function") opts.onChange(schedule);
      try {
        localStorage.setItem(PENDING_KEY + slug, JSON.stringify(choice));
      } catch (err) {
        // Sent below anyway.
      }
      post_(opts.apiUrl, { action: "setWeekChoice", clientSlug: slug, week: choice.week, order: choice.order })
        .then((res) => {
          try { localStorage.removeItem(PENDING_KEY + slug); } catch (err) { /* fine */ }
          if (!res || res.status !== "success") {
            message = (res && res.message) || "That didn't save. Check with Max.";
            paint();
          }
        })
        .catch(() => {
          message = "Changed on this phone. It will be saved the next time you open this with signal.";
          paint();
        });
    }

    paint();
    return box;
  }

  return { build: build, flushPending: flushPending, orderLabels: orderLabels_ };
})();
