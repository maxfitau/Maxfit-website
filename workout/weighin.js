/*
 * Bodyweight (2026-12-12): an optional weigh-in with a workout, tied to the gym
 * it was done at. Each gym's scale reads a little differently, like its
 * machines, so readings are kept per gym and charted per gym.
 *
 * They are stored in Fuel's PRIVATE Weights tab (Macros.gs, logWeight with a
 * gym), never in the public CRM sheet that holds Logged Sets, so this needs the
 * Fuel link on the phone. kg only, like the rest of the app. Saving is queued on
 * the phone and retried, so a weigh-in can never get in the way of a workout.
 *
 * Needs: card/sheet.js (gymKey) and card/macros-api.js (MacroApi).
 */
const BodyWeight = (function () {
  const KG_MIN = 30;
  const KG_MAX = 300;
  const TYPO_KG = 8; // further than this from the last reading at the same gym: ask "is that right?"
  const CACHE_PREFIX = "maxfitWeighIns|";
  const QUEUE_KEY = "maxfitWeighInQueue";
  const NO_GYM_LABEL = "Scale not saved";
  const label = (gym) => gym || NO_GYM_LABEL;
  const fmt = (kg) => Number(kg).toFixed(1); // always one decimal, so 83 reads "83.0"

  let list = []; // { date, kg, by, gym }, oldest first
  let hidden = false;
  let loaded = false;

  function who() {
    return typeof MacroApi !== "undefined" && MacroApi.configured() ? MacroApi.identity() : {};
  }

  /** The Fuel link is on this phone (the private place the readings live). */
  function linked() {
    const w = who();
    return Boolean(w.id && w.k);
  }

  /** Linked, and the person hasn't switched weight off in Fuel. */
  function available() {
    return linked() && !hidden;
  }

  const sortList = () => list.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  const sameGym = (a, b) => gymKey(a) === gymKey(b);

  function readCache() {
    const w = who();
    if (!w.id) return;
    try {
      const saved = JSON.parse(localStorage.getItem(CACHE_PREFIX + w.id) || "null");
      if (saved) {
        list = Array.isArray(saved.list) ? saved.list : [];
        hidden = Boolean(saved.hidden);
      }
    } catch (err) {
      // No saved copy: it arrives with the first answer.
    }
  }

  function writeCache() {
    const w = who();
    if (!w.id) return;
    try {
      localStorage.setItem(CACHE_PREFIX + w.id, JSON.stringify({ hidden: hidden, list: list }));
    } catch (err) {
      // Loads the slow way next time.
    }
  }

  // ---- The waiting list (a save or delete the server hasn't heard yet) ---------

  function readQueue() {
    try {
      const q = JSON.parse(localStorage.getItem(QUEUE_KEY) || "[]");
      return Array.isArray(q) ? q : [];
    } catch (err) {
      return [];
    }
  }

  function writeQueue(q) {
    try {
      localStorage.setItem(QUEUE_KEY, JSON.stringify(q));
    } catch (err) {
      // Nothing to do: the reading just isn't retried.
    }
  }

  let flushing = null;

  /** Sends whatever is waiting, in order. Stops at the first lost connection and tries again next time. */
  function flush() {
    if (flushing) return flushing;
    flushing = (async () => {
      const w = who();
      if (!linked()) return;
      let q = readQueue();
      for (const item of q.slice()) {
        if (item.id !== w.id) continue; // someone else's, from a shared phone
        try {
          const reply =
            item.op === "delete"
              ? await MacroApi.call("deleteWeight", { date: item.date, gym: item.gym })
              : await MacroApi.call("logWeight", Object.assign({ kg: item.kg, date: item.date, gym: item.gym }, item.foodKg > 0 ? { foodKg: item.foodKg } : {}, item.shoesKg > 0 ? { shoesKg: item.shoesKg } : {}));
          if (reply && Array.isArray(reply.weighIns)) {
            // The server's list is the truth, plus anything still waiting behind this one.
            list = reply.weighIns;
            q = readQueue().filter((x) => x.t !== item.t);
            writeQueue(q);
            q.filter((x) => x.id === w.id).forEach(applyLocal);
          } else {
            q = readQueue().filter((x) => x.t !== item.t);
            writeQueue(q);
          }
        } catch (err) {
          if (err.code === "network" || err.code === "bad_response") return; // try again later
          writeQueue(readQueue().filter((x) => x.t !== item.t)); // the server said no: retrying can't help
        }
      }
      writeCache();
    })().finally(() => {
      flushing = null;
    });
    return flushing;
  }

  function applyLocal(item) {
    list = list.filter((r) => !(r.date === item.date && sameGym(r.gym, item.gym)));
    if (item.op !== "delete") {
      const food = item.foodKg > 0 ? item.foodKg : 0;
      const shoes = item.shoesKg > 0 ? item.shoesKg : 0;
      const real = { date: item.date, kg: Math.round((item.kg - food - shoes) * 10) / 10, by: "client", gym: item.gym || "" };
      if (food || shoes) real.rawKg = item.kg;
      if (food) real.foodKg = food;
      if (shoes) real.shoeKg = shoes;
      list.push(real);
    }
    sortList();
  }

  // ---- Reading ------------------------------------------------------------------

  /** Everything on the server (and what's waiting). Never throws. */
  async function load() {
    if (!linked()) return [];
    if (!loaded) readCache();
    try {
      const reply = await MacroApi.call("weighIns");
      list = reply.weighIns || [];
      hidden = Boolean(reply.hideWeight);
      loaded = true;
      readQueue().filter((x) => x.id === who().id).forEach(applyLocal);
      writeCache();
    } catch (err) {
      // Offline: the copy on the phone does.
    }
    flush();
    return readings();
  }

  const readings = () => list.slice();
  const forGym = (gym) => list.filter((r) => sameGym(r.gym, gym));
  const onDay = (date, gym) => list.find((r) => r.date === date && sameGym(r.gym, gym)) || null;

  // ---- Food on board (2026-12-14) ------------------------------------------------
  // A scale reads the food and drink still in you. The server estimates how much of what's been logged in
  // Fuel is still on board (recent meals count most), and takes that off a weigh-in done today, so a
  // reading after lunch lines up with one before breakfast. Each scale still reads a bit differently:
  // that's why readings are kept per gym.

  let lastQuote = null; // { at, food, shoes }

  // Shoes (2026-12-22, Max): gym weigh-ins are usually in shoes, so their weight comes off. The server sends this
  // person's own shoe weight with the quote (set in Fuel settings); kept on the phone so it works offline.
  const SHOE_KEY = "maxfitShoeKg";
  const SHOE_DEFAULT = 0.8;
  function shoeKg() {
    const q = lastQuote && lastQuote.shoes ? Number(lastQuote.shoes.kg) : NaN;
    if (isFinite(q) && q >= 0) return q;
    try {
      const saved = Number(localStorage.getItem(SHOE_KEY));
      if (localStorage.getItem(SHOE_KEY) !== null && saved >= 0) return saved;
    } catch (err) {
      // no storage: the usual pair
    }
    return SHOE_DEFAULT;
  }

  /** { kg, items, lastHours } for right now, or null (offline, or no Fuel link). Cached for a minute. */
  async function quote() {
    if (!linked()) return null;
    if (lastQuote && Date.now() - lastQuote.at < 60000) return lastQuote.food;
    try {
      const reply = await MacroApi.call("weightQuote");
      lastQuote = { at: Date.now(), food: reply.food || null, shoes: reply.shoes || null };
      if (reply.shoes && Number(reply.shoes.kg) >= 0) {
        try {
          localStorage.setItem(SHOE_KEY, String(reply.shoes.kg));
        } catch (err) {
          // fine
        }
      }
      return lastQuote.food;
    } catch (err) {
      return null;
    }
  }

  /**
   * The "take off food still on board" tick under a weigh-in box. Hidden until the estimate arrives (and
   * when there's under 0.1 kg to take off). getFoodKg() is what to send with the save: 0 when it's off.
   */
  function foodControl(input, gym) {
    // Shoes first, shown straight away (ticked unless they're weighing at home or the park).
    const shoesRow = document.createElement("label");
    shoesRow.className = "bw-food__row bw-shoes";
    const shoesBox = document.createElement("input");
    shoesBox.type = "checkbox";
    shoesBox.checked = !/^(home|park)$/i.test(String(gym || "").trim());
    const shoesText = document.createElement("span");
    const paintShoes = () => (shoesText.textContent = `Weighed in shoes: take off ${fmt(shoeKg())} kg`);
    paintShoes();
    shoesRow.append(shoesBox, shoesText);
    const outer = document.createElement("div");
    outer.className = "bw-adjust";
    const wrap = document.createElement("div");
    wrap.className = "bw-food";
    wrap.hidden = true;
    const row = document.createElement("label");
    row.className = "bw-food__row";
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = true;
    const text = document.createElement("span");
    row.append(box, text);
    const note = document.createElement("p");
    note.className = "bw-hint";
    const real = document.createElement("p");
    real.className = "bw-real";
    real.hidden = true;
    wrap.append(row, note, real);
    let food = null;
    const update = () => {
      const res = check(input.value, "", "");
      const foodOff = !wrap.hidden && box.checked && food ? food.kg : 0;
      const shoesOff = shoesBox.checked ? shoeKg() : 0;
      if (!(foodOff || shoesOff) || res.kg == null) {
        real.hidden = true;
        return;
      }
      const parts = [`scale ${fmt(res.kg)}`].concat(foodOff ? [`food −${fmt(foodOff)}`] : [], shoesOff ? [`shoes −${fmt(shoesOff)}`] : []);
      real.textContent = `Real weight about ${fmt(Math.max(KG_MIN, res.kg - foodOff - shoesOff))} kg (${parts.join(", ")})`;
      real.hidden = false;
    };
    // The real-weight line sits under both ticks.
    wrap.removeChild(real);
    outer.append(shoesRow, wrap, real);
    quote().then((q) => {
      paintShoes();
      update();
      if (!q || !(q.kg >= 0.1)) return;
      food = q;
      text.textContent = `Take off food still on board: −${fmt(q.kg)} kg`;
      note.textContent = `${q.items} food item${q.items === 1 ? "" : "s"} logged recently, the latest ${q.lastHours === 0 ? "just now" : q.lastHours + " h ago"}. It's an estimate: food takes a few hours to leave your stomach, so recent meals count most.`;
      wrap.hidden = false;
      update();
    });
    box.addEventListener("change", update);
    shoesBox.addEventListener("change", update);
    input.addEventListener("input", update);
    return {
      el: outer,
      getFoodKg: () => (!wrap.hidden && box.checked && food ? food.kg : 0),
      getShoesKg: () => (shoesBox.checked ? shoeKg() : 0),
    };
  }

  /** The latest reading on this gym's scale before `date` (or ever), for the hint. */
  function lastAt(gym, date) {
    const mine = forGym(gym).filter((r) => !date || r.date < date);
    return mine.length ? mine[mine.length - 1] : null;
  }

  // ---- Checking and saving -------------------------------------------------------

  /** { kg, error, warning } for what was typed. Warnings never stop a save. */
  function check(text, gym, date) {
    const raw = String(text == null ? "" : text).trim().replace(",", ".");
    if (!raw) return { kg: null, error: "", warning: "" };
    const kg = Math.round(Number(raw) * 10) / 10;
    if (!(kg >= KG_MIN && kg <= KG_MAX)) {
      return { kg: null, error: `Enter your weight in kg, between ${KG_MIN} and ${KG_MAX}.`, warning: "" };
    }
    const last = lastAt(gym, date);
    const warning =
      last && Math.abs(kg - last.kg) > TYPO_KG
        ? `That's ${Math.abs(Math.round((kg - last.kg) * 10) / 10)} kg ${kg > last.kg ? "more" : "less"} than your last reading here (${fmt(last.kg)} kg). It will save as typed.`
        : "";
    return { kg: kg, error: "", warning: warning };
  }

  /** Saves (or replaces) the reading for this day and scale. Shown straight away; sent when there's signal.
   *  kg is what the scale said; foodKg (optional) is the food-on-board estimate the server takes off it. */
  async function save({ kg, date, gym, foodKg, shoesKg }) {
    const item = { op: "save", id: who().id, kg: kg, date: date, gym: gym || "", t: Date.now() + Math.random() };
    if (foodKg > 0) item.foodKg = foodKg;
    if (shoesKg > 0) item.shoesKg = shoesKg;
    applyLocal(item);
    writeCache();
    writeQueue(readQueue().concat(item));
    await flush();
    return { pending: readQueue().some((x) => x.t === item.t) };
  }

  async function remove({ date, gym }) {
    const item = { op: "delete", id: who().id, date: date, gym: gym || "", t: Date.now() + Math.random() };
    applyLocal(item);
    writeCache();
    writeQueue(readQueue().concat(item));
    await flush();
    return { pending: readQueue().some((x) => x.t === item.t) };
  }

  window.addEventListener("online", () => flush());

  // ---- One reading as a row, with Edit and Delete (History and Progress) --------

  const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

  function dayText(date) {
    const [y, m, d] = String(date).split("-").map(Number);
    return `${DAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]} ${d} ${MONTHS[m - 1]}`;
  }

  function button(text, cls, onClick) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "bw-btn" + (cls ? " " + cls : "");
    b.textContent = text;
    b.addEventListener("click", onClick);
    return b;
  }

  /**
   * A reading as a row: "82.4 kg · Anytime Leichhardt · Tue 3 Dec" with Edit and
   * Delete. Edit and delete both happen in the row (no pop-ups). `onChange` runs
   * after either, so the screen can redraw. Gym names are the person's own text,
   * so they only ever go in as textContent.
   */
  function rowEl(r, opts) {
    const options = opts || {};
    const row = document.createElement("div");
    row.className = "bw-row";

    const main = () => {
      row.replaceChildren();
      const text = document.createElement("div");
      text.className = "bw-row__text";
      const kg = document.createElement("b");
      kg.className = "num";
      kg.textContent = `${fmt(r.kg)} kg`;
      const where = document.createElement("small");
      where.textContent = [label(r.gym), options.showDate === false ? "" : dayText(r.date)].filter(Boolean).join(" · ");
      text.append(kg, where);
      if (r.foodKg > 0 || r.shoeKg > 0) {
        const food = document.createElement("small");
        food.className = "bw-row__food";
        food.textContent = [`Scale ${fmt(r.rawKg)} kg`].concat(r.foodKg > 0 ? [`food −${fmt(r.foodKg)} kg`] : [], r.shoeKg > 0 ? [`shoes −${fmt(r.shoeKg)} kg`] : []).join(", ");
        text.append(food);
      }
      const actions = document.createElement("div");
      actions.className = "bw-row__actions";
      actions.append(button("Edit", "", editing), button("Delete", "", deleting));
      row.append(text, actions);
    };

    const failed = (err) => {
      const note = row.querySelector(".bw-row__msg") || document.createElement("p");
      note.className = "bw-row__msg bw-row__msg--error";
      note.textContent = (err && err.message) || "That didn't work. Try again.";
      row.appendChild(note);
    };

    const done = () => {
      if (options.onChange) options.onChange();
      else main();
    };

    const deleting = () => {
      row.replaceChildren();
      const ask = document.createElement("p");
      ask.className = "bw-row__ask";
      ask.textContent = `Delete ${fmt(r.kg)} kg from ${label(r.gym)}, ${dayText(r.date)}?`;
      const actions = document.createElement("div");
      actions.className = "bw-row__actions";
      actions.append(
        button("Delete", "bw-btn--danger", async (e) => {
          e.target.disabled = true;
          try {
            await remove({ date: r.date, gym: r.gym });
            done();
          } catch (err) {
            main();
            failed(err);
          }
        }),
        button("Keep it", "", main)
      );
      row.append(ask, actions);
    };

    const editing = () => {
      row.replaceChildren();
      const input = document.createElement("input");
      input.className = "bw-input";
      input.type = "text";
      input.inputMode = "decimal";
      input.value = fmt(r.kg);
      input.setAttribute("aria-label", "Weight in kg");
      const unit = document.createElement("span");
      unit.className = "bw-unit";
      unit.textContent = "kg";
      const msg = document.createElement("p");
      msg.className = "bw-row__msg";
      msg.setAttribute("role", "alert");
      msg.hidden = true;
      const show = () => {
        const res = check(input.value, r.gym, r.date);
        msg.hidden = !(res.error || res.warning);
        msg.textContent = res.error || res.warning;
        msg.classList.toggle("bw-row__msg--error", Boolean(res.error));
      };
      input.addEventListener("input", show);
      const line = document.createElement("div");
      line.className = "bw-row__edit";
      line.append(input, unit);
      const actions = document.createElement("div");
      actions.className = "bw-row__actions";
      actions.append(
        button("Save", "bw-btn--primary", async (e) => {
          const res = check(input.value, r.gym, r.date);
          if (res.error || res.kg == null) {
            show();
            if (!res.error) {
              msg.hidden = false;
              msg.textContent = `Enter your weight in kg, between ${KG_MIN} and ${KG_MAX}.`;
              msg.classList.add("bw-row__msg--error");
            }
            return;
          }
          e.target.disabled = true;
          try {
            await save({ kg: res.kg, date: r.date, gym: r.gym });
            r = Object.assign({}, r, { kg: res.kg });
            done();
          } catch (err) {
            main();
            failed(err);
          }
        }),
        button("Cancel", "", main)
      );
      const where = document.createElement("small");
      where.className = "bw-row__where";
      where.textContent = [label(r.gym), dayText(r.date)].join(" · ");
      row.append(where, line, msg, actions);
      input.focus();
    };

    main();
    return row;
  }

  return { available, linked, load, flush, readings, forGym, onDay, lastAt, check, quote, foodControl, save, remove, rowEl, dayText, label, fmt, NO_GYM_LABEL, KG_MIN, KG_MAX };
})();
