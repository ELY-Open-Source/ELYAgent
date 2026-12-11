"""Run exp7 NSH tests, check frame budget, sustained scroll FPS and the screenshots' shapes.

usage: python scripts/exp7-perf.py --hz <refresh rate> [--budget 8.33] [--json-out <file>]  (Linux only: the test uses dragAndHold)
"""
import argparse
import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

from PIL import Image

EXPECTED = ["list_10k_append", "morph_panel", "metaball_bridge"]
MARK = re.compile(r"@@perf (?P<name>.+?)\s*$")
SHOT = re.compile(r"@@shot (?P<name>\S+) (?P<boxes>\{.*\})\s*$")
FPS = re.compile(r"nsh::fps fps (?P<fps>\d+)/(?P<hz>\d+) frame (?P<frame>[\d./]+) gap (?P<gap>[\d./]+) over (?P<over>\d+)%")
ROOT = Path(__file__).resolve().parent.parent
SHOTS = ROOT / ".tmp" / "exp7-shots"


def window(m):
    frame = [float(v) for v in m["frame"].split("/")]
    gap = [float(v) for v in m["gap"].split("/")]
    return {"fps": int(m["fps"]), "hz": int(m["hz"]), "frame": frame, "gap": gap, "over": int(m["over"])}


def parse_windows(lines):
    name, bucket, closing, out = None, [], False, []
    for line in lines:
        if m := MARK.search(line):
            if m["name"] == "-":
                if not name or closing:
                    raise RuntimeError("end marker without an open scenario")
                closing = True
            elif name:
                raise RuntimeError(f"{m['name']} started before {name} ended")
            else:
                name, bucket, closing = m["name"], [], False
        elif name and (fm := FPS.search(line)):
            bucket.append(window(fm))
            if closing:
                out.append((name, bucket))
                name, bucket, closing = None, [], False
    if name:
        raise RuntimeError(f"{name}: no fps window after its end marker")
    return out


def parse_shots(lines):
    out = {}
    for line in lines:
        if m := SHOT.search(line):
            if m["name"] in out:
                raise RuntimeError(f"duplicate screenshot {m['name']}")
            out[m["name"]] = json.loads(m["boxes"])
    return out


def summarize(name, windows, hz, budget):
    if any(w["hz"] != hz for w in windows):
        raise RuntimeError(f"{name}: refresh rates {sorted({w['hz'] for w in windows})}, expected {hz}")
    drawn = [w for w in windows if w["fps"] > 0]
    if not drawn:
        raise RuntimeError(f"{name}: no frames drawn")
    r = {
        "name": name,
        "frames": sum(w["fps"] for w in drawn),
        "hz": hz,
        "windows": len(windows),
        "idle_windows": len(windows) - len(drawn),
        "p50": max(w["frame"][1] for w in drawn),
        "p95": max(w["frame"][2] for w in drawn),
        "max": max(w["frame"][3] for w in drawn),
        "over_refresh": max(w["over"] for w in drawn) / 100.0,
        "fps": [w["fps"] for w in windows],
    }
    checks = [r["p95"] <= budget]
    if name == "list_10k_append":
        inner = windows[1:-1]
        r["sustained_fps_min"] = min((w["fps"] for w in inner), default=0)
        checks.append(len(inner) >= 2 and r["sustained_fps_min"] >= 0.95 * hz)
    r["pass"] = all(checks)
    return r


def png(path):
    img = Image.open(path).convert("L")
    return {"w": img.width, "h": img.height, "px": img.load()}


def dark(img, x, y):
    return img["px"][int(x), int(y)] < 128


def bbox(img, region):
    x0, y0, x1, y1 = (int(round(v)) for v in region)
    hit = [(x, y) for y in range(y0, y1) for x in range(x0, x1) if dark(img, x, y)]
    if not hit:
        return None
    xs, ys = [p[0] for p in hit], [p[1] for p in hit]
    return [min(xs), min(ys), max(xs) + 1, max(ys) + 1]


def inset(img, box):
    y, x = box[1] + 2, box[0]
    while x < box[2] and not dark(img, x, y):
        x += 1
    return x - box[0]


def near(a, b, tol):
    return all(abs(p - q) <= tol for p, q in zip(a, b))


def scaled(box, s):
    return [box["x"] * s, box["y"] * s, (box["x"] + box["width"]) * s, (box["y"] + box["height"]) * s]


