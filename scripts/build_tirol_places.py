#!/usr/bin/env python3
# @atlas: Builds data/places/tirol_places.json, the shared place index for Hexagons and the Nunatak forecast map. It holds peaks, ski areas, towns, huts, glaciers, valleys, passes and lakes inside Land Tirol (OSM relation 52343, whole state incl. East Tyrol), each with an elevation, prominence/isolation and a display tier; peaks snapped to their summit on the forecast map's drawn ground (5 m quarters from powcast.app/terrain, GLO-30 elsewhere), Wikidata ranges never peak points.
"""Build the shared Tirol place index (labels + search) for Hexagons and the Nunatak forecast map.

Sources, all cached under data/places/sources/ so a rebuild is reproducible offline (pass --refresh to refetch):
  * the Land Tirol boundary: OSM relation 52343 via Nominatim (ODbL, (c) OpenStreetMap contributors);
  * Wikidata (CC0) items with coordinates in the Tirol bounding box, per class: mountains/summits, ski resorts,
    municipalities and villages, mountain huts, glaciers, valleys, mountain passes, lakes; with German labels and
    aliases, elevation (P2044), prominence (P2660), topographic isolation (P2659), population (P1082) and the
    number of Wikipedia sitelinks (a fame proxy);
  * the OSM peak extract frontend/app/assets/tirol_peaks.geojson (ODbL) for the many named summits Wikidata lacks;
  * OSM huts (ODbL): tourism=alpine_hut and tourism=wilderness_hut in the bbox, one Overpass query cached as
    sources/osm_huts.json. They join Wikidata huts (by wikidata tag, else same name within 1.5 km) and add the rest as
    new huts; the operator (Alpenverein section, DAV, OeAV, AVS ...) becomes a search term;
  * the hand-placed ski-area coordinates in frontend/app/assets/skigebiete.json, which win over Wikidata's
    (Wikidata often puts a resort on its valley village).

Peaks are then checked against the ground the forecast map DRAWS (Cole, 26 Nov 2026, after labels began standing on it):
  * a Wikidata range / massif / group of mountains is never a peak point unless an OSM summit node joins it
    (AREA_CLASSES; "Inntalkette" was the whole Nordkette at a rounded point with the range's top height);
  * every peak climbs the drawn ground (5 m detail quarters from TERRAIN_ROOT, else GLO-30) to the summit its node sits
    under, or, when that fails and it has a tagged elevation, to the nearest summit within 250 m matching the tag;
    guards keep it off a higher neighbour and keep two names off one summit (snap_summits);
  * every peak that could not be placed, and every tag far above its ground, is printed by name on every build.

Every item keeps only places whose coordinate lies inside the boundary, or within BORDER_M of it, so border summits
(Wildspitze's neighbours, Similaun, Grossglockner, Zugspitze) stay in.

Display tier (1 = shown from far away ... 4 = only close up) is decided HERE so both apps agree:
  peaks   by prominence, topographic isolation, sitelinks, plus a curated ski-touring list (SKI_TOURING) that
          is lifted to at least tier 1 or 2. That list is the editorial part: edit it, rebuild.
  towns   by population; villages one tier lower.
  others  by sitelinks.

Output: data/places/tirol_places.json (compact rows, see FIELDS). The Nunatak forecast app vendors a copy
(frontend/forecast/places/ there, synced by its tools/sync_places.py).
"""
from __future__ import annotations

import argparse
import json
import math
import time
import unicodedata
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "data/places/tirol_places.json"
SRC = ROOT / "data/places/sources"
OSM_PEAKS = ROOT / "frontend/app/assets/tirol_peaks.geojson"
SKI_HAND = ROOT / "frontend/app/assets/skigebiete.json"
UA = "hexagons-place-index/1 (+https://github.com/ColeWheatley/Hexagons)"
OVERPASS = ["https://overpass-api.de/api/interpreter", "https://overpass.private.coffee/api/interpreter"]
BBOX = (10.05, 46.62, 13.0, 47.76)          # lon_min, lat_min, lon_max, lat_max (padded around Land Tirol)
BORDER_M = 350.0                             # keep summits sitting on the state border

# Wikidata classes that make a "mountain" item an AREA, not one summit (Cole, 26 Nov 2026: "Inntalkette", the whole
# Nordkette range, is P31 mountain range AND mountain, at the rounded point 47.30/11.35 with the range's top height, so
# its 2,637 m sign stood on a 1,950 m slope). Such an item stays a peak only when an OSM natural=peak node joins it
# (then it stands on that node's summit); otherwise it is dropped, by name, every run. Range names belong to the
# forecast map's curved range-name layer, not to peak points.
AREA_CLASSES = {
    "Q46831": "mountain range", "Q1061151": "massif", "Q77854728": "group of mountains", "Q16887380": "group",
    "Q56406134": "mountainous area",
}

# Summit snap (Cole, 26 Nov 2026: labels stand on the drawn ground, so a node off its summit shows as a sign on a
# slope). Every peak climbs the DRAWN terrain from its node -- the forecast map's 5 m detail quarters where they exist
# (DGM Tirol, published at TERRAIN_ROOT/detail/), else Copernicus GLO-30 -- by steepest ascent to the nearest local
# summit. It moves only when that summit lies within SNAP_M of the node (guards in snap_summits); a climb still rising at SNAP_M (the node sits
# on a flank, or the DEM cannot resolve the feature) is not moved and is printed, as is any peak whose tagged
# elevation stands more than TAG_GAP_M above the ground where it ends up.
TERRAIN_ROOT = "https://powcast.app/terrain"
GLO30_DIR = Path.home() / "dev/nunatak/datasets/t1_glo30/tiles"
DEM_CACHE = SRC / "dem"                      # gitignored: detail quarters fetched from TERRAIN_ROOT
SNAP_M = 80.0
TAG_GAP_M = 60.0
TAG_SEARCH_M, TAG_TOL_M = 250.0, 15.0        # a tagged peak the climb cannot place: nearest summit matching its tag

