// Accounts: "Sign in with Google" + each user's saved places in Cloudflare D1 (binding DB).
// The app sends Google's ID token once; it is checked here (signature, audience, expiry) and swapped for our own session
// token, which the app keeps and sends as "Authorization: Bearer ...". Only Google's account number (sub) is stored,
// never the email or name. Tables are created on first use.

export const CLIENT_ID = "988770051891-dr9ava1do6jdn13j4tfeodltpj46dst0.apps.googleusercontent.com";
const SESSION_DAYS = 180;
const SPOT_KINDS = ["parking", "camperpark", "rv", "camping", "reststop", "toilet", "water", "dump", "laundry", "supermarket", "mine"];
const NOTE_KEYS = ["shower", "toilet", "bins", "water", "greywater", "laundry", "power", "blackwater", "narrow", "hairpins", "unpaved", "limit"];
const MAX_DOC = 300 * 1024; // bytes of saved places per user
const ALLOWED_ORIGINS = ["https://vanlife-map.annajagiello.workers.dev", "http://localhost:8000", "http://localhost"];

let tablesReady = false;
async function ensureTables(db) {
  if (tablesReady) return;
  await db.batch([
    db.prepare("CREATE TABLE IF NOT EXISTS users (sub TEXT PRIMARY KEY, created INTEGER NOT NULL)"),
    db.prepare("CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, sub TEXT NOT NULL, expires INTEGER NOT NULL)"),
    db.prepare("CREATE TABLE IF NOT EXISTS docs (sub TEXT PRIMARY KEY, doc TEXT NOT NULL, updated INTEGER NOT NULL)"),
    // Shared with all users: spots people added, and their notes (shower, water, access…) on any place, one row per person.
    db.prepare("CREATE TABLE IF NOT EXISTS shared_spots (id TEXT PRIMARY KEY, sub TEXT NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL, note TEXT, lat REAL NOT NULL, lng REAL NOT NULL, created INTEGER NOT NULL, updated INTEGER NOT NULL)"),
    db.prepare("CREATE INDEX IF NOT EXISTS shared_spots_pos ON shared_spots (lat, lng)"),
    // Free-text comments on any place (Google places, shared spots, own spots), one row per comment.
    db.prepare("CREATE TABLE IF NOT EXISTS shared_comments (id TEXT PRIMARY KEY, place TEXT NOT NULL, sub TEXT NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL)"),
    db.prepare("CREATE INDEX IF NOT EXISTS shared_comments_place ON shared_comments (place, at)"),
    db.prepare("CREATE TABLE IF NOT EXISTS shared_notes (place TEXT NOT NULL, sub TEXT NOT NULL, key TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (place, sub, key))"),
    // Reports on shared content (no account stored), and spots the moderator removed so they can't be uploaded again.
    db.prepare("CREATE TABLE IF NOT EXISTS reports (target TEXT NOT NULL, reason TEXT NOT NULL, at INTEGER NOT NULL)"),
    db.prepare("CREATE TABLE IF NOT EXISTS removed (id TEXT PRIMARY KEY, at INTEGER NOT NULL)"),
  ]);
  tablesReady = true;
}

function cors(request) {
  const origin = request.headers.get("Origin");
  return ALLOWED_ORIGINS.includes(origin)
    ? { "Access-Control-Allow-Origin": origin, "Access-Control-Allow-Headers": "Authorization, Content-Type", "Access-Control-Allow-Methods": "GET, PUT, POST, DELETE", Vary: "Origin" }
    : {};
}
const json = (request, body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...cors(request) } });

const b64url = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const fromB64url = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));
async function sha256(text) { return b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))); }

