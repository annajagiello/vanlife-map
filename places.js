// /api/places/geo: coordinates for Google place IDs, shared by all users.
//
// The app searches Google with "IDs only" requests (free, no limit) and asks here for the coordinates of the places found.
// Google's terms allow keeping place IDs indefinitely and their latitude/longitude for at most 30 days, and nothing else
// (no names, addresses or types), so that is all this table holds. A place not known yet (or older than 30 days) is looked
// up once with a Place Details Essentials request ("location" only) using the server-only key PLACES_SERVER_KEY.
// Essentials lookups are free up to 10,000 a month: DAILY_CAP keeps the server below that, so this never costs money;
// places over the cap are simply left out until the next day.

const KEEP_MS = 30 * 24 * 60 * 60 * 1000; // Google: lat/lng may be cached for up to 30 consecutive days
const DAILY_CAP = 320;                     // 320 x 31 days < 10,000 free Essentials requests a month
const PER_CALL = 40;                       // lookups per request (Workers allow 50 outgoing requests per call)
const ID_RE = /^[A-Za-z0-9_-]{10,300}$/;

let ready = false;
async function setup(db) {
  if (ready) return;
  await db.batch([
    db.prepare("CREATE TABLE IF NOT EXISTS place_geo (id TEXT PRIMARY KEY, lat REAL NOT NULL, lng REAL NOT NULL, at INTEGER NOT NULL)"),
    db.prepare("CREATE TABLE IF NOT EXISTS place_lookups (day TEXT PRIMARY KEY, n INTEGER NOT NULL)"),
  ]);
  ready = true;
}

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });

export async function handlePlaces(request, env) {
  if (request.method !== "POST") return json({ error: "POST only" }, 405);
  const db = env.DB;
  await setup(db);
  let ids;
  try { ids = (await request.json()).ids; } catch { return json({ error: "bad request" }, 400); }
  if (!Array.isArray(ids)) return json({ error: "ids missing" }, 400);
  ids = [...new Set(ids.filter((id) => typeof id === "string" && ID_RE.test(id)))].slice(0, 400);
  if (!ids.length) return json({ geo: {} });

  const now = Date.now(), fresh = now - KEEP_MS;
  const geo = {};
  for (let i = 0; i < ids.length; i += 90) { // D1 allows 100 bound values per query
    const part = ids.slice(i, i + 90);
    const { results } = await db.prepare("SELECT id, lat, lng, at FROM place_geo WHERE at > ? AND id IN (" + part.map(() => "?").join(",") + ")").bind(fresh, ...part).all();
    for (const r of results) geo[r.id] = [r.lat, r.lng, r.at]; // "at": the app keeps them only until 30 days after this
  }

  let missing = ids.filter((id) => !geo[id]);
  let left = 0;
  if (missing.length && env.PLACES_SERVER_KEY) {
    const day = new Date(now).toISOString().slice(0, 10);
    const used = (await db.prepare("SELECT n FROM place_lookups WHERE day = ?").bind(day).first())?.n || 0;
    const todo = missing.slice(0, Math.max(0, Math.min(PER_CALL, DAILY_CAP - used)));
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
    missing = ids.filter((id) => !geo[id]);
    left = missing.length; // still unknown: over this call's or today's limit (the app asks again later)
  }
  // Now and then, delete coordinates older than 30 days, as the terms require.
  if (Math.random() < 0.02) await db.prepare("DELETE FROM place_geo WHERE at <= ?").bind(fresh).run();
  return json({ geo, left });
}