# Wikidata classes per kind. A place is kept once, under the first kind that claims it (order matters: a
# mountain that is also a ski resort item stays a peak; the resort is its own item).
KIND_CLASSES = [
    ("peak", ["Q8502", "Q207326"]),            # mountain, summit
    ("ski", ["Q130003"]),                      # ski resort
    ("town", ["Q667509"]),                     # municipality of Austria
    ("village", ["Q532", "Q3957", "Q11183787", "Q134514235", "Q2168991", "Q134515462"]),   # village, town, Ortschaft, Dorf, Rotte, Weiler (Austrian items: Obergurgl, Vent, Praxmar, Lüsens)
    ("hut", ["Q182676"]),                      # mountain hut
    ("glacier", ["Q35666"]),
    ("valley", ["Q39816"]),
    ("pass", ["Q133056"]),
    ("lake", ["Q23397"]),
]
FIELDS = ["name", "terms", "kind", "lat", "lon", "ele", "prom", "iso_km", "tier", "wd"]

# Ski-touring summits that must read early whatever their statistics say (editorial; Cole 2026-10-31: "as a ski
# touring app it's obviously a little higher priority"). name -> minimum tier. Unmatched names are printed.
SKI_TOURING = {
    "Wildspitze": 1, "Habicht": 1, "Zuckerhütl": 1, "Similaun": 1, "Weißkugel": 1, "Großvenediger": 1,
    "Großglockner": 1, "Olperer": 1, "Hochfeiler": 1, "Zugspitze": 1, "Schrankogel": 1, "Hoher Riffler": 1,
    "Parseierspitze": 1, "Serles": 1, "Lüsener Fernerkogel": 1, "Ruderhofspitze": 1, "Fluchtkogel": 2,
    "Hintere Schwärze": 2, "Glungezer": 2, "Patscherkofel": 2, "Saile (Nockspitze)": 2, "Pirchkogel": 2, "Sulzkogel": 2,
    "Zwieselbacher Rosskogel": 2, "Lampsenspitze": 2, "Schaflegerkogel": 2, "Rietzer Grießkogel": 2,
    "Hoher Seeblaskogel": 2, "Längentaler Weißer Kogel": 2, "Hohe Villerspitze": 2,
    "Hoher Burgstall": 2, "Elferspitze": 2, "Wilder Freiger": 2, "Wilder Pfaff - Cima del Prete": 2, "Schaufelspitze": 2,
    "Östlicher Daunkogel": 2, "Hinterer Brochkogel": 2, "Kraspesspitze": 2, "Gaislachkogel": 2, "Hohe Mut": 2,
    "Mittagskogel": 2, "Watzespitze": 2, "Rofelewand": 2, "Hochvernagtspitze": 2, "Nördlicher Ramolkogel": 2,
    "Kreuzspitze": 2, "Reichenspitze": 2, "Fußstein": 2, "Schrammacher": 2, "Kalkwand": 2, "Lizumer Reckner": 2,
    "Geier": 2, "Breiter Grieskogel": 2, "Gleirscher Fernerkogel": 2,
}


def normalize(value: str) -> str:
    """Same folding as frontend search (search_index.js normalizeSearchText)."""
    value = value.casefold().replace("ß", "ss").replace("æ", "ae").replace("œ", "oe")
    value = unicodedata.normalize("NFKD", value)
    value = "".join(ch for ch in value if not unicodedata.combining(ch))
    return " ".join("".join(ch if ch.isalnum() else " " for ch in value).split())


def http_json(url: str, params: dict | None = None, accept: str = "application/json") -> object:
    if params:
        url += "?" + urllib.parse.urlencode(params)
    req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": accept})
    for attempt in range(6):
        try:
            with urllib.request.urlopen(req, timeout=180) as r:
                return json.load(r)
        except Exception as e:  # WDQS throttles (429, at times 1 query/min): back off, then give up loudly
            if attempt == 5:
                raise
            print(f"  retry {attempt + 1} in 65 s after {e}", flush=True)
            time.sleep(65)
    raise AssertionError


def cached(name: str, fetch, refresh: bool):
    p = SRC / name
    if p.exists() and not refresh:
        return json.loads(p.read_text())
    data = fetch()
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(json.dumps(data, ensure_ascii=False, sort_keys=True, separators=(",", ":")) + "\n")
    return data


# ------------------------------------------------------------------ sources
def fetch_boundary():
    d = http_json("https://nominatim.openstreetmap.org/search", {
        "state": "Tirol", "country": "Austria", "polygon_geojson": 1, "polygon_threshold": 0.0003,
        "format": "json", "limit": 1})
    hit = d[0]
    assert hit["osm_type"] == "relation" and int(hit["osm_id"]) == 52343, hit["display_name"]
    return {"type": "Feature", "properties": {"source": "OSM relation 52343 via Nominatim",
            "fetched": datetime.now(timezone.utc).isoformat(timespec="seconds"),
            "licence": "ODbL, (c) OpenStreetMap contributors"}, "geometry": hit["geojson"]}


SPARQL = """
SELECT ?item ?cls ?loc ?label ?labelEn ?ele ?prom ?iso ?pop ?links (GROUP_CONCAT(DISTINCT ?alt; separator="|") AS ?alts) WHERE {
  VALUES ?cls { %s }
  SERVICE wikibase:box { ?item wdt:P625 ?loc .
    bd:serviceParam wikibase:cornerSouthWest "Point(%f %f)"^^geo:wktLiteral .
    bd:serviceParam wikibase:cornerNorthEast "Point(%f %f)"^^geo:wktLiteral . }
  ?item wdt:P31 ?cls .
  OPTIONAL { ?item rdfs:label ?label FILTER(LANG(?label) = "de") }
  OPTIONAL { ?item rdfs:label ?labelEn FILTER(LANG(?labelEn) = "en") }
  OPTIONAL { ?item skos:altLabel ?alt FILTER(LANG(?alt) IN ("de", "en", "it")) }
  OPTIONAL { ?item wdt:P2044 ?ele }
  OPTIONAL { ?item wdt:P2660 ?prom }
  OPTIONAL { ?item wdt:P2659 ?iso }
  OPTIONAL { ?item wdt:P1082 ?pop }
  OPTIONAL { ?item wikibase:sitelinks ?links }
} GROUP BY ?item ?cls ?loc ?label ?labelEn ?ele ?prom ?iso ?pop ?links
"""


_last_wdqs = [0.0]

AREA_SPARQL = """
SELECT DISTINCT ?item ?o WHERE {
  VALUES ?cls { wd:Q8502 wd:Q207326 }
  VALUES ?o { %s }
  SERVICE wikibase:box { ?item wdt:P625 ?loc .
    bd:serviceParam wikibase:cornerSouthWest "Point(%f %f)"^^geo:wktLiteral .
    bd:serviceParam wikibase:cornerNorthEast "Point(%f %f)"^^geo:wktLiteral . }
  ?item wdt:P31 ?cls . ?item wdt:P31 ?o .
}
"""