// Google's signing keys, kept for an hour.
let jwks = null, jwksAt = 0;
async function googleKey(kid) {
  if (!jwks || Date.now() - jwksAt > 3600 * 1000 || !jwks.find((k) => k.kid === kid)) {
    const r = await fetch("https://www.googleapis.com/oauth2/v3/certs");
    jwks = (await r.json()).keys; jwksAt = Date.now();
  }
  const jwk = jwks.find((k) => k.kid === kid);
  return jwk && crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
}
async function verifyIdToken(token) {
  const parts = String(token || "").split(".");
  if (parts.length !== 3) return null;
  const header = JSON.parse(new TextDecoder().decode(fromB64url(parts[0])));
  const claims = JSON.parse(new TextDecoder().decode(fromB64url(parts[1])));
  if (header.alg !== "RS256") return null;
  const key = await googleKey(header.kid);
  if (!key) return null;
  const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, fromB64url(parts[2]), new TextEncoder().encode(parts[0] + "." + parts[1]));
  if (!ok) return null;
  if (claims.aud !== CLIENT_ID) return null;
  if (!["accounts.google.com", "https://accounts.google.com"].includes(claims.iss)) return null;
  if (!(claims.exp * 1000 > Date.now()) || !claims.sub) return null;
  return claims;
}

async function sessionSub(request, db) {
  const m = /^Bearer (.+)$/.exec(request.headers.get("Authorization") || "");
  if (!m) return null;
  const row = await db.prepare("SELECT sub, expires FROM sessions WHERE token_hash = ?").bind(await sha256(m[1])).first();
  return row && row.expires > Date.now() ? row.sub : null;
}

