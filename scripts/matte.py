"""Replace the plain wall behind a talking head with a blurred photo (or white).

Matte = difference against a fitted clean-plate model of the wall (smooth quadratic
colour field), gated by a coarse u2net_human_seg person mask (generous dilation),
holes filled, refined with a guided filter on the frame, lightly smoothed over time.
Edge colours are un-mixed against the known wall colour, so no grey halo remains.

  python -I matte.py test  <video> <bg.jpg> <outdir> t1 t2 ...
  python -I matte.py run   <video> <fg.mp4> <alpha.mp4> <white.mp4>
  python -I matte.py test  <video> <bg1.jpg[:blur],bg2.jpg[:blur]> <outdir> t1 t2 ...
"""
import sys, os, subprocess, json, threading, queue
import numpy as np, cv2, torch, torch.nn.functional as F
import onnxruntime as ort

U2NET = os.path.expanduser(r"~/.cache/hyperframes/background-removal/models/u2net_human_seg.onnx")
dev = torch.device("cuda" if torch.cuda.is_available() else "cpu")

T0, T1 = 0.045, 0.13      # colour distance -> foreground ramp
GATE_DIL = 60             # px (full res) the u2net gate is dilated by
CORE_ERO = 70             # px eroded u2net = certain person
GF_R, GF_EPS = 10, 2e-4   # guided filter
EMA = 0.55                # weight of the new alpha
U2_EVERY = 4              # run u2net every n frames


def probe(path):
    out = subprocess.check_output(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
                                   "stream=width,height,r_frame_rate:format=duration", "-of", "json", path])
    j = json.loads(out); s = j["streams"][0]
    return s["width"], s["height"], s["r_frame_rate"], float(j["format"]["duration"])


class U2:
    def __init__(self):
        so = ort.SessionOptions(); so.intra_op_num_threads = max(2, os.cpu_count() - 4)
        self.s = ort.InferenceSession(U2NET, so, providers=["CPUExecutionProvider"])
        self.name = self.s.get_inputs()[0].name

    def __call__(self, rgb):  # uint8 HxWx3 -> float mask HxW (0..1) at input size
        h, w = rgb.shape[:2]
        x = cv2.resize(rgb, (320, 320), interpolation=cv2.INTER_AREA).astype(np.float32) / 255.0
        x = (x - [0.485, 0.456, 0.406]) / [0.229, 0.224, 0.225]
        x = x.transpose(2, 0, 1)[None].astype(np.float32)
        m = self.s.run(None, {self.name: x})[0][0, 0]
        m = (m - m.min()) / (m.max() - m.min() + 1e-8)
        return cv2.resize(m, (w, h), interpolation=cv2.INTER_LINEAR)


def ycc(t):  # t: 3xHxW in 0..1 (RGB) -> weighted Y,Cb,Cr
    r, g, b = t[0], t[1], t[2]
    y = 0.2126 * r + 0.7152 * g + 0.0722 * b
    cb = (b - y) / 1.8556
    cr = (r - y) / 1.5748
    return torch.stack([y * 0.8, cb * 2.2, cr * 2.2])


def fit_wall(rgb_t, gate):
    """Quadratic colour field of the wall, fitted on pixels far from the person."""
    _, H, W = rgb_t.shape
    step = 8
    sub = rgb_t[:, ::step, ::step]
    g = gate[::step, ::step]
    yy, xx = torch.meshgrid(torch.linspace(-1, 1, sub.shape[1], device=dev),
                            torch.linspace(-1, 1, sub.shape[2], device=dev), indexing="ij")
    sel = g < 0.01
    A = torch.stack([torch.ones_like(xx), xx, yy, xx * xx, yy * yy, xx * yy], -1)[sel]
    coef = []
    for c in range(3):
        v = sub[c][sel]
        sol = torch.linalg.lstsq(A, v[:, None]).solution
        # one robust pass: drop worst 10 %
        res = (A @ sol)[:, 0] - v
        keep = res.abs() < torch.quantile(res.abs(), 0.9)
        sol = torch.linalg.lstsq(A[keep], v[keep][:, None]).solution
        coef.append(sol[:, 0])
    yy, xx = torch.meshgrid(torch.linspace(-1, 1, H, device=dev), torch.linspace(-1, 1, W, device=dev), indexing="ij")
    B = torch.stack([torch.ones_like(xx), xx, yy, xx * xx, yy * yy, xx * yy], 0)
    return torch.stack([(B * c[:, None, None]).sum(0) for c in coef]).clamp(0, 1)