def fetch_peak_areas():
    """{qid: [area class labels]} for the peak-class items that are also a range / massif / group (AREA_CLASSES)."""
    wait = 62 - (time.time() - _last_wdqs[0])
    if wait > 0:
        time.sleep(wait)
    _last_wdqs[0] = time.time()
    q = AREA_SPARQL % (" ".join(f"wd:{c}" for c in AREA_CLASSES), BBOX[0], BBOX[1], BBOX[2], BBOX[3])
    d = http_json("https://query.wikidata.org/sparql", {"query": q}, accept="application/sparql-results+json")
    out = {}
    for b in d["results"]["bindings"]:
        qid, cls = b["item"]["value"].rsplit("/", 1)[1], b["o"]["value"].rsplit("/", 1)[1]
        out.setdefault(qid, []).append(AREA_CLASSES[cls])
    return {k: sorted(v) for k, v in sorted(out.items())}


def fetch_wikidata(classes: list[str]):
    wait = 62 - (time.time() - _last_wdqs[0])   # stay under the strictest WDQS rule seen (1 query / minute)
    if wait > 0:
        time.sleep(wait)
    _last_wdqs[0] = time.time()
    q = SPARQL % (" ".join(f"wd:{c}" for c in classes), BBOX[0], BBOX[1], BBOX[2], BBOX[3])
    d = http_json("https://query.wikidata.org/sparql", {"query": q}, accept="application/sparql-results+json")
    rows = {}
    for b in d["results"]["bindings"]:
        qid = b["item"]["value"].rsplit("/", 1)[1]
        lon, lat = map(float, b["loc"]["value"].removeprefix("Point(").rstrip(")").split())
        val = lambda k: b[k]["value"] if k in b else None
        num = lambda k: float(b[k]["value"]) if k in b else None
        r = rows.setdefault(qid, {"qid": qid, "lon": lon, "lat": lat, "label": val("label") or val("labelEn"),
                                  "alts": set(), "ele": None, "prom": None, "iso": None, "pop": None, "links": 0})
        r["alts"].update(a for a in (val("alts") or "").split("|") if a)
        for k in ("ele", "prom", "iso", "pop"):
            v = num(k)
            if v is not None and (r[k] is None or v > r[k]):   # multiple statements: keep the largest
                r[k] = v
        r["links"] = max(r["links"], int(num("links") or 0))
    out = []
    for r in rows.values():
        if not r["label"] or r["label"].startswith("Q"):
            continue
        r["alts"] = sorted(r["alts"])
        out.append(r)
    return sorted(out, key=lambda r: r["qid"])


OVERPASS_HUTS = """[out:json][timeout:120];
nwr["tourism"~"^(alpine_hut|wilderness_hut)$"](%f,%f,%f,%f);
out center tags;"""


def fetch_osm_huts():
    """One polite Overpass query for every alpine/wilderness hut in the bbox; keeps only the tags we use."""
    q = OVERPASS_HUTS % (BBOX[1], BBOX[0], BBOX[3], BBOX[2])
    body = urllib.parse.urlencode({"data": q}).encode()
    d = None
    for attempt in range(6):
        url = OVERPASS[attempt % len(OVERPASS)]
        try:
            req = urllib.request.Request(url, data=body, headers={"User-Agent": UA})
            with urllib.request.urlopen(req, timeout=240) as r:
                d = json.load(r)
            break
        except Exception as e:   # public Overpass sheds load (502/504/429): back off and alternate mirrors
            print(f"  overpass retry {attempt + 1} after {e}", flush=True)
            time.sleep(30 * (attempt + 1))
    if d is None:
        raise SystemExit("Overpass unavailable")
    keep = ("name", "alt_name", "name:de", "name:it", "name:en", "old_name", "loc_name", "short_name", "ele",
            "operator", "operator:type", "owner", "wikidata", "tourism", "ref:alpenverein", "description:de")
    out = []
    for e in d["elements"]:
        t = e.get("tags", {})
        c = e if e["type"] == "node" else e.get("center")
        if not t.get("name") or not c:
            continue
        out.append({"osm": f"{e['type'][0]}{e['id']}", "lat": c["lat"], "lon": c["lon"],
                    "tags": {k: t[k] for k in keep if k in t}})
    return {"fetched": datetime.now(timezone.utc).isoformat(timespec="seconds"), "licence": "ODbL, (c) OpenStreetMap contributors",
            "query": q, "n_elements": len(d["elements"]), "huts": sorted(out, key=lambda h: h["osm"])}


# Alpenverein terms: a search for "dav", "oeav" or "sektion berlin" should find the hut. Matched on operator/owner text.
AV_PATTERNS = [("dav", ("dav", "deutscher alpenverein")), ("oeav", ("oeav", "öav", "oeav", "österreichischer alpenverein", "osterreichischer alpenverein")),
               ("avs", ("avs", "alpenverein südtirol", "alpenverein sudtirol", "alpenverein suedtirol")),
               ("naturfreunde", ("naturfreunde",)), ("alpenverein", ("alpenverein", "dav", "oeav", "öav", "avs"))]


def hut_terms(tags: dict) -> list[str]:
    """Extra search terms for a hut from its OSM operator/owner tags (Alpenverein section and club abbreviations)."""
    texts = [tags[k] for k in ("operator", "owner") if tags.get(k)]
    out = []
    for t in texts:
        out.append(t)
        words = set(normalize(t).split())
        for term, pats in AV_PATTERNS:
            if any((normalize(p) in words) if " " not in p else (normalize(p) in normalize(t)) for p in pats):
                out.append(term)
    return out


# ------------------------------------------------------------------ geometry (pure numpy; no shapely needed)
def rings_of(geom) -> list[np.ndarray]:
    polys = geom["coordinates"] if geom["type"] == "MultiPolygon" else [geom["coordinates"]]
    return [np.asarray(ring, dtype=float) for poly in polys for ring in poly]