export async function handleAccount(request, env, path) {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(request) });
  if (!env.DB) return json(request, { error: "accounts are not set up yet" }, 503);
  const db = env.DB;
  await ensureTables(db);

  if (path === "/api/login" && request.method === "POST") {
    const { credential } = await request.json().catch(() => ({}));
    const claims = await verifyIdToken(credential).catch(() => null);
    if (!claims) return json(request, { error: "sign-in could not be verified" }, 401);
    const token = b64url(crypto.getRandomValues(new Uint8Array(32)));
    await db.batch([
      db.prepare("INSERT OR IGNORE INTO users (sub, created) VALUES (?, ?)").bind(claims.sub, Date.now()),
      db.prepare("INSERT INTO sessions (token_hash, sub, expires) VALUES (?, ?, ?)").bind(await sha256(token), claims.sub, Date.now() + SESSION_DAYS * 864e5),
    ]);
    // The first name is only sent back for the "Signed in as …" line; it is not stored.
    return json(request, { session: token, name: claims.given_name || claims.name || "" });
  }

  // Reading shared spots and note counts needs no account.
  if (path === "/api/community/spots" && request.method === "GET") {
    const q = new URL(request.url).searchParams, [s0, w0, n0, e0] = ["s", "w", "n", "e"].map((k) => Number(q.get(k)));
    if (![s0, w0, n0, e0].every(Number.isFinite) || n0 - s0 > 3 || e0 - w0 > 3) return json(request, { error: "area too large" }, 400);
    const me = await sessionSub(request, db);
    const { results } = await db.prepare("SELECT id, kind, name, note, lat, lng, created, updated, sub FROM shared_spots WHERE lat BETWEEN ? AND ? AND lng BETWEEN ? AND ? LIMIT 1000").bind(s0, n0, w0, e0).all();
    return json(request, { spots: results.map(({ sub: owner, ...r }) => ({ ...r, mine: owner === me })) });
  }
  if (path === "/api/community/notes" && request.method === "POST") {
    const { ids } = await request.json().catch(() => ({}));
    if (!Array.isArray(ids) || !ids.length) return json(request, { notes: {} });
    const list = ids.filter((x) => typeof x === "string" && x.length <= 200).slice(0, 300);
    const { results } = await db.prepare("SELECT place, key, COUNT(*) AS n FROM shared_notes WHERE place IN (" + list.map(() => "?").join(",") + ") GROUP BY place, key").bind(...list).all();
    const notes = {};
    for (const r of results) (notes[r.place] ||= {})[r.key] = r.n;
    return json(request, { notes });
  }

  if (path === "/api/community/comments" && request.method === "POST") { // a place's comments, newest first; readable without an account
    const { place } = await request.json().catch(() => ({}));
    if (typeof place !== "string" || !place || place.length > 200) return json(request, { comments: [] });
    const me = await sessionSub(request, db);
    const { results } = await db.prepare("SELECT id, text, at, sub FROM shared_comments WHERE place = ? ORDER BY at DESC LIMIT 50").bind(place).all();
    return json(request, { comments: results.map(({ sub: owner, ...r }) => ({ ...r, mine: owner === me })) });
  }

  if (path === "/api/community/report" && request.method === "POST") { // anyone can report, signed in or not
    const b = await request.json().catch(() => ({}));
    const target = String(b.target || ""), reason = String(b.reason || "");
    if (!target || target.length > 200 || !["wrong", "offensive", "not_real"].includes(reason)) return json(request, { error: "bad report" }, 400);
    const { n } = await db.prepare("SELECT COUNT(*) AS n FROM reports WHERE at > ?").bind(Date.now() - 864e5).first();
    if (n >= 200) return json(request, { error: "too many reports today" }, 429);
    await db.prepare("INSERT INTO reports (target, reason, at) VALUES (?, ?, ?)").bind(target, reason, Date.now()).run();
    return json(request, { ok: true });
  }

  const sub = await sessionSub(request, db);
  if (!sub) return json(request, { error: "not signed in" }, 401);

  if (path.startsWith("/api/community/") && request.method === "PUT" && await db.prepare("SELECT id FROM removed WHERE id = ?").bind("author:" + sub).first())
    return json(request, { error: "sharing is turned off for this account after reports" }, 403);

  if (path === "/api/community/mine" && request.method === "GET") { // all spots this account shared (to restore them on a device)
    const { results } = await db.prepare("SELECT id, kind, name, note, lat, lng, created, updated FROM shared_spots WHERE sub = ? LIMIT 2000").bind(sub).all();
    return json(request, { spots: results });
  }
  if (path === "/api/community/spot" && request.method === "PUT") {
    const b = await request.json().catch(() => ({}));
    const id = String(b.id || ""), lat = Number(b.lat), lng = Number(b.lng);
    if (!/^u:[\w-]{8,60}$/.test(id) || !SPOT_KINDS.includes(b.kind) || !Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return json(request, { error: "bad spot" }, 400);
    const name = String(b.name || "").slice(0, 80) || "Spot", note = String(b.note || "").slice(0, 500);
    if (await db.prepare("SELECT id FROM removed WHERE id = ?").bind(id).first()) return json(request, { error: "this spot was removed after a report" }, 403);
    const old = await db.prepare("SELECT sub FROM shared_spots WHERE id = ?").bind(id).first();
    if (old && old.sub !== sub) return json(request, { error: "only the person who added a spot can change it" }, 403);
    if (!old) {
      const { n } = await db.prepare("SELECT COUNT(*) AS n FROM shared_spots WHERE sub = ? AND created > ?").bind(sub, Date.now() - 864e5).first();
      if (n >= 50) return json(request, { error: "daily limit of 50 new spots reached" }, 429);
    }
    await db.prepare("INSERT INTO shared_spots (id, sub, kind, name, note, lat, lng, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET kind = excluded.kind, name = excluded.name, note = excluded.note, lat = excluded.lat, lng = excluded.lng, updated = excluded.updated")
      .bind(id, sub, b.kind, name, note, lat, lng, Date.now(), Date.now()).run();
    return json(request, { ok: true });
  }
  if (path === "/api/community/spot" && request.method === "DELETE") {
    const id = new URL(request.url).searchParams.get("id") || "";
    await db.prepare("DELETE FROM shared_spots WHERE id = ? AND sub = ?").bind(id, sub).run();
    return json(request, { ok: true });
  }
  if (path === "/api/community/note" && request.method === "PUT") {
    const b = await request.json().catch(() => ({}));
    const place = String(b.place || "");
    if (!place || place.length > 200 || !NOTE_KEYS.includes(b.key)) return json(request, { error: "bad note" }, 400);
    if (b.on) {
      const { n } = await db.prepare("SELECT COUNT(*) AS n FROM shared_notes WHERE sub = ? AND at > ?").bind(sub, Date.now() - 864e5).first();
      if (n >= 300) return json(request, { error: "daily limit of 300 notes reached" }, 429);
      await db.prepare("INSERT OR REPLACE INTO shared_notes (place, sub, key, at) VALUES (?, ?, ?, ?)").bind(place, sub, b.key, Date.now()).run();
    } else await db.prepare("DELETE FROM shared_notes WHERE place = ? AND sub = ? AND key = ?").bind(place, sub, b.key).run();
    return json(request, { ok: true });
  }

  if (path === "/api/community/comment" && request.method === "PUT") {
    const b = await request.json().catch(() => ({}));
    const place = String(b.place || ""), text = String(b.text || "").trim().slice(0, 500);
    if (!place || place.length > 200 || !text) return json(request, { error: "bad comment" }, 400);
    const { n } = await db.prepare("SELECT COUNT(*) AS n FROM shared_comments WHERE sub = ? AND at > ?").bind(sub, Date.now() - 864e5).first();
    if (n >= 30) return json(request, { error: "daily limit of 30 comments reached" }, 429);
    const id = "c:" + crypto.randomUUID();
    await db.prepare("INSERT INTO shared_comments (id, place, sub, text, at) VALUES (?, ?, ?, ?, ?)").bind(id, place, sub, text, Date.now()).run();
    return json(request, { ok: true, id });
  }
  if (path === "/api/community/comment" && request.method === "DELETE") { // only your own
    const id = new URL(request.url).searchParams.get("id") || "";
    await db.prepare("DELETE FROM shared_comments WHERE id = ? AND sub = ?").bind(id, sub).run();
    return json(request, { ok: true });
  }

  if (path === "/api/data" && request.method === "GET") {
    const row = await db.prepare("SELECT doc, updated FROM docs WHERE sub = ?").bind(sub).first();
    return json(request, row ? { doc: JSON.parse(row.doc), updated: row.updated } : { doc: null, updated: 0 });
  }
  if (path === "/api/data" && request.method === "PUT") {
    const text = await request.text();
    if (text.length > MAX_DOC) return json(request, { error: "too much data" }, 413);
    let body;
    try { body = JSON.parse(text); } catch { return json(request, { error: "bad data" }, 400); }
    const updated = Number(body.updated) || Date.now();
    await db.prepare("INSERT INTO docs (sub, doc, updated) VALUES (?, ?, ?) ON CONFLICT(sub) DO UPDATE SET doc = excluded.doc, updated = excluded.updated")
      .bind(sub, JSON.stringify(body.doc ?? {}), updated).run();
    return json(request, { ok: true, updated });
  }
  if (path === "/api/logout" && request.method === "POST") {
    const m = /^Bearer (.+)$/.exec(request.headers.get("Authorization") || "");
    await db.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(await sha256(m[1])).run();
    return json(request, { ok: true });
  }
  if (path === "/api/account" && request.method === "DELETE") {
    await db.batch([
      db.prepare("DELETE FROM docs WHERE sub = ?").bind(sub),
      db.prepare("DELETE FROM shared_spots WHERE sub = ?").bind(sub), // deleting the account removes what you shared too
      db.prepare("DELETE FROM shared_notes WHERE sub = ?").bind(sub),
      db.prepare("DELETE FROM shared_comments WHERE sub = ?").bind(sub),
      db.prepare("DELETE FROM sessions WHERE sub = ?").bind(sub),
      db.prepare("DELETE FROM users WHERE sub = ?").bind(sub),
    ]);
    return json(request, { ok: true });
  }
  return json(request, { error: "not found" }, 404);
}
