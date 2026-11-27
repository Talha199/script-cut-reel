# Finds the speaker's face in the raw recording and works out a reframe that centres it and keeps the
# chin above the caption band.
#   python <skill>/scripts/face.py --project <dir> [--main <raw>] [--cuts 111.19,...] [--step 1]
#        [--max-zoom 1.3] [--chin 0.53]
# - samples one frame every --step s inside the kept segments (edit/project.json), or the whole file
# - detects the largest frontal face (OpenCV Haar cascade, bundled with opencv-python)
# - groups samples into shots: --cuts are raw times where the camera or the speaker moved, e.g. where
#   two recordings were joined; each shot gets its own horizontal/vertical crop
# - writes edit/face.json: samples, per-shot medians and `reframe` {zoom, shots: [{from, fx, fy}]},
#   which `prep.mjs --reframe auto` applies. All values are fractions of the source frame.
# Needs Python 3 with opencv-python (pip install opencv-python).
import argparse, json, os, statistics as st, sys

sys.stdout.reconfigure(encoding="utf-8")  # Windows consoles default to cp1252
try:
    import cv2
except ImportError:
    sys.exit("face.py needs OpenCV: pip install opencv-python")

ap = argparse.ArgumentParser()
ap.add_argument("--project", default=".")
ap.add_argument("--main")
ap.add_argument("--cuts", default="")
ap.add_argument("--step", type=float, default=1.0)
ap.add_argument("--max-zoom", type=float, default=1.3)
# Highest the chin may sit, as a fraction of the frame height: the top of a two-line caption block at
# captions.bottom 600 puts a two-line block top at y ≈ 1146 of 1920 (0.597); 0.53 leaves air between chin and captions.
ap.add_argument("--chin", type=float, default=0.53)
a = ap.parse_args()
P = lambda *x: os.path.join(a.project, *x)
rd = lambda rel: json.load(open(P(rel), encoding="utf-8-sig")) if os.path.exists(P(rel)) else None

media, project = rd("edit/media.json") or {}, rd("edit/project.json") or {}
src = a.main or (media.get("main") or {}).get("source")
if not src or not os.path.exists(src):
    sys.exit("no source video: pass --main <raw> or run prep.mjs first")

cap = cv2.VideoCapture(src)
dur = cap.get(cv2.CAP_PROP_FRAME_COUNT) / max(cap.get(cv2.CAP_PROP_FPS), 1)
spans = [(s["in"], s["out"]) for s in project.get("segments", [])] or [(0, dur)]
cuts = sorted(float(x) for x in a.cuts.split(",") if x.strip())
cc = cv2.CascadeClassifier(cv2.data.haarcascades + "haarcascade_frontalface_default.xml")

samples = []
for s0, s1 in spans:
    t = s0 + a.step / 2
    while t < s1:
        cap.set(cv2.CAP_PROP_POS_MSEC, t * 1000)
        ok, f = cap.read()
        if ok:
            k = 640 / f.shape[1]
            g = cv2.cvtColor(cv2.resize(f, None, fx=k, fy=k), cv2.COLOR_BGR2GRAY)
            fs = cc.detectMultiScale(g, 1.1, 6, minSize=(48, 48))
            if len(fs):
                x, y, w, h = max(fs, key=lambda r: r[2] * r[3])
                W, H = g.shape[1], g.shape[0]
                samples.append({"t": round(t, 2), "cx": round((x + w / 2) / W, 4), "top": round(y / H, 4),
                                "bottom": round((y + h) / H, 4), "w": round(w / W, 4)})
        t += a.step
if not samples:
    sys.exit("no face found — set the framing by hand (prep --reframe <zoom> --focus-x --focus-y)")

edges = [0.0, *cuts, float("inf")]
shots = []
for i in range(len(edges) - 1):
    ss = [s for s in samples if edges[i] <= s["t"] < edges[i + 1]]
    if not ss:
        continue
    m = lambda k: st.median(s[k] for s in ss)
    top, bottom = m("top"), m("bottom")
    # The Haar box ends around the lower lip; the chin is ~12 % of the box height further down.
    shots.append({"from": edges[i], "to": edges[i + 1] if edges[i + 1] != float("inf") else None, "n": len(ss),
                  "cx": round(m("cx"), 4), "top": round(top, 4), "bottom": round(bottom, 4),
                  "chin": round(bottom + 0.12 * (bottom - top), 4), "eyes": round(top + 0.4 * (bottom - top), 4),
                  "spread": round(max(s["cx"] for s in ss) - min(s["cx"] for s in ss), 3)})

# Smallest zoom that centres every shot horizontally and lifts every chin above the caption band.
need = 1.0
for s in shots:
    need = max(need, 0.5 / max(min(s["cx"], 1 - s["cx"]), 1e-3), (1 - a.chin) / max(1 - s["chin"], 1e-3))
z = round(min(need, a.max_zoom), 3)
clamp = lambda v: min(1.0, max(0.0, v))
for s in shots:
    s["fx"] = round(clamp((s["cx"] * z - 0.5) / (z - 1)) if z > 1 else 0.5, 4)
    s["fy"] = round(clamp((s["chin"] * z - a.chin) / (z - 1)) if z > 1 else 0.5, 4)
    off = lambda f: f * (z - 1)
    s["out"] = {"cx": round(s["cx"] * z - off(s["fx"]), 3), "eyes": round(s["eyes"] * z - off(s["fy"]), 3),
                "chin": round(s["chin"] * z - off(s["fy"]), 3)}

out = {"source": os.path.abspath(src), "step": a.step, "cuts": cuts, "chinLimit": a.chin, "samples": samples, "shots": shots,
       "reframe": {"zoom": z, "shots": [{"from": s["from"], "fx": s["fx"], "fy": s["fy"]} for s in shots]}}
json.dump(out, open(P("edit/face.json"), "w", encoding="utf-8"), indent=2)

print(f"{len(samples)} face samples in {len(shots)} shot(s) → edit/face.json")
for s in shots:
    print(f"  shot {s['from']:7.2f}–{(s['to'] or dur):7.2f}  face centre x {s['cx']:.2f} (±{s['spread'] / 2:.2f})  chin y {s['chin']:.2f}"
          f"  → after reframe: x {s['out']['cx']:.2f}, eyes y {s['out']['eyes']:.2f}, chin y {s['out']['chin']:.2f}")
print(f"reframe zoom {z}× (needed {need:.3f}×)" + (" — capped by --max-zoom: face not fully centred / captions may touch the chin" if need > a.max_zoom else ""))
up = max(2160 / (media.get("main") or {}).get("width", 2160), 1) * z if media.get("main") else z
if up > 1.5:
    print(f"! total upscale {up:.2f}× — the picture will be visibly softer")
print("next: node <skill>/scripts/prep.mjs --main <raw> --reframe auto   (then rebuild)")