def inside_or_near(lon: np.ndarray, lat: np.ndarray, rings: list[np.ndarray], tol_m: float) -> np.ndarray:
    """Even-odd point-in-polygon over all rings (holes included), OR within tol_m of any ring edge."""
    kx = 111320.0 * math.cos(math.radians(47.1))
    inside = np.zeros(lon.shape, bool)
    near = np.zeros(lon.shape, bool)
    for ring in rings:
        x1, y1 = ring[:-1, 0], ring[:-1, 1]
        x2, y2 = ring[1:, 0], ring[1:, 1]
        for s in range(0, len(lon), 512):
            px, py = lon[s:s + 512, None], lat[s:s + 512, None]
            crosses = ((y1 > py) != (y2 > py)) & (px < (x2 - x1) * (py - y1) / np.where(y2 == y1, 1e-12, y2 - y1) + x1)
            inside[s:s + 512] ^= (crosses.sum(axis=1) % 2).astype(bool)
            ax, ay = (px - x1) * kx, (py - y1) * 111320.0           # segment distance in metres
            bx, by = (x2 - x1) * kx, (y2 - y1) * 111320.0
            t = np.clip((ax * bx + ay * by) / np.maximum(bx * bx + by * by, 1e-9), 0, 1)
            d = np.hypot(ax - t * bx, ay - t * by).min(axis=1)
            near[s:s + 512] |= d < tol_m
    return inside | near


def haversine_km(lat1, lon1, lat2, lon2):
    p = np.pi / 180
    a = np.sin((lat2 - lat1) * p / 2) ** 2 + np.cos(lat1 * p) * np.cos(lat2 * p) * np.sin((lon2 - lon1) * p / 2) ** 2
    return 12742.0 * np.arcsin(np.sqrt(a))


