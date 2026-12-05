from pathlib import Path, PurePosixPath
from collections import Counter, defaultdict
from copy import deepcopy
import json, sys, zipfile, shutil, tempfile, heapq
from shapely.geometry import shape, mapping, Point, LineString, MultiLineString
from shapely.ops import transform
from shapely.strtree import STRtree
from pyproj import Transformer
import geopandas as gpd

BASE = Path(sys.argv[1])
WALK = BASE / "walk"
SAFE = BASE / "safetyandcrime"
archive = sorted(WALK.glob("*UNA*zip"), key=lambda p: p.stat().st_mtime)[-1]
z = zipfile.ZipFile(archive)

def zip_geo(prefix, contains="QGIS/"):
    matches = [n for n in z.namelist()
               if n.endswith(".geojson") and PurePosixPath(n).name.startswith(prefix)
               and contains in n]
    if prefix == "00_":
        matches = [n for n in matches if json.loads(z.read(n)).get("features", [{}])[0].get("properties", {}).get("gu")]
    if len(matches) != 1:
        raise RuntimeError(f"expected one {prefix} GeoJSON, found {len(matches)}")
    return json.loads(z.read(matches[0])), matches[0]

boundary_data, boundary_name = zip_geo("00_", "QGIS/")
boundary_geom = shape(boundary_data["features"][0]["geometry"])
to_m = Transformer.from_crs("EPSG:4326", "EPSG:5179", always_xy=True).transform
to_ll = Transformer.from_crs("EPSG:5179", "EPSG:4326", always_xy=True).transform
boundary_m = transform(to_m, boundary_geom)
facility_area = boundary_m.buffer(300)
stop_area = boundary_m.buffer(1600)

routes_data, routes_name = zip_geo("05_", "QGIS/")
stops_data, stops_name = zip_geo("03_", "QGIS/")
cctv_data, cctv_name = zip_geo("06_CCTV", "QGIS/")
layer06 = [n for n in z.namelist() if n.endswith(".geojson") and PurePosixPath(n).name.startswith("06_") and "QGIS/" in n]
light_name = next(n for n in layer06 if "CCTV" not in PurePosixPath(n).name)
lights_data = json.loads(z.read(light_name))

def load_geo(filename):
    with open(SAFE / filename, "r", encoding="utf-8-sig") as f:
        return json.load(f)

def get_props(feature):
    return feature.get("properties") or {}

def point_geom(feature):
    geom = feature.get("geometry")
    if not geom or geom.get("type") != "Point":
        return None
    try:
        p = shape(geom)
        if p.is_empty or not all(map(lambda v: abs(v) < 1000, p.coords[0])):
            return None
        return p
    except Exception:
        return None

# All selected map points are filtered to Gwanak and a 300m surrounding buffer.
# Environmental points come from the same 12/05 UNA export used for link gaps.
facility_candidates = []
def add_point_source(data, category, source, label, approx=False):
    for feat in data.get("features", []):
        p = point_geom(feat)
        if p is None:
            continue
        pm = transform(to_m, p)
        if not facility_area.intersects(pm):
            continue
        props = get_props(feat)
        count = props.get("n") or props.get("recordCount") or props.get("siteCount") or 1
        try:
            count = max(1, int(float(count)))
        except Exception:
            count = 1
        detail = {
            "category": category, "label": label, "source": source,
            "aggregate_count": count, "coordinate_approx": bool(approx)
        }
        for key in ("name", "address", "roadAddress", "district", "gu", "cameraCount",
                    "installYm", "siteCount", "status", "operationStatus",
                    "coordinateSource", "location", "purpose", "type"):
            value = props.get(key)
            if value not in (None, ""):
                detail[key] = value
        facility_candidates.append((p, detail))

def add_map_source(filename, category, label, approx=False):
    add_point_source(load_geo(filename), category, filename, label, approx)

