// Delivery pass on a rendered MP4: two-pass loudness normalisation of the finished mix (the sources were
// only normalised one by one), faststart — plus a QA report that package.mjs reads. The video stream is
// copied untouched unless it is over --max-mbps (default 80): grainy footage at the renderer's "high"
// quality can reach hundreds of Mbit/s, and a bloated file only makes the upload slow and fragile. Then
// it's re-encoded at CRF 18, capped at 60 Mbit/s — inside YouTube's recommended 53–68 Mbit/s for 4K 60 fps
// SDR H.264 (support.google.com/youtube/answer/1722171). Instagram's own limit is far lower (see SKILL.md).
//   node <skill>/scripts/finalize.mjs out/reel.mp4 [--out out/reel.final.mp4] [--lufs -14] [--tp -1] [--max-mbps 80]
// No platform publishes a loudness target; −14 LUFS / −1 dBTP is the common short-form practice and
// keeps a Reel as loud as the ones around it. --lufs -16 for a quieter, more conservative master.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { args, EXPORT, exists, ff, gpuEncoder, p, probe, readJson } from "./lib.mjs";

const input = args._[0] ? path.resolve(args._[0]) : null;
if (!input || !fs.existsSync(input)) throw new Error("usage: finalize.mjs <rendered.mp4> [--out file] [--lufs -14] [--tp -1]");
const output = path.resolve(typeof args.out === "string" ? args.out : input.replace(/(\.final)?\.mp4$/i, ".final.mp4"));
if (output === input) throw new Error("--out must differ from the input");
const I = Number(args.lufs ?? -14), TP = Number(args.tp ?? -1), LRA = 11;
const src = probe(input);
const mbps = (src.raw.size * 8) / src.duration / 1e6;
// Re-encodes on NVENC when it works (a 4K60 libx264 pass takes minutes), else libx264; --no-gpu forces the CPU.
const nvenc = !args["no-gpu"] && gpuEncoder() === "h264_nvenc";
const VIDEO = mbps > Number(args["max-mbps"] ?? 80)
  ? [...(nvenc ? ["-c:v", "h264_nvenc", "-preset", "p5", "-tune", "hq", "-rc", "vbr", "-cq", "19"] : ["-c:v", "libx264", "-preset", "medium", "-crf", "18"]),
     "-maxrate", "60M", "-bufsize", "120M", "-profile:v", "high", "-pix_fmt", "yuv420p",
     "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv"]
  : ["-c:v", "copy"];
if (VIDEO[1] !== "copy") console.log(`render is ${mbps.toFixed(0)} Mbit/s → re-encoding video (${nvenc ? "NVENC CQ 19" : "CRF 18"}, ≤ 60 Mbit/s)`);
// HyperFrames' GPU (NVENC) path tags only the matrix and leaves primaries/transfer "unknown"; players
// then guess. The pixels are BT.709 either way, so write the full tag set into the H.264 headers —
// a bitstream edit, no re-encode.
const tagsOk = ["primaries", "transfer", "space"].every((k) => src.color?.[k] === "bt709");
// A re-encode inherits the "unknown" frame tags too, so it gets the same header edit.
if (VIDEO[1] !== "copy" || (!tagsOk && src.raw.v?.codec_name === "h264")) {
  VIDEO.push("-bsf:v", "h264_metadata=colour_primaries=1:transfer_characteristics=1:matrix_coefficients=1");
  console.log(`colour tags ${src.color.space ?? "?"}/${src.color.primaries ?? "?"}/${src.color.transfer ?? "?"} → bt709/bt709/bt709`);
}

const measure = (file, af) => {
  const r = spawnSync("ffmpeg", ["-hide_banner", "-i", file, "-map", "0:a:0", "-af", af, "-f", "null", "-"], { encoding: "utf8" });
  const json = r.stderr.slice(r.stderr.lastIndexOf("{"), r.stderr.lastIndexOf("}") + 1);
  if (!json) throw new Error(`loudnorm measurement failed:\n${r.stderr.slice(-800)}`);
  return JSON.parse(json);
};

