/*
 * Coach overview (card/coach-home.html): the first screen of coach mode. What
 * needs Max, who's booked in, his clients, and what they've been doing.
 * Read-only: every action opens the page that already does it. Same staff PIN
 * as the other coach pages (card/people.js). Everything from the sheet goes on
 * the page with textContent.
 */
(function () {
  const $ = (id) => document.getElementById(id);
  const el = People.el;

  document.querySelectorAll("#coachHome [data-icon]").forEach((node) => { node.innerHTML = MaxSvg(node.dataset.icon, 24); });
  $("coachDate").textContent = new Date().toLocaleDateString("en-AU", { timeZone: "Australia/Sydney", weekday: "short", day: "numeric", month: "short" });

  /** One row: an icon, a title with a line under it, and something on the right. A link when there's somewhere to go. */
  function row(icon, title, sub, href, side) {
    const li = el("li");
    const inner = el(href ? "a" : "div", "chome__row");
    if (href) inner.href = href;
    const mark = el("span", "chome__icon");
    mark.innerHTML = MaxSvg(icon, 20);
    const text = el("span", "chome__text");
    text.append(el("b", "", title), el("small", "", sub || ""));
    inner.append(mark, text);
    if (side) inner.appendChild(el("span", "chome__side", side));
    if (href) inner.insertAdjacentHTML("beforeend", MaxSvg("chevron-right", 20));
    li.appendChild(inner);
    return li;
  }

  const quiet = (text) => el("li", "chome__quiet", text);

  function fill(list, rows, empty) {
    list.replaceChildren(...(rows.length ? rows : [quiet(empty)]));
  }

  const clientHref = (p) => (p.isClient ? `clients.html?c=${encodeURIComponent(p.slug)}` : "members.html");

  function sessionsText(p) {
    const parts = [];
    if (Number.isFinite(p.oneOnOne)) parts.push(`${p.oneOnOne} 1-on-1`);
    if (p.duo > 0) parts.push(`${p.duo} duo`);
    if (p.group > 0) parts.push(`${p.group} group`);
    return parts.join(" · ") || "No sessions tracked";
  }

  const outOfSessions = (p) => [p.oneOnOne, p.group, p.duo].some(Number.isFinite) && ![p.oneOnOne, p.group, p.duo].some((n) => n > 0);

  function renderAttention(people) {
    const rows = [];
    // Someone asking to train comes first.
    people.filter((p) => !p.isClient && p.asked).forEach((p) => rows.push(row("send", `${p.name} wants to train with you`, "Tapped Become a member", "members.html")));
    const clients = people.filter((p) => p.isClient);
    clients.filter(outOfSessions).forEach((p) => rows.push(row("triangle-alert", p.name, "No sessions left", clientHref(p))));
    clients.forEach((p) => {
      const since = People.daysSince(p.lastAttended || p.signupDate);
      if (Number.isFinite(since) && since >= People.NUDGE_DAYS) rows.push(row("clock", p.name, "Hasn't trained with you in 30 days", clientHref(p)));
    });
    fill($("attentionList"), rows, "Nothing needs you right now.");
  }

  function renderClients(people) {
    const clients = people.filter((p) => p.isClient);
    fill($("clientsList"), clients.slice(0, 6).map((p) => {
      const last = People.lastActive(p);
      return row("user", p.name, last ? `Active ${People.ago(last).replace(/^T/, "t").replace(/^Y/, "y")}` : "No activity yet", clientHref(p), sessionsText(p));
    }), "No one is marked as a client yet.");
    const others = people.length - clients.length;
    $("membersLink").textContent = `App members (${others})`;
  }

  function bookingWhen(b) {
    const [y, m, d] = b.date.split("-").map(Number);
    const days = -People.daysSince(b.date);
    const day = days === 0 ? "Today" : days === 1 ? "Tomorrow" : new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("en-AU", { timeZone: "UTC", weekday: "short", day: "numeric", month: "short" });
    const [h, min] = b.start.split(":").map(Number);
    return `${day} · ${h % 12 || 12}:${String(min).padStart(2, "0")}${h < 12 ? "am" : "pm"}`;
  }

  async function loadUpcoming(pin) {
    const list = $("upcomingList");
    try {
      const reply = await People.api("coachUpcoming", pin);
      fill(list, (reply.bookings || []).slice(0, 6).map((b) =>
        row("calendar", b.client, [bookingWhen(b), `${b.minutes} min`, b.type === "duo" ? `duo${b.partner ? ` with ${b.partner}` : ""}` : "", b.location].filter(Boolean).join(" · "))
      ), "Nothing booked in the next two weeks.");
    } catch (err) {
      fill(list, [], /unknown action/i.test(err.message) ? "Bookings show here once the new Code.gs is deployed." : "Couldn't load bookings. Reopen to try again.");
    }
  }

  /** The last sessions anyone logged: one row per person per workout per day. */
  async function loadActivity(people) {
    const list = $("activityList");
    try {
      const { rows, col } = await fetchLoggedSets();
      const names = new Map(people.map((p) => [p.slug, p]));
      const sessions = new Map();
      rows.forEach((r) => {
        const slug = String(r[col.client] || "").trim().toLowerCase();
        const date = parseSheetDate(String(r[col.date] || "").trim());
        if (!names.has(slug) || !date) return;
        const workout = (col.workoutName >= 0 ? String(r[col.workoutName] || "").trim() : "") || "Workout";
        const key = `${date}|${slug}|${workout}`;
        const s = sessions.get(key) || { slug, date, workout, sets: 0 };
        s.sets++;
        sessions.set(key, s);
      });
      const recent = Array.from(sessions.values()).sort((a, b) => b.date.localeCompare(a.date)).slice(0, 6);
      fill(list, recent.map((s) => {
        const p = names.get(s.slug);
        return row("dumbbell", p.name, `${s.workout} · ${s.sets} set${s.sets === 1 ? "" : "s"}`, clientHref(p), People.ago(s.date));
      }), "No workouts logged yet.");
    } catch (err) {
      fill(list, [], "Couldn't load recent training. Reopen to try again.");
    }
  }

  People.open($("gate"), $("pageStatus"), (pin, data, again) => {
    $("coachBodyHome").hidden = false;
    renderAttention(data.people);
    renderClients(data.people);
    if (!again) {
      loadUpcoming(pin);
      loadActivity(data.people);
      data.notes.forEach((n) => ($("pageStatus").textContent = n));
    }
  });
})();
