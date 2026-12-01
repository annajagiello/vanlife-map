# Build ztl.geojson: ZTL (limited traffic zone) entry cameras in Italy, from OpenStreetMap (ODbL). Two Overpass dumps:
#   named.json:  [out:json][timeout:180];area["ISO3166-1"="IT"]["admin_level"="2"]->.it;node["man_made"="surveillance"]["name"~"ZTL|varco",i](area.it);out;
#   enforce.json: [out:json][timeout:180];area["ISO3166-1"="IT"]["admin_level"="2"]->.it;rel["type"="enforcement"]["enforcement"="access"](area.it)->.r;.r out;node(r.r:"device");out;
#   python3 tools/build_ztl.py named.json enforce.json ztl.geojson
import json, sys
named = json.load(open(sys.argv[1]))["elements"]
enf = json.load(open(sys.argv[2]))["elements"]
zone_of = {}  # device node id -> zone name from its enforcement relation
for r in (e for e in enf if e["type"] == "relation"):
    for m in r.get("members", []):
        if m.get("role") == "device" and m.get("type") == "node":
            zone_of.setdefault(m["ref"], r.get("tags", {}).get("name") or r.get("tags", {}).get("short_name"))
gates = {}
for n in named + [e for e in enf if e["type"] == "node"]:
    t = n.get("tags", {})
    rules = "; ".join(t[k] for k in ("motor_vehicle:conditional", "motorcar:conditional", "access:conditional") if k in t)
    gates[n["id"]] = {"type": "Feature", "geometry": {"type": "Point", "coordinates": [round(n["lon"], 6), round(n["lat"], 6)]},
                      "properties": {k: v for k, v in {"name": zone_of.get(n["id"]) or t.get("name"), "ref": t.get("ref"), "rules": rules or None, "osm": "node/" + str(n["id"])}.items() if v}}
out = {"type": "FeatureCollection", "attribution": "ZTL gates © OpenStreetMap contributors, ODbL (openstreetmap.org/copyright)", "features": list(gates.values())}
json.dump(out, open(sys.argv[3], "w"), separators=(",", ":"), ensure_ascii=False)
print(len(gates), "gates")
