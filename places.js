// /api/places/geo: coordinates for Google place IDs, shared by all users.
//
// The app searches Google with "IDs only" requests (free, no limit) and asks here for the coordinates of the places found.
// Google's terms allow keeping place IDs indefinitely and their latitude/longitude for at most 30 days, and nothing else
// (no names, addresses or types), so that is all this table holds. A place not known yet (or older than 30 days) is looked
// up once with a Place Details Essentials request ("location" only) using the server-only key PLACES_SERVER_KEY.
// Essentials lookups are free up to 10,000 a month: the server keeps below MONTH_CAP, so this never costs money. Each day
// may use an even share of what is left this month (quiet days leave more for later ones); places over the day's limit are
// simply left out until the next day.

const KEEP_MS = 30 * 24 * 60 * 60 * 1000; // Google: lat/lng may be cached for up to 30 consecutive days
const MONTH_CAP = 9500;                    // below the 10,000 free Essentials requests a month
// Layers share the day's limit by priority, so many-per-town layers (cafés) can't use up what toilets and spots need:
// 0 = spots and public toilets (the whole limit), 1 = supermarkets, laundromats, malls (75%), 2 = cafés and bars (45%).
const PRIO_SHARE = [1, 0.75, 0.45];
const PER_CALL = 40;                       // lookups per request (Workers allow 50 outgoing requests per call)
const ID_RE = /^[A-Za-z0-9_-]{10,300}$/;
// Car-park search results that are no use for a van (the free search returns no names, so they are found when a card is
// opened): motorbike or residents-only parking, bus stops, markets, garages. Only their place IDs are kept (allowed for good);
// the app leaves them out of car-park results for everyone. Keep in step with NOT_VAN_PARKING in index.html.
export const NOT_VAN_PARKING = /\bmoto|motocicl|resident|\bhotel\b|pluripiano|multipiano|shuttle|excursion|\btours?\b|erogatore|terminal|バス|\bbus\b|fermata|mercato|garage|autorimessa|autosilo|\bsilo\b|underground|multi.?stor|tiefgarage|parkhaus|sotterrane|interrat|couvert|covered|coperto|\bcoperta\b/i;
// Car-park results (from the "transportation service" search about a quarter are no use, see index.html SEARCHES) have
// their name checked once, before anyone sees them: a Place Details Pro request ("displayName"), free up to 5,000 a month. PRO_MONTH
// keeps below that, spread over the days left like the Essentials budget; what is over today's share shows unchecked.
// Checked IDs are kept (good ones in place_checked, bad ones in place_junk); names are not.
const PRO_MONTH = 4500;
const CHECKED_SINCE = 1798734280785; // good-name checks before this (an older NOT_VAN_PARKING) are made again
const JUNK_CHECKS_PER_DAY = 200; // each report is checked once with a Place Details Pro request (5,000 free a month)

let ready = false;
async function setup(db) {
  if (ready) return;
  await db.batch([
    db.prepare("CREATE TABLE IF NOT EXISTS place_geo (id TEXT PRIMARY KEY, lat REAL NOT NULL, lng REAL NOT NULL, at INTEGER NOT NULL)"),
    db.prepare("CREATE TABLE IF NOT EXISTS place_lookups (day TEXT PRIMARY KEY, n INTEGER NOT NULL)"),
    db.prepare("CREATE TABLE IF NOT EXISTS place_junk (id TEXT PRIMARY KEY, at INTEGER NOT NULL)"),
    db.prepare("CREATE TABLE IF NOT EXISTS place_checked (id TEXT PRIMARY KEY, at INTEGER NOT NULL)"),
  ]);
  ready = true;
}

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });

export async function handlePlaces(request, env, path) {
  if (request.method !== "POST") return json({ error: "POST only" }, 405);
  const db = env.DB;
  await setup(db);
  if (path === "/api/places/junk") return reportJunk(request, env, db);
  let ids, prio, check, verify;
  try { ({ ids, prio, check, verify } = await request.json()); } catch { return json({ error: "bad request" }, 400); }
  if (!Array.isArray(ids)) return json({ error: "ids missing" }, 400);
  ids = [...new Set(ids.filter((id) => typeof id === "string" && ID_RE.test(id)))].slice(0, 400);
  // check: IDs whose coordinates the app already has; only asked whether they are on the junk list.
  check = Array.isArray(check) ? [...new Set(check.filter((id) => typeof id === "string" && ID_RE.test(id)))].slice(0, 400) : [];
  if (!ids.length && !check.length) return json({ geo: {} });
  // verify: IDs (among ids and check) whose name is to be checked once (car parks from the transportation-service search).
  const asked = new Set([...ids, ...check]);
  verify = Array.isArray(verify) ? [...new Set(verify)].filter((id) => asked.has(id)) : [];

  const now = Date.now(), fresh = now - KEEP_MS;
  const geo = {}, junk = [];
  for (let i = 0; i < check.length; i += 90) {
    const part = check.slice(i, i + 90);
    const bad = await db.prepare("SELECT id FROM place_junk WHERE id IN (" + part.map(() => "?").join(",") + ")").bind(...part).all();
    for (const r of bad.results) junk.push(r.id);
  }
  for (let i = 0; i < ids.length; i += 90) { // D1 allows 100 bound values per query
    const part = ids.slice(i, i + 90);
    const { results } = await db.prepare("SELECT id, lat, lng, at FROM place_geo WHERE at > ? AND id IN (" + part.map(() => "?").join(",") + ")").bind(fresh, ...part).all();
    for (const r of results) geo[r.id] = [r.lat, r.lng, r.at]; // "at": the app keeps them only until 30 days after this
    const bad = await db.prepare("SELECT id FROM place_junk WHERE id IN (" + part.map(() => "?").join(",") + ")").bind(...part).all();
    for (const r of bad.results) junk.push(r.id);
  }

  let missing = ids.filter((id) => !geo[id]);
  let left, used = 0, cap = 0, known = new Set();
  if (missing.length && env.PLACES_SERVER_KEY) {
    const day = new Date(now).toISOString().slice(0, 10);
    used = (await db.prepare("SELECT n FROM place_lookups WHERE day = ?").bind(day).first())?.n || 0;
    const before = (await db.prepare("SELECT COALESCE(SUM(n), 0) AS n FROM place_lookups WHERE day >= ? AND day < ?").bind(day.slice(0, 8) + "01", day).first())?.n || 0;
    const d = new Date(now), daysLeft = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate() - d.getUTCDate() + 1;
    cap = Math.floor(Math.max(0, MONTH_CAP - before) / daysLeft * (PRIO_SHARE[prio] ?? 1)); // today's limit for this priority
    const todo = missing.slice(0, Math.max(0, Math.min(PER_CALL, cap - used)));
    used += todo.length;
    if (todo.length) {
      await db.prepare("INSERT INTO place_lookups (day, n) VALUES (?, ?) ON CONFLICT(day) DO UPDATE SET n = n + excluded.n").bind(day, todo.length).run();
      const found = await Promise.all(todo.map(async (id) => {
        try {
          const r = await fetch("https://places.googleapis.com/v1/places/" + id, { headers: { "X-Goog-Api-Key": env.PLACES_SERVER_KEY, "X-Goog-FieldMask": "location" } });
          if (!r.ok) return null;
          const loc = (await r.json()).location;
          return loc && Number.isFinite(loc.latitude) && Number.isFinite(loc.longitude) ? [id, loc.latitude, loc.longitude] : null;
        } catch { return null; }
      }));
      const rows = found.filter(Boolean);
      if (rows.length) await db.batch(rows.map(([id, lat, lng]) => db.prepare("INSERT INTO place_geo (id, lat, lng, at) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET lat = excluded.lat, lng = excluded.lng, at = excluded.at").bind(id, lat, lng, now)));
      for (const [id, lat, lng] of rows) geo[id] = [lat, lng, now];
    }
  }
  // Name checks: those not checked yet, within this call's remaining outgoing requests and today's Pro share.
  junk.forEach((id) => known.add(id));
  if (verify.length && env.PLACES_SERVER_KEY) {
    for (let i = 0; i < verify.length; i += 90) {
      const part = verify.slice(i, i + 90);
      const { results } = await db.prepare("SELECT id FROM place_checked WHERE at >= ? AND id IN (" + part.map(() => "?").join(",") + ")").bind(CHECKED_SINCE, ...part).all();
      for (const r of results) known.add(r.id);
    }
    const unchecked = verify.filter((id) => !known.has(id));
    if (unchecked.length) {
      const day = "pro:" + new Date(now).toISOString().slice(0, 10);
      const proUsed = (await db.prepare("SELECT n FROM place_lookups WHERE day = ?").bind(day).first())?.n || 0;
      const proBefore = (await db.prepare("SELECT COALESCE(SUM(n), 0) AS n FROM place_lookups WHERE day >= ? AND day < ?").bind(day.slice(0, 12) + "01", day).first())?.n || 0;
      const d = new Date(now), daysLeft = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate() - d.getUTCDate() + 1;
      const proCap = Math.floor(Math.max(0, PRO_MONTH - proBefore) / daysLeft);
      const spent = missing.length ? Math.min(PER_CALL, missing.length) : 0; // location lookups made above in this call (at most)
      const todo = unchecked.slice(0, Math.max(0, Math.min(45 - spent, proCap - proUsed)));
      if (todo.length) {
        await db.prepare("INSERT INTO place_lookups (day, n) VALUES (?, ?) ON CONFLICT(day) DO UPDATE SET n = n + excluded.n").bind(day, todo.length).run();
        const names = await Promise.all(todo.map(async (id) => {
          try {
            const r = await fetch("https://places.googleapis.com/v1/places/" + id, { headers: { "X-Goog-Api-Key": env.PLACES_SERVER_KEY, "X-Goog-FieldMask": "displayName" } });
            return r.ok ? [id, (await r.json()).displayName?.text || ""] : null;
          } catch { return null; }
        }));
        const done = names.filter(Boolean); // the names are only tested here, never stored
        const bad = done.filter(([, n]) => NOT_VAN_PARKING.test(n)).map(([id]) => id), good = done.filter(([, n]) => !NOT_VAN_PARKING.test(n)).map(([id]) => id);
        const stmts = bad.map((id) => db.prepare("INSERT OR IGNORE INTO place_junk (id, at) VALUES (?, ?)").bind(id, now))
          .concat(good.map((id) => db.prepare("INSERT INTO place_checked (id, at) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET at = excluded.at").bind(id, now)));
        if (stmts.length) await db.batch(stmts);
        junk.push(...bad);
        bad.concat(good).forEach((id) => known.add(id));
      }
    }
  }
  const unverified = verify.filter((id) => !known.has(id)).length; // over this call's or today's share: checked on a later call
  left = ids.filter((id) => !geo[id]).length; // still unknown: no key, or over this call's or today's limit (the app asks again later)
  // Now and then, delete coordinates older than 30 days, as the terms require.
  if (Math.random() < 0.02) await db.prepare("DELETE FROM place_geo WHERE at <= ?").bind(fresh).run();
  return json({ geo, left, full: left > 0 && used >= cap, junk, unverified }); // full: this priority's share of today's lookups is used
}

