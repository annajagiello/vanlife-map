# Build lez.geojson (low emission zones, OpenStreetMap, ODbL) from an Overpass dump. To refresh the data:
#   curl -A "vanlife-map/1.0 github.com/annajagiello/vanlife-map" --data-urlencode \
#     'data=[out:json][timeout:180];(relation["boundary"="low_emission_zone"];way["boundary"="low_emission_zone"];);out geom;' \
#     https://overpass-api.de/api/interpreter -o lez_raw.json
#   python3 tools/build_lez.py lez_raw.json lez.geojson
import json, sys, math
src, dst = sys.argv[1], sys.argv[2]
els = json.load(open(src))["elements"]

def simplify(pts, tol):  # Douglas-Peucker in degrees
    if len(pts) < 3: return pts
    def d(p, a, b):
        (x, y), (x1, y1), (x2, y2) = p, a, b
        dx, dy = x2 - x1, y2 - y1
        if dx == dy == 0: return math.hypot(x - x1, y - y1)
        t = max(0, min(1, ((x - x1) * dx + (y - y1) * dy) / (dx * dx + dy * dy)))
        return math.hypot(x - (x1 + t * dx), y - (y1 + t * dy))
    keep = [False] * len(pts); keep[0] = keep[-1] = True; stack = [(0, len(pts) - 1)]
    while stack:
        i, j = stack.pop(); best, bi = 0, None
        for k in range(i + 1, j):
            dd = d(pts[k], pts[i], pts[j])
            if dd > best: best, bi = dd, k
        if bi is not None and best > tol: keep[bi] = True; stack += [(i, bi), (bi, j)]
    return [p for p, k in zip(pts, keep) if k]

def rings_from(ways):  # stitch member ways into closed rings
    segs = [w[:] for w in ways if len(w) >= 2]; rings = []
    while segs:
        ring = segs.pop(0)
        changed = True
        while ring[0] != ring[-1] and changed:
            changed = False
            for i, s in enumerate(segs):
                if s[0] == ring[-1]: ring += s[1:]
                elif s[-1] == ring[-1]: ring += s[::-1][1:]
                elif s[-1] == ring[0]: ring = s[:-1] + ring
                elif s[0] == ring[0]: ring = s[::-1][:-1] + ring
                else: continue
                segs.pop(i); changed = True; break
        if ring[0] == ring[-1] and len(ring) >= 4: rings.append(ring)
    return rings

feats = []
TOL = 0.0003  # ~30 m
for e in els:
    t = e.get("tags", {})
    if e["type"] == "way":
        g = [(p["lon"], p["lat"]) for p in e.get("geometry", [])]
        if len(g) < 4 or g[0] != g[-1]: continue  # street segments tagged as zones: not areas
        outers = [g]
    else:
        outer = [[(p["lon"], p["lat"]) for p in m.get("geometry", [])] for m in e.get("members", []) if m.get("type") == "way" and m.get("role") in ("outer", "")]
        outers = rings_from(outer)
        if not outers: continue
    polys = []
    for r in outers:
        s = simplify(r, TOL)
        if len(s) >= 4: polys.append([[round(x, 5), round(y, 5)] for x, y in s])
    if not polys: continue
    props = {k: t[k] for k in ("name", "name:en", "website", "url", "description", "low_emission_zone:type", "start_date") if k in t}
    props["osm"] = e["type"] + "/" + str(e["id"])
    feats.append({"type": "Feature", "properties": props, "geometry": {"type": "MultiPolygon", "coordinates": [[p] for p in polys]}})

out = {"type": "FeatureCollection", "attribution": "Low emission zones © OpenStreetMap contributors, ODbL (openstreetmap.org/copyright)", "features": feats}
json.dump(out, open(dst, "w"), separators=(",", ":"))
print(len(feats), "zones;", sum(len(r[0]) for f in feats for r in f["geometry"]["coordinates"]), "points")
