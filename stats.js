// Anonymous usage counts: how often things are tapped and marked, summed per day. No user or device id, no typed text.
// About places: the country of a visit (from Cloudflare), the areas searched rounded to half a degree (about 50 km, shown
// only once searched AREA_MIN times) and how often a Google place (by its place ID) is opened, favourited, marked visited, hidden or given a service note.
// Stored in D1 (table "events"). Reading them needs the STATS_KEY secret set in Cloudflare.

const NAME = /^(ping|open|day_new|day_returning|(tap|pin|on|off|note|spot|mark)_[A-Za-z]{1,24}|(days|back)_\d{1,2}|did_[A-Za-z]{1,24}|area_-?\d{1,2}(\.5)?_-?\d{1,3}(\.5)?|(opened|faved|visited|hidden|noted)_[A-Za-z0-9_-]{10,200})$/;
const AREA_MIN = 3; // an area searched fewer times than this is not shown, so a lone user can't be picked out as easily

let ready = false;
async function table(db) {
  if (ready) return;
  await db.prepare("CREATE TABLE IF NOT EXISTS events (day TEXT NOT NULL, name TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (day, name))").run();
  ready = true;
}
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
export const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);
// Anonymous author code: 6 characters derived from the Google account number, so the moderator can group one person's
// contributions without seeing who they are.
const authorOf = async (sub) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("author:" + sub)))].slice(0, 3).map((b) => b.toString(16).padStart(2, "0")).join("");
const withAuthor = async (rows) => Promise.all(rows.map(async ({ sub, ...r }) => ({ ...r, author: await authorOf(sub) })));

