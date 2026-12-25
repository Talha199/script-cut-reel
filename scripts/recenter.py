"""Keep the speaker's face horizontally centred in a crop that follows them smoothly.

Default (track): measure only, then let prep apply the crop in the encode it does anyway.
  python -I recenter.py --project <dir> [--main <raw>] [--chin 0.52] [--zoom auto|1.19] [--max-zoom 1.3]
  node prep.mjs --project <dir> --main <raw> --reframe track
Writes edit/centre.json: the smoothed face-centre track (raw seconds, fractions of the source width),
the median chin and eye line, and the zoom. Only the kept segments of edit/project.json are measured
(plus 2 s either side), or the whole file if there are none yet. Nothing is re-encoded here: prep crops
the source frame by frame while making assets/main.mp4, so the footage is encoded once less and the
crop is taken from the full-resolution source.

Bake (old behaviour, for a clip that has to exist as a centred file of its own):
  python -I recenter.py <in.mp4> <out.mp4> --bake [--chin 0.52] [--zoom 1.19] [--outw 2160 --outh 3840]

The face is detected ~10x per second on a 432 px wide copy (YuNet via facedet.py, nearest to the last
position), outliers are dropped, and the track is smoothed (Gaussian, sigma 0.5 s) so the crop glides
instead of jittering. Each kept stretch is smoothed on its own: between takes the crop may jump, which
the jump cut hides. Vertical position is constant (median chin -> --chin of the output height), so the
head doesn't bob.
"""
import sys, os, json, subprocess, argparse
import numpy as np, cv2

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # `python -I` leaves the script folder off sys.path
from facedet import FaceDetector

ap = argparse.ArgumentParser()
ap.add_argument("inp", nargs="?"); ap.add_argument("out", nargs="?")
ap.add_argument("--project")
ap.add_argument("--main")
ap.add_argument("--bake", action="store_true")
ap.add_argument("--chin", type=float, default=0.52)
ap.add_argument("--zoom", default="auto")
ap.add_argument("--max-zoom", type=float, default=1.3)
ap.add_argument("--canvas", choices=["portrait", "landscape"], default="portrait")
ap.add_argument("--outw", type=int, default=2160); ap.add_argument("--outh", type=int, default=3840)
ap.add_argument("--sigma", type=float, default=0.5)
ap.add_argument("--track-only", action="store_true")  # bake mode: write <out>.centre.json and stop
a = ap.parse_args()

RATE = 10.0  # detections per second
SW = 432     # detection copy width
BAKE = bool(a.bake or (a.inp and a.out))


def rd(path):
    return json.load(open(path, encoding="utf-8-sig")) if path and os.path.exists(path) else None


if BAKE:
    src = a.inp
    if not (src and a.out):
        sys.exit("--bake needs <in.mp4> <out.mp4>")
    project = None
else:
    if not a.project:
        sys.exit("pass --project <dir> (track for prep --reframe track), or <in.mp4> <out.mp4> --bake")
    media = rd(os.path.join(a.project, "edit/media.json")) or {}
    project = rd(os.path.join(a.project, "edit/project.json")) or {}
    src = a.main or (media.get("main") or {}).get("source")
    if not src or not os.path.exists(src):
        sys.exit("no source video: pass --main <raw> or run prep.mjs --main <raw> --audio-only first")

pr = json.loads(subprocess.check_output(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
                                         "stream=width,height,r_frame_rate:stream_side_data=rotation:format=duration",
                                         "-of", "json", src]))
st0 = pr["streams"][0]
W, H, rate = st0["width"], st0["height"], st0["r_frame_rate"]
# phones/cameras store portrait as landscape + a rotation flag; ffmpeg's frames come out rotated
rot = next((int(d.get("rotation", 0)) for d in st0.get("side_data_list", []) if "rotation" in d), 0)
if abs(rot) % 180 == 90:
    W, H = H, W
num, den = (int(x) for x in rate.split("/"))
fps = num / den
dur = float(pr["format"]["duration"])
SH = int(round(SW * H / W / 2)) * 2

# GPU decode when it works (4K HEVC decodes several times faster on NVDEC than on the CPU).
hw = []
if subprocess.run(["ffmpeg", "-v", "error", "-hwaccel", "cuda", "-i", src, "-frames:v", "1", "-f", "null", "-"],
                  capture_output=True).returncode == 0:
    hw = ["-hwaccel", "cuda"]