add_point_source(cctv_data, "cctv", "UNA 12/05 QGIS 06 CCTV", "방범 CCTV")
add_point_source(lights_data, "security_light", "UNA 12/05 QGIS 06 lighting", "보안등")
add_map_source("safety_bells.geojson", "emergency_bell", "전국 안전비상벨 표준데이터, 서울 추출")
add_map_source("safety_bells_restored.geojson", "emergency_bell", "주소 재검증 보완 후보", True)
add_map_source("safe_houses.geojson", "safe_house", "전국 안심지킴이집 표준데이터")
add_map_source("police.geojson", "police", "경찰청 지구대·파출소 주소, 좌표변환")
add_map_source("convenience_stores.geojson", "convenience_store", "소상공인시장진흥공단 상가정보")

# Combine same-category points at identical coordinates for clean rendering.
dedup = {}
for p, props in facility_candidates:
    key = (props["category"], round(p.x, 7), round(p.y, 7))
    if key in dedup:
        dedup[key]["properties"]["aggregate_count"] += props["aggregate_count"]
        dedup[key]["properties"]["coordinate_approx"] |= props["coordinate_approx"]
    else:
        dedup[key] = {"type": "Feature", "geometry": mapping(p), "properties": props}
facilities = list(dedup.values())

# Direct-help distance is recalculated over the current pedestrian graph.
# Bell/safe-house points snap to their nearest walk link; Dijkstra distances include the snap offset.
help_features = [f for f in facilities if f["properties"]["category"] in ("emergency_bell", "safe_house")]
help_geoms = [transform(to_m, shape(f["geometry"])) for f in help_features]
if not help_geoms:
    raise RuntimeError("no direct-help points in the selected Gwanak analysis area")

gpkg_member = next(n for n in z.namelist() if n.endswith("network_repaired.gpkg"))
with tempfile.TemporaryDirectory() as temp_dir:
    gpkg_path = Path(temp_dir) / "network_repaired.gpkg"
    gpkg_path.write_bytes(z.read(gpkg_member))
    network_gdf = gpd.read_file(gpkg_path)

network_edges = []
edges_by_id = {}
graph = defaultdict(list)
for _, row in network_gdf.iterrows():
    try:
        edge_id = int(row.iloc[0])
    except Exception:
        continue
    line = row.geometry
    if line is None or line.is_empty or line.geom_type != "LineString":
        continue
    length = float(line.length)
    if length <= 0:
        continue
    u = tuple(round(v, 2) for v in line.coords[0])
    v = tuple(round(v, 2) for v in line.coords[-1])
    edge = {"id": edge_id, "geom": line, "u": u, "v": v, "length": length}
    network_edges.append(edge)
    edges_by_id[edge_id] = edge
    graph[u].append((v, length))
    graph[v].append((u, length))

network_geoms = [edge["geom"] for edge in network_edges]
network_tree = STRtree(network_geoms)
same_edge_source = {}
node_distance = {}
queue = []
for help_feature, help_point in zip(help_features, help_geoms):
    edge_idx = int(network_tree.nearest(help_point))
    edge = network_edges[edge_idx]
    along = float(edge["geom"].project(help_point))
    snapped = edge["geom"].interpolate(along)
    off_network = float(help_point.distance(snapped))
    same_edge_source[edge["id"]] = min(same_edge_source.get(edge["id"], float("inf")), off_network)
    for node, cost in ((edge["u"], off_network + along),
                       (edge["v"], off_network + edge["length"] - along)):
        if cost < node_distance.get(node, float("inf")):
            node_distance[node] = cost
            heapq.heappush(queue, (cost, node))

while queue:
    distance, node = heapq.heappop(queue)
    if distance != node_distance.get(node):
        continue
    for neighbor, edge_length in graph.get(node, []):
        candidate = distance + edge_length
        if candidate < node_distance.get(neighbor, float("inf")):
            node_distance[neighbor] = candidate
            heapq.heappush(queue, (candidate, neighbor))

