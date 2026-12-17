# Build services-it.json: motorway service areas in Italy (Autogrill, Chef Express, Sarni…) from OpenStreetMap (ODbL).
# A service area counts when it is a highway=services within 200 m of a motorway. Two Overpass dumps:
#   services.json: [out:json][timeout:160];area["ISO3166-1"="IT"][admin_level=2]->.it;nwr["highway"="services"](area.it);out center tags;
#   motorways/*.json: way["highway"="motorway"](S,W,N,E);out geom qt;   (Italy in 2x2 degree tiles; one big query times out)
#   python3 tools/build_services.py services.json motorways/ services-it.json [google-ids.json]
# google-ids.json (optional): {"osm id": "Google place ID"}; only place IDs are kept from Google (its terms allow storing those).
# Output rows: [lat, lng, name, google place id or null, osm id]. Data © OpenStreetMap contributors (ODbL).
import json, sys, glob, math, os, re
src, mwdir, dst = sys.argv[1], sys.argv[2], sys.argv[3]
gids = json.load(open(sys.argv[4])) if len(sys.argv) > 4 and os.path.exists(sys.argv[4]) else {}
services = json.load(open(src))["elements"]
grid = {}  # motorway vertices and segment midpoints on a ~1 km grid
def cell(lat, lng): return (int(lat * 100), int(lng * 100))
for f in glob.glob(os.path.join(mwdir, "*.json")):
    try: tile = json.load(open(f))
    except ValueError: print("skipped (not JSON, e.g. a server error):", f); continue
    for w in tile.get("elements", []):
        g = w.get("geometry") or []
        for a, b in zip(g, g[1:]):
            n = max(1, int(math.hypot(a["lat"] - b["lat"], a["lon"] - b["lon"]) / 0.001))  # a point every ~100 m
            for i in range(n + 1):
                lat, lng = a["lat"] + (b["lat"] - a["lat"]) * i / n, a["lon"] + (b["lon"] - a["lon"]) * i / n
                grid.setdefault(cell(lat, lng), []).append((lat, lng))
def near_motorway(lat, lng, m=200):
    c = cell(lat, lng)
    for dy in (-1, 0, 1):
        for dx in (-1, 0, 1):
            for p in grid.get((c[0] + dy, c[1] + dx), []):
                if math.hypot((p[0] - lat) * 111000, (p[1] - lng) * 111000 * math.cos(math.radians(lat))) <= m: return True
    return False
rows = []
for e in services:
    lat, lng = (e["lat"], e["lon"]) if "lat" in e else (e["center"]["lat"], e["center"]["lon"])
    t = e.get("tags", {})
    if not near_motorway(lat, lng) or re.search(r"autotrasport|autoporto", t.get("name", ""), re.I): continue  # truck depots, not service areas
    osm = e["type"][0] + str(e["id"])
    base = t.get("brand") or t.get("operator")
    name = t.get("name") or (base + " service area" if base else "Service area")
    rows.append([round(lat, 6), round(lng, 6), name.strip(), gids.get(osm), osm])
json.dump(rows, open(dst, "w"), separators=(",", ":"), ensure_ascii=False)
print(len(rows), "service areas,", sum(1 for r in rows if r[3]), "matched to Google")