# ------------------------------------------------------------------ summit snap on the drawn terrain
def _read_nq1(blob: bytes) -> np.ndarray:
    """Heights (h, w) float64, NaN = nodata, from one NQ1 raster (the forecast map's codec; reference reader in Nunatak
    frontend/snow/tools/nq.py, which this mirrors for the single-frame files the terrain tree holds)."""
    import gzip
    import struct
    if blob[:2] == b"\x1f\x8b":
        blob = gzip.decompress(blob)
    magic, w, h, nf, bits, spatial, temporal, scale, offset = struct.unpack_from("<4sHHHBBBxxxdd", blob)
    assert magic == b"NQ1\0" and nf == 1, (magic, nf)
    m, n = (1 << bits) - 1, w * h
    raw = np.frombuffer(blob, np.uint8, n * (bits // 8), 32).astype(np.int64)
    z = raw if bits == 8 else raw[:n] | (raw[n:] << 8)
    s = ((z >> 1) ^ -(z & 1)).reshape(h, w)
    if spatial == 0:
        c = s & m
    elif spatial == 1:   # left within a row, up down the first column
        c = (np.cumsum(s[:, 0])[:, None] + np.cumsum(np.concatenate([np.zeros((h, 1), np.int64), s[:, 1:]], 1), 1)) & m
    else:                # gradient a+b-c: a 2-D prefix sum
        c = np.cumsum(np.cumsum(s, 0), 1) & m
    return np.where(c == 0, np.nan, (c - 1) * scale + offset)


class DrawnGround:
    """Heights the forecast map draws: its 5 m detail quarter where the terrain tree has one, else GLO-30 (nearest
    texel either way). Quarter geometry per Nunatak frontend/forecast/tools/bake_tirol_detail.py quarter_centres:
    1081 x 1081 texels, row 0 north, texel centres at exact 1/21600-degree positions."""
    U = 21600

    def __init__(self, root: str, glo30: Path, refresh: bool):
        self.root, self.glo30, self.refresh = root.rstrip("/"), glo30, refresh
        idx = cached("dem/terrain_index.json", lambda: http_json(f"{self.root}/index.json"), refresh)
        self.detail = set(idx.get("detail", {}))
        self.quarters, self.tiles, self.fetched = {}, {}, 0

    def _quarter(self, col: int, row: int, q: int):
        key = f"E{col:04d}_N{row:04d}_q{q}"
        if key not in self.detail:
            return None
        if key not in self.quarters:
            path = DEM_CACHE / f"{key}.nq.gz"
            if not path.exists() or self.refresh:
                req = urllib.request.Request(f"{self.root}/detail/{key}.nq.gz", headers={"User-Agent": UA})
                with urllib.request.urlopen(req, timeout=180) as r:
                    data = r.read()
                DEM_CACHE.mkdir(parents=True, exist_ok=True)
                path.write_bytes(data); self.fetched += 1
            self.quarters[key] = _read_nq1(path.read_bytes())
        return self.quarters[key]

    def _tile(self, lon_i: int, lat_i: int):
        key = (lon_i, lat_i)
        if key not in self.tiles:
            ew, ns = ("E" if lon_i >= 0 else "W"), ("N" if lat_i >= 0 else "S")
            path = self.glo30 / f"Copernicus_DSM_COG_10_{ns}{abs(lat_i):02d}_00_{ew}{abs(lon_i):03d}_00_DEM.tif"
            if not path.exists():
                raise SystemExit(f"summit snap: no GLO-30 tile {path} (pass --glo30-dir, or --no-summit-snap)")
            import rasterio
            with rasterio.open(path) as ds:
                a = ds.read(1).astype(np.float64); nod = ds.nodata
                self.tiles[key] = (np.where(a == nod, np.nan, a) if nod is not None else a, ds.transform)
        return self.tiles[key]

    def res_m(self, lon: float, lat: float) -> float:
        col, row = math.floor(lon * 10 + 0.5 / 360), math.floor(lat * 10 + 0.5 / 360)
        q = (1 if lon * self.U >= col * 2160 - 3 + 1080 else 0) + (2 if lat * self.U < row * 2160 + 2157 - 1080 else 0)
        return 5.0 if f"E{col:04d}_N{row:04d}_q{q}" in self.detail else 30.0

    def h_many(self, LON: np.ndarray, LAT: np.ndarray) -> np.ndarray:
        """h() over arrays (same rule, vectorised per quarter / GLO-30 tile)."""
        LON, LAT = np.asarray(LON, float), np.asarray(LAT, float)
        out = np.full(LON.shape, np.nan)
        col = np.floor(LON * 10 + 0.5 / 360).astype(int); row = np.floor(LAT * 10 + 0.5 / 360).astype(int)
        east = LON * self.U >= col * 2160 - 3 + 1080; south = LAT * self.U < row * 2160 + 2157 - 1080
        q = east.astype(int) + 2 * south.astype(int)
        for c, r, k in {(int(a), int(b), int(d)) for a, b, d in zip(col.ravel(), row.ravel(), q.ravel())}:
            m = (col == c) & (row == r) & (q == k)
            a = self._quarter(c, r, k)
            if a is None:
                continue
            w = c * 2160 - 3 + (1080 if k in (1, 3) else 0); n = r * 2160 + 2157 - (1080 if k in (2, 3) else 0)
            j = np.rint(LON[m] * self.U - w - 0.5).astype(int); i = np.rint(n - LAT[m] * self.U - 0.5).astype(int)
            ok = (i >= 0) & (i < a.shape[0]) & (j >= 0) & (j < a.shape[1])
            v = np.full(i.shape, np.nan); v[ok] = a[i[ok], j[ok]]
            out[m] = v
        miss = ~np.isfinite(out)
        if miss.any():
            for li, ti in {(int(a), int(b)) for a, b in zip(np.floor(LON[miss]), np.floor(LAT[miss]))}:
                m = miss & (np.floor(LON) == li) & (np.floor(LAT) == ti)
                a, t = self._tile(li, ti)
                j = ((LON[m] - t.c) / t.a).astype(int); i = ((LAT[m] - t.f) / t.e).astype(int)
                ok = (i >= 0) & (i < a.shape[0]) & (j >= 0) & (j < a.shape[1])
                v = np.full(i.shape, np.nan); v[ok] = a[i[ok], j[ok]]
                out[m] = v
        return out

    def h(self, lon: float, lat: float) -> float:
        col, row = math.floor(lon * 10 + 0.5 / 360), math.floor(lat * 10 + 0.5 / 360)   # the cell whose half-arcsec-shifted box holds the point
        east = lon * self.U >= col * 2160 - 3 + 1080
        south = lat * self.U < row * 2160 + 2157 - 1080
        q = (1 if east else 0) + (2 if south else 0)
        a = self._quarter(col, row, q)
        if a is not None:
            w = col * 2160 - 3 + (1080 if east else 0); n = row * 2160 + 2157 - (1080 if south else 0)
            j, i = int(round(lon * self.U - w - 0.5)), int(round(n - lat * self.U - 0.5))
            if 0 <= i < a.shape[0] and 0 <= j < a.shape[1] and np.isfinite(a[i, j]):
                return float(a[i, j])
        a, t = self._tile(math.floor(lon), math.floor(lat))
        j, i = int((lon - t.c) / t.a), int((lat - t.f) / t.e)
        return float(a[i, j]) if 0 <= i < a.shape[0] and 0 <= j < a.shape[1] else float("nan")


def tagged_summit(g: DrawnGround, lon: float, lat: float, tag: float, radius_m: float, tol_m: float):
    """The nearest local summit (highest point within 2 texels) within radius_m of (lon, lat) whose drawn height is within
    tol_m of the tagged elevation; None if there is none. The tag is the summit's identity here: a node far off its
    summit is matched to the summit its own elevation names, never to the highest ground around."""
    st = g.res_m(lon, lat)
    kx, ky = 111320.0 * math.cos(math.radians(lat)), 111320.0
    n = int(radius_m / st)
    ax = np.arange(-n, n + 1) * st
    X, Y = np.meshgrid(ax, ax)
    H = g.h_many(lon + X / kx, lat + Y / ky)
    from scipy.ndimage import maximum_filter
    peak = (H == maximum_filter(np.nan_to_num(H, nan=-1e9), size=5, mode="nearest")) & np.isfinite(H)
    ok = peak & (np.abs(H - tag) <= tol_m) & (np.hypot(X, Y) <= radius_m)
    if not ok.any():
        return None
    d = np.where(ok, np.hypot(X, Y), np.inf)
    i, j = np.unravel_index(int(np.argmin(d)), d.shape)
    return lon + X[i, j] / kx, lat + Y[i, j] / ky, float(H[i, j]), float(d[i, j])


def climb(g: DrawnGround, lon: float, lat: float, max_m: float):
    """Steepest ascent from (lon, lat) on the drawn ground, one texel per step, looking two texels out so a single noisy
    texel cannot stop it. Returns (lon, lat, h, metres moved, still_rising) where still_rising means the climb reached
    max_m from the start without finding a summit."""
    kx, ky = 111320.0 * math.cos(math.radians(lat)), 111320.0
    cur, x, y = g.h(lon, lat), 0.0, 0.0
    if not math.isfinite(cur):
        return lon, lat, cur, 0.0, False
    ring = [(dx, dy) for dx in (-2, -1, 0, 1, 2) for dy in (-2, -1, 0, 1, 2) if (dx, dy) != (0, 0)]
    for _ in range(400):
        st = g.res_m(lon + x / kx, lat + y / ky)
        best = None
        for dx, dy in ring:
            nx, ny = x + dx * st, y + dy * st
            hh = g.h(lon + nx / kx, lat + ny / ky)
            if math.isfinite(hh) and hh > cur + 0.05 and (best is None or hh > best[0]):
                best = (hh, nx, ny)
        if best is None:
            return lon + x / kx, lat + y / ky, cur, math.hypot(x, y), False
        if math.hypot(best[1], best[2]) > max_m:
            return lon, lat, g.h(lon, lat), 0.0, True
        cur, x, y = best
    return lon, lat, g.h(lon, lat), 0.0, True


def snap_summits(peaks: list[dict], root: str = TERRAIN_ROOT, glo30: Path = GLO30_DIR, refresh: bool = False) -> None:
    """Move each peak to the summit its node sits under (see SNAP_M), with two guards, and print every peak that could not
    be placed. Guards: a peak with a tagged elevation moves only when the summit's ground is CLOSER to its tag than the
    node's ground (otherwise the climb went past the summit the tag describes, onto a higher neighbour); and two peaks
    may not end on one summit (within MERGE_M): the one that climbed farther goes back to its node."""
    g = DrawnGround(root, glo30, refresh)
    MERGE_M = 25.0
    moved, flank, tagged_stay, gap, by_tag = [], [], [], [], []
    for p in peaks:
        h0 = g.h(p["lon"], p["lat"])
        lon, lat, h1, dist, rising = climb(g, p["lon"], p["lat"], SNAP_M)
        p["_node"] = (p["lat"], p["lon"], h0)
        forced = False
        if p["ele"] and math.isfinite(h0):
            best = h0 if rising else h1
            if rising or abs(p["ele"] - best) > TAG_TOL_M or (dist > 0 and abs(p["ele"] - h1) >= abs(p["ele"] - h0)):
                # the climb cannot place it, would leave its tag, or ends far from its tag: look for its own summit
                t = tagged_summit(g, p["lon"], p["lat"], p["ele"], TAG_SEARCH_M, TAG_TOL_M)
                if t is not None and t[3] > 0 and abs(p["ele"] - t[2]) < min(abs(p["ele"] - h0), abs(p["ele"] - best)):
                    lon, lat, h1, dist, rising, forced = t[0], t[1], t[2], t[3], False, True
                    by_tag.append(p)
        if rising:
            flank.append(p)
        elif dist > 0 and not forced and p["ele"] and abs(p["ele"] - h1) >= abs(p["ele"] - h0):
            tagged_stay.append((p, h0, h1, dist))
        elif dist > 0:
            moved.append((p, dist, h1 - h0)); p["lat"], p["lon"], p["_h"] = lat, lon, h1
    # one summit, one name
    la = np.array([p["lat"] for p in peaks]); lo = np.array([p["lon"] for p in peaks])
    kx = 111320.0 * math.cos(math.radians(47.1))
    dist_of = {id(p): d for p, d, _ in moved}
    shared = []
    for p, d, _ in sorted(moved, key=lambda m: -m[1]):
        i = next(k for k, q in enumerate(peaks) if q is p)
        dd = np.hypot((la - p["lat"]) * 111320.0, (lo - p["lon"]) * kx); dd[i] = 1e9
        j = int(np.argmin(dd))
        if dd[j] < MERGE_M and dist_of.get(id(peaks[j]), 0.0) <= d:
            p["lat"], p["lon"] = p["_node"][0], p["_node"][1]; la[i], lo[i] = p["lat"], p["lon"]
            shared.append((p, peaks[j]))
    back = {id(p) for p, _ in shared}
    moved = [m for m in moved if id(m[0]) not in back]
    for p in peaks:
        hf = p.get("_h") if any(m[0] is p for m in moved) else p["_node"][2]
        if p["ele"] and hf is not None and math.isfinite(hf) and p["ele"] - hf > TAG_GAP_M:
            gap.append((p, hf))
    for p in peaks:
        p.pop("_node", None); p.pop("_h", None)
    md = np.median([m[1] for m in moved]) if moved else 0.0
    mh = np.median([m[2] for m in moved]) if moved else 0.0
    print(f"SUMMIT SNAP on the drawn ground ({len(g.quarters)} 5 m quarters, {g.fetched} fetched now; GLO-30 elsewhere): "
          f"{len(moved)} of {len(peaks)} peaks moved to their summit, median {md:.0f} m / {mh:.1f} m up; "
          f"{sum(m[2] > 8 for m in moved)} gained more than 8 m; {len(by_tag)} of them placed by matching their tag "
          f"(nearest summit within {TAG_SEARCH_M:.0f} m at tag +/- {TAG_TOL_M:.0f} m)")
    for p, d, dh in sorted(moved, key=lambda m: -m[2])[:12]:
        print(f"    {p['name']}: {d:.0f} m, +{dh:.0f} m (tag {p['ele']})")
    print(f"SUMMIT KEPT ON ITS NODE because the higher ground is farther from its tag (a neighbour, not its summit): {len(tagged_stay)}"
          + "".join(f"\n    {p['name']}: tag {p['ele']:.0f}, node {h0:.0f}, climb would reach {h1:.0f} at {d:.0f} m"
                    for p, h0, h1, d in sorted(tagged_stay, key=lambda t: -(t[2] - t[1]))[:15])
          + (f"\n    ... and {len(tagged_stay) - 15} more" if len(tagged_stay) > 15 else ""))
    print(f"SUMMIT SHARED (two names would end on one summit; the farther climber stays on its node): {len(shared)}"
          + "".join(f"\n    {p['name']} (would sit on {q['name']})" for p, q in shared))
    print(f"SUMMIT NOT FOUND within {SNAP_M:.0f} m (node on a flank or a feature the DEM cannot resolve; NOT moved): {len(flank)}"
          + "".join(f"\n    {p['name']} at {p['lat']:.5f} {p['lon']:.5f}, tag {p['ele']}" for p in flank))
    print(f"TAG FAR ABOVE GROUND (tagged elevation more than {TAG_GAP_M:.0f} m above the ground the peak stands on): {len(gap)}"
          + "".join(f"\n    {p['name']} ({p['wd'] or 'osm'}): tag {p['ele']:.0f}, ground {hf:.0f}" for p, hf in gap))


# ------------------------------------------------------------------ build
def to_float(v):
    try:
        return float(str(v).replace(",", ".").split()[0].rstrip("m"))
    except (TypeError, ValueError, IndexError):
        return None


def build(refresh: bool, snap: dict | None = None) -> dict:
    boundary = cached("tirol_boundary_osm_r52343.geojson", fetch_boundary, refresh)
    rings = rings_of(boundary["geometry"])
    wd = {}
    for kind, classes in KIND_CLASSES:
        wd[kind] = cached(f"wikidata_{kind}.json", lambda c=classes: fetch_wikidata(c), refresh)
        print(f"wikidata {kind:8s} {len(wd[kind]):5d} items in the bbox", flush=True)

    # one record per place; a QID claimed by an earlier kind is not repeated
    places, seen_q = [], set()
    for kind, _ in KIND_CLASSES:
        for r in wd[kind]:
            if r["qid"] in seen_q:
                continue
            seen_q.add(r["qid"])
            places.append({"name": r["label"], "alts": r["alts"], "kind": kind, "lat": r["lat"], "lon": r["lon"],
                           "ele": r["ele"], "prom": r["prom"], "iso_wd": r["iso"], "pop": r["pop"], "links": r["links"],
                           "wd": r["qid"]})

    # OSM peaks: join on wikidata tag, else on name within 300 m, else on any name within 120 m; the rest are new
    osm = json.loads(OSM_PEAKS.read_text())["features"]
    peaks_wd = [p for p in places if p["kind"] == "peak"]
    by_q = {p["wd"]: p for p in peaks_wd}
    plat = np.array([p["lat"] for p in peaks_wd]); plon = np.array([p["lon"] for p in peaks_wd])
    added = joined = 0
    for f in osm:
        pr = f.get("properties", {}); name = pr.get("name")
        lon, lat = f["geometry"]["coordinates"][:2]
        if not name or not (BBOX[0] <= lon <= BBOX[2] and BBOX[1] <= lat <= BBOX[3]):
            continue
        ele, prom = to_float(pr.get("ele")), to_float(pr.get("prominence"))
        hit = by_q.get(pr.get("wikidata"))
        if hit is None and len(plat):
            d = haversine_km(lat, lon, plat, plon) * 1000
            j = int(np.argmin(d))
            if d[j] < 300 and normalize(peaks_wd[j]["name"]) == normalize(name) or d[j] < 120:
                hit = peaks_wd[j]
        if hit is not None:
            joined += 1
            hit["name"] = name                       # OSM's local name spelling wins
            hit["lat"], hit["lon"] = lat, lon         # and OSM's summit position (Wikidata coords are often rounded)
            hit["osm"] = True
            hit["ele"] = ele or hit["ele"]
            hit["prom"] = hit["prom"] or prom
            for k in ("alt_name", "name:de", "name:it", "name:en", "old_name", "loc_name"):
                hit["alts"] += [a for a in str(pr.get(k, "")).split(";") if a]
            continue
        added += 1
        places.append({"name": name, "alts": [a for k in ("alt_name", "name:de", "name:it", "loc_name")
                                               for a in str(pr.get(k, "")).split(";") if a],
                       "kind": "peak", "lat": lat, "lon": lon, "ele": ele, "prom": prom, "iso_wd": None, "pop": None,
                       "links": 0, "wd": pr.get("wikidata") or "", "osm": True})
    print(f"OSM peaks: {joined} joined to Wikidata, {added} added")

    # a Wikidata range / massif / group is not a summit unless an OSM summit node claims it (AREA_CLASSES)
    areas = cached("wikidata_peak_areas.json", fetch_peak_areas, refresh)
    gone = [p for p in places if p["kind"] == "peak" and p["wd"] in areas and not p.get("osm")]
    kept_area = sorted(p["name"] for p in places if p["kind"] == "peak" and p["wd"] in areas and p.get("osm"))
    places = [p for p in places if not any(p is g for g in gone)]
    print(f"AREA PEAKS DROPPED (Wikidata range/massif/group, no OSM summit node): {len(gone)}"
          + "".join(f"\n    {p['name']} ({p['wd']}, {', '.join(areas[p['wd']])}, at {p['lat']:.4f} {p['lon']:.4f}, ele {p['ele']})" for p in gone))
    print(f"area items kept as peaks because an OSM summit node joined them: {len(kept_area)} {kept_area}")

    # OSM huts: join a Wikidata hut by wikidata tag, else same normalised name within 1.5 km; else a new hut
    osm_huts = cached("osm_huts.json", fetch_osm_huts, refresh)["huts"]
    huts_wd = [p for p in places if p["kind"] == "hut"]
    h_by_q = {p["wd"]: p for p in huts_wd}
    h_by_name = {}
    for p in huts_wd:
        h_by_name.setdefault(normalize(p["name"]), []).append(p)
    hj = ha = 0
    for h in osm_huts:
        t, lat, lon = h["tags"], h["lat"], h["lon"]
        if not (BBOX[0] <= lon <= BBOX[2] and BBOX[1] <= lat <= BBOX[3]):
            continue
        alts = [a for k in ("alt_name", "name:de", "name:it", "old_name", "loc_name", "short_name") for a in str(t.get(k, "")).split(";") if a]
        extra = hut_terms(t) + (["biwak", "wilderness hut"] if t.get("tourism") == "wilderness_hut" else [])
        ele = to_float(t.get("ele"))
        hit = h_by_q.get(t.get("wikidata"))
        if hit is None:
            hit = next((q for q in h_by_name.get(normalize(t["name"]), []) if haversine_km(lat, lon, q["lat"], q["lon"]) < 1.5), None)
        if hit is not None:
            hj += 1
            hit["alts"] += [a for a in alts + extra if normalize(a) != normalize(hit["name"])]
            hit["ele"] = hit["ele"] or ele
            continue
        ha += 1
        new = {"name": t["name"], "alts": alts + extra, "kind": "hut", "lat": lat, "lon": lon, "ele": ele, "prom": None,
               "iso_wd": None, "pop": None, "links": 0, "wd": t.get("wikidata") or ""}
        places.append(new)
        h_by_name.setdefault(normalize(t["name"]), []).append(new)   # later OSM duplicates (ways + nodes) join this one
    print(f"OSM huts: {len(osm_huts)} named in the bbox, {hj} joined to Wikidata huts, {ha} added")

    # hand-placed ski areas win over Wikidata's village coordinates
    hand = json.loads(SKI_HAND.read_text())["ski_areas"]
    skis = [p for p in places if p["kind"] == "ski"]
    for a in hand:
        lat, lon = a["gps"]["lat"], a["gps"]["lon"]
        hit = next((p for p in skis if normalize(p["name"]) == normalize(a["name"])), None)
        if hit is None and skis:
            d = [haversine_km(lat, lon, p["lat"], p["lon"]) for p in skis]
            j = int(np.argmin(d))
            hit = skis[j] if d[j] < 4 and (normalize(a["name"]).split()[0] in normalize(skis[j]["name"])) else None
        if hit is not None:
            hit["alts"].append(hit["name"]); hit["name"] = a["name"]; hit["lat"], hit["lon"] = lat, lon
        else:
            places.append({"name": a["name"], "alts": [], "kind": "ski", "lat": lat, "lon": lon, "ele": None, "prom": None,
                           "iso_wd": None, "pop": None, "links": 5, "wd": ""})

    # inside Land Tirol (or on its border)
    lat = np.array([p["lat"] for p in places]); lon = np.array([p["lon"] for p in places])
    keep = inside_or_near(lon, lat, rings, BORDER_M)
    places = [p for p, k in zip(places, keep) if k]
    print(f"inside Land Tirol (+{BORDER_M:.0f} m border): {len(places)}")

    # drop duplicate names of the same kind within 1.5 km (OSM double nodes, Wikidata duplicates)
    places.sort(key=lambda p: (-(p["links"] or 0), -(p["ele"] or 0)))
    dedup, last = [], {}
    for p in places:
        key = (p["kind"], normalize(p["name"]))
        if any(haversine_km(p["lat"], p["lon"], q["lat"], q["lon"]) < 1.5 for q in last.get(key, [])):
            continue
        last.setdefault(key, []).append(p); dedup.append(p)
    # a municipality and its own Ortschaft are one place to a reader: keep the town row
    towns = [p for p in dedup if p["kind"] == "town"]
    dup_village = lambda p: p["kind"] == "village" and any(normalize(t["name"]) == normalize(p["name"]) and haversine_km(p["lat"], p["lon"], t["lat"], t["lon"]) < 3 for t in towns)
    n0 = len(dedup); dedup = [p for p in dedup if not dup_village(p)]
    print(f"after same-name dedup: {len(dedup)} (dropped {len(places) - n0} same-kind, {n0 - len(dedup)} villages equal to their municipality)")
    places = dedup

    # ski areas listed twice (a hand-placed name and Wikidata's, or two Wikidata items for one resort) within 6 km
    # and sharing a distinctive word: keep the hand-placed / better-linked one
    skis = sorted([p for p in places if p["kind"] == "ski"], key=lambda p: (p["wd"] != "" and p["links"] < 5, -(p["links"] or 0)))
    stop = {"skigebiet", "ski", "am", "im", "in", "der", "die", "st", "bergbahn", "bergbahnen", "skizentrum"}
    words = lambda n: {w for w in normalize(n).split() if w not in stop and len(w) > 3}
    drop_ids, kept = set(), []
    for p in skis:
        if any(haversine_km(p["lat"], p["lon"], q["lat"], q["lon"]) < 6 and words(p["name"]) & words(q["name"]) for q in kept):
            drop_ids.add(id(p)); continue
        kept.append(p)
    if drop_ids:
        print(f"ski areas merged as duplicates: {sorted(p['name'] for p in skis if id(p) in drop_ids)}")
    places = [p for p in places if id(p) not in drop_ids]

    if snap is None:
        print("SUMMIT SNAP: OFF (--no-summit-snap) -- peaks stay on their source nodes")
    else:
        snap_summits([p for p in places if p["kind"] == "peak"], refresh=refresh, **snap)

    # topographic isolation among the peaks we hold (a lower bound at the border; Wikidata's P2659 wins if larger)
    pk = [p for p in places if p["kind"] == "peak" and p["ele"]]
    la = np.array([p["lat"] for p in pk]); lo = np.array([p["lon"] for p in pk]); el = np.array([p["ele"] for p in pk])
    for i, p in enumerate(pk):
        higher = el > el[i]
        iso = haversine_km(la[i], lo[i], la[higher], lo[higher]).min() if higher.any() else 60.0
        p["iso_km"] = round(max(float(iso), p["iso_wd"] or 0.0), 2)

    # tiers. The curated lift goes to the HIGHEST summit carrying a name only (OSM holds a second "Habicht" node).
    top_of = {}
    for p in places:
        if p["kind"] == "peak" and p["name"] in SKI_TOURING and (p["ele"] or 0) > (top_of.get(p["name"], {}).get("ele") or -1):
            top_of[p["name"]] = p
    missing = set(SKI_TOURING)
    for p in places:
        k, prom, iso, links, pop = p["kind"], p["prom"] or 0, p.get("iso_km") or 0, p["links"] or 0, p["pop"] or 0
        if k == "peak":
            t = 1 if prom >= 900 or iso >= 12 else 2 if prom >= 400 or iso >= 5 or links >= 8 else 3 if prom >= 150 or iso >= 2 or links >= 3 else 4
            if top_of.get(p["name"]) is p:
                t = min(t, SKI_TOURING[p["name"]]); missing.discard(p["name"])
        elif k == "ski":
            t = 1 if links >= 6 else 2
        elif k == "town":
            t = 1 if pop >= 10000 else 2 if pop >= 2500 else 3
        elif k == "village":
            t = 2 if links >= 12 else 3   # hamlets that matter for touring (Praxmar, Lüsens, Vent) stay at 3: close-up
        elif k in ("valley", "glacier"):
            t = 2 if links >= 8 else 3 if links >= 2 else 4
        else:  # hut, pass, lake
            t = 3 if links >= 3 else 4
        p["tier"] = t
    if missing:
        print(f"SKI_TOURING names not found (check spelling or the OSM extract): {sorted(missing)}")

    items = []
    for p in sorted(places, key=lambda p: (p["tier"], p["kind"], p["name"].casefold())):
        terms = [normalize(p["name"])]
        for a in [p["name"]] + p["alts"]:   # German transliteration: "oetztal" finds Ötztal, "suedtirol" Südtirol
            if any(c in a for c in "äöüÄÖÜ"):
                n = normalize(a.replace("ä", "ae").replace("ö", "oe").replace("ü", "ue").replace("Ä", "Ae").replace("Ö", "Oe").replace("Ü", "Ue"))
                if n not in terms:
                    terms.append(n)
        for a in p["alts"]:
            n = normalize(a)
            if n and n not in terms:
                terms.append(n)
        items.append([p["name"], "|".join(terms), p["kind"], round(p["lat"], 5), round(p["lon"], 5),
                      int(round(p["ele"])) if p["ele"] else 0, int(round(p["prom"])) if p["prom"] else 0,
                      p.get("iso_km") or 0, p["tier"], p["wd"]])
    counts = {}
    for it in items:
        counts.setdefault(it[2], [0, 0, 0, 0])[it[8] - 1] += 1
    for k, c in sorted(counts.items()):
        print(f"  {k:8s} tiers 1-4: {c}")
    return {
        "version": 1,
        "area": "Land Tirol, the whole state incl. East Tyrol (OSM relation 52343), plus places within 350 m of its border",
        "attribution": "Places: Wikidata (CC0) and (c) OpenStreetMap contributors (ODbL).",
        "tiers": "1 = shown from far away ... 4 = only close up; decided in scripts/build_tirol_places.py",
        "fields": FIELDS,
        "items": items,
    }


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--refresh", action="store_true", help="refetch the cached sources")
    ap.add_argument("--terrain-root", default=TERRAIN_ROOT, help="forecast terrain tree holding index.json and detail/ (5 m quarters)")
    ap.add_argument("--glo30-dir", type=Path, default=GLO30_DIR, help="Copernicus GLO-30 1-degree COG tiles (the ground outside the 5 m quarters)")
    ap.add_argument("--no-summit-snap", action="store_true", help="leave peaks on their source nodes (prints that it did)")
    a = ap.parse_args()
    out = build(a.refresh, None if a.no_summit_snap else {"root": a.terrain_root, "glo30": a.glo30_dir})
    OUT.parent.mkdir(parents=True, exist_ok=True)
    enc = json.dumps(out, ensure_ascii=False, separators=(",", ":")) + "\n"
    OUT.write_text(enc)
    print(f"wrote {OUT.relative_to(ROOT)}: {len(out['items'])} places, {len(enc.encode()):,} bytes")


if __name__ == "__main__":
    main()