const m1 = measure(input, `loudnorm=I=${I}:TP=${TP}:LRA=${LRA}:print_format=json`);
console.log(`measured: ${m1.input_i} LUFS · ${m1.input_tp} dBTP · LRA ${m1.input_lra}`);
ff(["-i", input, "-map", "0:v:0", "-map", "0:a:0", ...VIDEO,
  "-af", `loudnorm=I=${I}:TP=${TP}:LRA=${LRA}:measured_I=${m1.input_i}:measured_TP=${m1.input_tp}:measured_LRA=${m1.input_lra}:measured_thresh=${m1.input_thresh}:offset=${m1.target_offset}:linear=true`,
  "-c:a", "aac", "-b:a", "256k", "-ar", "48000", "-ac", "2", "-movflags", "+faststart", output]);

// ── QA ──
const info = probe(output);
const { v, a, avgFps, size } = info.raw;
const out = measure(output, `loudnorm=I=${I}:TP=${TP}:print_format=json`);
const qa = {
  file: path.relative(p(), output).replace(/\\/g, "/"),
  duration: +info.duration.toFixed(2),
  sizeMB: +(size / 1e6).toFixed(1),
  mbps: +((size * 8) / info.duration / 1e6).toFixed(1),
  video: `${info.width}x${info.height} · ${info.fps} fps${Math.abs(info.fps - avgFps) > 0.01 ? ` (avg ${avgFps}: variable!)` : ""} · ${v.codec_name} ${v.profile ?? ""} · ${v.pix_fmt}`,
  color: `${v.color_space ?? "untagged"}/${v.color_primaries ?? "untagged"}/${v.color_transfer ?? "untagged"} · range ${v.color_range ?? "?"}`,
  audio: `${a.codec_name} · ${a.sample_rate} Hz · ${a.channels} ch`,
  loudness: +Number(out.input_i).toFixed(1),
  truePeak: +Number(out.input_tp).toFixed(1),
};
const timeline = exists("edit/timeline.json") ? readJson("edit/timeline.json") : null;
if (timeline) Object.assign(qa, {
  firstWord: timeline.firstWord, speed: timeline.speed,
  maxCaptionCps: Math.max(0, ...timeline.captions.map((c) => c.cps ?? 0)),
});
const issues = [];
if (timeline?.guides) issues.push("rendered WITH --guides overlays — rebuild without --guides and render again");
const wantW = 1080 * EXPORT.scale, wantH = 1920 * EXPORT.scale;
if (info.height > info.width && (info.width !== wantW || info.height !== wantH)) issues.push(`portrait but ${info.width}x${info.height} (expected ${wantW}x${wantH})`);
if (Math.abs(info.fps - EXPORT.fps) > 0.01) issues.push(`${info.fps} fps (expected ${EXPORT.fps})`);
if (info.duration > 180) issues.push("longer than 3:00 — not recommended by Instagram");
if (![v.color_space, v.color_primaries, v.color_transfer].every((x) => x === "bt709")) issues.push(`colour not fully tagged BT.709 (${qa.color})`);
if (v.codec_name !== "h264") issues.push(`video codec ${v.codec_name} — H.264 is the safe upload codec`);
if (Math.abs(qa.loudness - I) > 1) issues.push(`loudness ${qa.loudness} LUFS, target ${I}`);
if (qa.truePeak > TP + 0.5) issues.push(`true peak ${qa.truePeak} dBTP over ${TP}`);
qa.issues = issues;
const qaFile = output.replace(/\.mp4$/i, ".qa.json");
fs.writeFileSync(qaFile, JSON.stringify(qa, null, 2) + "\n");
console.log(`\n${qa.file} · ${qa.duration}s · ${qa.sizeMB} MB · ${qa.mbps} Mbit/s\n  ${qa.video}\n  colour ${qa.color}\n  ${qa.audio} · ${qa.loudness} LUFS · ${qa.truePeak} dBTP`);
console.log(issues.length ? issues.map((x) => `! ${x}`).join("\n") : "QA ok");
