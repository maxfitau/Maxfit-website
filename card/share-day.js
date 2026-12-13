/*
 * MaxFit Fuel: the daily share card (2026-12-13).
 *
 * Draws one day of food as a portrait picture (1080 x 1350, the shape Instagram
 * stories, WhatsApp and iMessage all show well) so someone can send it to
 * friends: calories (or protein when they hide calories) in a ring, the three
 * macros, a Green day badge, and "Training day" / "Rest day" when it applies.
 *
 * Private by design: only the totals on screen. No food names, no weight, no
 * targets history, no link back to their Fuel. Everything is drawn in the
 * browser; nothing is uploaded.
 *
 *   ShareDay.render({ name, date, totals, goal, hideKcal, green, tag, foods }) -> Promise<Blob>
 */
(function () {
  "use strict";

  const W = 1080;
  const H = 1350;
  const RED = "#e00000";
  const COLORS = { protein: "#ef4b4b", carbs: "#f0b429", fat: "#4aa3ff" };
  const FONT = '"Barlow", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';

  function num(n) {
    return Number(n) || 0;
  }

  function group(n) {
    return Math.round(num(n)).toLocaleString("en-AU");
  }

  function dayTitle(ymd) {
    const [y, m, d] = String(ymd).split("-").map(Number);
    return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("en-AU", { weekday: "long", day: "numeric", month: "short", timeZone: "UTC" }).replace(",", "");
  }

  function roundRect(ctx, x, y, w, h, r) {
    r = Math.min(r, h / 2, w / 2);
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  // document.currentScript is gone once the script has run, so work the logo address out now.
  const LOGO_URL = (function () {
    try {
      return new URL("../assets/images/maxfit-logo.png", document.currentScript.src).href;
    } catch (err) {
      return "../assets/images/maxfit-logo.png";
    }
  })();

  function fetchLogo() {
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => resolve(null);
      img.src = LOGO_URL;
    });
  }

  async function fonts() {
    try {
      if (document.fonts && document.fonts.load) {
        await Promise.all([document.fonts.load(`800 60px ${FONT}`), document.fonts.load(`600 30px ${FONT}`), document.fonts.load(`700 30px ${FONT}`)]);
      }
    } catch (err) {
      // The system font is fine.
    }
  }

  function text(ctx, str, x, y, size, weight, color, align) {
    ctx.font = `${weight} ${size}px ${FONT}`;
    ctx.fillStyle = color;
    ctx.textAlign = align || "left";
    ctx.textBaseline = "alphabetic";
    ctx.fillText(str, x, y);
  }

  /** The picture. opts: { name, date, totals{kcal,protein_g,carbs_g,fat_g}, goal{…}|null, hideKcal, green, tag, foods } */
  async function render(opts) {
    await fonts();
    const logo = await fetchLogo();
    const canvas = document.createElement("canvas");
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext("2d");
    const t = opts.totals || {};
    const g = opts.goal && num(opts.goal.kcal) > 0 ? opts.goal : null;

    // Background: near-black with a red glow in the corner.
    const bg = ctx.createLinearGradient(0, 0, 0, H);
    bg.addColorStop(0, "#161616");
    bg.addColorStop(1, "#0a0a0a");
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, W, H);
    const glow = ctx.createRadialGradient(W, 0, 0, W, 0, 760);
    glow.addColorStop(0, "rgba(224,0,0,0.30)");
    glow.addColorStop(1, "rgba(224,0,0,0)");
    ctx.fillStyle = glow;
    ctx.fillRect(0, 0, W, H);

    // Logo and date.
    if (logo) {
      const h = 72;
      ctx.drawImage(logo, 64, 60, (h * logo.naturalWidth) / logo.naturalHeight, h);
    } else {
      text(ctx, "MAXFIT", 64, 118, 64, 800, "#fff");
    }
    text(ctx, "FUEL", W - 64, 100, 34, 800, RED, "right");
    text(ctx, dayTitle(opts.date), W - 64, 142, 32, 600, "#a3a3a3", "right");

    // Headline.
    const first = String(opts.name || "").trim().split(/\s+/)[0];
    text(ctx, first ? `${first}'s day` : "My day", 64, 290, 92, 800, "#ffffff");
    let tagRight = 64;
    if (opts.tag) {
      ctx.font = `700 30px ${FONT}`;
      const w = ctx.measureText(opts.tag).width + 48;
      roundRect(ctx, 64, 320, w, 56, 28);
      ctx.fillStyle = "rgba(255,255,255,0.1)";
      ctx.fill();
      text(ctx, opts.tag, 64 + 24, 359, 30, 700, "#e5e5e5");
      tagRight = 64 + w + 16;
    }
    if (opts.green) {
      const label = "GREEN DAY";
      ctx.font = `800 30px ${FONT}`;
      const w = ctx.measureText(label).width + 48 + 36;
      roundRect(ctx, tagRight, 320, w, 56, 28);
      ctx.fillStyle = "#16a34a";
      ctx.fill();
      // tick
      ctx.strokeStyle = "#fff";
      ctx.lineWidth = 6;
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      ctx.beginPath();
      ctx.moveTo(tagRight + 22, 349);
      ctx.lineTo(tagRight + 32, 359);
      ctx.lineTo(tagRight + 48, 338);
      ctx.stroke();
      text(ctx, label, tagRight + 64, 359, 30, 800, "#fff");
    }

    // Ring: calories, or protein when calories are hidden.
    const cx = W / 2;
    const cy = 700;
    const r = 235;
    const main = opts.hideKcal
      ? { eaten: num(t.protein_g), goal: g ? num(g.protein_g) : 0, unit: "g", what: "protein" }
      : { eaten: num(t.kcal), goal: g ? num(g.kcal) : 0, unit: "kcal", what: "" };
    ctx.lineWidth = 48;
    ctx.lineCap = "round";
    ctx.strokeStyle = "#2a2a2a";
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.stroke();
    const frac = main.goal > 0 ? Math.min(1, main.eaten / main.goal) : 0;
    if (frac > 0) {
      ctx.strokeStyle = RED;
      ctx.beginPath();
      ctx.arc(cx, cy, r, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * Math.max(frac, 0.012));
      ctx.stroke();
    }
    text(ctx, group(main.eaten), cx, cy + 36, 150, 800, "#ffffff", "center");
    text(ctx, main.goal > 0 ? `of ${group(main.goal)} ${main.unit}${main.what ? " " + main.what : ""}` : `${main.unit}${main.what ? " " + main.what : ""} eaten`, cx, cy + 96, 38, 600, "#a3a3a3", "center");

    // Macros.
    const rows = [
      ["Protein", "protein", num(t.protein_g), g ? num(g.protein_g) : 0],
      ["Carbs", "carbs", num(t.carbs_g), g ? num(g.carbs_g) : 0],
      ["Fat", "fat", num(t.fat_g), g ? num(g.fat_g) : 0],
    ];
    let y = 1010;
    rows.forEach(([label, key, eaten, goal]) => {
      text(ctx, label, 64, y, 38, 700, "#ffffff");
      text(ctx, goal > 0 ? `${group(eaten)} / ${group(goal)} g` : `${group(eaten)} g`, W - 64, y, 38, 700, "#d4d4d4", "right");
      roundRect(ctx, 64, y + 20, W - 128, 24, 12);
      ctx.fillStyle = "#2a2a2a";
      ctx.fill();
      const f = goal > 0 ? Math.min(1, eaten / goal) : 0;
      if (f > 0) {
        roundRect(ctx, 64, y + 20, Math.max(24, (W - 128) * f), 24, 12);
        ctx.fillStyle = COLORS[key];
        ctx.fill();
      }
      y += 94;
    });

    // Footer.
    ctx.fillStyle = "rgba(255,255,255,0.12)";
    ctx.fillRect(64, 1268, W - 128, 2);
    text(ctx, "Tracked with MaxFit Fuel", 64, 1312, 28, 600, "#8a8a8a");
    text(ctx, "maxfit.now", W - 64, 1312, 28, 700, "#d4d4d4", "right");

    return new Promise((resolve, reject) => {
      canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("Couldn't draw the card."))), "image/png");
    });
  }

  window.ShareDay = { render: render, W: W, H: H };
})();
