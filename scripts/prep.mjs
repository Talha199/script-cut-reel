// Prepares raw media for the composition.
//   node <skill>/scripts/prep.mjs --main <raw.mp4> [--intro <intro.mp4>] [--music <music.mp3>]
//        [--speed 1.1] [--grade "eq=gamma=1.05:saturation=1.04"] [--clean] [--audio-only]
//        [--canvas auto|portrait|landscape] [--fit crop|pad] [--intro-fit crop|pad]
//        [--focus-x 0.5] [--focus-y 0.5] [--reframe track|auto|<zoom>] [--tonemap mobius|reinhard|hable|none]
//        [--full] [--no-gpu]
// - probes each file into edit/media.json
// - extracts edit/main.wav (16 kHz mono, RAW timing) for transcription / silence detection
// - re-encodes videos to the canvas with a dense GOP (every frame seekable for the renderer),
//   loudness-normalised audio, and for the main video optional speed-up (pitch-preserving),
//   voice cleanup and colour grade
// - HDR sources (iPhone HLG, PQ) are tone-mapped to SDR BT.709 before any grade
// - aspect mismatches are cover-cropped (Instagram recommends Reels with borders less); --fit pad
//   letterboxes instead. --canvas portrait turns a landscape recording into a 9:16 Reel; --focus-x
//   (0 = left edge, 1 = right) keeps the speaker in frame. --reframe auto applies face.py's zoom and
//   per-shot crop (face centred, chin above the captions). --reframe track applies recenter.py's
//   smooth face track (edit/centre.json): the crop follows the speaker frame by frame, cut from the
//   full-resolution source inside this encode — no separate centred file, one encode less.
// - Kept parts only: once edit/project.json has segments, only those (±1 s, so in/out points can still
//   move a little) are encoded, and media.main.ranges maps media time → position in assets/main.mp4
//   (build.mjs applies it). A 3-minute recording for a 55 s Reel encodes ~1 minute. --full encodes all.
//   After moving a segment further than the margin, build.mjs says to re-run prep.
// - --intro takes a file or the name of a bundled intro in <skill>/intros/ (--intro hutbe)
// Re-run with only --main to change speed/grade; intro/music entries in media.json are kept.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { args, EXPORT, exists, ff, gpuEncoder, hasFilter, isHdr, p, probe, readJson, SKILL_DIR, tonemapFilter, writeJson } from "./lib.mjs";

// Everything lands at the same loudness so the music bed level means the same thing on any source.
// The finished mix gets its delivery loudness in finalize.mjs.
const LOUDNORM = "loudnorm=I=-16:TP=-1.5:LRA=11";
// Phone-voice cleanup: rumble out, gentle adaptive denoise (nf below −25 dB turns voices watery),
// light de-essing and compression.
const CLEAN = "highpass=f=80,afftdn=nf=-25:tn=1,deesser=i=0.3,acompressor=threshold=0.1:ratio=2.5:attack=10:release=200:makeup=1.5";

// The canvas is the layout size the composition is built on (build.mjs reads it from media.json). The
// encoded assets are EXPORT.scale× larger (2160×3840 at scale 2) to match the 4K render.
const canvasFor = (info, mode = "auto") => {
  const portrait = mode === "portrait" || (mode === "auto" && info.height > info.width);
  return portrait ? { width: 1080, height: 1920 } : { width: 1920, height: 1080 };
};