# ---- which stretches to measure
spans = [(s["in"], s["out"]) for s in (project or {}).get("segments", [])]
if spans:
    ranges = []
    for s0, s1 in sorted((max(0.0, s - 2), min(dur, e + 2)) for s, e in spans):
        if ranges and s0 <= ranges[-1][1] + 1:
            ranges[-1][1] = max(ranges[-1][1], s1)
        else:
            ranges.append([s0, s1])
else:
    ranges = [[0.0, dur]]

det = FaceDetector(SW, SH)


def measure(r0, r1):
    """Face centre x / chin / eyes at RATE Hz over raw [r0, r1)."""
    p = subprocess.Popen(["ffmpeg", "-v", "error", *hw, "-ss", f"{r0:.3f}", "-t", f"{r1 - r0:.3f}", "-i", src, "-map", "0:v:0",
                          "-vf", f"fps={RATE},scale={SW}:{SH},format=bgr24", "-f", "rawvideo", "-"], stdout=subprocess.PIPE)
    out, i, last = [], 0, None
    while True:
        buf = p.stdout.read(SW * SH * 3)
        if len(buf) < SW * SH * 3:
            break
        faces = det(np.frombuffer(buf, np.uint8).reshape(SH, SW, 3))
        # a face, not a hand or a poster: in the upper ~70 % of the frame and not tiny
        faces = [f for f in faces if f["cy"] < 0.7 and f["w"] > 0.06]
        if faces:
            ref = last if last is not None else 0.5
            f = min(faces, key=lambda f: abs(f["cx"] - ref) - 0.2 * f["w"])
            last = f["cx"]
            out.append((r0 + i / RATE, f["cx"], f["chin"], f["eyes"]))
        i += 1
    p.wait()
    return out, i


tracks, samples, chins, eyes, n_frames = [], [], [], [], 0
for r0, r1 in ranges:
    pts, n = measure(r0, r1)
    n_frames += n
    samples += [(t, cx) for t, cx, _, _ in pts]
    chins += [c for _, _, c, _ in pts]
    eyes += [e for _, _, _, e in pts]
    tracks.append((r0, r1, pts))
if not samples:
    sys.exit("no face found — frame by hand: prep --reframe <zoom> --focus-x <0-1> --focus-y <0-1>")
med_all = float(np.median([cx for _, cx in samples]))


def smooth_range(r0, r1, pts):
    grid = np.arange(r0, r1 + 1e-9, 1 / RATE)
    if len(pts) < 2:
        return grid, np.full(len(grid), pts[0][1] if pts else med_all)
    ts = np.array([q[0] for q in pts]); cx = np.array([q[1] for q in pts])
    # drop outliers (> 3 % from a running median of ~1 s)
    med = np.array([np.median(cx[max(0, i - 5):i + 6]) for i in range(len(cx))])
    ok = np.abs(cx - med) < 0.03
    if ok.sum() < 2:
        ok[:] = True
    track = np.interp(grid, ts[ok], cx[ok])
    k = int(a.sigma * RATE * 3)
    ker = np.exp(-0.5 * (np.arange(-k, k + 1) / (a.sigma * RATE)) ** 2); ker /= ker.sum()
    return grid, np.convolve(np.pad(track, k, mode="edge"), ker, mode="valid")


smoothed = [(r0, r1, *smooth_range(r0, r1, pts)) for r0, r1, pts in tracks]
chin_m, eye_m = float(np.median(chins)), float(np.median(eyes))

# ---- zoom: the smallest that centres (nearly) every frame and lifts the chin to --chin
aspect = 9 / 16 if a.canvas == "portrait" else 16 / 9
bw, bh = (H * aspect, H) if W / H > aspect else (W, W / aspect)  # cover crop at 1x, source pixels
allx = np.concatenate([s[3] for s in smoothed])
edge = float(np.quantile(np.minimum(allx, 1 - allx), 0.02))  # ignore the worst 2 % (sitting down, a lean)
need_x = bw / (2 * max(edge, 1e-3) * W)
need_chin = bh * (1 - a.chin) / (H * max(1 - chin_m, 1e-3))
need = max(1.0, need_x, need_chin)
zoom = min(need, a.max_zoom) if a.zoom == "auto" else min(max(1.0, float(a.zoom)), 1.5)
cw, ch = bw / zoom, bh / zoom
y0 = float(np.clip(chin_m * H - a.chin * ch, 0, H - ch))
x0s = np.clip(allx * W - cw / 2, 0, W - cw)
resid = (x0s + cw / 2) / W - allx
info = {"source": os.path.abspath(src), "width": W, "height": H, "fps": round(fps, 3), "detector": det.kind, "canvas": a.canvas,
        "zoom": round(zoom, 4), "zoomNeeded": round(need, 4), "chinTarget": a.chin, "chinSrc": round(chin_m, 4), "eyesSrc": round(eye_m, 4),
        "chinOut": round((chin_m * H - y0) / ch, 4), "eyesOut": round((eye_m * H - y0) / ch, 4),
        "cxMin": round(float(allx.min()), 4), "cxMax": round(float(allx.max()), 4),
        "maxOffCentre": round(float(np.abs(resid).max() * W / cw), 4), "upscale": round(max(a.outw, a.outh) / max(cw, ch), 3),
        "detections": len(samples), "sampled": n_frames}

