# Rendering: why ffmpeg + libass, and what was measured (Dec 2026)

## The problem

With HyperFrames, a 53 s Reel at 4K 60 fps took **444 s to render on the RTX 3060 Ti PC, plus a
re-encode in `finalize.mjs` (114 → 57 Mbit/s), about 9 minutes in all**; the 1080p30 draft took
130–520 s. The goal was a 4–6× faster export without giving up the look.

The cost is not the text. It is the footage going through Chrome frame by frame. HeyGen describes the
pipeline: Chrome never decodes `<video>` during a render; FFmpeg first extracts every video into
numbered JPEGs at the target frame rate, and during capture each active video gets an `<img>` sibling
holding that frame as a base64 JPEG data URI; the page is then screenshotted, and beginFrame captures
use JPEG quality 80 ([HeyGen research: HTML to video](https://www.heygen.com/research/html-to-video)).
At 4K60 that is 3180 frames of 8.3 megapixels for a 53 s Reel, each JPEG-encoded, base64-packed,
decoded, painted, screenshotted, JPEG-encoded again and decoded again before the real encode — two
lossy JPEG generations the footage never needed. This matches the earlier measurement in
`gotchas.md`: capture is ~70 % of the time and more workers barely help.

## What the skill does now

`render.mjs` (engine `ffmpeg`, the default) builds one ffmpeg command (`ffrender.mjs`):

- **Decode** on the GPU (`-hwaccel cuda` on NVIDIA, `videotoolbox` on a Mac; probed on the project's
  own proxy first, CPU otherwise). Each forward-running stretch of the edit is one seeked input.
- **Cuts** by frame index: `select='between(n,a,b)+…'` + `setpts=N/(fps*TB)`. The source frame for
  composition time t is the last one that started at or before t, as in the browser.
- **Zoom**: build.mjs' GSAP tweens become one ffmpeg expression (power2.out, sine.inOut … written
  out), applied as a per-frame `scale` + `crop` around the eyes. At 100 % the scale is a pass-through.
- **Graphics**: `edit/overlay.ass`, burned in by libass (`ass` filter) — see below.
- **Encode** straight to the delivery format: NVENC p4/hq, VBR CQ 19 capped at 60 Mbit/s (VideoToolbox,
  Quick Sync, libx264 as fallbacks). `finalize.mjs` then only copies the video and corrects loudness.
- **Audio** is mixed first into a float WAV (speech pieces with 30 ms fades at cuts, intro, music
  automation, sound effects, `amix normalize=0` — the same mix HyperFrames builds).

NVIDIA's published NVENC throughput for Ampere is 335 fps for HEVC at P5/VBR HQ and 557 fps at P3, at
1920×1080 on an RTX 3090 ([NVENC Application Note, SDK 13.1](https://docs.nvidia.com/video-technologies/video-codec-sdk/13.1/nvenc-application-note/index.html));
a 4K frame has four times the pixels, so roughly 85–140 fps at 4K, and other Ampere cards (the
3060 Ti) scale with their video clock. P4 sits between the two. That makes the encoder — not the
overlay — the slowest stage on the GPU PC, and puts a 53 s 4K60 Reel (3180 frames) at roughly 25–40 s
of encoding. Not yet measured on that PC: the render prints `video … s = N fps`; write the number into
SKILL.md after the first real render.

## Measured here (cloud machine: 2 CPU cores, no GPU, ffmpeg 6.1, libx264 for both)

Self-test Reel (12.6 s, hook, title, two quote cards, ref chip, opening zoom, progress line):

| | HyperFrames 0.8 | ffmpeg + libass | |
|---|---|---|---|
| Draft 1080×1920 @ 30 | 71 s | 11 s | 6.5× |
| Export 2160×3840 @ 60 | 232 s | 57 s | 4.1× |
| 8 stills at 1080×1920 | 11.3 s (`hyperframes snapshot`) | 4.6 s (`stills.mjs`) | 2.5× |

The 4K figure undersells the GPU PC: here both renderers encode with libx264 on two cores, and that
encoder is what limits the ffmpeg path (13.3 fps). The same graph without the encoder — CPU decode,
cuts, zoom, overlay — ran at 41.5 fps on these two cores; HyperFrames' capture alone took 203 s of
its 232 s. On the PC, NVENC and NVDEC take the encode and decode off the CPU entirely, while
HyperFrames stays bound by Chrome's capture (444 s for 3180 frames there ≈ 7 fps).

libass itself costs ≈ 4 ms per 4K frame for captions with blurred shadows (decode-only benchmark of a
4K60 clip on this machine: 60 fps without captions, 48 fps with).

## How the overlay reproduces the HTML (overlay.mjs)

Checked frame by frame against HyperFrames snapshots of the same build: hook, captions with the
spoken-word highlight, keyword emphasis, title card with gradient and growing rule, ref chip, full and
lower quote cards, progress line, fades. Remaining differences are a few pixels (no kerning in the
width measurement) and slightly different easing of position moves (libass \move is linear).

- **Fonts**: libass needs complete font files. Fontsource splits Inter and Cormorant into latin and
  latin-ext subsets; setup.mjs now also installs Google's static TTFs from `@expo-google-fonts/*`
  (full Latin incl. ş ğ İ ı). libass finds static faces by name ID 1: `Inter` + \b1 = 700,
  `Inter ExtraBold` = 800, `Inter Medium` = 500 — `\b800` on `Inter` silently falls back to another
  font.
- **Size and position**: libass sizes a font by OS/2 winAscent + winDescent, not by the em (Inter:
  1.43 em), and with \an7/\an8 puts the top of that box at the \pos y. Chrome uses hhea ascent/descent
  for the line box. `fontmetrics.mjs` reads both from the TTF and converts (measured: cap height and
  advance widths within 1 px).
- **Line breaks** are computed from advance widths, including `text-wrap: balance`. Chrome centres a
  soft-wrapped line together with the space it broke at (≈ half a space to the left); overlay.mjs
  does the same.
- **text-shadow** → a second layer with fill alpha FE (libass draws no shadow under a fully
  transparent fill), `\xshad0\yshad<y>`, and `\blur` = 0.6 × the CSS blur radius (profile matched
  against Chrome: CSS 10 px ≈ \blur6).
- **Scrims** are rounded-rectangle drawings; `border-left` is the outer shape with the inner one
  drawn in reverse (libass fills by the non-zero rule, so that cuts a hole).
- **Eased tweens** (opacity, rule scale) are sampled every 1/30 s into linear `\t` steps.
- **Paint order** follows the DOM (progress < hook < title < refs < captions < cards < fade) via layer
  bands — a quote card's dim covers the title, as in the browser.
- **Colours**: ffmpeg before 7.0 converts ASS colours with BT.601 on any video
  ([trac #9491](https://trac.ffmpeg.org/ticket/9491)); 7.0 uses the link's colour space and later
  versions also honour the script's `YCbCr Matrix` header
  ([commit, Oct 2024](https://ffmpeg.org/pipermail/ffmpeg-cvslog/2024-October/146008.html)). The
  overlay says `TV.709`; on ffmpeg < 7 the renderer writes a colour-compensated copy.

## Alternatives that were ruled out

- **Staying on HyperFrames.** Newer versions (0.10.x; the skill pins 0.8) have an opt-in
  `HF_VIDEO_LAYER_PASSTHROUGH=true` that lets ffmpeg place a full-canvas video under the page instead of
  capturing it ([HyperFrames weekly updates](https://hyperframes.heygen.com/weekly-updates)). In
  `@hyperframes/engine` 0.10.31 it qualifies only with exactly one video spanning the whole film, no
  transform, opacity or filter on it, MP4 output and software encoding (no `--gpu`). This skill's
  compositions have one `<video>` per kept segment, an intro and a zoom, so it never engages, and the
  page is still screenshotted every frame. No speed figure is published.
- **DaVinci Resolve.** Blackmagic removed scripting from the free edition in 21.1
  ([Puget Systems](https://www.pugetsystems.com/?p=49790)); external scripts and render-queue
  automation need Studio, a $295 licence ([DaVinci Resolve Club](https://davinciresolveclub.com/davinci-resolve-scripting-api/)).
  Word-by-word captions would still have to be generated as Fusion titles, and Resolve's speed comes
  from the same GPU decode/encode ffmpeg uses.
- **Remotion.** Also Chromium painting every frame; its shared-memory capture skips the per-frame
  image compression ([Remotion docs](https://www.remotion.dev/docs/shared-memory-capture)) but not the
  4K paint, and its own performance guide recommends combining it with FFmpeg
  ([Remotion performance](https://v3.remotion.dev/docs/performance)).

## When to use `--engine hyperframes`

When something is designed in `index.html` that the overlay doesn't draw (a new HTML element added by
hand, a HyperFrames catalog block, WebGL), or to compare both renders. Studio (`hyperframes preview`)
still shows `index.html`, which matches the overlay closely but not to the pixel.