export async function handleStats(request, env, path) {
  if (!env.DB) return json({ error: "no database" }, 503);
  if (path === "/api/event" && request.method === "POST") {
    const text = await request.text();
    if (text.length > 12000) return json({ error: "too much" }, 413);
    let events;
    try { events = JSON.parse(text).events; } catch { return json({ error: "bad data" }, 400); }
    const rows = Object.entries(events || {}).filter(([name, n]) => NAME.test(name) && Number.isInteger(n) && n > 0).slice(0, 60);
    if (!rows.length) return json({ ok: true, counted: 0 });
    const country = request.cf?.country; // added here from Cloudflare's own lookup, never taken from the app
    if (/^[A-Z]{2}$/.test(country || "") && rows.some(([name]) => name === "open")) rows.push(["country_" + country, 1]);
    await table(env.DB);
    const day = dayOf(Date.now());
    await env.DB.batch(rows.map(([name, n]) =>
      env.DB.prepare("INSERT INTO events (day, name, n) VALUES (?, ?, ?) ON CONFLICT(day, name) DO UPDATE SET n = n + excluded.n").bind(day, name, Math.min(n, 100))));
    return json({ ok: true, counted: rows.length });
  }
  // Moderation: remove a shared spot, or the shared notes of a place, after a report.
  if (path === "/api/stats/remove" && request.method === "POST") {
    if (!env.STATS_KEY || (request.headers.get("X-Stats-Key") || "").trim() !== String(env.STATS_KEY).trim()) return json({ error: "wrong key" }, 401);
    let target = "";
    try { target = String(JSON.parse(await request.text()).target || ""); } catch { /* handled below */ }
    if (!target || target.length > 200) return json({ error: "bad target" }, 400);
    const run = (sql, ...a) => env.DB.prepare(sql).bind(...a).run();
    if (target.startsWith("u:")) { await run("DELETE FROM shared_spots WHERE id = ?", target); await run("INSERT OR REPLACE INTO removed (id, at) VALUES (?, ?)", target, Date.now()); }
    if (target.startsWith("c:")) await run("DELETE FROM shared_comments WHERE id = ?", target); // one reported comment
    else await run("DELETE FROM shared_notes WHERE place = ?", target);
    await run("DELETE FROM reports WHERE target = ?", target);
    return json({ ok: true });
  }
  // Moderation: remove everything one (anonymous) author shared, and block them from sharing again.
  if (path === "/api/stats/remove-author" && request.method === "POST") {
    if (!env.STATS_KEY || (request.headers.get("X-Stats-Key") || "").trim() !== String(env.STATS_KEY).trim()) return json({ error: "wrong key" }, 401);
    let author = "";
    try { author = String(JSON.parse(await request.text()).author || ""); } catch { /* handled below */ }
    if (!/^[0-9a-f]{6}$/.test(author)) return json({ error: "bad author" }, 400);
    const { results } = await env.DB.prepare("SELECT sub FROM shared_spots UNION SELECT sub FROM shared_comments UNION SELECT sub FROM shared_notes").all();
    const subs = [];
    for (const r of results) if (await authorOf(r.sub) === author) subs.push(r.sub);
    if (!subs.length) return json({ error: "author not found" }, 404);
    const now = Date.now();
    for (const sub of subs) {
      const { results: spots } = await env.DB.prepare("SELECT id FROM shared_spots WHERE sub = ?").bind(sub).all();
      await env.DB.batch([
        ...spots.map((sp) => env.DB.prepare("INSERT OR REPLACE INTO removed (id, at) VALUES (?, ?)").bind(sp.id, now)),
        env.DB.prepare("DELETE FROM shared_spots WHERE sub = ?").bind(sub),
        env.DB.prepare("DELETE FROM shared_comments WHERE sub = ?").bind(sub),
        env.DB.prepare("DELETE FROM shared_notes WHERE sub = ?").bind(sub),
        env.DB.prepare("INSERT OR REPLACE INTO removed (id, at) VALUES (?, ?)").bind("author:" + sub, now), // blocked from sharing
      ]);
    }
    return json({ ok: true });
  }
  if (path === "/api/stats" && request.method === "GET") {
    // Without the secret the address answers like any unknown page.
    if (!env.STATS_KEY) return json({ error: "STATS_KEY is not set in Cloudflare" }, 404);
    if ((request.headers.get("X-Stats-Key") || "").trim() !== String(env.STATS_KEY).trim()) return json({ error: "wrong key" }, 401);
    await table(env.DB);
    const days = Math.min(Math.max(Number(new URL(request.url).searchParams.get("days")) || 30, 1), 365);
    const { results } = await env.DB.prepare("SELECT day, name, n FROM events WHERE day >= ? AND name <> 'ping' ORDER BY day").bind(dayOf(Date.now() - (days - 1) * 864e5)).all();
    const areas = {};
    for (const r of results) if (r.name.startsWith("area_")) areas[r.name] = (areas[r.name] || 0) + r.n;
    const rows = results.filter((r) => !r.name.startsWith("area_") || areas[r.name] >= AREA_MIN);
    // Spots and notes people chose to share (already visible to every user of the app); no account numbers.
    const shared = async (sql) => { try { return (await env.DB.prepare(sql).bind().all()).results; } catch { return []; } }; // tables appear with the first account use
    const saved = { accounts: 0, favourites: 0, visitedByHand: 0, visitedAuto: 0 }; // totals only, nothing per account
    for (const r of await shared("SELECT doc FROM docs LIMIT 5000")) {
      try {
        const d = JSON.parse(r.doc), v = Object.values(d.visited || {});
        saved.accounts++;
        saved.favourites += Object.keys(d.favs || {}).length;
        saved.visitedAuto += v.filter((x) => x.auto).length;
        saved.visitedByHand += v.filter((x) => !x.auto).length;
      } catch { /* unreadable copy: skip */ }
    }
    return json({
      days, rows, saved,
      spots: await withAuthor(await shared("SELECT id, kind, name, note, lat, lng, updated, sub FROM shared_spots ORDER BY updated DESC LIMIT 200")),
      recentComments: await withAuthor(await shared("SELECT id, place, text, at, sub FROM shared_comments ORDER BY at DESC LIMIT 200")),
      authors: await withAuthor(await shared("SELECT sub, SUM(s) AS spots, SUM(c) AS comments, SUM(n) AS notes, MAX(at) AS at FROM (SELECT sub, 1 AS s, 0 AS c, 0 AS n, updated AS at FROM shared_spots UNION ALL SELECT sub, 0, 1, 0, at FROM shared_comments UNION ALL SELECT sub, 0, 0, 1, at FROM shared_notes) GROUP BY sub ORDER BY at DESC LIMIT 200")),
      notes: await shared("SELECT key, COUNT(*) AS n, COUNT(DISTINCT place) AS places FROM shared_notes GROUP BY key ORDER BY n DESC"),
      reportedComments: await shared("SELECT id, text FROM shared_comments WHERE id IN (SELECT target FROM reports)"),
      comments: await shared("SELECT COUNT(*) AS n, COUNT(DISTINCT place) AS places FROM shared_comments"),
      reports: await shared("SELECT target, reason, COUNT(*) AS n, MAX(at) AS at FROM reports GROUP BY target, reason ORDER BY at DESC LIMIT 100"),
      notedPlaces: await shared("SELECT place, GROUP_CONCAT(DISTINCT key) AS keys, MAX(at) AS at FROM shared_notes GROUP BY place ORDER BY at DESC LIMIT 100"),
    });
  }
  return json({ error: "not found" }, 404);
}
