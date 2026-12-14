/*
 * MaxFit Fuel: the first-open intro video (2026-12-14).
 *
 * The first time someone opens Fuel, a full-screen dark overlay shows the video's
 * first frame with a big "Watch: 20 seconds" button and a Skip button that is always
 * there. Sound only starts after the tap (phones block it before that), so nothing
 * ever autoplays. It's remembered per member in localStorage, so it never comes back
 * by itself; Fuel settings has "Watch the Fuel intro" to play it again.
 *
 *   FuelIntro.maybeShow(slug, onClose) -> true if the overlay opened (onClose runs when it closes)
 *   FuelIntro.show(slug, { onClose })   open it now (the replay in Fuel settings)
 *   FuelIntro.seen(slug) -> boolean
 *   FuelIntro.KEY_PREFIX                "maxfitFuelIntroSeen|"
 *
 * It never blocks anything: if the video can't load or play, or nothing starts within
 * 12 seconds of the tap, the overlay closes silently. The video isn't downloaded until
 * the tap (preload="none" plus a poster), so Fuel still opens fast on a slow connection.
 * The demo (?demo=1) skips it, so the sandbox's storage never nags; add &intro=1 to see it.
 */
const FuelIntro = (function () {
  "use strict";

  const KEY_PREFIX = "maxfitFuelIntroSeen|";
  const START_TIMEOUT_MS = 12000;
  // Next to card/index.html: card/ -> ../assets/
  const VIDEO_URL = new URL("../assets/videos/fuel-intro.mp4", document.currentScript ? document.currentScript.src : location.href).href;
  const POSTER_URL = new URL("../assets/images/fuel-intro-poster.jpg", document.currentScript ? document.currentScript.src : location.href).href;

  // The video's last frame has a "TAP TO START" pill drawn into it (centre and size as a share of the 1080 x 1920 picture).
  // The real button is laid over it so there's one button, not two.
  const END_PILL = { cx: 620 / 1080, cy: 1310 / 1920, w: 400 / 1080, h: 97 / 1920 };

  const ICON_PLAY = '<svg width="28" height="28" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5.2v13.6a1 1 0 0 0 1.5.86l11-6.8a1 1 0 0 0 0-1.72l-11-6.8A1 1 0 0 0 8 5.2z"/></svg>';

  const seenNow = {}; // for a browser that won't keep localStorage: at least not twice in one visit
  let open = null; // the overlay on screen, if any

  function inDemo() {
    try {
      const demo = /[?&]demo=1(&|#|$)/.test(location.search) || window.name.indexOf("maxfitdemo:") === 0;
      return demo && !/[?&]intro=1(&|#|$)/.test(location.search);
    } catch (err) {
      return false;
    }
  }

  function seen(slug) {
    if (seenNow[slug]) return true;
    try {
      return !!localStorage.getItem(KEY_PREFIX + slug);
    } catch (err) {
      return false;
    }
  }

  function remember(slug) {
    seenNow[slug] = true;
    try {
      localStorage.setItem(KEY_PREFIX + slug, "1");
    } catch (err) {
      // Storage off: this visit only.
    }
  }

  function show(slug, opts) {
    if (open) return false;
    opts = opts || {};
    const previousFocus = document.activeElement;
    const previousOverflow = document.body.style.overflow;
    const root = document.createElement("div");
    root.className = "fi";
    root.setAttribute("role", "dialog");
    root.setAttribute("aria-modal", "true");
    root.setAttribute("aria-label", "Fuel intro video");
    root.tabIndex = -1;
    // preload="none" and the poster: nothing of the video downloads until the tap.
    root.innerHTML =
      `<video class="fi__video" playsinline webkit-playsinline preload="none" poster="${POSTER_URL}" src="${VIDEO_URL}" aria-label="Meet Fuel, a 20 second introduction"></video>
       <button class="fi__skip" type="button" data-fi="skip" aria-label="Skip the intro">Skip</button>
       <button class="fi__play" type="button" data-fi="play">${ICON_PLAY}<span class="fi__play-text">Watch: 20 seconds</span></button>
       <button class="fi__start" type="button" data-fi="start" hidden>Tap to start</button>
       <div class="fi__bar" aria-hidden="true"><i></i></div>`;
    const video = root.querySelector("video");
    const playBtn = root.querySelector('[data-fi="play"]');
    const playText = root.querySelector(".fi__play-text");
    const startBtn = root.querySelector('[data-fi="start"]');
    const skipBtn = root.querySelector('[data-fi="skip"]');
    const barFill = root.querySelector(".fi__bar > i");
    let timer = null;
    let closed = false;

    function close(rememberIt) {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      if (rememberIt) remember(slug);
      try {
        video.pause();
        video.removeAttribute("src"); // stops any download still going
        video.load();
      } catch (err) {
        // Closing matters more than tidying the video.
      }
      root.remove();
      document.removeEventListener("keydown", onKey, true);
      document.body.style.overflow = previousOverflow;
      open = null;
      try {
        if (previousFocus && previousFocus.focus && document.contains(previousFocus)) previousFocus.focus();
      } catch (err) {
        // No focus to give back.
      }
      if (typeof opts.onClose === "function") {
        try {
          opts.onClose();
        } catch (err) {
          // The overlay is already gone; the caller's follow-up isn't ours to break.
        }
      }
    }

    // Never block: any failure to load or play just closes it (and isn't remembered, so a slow connection can try again later).
    function giveUp() {
      close(false);
    }

    /** Lay the real "Tap to start" over the drawn one: work out where the contained video sits on screen. */
    function placeStart() {
      const vw = video.videoWidth || 1080;
      const vh = video.videoHeight || 1920;
      const W = root.clientWidth;
      const H = root.clientHeight;
      if (!W || !H) return;
      const scale = Math.min(W / vw, H / vh);
      const left = (W - vw * scale) / 2;
      const top = (H - vh * scale) / 2;
      startBtn.style.left = left + END_PILL.cx * vw * scale + "px";
      startBtn.style.top = top + END_PILL.cy * vh * scale + "px";
      startBtn.style.bottom = "auto";
      startBtn.style.minWidth = Math.max(190, END_PILL.w * vw * scale * 1.5) + "px";
      startBtn.style.minHeight = Math.max(52, END_PILL.h * vh * scale * 1.6) + "px";
    }

    function onKey(e) {
      if (e.key === "Escape") {
        e.preventDefault();
        close(true);
        return;
      }
      if (e.key !== "Tab") return;
      const buttons = [skipBtn, playBtn, startBtn].filter((b) => !b.hidden);
      if (!buttons.length) return;
      const i = buttons.indexOf(document.activeElement);
      e.preventDefault();
      buttons[(i + (e.shiftKey ? buttons.length - 1 : 1)) % buttons.length].focus();
    }

    skipBtn.addEventListener("click", () => close(true));
    startBtn.addEventListener("click", () => close(true));

    playBtn.addEventListener("click", () => {
      playBtn.disabled = true;
      playText.textContent = "Loading…";
      root.classList.add("is-loading");
      timer = setTimeout(giveUp, START_TIMEOUT_MS);
      video.muted = false; // the tap is what lets the sound start
      video.volume = 1;
      let p;
      try {
        p = video.play();
      } catch (err) {
        giveUp();
        return;
      }
      if (p && p.catch) p.catch(giveUp);
    });

    video.addEventListener("playing", () => {
      clearTimeout(timer);
      root.classList.remove("is-loading");
      root.classList.add("is-playing");
      playBtn.hidden = true;
      root.focus(); // stay inside the dialog without a ring on Skip
    });
    video.addEventListener("timeupdate", () => {
      if (video.duration > 0) barFill.style.width = Math.min(100, (video.currentTime / video.duration) * 100) + "%";
    });
    video.addEventListener("ended", () => {
      // Seen it all: remember now, then hold the last frame until they tap in.
      remember(slug);
      barFill.style.width = "100%";
      root.classList.remove("is-playing");
      root.classList.add("is-ended");
      startBtn.hidden = false;
      placeStart();
      startBtn.focus();
    });
    video.addEventListener("error", () => {
      if (!closed) giveUp();
    });

    window.addEventListener("resize", () => {
      if (!startBtn.hidden) placeStart();
    });
    document.body.appendChild(root);
    document.body.style.overflow = "hidden";
    document.addEventListener("keydown", onKey, true);
    open = root;
    playBtn.focus();
    return true;
  }

  function maybeShow(slug, onClose) {
    if (!slug || open || inDemo() || seen(slug)) return false;
    return show(slug, { onClose: onClose });
  }

  /** The replay (Fuel settings). Always opens, even when it has been seen. */
  function replay(slug, onClose) {
    return show(slug || "guest", { onClose: onClose });
  }

  return { maybeShow: maybeShow, show: replay, seen: seen, KEY_PREFIX: KEY_PREFIX };
})();

window.FuelIntro = FuelIntro; // a top-level const isn't a window property, and macros.js checks window.FuelIntro
