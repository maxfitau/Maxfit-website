/*
 * MaxFit Fuel: the last 3 days of meal photos (2026-12-14).
 *
 * When a meal is logged from a photo, the picture is kept on THIS phone (IndexedDB),
 * tied to the foods it logged, for today and the two days before. Older ones are removed
 * every time Fuel opens. They're never uploaded: a card link isn't a login, so a photo
 * library on the server would be readable by anyone who guessed a link. The only time one
 * leaves the phone is when the person attaches it to a copilot message.
 *
 *   MealPhotos.init(slug) -> Promise<list>   open, prune, load this person's photos
 *   MealPhotos.save({ date, meal, ids, b64 }) -> Promise<photo|null>
 *   MealPhotos.forIds(ids) -> photo | null   a photo for any of these diary entry ids
 *   MealPhotos.take(ids) / restore(record, ids)   delete a log and bring it back (Undo)
 *   MealPhotos.all() -> newest first          [{ id, date, meal, ids, url, taken }]
 *   MealPhotos.b64(photo) -> Promise<string>  base64 JPEG (no data: prefix), for the AI
 *   MealPhotos.KEEP_DAYS                      3 = today and the 2 days before
 *
 * If the browser has no IndexedDB (a private window), photos last until the page closes.
 */
const MealPhotos = (function () {
  "use strict";

  const DB_NAME = "maxfitMealPhotos";
  const STORE = "photos";
  const KEEP_DAYS = 3;

  let db = null;
  let who = "";
  let list = []; // this person's photos, in memory, each with an object URL

  function today() {
    // MacroCore is a top-level const, so it isn't on window: test with typeof. The fallback is Sydney's date too.
    if (typeof MacroCore !== "undefined") return MacroCore.sydneyDate();
    const p = {};
    new Intl.DateTimeFormat("en-AU", { timeZone: "Australia/Sydney", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date()).forEach((x) => (p[x.type] = x.value));
    return `${p.year}-${p.month}-${p.day}`;
  }

  function shiftDate(ymd, n) {
    const [y, m, d] = ymd.split("-").map(Number);
    return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
  }

  /** The oldest diary date still kept: today and the 2 days before. */
  function oldestKept() {
    return shiftDate(today(), -(KEEP_DAYS - 1));
  }

  function openDb() {
    return new Promise((resolve) => {
      try {
        const req = indexedDB.open(DB_NAME, 1);
        req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: "id" });
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
        req.onblocked = () => resolve(null);
      } catch (err) {
        resolve(null);
      }
    });
  }

  function tx(mode, fn) {
    return new Promise((resolve) => {
      if (!db) return resolve(null);
      try {
        const t = db.transaction(STORE, mode);
        const out = fn(t.objectStore(STORE));
        t.oncomplete = () => resolve(out && out.result !== undefined ? out.result : true);
        t.onerror = () => resolve(null);
        t.onabort = () => resolve(null);
      } catch (err) {
        resolve(null);
      }
    });
  }

  function fromB64(b64) {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type: "image/jpeg" });
  }

  function withUrl(rec) {
    return Object.assign({}, rec, { url: URL.createObjectURL(rec.blob) });
  }

  function drop(rec) {
    if (rec && rec.url) URL.revokeObjectURL(rec.url);
  }

  async function init(slug) {
    who = String(slug || "");
    list.forEach(drop);
    list = [];
    if (!db) db = await openDb();
    if (!db) return list;
    const all = await new Promise((resolve) => {
      try {
        const req = db.transaction(STORE, "readonly").objectStore(STORE).getAll();
        req.onsuccess = () => resolve(req.result || []);
        req.onerror = () => resolve([]);
      } catch (err) {
        resolve([]);
      }
    });
    const cutoff = oldestKept();
    const old = all.filter((p) => p.date < cutoff);
    if (old.length) await tx("readwrite", (s) => old.forEach((p) => s.delete(p.id)));
    list = all.filter((p) => p.slug === who && p.date >= cutoff).map(withUrl);
    return list;
  }

  async function save(opts) {
    if (!who || !opts || !opts.b64 || !opts.date || opts.date < oldestKept() || opts.date > today()) return null;
    const rec = {
      id: "p" + Date.now().toString(36) + Math.random().toString(36).slice(2, 7),
      slug: who,
      date: opts.date,
      meal: opts.meal || "",
      ids: (opts.ids || []).map(String),
      taken: Date.now(),
      blob: fromB64(opts.b64),
    };
    await tx("readwrite", (s) => s.put(rec));
    const mine = withUrl(rec);
    list.push(mine);
    return mine;
  }

  function forIds(ids) {
    const want = (ids || []).map(String);
    return list.find((p) => p.ids.some((i) => want.indexOf(i) >= 0)) || null;
  }

  /** A deleted log's photo, taken out (and returned) so Undo can bring it back. */
  async function take(ids) {
    const p = forIds(ids);
    if (!p) return null;
    list = list.filter((x) => x !== p);
    await tx("readwrite", (s) => s.delete(p.id));
    drop(p);
    return { id: p.id, slug: p.slug, date: p.date, meal: p.meal, ids: [], taken: p.taken, blob: p.blob };
  }

  async function restore(rec, ids) {
    if (!rec) return null;
    const back = Object.assign({}, rec, { ids: (ids || []).map(String) });
    await tx("readwrite", (s) => s.put(back));
    const mine = withUrl(back);
    list.push(mine);
    return mine;
  }

  /** Newest first: by day, then the time it was saved. */
  function all() {
    return list.slice().sort((a, b) => (a.date === b.date ? b.taken - a.taken : a.date < b.date ? 1 : -1));
  }

  function b64(photo) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(String(r.result).split(",")[1] || "");
      r.onerror = () => reject(new Error("Couldn't read that photo."));
      r.readAsDataURL(photo.blob);
    });
  }

  return { init: init, save: save, forIds: forIds, take: take, restore: restore, all: all, b64: b64, KEEP_DAYS: KEEP_DAYS, oldestKept: oldestKept };
})();

window.MealPhotos = MealPhotos; // a top-level const isn't a window property, and macros.js checks window.MealPhotos