if not BAKE:
    info["rate"] = RATE
    info["ranges"] = [{"from": round(r0, 3), "to": round(r1, 3), "cx": [round(float(v), 4) for v in sm]} for r0, r1, _, sm in smoothed]
    json.dump(info, open(os.path.join(a.project, "edit/centre.json"), "w", encoding="utf-8"), indent=1)
    print(json.dumps({k: v for k, v in info.items() if k not in ("ranges", "source")}, indent=1))
    print(f"face found in {len(samples)}/{n_frames} samples ({det.kind}) · zoom {zoom:.3f}× (needed {need:.3f}×)"
          + (" — capped by --max-zoom: the face can't be centred everywhere" if need > a.max_zoom and a.zoom == "auto" else ""))
    if info["upscale"] > 1.5:
        print(f"! upscale {info['upscale']:.2f}× — the picture will be visibly softer")
    print("→ edit/centre.json · next: node <skill>/scripts/prep.mjs --main <raw> --reframe track")
    sys.exit(0)

# ======================= bake mode: one centred file =======================
print(json.dumps({k: v for k, v in info.items() if k != "source"}, indent=1), flush=True)
grid_t = np.concatenate([s[2] for s in smoothed])
info["track"] = [[round(float(t), 2), round(float(c), 4)] for t, c in zip(grid_t, allx)]
json.dump(info, open(a.out.rsplit(".", 1)[0] + ".centre.json", "w"), indent=1)
if a.track_only:
    sys.exit(0)

N = int(round(dur * fps))
frame_x = np.clip(np.interp(np.arange(N) / fps, grid_t, allx) * W - cw / 2, 0, W - cw)
rd_ = subprocess.Popen(["ffmpeg", "-v", "error", *hw, "-i", src, "-map", "0:v:0", "-vf",
                        "scale=in_color_matrix=bt709:in_range=tv,format=rgb24", "-f", "rawvideo", "-"],
                       stdout=subprocess.PIPE, bufsize=W * H * 3 * 2)
enc = ["-c:v", "hevc_nvenc", "-preset", "p5", "-rc", "vbr", "-cq", "16", "-b:v", "70M", "-maxrate", "100M"]
if subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=s=256x256:d=0.1", "-frames:v", "1", "-c:v", "hevc_nvenc", "-f", "null", "-"],
                  capture_output=True).returncode != 0:
    enc = ["-c:v", "libx265", "-preset", "medium", "-crf", "16"]
wr = subprocess.Popen(["ffmpeg", "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{a.outw}x{a.outh}",
                       "-r", rate, "-i", "-", "-i", src, "-map", "0:v", "-map", "1:a:0", "-c:a", "copy",
                       "-vf", "scale=out_color_matrix=bt709:out_range=tv,format=yuv420p", *enc,
                       "-g", "60", "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709",
                       "-color_range", "tv", "-tag:v", "hvc1", "-shortest", a.out], stdin=subprocess.PIPE)
s = a.outw / cw
for i in range(N):
    buf = rd_.stdout.read(W * H * 3)
    if len(buf) < W * H * 3:
        break
    fr = np.frombuffer(buf, np.uint8).reshape(H, W, 3)
    M = np.float32([[s, 0, -frame_x[i] * s], [0, s, -y0 * s]])
    wr.stdin.write(cv2.warpAffine(fr, M, (a.outw, a.outh), flags=cv2.INTER_CUBIC, borderMode=cv2.BORDER_REPLICATE).tobytes())
    if i % 600 == 0:
        print(f"{i}/{N}", flush=True)
wr.stdin.close(); wr.wait(); rd_.wait()
print("done", flush=True)
