// Single frames of the finished composition through the same ffmpeg path as the render (cuts, zoom,
// overlay), for checking layout, safe zones and framing before rendering — the ffmpeg counterpart of
// `hyperframes snapshot`. Seconds per frame instead of a browser start-up.
//   node <skill>/scripts/stills.mjs [--project <dir>] [--at "0,1.5,6.0,30"] [--scale 1|2] [--no-sheet]
// Writes snapshots/frame-<t>.png and snapshots/contact-sheet.jpg (a row of tiles with their times).
// Without --at: frame 0 (the cover), the hook, the title, each quote card, the first two-line caption
// and the last caption. Build with --guides to see Instagram's safe zones and grid crops on them.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { args, p, root } from "./lib.mjs";
import { hardware, loadTimeline, relOut, videoArgs } from "./ffrender.mjs";

const tl = loadTimeline();
const scale = Number(args.scale ?? 1);
const clamp = (t) => Math.min(Math.max(0, t), tl.total - 1 / tl.fps);
let at;
if (typeof args.at === "string") at = args.at.split(",").map((x) => Number(x.trim())).filter((x) => Number.isFinite(x));
else {
  const caps = tl.captions ?? [];
  const two = caps.find((c) => c.text.length > 22);
  at = [0, tl.hook && (tl.hook.t + tl.hook.end) / 2, tl.title && tl.title.t + Math.min(1.2, tl.title.dur / 2),
    ...(tl.quotes ?? []).map((q) => (q.t + q.end) / 2), two && (two.in + two.out) / 2, caps.at(-1) && (caps.at(-1).in + caps.at(-1).out) / 2]
    .filter((x) => x !== undefined && x !== null && x !== false);
}
at = [...new Set(at.map((t) => +clamp(t).toFixed(3)))].sort((a, b) => a - b);
if (!at.length) throw new Error('no times — pass --at "0,1.5,6"');

fs.mkdirSync(p("snapshots"), { recursive: true });
const hw = hardware({ noGpu: !!args["no-gpu"] });
const files = [];
const t0 = Date.now();
for (const t of at) {
  const out = p("snapshots", `frame-${t.toFixed(2)}.png`);
  const { argv } = videoArgs(tl, { t0: t, t1: t + 1 / tl.fps, fps: tl.fps, scale, out, still: true, hwdec: hw.hwdec, quality: "final" });
  const r = spawnSync("ffmpeg", ["-loglevel", "error", ...argv], { encoding: "utf8", cwd: root });
  if (r.status !== 0) throw new Error(`still at ${t}s failed:\n${r.stderr.slice(-1500)}`);
  files.push({ t, out });
}
console.log(`${files.length} stills in ${((Date.now() - t0) / 1000).toFixed(1)} s → snapshots/`);
if (!args["no-sheet"]) {
  // contact sheet: tiles 360 px wide (portrait) with the time written on each
  const sheet = p("snapshots", "contact-sheet.jpg");
  const inputs = files.flatMap((f) => ["-i", f.out]);
  const tiles = files.map((f, i) => `[${i}:v]scale=360:-2,drawtext=text='${f.t.toFixed(2)} s':x=10:y=10:fontsize=22:fontcolor=white:box=1:boxcolor=black@0.6:boxborderw=6[t${i}]`);
  const graph = files.length > 1 ? `${tiles.join(";")};${files.map((_, i) => `[t${i}]`).join("")}hstack=inputs=${files.length}[s]` : `${tiles[0].replace("[t0]", "[s]")}`;
  let r = spawnSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", ...inputs, "-filter_complex", graph, "-map", "[s]", "-q:v", "3", "-update", "1", sheet], { encoding: "utf8" });
  if (r.status !== 0) {
    // builds without drawtext (no libfreetype): the same sheet without the labels
    const plain = files.length > 1 ? `${files.map((_, i) => `[${i}:v]scale=360:-2[t${i}]`).join(";")};${files.map((_, i) => `[t${i}]`).join("")}hstack=inputs=${files.length}[s]` : "[0:v]scale=360:-2[s]";
    r = spawnSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", ...inputs, "-filter_complex", plain, "-map", "[s]", "-q:v", "3", "-update", "1", sheet], { encoding: "utf8" });
  }
  if (r.status === 0) console.log(`contact sheet: ${relOut(sheet)} (${files.map((f) => `${f.t.toFixed(2)} s`).join(", ")})`);
}
