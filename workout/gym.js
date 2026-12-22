/*
 * Which gym is this workout at? (2026-12-10)
 *
 * Each gym has different machines, so every logged set says where it was done.
 * This file owns everything about choosing that: the header pill, the "Where
 * are you training today?" sheet, remembering the last gym on this phone, and
 * adding a new one (queued on the phone if there's no signal).
 *
 * There's no fixed list. Clients add their own, and the shared "Gyms" tab only
 * saves the next person typing it. History stays per member.
 *
 * Loaded after card/sheet.js (gymKey, fetchGyms, GYM_ALWAYS) and before
 * app.js, whose APPS_SCRIPT_URL and dateSortKey are used at call time.
 */
const GymPicker = (() => {
  const QUEUE_KEY = "maxfitGymQueue"; // gyms added on this phone that the sheet doesn't have yet
  const lastKey = (slug) => `maxfitGym|${slug}`; // { name, date }
  const recentKey = (slug) => `maxfitGymRecent|${slug}`; // [name, ...] newest first

  const PIN_SVG = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 21s-7-6-7-11.5a7 7 0 0 1 14 0C19 15 12 21 12 21z"/><circle cx="12" cy="9.5" r="2.5"/></svg>';

  let list = []; // the Gyms tab: [{ name, suburb, on }]
  const memory = {}; // stands in for localStorage where it's blocked

  function readJson(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      if (raw) return JSON.parse(raw);
    } catch (err) {
      // Blocked or garbled — use whatever this visit has.
    }
    return key in memory ? memory[key] : fallback;
  }

  function writeJson(key, value) {
    memory[key] = value;
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch (err) {
      // Remembered for this visit only.
    }
  }

  function load() {
    return fetchGyms().then((gyms) => {
      list = gyms.slice();
      return list;
    });
  }

  function queue() {
    const q = readJson(QUEUE_KEY, []);
    return Array.isArray(q) ? q.filter((g) => g && g.name) : [];
  }

  /** Every gym that can be offered by name: the sheet's visible ones plus any still waiting to be sent from this phone. One entry per gym, A to Z. */
  function offered() {
    const byKey = new Map();
    list.filter((g) => g.on).concat(queue().map((g) => ({ name: g.name, suburb: g.suburb || "", on: true })))
      .forEach((g) => { if (!byKey.has(gymKey(g.name))) byKey.set(gymKey(g.name), g); });
    return Array.from(byKey.values()).sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Max switched it off (On = N) and there's no visible entry with the same name. */
  /** True when `key` is this gym's name or one of its earlier spellings. */
  function isGym(g, key) {
    return gymKey(g.name) === key || (g.aliases || []).some((a) => gymKey(a) === key);
  }

  function isHidden(name) {
    const key = gymKey(name);
    const matches = list.filter((g) => isGym(g, key));
    return matches.length > 0 && !matches.some((g) => g.on);
  }

  /** The one spelling to use for a gym: Home / Park, else the list's. */
  function canonical(name) {
    const key = gymKey(name);
    const always = GYM_ALWAYS.find((n) => gymKey(n) === key);
    if (always) return always;
    const match = list.find((g) => g.on && isGym(g, key)) || list.find((g) => isGym(g, key)) || queue().find((g) => gymKey(g.name) === key);
    return match ? match.name : name;
  }

  /** This member's gyms from their logged sets, most recently used first: [{ name, date }]. */
  function historyGyms(setRows, col, slug) {
    if (!col || col.gym < 0 || col.date < 0) return [];
    const byKey = new Map();
    setRows.forEach((r) => {
      if (String(r[col.client] || "").trim().toLowerCase() !== slug) return;
      const name = String(r[col.gym] || "").trim();
      const date = dateSortKey(r[col.date]);
      if (!name || !Number.isFinite(date)) return;
      const key = gymKey(name);
      const seen = byKey.get(key);
      if (!seen || date >= seen.date) byKey.set(key, { name, date });
    });
    return Array.from(byKey.values()).sort((a, b) => b.date - a.date);
  }

  /** Up to 3 of their own gyms for the top of the sheet (Home and Park have their own buttons). */
  function recents(shared) {
    const local = readJson(recentKey(shared.clientSlug), []);
    const names = (Array.isArray(local) ? local : []).concat(historyGyms(shared.setRows, shared.setCol, shared.clientSlug).map((g) => g.name));
    const out = [];
    const seen = new Set(GYM_ALWAYS.map(gymKey));
    for (const raw of names) {
      const key = gymKey(raw);
      if (!key || seen.has(key) || isHidden(raw)) continue;
      seen.add(key);
      out.push(canonical(raw));
      if (out.length === 3) break;
    }
    return out;
  }

  /**
   * What the pill starts on: the gym they used last. On their own phone that's
   * what this phone remembers; in coach mode (Max's phone) it's whichever is
   * newer, this phone's memory or their logged history. "" = never chosen, so
   * the sheet asks.
   */
  function defaultGym(shared, coach) {
    const local = readJson(lastKey(shared.clientSlug), null);
    const mine = local && local.name && !isHidden(local.name) ? local : null;
    const logged = historyGyms(shared.setRows, shared.setCol, shared.clientSlug).find((g) => !isHidden(g.name)) || null;
    let pick = mine || logged;
    if (coach && mine && logged && logged.date > (mine.date || 0)) pick = logged;
    return pick ? canonical(pick.name) : "";
  }

  function remember(slug, name) {
    writeJson(lastKey(slug), { name, date: dateSortKey(sydneyDateStr()) });
    const old = readJson(recentKey(slug), []);
    writeJson(recentKey(slug), [name].concat((Array.isArray(old) ? old : []).filter((n) => gymKey(n) !== gymKey(name))).slice(0, 6));
  }

  // ---- Adding a gym ---------------------------------------------------------

  /**
   * A near-duplicate (same name ignoring capitals, spaces and punctuation)
   * selects the existing one. Otherwise it's queued on the phone and sent
   * straight away; with no signal it just waits. Returns the name to use.
   */
  function add(name, suburb, slug) {
    const clean = String(name || "").replace(/\s+/g, " ").trim().slice(0, 40);
    const key = gymKey(clean);
    if (!key) return "";
    const existing = GYM_ALWAYS.some((n) => gymKey(n) === key) || list.concat(queue()).some((g) => gymKey(g.name) === key);
    if (existing) return canonical(clean);
    writeJson(QUEUE_KEY, queue().concat({ name: clean, suburb: String(suburb || "").trim().slice(0, 40), addedBy: slug }));
    flush();
    return clean;
  }

  let flushing = null;

  /** Sends every queued gym. Anything that doesn't get through stays for next time. */
  function flush() {
    if (flushing) return flushing;
    flushing = (async () => {
      for (const gym of queue()) {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 15000);
        try {
          const res = await fetch(APPS_SCRIPT_URL, {
            method: "POST",
            headers: { "Content-Type": "text/plain;charset=utf-8" },
            signal: controller.signal,
            body: JSON.stringify({ action: "addGym", name: gym.name, suburb: gym.suburb, addedBy: gym.addedBy }),
          });
          const result = await res.json();
          if (result.status !== "success") continue;
          const saved = (result.gym && result.gym.name) || gym.name;
          if (!list.some((g) => gymKey(g.name) === gymKey(saved))) list.push({ name: saved, suburb: gym.suburb || "", on: true });
          writeJson(QUEUE_KEY, queue().filter((g) => gymKey(g.name) !== gymKey(gym.name)));
        } catch (err) {
          // Offline — try again when the signal's back, or next time the page opens.
        } finally {
          clearTimeout(timeout);
        }
      }
    })().finally(() => { flushing = null; });
    return flushing;
  }

  window.addEventListener("online", () => flush());

  // ---- The pill -------------------------------------------------------------

  /** The header pill: [pin] Anytime Leichhardt ▾. Returns the button, with .setGym(name). */
  function pill(onClick) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "workout__pill workout__pill--gym";
    btn.innerHTML = `${PIN_SVG}<span class="workout__pill-text"></span><span aria-hidden="true">▾</span>`;
    btn.setGym = (name) => {
      btn.querySelector(".workout__pill-text").textContent = name || "Choose gym";
      btn.setAttribute("aria-label", name ? `Training at ${name}. Change gym` : "Choose where you're training");
    };
    btn.addEventListener("click", onClick);
    return btn;
  }

  // ---- The sheet ------------------------------------------------------------

  let sheetEl = null;
  let dismiss = null; // what closing (backdrop / Escape) does right now; null = it has to be answered

  const el = (tag, cls, text) => {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text != null) node.textContent = text;
    return node;
  };
  const button = (cls, text, onClick) => {
    const node = el("button", cls, text);
    node.type = "button";
    node.addEventListener("click", onClick);
    return node;
  };

  function close() {
    if (sheetEl) sheetEl.hidden = true;
    dismiss = null;
  }

  function show(title, nodes) {
    if (!sheetEl) {
      sheetEl = el("div", "workout__sheet workout__gym-sheet");
      sheetEl.hidden = true;
      const backdrop = el("div", "workout__sheet-backdrop");
      backdrop.addEventListener("click", () => { if (dismiss) dismiss(); });
      const panel = el("div", "workout__sheet-panel");
      panel.setAttribute("role", "dialog");
      panel.setAttribute("aria-modal", "true");
      sheetEl.append(backdrop, panel);
      document.body.appendChild(sheetEl);
      document.addEventListener("keydown", (e) => {
        if (e.key === "Escape" && !sheetEl.hidden && dismiss) dismiss();
      });
    }
    const panel = sheetEl.querySelector(".workout__sheet-panel");
    panel.setAttribute("aria-label", title);
    panel.replaceChildren(el("div", "workout__sheet-grip"), el("h2", "workout__sheet-title", title), ...nodes);
    panel.scrollTop = 0;
    sheetEl.hidden = false;
  }

  function option(label, sub, onClick, current) {
    const node = button("workout__gym-option", null, onClick);
    node.appendChild(el("span", "workout__gym-option-name", label));
    if (sub) node.appendChild(el("span", "workout__gym-option-sub", sub));
    if (current) {
      node.classList.add("is-current");
      node.setAttribute("aria-current", "true");
    }
    return node;
  }

  /**
   * "Where are you training today?"
   * opts: shared (clientSlug, setRows, setCol), current (the gym on now, ""
   * if none), onPick(name), and either onBack (no gym yet: it has to be
   * answered, or they go back) or nothing (just changing: closing keeps what
   * they had).
   */
  function open(opts) {
    const { shared, current, onPick, onBack, onClose } = opts;
    const choose = (name) => {
      close();
      onPick(name);
    };
    // Closing without choosing (backdrop, Escape, Cancel) keeps what they had; onClose lets the caller carry on.
    const closeKeeping = () => {
      close();
      if (onClose) onClose();
    };
    const isCurrent = (name) => Boolean(current) && gymKey(name) === gymKey(current);
    const suburbOf = (name) => {
      const match = offered().find((g) => gymKey(g.name) === gymKey(name));
      return match ? match.suburb : "";
    };

    const main = () => {
      dismiss = onBack ? null : closeKeeping;
      const options = el("div", "workout__gym-options");
      recents(shared).forEach((name) => options.appendChild(option(name, suburbOf(name), () => choose(name), isCurrent(name))));
      GYM_ALWAYS.forEach((name) => options.appendChild(option(name, "", () => choose(name), isCurrent(name))));
      options.appendChild(option("Find my gym", "", find));
      const addBtn = option("+ Add my gym", "", addForm);
      addBtn.classList.add("workout__gym-option--add");
      options.appendChild(addBtn);
      const out = button("workout__gym-link", onBack ? "Back" : "Cancel", () => {
        close();
        if (onBack) onBack();
        else if (onClose) onClose();
      });
      show("Where are you training today?", [options, out]);
    };

    const find = () => {
      dismiss = onBack ? null : closeKeeping;
      const search = el("input", "workout__else-text-input");
      search.type = "search";
      search.placeholder = "Gym name or suburb";
      search.setAttribute("aria-label", "Search gyms by name or suburb");
      const results = el("div", "workout__gym-options workout__gym-results");
      const paint = () => {
        const q = search.value.trim().toLowerCase();
        const matches = offered().filter((g) => !q || `${g.name} ${g.suburb}`.toLowerCase().includes(q) || (gymKey(q) && gymKey(g.name).includes(gymKey(q))));
        results.replaceChildren(...matches.map((g) => option(g.name, g.suburb, () => choose(g.name), isCurrent(g.name))));
        if (!matches.length) results.appendChild(el("p", "workout__gym-empty", q ? "Not on the list yet. Add it below." : "No gyms added yet. Add yours below."));
      };
      search.addEventListener("input", paint);
      paint();
      const addBtn = option("+ Add my gym", "", () => addForm(search.value));
      addBtn.classList.add("workout__gym-option--add");
      show("Find my gym", [search, results, addBtn, button("workout__gym-link", "Back", main)]);
    };

    const addForm = (typed) => {
      dismiss = onBack ? null : closeKeeping;
      const field = (labelText, input) => {
        const wrap = el("label", "workout__gym-field");
        wrap.append(el("span", "workout__gym-field-label", labelText), input);
        return wrap;
      };
      const name = el("input", "workout__else-text-input");
      name.type = "text";
      name.maxLength = 40;
      name.placeholder = "e.g. Anytime Leichhardt";
      name.autocomplete = "off";
      if (typeof typed === "string") name.value = typed.trim().slice(0, 40);
      const suburb = el("input", "workout__else-text-input");
      suburb.type = "text";
      suburb.maxLength = 40;
      suburb.placeholder = "e.g. Leichhardt";
      const error = el("p", "workout__else-error", "Type the gym's name first.");
      error.hidden = true;
      const save = () => {
        const used = add(name.value, suburb.value, shared.clientSlug);
        if (!used) {
          error.hidden = false;
          name.focus();
          return;
        }
        choose(used);
      };
      [name, suburb].forEach((input) => input.addEventListener("keydown", (e) => { if (e.key === "Enter") save(); }));
      name.addEventListener("input", () => { error.hidden = true; });
      show("Add my gym", [
        field("Gym name", name),
        field("Suburb (optional)", suburb),
        error,
        button("workout__sheet-done", "Add gym", save),
        button("workout__gym-link", "Back", main),
      ]);
      name.focus();
    };

    main();
  }

  /**
   * "Weigh in?" (2026-12-14, Max): asked right after the venue at the start of a workout, so the weight is
   * logged before the training, not remembered at the end. One tap for "same as last time at this gym",
   * the keyboard opens ready to type, and it's saved straight away (and queued if there's no signal).
   * Skipped when weight isn't available (no Fuel link, hidden), already logged today at this gym, or opts.skip.
   * opts: gym, date (defaults to today), skip, onDone.
   */
  function askWeight(opts) {
    const done = () => {
      close();
      if (opts.onDone) opts.onDone();
    };
    const date = opts.date || sydneyDateStr();
    const gym = opts.gym || "";
    if (opts.skip || typeof BodyWeight === "undefined" || !BodyWeight.available()) {
      if (opts.onDone) opts.onDone();
      return;
    }
    if (BodyWeight.onDay(date, gym)) {
      if (opts.onDone) opts.onDone();
      return;
    }
    dismiss = done; // tapping outside is "skip"
    const input = el("input", "bw-input");
    input.type = "text";
    input.inputMode = "decimal";
    input.autocomplete = "off";
    input.setAttribute("aria-label", "Your weight in kilograms");
    const unit = el("span", "bw-unit", "kg");
    const field = el("div", "bw-field");
    field.append(input, unit);
    const hint = el("p", "bw-hint");
    const msg = el("p", "bw-msg");
    msg.setAttribute("role", "alert");
    msg.hidden = true;
    const where = gym || "this scale";
    const nodes = [];
    const paint = () => {
      const last = BodyWeight.lastAt(gym, date);
      input.placeholder = last ? BodyWeight.fmt(last.kg) : "e.g. 82.4";
      hint.textContent = last ? `Last at ${where}: ${BodyWeight.fmt(last.kg)} kg, ${BodyWeight.dayText(last.date)}.` : gym ? `Your first reading at ${gym}.` : "Optional.";
      same.hidden = !last;
      if (last) same.textContent = `Same as last time: ${BodyWeight.fmt(last.kg)} kg`;
      same.onclick = () => {
        input.value = last ? BodyWeight.fmt(last.kg) : "";
        input.dispatchEvent(new Event("input"));
        input.focus();
      };
    };
    const same = button("bw-btn", "", () => {});
    const food = BodyWeight.foodControl(input, gym); // takes off shoes, and the food still on board once the estimate arrives
    const save = async () => {
      const res = BodyWeight.check(input.value, gym, date);
      if (!input.value.trim()) return done();
      if (res.error || res.kg == null) {
        msg.textContent = res.error;
        msg.classList.add("bw-msg--error");
        msg.hidden = false;
        return;
      }
      saveBtn.disabled = true;
      try {
        await BodyWeight.save({ kg: res.kg, date, gym, foodKg: food.getFoodKg(), shoesKg: food.getShoesKg() });
      } catch (err) {
        // Queued on the phone either way; never in the way of the workout.
      }
      done();
    };
    input.addEventListener("input", () => {
      const res = BodyWeight.check(input.value, gym, date);
      msg.hidden = !(res.error || res.warning);
      msg.textContent = res.error || res.warning;
      msg.classList.toggle("bw-msg--error", Boolean(res.error));
    });
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") save();
    });
    const saveBtn = button("workout__sheet-done", "Save weight", save);
    nodes.push(el("p", "workout__gym-confirm", "Quick weigh-in before you start. It's saved for " + where + "."), field, same, hint, msg, food.el, saveBtn, button("workout__gym-link", "Skip", done));
    show("Weigh in?", nodes);
    paint();
    BodyWeight.load().then(paint); // the last reading may arrive a moment later
    setTimeout(() => input.focus(), 50);
  }

  /** Asked before changing gym once sets are saved: those stay where they were done. */
  function confirmChange(oldName, newName, onYes) {
    dismiss = close;
    show(`Change to ${newName}?`, [
      el("p", "workout__gym-confirm", `Sets you've saved stay at ${oldName}.`),
      button("workout__sheet-done", "Change gym", () => {
        close();
        onYes();
      }),
      button("workout__gym-link", `Stay at ${oldName}`, close),
    ]);
  }

  return { load, open, close, askWeight, confirmChange, pill, add, flush, defaultGym, remember, recents, offered, historyGyms, isHidden, canonical, queue };
})();