function fit(info, canvas, mode, label) {
  const W = canvas.width * EXPORT.scale, H = canvas.height * EXPORT.scale;
  const ratio = info.width / info.height / (W / H);
  if (mode === "pad") {
    if (Math.abs(ratio - 1) > 0.01) console.warn(`! ${label}: letterboxed ${info.width}x${info.height} into ${W}x${H} — Instagram shows bordered Reels less`);
    return `scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=${EXPORT.fps}`;
  }
  const lost = Math.round((1 - Math.min(ratio, 1 / ratio)) * 100);
  if (lost > 10) console.warn(`! ${label}: cover-crop cuts ${lost}% of the ${ratio > 1 ? "width" : "height"} — check the framing (--focus-x/--focus-y), or --${label === "main" ? "" : "intro-"}fit pad`);
  const rf = label === "main" ? reframe : null;
  if (rf?.mode === "track") return trackCrop(info, canvas);
  const z = rf?.zoom ?? 1;
  const up = Math.max(W / info.width, H / info.height) * z;
  if (up > 1.1) console.warn(`! ${label}: upscaled ${up.toFixed(2)}× — expect a softer picture`);
  // Reframe: scale up by `zoom` and crop each shot at its own focus (crop expressions see t = output
  // time, so shot starts are divided by the speed). Commas inside a filter expression need escaping.
  const pick = (k, fallback) => {
    if (!rf?.shots?.length) return String(fallback);
    const sp = Number(args.speed ?? 1);
    return rf.shots.slice(1).reduceRight((acc, s, i) => `if(lt(t\\,${toProxy(s.from / sp).toFixed(3)})\\,${rf.shots[i][k]}\\,${acc})`, String(rf.shots.at(-1)[k]));
  };
  const fx = pick("fx", Number(args["focus-x"] ?? 0.5)), fy = pick("fy", Number(args["focus-y"] ?? 0.5));
  const even = (v) => Math.ceil(v / 2) * 2;
  return `scale=${even(W * z)}:${even(H * z)}:force_original_aspect_ratio=increase,crop=${W}:${H}:(iw-ow)*${fx}:(ih-oh)*${fy},setsar=1,fps=${EXPORT.fps}`;
}

// --reframe track: recenter.py's smooth per-frame face track (edit/centre.json). --reframe auto: zoom +
// per-shot focus from edit/face.json (face.py). --reframe 1.15: a fixed zoom with --focus-x/--focus-y.
// Centres the speaker and lifts the chin above the caption band.
const need = (file, script) => (exists(file) ? readJson(file) : (() => { throw new Error(`--reframe ${args.reframe} needs ${file} — run scripts/${script} first`); })());
const centre = args.reframe === "track" ? need("edit/centre.json", "recenter.py --project <dir>") : null;
const reframe = centre
  ? { mode: "track", zoom: centre.zoom, chinOut: centre.chinOut, eyesOut: centre.eyesOut, maxOffCentre: centre.maxOffCentre, detector: centre.detector }
  : args.reframe === "auto" ? need("edit/face.json", "face.py").reframe
  : typeof args.reframe === "string" ? { zoom: Math.min(1.5, Math.max(1, Number(args.reframe))), shots: [] } : null;
if (centre && args.main && path.resolve(args.main) !== centre.source)
  console.warn(`! edit/centre.json was measured on ${centre.source}, not ${path.resolve(args.main)} — re-run recenter.py if that's a different recording`);

// ── kept parts (media.main.ranges) ──
// Media time = raw / speed. Each range is [from, to) in media time on the output frame grid, `at` its
// start in assets/main.mp4. null = the whole file.
const PAD = 1.0;
let ranges = null;
function keptRanges(info, speed) {
  if (args.full || !exists("edit/project.json")) return null;
  const segs = readJson("edit/project.json").segments ?? [];
  if (!segs.length) return null;
  const F = EXPORT.fps, last = Math.floor((info.duration / speed) * F);
  const ks = segs.map((x) => [Math.max(0, Math.floor((x.in / speed - PAD) * F)), Math.min(last, Math.ceil((x.out / speed + PAD) * F))])
    .filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
  const merged = [];
  for (const [a, b] of ks) {
    if (merged.length && a <= merged.at(-1)[1] + F) merged.at(-1)[1] = Math.max(merged.at(-1)[1], b); // gaps under 1 s: keep them
    else merged.push([a, b]);
  }
  let at = 0;
  return merged.map(([a, b]) => { const r = { from: a / F, to: b / F, at: at / F, fromFrame: a, toFrame: b }; at += b - a; return r; });
}
// media time → time in assets/main.mp4 (a time in a dropped gap lands on the next kept part)
function toProxy(tm) {
  if (!ranges) return tm;
  for (const r of ranges) {
    if (tm < r.from) return r.at;
    if (tm <= r.to) return r.at + tm - r.from;
  }
  const z = ranges.at(-1);
  return z.at + z.to - z.from;
}