def box(x, r):
    return F.avg_pool2d(x, 2 * r + 1, stride=1, padding=r, count_include_pad=False)


def guided(I, p, r, eps):  # I,p: 1x1xHxW
    mI, mp = box(I, r), box(p, r)
    cov = box(I * p, r) - mI * mp
    var = box(I * I, r) - mI * mI
    a = cov / (var + eps); b = mp - a * mI
    return box(a, r) * I + box(b, r)


def morph(m, r, dilate=True):  # m: HxW float 0/1, square-ish via max pool (fast)
    x = m[None, None]
    if dilate:
        return F.max_pool2d(x, 2 * r + 1, stride=1, padding=r)[0, 0]
    return -F.max_pool2d(-x, 2 * r + 1, stride=1, padding=r)[0, 0]


def fill_holes(m_np):  # uint8 0/255
    h, w = m_np.shape
    inv = (m_np == 0).astype(np.uint8)
    n, lab, stats, _ = cv2.connectedComponentsWithStats(inv, 4)
    border = set(np.unique(np.concatenate([lab[0], lab[-1], lab[:, 0], lab[:, -1]])))
    holes = np.isin(lab, [i for i in range(1, n) if i not in border])
    out = m_np.copy(); out[holes] = 255
    return out


def make_bg(bg_path, W, H, blur=9.0, dark=0.82, vig=0.28, focus_y=0.5):
    bg = cv2.imread(bg_path, cv2.IMREAD_COLOR)[:, :, ::-1]
    s = max(W / bg.shape[1], H / bg.shape[0])
    bg = cv2.resize(bg, (int(bg.shape[1] * s + 1), int(bg.shape[0] * s + 1)), interpolation=cv2.INTER_AREA)
    y0 = int((bg.shape[0] - H) * focus_y); x0 = (bg.shape[1] - W) // 2
    bg = bg[y0:y0 + H, x0:x0 + W]
    if blur > 0:
        small = cv2.resize(bg, (W // 4, H // 4), interpolation=cv2.INTER_AREA)
        small = cv2.GaussianBlur(small, (0, 0), blur)
        bg = cv2.resize(small, (W, H), interpolation=cv2.INTER_CUBIC)
    bg = bg.astype(np.float32) / 255
    yy, xx = np.mgrid[0:H, 0:W]
    v = 1 - vig * (((xx - W / 2) / (W / 2)) ** 2 + ((yy - H * 0.45) / (H / 2)) ** 2) / 2
    bg = bg * dark * v[..., None]
    return torch.from_numpy(bg.transpose(2, 0, 1).copy()).to(dev)


class Matter:
    def __init__(self, W, H, bg_path):
        self.W, self.H = W, H
        self.u2 = U2()
        self.u2m = None
        self.prev = None
        self.wall = None
        self.n = 0
        self.bg = make_bg(bg_path, W, H) if bg_path else None
        self.white = torch.ones(3, H, W, device=dev)

    def alpha(self, rgb):
        H, W = self.H, self.W
        t = torch.from_numpy(rgb).to(dev).permute(2, 0, 1).float() / 255
        if self.u2m is None or self.n % U2_EVERY == 0:
            half = cv2.resize(rgb, (W // 2, H // 2), interpolation=cv2.INTER_AREA)
            m = torch.from_numpy(self.u2(half)).to(dev)
            m = F.interpolate(m[None, None], (H, W), mode="bilinear", align_corners=False)[0, 0]
            self.u2m = m if self.u2m is None else 0.5 * self.u2m + 0.5 * m
        hard = (self.u2m > 0.5).float()
        gate = morph(hard, GATE_DIL, True)
        core = morph(hard, CORE_ERO, False)
        if self.wall is None or self.n % 120 == 0:
            self.wall = fit_wall(t, gate)
        d = (ycc(t) - ycc(self.wall)).pow(2).sum(0).sqrt()
        fg = ((d - T0) / (T1 - T0)).clamp(0, 1)
        a = torch.maximum(fg, core) * gate
        # hole filling on a binarised copy at quarter res (speed), then upsample as a floor
        q = F.interpolate(a[None, None], (H // 4, W // 4), mode="area")[0, 0]
        qb = ((q > 0.5).byte() * 255).cpu().numpy()
        n_, lab, st, _ = cv2.connectedComponentsWithStats((qb > 0).astype(np.uint8), 8)
        if n_ > 1:  # keep the largest blob (the person)
            big = 1 + int(np.argmax(st[1:, cv2.CC_STAT_AREA]))
            qb = np.where(lab == big, 255, 0).astype(np.uint8)
        filled = fill_holes(qb)
        fl = torch.from_numpy(filled).to(dev).float()[None, None] / 255
        fl = F.interpolate(fl, (H, W), mode="bilinear", align_corners=False)[0, 0]
        keep = F.interpolate(torch.from_numpy(qb).to(dev).float()[None, None] / 255, (H, W), mode="bilinear",
                             align_corners=False)[0, 0]
        a = torch.where(fl > 0.99, torch.ones_like(a), a * (keep > 0.01).float())
        # guided filter at half res on luminance
        g = (0.2126 * t[0] + 0.7152 * t[1] + 0.0722 * t[2])[None, None]
        gh = F.interpolate(g, (H // 2, W // 2), mode="area")
        ah = F.interpolate(a[None, None], (H // 2, W // 2), mode="area")
        ah = guided(gh, ah, GF_R, GF_EPS)
        a = F.interpolate(ah, (H, W), mode="bilinear", align_corners=False)[0, 0].clamp(0, 1)
        a = ((a - 0.10) / 0.86).clamp(0, 1)
        if self.prev is not None:
            a = EMA * a + (1 - EMA) * self.prev
        self.prev = a
        self.n += 1
        return t, a

    def unmix(self, t, a):
        # un-mix the wall colour from edge pixels: F = (I - (1-a) W) / a
        aa = a.clamp(min=0.06)
        fg = ((t - (1 - a) * self.wall) / aa).clamp(0, 1)
        return torch.where(a > 0.97, t, fg)

    def composite(self, t, a, bg, fg=None):
        fg = self.unmix(t, a) if fg is None else fg
        out = fg * a + bg * (1 - a)
        return (out.clamp(0, 1) * 255 + 0.5).byte().permute(1, 2, 0).contiguous().cpu().numpy()


def reader(path, W, H, ss=None, t=None, scale=None):
    cmd = ["ffmpeg", "-v", "error"]
    if ss is not None: cmd += ["-ss", str(ss)]
    cmd += ["-i", path]
    if t is not None: cmd += ["-t", str(t)]
    sc = f"scale={scale[0]}:{scale[1]}:flags=area:" if scale else "scale="
    cmd += ["-map", "0:v:0", "-vf", sc + "in_color_matrix=bt709:in_range=tv,format=rgb24", "-f", "rawvideo", "-"]
    return subprocess.Popen(cmd, stdout=subprocess.PIPE, bufsize=W * H * 3 * 2)


def writer(path, src, W, H, rate, audio=True):
    cmd = ["ffmpeg", "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{W}x{H}", "-r", rate,
           "-i", "-", "-i", src, "-map", "0:v"] + (["-map", "1:a:0", "-c:a", "copy"] if audio else []) + [
           "-vf", "scale=out_color_matrix=bt709:out_range=tv,format=yuv420p",
           "-c:v", "hevc_nvenc", "-preset", "p5", "-rc", "vbr", "-cq", "16", "-b:v", "60M", "-maxrate", "90M",
           "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709", "-color_range", "tv",
           "-tag:v", "hvc1", "-shortest", path]
    return subprocess.Popen(cmd, stdin=subprocess.PIPE)


def main():
    mode = sys.argv[1]
    if mode == "test":
        video, bgp, outdir = sys.argv[2:5]; times = [float(x) for x in sys.argv[5:]]
        os.makedirs(outdir, exist_ok=True)
        W, H, rate, dur = probe(video)
        for ts in times:
            m = Matter(W, H, None)
            # warm up temporal state on 0.5 s before the target
            p = reader(video, W, H, ss=max(0, ts - 0.5), t=0.55)
            last = None
            while True:
                buf = p.stdout.read(W * H * 3)
                if len(buf) < W * H * 3: break
                rgb = np.frombuffer(buf, np.uint8).reshape(H, W, 3)
                last = (rgb, *m.alpha(rgb))
            p.wait()
            rgb, t, a = last
            fg = m.unmix(t, a); tag = f"{ts:05.1f}"
            cv2.imwrite(f"{outdir}/alpha_{tag}.png", (a * 255).byte().cpu().numpy())
            cv2.imwrite(f"{outdir}/white_{tag}.png", m.composite(t, a, m.white, fg)[:, :, ::-1])
            for spec in bgp.split(","):
                path, _, blur = spec.partition(":")
                bg = make_bg(path, W, H, blur=float(blur or 9))
                name = os.path.splitext(os.path.basename(path))[0] + "_b" + (blur or "9")
                cv2.imwrite(f"{outdir}/{name}_{tag}.png", m.composite(t, a, bg, fg)[:, :, ::-1])
            print("wrote", tag, flush=True)
        return
    if mode == "alpha":  # mask only, at reduced size: python matte.py alpha <video> <out.mp4> <w> <h>
        video, out_a, w, h = sys.argv[2], sys.argv[3], int(sys.argv[4]), int(sys.argv[5])
        W0, H0, rate, dur = probe(video); total = int(dur * eval(rate))
        global GATE_DIL, CORE_ERO, GF_R
        k = w / W0; GATE_DIL, CORE_ERO, GF_R = max(4, int(GATE_DIL * k)), max(4, int(CORE_ERO * k)), max(3, int(GF_R * k * 1.5))
        m = Matter(w, h, None); p = reader(video, w, h, scale=(w, h)); wa = writer(out_a, video, w, h, rate, False)
        import time; t0 = time.time(); i = 0
        while True:
            buf = p.stdout.read(w * h * 3)
            if len(buf) < w * h * 3: break
            t, a = m.alpha(np.frombuffer(buf, np.uint8).reshape(h, w, 3).copy())
            wa.stdin.write((a * 255 + 0.5).byte()[None].expand(3, -1, -1).permute(1, 2, 0).contiguous().cpu().numpy().tobytes())
            i += 1
            if i % 300 == 0: print(f"{i}/{total} {i / (time.time() - t0):.1f} fps", flush=True)
        wa.stdin.close(); wa.wait(); p.wait(); print("done", i, flush=True); return
    video, out_fg, out_a, out_w = sys.argv[2:6]
    W, H, rate, dur = probe(video)
    total = int(dur * eval(rate))
    m = Matter(W, H, None)
    p = reader(video, W, H)
    wf, wa, ww = writer(out_fg, video, W, H, rate), writer(out_a, video, W, H, rate, False), writer(out_w, video, W, H, rate)
    q = queue.Queue(maxsize=8)

    def pump():
        while True:
            buf = p.stdout.read(W * H * 3)
            if len(buf) < W * H * 3: q.put(None); return
            q.put(np.frombuffer(buf, np.uint8).reshape(H, W, 3))
    threading.Thread(target=pump, daemon=True).start()
    import time; t0 = time.time(); i = 0
    while True:
        rgb = q.get()
        if rgb is None: break
        t, a = m.alpha(rgb)
        fg = m.unmix(t, a)
        wf.stdin.write((fg * 255 + 0.5).byte().permute(1, 2, 0).contiguous().cpu().numpy().tobytes())
        wa.stdin.write((a * 255 + 0.5).byte()[None].expand(3, -1, -1).permute(1, 2, 0).contiguous().cpu().numpy().tobytes())
        ww.stdin.write(m.composite(t, a, m.white, fg).tobytes())
        i += 1
        if i % 120 == 0:
            el = time.time() - t0
            print(f"{i}/{total} frames  {i / el:.1f} fps  eta {(total - i) / (i / el) / 60:.1f} min", flush=True)
    for w_ in (wf, wa, ww): w_.stdin.close()
    for w_ in (wf, wa, ww): w_.wait()
    p.wait()
    print("done", i, "frames", flush=True)


if __name__ == "__main__":
    with torch.no_grad():
        main()
