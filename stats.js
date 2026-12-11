// Anonymous usage counts: how often things are tapped and marked, summed per day. No user or device id, no places, no
// locations, no typed text. Stored in D1 (table "events"). Reading them needs the STATS_KEY secret set in Cloudflare.

const NAME = /^(ping|open|day_new|day_returning|(tap|pin|on|off|note|spot|mark)_[A-Za-z]{1,24})$/;

let ready = false;
async function table(db) {
  if (ready) return;
  await db.prepare("CREATE TABLE IF NOT EXISTS events (day TEXT NOT NULL, name TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (day, name))").run();
  ready = true;
}
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
export const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);

export async function handleStats(request, env, path) {
  if (!env.DB) return json({ error: "no database" }, 503);
  if (path === "/api/event" && request.method === "POST") {
    const text = await request.text();
    if (text.length > 4000) return json({ error: "too much" }, 413);
    let events;
    try { events = JSON.parse(text).events; } catch { return json({ error: "bad data" }, 400); }
    const rows = Object.entries(events || {}).filter(([name, n]) => NAME.test(name) && Number.isInteger(n) && n > 0).slice(0, 60);
    if (!rows.length) return json({ ok: true, counted: 0 });
    await table(env.DB);
    const day = dayOf(Date.now());
    await env.DB.batch(rows.map(([name, n]) =>
      env.DB.prepare("INSERT INTO events (day, name, n) VALUES (?, ?, ?) ON CONFLICT(day, name) DO UPDATE SET n = n + excluded.n").bind(day, name, Math.min(n, 100))));
    return json({ ok: true, counted: rows.length });
  }
  if (path === "/api/stats" && request.method === "GET") {
    // Without the secret the address answers like any unknown page.
    if (!env.STATS_KEY) return json({ error: "STATS_KEY is not set in Cloudflare" }, 404);
    if (request.headers.get("X-Stats-Key") !== env.STATS_KEY) return json({ error: "wrong key" }, 401);
    await table(env.DB);
    const days = Math.min(Math.max(Number(new URL(request.url).searchParams.get("days")) || 30, 1), 365);
    const { results } = await env.DB.prepare("SELECT day, name, n FROM events WHERE day >= ? AND name <> 'ping' ORDER BY day").bind(dayOf(Date.now() - (days - 1) * 864e5)).all();
    return json({ days, rows: results });
  }
  return json({ error: "not found" }, 404);
}