// filter-graph value for a file path (quoted; ffmpeg wants forward slashes, and a quote can't be escaped inside quotes)
const fpath = (f) => { if (f.includes("'")) throw new Error(`path with a ' can't go into an ffmpeg filter: ${f}`); return `'${f.replace(/\\/g, "/")}'`; };

// --reframe track: crop window of the cover crop / zoom at source resolution, x per output frame from the
// face track (sendcmd → crop x, written for every frame where the whole-pixel position changes), y fixed
// so the median chin sits at centre.json's chinTarget. Crop first, then scale: only the kept window is scaled.
function trackCrop(info, canvas) {
  const W = canvas.width * EXPORT.scale, H = canvas.height * EXPORT.scale, F = EXPORT.fps;
  const sw = info.width, sh = info.height, aspect = W / H;
  const [bw, bh] = sw / sh > aspect ? [sh * aspect, sh] : [sw, sw / aspect];
  const even = (v) => Math.max(2, Math.floor(v / 2) * 2);
  const cw = even(bw / centre.zoom), ch = even(bh / centre.zoom);
  const y0 = Math.round(Math.min(Math.max(0, centre.chinSrc * sh - centre.chinTarget * ch), sh - ch));
  const speed = Number(args.speed ?? 1);
  const cr = centre.ranges;
  const cxAt = (raw) => { // linear interpolation in the 10 Hz track; outside it, the nearest measured value
    let best = null, bestGap = Infinity;
    for (const r of cr) {
      if (raw >= r.from && raw <= r.to) {
        const u = (raw - r.from) * centre.rate, i = Math.min(Math.floor(u), r.cx.length - 1), j = Math.min(i + 1, r.cx.length - 1);
        return r.cx[i] + (r.cx[j] - r.cx[i]) * (u - i);
      }
      const gap = raw < r.from ? r.from - raw : raw - r.to;
      if (gap < bestGap) { bestGap = gap; best = raw < r.from ? r.cx[0] : r.cx.at(-1); }
    }
    return best;
  };
  // output frames of assets/main.mp4 and their media times
  const spans = ranges ?? [{ from: 0, to: info.duration / speed, at: 0 }];
  const lines = [];
  let prev = null;
  for (const r of spans) {
    const n = Math.round((r.to - r.from) * F);
    for (let k = 0; k < n; k++) {
      // Even x only: GPU-decoded frames are NV12/P010 (U and V interleaved), and an odd crop offset swaps
      // the colour channels — a red shirt turns blue on every odd frame (seen 2026-12-18). 2 source px is
      // ~1 px on a phone, so the glide stays smooth.
      const x = 2 * Math.round(Math.min(Math.max(0, cxAt((r.from + k / F) * speed) * sw - cw / 2), sw - cw) / 2);
      if (x === prev) continue;
      const tp = r.at + k / F;
      lines.push(`${Math.max(0, tp - 0.5 / F).toFixed(5)} crop x ${x};`);
      prev = x;
    }
  }
  fs.writeFileSync(p("edit/centre.cmd"), lines.join("\n") + "\n");
  const up = W / cw;
  console.log(`main: following the face (${centre.detector ?? "track"}) · crop ${cw}x${ch} of ${sw}x${sh} → ${W}x${H}` +
    ` (zoom ${centre.zoom}×, upscale ${up.toFixed(2)}×) · chin at ${(centre.chinOut * 100).toFixed(0)} % · ${lines.length} crop moves`);
  if (up > 1.5) console.warn(`! main: upscaled ${up.toFixed(2)}× — expect a softer picture`);
  if (centre.maxOffCentre > 0.02) console.warn(`! main: off-centre by up to ${(centre.maxOffCentre * 100).toFixed(1)} % of the width where the crop hits the frame edge (raise --max-zoom in recenter.py, or accept it)`);
  return `sendcmd=f=${fpath(p("edit/centre.cmd"))},crop=w=${cw}:h=${ch}:x=${2 * Math.round((sw - cw) / 4)}:y=${2 * Math.round(y0 / 2)},scale=${W}:${H}:flags=bicubic,setsar=1,fps=${F}`;
}

