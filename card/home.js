/*
 * Home (MaxFit 2.0): the icons in the page's markup, the person's "why I
 * train" photo, today's food summary from Fuel, and the "#membership" and "#tour" links the menu points here.
 * The rest of Home is drawn by app.js (today's workout, membership) and
 * week.js (this week's training and the monthly goal).
 */
(function () {
  document.querySelectorAll("#panelCard [data-icon]").forEach((el) => {
    el.innerHTML = MaxSvg(el.dataset.icon, 20);
  });

  // ---- Why you train ---------------------------------------------------------
  //
  // A photo the person picks, shown on top of today's workout. It's shrunk and
  // kept in this browser only: nothing is uploaded, because card links are easy
  // to guess and these can be very personal (kids, family, their own body).

  const why = {};
  ["whyBox", "whyImg", "whyAdd", "whyChange", "whyRemove", "whyInput", "whyError"].forEach((id) => (why[id] = document.getElementById(id)));
  const whyKey = `maxfitWhyPhoto|${typeof memberId !== "undefined" && memberId ? memberId : ""}`;
  const LONGEST_SIDE = 1200; // px: sharp on a phone, and only a couple of hundred KB

  function paintWhy(photo) {
    why.whyBox.hidden = !photo;
    why.whyAdd.hidden = !!photo;
    if (photo) why.whyImg.src = photo;
    else why.whyImg.removeAttribute("src");
  }

  function whyProblem(message) {
    why.whyError.textContent = message || "";
    why.whyError.hidden = !message;
  }

  function shrinkPhoto(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        const scale = Math.min(1, LONGEST_SIDE / Math.max(img.naturalWidth, img.naturalHeight));
        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
        canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
        canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
        URL.revokeObjectURL(url);
        resolve(canvas.toDataURL("image/jpeg", 0.82));
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error("unreadable"));
      };
      img.src = url;
    });
  }

  why.whyAdd.addEventListener("click", () => why.whyInput.click());
  why.whyChange.addEventListener("click", () => why.whyInput.click());
  why.whyRemove.addEventListener("click", () => {
    try {
      localStorage.removeItem(whyKey);
    } catch (err) {
      // Nothing was saved to begin with.
    }
    whyProblem("");
    paintWhy(null);
  });
  why.whyInput.addEventListener("change", async () => {
    const file = why.whyInput.files && why.whyInput.files[0];
    why.whyInput.value = ""; // so picking the same photo again still counts
    if (!file) return;
    whyProblem("");
    let photo;
    try {
      photo = await shrinkPhoto(file);
    } catch (err) {
      whyProblem("That file didn't open as a photo. Try a different one.");
      return;
    }
    paintWhy(photo);
    try {
      localStorage.setItem(whyKey, photo);
    } catch (err) {
      whyProblem("This phone wouldn't save the photo, so it'll be gone next time you open the app.");
    }
  });

  try {
    paintWhy(localStorage.getItem(whyKey));
  } catch (err) {
    paintWhy(null);
  }

  // ---- Today's food ----------------------------------------------------------
  //
  // The same numbers the Fuel tab shows, from the same "me" call and the same
  // saved copy on the phone. Only for someone whose Fuel link is on this phone.

  const box = document.getElementById("homeFuel");
  const CACHE_KEY = "maxfitFuelMe"; // macros.js's saved copy
  const RADIUS = 52;
  const CIRC = 2 * Math.PI * RADIUS;
  let shownFraction = 0;

  const whole = (n) => Math.round(Number(n) || 0).toLocaleString("en-AU");

  /**
   * The numbers that count today (2026-12-21): the server's per-day map (rest days, cardio, weekly balance), else
   * today's dayTargets, else the main targets. Before, this always showed the main (training-day) numbers, so a rest
   * day looked high on Home.
   */
  function goalOf(me) {
    const today = MacroCore.sydneyDate();
    const p = (me.dayPlan && me.dayPlan[today]) || (me.day && me.day.date === today && me.dayTargets) || null;
    return p && p.kcal > 0 ? Object.assign({}, me.targets || {}, p) : me.targets;
  }

  function paint(me) {
    if (!box || !me || !me.day) return;
    const g = goalOf(me);
    const t = me.day.totals;
    const hide = Boolean(me.member && me.member.hide_kcal);
    const head = `<div class="section-head"><h2>Nutrition</h2><a href="#fuel">Today ${MaxSvg("chevron-right", 18)}</a></div>`;
    box.hidden = false;

    if (!g) {
      box.innerHTML = `${head}<a class="panel home-fuel home-fuel--empty" href="#fuel"><span><b>Set your daily targets</b><small>Then today's food shows up here.</small></span>${MaxSvg("chevron-right", 20)}</a>`;
      return;
    }

    // Calories hidden: the ring follows protein instead, same rule as Fuel.
    const main = hide ? { eaten: t.protein_g, goal: g.protein_g, unit: "g protein" } : { eaten: t.kcal, goal: g.kcal, unit: "kcal" };
    const fraction = main.goal > 0 ? Math.min(1, main.eaten / main.goal) : 0;
    const macro = (name, key, cls) => {
      const pct = g[key] > 0 ? Math.min(100, (t[key] / g[key]) * 100) : 0;
      return `<span class="home-macro">
        <span class="home-macro__row"><span>${name}</span><span class="num"><b>${whole(t[key])}</b> / ${whole(g[key])} g</span></span>
        <span class="bar home-macro__bar home-macro__bar--${cls}"><span style="width:${pct.toFixed(1)}%"></span></span>
      </span>`;
    };
    const label = `${whole(main.eaten)} of ${whole(main.goal)} ${main.unit} today`;

    box.innerHTML = `${head}
      <a class="panel home-fuel" href="#fuel" aria-label="${label}. Open Fuel">
        <span class="home-ring">
          <svg viewBox="0 0 120 120" aria-hidden="true">
            <circle class="home-ring__track" cx="60" cy="60" r="${RADIUS}"></circle>
            <circle class="home-ring__bar" cx="60" cy="60" r="${RADIUS}" stroke-dasharray="${CIRC.toFixed(1)}" style="stroke-dashoffset:${(CIRC * (1 - shownFraction)).toFixed(1)}" transform="rotate(-90 60 60)"></circle>
          </svg>
          <span class="home-ring__text"><b class="num">${whole(main.eaten)}</b><small>/ ${whole(main.goal)} ${hide ? "g" : "kcal"}</small>${hide ? "<small>protein</small>" : ""}</span>
        </span>
        <span class="home-macros">
          ${macro("Protein", "protein_g", "p")}
          ${macro("Carbs", "carbs_g", "c")}
          ${macro("Fat", "fat_g", "f")}
        </span>
      </a>`;

    const bar = box.querySelector(".home-ring__bar");
    bar.getBoundingClientRect(); // commit the starting point, or there's nothing to animate from
    bar.style.strokeDashoffset = (CIRC * (1 - fraction)).toFixed(1);
    shownFraction = fraction;
  }

  function load() {
    if (typeof MacroApi === "undefined" || !MacroApi.configured()) return;
    const who = MacroApi.identity();
    if (!who.id || !who.k) return;
    const today = MacroCore.sydneyDate();
    try {
      const saved = JSON.parse(localStorage.getItem(CACHE_KEY) || "null");
      if (saved && saved.data && saved.id === who.id) {
        // Yesterday's copy keeps the targets (and its per-day map, which already has today) but starts today empty.
        paint(saved.date === today ? saved.data : Object.assign({}, saved.data, { dayTargets: null, day: { date: today, entries: [], totals: MacroCore.sumTotals([]) } }));
      }
    } catch (err) {
      // No saved copy: it appears when the server answers.
    }
    MacroApi.call("me", { date: today })
      .then((data) => {
        try {
          localStorage.setItem(CACHE_KEY, JSON.stringify({ id: who.id, date: today, data }));
        } catch (err) {
          // Just loads the slow way next time.
        }
        paint(data);
      })
      .catch(() => {});
  }

  // Fuel says so whenever today's food changes (macros.js).
  document.addEventListener("maxfit:fuel", (e) => paint(e.detail));
  if (window.location.hash !== "#fuel") load();

  // ---- Links from the menu ----------------------------------------------------

  function followHash() {
    const hash = window.location.hash;
    if (hash !== "#membership" && hash !== "#tour") return;
    // Wait until the card has drawn itself (the greeting gets the person's name).
    let tries = 0;
    const timer = setInterval(() => {
      const loading = document.getElementById("cardLoading");
      if ((loading && !loading.hidden) && ++tries < 60) return;
      clearInterval(timer);
      if (hash === "#membership") document.getElementById("membership").scrollIntoView({ block: "start" });
      else if (typeof Tour !== "undefined") Tour.show();
    }, 200);
  }
  window.addEventListener("hashchange", followHash);
  followHash();
})();
