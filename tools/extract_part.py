"""Make a .glb whose model sits on the origin, optionally keeping only one named part.

Usage:
  python extract_part.py in.glb out.glb                  # whole model, re-centred
  python extract_part.py in.glb out.glb --node "AIM-9"   # only the first node whose name contains this text
  python extract_part.py in.glb out.glb --list           # show the node tree
Options: --bottom  put the lowest point on y=0 instead of centring (ground vehicles).

Why: some models are modelled far from their own origin (Cesium then draws them hundreds of metres
from the real position), and some files contain several models side by side (weapon sets).
The vertex data is not touched: a new root node carries the parent transforms plus the shift.
Unused nodes stay in the file but are no longer part of the scene.
"""
import argparse
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import split_gear as sg  # noqa: E402


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("input", type=Path)
    ap.add_argument("output", type=Path, nargs="?")
    ap.add_argument("--node", help="keep only the first node whose name contains this text")
    ap.add_argument("--bottom", action="store_true", help="lowest point on y=0 (default: centre on origin)")
    ap.add_argument("--list", action="store_true")
    args = ap.parse_args()

    js, binc = sg.read_glb(args.input)
    nodes = js["nodes"]
    parent = {c: i for i, n in enumerate(nodes) for c in n.get("children", [])}
    roots = js["scenes"][js.get("scene", 0)]["nodes"]

    if args.list:
        def show(i, d):
            print("  " * d + nodes[i].get("name", f"#{i}") + ("  [mesh]" if "mesh" in nodes[i] else ""))
            for c in nodes[i].get("children", []):
                show(c, d + 1)
        for r in roots:
            show(r, 0)
        return

    if args.node:
        pick = next((i for i, n in enumerate(nodes) if args.node.lower() in n.get("name", "").lower()), None)
        if pick is None:
            raise SystemExit(f"no node name contains {args.node!r}")
        keep = [pick]
    else:
        keep = list(roots)

    ident = [[1 if i == j else 0 for j in range(4)] for i in range(4)]

    def world_of_parent(i):
        chain, p = [], parent.get(i)
        while p is not None:
            chain.append(p)
            p = parent.get(p)
        m = ident
        for p in reversed(chain):
            m = sg.matmul(m, sg.node_matrix(nodes[p]))
        return m

    base = world_of_parent(keep[0]) if args.node else ident
    lo, hi = [1e30] * 3, [-1e30] * 3

    def walk(i, m):
        n = nodes[i]
        m = sg.matmul(m, sg.node_matrix(n))
        if "mesh" in n:
            for prim in js["meshes"][n["mesh"]]["primitives"]:
                for x, y, z in sg.read_accessor(js, binc, prim["attributes"]["POSITION"]):
                    for k in range(3):
                        w = m[k][0] * x + m[k][1] * y + m[k][2] * z + m[k][3]
                        lo[k] = min(lo[k], w); hi[k] = max(hi[k], w)
        for c in n.get("children", []):
            walk(c, m)

    for i in keep:
        walk(i, base)
    shift = [-(lo[0] + hi[0]) / 2, -lo[1] if args.bottom else -(lo[1] + hi[1]) / 2, -(lo[2] + hi[2]) / 2]
    T = [[1, 0, 0, shift[0]], [0, 1, 0, shift[1]], [0, 0, 1, shift[2]], [0, 0, 0, 1]]
    M = sg.matmul(T, base)
    if args.node:  # detach the picked node from its old parent
        old = parent.get(keep[0])
        if old is not None:
            nodes[old]["children"] = [c for c in nodes[old]["children"] if c != keep[0]]
    nodes.append({"name": "recentred_root", "matrix": [M[r][c] for c in range(4) for r in range(4)], "children": keep})
    js["scenes"][js.get("scene", 0)]["nodes"] = [len(nodes) - 1]
    out = args.output or args.input
    sg.write_glb(out, js, binc)
    print(f"{out.name}: size X {hi[0]-lo[0]:.3f} Y {hi[1]-lo[1]:.3f} Z {hi[2]-lo[2]:.3f}, shifted by "
          f"({shift[0]:.2f}, {shift[1]:.2f}, {shift[2]:.2f})")


if __name__ == "__main__":
    main()