const TONEMAP = typeof args.tonemap === "string" ? args.tonemap : "mobius";
// Scale/crop first, tone-map after: float tone-mapping on 4K 60 fps is several times slower.
function videoChain(info, canvas, fitMode, label, extra = []) {
  if (isHdr(info) && TONEMAP !== "none" && !(hasFilter("zscale") && hasFilter("tonemap")))
    console.warn(`! ${label} is HDR but this ffmpeg has no zscale/tonemap (built without zimg) — it will look grey. Use a full build (gyan.dev / BtbN on Windows, Homebrew, Debian/Ubuntu packages).`);
  const hdr = isHdr(info) && TONEMAP !== "none" && hasFilter("zscale") && hasFilter("tonemap");
  if (isHdr(info)) console.log(`${label}: HDR (${info.color.transfer}) → ${hdr ? `tone-mapped to BT.709 (${TONEMAP})` : "NOT tone-mapped (--tonemap none)"}`);
  // setparams: ffmpeg writes colour tags from the frames, so untagged SDR sources need the label here.
  return { hdr, vf: [...extra.slice(0, 1), fit(info, canvas, fitMode, label), hdr && tonemapFilter(info, TONEMAP), ...extra.slice(1),
    "setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv"].filter(Boolean).join(",") };
}

// NVENC (with CUDA decode) when it works: 4K 60 fps through libx264 takes many times longer. The
// filters still run on the CPU, so tone-mapping and cropping are unchanged. --no-gpu forces libx264.
const NVENC = !args["no-gpu"] && gpuEncoder() === "h264_nvenc";
const HWDEC = NVENC ? ["-hwaccel", "cuda"] : [];
const VIDEO_OUT = [...(NVENC ? ["-c:v", "h264_nvenc", "-preset", "p5", "-tune", "hq", "-rc", "vbr", "-cq", "18", "-b:v", "0", "-bf", "0"]
  : ["-c:v", "libx264", "-preset", "medium", "-crf", "18"]), "-g", String(EXPORT.fps), "-keyint_min", String(EXPORT.fps), "-pix_fmt", "yuv420p",
  "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv"];
console.log(`video encode: ${NVENC ? "GPU (h264_nvenc, CUDA decode)" : "CPU (libx264)"}`);
const AUDIO_OUT = ["-c:a", "aac", "-b:a", "320k", "-ar", "48000"];

// Cameras with a wireless mic often record it into ONE channel of a stereo track (2026-12-04 clip: left
// digital silence, right the voice). Left alone, the Reel has the voice in one ear only and sounds thin
// on phones. Measure both channels; when one is silent, put the live one on both.
function oneSidedFix(src) {
  const r = spawnSync("ffmpeg", ["-hide_banner", "-t", "120", "-i", src, "-map", "0:a:0", "-af",
    "astats=measure_perchannel=RMS_level:measure_overall=none", "-f", "null", "-"], { encoding: "utf8" });
  const rms = [...(r.stderr ?? "").matchAll(/RMS level dB: (-inf|-?[\d.]+)/g)].map((m) => (m[1] === "-inf" ? -Infinity : Number(m[1])));
  if (rms.length !== 2) return null;
  const [l, rt] = rms;
  if (l < -60 && rt > -45) return { stereo: "pan=stereo|c0=c1|c1=c1", mono: "pan=mono|c0=c1", live: "right" };
  if (rt < -60 && l > -45) return { stereo: "pan=stereo|c0=c0|c1=c0", mono: "pan=mono|c0=c0", live: "left" };
  return null;
}