// POST /api/places/junk {id}: the app saw a car-park result whose name says it is no use for a van. The server checks the
// name itself (so nobody can hide good places), then keeps only the ID.
async function reportJunk(request, env, db) {
  let id;
  try { ({ id } = await request.json()); } catch { return json({ error: "bad request" }, 400); }
  if (typeof id !== "string" || !ID_RE.test(id)) return json({ error: "bad id" }, 400);
  if (await db.prepare("SELECT id FROM place_junk WHERE id = ?").bind(id).first()) return json({ junk: true });
  if (!env.PLACES_SERVER_KEY) return json({ junk: false });
  const day = "junk:" + new Date().toISOString().slice(0, 10);
  const used = (await db.prepare("SELECT n FROM place_lookups WHERE day = ?").bind(day).first())?.n || 0;
  if (used >= JUNK_CHECKS_PER_DAY) return json({ junk: false, later: true });
  await db.prepare("INSERT INTO place_lookups (day, n) VALUES (?, 1) ON CONFLICT(day) DO UPDATE SET n = n + 1").bind(day).run();
  const r = await fetch("https://places.googleapis.com/v1/places/" + id, { headers: { "X-Goog-Api-Key": env.PLACES_SERVER_KEY, "X-Goog-FieldMask": "displayName" } }).catch(() => null);
  const name = r && r.ok ? (await r.json()).displayName?.text || "" : "";
  if (!NOT_VAN_PARKING.test(name)) return json({ junk: false }); // the name is not kept
  await db.prepare("INSERT OR IGNORE INTO place_junk (id, at) VALUES (?, ?)").bind(id, Date.now()).run();
  return json({ junk: true });
}
