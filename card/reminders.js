/*
 * MaxFit Fuel: reminders and push notifications (2026-12-16; notices from Max's CRM added 2026-12-25).
 *
 * Each person decides everything: which reminders, what time, which days, how often. The choices
 * live on the server (Reminders tab) and a 5-minute trigger sends what's due as a push notification
 * to the phones that said yes (Push Devices tab). This file is the phone's side: the settings sheet,
 * the permission, and signing this phone up (service worker card/sw.js + Web Push).
 *
 *   Reminders.supported()            -> { ok, reason }   reason: "ios-install" | "ios-reinstall" | "unsupported"
 *   Reminders.open(ctx)                                 the settings sheet (ctx: openSheet, closeSheet, toast, esc)
 *   Reminders.sync(slug)                                 on Fuel open: keep this phone's sign-up current if it's on
 *   Reminders.offer(slug) -> boolean                     show the one-time "Want reminders?" card
 *   Reminders.dismissOffer(slug)
 *
 * iPhone only allows web push from an app added to the Home Screen (iOS 16.4+), so Safari-in-a-tab and an
 * icon added before the app had a manifest both get a plain "add it to your Home Screen" explanation.
 */
const Reminders = (function () {
  "use strict";

  const KIND_LABELS = {
    breakfast: "Breakfast",
    lunch: "Lunch",
    dinner: "Dinner",
    snack: "Snacks",
    weighin: "Weigh-in",
    train: "My own workouts",
    water: "Water",
    wrap: "Day wrap-up",
  };
  const GROUPS = [
    { title: "Meals", note: "A nudge to log it. Skipped if you already have.", kinds: ["breakfast", "lunch", "dinner", "snack"] },
    { title: "Body and training", note: "My own workouts: a heads-up in the morning and \"ready to start?\" at your time, on days your program has a workout.", kinds: ["weighin", "train"] },
    { title: "Habits", note: "", kinds: ["water", "wrap"] },
  ];
  // Notices from the CRM (2026-12-25): no time or days, just on or off. Which ones a person sees comes from the server
  // (remindersGet "notices"): Max gets his four; a client gets theirs only once Max has switched client notices on.
  const NOTICE_LABELS = {
    booking: "New bookings and cancellations",
    signup: "New sign-ups and leads",
    payment: "Payments",
    morning: "Today's sessions, at 5am",
    booked: "When a session is booked for you",
    session: "The morning of a session with Max",
    start: "When a session with Max starts",
    low: "When you're down to your last session",
  };
  const DAYS = [["mon", "Mon"], ["tue", "Tue"], ["wed", "Wed"], ["thu", "Thu"], ["fri", "Fri"], ["sat", "Sat"], ["sun", "Sun"]];
  const DEFAULT_TIME = { breakfast: "07:30", lunch: "12:30", dinner: "18:30", snack: "15:30", weighin: "07:00", train: "16:00", wrap: "20:30" };

  // Turning notifications on with nothing chosen would mean nothing is ever sent, so it starts with these (all editable, all switchable off).
  const STARTER = ["breakfast", "lunch", "dinner"];

  function anyRuleOn(prefs, noticeKinds) {
    if (!prefs) return false;
    const notice = (noticeKinds || []).some((k) => prefs.notices && prefs.notices[k]);
    return notice || Object.keys(KIND_LABELS).some((k) => prefs.rules && prefs.rules[k] && prefs.rules[k].on);
  }

  function noticesHtml(kinds, prefs) {
    if (!kinds || !kinds.length) return "";
    const coach = kinds.indexOf("booking") >= 0;
    const rows = kinds
      .map((k) => `<div class="rm-rule ${prefs.notices && prefs.notices[k] ? "is-on" : ""}"><label class="fuel-toggle rm-head">${esc(NOTICE_LABELS[k] || k)} <input type="checkbox" data-rm-notice="${esc(k)}" ${prefs.notices && prefs.notices[k] ? "checked" : ""} /></label></div>`)
      .join("");
    const title = coach ? "Your clients" : "From Max";
    const note = coach
      ? "Sent as they happen. Between 9pm and 5am they wait until morning."
      : "About your sessions with Max. Nothing about food or weight. Switch off any you don't want.";
    return `<section class="rm-group" aria-label="${esc(title)}"><h3 class="rm-group__title">${esc(title)}</h3><p class="rm-hint">${esc(note)}</p>${rows}</section>`;
  }

  function applyStarter(prefs) {
    prefs.on = true;
    STARTER.forEach((k) => {
      const r = prefs.rules[k];
      r.on = true;
      if (!r.time) r.time = DEFAULT_TIME[k];
    });
  }

  const isIos = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

  function inDemo() {
    try {
      const demo = /[?&]demo=1(&|#|$)/.test(location.search) || window.name.indexOf("maxfitdemo:") === 0;
      return demo && !/[?&]remind=1(&|#|$)/.test(location.search);
    } catch (err) {
      return false;
    }
  }

  function supported() {
    if ("serviceWorker" in navigator && "PushManager" in window && "Notification" in window) return { ok: true, reason: "" };
    if (isIos) return { ok: false, reason: navigator.standalone ? "ios-reinstall" : "ios-install" };
    return { ok: false, reason: "unsupported" };
  }

  function store(key, value) {
    try {
      if (value === null) localStorage.removeItem(key);
      else if (value !== undefined) localStorage.setItem(key, value);
      return localStorage.getItem(key);
    } catch (err) {
      return null;
    }
  }

  function keyUint8(base64url) {
    const pad = "=".repeat((4 - (base64url.length % 4)) % 4);
    const raw = atob((base64url + pad).replace(/-/g, "+").replace(/_/g, "/"));
    return Uint8Array.from(raw, (c) => c.charCodeAt(0));
  }

  async function registration() {
    // Next to card/index.html, so it covers the card and Fuel.
    await navigator.serviceWorker.register("sw.js", { scope: "./" });
    return navigator.serviceWorker.ready;
  }

  async function thisPhone() {
    if (!supported().ok) return null;
    try {
      const reg = await navigator.serviceWorker.getRegistration("./");
      return reg ? await reg.pushManager.getSubscription() : null;
    } catch (err) {
      return null;
    }
  }

  /** Ask permission, sign this phone up with the server. Throws an Error with a message fit to show. */
  async function enable(vapidKey) {
    if (!supported().ok) throw new Error("This browser can't do notifications.");
    const permission = Notification.permission === "granted" ? "granted" : await Notification.requestPermission();
    if (permission !== "granted") throw new Error("Notifications weren't allowed. You can change that in your phone's settings.");
    const reg = await registration();
    let sub = await reg.pushManager.getSubscription();
    const wanted = keyUint8(vapidKey);
    if (!sub) {
      try {
        sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: wanted });
      } catch (err) {
        // A subscription made with an older key: drop it and make a new one.
        const old = await reg.pushManager.getSubscription();
        if (old) await old.unsubscribe();
        sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: wanted });
      }
    }
    await MacroApi.call("pushSubscribe", { subscription: sub.toJSON(), ua: navigator.userAgent.slice(0, 120) });
    store("maxfitPushOn|" + MacroApi.identity().id, sub.endpoint);
    return sub;
  }

  async function disable() {
    const sub = await thisPhone();
    const id = MacroApi.identity().id;
    if (sub) {
      try {
        await MacroApi.call("pushUnsubscribe", { endpoint: sub.endpoint });
      } catch (err) {
        // The server drops a dead address by itself later.
      }
      await sub.unsubscribe();
    }
    store("maxfitPushOn|" + id, null);
  }

  /** On Fuel open: if this phone has notifications on, make sure the server still has its address. */
  async function sync(slug) {
    if (!slug || inDemo() || !supported().ok || Notification.permission !== "granted") return;
    const known = store("maxfitPushOn|" + slug);
    if (!known) return;
    try {
      const sub = await thisPhone();
      if (!sub) {
        const cfg = await MacroApi.call("remindersGet");
        await enable(cfg.vapidKey);
      } else if (sub.endpoint !== known) {
        await MacroApi.call("pushSubscribe", { subscription: sub.toJSON(), ua: navigator.userAgent.slice(0, 120) });
        store("maxfitPushOn|" + slug, sub.endpoint);
      }
    } catch (err) {
      // Quietly try again next time Fuel opens.
    }
  }

  function offer(slug) {
    if (!slug || inDemo() || !supported().ok) return false;
    if (Notification.permission === "denied" || store("maxfitRemindOffer|" + slug) || store("maxfitPushOn|" + slug)) return false;
    return true;
  }

  function dismissOffer(slug) {
    store("maxfitRemindOffer|" + slug, "1");
  }

  // ---------------------------------------------------------------------------
  // The settings sheet
  // ---------------------------------------------------------------------------

  function esc(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  function ruleHtml(kind, rule, hideWeight) {
    const on = !!rule.on;
    const isWater = kind === "water";
    let details = "";
    if (on) {
      const days = DAYS.map(
        ([code, label]) => `<button class="rm-day" type="button" data-rm-day="${code}" aria-pressed="${rule.days.indexOf(code) >= 0}">${label}</button>`
      ).join("");
      const when = isWater
        ? `<div class="rm-row">
             <label class="rm-field"><span>Every</span>
               <select class="fuel-input" data-rm-f="every" aria-label="Water reminder, every how many hours">${[1, 2, 3, 4].map((n) => `<option value="${n}" ${rule.every === n ? "selected" : ""}>${n} hour${n > 1 ? "s" : ""}</option>`).join("")}</select></label>
             <label class="rm-field"><span>From</span><input class="fuel-input" type="time" data-rm-f="from" value="${esc(rule.from)}" aria-label="Water reminders start" /></label>
             <label class="rm-field"><span>To</span><input class="fuel-input" type="time" data-rm-f="to" value="${esc(rule.to)}" aria-label="Water reminders stop" /></label>
           </div>`
        : `<div class="rm-row"><label class="rm-field"><span>Time</span><input class="fuel-input" type="time" data-rm-f="time" value="${esc(rule.time)}" aria-label="${esc(KIND_LABELS[kind])} reminder time" /></label></div>`;
      const skip = isWater
        ? ""
        : `<label class="fuel-toggle rm-skip">Skip it if I've already done it <input type="checkbox" data-rm-f="skip" ${rule.skip ? "checked" : ""} /></label>`;
      details = `<div class="rm-details">${when}<div class="rm-days" role="group" aria-label="${esc(KIND_LABELS[kind])} days">${days}</div>${skip}</div>`;
    }
    const note = kind === "weighin" && hideWeight ? `<p class="rm-hint">Weight is hidden in Fuel, so this one won't send.</p>` : "";
    return `<div class="rm-rule ${on ? "is-on" : ""}" data-rm-kind="${kind}">
      <label class="fuel-toggle rm-head">${esc(KIND_LABELS[kind])} <input type="checkbox" data-rm-f="on" ${on ? "checked" : ""} /></label>
      ${note}${details}
    </div>`;
  }

  function statusHtml(s) {
    const sup = supported();
    if (!sup.ok) {
      const text = {
        "ios-install": "On iPhone, notifications work from the MaxFit app on your Home Screen. Tap the Share button in Safari, choose Add to Home Screen, then open MaxFit from there and come back to this screen.",
        "ios-reinstall": "Your Home Screen icon was added before notifications existed. Delete the MaxFit icon, then in Safari open your personal link, tap Share, choose Add to Home Screen, and open MaxFit from the new icon.",
        unsupported: "This browser can't show notifications. Try the MaxFit app on your phone's Home Screen.",
      }[sup.reason];
      return `<div class="fuel-panel rm-status"><p class="fuel-empty">${esc(text)}</p></div>`;
    }
    if (Notification.permission === "denied") {
      return `<div class="fuel-panel rm-status"><p class="fuel-empty">Notifications are turned off for MaxFit on this phone. Turn them on in your phone's settings, then come back here.</p></div>`;
    }
    if (s.phone) {
      const none = !anyRuleOn(s.prefs, s.noticeKinds);
      const starterWords = STARTER.map((k) => `${KIND_LABELS[k]} ${DEFAULT_TIME[k]}`).join(", ");
      return `<div class="fuel-panel rm-status">
        <p class="rm-ok">Notifications are on for this phone.</p>
        ${s.starter ? `<p class="rm-hint">To get you going, ${esc(starterWords)} are switched on below. Change the times, pick other days or switch any off.</p>` : ""}
        ${none ? `<p class="rm-warn">No reminders are switched on yet, so nothing will be sent. Pick some below, or start with the usual three.</p><button class="fuel-btn" type="button" data-rm-starter>Switch on Breakfast, Lunch and Dinner</button>` : ""}
        <div class="rm-actions">
          <button class="fuel-btn fuel-btn--ghost" type="button" data-rm-test>Send me a test</button>
          <button class="fuel-btn fuel-btn--quiet" type="button" data-rm-off>Turn off on this phone</button>
        </div></div>`;
    }
    return `<div class="fuel-panel rm-status">
      <p class="fuel-empty">Turn on notifications for this phone first. Your phone will ask you to allow them.</p>
      <button class="fuel-btn" type="button" data-rm-enable>Turn on notifications</button></div>`;
  }

  function open(ctx) {
    const slug = MacroApi.identity().id;
    const s = { prefs: null, phone: false, hideWeight: false, noticeKinds: [], saveTimer: null, status: "" };
    ctx.openSheet(`<h2 class="fuel-sheet__title" id="fuelSheetTitle">Reminders</h2><p class="fuel-empty">Loading your reminders…</p>`);

    function paint(body) {
      const p = s.prefs;
      const paused = p.pause_until && p.pause_until >= todayStr();
      body.innerHTML = `<h2 class="fuel-sheet__title" id="fuelSheetTitle">Reminders</h2>
        <p class="rm-lead">You choose what you hear about, when, and how often. Turn notifications on for this phone, then switch on the reminders you want. Change it any time.</p>
        ${statusHtml(s)}
        <label class="fuel-toggle rm-master">All notifications ${paused ? "(paused)" : ""} <input type="checkbox" data-rm-master ${p.on ? "checked" : ""} /></label>
        <label class="rm-field rm-pause"><span>Pause for a while</span>
          <select class="fuel-input" data-rm-pause aria-label="Pause all reminders">
            <option value="">Not paused</option>
            <option value="1">Until tomorrow</option>
            <option value="3">3 days</option>
            <option value="7">A week</option>
          </select></label>
        ${paused ? `<p class="rm-hint">Paused until the end of ${esc(p.pause_until)}.</p>` : ""}
        ${noticesHtml(s.noticeKinds, p)}
        ${GROUPS.map(
          (g) => `<section class="rm-group" aria-label="${esc(g.title)}"><h3 class="rm-group__title">${esc(g.title)}</h3>
            ${g.note ? `<p class="rm-hint">${esc(g.note)}</p>` : ""}
            ${g.kinds.map((k) => ruleHtml(k, p.rules[k], s.hideWeight)).join("")}</section>`
        ).join("")}
        <p class="rm-saved" role="status" aria-live="polite">${esc(s.status)}</p>
        <button class="fuel-btn fuel-btn--quiet" type="button" data-close>Done</button>`;
    }

    function todayStr() {
      const p = {};
      new Intl.DateTimeFormat("en-AU", { timeZone: "Australia/Sydney", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date()).forEach((x) => (p[x.type] = x.value));
      return `${p.year}-${p.month}-${p.day}`;
    }

    function plusDays(n) {
      const [y, m, d] = todayStr().split("-").map(Number);
      return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
    }

    let body = null;
    const repaint = () => {
      if (!body) return;
      const scroll = body.parentElement ? body.parentElement.scrollTop : 0;
      paint(body);
      if (body.parentElement) body.parentElement.scrollTop = scroll;
    };

    function queueSave() {
      s.status = "Saving…";
      const note = body && body.querySelector(".rm-saved");
      if (note) note.textContent = s.status;
      clearTimeout(s.saveTimer);
      s.saveTimer = setTimeout(async () => {
        try {
          const data = await MacroApi.call("remindersSave", { prefs: s.prefs });
          s.prefs = data.prefs;
          s.status = "Saved";
        } catch (err) {
          s.status = "Couldn't save: " + err.message;
        }
        const n = body && body.querySelector(".rm-saved");
        if (n) n.textContent = s.status;
      }, 500);
    }

    // One set of listeners for the whole sheet (it repaints itself).
    function wire(el) {
      el.addEventListener("change", (e) => {
        const t = e.target;
        if (t.matches("[data-rm-master]")) {
          s.prefs.on = t.checked;
          queueSave();
          return;
        }
        if (t.matches("[data-rm-notice]")) {
          s.prefs.notices = s.prefs.notices || {};
          s.prefs.notices[t.dataset.rmNotice] = t.checked;
          const row = t.closest(".rm-rule");
          if (row) row.classList.toggle("is-on", t.checked);
          queueSave();
          return;
        }
        if (t.matches("[data-rm-pause]")) {
          s.prefs.pause_until = t.value ? plusDays(Number(t.value)) : "";
          queueSave();
          repaint();
          return;
        }
        const rule = t.closest("[data-rm-kind]");
        if (!rule || !t.dataset.rmF) return;
        const kind = rule.dataset.rmKind;
        const r = s.prefs.rules[kind];
        const f = t.dataset.rmF;
        if (f === "on" || f === "skip") r[f] = t.checked;
        else if (f === "every") r.every = Number(t.value);
        else r[f] = t.value || r[f];
        if (f === "on" && t.checked && !r.time && kind !== "water") r.time = DEFAULT_TIME[kind];
        queueSave();
        if (f === "on") repaint();
      });
      el.addEventListener("click", async (e) => {
        const day = e.target.closest("[data-rm-day]");
        if (day) {
          const r = s.prefs.rules[day.closest("[data-rm-kind]").dataset.rmKind];
          const code = day.dataset.rmDay;
          const has = r.days.indexOf(code) >= 0;
          if (has && r.days.length === 1) return ctx.toast("Keep at least one day");
          r.days = has ? r.days.filter((x) => x !== code) : r.days.concat(code);
          day.setAttribute("aria-pressed", String(!has));
          queueSave();
          return;
        }
        const btn = e.target.closest("button");
        if (!btn) return;
        if (btn.matches("[data-rm-enable]")) {
          btn.disabled = true;
          try {
            const cfg = await MacroApi.call("remindersGet");
            await enable(cfg.vapidKey);
            s.phone = true;
            s.prefs = cfg.prefs;
            if (!anyRuleOn(s.prefs, s.noticeKinds)) {
              applyStarter(s.prefs); // asking for notifications and picking nothing would send nothing
              s.starter = true;
              queueSave();
            }
            ctx.toast("Notifications are on");
          } catch (err) {
            ctx.toast(err.message);
          }
          repaint();
        } else if (btn.matches("[data-rm-starter]")) {
          applyStarter(s.prefs);
          s.starter = true;
          queueSave();
          repaint();
          ctx.toast("Switched on");
        } else if (btn.matches("[data-rm-test]")) {
          btn.disabled = true;
          try {
            await MacroApi.call("pushTest");
            ctx.toast("Sent. It should arrive in a few seconds.");
          } catch (err) {
            ctx.toast(err.message);
          }
          btn.disabled = false;
        } else if (btn.matches("[data-rm-off]")) {
          btn.disabled = true;
          try {
            await disable();
            s.phone = false;
          } catch (err) {
            ctx.toast(err.message);
          }
          repaint();
        }
      });
    }

    MacroApi.call("remindersGet")
      .then(async (cfg) => {
        s.prefs = cfg.prefs;
        s.hideWeight = !!cfg.hide_weight;
        s.noticeKinds = Array.isArray(cfg.notices) ? cfg.notices.filter((k) => NOTICE_LABELS[k]) : [];
        s.phone = !!(await thisPhone()) && Notification.permission === "granted";
        const sel = () => document.querySelector("#fuelSheetBody");
        body = sel();
        if (!body) return;
        paint(body);
        wire(body);
      })
      .catch((err) => {
        const b = document.querySelector("#fuelSheetBody");
        if (b) b.innerHTML = `<h2 class="fuel-sheet__title" id="fuelSheetTitle">Reminders</h2><p class="fuel-empty">${esc(err.message)}</p><button class="fuel-btn fuel-btn--quiet" type="button" data-close>Close</button>`;
      });
  }

  return { supported: supported, open: open, sync: sync, offer: offer, dismissOffer: dismissOffer, enable: enable };
})();

window.Reminders = Reminders;
