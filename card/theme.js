/*
 * Light / dark theme. Loaded in <head> WITHOUT defer so the right colours are
 * on the very first paint (no flash of the other theme). The choice lives in
 * localStorage "maxfitTheme": "dark" (the default), "light" or "system".
 * The colours themselves are the tokens at the top of card/styles.css.
 */
(function () {
  var KEY = "maxfitTheme";
  var media = window.matchMedia ? window.matchMedia("(prefers-color-scheme: light)") : null;

  function get() {
    try {
      var v = localStorage.getItem(KEY);
      return v === "light" || v === "system" ? v : "dark";
    } catch (err) {
      return "dark";
    }
  }

  function apply() {
    var choice = get();
    var theme = choice === "system" ? (media && media.matches ? "light" : "dark") : choice;
    document.documentElement.setAttribute("data-theme", theme);
  }

  apply();
  if (media && media.addEventListener) media.addEventListener("change", apply);
  window.addEventListener("storage", function (e) { if (e.key === KEY) apply(); });
  // Coming back with the phone's back button restores an old page: re-read the choice.
  window.addEventListener("pageshow", apply);

  window.MaxTheme = {
    get: get,
    set: function (value) {
      try { localStorage.setItem(KEY, value); } catch (err) { /* this visit only */ }
      apply();
    },
  };
})();