const media = exists("edit/media.json") ? readJson("edit/media.json") : {};
fs.mkdirSync(p("assets"), { recursive: true });
fs.mkdirSync(p("edit"), { recursive: true });

if (typeof args.main === "string") {
  const info = probe(args.main);
  if (!info.hasVideo || !info.hasAudio) throw new Error(`${args.main}: needs a video and an audio track (found video: ${info.hasVideo}, audio: ${info.hasAudio})`);
  const canvas = canvasFor(info, typeof args.canvas === "string" ? args.canvas : "auto");
  const speed = Number(args.speed ?? 1);
  if (!(speed >= 0.5 && speed <= 2)) throw new Error("--speed must be between 0.5 and 2");
  const grade = typeof args.grade === "string" ? args.grade : null;
  const clean = !!args.clean;
  const fitMode = args.fit === "pad" ? "pad" : "crop";
  const side = oneSidedFix(args.main);
  if (side) console.warn(`! main: the audio is in the ${side.live} channel only — using it on both channels`);
  ff(["-i", args.main, "-map", "0:a:0", "-vn", "-af", [side?.mono, clean && CLEAN].filter(Boolean).join(",") || "anull", "-ac", "1", "-ar", "16000", p("edit/main.wav")]);
  ranges = args["audio-only"] ? null : keptRanges(info, speed);
  const audioPre = [side?.stereo, clean && CLEAN, speed !== 1 && `atempo=${speed}`].filter(Boolean);
  if (!ranges) {
    const { hdr, vf } = videoChain(info, canvas, fitMode, "main", [`setpts=PTS/${speed}`, grade]);
    media.main = { source: path.resolve(args.main), file: "assets/main.mp4", ...info, speed, grade, clean, oneSided: side?.live ?? null, fit: fitMode, tonemapped: hdr, canvas, scale: EXPORT.scale, reframe };
    if (!args["audio-only"]) {
      ff([...HWDEC, "-i", args.main, "-map", "0:v:0", "-map", "0:a:0", "-vf", vf, ...VIDEO_OUT,
        "-af", [...audioPre, LOUDNORM].join(","), ...AUDIO_OUT, "-movflags", "+faststart", p("assets/main.mp4")]);
    }
  } else {
    // Only the kept parts: speed, then the output frame grid, then cut by frame number (trim on pts in the
    // 1/fps time base after the fps filter — exact, no float seconds) and sample number for the audio, so
    // every range has exactly as many audio samples as video frames. Scaling, tone-mapping and the encode
    // then only see kept frames.
    const F = EXPORT.fps, SR = 48000, N = ranges.length;
    const kept = ranges.reduce((s, r) => s + r.to - r.from, 0);
    console.log(`main: encoding only the kept segments ±${PAD} s — ${kept.toFixed(1)} s of ${(info.duration / speed).toFixed(1)} s in ${N} part${N > 1 ? "s" : ""} (prep --full for everything)`);
    const { hdr, vf } = videoChain(info, canvas, fitMode, "main", [null, grade]);
    const vs = ranges.map((r, i) => `[vs${i}]trim=start_pts=${r.fromFrame}:end_pts=${r.toFrame},setpts=PTS-STARTPTS[vt${i}]`);
    const as = ranges.map((r, i) => `[as${i}]atrim=start_sample=${r.fromFrame * (SR / F)}:end_sample=${r.toFrame * (SR / F)},asetpts=PTS-STARTPTS[at${i}]`);
    const graph = [
      `[0:v:0]setpts=PTS/${speed},fps=${F},split=${N}${ranges.map((_, i) => `[vs${i}]`).join("")}`, ...vs,
      `${ranges.map((_, i) => `[vt${i}]`).join("")}concat=n=${N}:v=1:a=0,${vf}[v]`,
      `[0:a:0]${[...audioPre, `aresample=${SR}`].join(",")},asplit=${N}${ranges.map((_, i) => `[as${i}]`).join("")}`, ...as,
      `${ranges.map((_, i) => `[at${i}]`).join("")}concat=n=${N}:v=0:a=1,${LOUDNORM},aresample=${SR}[a]`,
    ].join(";");
    media.main = { source: path.resolve(args.main), file: "assets/main.mp4", ...info, speed, grade, clean, oneSided: side?.live ?? null, fit: fitMode, tonemapped: hdr, canvas, scale: EXPORT.scale, reframe,
      ranges: ranges.map(({ from, to, at }) => ({ from: +from.toFixed(6), to: +to.toFixed(6), at: +at.toFixed(6) })) };
    ff([...HWDEC, "-i", args.main, "-filter_complex", graph, "-map", "[v]", "-map", "[a]", ...VIDEO_OUT, ...AUDIO_OUT, "-movflags", "+faststart", p("assets/main.mp4")]);
  }
}

