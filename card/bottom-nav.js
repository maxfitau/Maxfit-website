/*
 * The app shell: top bar (logo, back, menu), bottom navigation, the menu sheet
 * and the "workout in progress" bar. Self-mounting, so a page only has to load
 * this file (after icons.js). Colours and sizes are in card/ds.css.
 *
 * Member pages get Home / Train / Fuel / Progress. Coach pages (anything with a
 * .coach-shell, or <body data-coach>) get the coach set instead, so coaching
 * tools never sit in a client's way.
 *
 * There's no router: each tab is a real link between the site's pages, using
 * root-absolute paths so it works from any folder.
 *
 * A page's own back button (#backLink) keeps all of its behaviour: the arrow in
 * the top bar just clicks it.
 */
(function () {
  const COACH_ID = "maxfrench"; // same rule the card has always used to show coach tools
  const CRM_URL = "https://docs.google.com/spreadsheets/d/1dGQyIoJ2_XrkbvvPvM2JAY0xdeYQfsCnYHal8WZojUg/edit";
  const HANDBOOK_URL = "https://claude.ai/artifact/6XiPmPjfQfHc926WkkbgnD";

  /** The client's id for building links: the URL first, else what the card last saved on this phone. */
  function memberId_() {
    const fromUrl = new URLSearchParams(window.location.search).get("id");
    if (fromUrl) return fromUrl;
    try {
      return localStorage.getItem("maxfitMemberId") || "";
    } catch (err) {
      return "";
    }
  }

  function ownId_() {
    try {
      return localStorage.getItem("maxfitMemberId") || "";
    } catch (err) {
      return "";
    }
  }

  const path = window.location.pathname;
  const coachArea = () => Boolean(document.querySelector(".coach-shell")) || document.body.hasAttribute("data-coach");
  const coachMode = new URLSearchParams(window.location.search).get("coach") === "1"; // Max logging a client's workout

  function links() {
    const id = memberId_();
    const qs = id ? `?id=${encodeURIComponent(id)}` : "";
    return {
      id,
      home: `/card/${qs}#home`,
      train: `/workout/${qs}`,
      fuel: `/card/${qs}#fuel`,
      progress: `/workout/progress.html${qs}`,
      library: `/workout/library.html${qs}`,
      history: `/workout/calendar.html${qs}`,
      book: `/card/book.html${qs}`,
      refer: `/card/refer.html${qs}`,
      membership: `/card/${qs}#membership`,
      tour: `/card/${qs}#tour`,
      notifications: `/card/${qs}#notifications`, // opens Fuel's Reminders sheet: switch any notification off there
    };
  }

  function activeKey_() {
    if (coachArea()) {
      if (/coach-home\.html$/.test(path)) return "overview";
      if (/(clients|members|add-client)\.html$/.test(path)) return "clients";
      if (/builder\.html$/.test(path)) return "programs";
      if (/(book-staff|checkin)\.html$/.test(path)) return "bookings";
      if (/coach\.html$/.test(path)) return "fuelcoach";
      return "";
    }
    if (/\/workout\/(progress|calendar)\.html$/.test(path)) return "progress";
    if (/\/workout\//.test(path)) return "train";
    if (/\/card\/(index\.html)?$/.test(path)) return window.location.hash === "#fuel" ? "fuel" : "home";
    return "";
  }

  function navItems_() {
    if (coachArea()) {
      return [
        { key: "overview", label: "Overview", icon: "layout-dashboard", href: "/card/coach-home.html" },
        { key: "clients", label: "Clients", icon: "users", href: "/card/clients.html" },
        { key: "programs", label: "Programs", icon: "clipboard-list", href: "/workout/builder.html" },
        { key: "bookings", label: "Book", icon: "calendar-check", href: "/card/book-staff.html" },
        { key: "fuelcoach", label: "Fuel", icon: "utensils", href: "/card/coach.html" },
      ];
    }
    const l = links();
    return [
      { key: "home", label: "Home", icon: "house", href: l.home },
      { key: "train", label: "Train", icon: "dumbbell", href: l.train },
      { key: "fuel", label: "Fuel", icon: "utensils", href: l.fuel },
      { key: "progress", label: "Progress", icon: "chart-no-axes-column", href: l.progress },
    ];
  }

  const el = (tag, cls, text) => {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text != null) node.textContent = text;
    return node;
  };

  // ---- top bar -------------------------------------------------------------

  function mountBar() {
    const bar = el("header", "app-bar");
    const inner = el("div", "app-bar__inner");

    const back = document.getElementById("backLink");
    // On the card itself, and on a workout list, there's nowhere "back" to go that the nav doesn't cover.
    const isTab = activeKey_() === "home" || activeKey_() === "fuel" || /\/workout\/progress\.html$/.test(path);
    if (back && !isTab) {
      const btn = el("button", "app-bar__btn app-bar__btn--back");
      btn.type = "button";
      btn.setAttribute("aria-label", "Back");
      btn.innerHTML = MaxSvg("chevron-left", 28);
      btn.addEventListener("click", () => back.click());
      inner.appendChild(btn);
      back.hidden = true;
      back.style.display = "none";
    } else if (back) {
      back.hidden = true;
      back.style.display = "none";
    }
    if (!back || isTab) bar.classList.add("app-bar--home");

    const logo = el("a", "app-bar__logo");
    logo.href = coachArea() ? "/card/coach-home.html" : links().home;
    logo.setAttribute("aria-label", coachArea() ? "Coach overview" : "Home");
    const img = el("img");
    img.src = "/assets/images/maxfit-logo.png";
    img.alt = "MaxFit";
    img.width = 112;
    img.height = 24;
    logo.appendChild(img);
    inner.appendChild(logo);

    const menuBtn = el("button", "app-bar__btn app-bar__btn--menu");
    menuBtn.type = "button";
    menuBtn.setAttribute("aria-label", "Menu");
    menuBtn.setAttribute("aria-haspopup", "dialog");
    menuBtn.innerHTML = MaxSvg("menu", 26);
    menuBtn.addEventListener("click", openMenu);
    inner.appendChild(menuBtn);

    bar.appendChild(inner);
    document.body.insertBefore(bar, document.body.firstChild);
    document.body.classList.add("has-appbar");

    // A header row that only held the old logo and back arrow is now empty.
    document.querySelectorAll(".card__top").forEach((top) => {
      const rest = Array.from(top.children).filter((c) => !c.matches("#backLink, .card__logo, .card__wordmark, .home__logo") && !c.hidden);
      if (!rest.length) top.classList.add("is-empty");
    });
  }

  // ---- bottom navigation ----------------------------------------------------

  function mountNav() {
    const nav = el("nav", "bottom-nav");
    nav.setAttribute("aria-label", coachArea() ? "Coach" : "Main");
    navItems_().forEach((item) => {
      const a = el("a", "bottom-nav__item");
      a.href = item.href;
      a.dataset.key = item.key;
      a.innerHTML = `${MaxSvg(item.icon)}<span>${item.label}</span>`;
      nav.appendChild(a);
    });
    document.body.appendChild(nav);
    document.body.classList.add("has-nav");
    markActive();
    window.addEventListener("hashchange", markActive);
  }

  function markActive() {
    const active = activeKey_();
    document.querySelectorAll(".bottom-nav__item").forEach((a) => {
      const on = a.dataset.key === active;
      a.classList.toggle("is-active", on);
      if (on) a.setAttribute("aria-current", "page");
      else a.removeAttribute("aria-current");
    });
  }

  // ---- menu ------------------------------------------------------------------

  let menuEl = null;
  let lastFocus = null;

  function row(label, href, icon, external) {
    const a = el("a", "menu__row");
    a.href = href;
    if (external) {
      a.target = "_blank";
      a.rel = "noopener";
    }
    a.innerHTML = `${MaxSvg(icon, 22)}<span></span>${MaxSvg(external ? "external-link" : "chevron-right", 20)}`;
    a.querySelector("span").textContent = label;
    a.addEventListener("click", closeMenu);
    return a;
  }

  function group(title, rows) {
    const box = el("div");
    box.appendChild(el("p", "menu__label", title));
    rows.forEach((r) => box.appendChild(r));
    return box;
  }

  function appearance() {
    const box = el("div");
    box.appendChild(el("p", "menu__label", "Appearance"));
    const seg = el("div", "segmented");
    seg.setAttribute("role", "group");
    seg.setAttribute("aria-label", "Appearance");
    [["dark", "Dark", "moon"], ["light", "Light", "sun"], ["system", "Auto", "monitor"]].forEach(([value, label, icon]) => {
      const b = el("button");
      b.type = "button";
      b.dataset.theme = value;
      b.innerHTML = `${MaxSvg(icon, 18)}<span>${label}</span>`;
      b.setAttribute("aria-pressed", String(window.MaxTheme && MaxTheme.get() === value));
      b.addEventListener("click", () => {
        if (window.MaxTheme) MaxTheme.set(value);
        seg.querySelectorAll("button").forEach((x) => x.setAttribute("aria-pressed", String(x === b)));
      });
      seg.appendChild(b);
    });
    box.appendChild(seg);
    return box;
  }

  function openMenu() {
    closeMenu();
    lastFocus = document.activeElement;
    const l = links();
    menuEl = el("div", "menu");
    const scrim = el("div", "menu__scrim");
    scrim.addEventListener("click", closeMenu);
    const panel = el("div", "menu__panel");
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-modal", "true");
    panel.setAttribute("aria-label", "Menu");

    const head = el("div", "menu__head");
    head.appendChild(el("h2", "menu__title", coachArea() ? "Coach" : "Menu"));
    const x = el("button", "menu__close");
    x.type = "button";
    x.setAttribute("aria-label", "Close menu");
    x.innerHTML = MaxSvg("x");
    x.addEventListener("click", closeMenu);
    head.appendChild(x);
    panel.appendChild(head);

    if (coachArea()) {
      panel.appendChild(group("Clients", [
        row("App members", "/card/members.html", "users"),
        row("Add a client", "/card/add-client.html", "user-plus"),
        row("Check someone in", "/checkin.html", "qr-code"),
      ]));
      panel.appendChild(group("Elsewhere", [
        row("CRM sheet", CRM_URL, "list-checks", true),
        row("Coach handbook", HANDBOOK_URL, "book-open", true),
      ]));
      panel.appendChild(appearance());
      const mine = ownId_() || COACH_ID;
      panel.appendChild(group("Switch", [
        row("My training", `/card/?id=${encodeURIComponent(mine)}`, "dumbbell"),
        row("Notifications", `/card/?id=${encodeURIComponent(mine)}#notifications`, "bell"),
      ]));
    } else {
      if (ownId_() === COACH_ID || l.id === COACH_ID) {
        panel.appendChild(group("Coaching", [row("Coach mode", "/card/coach-home.html", "layout-dashboard")]));
      }
      panel.appendChild(group("Training", [
        row("Book a session", l.book, "calendar-check"),
        row("Exercise library", l.library, "book-open"),
        row("Session history", l.history, "history"),
        row("Notifications", l.notifications, "bell"),
      ]));
      panel.appendChild(group("Membership", [
        row("My sessions and loyalty card", l.membership, "star"),
        row("Refer a friend", l.refer, "gift"),
        row("How the app works", l.tour, "circle-help"),
      ]));
      panel.appendChild(appearance());
    }

    menuEl.append(scrim, panel);
    document.body.appendChild(menuEl);
    x.focus();
  }

  function closeMenu() {
    if (!menuEl) return;
    menuEl.remove();
    menuEl = null;
    if (lastFocus && lastFocus.focus) lastFocus.focus();
  }

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeMenu();
  });

  // ---- workout in progress ---------------------------------------------------

  function sydneyToday() {
    try {
      const parts = new Intl.DateTimeFormat("en-AU", { timeZone: "Australia/Sydney", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date());
      const get = (t) => parts.find((p) => p.type === t).value;
      return `${get("year")}-${get("month")}-${get("day")}`;
    } catch (err) {
      return "";
    }
  }

  /**
   * Today's workout with sets ticked but not yet saved to Max, from the drafts
   * workout/app.js keeps on this phone: { name, sets } or null. (Mix it up has
   * its own "unfinished session" prompt.)
   */
  function activeWorkout(slug) {
    const clean = String(slug || "").toLowerCase().replace(/[^a-z0-9]/g, "");
    if (!clean) return null;
    const today = sydneyToday();
    let best = null;
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (!key || key.indexOf(`maxfitWorkoutDraft|${clean}|`) !== 0) continue;
        const draft = JSON.parse(localStorage.getItem(key));
        // A finished one (they tapped Finish Workout) is done, even while its send is still to come.
        if (!draft || draft.schema !== 2 || !draft.pending || draft.finished || draft.date !== today) continue;
        if (!Array.isArray(draft.sets) || !draft.sets.length || /^mix it up:/i.test(draft.workoutName)) continue;
        if (!best || (draft.updatedAt || 0) > best.updatedAt) best = { name: draft.workoutName, sets: draft.sets.length, updatedAt: draft.updatedAt || 0 };
      }
    } catch (err) {
      return null;
    }
    return best;
  }

  function resumeHref(name) {
    const l = links();
    return `/workout/?${l.id ? `id=${encodeURIComponent(l.id)}&` : ""}workout=${encodeURIComponent(name)}`;
  }

  function mountResume() {
    document.querySelectorAll(".resume-bar").forEach((n) => n.remove());
    document.body.classList.remove("has-resume");
    // The Train screen and Home show it their own way.
    if (coachArea() || coachMode || /\/workout\/(index\.html)?$/.test(path) || activeKey_() === "home") return;
    const active = activeWorkout(links().id);
    if (!active) return;
    const a = el("a", "resume-bar");
    a.href = resumeHref(active.name);
    a.innerHTML = `<span></span><span>Resume</span>${MaxSvg("arrow-right", 20)}`;
    a.querySelector("span").textContent = `${active.name} in progress`;
    document.body.appendChild(a);
    document.body.classList.add("has-resume");
  }

  function mount() {
    if (document.querySelector(".app-bar") || typeof MaxSvg !== "function") return;
    mountBar();
    if (!coachMode && !document.body.hasAttribute("data-no-nav")) mountNav();
    mountResume();
    window.addEventListener("hashchange", mountResume);
    window.addEventListener("pageshow", (e) => { if (e.persisted) mountResume(); });
  }

  window.MaxShell = { activeWorkout, resumeHref, openMenu, links };

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", mount);
  else mount();
})();
