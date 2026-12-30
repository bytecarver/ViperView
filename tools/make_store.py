"""Generate simple, real-size store models (missiles, bombs, tanks, pods) as .glb files.

Each model is a body of revolution with optional fin sets, one flat colour, nose along glTF +Z and
centred on its middle, so models.json needs heading 0 and scale 1.

Usage: python make_store.py [out_dir]          (default: ../models next to this script)
"""
import json
import math
import struct
import sys
from pathlib import Path

SEG = 20  # facets around the body


def body(profile):
    """profile: list of (z, r) from tail to nose. Returns positions, normals, indices."""
    pos, nor, idx = [], [], []
    for i, (z, r) in enumerate(profile):
        # normal from the profile slope (dr/dz)
        z0, r0 = profile[max(i - 1, 0)]
        z1, r1 = profile[min(i + 1, len(profile) - 1)]
        dz, dr = z1 - z0, r1 - r0
        ln = math.hypot(dz, dr) or 1
        nr, nz = dz / ln, -dr / ln
        for k in range(SEG + 1):
            a = 2 * math.pi * k / SEG
            pos.append((r * math.cos(a), r * math.sin(a), z))
            nor.append((nr * math.cos(a), nr * math.sin(a), nz))
    row = SEG + 1
    for i in range(len(profile) - 1):
        for k in range(SEG):
            a, b = i * row + k, i * row + k + 1
            c, d = a + row, b + row
            idx += [a, c, b, b, c, d]
    # caps
    for end, flip in ((0, True), (len(profile) - 1, False)):
        z, r = profile[end]
        if r < 1e-4:
            continue
        centre = len(pos)
        pos.append((0, 0, z)); nor.append((0, 0, -1 if flip else 1))
        for k in range(SEG):
            a, b = end * row + k, end * row + k + 1
            idx += [centre, b, a] if flip else [centre, a, b]
    return pos, nor, idx


def radius_at(profile, z):
    for (z0, r0), (z1, r1) in zip(profile, profile[1:]):
        if z0 <= z <= z1:
            return r0 + (r1 - r0) * (z - z0) / ((z1 - z0) or 1)
    return profile[-1][1]


def fins(profile, z_te, z_le, span, tip_chord, sweep, angles):
    """Flat fins (double-sided material). Root from z_te..z_le on the body, tip chord at +span."""
    pos, nor, idx = [], [], []
    for ang in angles:
        a = math.radians(ang)
        ux, uy = math.cos(a), math.sin(a)      # outward
        nx, ny = -uy, ux                         # fin plane normal
        r0 = radius_at(profile, (z_te + z_le) / 2)
        tip_le = z_le - sweep
        tip_te = tip_le - tip_chord
        quad = [(r0, z_te), (r0, z_le), (r0 + span, tip_le), (r0 + span, tip_te)]
        base = len(pos)
        for rr, z in quad:
            pos.append((ux * rr, uy * rr, z)); nor.append((nx, ny, 0))
        idx += [base, base + 1, base + 2, base, base + 2, base + 3]
    return pos, nor, idx


def merge(parts):
    pos, nor, idx = [], [], []
    for p, n, i in parts:
        off = len(pos)
        pos += p; nor += n; idx += [off + k for k in i]
    return pos, nor, idx


def ogive(z_base, z_tip, r, steps=6, blunt=0.0):
    """Nose from radius r at z_base to a point (or blunt radius) at z_tip."""
    out = []
    for s in range(1, steps + 1):
        f = s / steps
        out.append((z_base + (z_tip - z_base) * f, max(r * math.sqrt(max(0.0, 1 - f * f)), blunt * r if s < steps else blunt * r)))
    return out


def spindle(length, d, steps=10, tail_frac=0.35, nose_frac=0.3):
    """Fuel-tank shape: rounded nose, straight middle, long tapered tail."""
    r, L = d / 2, length
    zt, zn = -L / 2, L / 2
    prof = [(zt, 0.04 * r)]
    for s in range(1, steps + 1):
        f = s / steps
        prof.append((zt + tail_frac * L * f, r * math.sin(f * math.pi / 2)))
    prof.append((zn - nose_frac * L, r))
    for s in range(1, steps + 1):
        f = s / steps
        prof.append((zn - nose_frac * L + nose_frac * L * f, r * math.cos(f * math.pi / 2) if s < steps else 0.0))
    return prof