def check_shots(shots):
    imgs = {n: png(SHOTS / f"{n}.png") for n in shots}
    s = imgs["morph_closed"]["w"] / shots["morph_closed"]["id:scene-root"]["width"]
    out, fails = {}, []

    def box(n):
        st = shots[n]["id:morph-stage"]
        b = bbox(imgs[n], scaled({**st, "y": st["y"] + st["height"] - 480, "height": 480}, s))
        out[n] = {"box": b, "inset": inset(imgs[n], b) if b else None}
        return b

    closed, opened = box("morph_closed"), box("morph_open")
    if not closed or not near(closed, scaled(shots["morph_closed"]["id:morph-fab"], s), 3 * s) or out["morph_closed"]["inset"] < 10 * s:
        fails.append("morph_closed: drawn button does not match a 56x56 circle")
        return out, fails
    if not opened or not near(opened, scaled(shots["morph_open"]["id:morph-panel"], s), 3 * s) or out["morph_open"]["inset"] > 5 * s:
        fails.append("morph_open: drawn panel does not match 340x380 r8")
        return out, fails
    wc, wo = closed[2] - closed[0], opened[2] - opened[0]
    hc, ho = closed[3] - closed[1], opened[3] - opened[1]

    def between(n):
        b = box(n)
        return bool(b) and wc + 8 * s < b[2] - b[0] < wo - 8 * s and hc + 8 * s < b[3] - b[1] < ho - 8 * s \
            and abs(b[2] - opened[2]) <= 4 * s and abs(b[3] - opened[3]) <= 4 * s \
            and out["morph_open"]["inset"] < out[n]["inset"] < out["morph_closed"]["inset"]

    for burst in ("morph_opening", "morph_closing", "morph_interrupt"):
        frames = [f"{burst}_{i}" for i in range(6)]
        mids = [n for n in frames if between(n)]
        if not mids:
            fails.append(f"{burst}: no in-between box and corner among {[out[n] for n in frames]}")
        if burst == "morph_interrupt" and any(
            out[n]["box"] and (out[n]["box"][2] - out[n]["box"][0] >= wo - 8 * s or out[n]["box"][3] - out[n]["box"][1] >= ho - 8 * s)
            for n in frames
        ):
            fails.append("morph_interrupt: reached the full panel before reversing")
    cx0, cy0 = (opened[0] + opened[2]) / 2, (opened[1] + opened[3]) / 2
    d = box("morph_drag")
    if not d:
        fails.append("morph_drag: no panel drawn")
    else:
        k = (d[2] - d[0]) / wo
        out["morph_drag"]["scale"] = round(k, 3)
        st = shots["morph_drag"]["id:morph-stage"]
        top, bottom = cy0 + 50 * s - ho * k / 2, min(cy0 + 50 * s + ho * k / 2, (st["y"] + st["height"]) * s)
        if not (abs(k - 0.95) <= 0.02 and abs((d[0] + d[2]) / 2 - cx0) <= 3 * s and abs(d[1] - top) <= 6 * s and abs(d[3] - bottom) <= 6 * s):
            fails.append(f"morph_drag: panel did not follow 50pt at scale 0.95 (scale {k:.3f}, box {d}, expected top {top:.0f} bottom {bottom:.0f})")
    for n, ref in (("morph_release", opened), ("morph_closed_end", closed)):
        b = box(n)
        if not b:
            fails.append(f"{n}: nothing drawn")
        elif not near(b, ref, 3 * s):
            fails.append(f"{n}: box {b} does not match {ref}")

    def canvas(n):
        sb = shots[n]["id:meta-surface"]
        return lambda x, y: dark(imgs[n], (sb["x"] + 1 + x) * s, (sb["y"] + 1 + y) * s)

    fused, bridge, split = canvas("meta_fused"), canvas("meta_bridge"), canvas("meta_split")
    if not all(fused(x, 120) for x in range(70, 140)):
        fails.append("meta_fused: circles not merged")
    neck = sum(bridge(133, y) for y in range(90, 151))
    out["meta_bridge"] = {"neck": neck}
    if not (all(bridge(x, 120) for x in range(70, 184)) and 4 <= neck <= 40):
        fails.append(f"meta_bridge: no bridge between stretched circles (neck {neck})")
    gap = sum(not split(x, 120) for x in range(126, 184))
    out["meta_split"] = {"gap": gap}
    if not (split(96, 120) and split(208, 120) and gap >= 40):
        fails.append(f"meta_split: circles not separated (gap {gap})")
    return out, fails


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--hz", required=True, type=int)
    ap.add_argument("--budget", type=float, default=8.33)
    ap.add_argument("--json-out", type=Path)
    args = ap.parse_args()

    if SHOTS.exists():
        shutil.rmtree(SHOTS)
    SHOTS.mkdir(parents=True)
    cmd = ["nsh", "-v", "test", "exp7.test.tsx", "--target", "linux", "--fps"]
    env = {
        **os.environ,
        "CARGO_PROFILE_DEV_OPT_LEVEL": "3",
        "CARGO_PROFILE_DEV_DEBUG_ASSERTIONS": "false",
        "CARGO_PROFILE_DEV_OVERFLOW_CHECKS": "false",
    }
    print("$", " ".join(cmd), file=sys.stderr, flush=True)
    proc = subprocess.Popen(cmd, cwd=ROOT / "scripts" / "exp7", env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, encoding="utf-8", errors="replace")
    lines = []
    for line in proc.stdout:
        lines.append(line)
        if MARK.search(line) or FPS.search(line) or "@@" in line or "✓" in line or "✗" in line or "tests:" in line:
            sys.stderr.write(line)
            sys.stderr.flush()
    rc = proc.wait()
    if rc != 0:
        sys.stderr.write("".join(lines[-50:]))
        sys.exit(f"nsh test exited with {rc}")

    windows = parse_windows(lines)
    if [n for n, _ in windows] != EXPECTED:
        sys.exit(f"expected scenarios {EXPECTED}, got {[n for n, _ in windows]}")
    results = [summarize(n, w, args.hz, args.budget) for n, w in windows]
    shots = parse_shots(lines)
    geometry, fails = check_shots(shots)
    for r in results:
        sustained = f" sustained_fps_min={r['sustained_fps_min']}" if "sustained_fps_min" in r else ""
        print(f"{'PASS' if r['pass'] else 'FAIL'} {r['name']}: {r['frames']} frames @{r['hz']}Hz fps={r['fps']}{sustained} "
              f"p50={r['p50']:.2f} p95={r['p95']:.2f} max={r['max']:.2f}ms over_refresh={r['over_refresh']:.0%}")
    print("GEOMETRY", json.dumps(geometry))
    for f in fails:
        print("FAIL", f)
    if args.json_out:
        args.json_out.parent.mkdir(parents=True, exist_ok=True)
        args.json_out.write_text(json.dumps({"scenarios": results, "geometry": geometry, "fails": fails}, indent=2) + "\n", encoding="utf-8")
    sys.exit(0 if all(r["pass"] for r in results) and not fails else 1)


if __name__ == "__main__":
    main()
