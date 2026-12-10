// Renders the project, then runs finalize + package.
//   node <skill>/scripts/render.mjs [--project <dir>] [--name reel] [--draft] [--no-gpu] [--start <s> --end <s>]
//        [--draft --size 720] [--engine ffmpeg|hyperframes] [--workers auto|N]   (--workers: hyperframes only)
// - Engine ffmpeg (default): one ffmpeg pass — GPU decode (CUDA / VideoToolbox), frame-exact cuts, the
//   punch-in zoom, the graphics from edit/overlay.ass burned in by libass, GPU encode (NVENC /
//   VideoToolbox / Quick Sync) straight to the delivery bitrate. No browser screenshots: on the
//   RTX 3060 Ti PC, HyperFrames needed 444 s for a 53 s 4K60 Reel plus a re-encode in finalize.
// - Engine hyperframes: the HTML composition (index.html) through HyperFrames, as before — for
//   anything the overlay can't show, or to compare.
// - Export is 4K UHD at 60 fps (EXPORT in lib.mjs: 2160×3840 portrait / 3840×2160 landscape). --draft is
//   a quick 1080p / 30 fps preview instead.
// - Never overwrites an earlier export: out/<name>.mp4, then <name>-2.mp4, … ; --draft writes
//   out/<name>-draft.mp4 (lower quality, no finalize/package).
// - --start/--end (composition seconds): render only that part, e.g. to check one passage at full quality.
// - Refuses a build that still carries the --guides overlay.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { args, EXPORT, exists, gpuEncoder, hyperframes, p, probe, readJson, resolutionPreset, root } from "./lib.mjs";
import { ffmpegMajor, hardware, loadTimeline, relOut, renderAudio, runFfmpeg, videoArgs } from "./ffrender.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const engine = typeof args.engine === "string" ? args.engine : "ffmpeg";
if (!["ffmpeg", "hyperframes"].includes(engine)) throw new Error(`--engine ${engine}: use ffmpeg or hyperframes`);
if (!exists("edit/timeline.json")) throw new Error("no build yet — run build.mjs first");
const timeline = readJson("edit/timeline.json");
if (timeline.guides) throw new Error("the build still has the --guides overlay — run build.mjs without --guides first");
const canvas = readJson("edit/media.json").main.canvas;
// --draft --size 720: a 720×1280 preview straight away (scale relative to the 1080 layout's short side)
const scale = args.draft ? (args.size ? Number(args.size) / Math.min(canvas.width, canvas.height) : 1) : EXPORT.scale;
if (!(scale > 0) || ((canvas.width * scale) % 2) || ((canvas.height * scale) % 2)) throw new Error(`--size ${args.size}: needs an even size such as 720 or 1080`);
const fps = args.draft ? 30 : EXPORT.fps;
// The renderer uses the prepared clips at the export size. Clips prepared before the 4K setting (or at
// another scale) would render soft or at the wrong frame rate, so say so up front.
if (exists("assets/main.mp4")) {
  const m = probe(p("assets/main.mp4"));
  if (m.width < canvas.width * EXPORT.scale || Math.abs(m.fps - EXPORT.fps) > 0.01)
    console.warn(`! assets/main.mp4 is ${m.width}x${m.height} @ ${m.fps} fps, the export wants ${canvas.width * EXPORT.scale}x${canvas.height * EXPORT.scale} @ ${EXPORT.fps} fps — re-run prep.mjs --main <raw> for a sharp, smooth result`);
}

const name = typeof args.name === "string" ? args.name : "reel";
fs.mkdirSync(p("out"), { recursive: true });
let out = p("out", args.draft ? `${name}-draft.mp4` : `${name}.mp4`);
for (let i = 2; !args.draft && fs.existsSync(out); i++) out = p("out", `${name}-${i}.mp4`);
const t0 = Number(args.start ?? 0), t1 = Math.min(Number(args.end ?? timeline.total), timeline.total);
const partial = t0 > 0 || t1 < timeline.total;
const dur = t1 - t0;
const wall = Date.now();