if (typeof args.intro === "string") {
  // A bare name (no such file) picks a bundled intro: --intro hutbe → <skill>/intros/hutbe.mp4
  const bundledPath = path.join(SKILL_DIR, "intros", `${args.intro}.mp4`);
  const bundled = !fs.existsSync(args.intro) && fs.existsSync(bundledPath) ? args.intro : null;
  if (!bundled && !fs.existsSync(args.intro)) {
    const names = fs.existsSync(path.join(SKILL_DIR, "intros")) ? fs.readdirSync(path.join(SKILL_DIR, "intros")).filter((x) => x.endsWith(".mp4")).map((x) => x.slice(0, -4)) : [];
    throw new Error(`--intro ${args.intro}: no such file${names.length ? ` (bundled intros: ${names.join(", ")})` : ""}`);
  }
  const src = bundled ? bundledPath : args.intro;
  const info = probe(src);
  // An audio stream of pure digital silence (common in exported title animations) counts as none.
  if (info.hasAudio) {
    const vd = spawnSync("ffmpeg", ["-hide_banner", "-i", src, "-map", "0:a:0", "-af", "volumedetect", "-f", "null", "-"], { encoding: "utf8" });
    const peak = (vd.stderr ?? "").match(/max_volume: (-inf|-?[\d.]+) dB/)?.[1];
    if (peak === "-inf" || (peak !== undefined && Number(peak) <= -80)) info.hasAudio = false; // volumedetect reports digital silence as -91 dB

  }
  const canvas = media.main?.canvas ?? canvasFor(info);
  const fitMode = args["intro-fit"] === "pad" ? "pad" : "crop";
  const { hdr, vf } = videoChain(info, canvas, fitMode, "intro");
  media.intro = { source: path.resolve(src), bundled, file: "assets/intro.mp4", ...info, fit: fitMode, tonemapped: hdr };
  if (bundled) console.log(`intro: bundled "${bundled}" · ${info.duration.toFixed(2)} s${info.hasAudio ? "" : " · silent (the music carries it)"}`);
  else if (info.duration > 2) console.warn(`! intro is ${info.duration.toFixed(1)} s — anything over ~1.5–2 s before the talk resumes costs viewers; see SKILL.md "Intro"`);
  ff([...HWDEC, "-i", src, "-map", "0:v:0", ...(info.hasAudio ? ["-map", "0:a:0"] : []), "-vf", vf, ...VIDEO_OUT,
    ...(info.hasAudio ? ["-af", LOUDNORM, ...AUDIO_OUT] : ["-an"]), "-movflags", "+faststart", p("assets/intro.mp4")]);
}

if (typeof args.music === "string") {
  const info = probe(args.music);
  media.music = { source: path.resolve(args.music), file: "assets/music.m4a", ...info };
  ff(["-i", args.music, "-map", "0:a:0", "-vn", "-af", LOUDNORM, ...AUDIO_OUT, p("assets/music.m4a")]);
}

writeJson("edit/media.json", media);
console.log(JSON.stringify(media, null, 2));
