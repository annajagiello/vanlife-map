// Cloudflare Worker: serves the app's files, the account API (account.js) and /api/weather, which asks MET Norway's Locationforecast
// on the app's behalf. MET's terms ask for an identifying User-Agent with a contact and for results to be reused
// (at least 3 hours outside the Nordics), so responses are kept in memory here and marked cacheable for the browser.
// Note: caches.default does nothing on *.workers.dev addresses, so the in-memory cache is what helps until a custom domain.

import { handleAccount } from "./account.js";
import { handleStats } from "./stats.js";
import { handlePlaces } from "./places.js";

const UA = "vanlife-map/1.0 github.com/annajagiello/vanlife-map";
const KEEP_MS = 3 * 60 * 60 * 1000;
const ASSET_LINKS = [{
  relation: ["delegate_permission/common.handle_all_urls"],
  target: {
    namespace: "android_app",
    package_name: "app.vanlifemap",
    sha256_cert_fingerprints: [
      "6B:DB:07:AA:E7:DF:40:71:3C:3C:30:C9:18:CB:3C:17:9D:42:09:F6:1D:50:85:55:61:C0:BF:63:BC:5C:FF:7E", // upload key (PWABuilder, 15-12-2026)
      "9B:34:38:96:89:CC:D0:04:03:16:D0:EA:E8:1D:08:70:7F:60:2E:FF:3E:EA:39:9D:2E:A4:2B:32:A7:38:FF:5F", // Play App Signing key, from Play Console's own assetlinks snippet (what users install)
      "DB:38:FC:00:DE:70:1F:B6:D0:A2:E6:51:5D:A7:1C:F0:DC:51:97:9B:C5:71:6F:60:CC:8B:B0:CA:2D:B2:5A:C1", // Play App Signing, post-quantum key (beta)
      "EE:60:8C:70:D5:17:B9:8C:C3:61:96:F6:70:B6:5B:B0:2C:A0:89:C8:4B:0D:03:A5:16:F6:98:AA:67:51:70:52", // copied 16-12-2026 from the App signing page; kept in case it is in use
    ],
  },
}];
const memory = new Map(); // "lat|lon|alt" -> { at, body }, per Worker instance

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/api/weather") return weather(url, ctx);
    if (url.pathname === "/api/places/geo" || url.pathname === "/api/places/junk") return handlePlaces(request, env, url.pathname);
    if (url.pathname === "/api/event" || url.pathname === "/api/stats" || url.pathname === "/api/stats/remove" || url.pathname === "/api/stats/remove-author") return handleStats(request, env, url.pathname);
    // The app's built-in Google Maps key comes from the MAPS_KEY secret in Cloudflare, so it is not in the public repo.
    // It is still visible to anyone using the app (maps keys always are); its website restriction and quotas protect it.
    // Digital Asset Links: tells Android that the Play app app.vanlifemap belongs to this site, so it opens full-screen
    // without an address bar. Fingerprints are public: the upload key from PWABuilder and Google's Play App Signing key.
    if (url.pathname === "/.well-known/assetlinks.json") return reply(ASSET_LINKS, 200, { "Cache-Control": "max-age=3600" });
    if (url.pathname === "/api/config") return reply({ mapsKey: env.MAPS_KEY || "" }, 200, { "Cache-Control": "no-store" });
    if (["/api/login", "/api/data", "/api/logout", "/api/account"].includes(url.pathname) || url.pathname.startsWith("/api/community/")) return handleAccount(request, env, url.pathname);
    return env.ASSETS.fetch(request);
  },
};

function reply(body, status = 200, extra = {}) {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Access-Control-Allow-Origin": "*", ...extra },
  });
}

async function weather(url, ctx) {
  const lat = Number(url.searchParams.get("lat")), lon = Number(url.searchParams.get("lon"));
  const altRaw = url.searchParams.get("alt");
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return reply({ error: "bad coordinates" }, 400);
  // Two decimals (about 1 km) so nearby requests share one MET call; MET allows at most four.
  const la = lat.toFixed(2), lo = lon.toFixed(2);
  const alt = altRaw !== null && altRaw !== "" && Number.isFinite(Number(altRaw)) ? String(Math.round(Number(altRaw))) : "";
  const key = la + "|" + lo + "|" + alt;
  const cacheHeaders = { "Cache-Control": "public, max-age=10800" };

  const hit = memory.get(key);
  if (hit && Date.now() - hit.at < KEEP_MS) return reply(hit.body, 200, cacheHeaders);
  const cacheKey = new Request("https://vanlife-map.cache/weather?" + key);
  const cached = await caches.default.match(cacheKey); // works only on a custom domain
  if (cached) return cached;

  const met = "https://api.met.no/weatherapi/locationforecast/2.0/compact?lat=" + la + "&lon=" + lo + (alt ? "&altitude=" + alt : "");
  const r = await fetch(met, { headers: { "User-Agent": UA } });
  if (!r.ok) return reply({ error: "MET Norway answered " + r.status }, r.status === 429 ? 429 : 502);
  const d = await r.json();
  // Only what the app uses: time, temperature, 1-hour and 6-hour symbol and precipitation.
  const series = d.properties.timeseries.map((e) => {
    const x = e.data;
    return [e.time, x.instant.details.air_temperature,
      x.next_1_hours?.summary?.symbol_code ?? null, x.next_1_hours?.details?.precipitation_amount ?? null,
      x.next_6_hours?.summary?.symbol_code ?? null, x.next_6_hours?.details?.precipitation_amount ?? null];
  });
  const body = JSON.stringify({ altitude: d.geometry.coordinates[2], updated: d.properties.meta.updated_at, series });
  memory.set(key, { at: Date.now(), body });
  if (memory.size > 5000) memory.delete(memory.keys().next().value); // keep memory bounded
  const res = reply(body, 200, cacheHeaders);
  ctx.waitUntil(caches.default.put(cacheKey, res.clone()));
  return res;
}