if (engine === "ffmpeg") {
  const tl = loadTimeline();
  const hw = hardware({ noGpu: !!args["no-gpu"] });
  if (ffmpegMajor() < 7) console.warn(`! ffmpeg ${ffmpegMajor()}: overlay colours are converted for its BT.601 bug; ffmpeg ≥ 7 is exact (and faster)`);
  const wav = p("out", `.${name}-mix.wav`);
  const ta = Date.now();
  renderAudio(tl, wav);
  const audioSecs = (Date.now() - ta) / 1000;
  const { argv, frames, runs, hw: hwUsed } = videoArgs(tl, { t0, t1, fps, scale, out, audio: wav, enc: hw.enc, hwdec: hw.hwdec, quality: args.draft ? "draft" : "final" });
  console.log(`rendering ${relOut(out)} · ${canvas.width * scale}x${canvas.height * scale} @ ${fps} fps · ${dur.toFixed(1)} s (${frames} frames) · ` +
    `decode ${hwUsed ? hw.hwdec[1] : "CPU"} · encode ${hw.enc ?? "libx264 (CPU)"} · ${runs} input${runs > 1 ? "s" : ""}`);
  if (args.verbose) console.log("ffmpeg", argv.map((a) => (/[\s;'(]/.test(a) ? JSON.stringify(a) : a)).join(" "));
  let secs;
  try { secs = await runFfmpeg(argv, { frames, label: args.draft ? "draft" : "render" }); }
  catch (e) {
    // A GPU path that passed the one-frame probe can still fail on the real job (driver, memory):
    // fall back to the CPU once rather than leave nothing.
    if (!hw.enc && !hwUsed) throw e;
    console.warn(`! GPU render failed — retrying on the CPU\n${String(e.message).split("\n").slice(-4).join("\n")}`);
    const cpu = videoArgs(tl, { t0, t1, fps, scale, out, audio: wav, enc: null, hwdec: [], quality: args.draft ? "draft" : "final" });
    secs = await runFfmpeg(cpu.argv, { frames, label: "render (CPU)" });
  }
  fs.rmSync(wav, { force: true });
  console.log(`rendered in ${((Date.now() - wall) / 1000).toFixed(0)} s (${(dur / ((Date.now() - wall) / 1000)).toFixed(2)}× realtime) · video ${secs.toFixed(1)} s = ${(frames / secs).toFixed(1)} fps · audio mix ${audioSecs.toFixed(1)} s`);
} else {
  if (!exists("index.html")) throw new Error("no index.html — run build.mjs first");
  const gpu = args["no-gpu"] ? null : gpuEncoder();
  if (scale !== 1 && scale !== EXPORT.scale) throw new Error("--size is for the ffmpeg engine");
  const flags = ["render", root, "-o", out, "--fps", String(fps), "--resolution", resolutionPreset(canvas, scale), "--quality", args.draft ? "draft" : "high",
    "--workers", typeof args.workers === "string" ? args.workers : "auto", ...(gpu ? ["--gpu"] : []), ...(partial ? ["--start", String(t0), "--end", String(t1)] : [])];
  console.log(`rendering ${path.relative(root, out)} with HyperFrames · ${canvas.width * scale}x${canvas.height * scale} @ ${fps} fps · ${dur.toFixed(1)} s · workers ${flags[flags.indexOf("--workers") + 1]} · ${gpu ? `GPU encode (${gpu})` : "CPU encode"}`);
  const r = hyperframes(flags, { stdio: ["ignore", "pipe", "pipe"] });
  const log = `${r.stdout}${r.stderr}`.replace(/\x1b\[[0-9;]*m/g, "");
  if (r.status !== 0 || !fs.existsSync(out)) {
    console.error(log.split(/\r?\n/).filter((l) => /✗|error|failed/i.test(l)).slice(-12).join("\n") || log.slice(-2000));
    process.exit(1);
  }
  const secs = (Date.now() - wall) / 1000;
  console.log(`rendered in ${secs.toFixed(0)} s (${(dur / secs).toFixed(2)}× realtime)  ${(log.match(/(beginframe|screenshot) capture[^\n]*/) ?? [""])[0].trim()}`);
}
if (args.draft || partial) process.exit(0);

for (const [script, file] of [["finalize.mjs", out], ["package.mjs", out.replace(/\.mp4$/, ".final.mp4")]]) {
  const s = spawnSync(process.execPath, [path.join(HERE, script), file, "--project", root], { stdio: "inherit", cwd: root });
  if (s.status !== 0) process.exit(s.status ?? 1);
}
