"""Keep the speaker's face horizontally centred in a 9:16 crop that follows him smoothly.

  python -I recenter.py <in.mp4> <out.mp4> [--chin 0.52] [--zoom 1.19] [--outw 2160 --outh 3840]

Face (Haar, as in face.py) is detected ~10x per second on a downscaled copy; the face centre is
interpolated per frame and smoothed (Gaussian, sigma 0.5 s) so the crop glides instead of jittering.
Vertical position is constant (median chin -> --chin of the output height) so the head doesn't bob.
Writes centre.json next to the output with the measured track and the residual offset.
"""
import sys, json, subprocess, argparse
import numpy as np, cv2

ap = argparse.ArgumentParser()
ap.add_argument("inp"); ap.add_argument("out")
ap.add_argument("--chin", type=float, default=0.52)
ap.add_argument("--zoom", type=float, default=1.19)
ap.add_argument("--outw", type=int, default=2160); ap.add_argument("--outh", type=int, default=3840)
ap.add_argument("--sigma", type=float, default=0.5)
ap.add_argument("--track-only", action="store_true")
a = ap.parse_args()

pr = json.loads(subprocess.check_output(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
                                         "stream=width,height,r_frame_rate,nb_frames:stream_side_data=rotation",
                                         "-of", "json", a.inp]))["streams"][0]
W, H, rate = pr["width"], pr["height"], pr["r_frame_rate"]
# phones/cameras store portrait as landscape + a rotation flag; ffmpeg's frames come out rotated
rot = next((int(d.get("rotation", 0)) for d in pr.get("side_data_list", []) if "rotation" in d), 0)
if abs(rot) % 180 == 90:
    W, H = H, W
fps = eval(rate)

# ---- pass 1: face track on a small copy
sw, sh = 432, 768
step = max(1, round(fps / 10))
cc = cv2.CascadeClassifier(cv2.data.haarcascades + "haarcascade_frontalface_default.xml")
p = subprocess.Popen(["ffmpeg", "-v", "error", "-i", a.inp, "-map", "0:v:0", "-vf", f"scale={sw}:{sh},format=gray",
                      "-f", "rawvideo", "-"], stdout=subprocess.PIPE)
ts, cx, chin, eyes, n = [], [], [], [], 0
while True:
    buf = p.stdout.read(sw * sh)
    if len(buf) < sw * sh: break
    if n % step == 0:
        g = np.frombuffer(buf, np.uint8).reshape(sh, sw)
        f = cc.detectMultiScale(g, 1.1, 5, minSize=(60, 60))
        if len(f):
            ref = cx[-1] if cx else 0.5
            # a face, not a hand: upper half of the frame, at least ~20 % of the width
            f = [r for r in f if (r[1] + r[3] / 2) / sh < 0.62 and r[2] / sw > 0.2] or []
            if f:
                x, y, w, h = min(f, key=lambda r: abs((r[0] + r[2] / 2) / sw - ref) - 0.001 * r[2])
                ts.append(n); cx.append((x + w / 2) / sw); chin.append((y + h) / sh); eyes.append((y + 0.4 * h) / sh)
    n += 1
p.wait()
N = n
ts, cx = np.array(ts), np.array(cx)
# drop outliers (> 4 % from a running median)
med = np.array([np.median(cx[max(0, i - 5):i + 6]) for i in range(len(cx))])
ok = np.abs(cx - med) < 0.03
track = np.interp(np.arange(N), ts[ok], cx[ok])
k = int(a.sigma * fps * 3)
ker = np.exp(-0.5 * (np.arange(-k, k + 1) / (a.sigma * fps)) ** 2); ker /= ker.sum()
smooth = np.convolve(np.pad(track, k, mode="edge"), ker, mode="valid")
chin_m = float(np.median(chin)); eye_m = float(np.median(eyes))

cw, ch = W / a.zoom, H / a.zoom
y0 = chin_m * H - a.chin * ch
y0 = float(np.clip(y0, 0, H - ch))
x0s = np.clip(smooth * W - cw / 2, 0, W - cw)
resid = (x0s + cw / 2) / W - track
info = {"frames": N, "zoom": a.zoom, "chin_src": chin_m, "chin_out": (chin_m * H - y0) / ch,
        "eyes_out": (eye_m * H - y0) / ch, "cx_min": float(track.min()), "cx_max": float(track.max()),
        "max_offcentre_after": float(np.abs(resid).max() * W / cw), "upscale": a.outw / cw}
print(json.dumps(info, indent=1), flush=True)  # summary (track saved to .centre.json)
info["track"] = [[int(t), round(float(c), 4)] for t, c in zip(ts, cx)]
json.dump(info, open(a.out.rsplit(".", 1)[0] + ".centre.json", "w"), indent=1)
if a.track_only: sys.exit(0)

# ---- pass 2: crop + scale with sub-pixel x
rd = subprocess.Popen(["ffmpeg", "-v", "error", "-i", a.inp, "-map", "0:v:0", "-vf",
                       "scale=in_color_matrix=bt709:in_range=tv,format=rgb24", "-f", "rawvideo", "-"],
                      stdout=subprocess.PIPE, bufsize=W * H * 3 * 2)
wr = subprocess.Popen(["ffmpeg", "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{a.outw}x{a.outh}",
                       "-r", rate, "-i", "-", "-i", a.inp, "-map", "0:v", "-map", "1:a:0", "-c:a", "copy",
                       "-vf", "scale=out_color_matrix=bt709:out_range=tv,format=yuv420p",
                       "-c:v", "hevc_nvenc", "-preset", "p5", "-rc", "vbr", "-cq", "16", "-b:v", "70M", "-maxrate", "100M",
                       "-g", "60", "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709",
                       "-color_range", "tv", "-tag:v", "hvc1", "-shortest", a.out], stdin=subprocess.PIPE)
s = a.outw / cw
for i in range(N):
    buf = rd.stdout.read(W * H * 3)
    if len(buf) < W * H * 3: break
    fr = np.frombuffer(buf, np.uint8).reshape(H, W, 3)
    M = np.float32([[s, 0, -x0s[i] * s], [0, s, -y0 * s]])
    wr.stdin.write(cv2.warpAffine(fr, M, (a.outw, a.outh), flags=cv2.INTER_CUBIC, borderMode=cv2.BORDER_REPLICATE).tobytes())
    if i % 600 == 0: print(f"{i}/{N}", flush=True)
wr.stdin.close(); wr.wait(); rd.wait()
print("done", flush=True)
