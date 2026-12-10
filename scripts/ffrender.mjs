// The ffmpeg renderer: the edit from edit/timeline.json in one ffmpeg pass — hardware decode, frame-exact
// cuts by frame index, the punch-in zoom, the graphics from edit/overlay.ass (libass), hardware encode.
// No browser and no per-frame screenshots: the footage stays in the decoder's frames from start to
// finish, and only the text and shapes are drawn on top.
// Used by render.mjs (export and --draft) and stills.mjs (single frames for checking).
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { EXPORT, exists, gpuEncoder, p, probe, readJson, root } from "./lib.mjs";
import { compensateBt601 } from "./overlay.mjs";

let ffVersion = null;
// Major version of the ffmpeg on PATH (git builds count as new).
export function ffmpegMajor() {
  if (ffVersion !== null) return ffVersion;
  const out = spawnSync("ffmpeg", ["-hide_banner", "-version"], { encoding: "utf8" }).stdout ?? "";
  const v = out.match(/ffmpeg version n?(\d+)\./);
  ffVersion = v ? Number(v[1]) : /ffmpeg version (N-|git)/.test(out) ? 99 : 0;
  return ffVersion;
}

const run = (argv) => spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", ...argv], { encoding: "utf8", cwd: root });

// Hardware the render can use: an encoder that really encodes (gpuEncoder tries one frame) and a decoder
// that really decodes this project's footage. Decoding on the GPU keeps the CPU free for the overlay.
export function hardware({ noGpu = false } = {}) {
  if (noGpu) return { enc: null, hwdec: [] };
  const enc = gpuEncoder();
  const accel = enc === "h264_nvenc" ? "cuda" : enc === "h264_videotoolbox" ? "videotoolbox" : null;
  let hwdec = [];
  if (accel && exists("assets/main.mp4")) {
    const r = run(["-hwaccel", accel, "-i", "assets/main.mp4", "-frames:v", "1", "-f", "null", "-"]);
    if (r.status === 0) hwdec = ["-hwaccel", accel];
  }
  return { enc, hwdec };
}

// Encoder settings. "final": quality-capped VBR at ≤ 60 Mbit/s — inside YouTube's recommended
// 53–68 Mbit/s for 4K 60 fps and under finalize.mjs' 80 Mbit/s re-encode threshold, so the picture is
// encoded exactly once. NVENC p4 + hq tuning: at this bitrate the slower presets buy no visible quality
// (NVENC Application Note: Ampere HEVC/H.264 roughly 1.7× faster at P3 than P5) and the encoder is the
// slowest stage of the pipeline. "draft": fast, small, for review on a phone.
export function encoderArgs(enc, quality, fps) {
  const common = ["-pix_fmt", "yuv420p", "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv", "-g", String(2 * fps)];
  const draft = quality === "draft";
  if (enc === "h264_nvenc") return ["-c:v", "h264_nvenc", "-preset", draft ? "p1" : "p4", "-tune", "hq", "-rc", "vbr", "-cq", draft ? "26" : "19", "-b:v", "0",
    "-maxrate", draft ? "12M" : "60M", "-bufsize", draft ? "24M" : "120M", "-profile:v", "high", "-spatial-aq", "1", ...common];
  if (enc === "h264_videotoolbox") return ["-c:v", "h264_videotoolbox", "-b:v", draft ? "8M" : "50M", "-profile:v", "high", ...common];
  if (enc === "h264_qsv") return ["-c:v", "h264_qsv", "-preset", draft ? "veryfast" : "faster", "-global_quality", draft ? "28" : "21", "-profile:v", "high", ...common];
  return ["-c:v", "libx264", "-preset", draft ? "veryfast" : "faster", "-crf", draft ? "23" : "18", "-maxrate", draft ? "12M" : "60M", "-bufsize", draft ? "24M" : "120M", "-profile:v", "high", ...common];
}

// GSAP eases as ffmpeg expressions of P (0…1).
const EASE = {
  none: "@", "power1.in": "@*@", "power1.out": "1-pow(1-@,2)", "power2.in": "pow(@,3)", "power2.out": "1-pow(1-@,3)",
  "power2.inOut": "if(lt(@,0.5),4*pow(@,3),1-pow(-2*@+2,3)/2)", "sine.inOut": "(1-cos(PI*@))/2",
};
const n6 = (x) => +Number(x).toFixed(6);
// Scale of the main video over composition time t, from build.mjs' zoom tweens (the GSAP timeline).
export function zoomExpr(tweens) {
  const tw = (tweens ?? []).filter((x) => x && Number.isFinite(x.t));
  if (!tw.length || tw.every((x) => Math.abs(x.to - 1) < 1e-4 && Math.abs((x.from ?? 1) - 1) < 1e-4)) return null;
  const seg = (x) => {
    if (!(x.d > 0)) return `${n6(x.to)}`;
    const P = `((t-${n6(x.t)})/${n6(x.d)})`;
    return `if(lt(t,${n6(x.t + x.d)}),${n6(x.from)}+(${n6(x.to - x.from)})*(${(EASE[x.ease] ?? EASE.none).replace(/@/g, P)}),${n6(x.to)})`;
  };
  let rest = seg(tw.at(-1));
  for (let i = tw.length - 2; i >= 0; i--) rest = `if(lt(t,${n6(tw[i + 1].t)}),${seg(tw[i])},${rest})`;
  return `if(lt(t,${n6(tw[0].t)}),${n6(tw[0].from ?? 1)},${rest})`;
}