route_features = []
nodes = {}
for original in routes_data.get("features", []):
    feat = deepcopy(original)
    if not original.get("geometry"):
        continue
    geom = shape(feat["geometry"])
    if geom.is_empty:
        continue
    edge = edges_by_id.get(int(feat["properties"]["link_id"]))
    distance_candidates = []
    if edge:
        distance_candidates.extend((node_distance.get(edge["u"], float("inf")),
                                    node_distance.get(edge["v"], float("inf")),
                                    same_edge_source.get(edge["id"], float("inf"))))
    best_distance = min(distance_candidates) if distance_candidates else float("inf")
    feat["properties"]["direct_help_near_m"] = round(best_distance, 1) if best_distance < float("inf") else None
    feat["properties"]["direct_help_nearest_type"] = "비상벨·안심지킴이집 보행망 거리"
    feat["properties"]["environment_gap"] = bool(feat["properties"].get("gap"))
    route_features.append(feat)
    lines = list(geom.geoms) if isinstance(geom, MultiLineString) else [geom]
    flow = float(feat["properties"].get("flow") or 0)
    for line in lines:
        if not isinstance(line, LineString) or len(line.coords) < 2:
            continue
        for xy in (line.coords[0], line.coords[-1]):
            key = (round(xy[0], 7), round(xy[1], 7))
            rec = nodes.setdefault(key, {"degree": 0, "flow_max": 0.0})
            rec["degree"] += 1
            rec["flow_max"] = max(rec["flow_max"], flow)

stop_features = []
for feat in stops_data.get("features", []):
    p = point_geom(feat)
    if p is None or not stop_area.intersects(transform(to_m, p)):
        continue
    props = get_props(feat)
    mode = str(props.get("type", "")).lower()
    owl_value = props.get("owl", False)
    night_bus = owl_value is True or str(owl_value).lower() in ("true", "1", "yes")
    new_props = {
        "mode": mode, "night_bus": night_bus,
        "name": props.get("name", ""),
        "uid": props.get("uid", ""),
        "alight_night": float(props.get("alight_night") or 0),
        "a23": float(props.get("a23") or 0),
        "a00": float(props.get("a00") or 0),
        "a01": float(props.get("a01") or 0),
        "inside_gwanak": bool(props.get("in_gu", False)),
        "snap_m": float(props.get("snap_m") or 0)
    }
    stop_features.append({"type": "Feature", "geometry": mapping(p), "properties": new_props})

def write_fc(path, features, name):
    fc = {"type": "FeatureCollection", "name": name, "features": features}
    with open(SAFE / path, "w", encoding="utf-8") as f:
        json.dump(fc, f, ensure_ascii=False, separators=(",", ":"))

# Keep a byte-for-byte fallback copy of the old facility-only page.
old_index = SAFE / "index.html"
backup = SAFE / "index_시설분포_백업_20261205.html"
if old_index.exists() and not backup.exists():
    shutil.copy2(old_index, backup)

write_fc("walk_links_gwanak.geojson", route_features, "Gwanak modeled night walking links")
write_fc("transit_stops_gwanak.geojson", stop_features, "Gwanak night transit alighting points")
node_features = []
for (x, y), val in nodes.items():
    node_features.append({"type":"Feature","geometry":{"type":"Point","coordinates":[x,y]},
                          "properties":{"degree":val["degree"],"max_link_flow":round(val["flow_max"],1)}})
write_fc("walk_nodes_gwanak.geojson", node_features, "Endpoints of modeled walk links")
write_fc("safety_facilities_gwanak.geojson", facilities, "Gwanak safety facilities and context")
write_fc("gwanak_boundary.geojson", boundary_data.get("features", []), "Gwanak boundary")

counts = Counter(f["properties"]["category"] for f in facilities)
stops_count = Counter((f["properties"]["mode"], f["properties"]["night_bus"]) for f in stop_features)
env_gaps = sum(f["properties"]["environment_gap"] for f in route_features)
direct_counts = {t:sum(f["properties"]["direct_help_near_m"] > t for f in route_features) for t in (25,50,100,200)}
high = [f for f in route_features if float(f["properties"].get("flow_pct") or 0) >= 75]
high_env = sum(f["properties"]["environment_gap"] for f in high)
print("LATEST_PACKAGE", archive.name)
print("SOURCES", PurePosixPath(routes_name).name, PurePosixPath(stops_name).name)
print("LINKS", len(route_features), "NODES", len(node_features), "ENVIRONMENT_GAP_LINKS", env_gaps,
      "HIGH_FLOW_ENV_GAPS", high_env)
print("DIRECT_HELP_GAP_LINKS", direct_counts)
print("TRANSIT", dict(stops_count))
print("FACILITIES", dict(counts))






