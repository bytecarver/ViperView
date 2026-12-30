"""Separate the landing gear of a .glb aircraft model into its own nodes, so the viewer can hide it.

Usage: python split_gear.py input.glb output.glb [--max-tris 1500] [--pad 1.0]

How it works (glTF space, +Y up):
 1. Splits every mesh primitive into connected pieces ("islands") of triangles.
 2. Islands touching the ground line (bottom 3% of the model height) are wheels; their horizontal
    footprints, padded by --pad metres and merged, are the gear zones.
 3. In each zone, the lowest big structure (an island with more than --max-tris triangles: fuselage,
    wing) sets the ceiling. Every small island inside the zone that hangs below that ceiling is gear:
    wheels, struts, gear doors.
 4. Gear triangles are moved into new primitives under new child nodes named GearDown_1, GearDown_2, ...
    The original vertex data is shared, so the file grows only by the new index lists.
Prints the node names to put in models.json "gearDownNodes".
"""
import argparse
import json
import struct
from pathlib import Path

FMT = {5121: "B", 5123: "H", 5125: "I", 5126: "f"}


def read_glb(path):
    data = path.read_bytes()
    assert data[:4] == b"glTF", "only .glb is supported"
    off, js, binc = 12, None, b""
    while off < len(data):
        ln, typ = struct.unpack_from("<II", data, off)
        chunk = data[off + 8: off + 8 + ln]
        if typ == 0x4E4F534A:
            js = json.loads(chunk)
        elif typ == 0x004E4942:
            binc = chunk
        off += 8 + ln
    return js, bytearray(binc)


def write_glb(path, js, binc):
    j = json.dumps(js, separators=(",", ":")).encode()
    j += b" " * (-len(j) % 4)
    binc += b"\0" * (-len(binc) % 4)
    total = 12 + 8 + len(j) + 8 + len(binc)
    out = struct.pack("<III", 0x46546C67, 2, total) + struct.pack("<II", len(j), 0x4E4F534A) + j
    out += struct.pack("<II", len(binc), 0x004E4942) + bytes(binc)
    path.write_bytes(out)


def read_accessor(js, binc, idx):
    a = js["accessors"][idx]
    bv = js["bufferViews"][a["bufferView"]]
    f = FMT[a["componentType"]]
    n = {"SCALAR": 1, "VEC3": 3}[a["type"]]
    size = struct.calcsize(f)
    start = bv.get("byteOffset", 0) + a.get("byteOffset", 0)
    stride = bv.get("byteStride") or size * n
    return [struct.unpack_from("<" + f * n, binc, start + i * stride) for i in range(a["count"])]


def matmul(a, b):
    return [[sum(a[i][k] * b[k][j] for k in range(4)) for j in range(4)] for i in range(4)]