// Piecewise-linear volume envelope (HyperFrames' music automation) as a volume= expression.
function volumeExpr(points) {
  const pts = [...points].sort((a, b) => a.t - b.t);
  let e = `${n6(pts.at(-1).v)}`;
  for (let i = pts.length - 2; i >= 0; i--) {
    const a = pts[i], b = pts[i + 1];
    const span = Math.max(1e-6, b.t - a.t);
    e = `if(lt(t,${n6(b.t)}),${n6(a.v)}+(${n6((b.v - a.v) / span)})*(t-${n6(a.t)}),${e})`;
  }
  return `if(lt(t,${n6(pts[0].t)}),${n6(pts[0].v)},${e})`;
}

export function loadTimeline() {
  if (!exists("edit/timeline.json")) throw new Error("no build yet — run build.mjs first");
  const tl = readJson("edit/timeline.json");
  if (!tl.audio || !tl.zoom || tl.fps === undefined) throw new Error("edit/timeline.json is from an older build.mjs — run build.mjs again");
  if (!tl.overlay || !exists(tl.overlay)) throw new Error("edit/overlay.ass is missing — run setup.mjs (installs the overlay fonts), then build.mjs");
  return tl;
}

// The mixed soundtrack of the whole composition as a float WAV: the kept speech (30 ms fades at each
// cut, as HyperFrames does), the intro's own audio or silence, the music bed with its automation, and
// the sound effects — summed without normalising (amix normalize=0, like HyperFrames).
export function renderAudio(tl, outWav) {
  const media = readJson("edit/media.json");
  const total = tl.total;
  const inputs = [], graph = [];
  const input = (file, pre = []) => { inputs.push(...pre, "-i", file); return inputs.filter((x) => x === "-i").length - 1; };
  // Mono sources go to both channels at full level (ffmpeg's default upmix is −3 dB, which would put a
  // mono voice 3 dB lower against stereo music than HyperFrames' mix has it).
  const fmtOf = (file) => `${probe(p(file)).raw.a?.channels === 1 ? "pan=stereo|c0=c0|c1=c0," : ""}aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo`;
  const fmt = "aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo";
  const fade = (d) => { const f = Math.min(tl.audio.clipFade ?? 0.03, d / 2); return f > 0 ? `,afade=t=in:st=0:d=${n6(f)},afade=t=out:st=${n6(d - f)}:d=${n6(f)}` : ""; };
  const main = input(tl.audio.main.file);
  const mains = tl.clips.filter((c) => c.kind === "main");
  graph.push(`[${main}:a]${fmtOf(tl.audio.main.file)},asplit=${mains.length}${mains.map((_, i) => `[ms${i}]`).join("")}`);
  const pieces = [];
  let mi = 0, introIn = null;
  for (const c of tl.clips) {
    const label = `pc${pieces.length}`;
    if (c.kind === "main") {
      graph.push(`[ms${mi++}]atrim=start=${n6(c.mediaStart)}:end=${n6(c.mediaStart + c.dur)},asetpts=PTS-STARTPTS${fade(c.dur)}[${label}]`);
    } else if (tl.audio.intro?.audio) {
      introIn ??= input(tl.audio.intro.file);
      graph.push(`[${introIn}:a]${fmtOf(tl.audio.intro.file)},atrim=0:${n6(c.dur)},asetpts=PTS-STARTPTS,apad=whole_dur=${n6(c.dur)}${fade(c.dur)}[${label}]`);
    } else graph.push(`aevalsrc=0|0:s=48000:d=${n6(c.dur)},${fmt}[${label}]`);
    pieces.push(label);
  }
  graph.push(`${pieces.map((x) => `[${x}]`).join("")}concat=n=${pieces.length}:v=0:a=1[voice]`);
  const mix = ["[voice]"];
  if (tl.audio.music && media.music) {
    const mu = input(tl.audio.music.file, tl.audio.music.start ? ["-ss", String(tl.audio.music.start)] : []);
    graph.push(`[${mu}:a]${fmtOf(tl.audio.music.file)},atrim=0:${n6(total)},asetpts=PTS-STARTPTS,volume='${volumeExpr(tl.audio.music.points)}':eval=frame[music]`);
    mix.push("[music]");
  }
  (tl.sfx ?? []).forEach((s, i) => {
    const si = input(s.file);
    const ms = Math.round(s.start * 1000);
    graph.push(`[${si}:a]${fmtOf(s.file)},atrim=0:${n6(s.dur)},asetpts=PTS-STARTPTS,volume=${n6(s.gain)},adelay=${ms}|${ms}[sfx${i}]`);
    mix.push(`[sfx${i}]`);
  });
  graph.push(mix.length > 1
    ? `${mix.join("")}amix=inputs=${mix.length}:duration=first:dropout_transition=0:normalize=0,atrim=0:${n6(total)}[aout]`
    : `[voice]atrim=0:${n6(total)}[aout]`);
  const r = spawnSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", ...inputs, "-filter_complex", graph.join(";"), "-map", "[aout]", "-c:a", "pcm_f32le", "-ar", "48000", outWav], { encoding: "utf8", cwd: root });
  if (r.status !== 0) throw new Error(`audio mix failed:\n${r.stderr.slice(-2000)}`);
}