def write_glb(path, pos, nor, idx, color, metallic=0.2, rough=0.55):
    pb = b"".join(struct.pack("<3f", *p) for p in pos)
    nb = b"".join(struct.pack("<3f", *n) for n in nor)
    ib = b"".join(struct.pack("<I", i) for i in idx)
    binc = pb + nb + ib
    lo = [min(p[k] for p in pos) for k in range(3)]
    hi = [max(p[k] for p in pos) for k in range(3)]
    js = {
        "asset": {"version": "2.0", "generator": "bms-replay make_store.py"},
        "scene": 0, "scenes": [{"nodes": [0]}], "nodes": [{"mesh": 0, "name": path.stem}],
        "meshes": [{"primitives": [{"attributes": {"POSITION": 0, "NORMAL": 1}, "indices": 2, "material": 0}]}],
        "materials": [{"doubleSided": True, "pbrMetallicRoughness": {
            "baseColorFactor": list(color) + [1], "metallicFactor": metallic, "roughnessFactor": rough}}],
        "buffers": [{"byteLength": len(binc)}],
        "bufferViews": [
            {"buffer": 0, "byteOffset": 0, "byteLength": len(pb), "target": 34962},
            {"buffer": 0, "byteOffset": len(pb), "byteLength": len(nb), "target": 34962},
            {"buffer": 0, "byteOffset": len(pb) + len(nb), "byteLength": len(ib), "target": 34963},
        ],
        "accessors": [
            {"bufferView": 0, "componentType": 5126, "count": len(pos), "type": "VEC3", "min": lo, "max": hi},
            {"bufferView": 1, "componentType": 5126, "count": len(nor), "type": "VEC3"},
            {"bufferView": 2, "componentType": 5125, "count": len(idx), "type": "SCALAR"},
        ],
    }
    j = json.dumps(js, separators=(",", ":")).encode()
    j += b" " * (-len(j) % 4)
    binc += b"\0" * (-len(binc) % 4)
    out = struct.pack("<3I", 0x46546C67, 2, 12 + 8 + len(j) + 8 + len(binc))
    out += struct.pack("<2I", len(j), 0x4E4F534A) + j + struct.pack("<2I", len(binc), 0x004E4942) + binc
    path.write_bytes(out)
    print(f"{path.name}: {len(pos)} vertices, length {hi[2] - lo[2]:.2f} m, diameter {hi[0] - lo[0]:.2f} m")


WHITE = (0.86, 0.87, 0.86)
OLIVE = (0.30, 0.33, 0.24)
GREY = (0.58, 0.61, 0.64)
DARK = (0.40, 0.42, 0.45)
X = (45, 135, 225, 315)
PLUS = (0, 90, 180, 270)


def missile(L, d, nose):
    r = d / 2
    return [(-L / 2, r * 0.9), (-L / 2 + 0.05, r)] + [(L / 2 - nose, r)] + ogive(L / 2 - nose, L / 2, r, blunt=0.15)


def build(out):
    # AGM-88 HARM: 4.17 m, 254 mm, mid-body delta wings and tail fins.
    p = missile(4.17, 0.254, 0.75)
    write_glb(out / "agm88.glb", *merge([body(p), fins(p, -0.05, 0.75, 0.30, 0.12, 0.45, X),
                                          fins(p, -2.05, -1.65, 0.22, 0.20, 0.15, X)]), WHITE)
    # GBU-12 Paveway II: Mk 82 body (273 mm), long seeker nose, canards, large tail wings; 3.27 m.
    p = [(-1.63, 0.10), (-1.45, 0.137), (0.35, 0.137)] + [(0.45, 0.12), (0.6, 0.075), (1.45, 0.075), (1.55, 0.06), (1.64, 0.0)]
    write_glb(out / "gbu12.glb", *merge([body(p), fins(p, 0.95, 1.2, 0.12, 0.12, 0.05, X),
                                          fins(p, -1.63, -1.1, 0.30, 0.25, 0.25, X)]), OLIVE)
    # CBU-105 (SUU-64/66 dispenser with WCMD tail): 2.34 m, 400 mm.
    p = [(-1.17, 0.12), (-0.85, 0.2), (0.75, 0.2)] + ogive(0.75, 1.17, 0.2, blunt=0.2)
    write_glb(out / "cbu105.glb", *merge([body(p), fins(p, -1.17, -0.75, 0.18, 0.25, 0.1, X)]), OLIVE)
    # External fuel tanks.
    p = spindle(4.6, 0.66)
    write_glb(out / "tank300.glb", *body(p), GREY)
    p = spindle(5.0, 0.72)
    write_glb(out / "tank370.glb", *merge([body(p), fins(p, -2.45, -1.95, 0.18, 0.2, 0.25, (0, 120, 240))]), GREY)
    p = spindle(4.3, 0.84)
    write_glb(out / "tank600.glb", *body(p), GREY)
    # Pods: navigation (AAQ-13), targeting (AAQ-14 / -28 / -33), ECM (ALQ-131 / -184 / -119), HTS (ASQ-213).
    p = [(-1.0, 0.1), (-0.9, 0.155), (0.85, 0.155), (0.95, 0.13), (1.0, 0.0)]
    write_glb(out / "pod_nav.glb", *body(p), DARK)
    p = [(-1.2, 0.08), (-1.05, 0.16), (0.95, 0.16)] + ogive(0.95, 1.2, 0.16, blunt=0.0)
    write_glb(out / "pod_tgt.glb", *body(p), DARK)
    p = [(-1.95, 0.05)] + [(-1.95 + 0.3 * s / 4, 0.15 * math.sin(s / 4 * math.pi / 2)) for s in range(1, 5)] + \
        [(1.65, 0.15)] + ogive(1.65, 1.95, 0.15, blunt=0.0)
    write_glb(out / "pod_ecm.glb", *body(p), GREY)
    p = [(-0.7, 0.05), (-0.6, 0.11), (0.55, 0.11), (0.7, 0.0)]
    write_glb(out / "pod_hts.glb", *body(p), DARK)


if __name__ == "__main__":
    out = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(__file__).resolve().parent.parent / "models"
    build(out)