def node_matrix(n):
    if "matrix" in n:
        m = n["matrix"]
        return [[m[c * 4 + r] for c in range(4)] for r in range(4)]
    tx, ty, tz = n.get("translation", [0, 0, 0])
    x, y, z, w = n.get("rotation", [0, 0, 0, 1])
    s = n.get("scale", [1, 1, 1])
    r = [[1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
         [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
         [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)]]
    return [[r[i][0] * s[0], r[i][1] * s[1], r[i][2] * s[2], (tx, ty, tz)[i]] for i in range(3)] + [[0, 0, 0, 1]]


def collect_islands(js, binc):
    """Returns (islands, parent_of_node). Each island: node, prim index, triangle starts, world bbox."""
    islands, parents = [], {}
    ident = [[1 if i == j else 0 for j in range(4)] for i in range(4)]

    def walk(ni, parent):
        node = js["nodes"][ni]
        m = matmul(parent, node_matrix(node))
        for c in node.get("children", []):
            parents[c] = ni
        if "mesh" in node:
            for pi, prim in enumerate(js["meshes"][node["mesh"]]["primitives"]):
                if "indices" not in prim or prim.get("mode", 4) != 4:
                    continue
                pos = read_accessor(js, binc, prim["attributes"]["POSITION"])
                W = [(m[0][0] * x + m[0][1] * y + m[0][2] * z + m[0][3],
                      m[1][0] * x + m[1][1] * y + m[1][2] * z + m[1][3],
                      m[2][0] * x + m[2][1] * y + m[2][2] * z + m[2][3]) for x, y, z in pos]
                idx = [i[0] for i in read_accessor(js, binc, prim["indices"])]
                par = list(range(len(pos)))

                def find(a):
                    while par[a] != a:
                        par[a] = par[par[a]]
                        a = par[a]
                    return a

                for t in range(0, len(idx), 3):
                    a = find(idx[t])
                    par[find(idx[t + 1])] = a
                    par[find(idx[t + 2])] = a
                groups = {}
                for t in range(0, len(idx), 3):
                    groups.setdefault(find(idx[t]), []).append(t)
                for tris in groups.values():
                    vs = {idx[t + k] for t in tris for k in range(3)}
                    xs = [W[v][0] for v in vs]; ys = [W[v][1] for v in vs]; zs = [W[v][2] for v in vs]
                    islands.append({"node": ni, "prim": pi, "tris": tris, "idx": idx,
                                    "x0": min(xs), "x1": max(xs), "y0": min(ys), "y1": max(ys),
                                    "z0": min(zs), "z1": max(zs)})
        for c in node.get("children", []):
            walk(c, m)

    for ni in js["scenes"][js.get("scene", 0)]["nodes"]:
        walk(ni, ident)
    return islands, parents


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("input", type=Path)
    ap.add_argument("output", type=Path)
    ap.add_argument("--max-tris", type=int, default=1500, help="islands bigger than this are structure, never gear")
    ap.add_argument("--pad", type=float, default=1.0, help="metres added around the wheel footprints")
    args = ap.parse_args()

    js, binc = read_glb(args.input)
    islands, _ = collect_islands(js, binc)
    Y0 = min(i["y0"] for i in islands)
    H = max(i["y1"] for i in islands) - Y0

    # 1-2. wheel footprints -> merged gear zones
    zones = []
    for i in islands:
        if i["y0"] - Y0 < 0.03 * H and len(i["tris"]) <= args.max_tris:
            z = [i["x0"] - args.pad, i["x1"] + args.pad, i["z0"] - args.pad, i["z1"] + args.pad]
            for other in zones:
                if z[0] <= other[1] and other[0] <= z[1] and z[2] <= other[3] and other[2] <= z[3]:
                    other[:] = [min(z[0], other[0]), max(z[1], other[1]), min(z[2], other[2]), max(z[3], other[3])]
                    break
            else:
                zones.append(z)
    # merge zones that grew into each other
    merged = True
    while merged:
        merged = False
        for a in range(len(zones)):
            for b in range(a + 1, len(zones)):
                p, q = zones[a], zones[b]
                if p[0] <= q[1] and q[0] <= p[1] and p[2] <= q[3] and q[2] <= p[3]:
                    zones[a] = [min(p[0], q[0]), max(p[1], q[1]), min(p[2], q[2]), max(p[3], q[3])]
                    del zones[b]
                    merged = True
                    break
            if merged:
                break

    # 3. per zone: ceiling = bottom of the big structure above it; small islands below it are gear
    gear = set()
    for (x0, x1, z0, z1) in zones:
        inside = lambda i: i["x0"] >= x0 and i["x1"] <= x1 and i["z0"] >= z0 and i["z1"] <= z1
        overlaps = lambda i: i["x0"] <= x1 and x0 <= i["x1"] and i["z0"] <= z1 and z0 <= i["z1"]
        big = [i["y0"] for i in islands if len(i["tris"]) > args.max_tris and overlaps(i) and i["y1"] - Y0 > 0.2 * H]
        ceiling = min(big) if big else Y0 + 0.35 * H
        n = 0
        for k, i in enumerate(islands):
            if len(i["tris"]) <= args.max_tris and inside(i) and i["y1"] <= ceiling + 0.01 * H:
                gear.add(k); n += 1
        print(f"zone x {x0:6.1f}..{x1:6.1f}  z {z0:6.1f}..{z1:6.1f}  ceiling {(ceiling - Y0) / H:.2f}  gear pieces {n}")

    # 4. rebuild primitives: kept triangles stay, gear triangles go to new GearDown_n child nodes
    by_prim = {}
    for k, i in enumerate(islands):
        by_prim.setdefault((i["node"], i["prim"]), {"idx": i["idx"], "keep": [], "gear": []})
        by_prim[(i["node"], i["prim"])]["gear" if k in gear else "keep"].extend(i["tris"])

    def add_indices(values):
        off = len(binc) + (-len(binc) % 4)
        binc.extend(b"\0" * (off - len(binc)))
        binc.extend(struct.pack("<%dI" % len(values), *values))
        js["bufferViews"].append({"buffer": 0, "byteOffset": off, "byteLength": 4 * len(values), "target": 34963})
        js["accessors"].append({"bufferView": len(js["bufferViews"]) - 1, "componentType": 5125,
                                "count": len(values), "type": "SCALAR"})
        return len(js["accessors"]) - 1

    names, gear_prims = [], {}
    for (ni, pi), d in by_prim.items():
        if not d["gear"]:
            continue
        prim = js["meshes"][js["nodes"][ni]["mesh"]]["primitives"][pi]
        keep = [d["idx"][t + k] for t in sorted(d["keep"]) for k in range(3)]
        gtri = [d["idx"][t + k] for t in sorted(d["gear"]) for k in range(3)]
        gp = dict(prim)
        gp["indices"] = add_indices(gtri)
        gear_prims.setdefault(ni, []).append(gp)
        if keep:
            prim["indices"] = add_indices(keep)
        else:
            prim["indices"] = add_indices([0, 0, 0])  # degenerate placeholder keeps the mesh valid
    meshes_to_fix = set()
    for ni, prims in gear_prims.items():
        js["meshes"].append({"name": f"GearDown_mesh_{len(names) + 1}", "primitives": prims})
        name = f"GearDown_{len(names) + 1}"
        js["nodes"].append({"name": name, "mesh": len(js["meshes"]) - 1})
        js["nodes"][ni].setdefault("children", []).append(len(js["nodes"]) - 1)
        names.append(name)
        meshes_to_fix.add(js["nodes"][ni]["mesh"])

    js["buffers"][0]["byteLength"] = len(binc) + (-len(binc) % 4)
    write_glb(args.output, js, binc)
    total = sum(len(i["tris"]) for i in islands)
    moved = sum(len(islands[k]["tris"]) for k in gear)
    print(f"moved {moved} of {total} triangles ({100 * moved / total:.1f}%) into: {json.dumps(names)}")
    print(f"wrote {args.output}")


if __name__ == "__main__":
    main()