// ffmpeg arguments for frames [t0, t1) of the composition at `fps`, `scale` (1 = layout size, 2 = 4K).
// out: a video file (with `audio`, a WAV of the whole mix) or, with `still`, one image.
export function videoArgs(tl, { t0 = 0, t1 = tl.total, fps = tl.fps, scale = EXPORT.scale, out, audio = null, still = false, enc = null, hwdec = [], quality = "final" }) {
  const media = readJson("edit/media.json");
  const canvas = media.main.canvas;
  const outW = canvas.width * scale, outH = canvas.height * scale;
  const k0 = Math.round(t0 * fps), k1 = Math.max(k0 + 1, Math.round(t1 * fps));
  const files = { main: tl.audio.main.file, intro: tl.audio.intro?.file };
  const info = {};
  for (const [k, f] of Object.entries(files)) if (f) { const pr = probe(p(f)); info[k] = { fps: pr.fps, w: pr.width, h: pr.height, dur: pr.duration }; }

  // Every output frame k shows composition time k/fps; the clip on screen then decides the source frame.
  // Frames are picked by index (select on n), so cuts are frame-exact and nothing depends on seeking
  // landing on a particular timestamp.
  const pieces = [];
  for (const c of tl.clips) {
    const a = Math.max(k0, Math.ceil(c.start * fps - 1e-6)), b = Math.min(k1, Math.ceil((c.start + c.dur) * fps - 1e-6));
    if (b <= a) continue;
    const key = c.kind === "main" ? "main" : "intro";
    const src = info[key];
    const ratio = src.fps / fps;
    const step = Math.round(ratio);
    if (Math.abs(ratio - step) > 0.01 || step < 1) throw new Error(`${files[key]} is ${src.fps} fps — it must be a whole multiple of ${fps} fps; re-run prep.mjs`);
    const off = (c.kind === "main" ? c.mediaStart : 0) - c.start;
    // the frame on screen at time t is the last one that started at or before t (as in a browser)
    const first = Math.floor((off + a / fps) * src.fps + 1e-6);
    const maxIdx = Math.floor(src.dur * src.fps) - 1;
    pieces.push({ key, first, n: b - a, step, maxIdx });
  }
  // Runs: consecutive pieces of one file going forward with small gaps decode as one input; a jump
  // back (a reordered hook) or a long gap starts a new, seeked input.
  const runs = [];
  for (const pc of pieces) {
    const last = runs.at(-1);
    const lastEnd = last ? last.pieces.at(-1).first + (last.pieces.at(-1).n - 1) * last.pieces.at(-1).step : 0;
    if (last && last.key === pc.key && pc.first > lastEnd && pc.first - lastEnd <= 6 * info[pc.key].fps) last.pieces.push(pc);
    else runs.push({ key: pc.key, pieces: [pc] });
  }
  // Each input holds a decoder; on the GPU, many 4K decoders at once can run out of memory.
  const useHw = hwdec.length && runs.length <= 8 ? hwdec : [];
  const inputs = [], graph = [];
  runs.forEach((r, i) => {
    const fpsSrc = info[r.key].fps;
    const R = r.pieces[0].first;
    const L = r.pieces.at(-1).first + (r.pieces.at(-1).n - 1) * r.pieces.at(-1).step;
    inputs.push(...useHw, "-ss", n6(Math.max(0, (R - 0.5) / fpsSrc)), "-t", n6((L - R + 2) / fpsSrc), "-i", files[r.key]);
    const terms = r.pieces.map((pc) => {
      const a = pc.first - R, b = a + (pc.n - 1) * pc.step;
      return pc.step > 1 ? `between(n,${a},${b})*not(mod(n-${a},${pc.step}))` : `between(n,${a},${b})`;
    });
    // A source shorter than the edit (the last frame of the last clip) repeats its final frame.
    const need = r.pieces.reduce((s, pc) => s + pc.n, 0);
    const short = r.pieces.at(-1).first + (r.pieces.at(-1).n - 1) * r.pieces.at(-1).step > r.pieces.at(-1).maxIdx;
    graph.push(`[${i}:v:0]select='${terms.join("+")}',setpts=N/(${fps}*TB)${short ? `,tpad=stop_mode=clone:stop=${need}` : ""},trim=end_frame=${need}[r${i}]`);
  });
  const src = runs.length > 1 ? `${runs.map((_, i) => `[r${i}]`).join("")}concat=n=${runs.length}:v=1:a=0` : "[r0]null";
  const chain = [`setpts=PTS+${n6(k0 / fps)}/TB`];
  const mainW = info.main.w, mainH = info.main.h;
  const z = zoomExpr(tl.zoom.tweens);
  const flags = quality === "final" ? "bicubic" : "bilinear";
  // Without zoom, a draft or still only needs the size; with zoom, one scale does both.
  if (!z && (mainW !== outW || mainH !== outH)) chain.push(`scale=${outW}:${outH}:flags=${flags}`);
  if (z) {
    const [ox, oy] = String(tl.zoom.origin ?? "50% 38%").split(/\s+/).map((v) => parseFloat(v) / 100);
    const zw = `2*trunc(${outW}*(${z})/2)`, zh = `2*trunc(${outH}*(${z})/2)`;
    // Scale around the origin (the eyes): the point at (ox, oy) of the frame stays where it is.
    chain.push(`scale=w='${zw}':h='${zh}':eval=frame:flags=${flags}`, `crop=w=${outW}:h=${outH}:x='(${zw}-${outW})*${n6(ox)}':y='(${zh}-${outH})*${n6(oy)}'`);
  }
  chain.push("setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv");
  // ffmpeg < 7 converts ASS colours with BT.601 whatever the video is — give it pre-compensated colours.
  let ass = tl.overlay;
  if (ffmpegMajor() < 7) {
    ass = "edit/overlay.bt601.ass";
    fs.writeFileSync(p(ass), compensateBt601(fs.readFileSync(p(tl.overlay), "utf8")));
  }
  // composition time for the overlay and zoom; the file itself starts at 0 (matters for --start)
  chain.push(`ass=filename=${ass}:fontsdir=assets/fonts`, "setpts=PTS-STARTPTS", "format=yuv420p");
  graph.push(`${src},${chain.join(",")}[v]`);
  const frames = k1 - k0;
  const argv = ["-y", "-hide_banner", "-nostdin", ...inputs];
  if (audio) argv.push("-ss", n6(k0 / fps), "-t", n6(frames / fps), "-i", audio);
  argv.push("-filter_complex", graph.join(";"), "-map", "[v]");
  if (still) argv.push("-frames:v", "1", "-update", "1", out);
  else {
    if (audio) argv.push("-map", `${runs.length}:a`, "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2");
    argv.push("-frames:v", String(frames), "-r", String(fps), ...encoderArgs(enc, quality, fps), out);
  }
  return { argv, frames, runs: runs.length, hw: useHw.length > 0 };
}

// Runs ffmpeg with a progress line every few seconds; resolves with the wall time.
export function runFfmpeg(argv, { frames = 0, label = "render" } = {}) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const child = spawn("ffmpeg", ["-hide_banner", "-loglevel", "error", "-nostats", "-progress", "pipe:1", ...argv.filter((a) => a !== "-hide_banner")], { cwd: root });
    let err = "", lastPrint = 0, frame = 0;
    child.stdout.on("data", (d) => {
      const m = String(d).match(/frame=(\d+)/g);
      if (m) frame = Number(m.at(-1).slice(6));
      if (frames && Date.now() - lastPrint > 5000) {
        lastPrint = Date.now();
        const s = (Date.now() - t0) / 1000, fps = frame / Math.max(s, 0.001);
        console.log(`  ${label}: ${frame}/${frames} frames · ${fps.toFixed(1)} fps · ${fps > 0 ? Math.max(0, (frames - frame) / fps).toFixed(0) : "?"} s left`);
      }
    });
    child.stderr.on("data", (d) => { err += d; if (err.length > 20000) err = err.slice(-10000); });
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve((Date.now() - t0) / 1000) : reject(new Error(`ffmpeg exited ${code}:\n${err.slice(-3000)}`))));
  });
}

export const relOut = (f) => path.relative(root, f).replace(/\\/g, "/");
