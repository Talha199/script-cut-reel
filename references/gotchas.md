# Gotchas (all hit in real runs)

## Setup / environment

- **`hyperframes browser ensure` can hang after it has finished.** The download reaches 100 %, the
  files are extracted, and the process sits forever on "Re-downloading the managed browser…" with
  no CPU use. Check `~/.cache/hyperframes/chrome/chrome-headless-shell/<ver>/…/chrome-headless-shell(.exe) --version`;
  if it prints a version, kill the installer — `hyperframes doctor` then shows Chrome ✓. Don't sit
  in a wait loop on it; check the extracted files' size/mtime instead.
- **System Chrome may time out** in `doctor` (`SIGKILL, ETIMEDOUT`); the managed headless shell
  avoids it.
- **Render speed** (i7-10700F 8 cores, RTX 3060 Ti, 17 s test Reel): `--workers 2` 38.6 s · `auto`
  (picked 4) 32.4 s · `auto --gpu` 30.7 s (encode 6.4 → 2.6 s). Capture — one Chrome screenshot per
  frame — is ~70 % of the time: ~26 frames/s for clean frames, ~7.5 for grainy footage, and more
  workers barely help. Linux (`beginframe` capture) was only ~15 % faster; `--experimental-fast-capture`
  crashes on Windows and falls back, slower. `render.mjs` uses `auto` + `--gpu` when a GPU encoder works.
- **Low RAM** (8 GB laptops with ~1 GB free): `render.mjs --workers 1`; HyperFrames also switches itself
  to a 1-worker low-memory profile under 8 GB total (a 7 GB Docker container lost ffmpeg extractions).
- **HyperFrames `--gpu` (NVENC) leaves primaries/transfer untagged** (only the matrix says bt709);
  `finalize.mjs` writes the full BT.709 tags with the `h264_metadata` bitstream filter, no re-encode.
- **Parakeet has no Turkish or Arabic** (25 European languages). HyperFrames' default Whisper model is
  `small.en` (English-only) — `transcribe.mjs` always passes `--model large-v3` for other languages.
- **npm walks up the tree**: installing into a temp folder without its own `package.json` installs
  into the nearest parent project (or nothing). `setup.mjs` writes one first.

- **HyperFrames needs Node ≥ 22** — on 18/20 everything up to `build.mjs` works and then `lint`/`render`
  refuse to start. `doctor.mjs` checks it.
- **`npx hyperframes` without `-y` stops at "Ok to proceed?"** on a machine that hasn't cached it — an
  agent waits forever. Always `npx -y hyperframes@0.8 …`.

## Windows / PowerShell

- `Get-Content` without `-Encoding UTF8` reads UTF-8 as ANSI and `Set-Content -Encoding utf8` writes
  a BOM — together they turn `·` into `Â·`, `„` into `â€ž`, `î` into `Ã®`. Edit JSON with node,
  Python or the Edit tool. `lib.mjs` strips a BOM on read anyway.
- `--at 1.0,9.0,10.0` unquoted becomes a PowerShell array → only the first frame is captured.
  Quote it: `--at "1.0,9.0,10.0"`.
- In `node -e '…'` from Git Bash, `"﻿"` becomes a real BOM character, not the escape — write
  real files for anything non-trivial.
- A preview server can keep `assets/main.mp4` open; stop Studio before re-running `prep --main`.

## Media

- **Rotation flag** (2026-12-04 camera clip "…_C413.mp4"): stored 3840×2160 HEVC 24 fps
  with `display_matrix rotation=-90`, i.e. portrait. ffprobe's width/height are the stored ones,
  ffmpeg's decoded frames are rotated — a script that reads raw frames with the probed size gets
  vertical streaks. `recenter.py` now swaps W/H for ±90°; do the same in any new raw-frame reader.
- **Voice in one channel only** (same clip): stereo PCM with the left channel digital silence and the
  wireless mic on the right. The first 4K master had the voice in one ear and the user heard at once
  that it was worse than the original. `prep` now detects it (`media.main.oneSided`) and puts the live
  channel on both. When the user says "the audio is worse than my video", check per-channel levels
  first (`astats=measure_perchannel=RMS_level`), then loudness and peaks.
- iPhone recordings: HEVC 1728×3072 @ 59.94 plus extra streams (an mjpeg thumbnail counted as
  "video", several data streams). Always `-map 0:v:0 -map 0:a:0`.
- Re-encode with `-g 30 -keyint_min 30`; sparse-GOP sources freeze on seek in the renderer.
- Speed: do it in prep (`setpts` + `atempo`, pitch preserved) and divide raw times by the speed in
  build — simpler and more predictable than `data-playback-rate`. It is global: protected recitation
  spans get sped up too, so keep 1.0 when there is recitation.
- SFX: a whoosh's loudest moment, not its start, belongs on the cut — `build.mjs` measures each file
  and offsets it. A recipe's fade curve matters: `afade curve=qsin` rises steeply (sounds like a hard
  start); `hsin` swells. Sub-bass (< 150 Hz) is inaudible on phone speakers — the thump gets tanh
  harmonics for that.
- Windows SAPI `SpeakProgress.AudioPosition` reports 3× too large with a 48 kHz output format (it
  assumes 16 kHz) — only relevant when faking a test transcript from TTS.
- `silencedetect` compares individual samples, not RMS: an auto threshold must be measured on window
  peaks (`silences.mjs` uses the 10th-percentile 50 ms peak + 6 dB, clamped −45…−30).
- **iPhone video is HLG HDR** (`color_transfer=arib-std-b67`, BT.2020). Converted naively to 8-bit SDR
  it looks grey and flat — which is why "a bit brighter" (gamma 1.18) used to be a standing request.
  `prep.mjs` now tone-maps HLG/PQ to BT.709 automatically. The common recipe (`npl=100` + `hable`)
  does **not** fix it: phone HLG has no mastering metadata, so `tonemap` finds no peak and reference
  white stays at ~76 %. Measured on HLG patches 25/50/75/100 %: naive 25/50/75/100, npl=100 hable
  26/49/76/100, **npl=203 mobius peak=4.93 → 28/56/85/100** (the default). Not yet checked on real
  iPhone footage — look at `grade-test.mjs` (naive | tone-mapped | grades) the first time.
- Grade: compare candidates on one frame (`grade-test.mjs`) before a minutes-long re-encode, always
  against the tone-mapped panel. `eq=gamma=1.3` already looks milky on dark clothing; after tone-mapping
  1.0–1.1 is usually enough.
- Aspect mismatches are cover-cropped, not letterboxed (Instagram recommends bordered Reels less). A
  16:9 intro on a 9:16 Reel loses 68 % of its width — `prep` warns; get a vertical version or use
  `--intro-fit pad` knowingly.
- ffmpeg writes colour tags from the frames, not only from `-color_primaries`: untagged SDR sources need
  `setparams=…bt709` in the chain or the output is tagged "unknown".

## ASR / timing

- Parakeet TDT v3 is excellent on German but **drops Arabic phrases** (salawat after "der
  Prophet") — the gap is ~2 s at normal speech level. Never cut it; `audit.mjs` finds it.
- Sentence-initial word **starts are often ~0.3 s early**, and word **ends stretch into the
  following pause** (e.g. a 1.3 s "Herzen."). The waveform is the truth for silence cuts; mapping a
  word inside a removed pause snaps it to the nearest kept piece, which also fixes early captions.
- Small words get dropped ("Hier ist [es] in 60 Sekunden", "sondern [mit dem] Herzen") — repair
  with `captionFixes` from the script, but only if the audio actually contains them.
- Filler artifacts at the end ("barakato **and** und") → `captionFixes: ""`.
- **Edge words vanish from the captions** (2026-12-04, shipped once in a 4K master): a caption word
  belongs to the segment that contains its ASR *midpoint*. With segment edges set from the waveform,
  the early/late ASR times put the first or last word of a segment outside it — "Du", "Der",
  "Sekunden!", "Herzen.", "Freitag!" were missing. `build` now warns "caption word … dropped at the
  edge of segment"; fix by moving those words' times in `edit/transcript.json` to the waveform
  (shift the following words too so the order stays right; keep `transcript.asr-original.json`).
  Always read the caption list in `edit/timeline.json` (`captions[].text`) before a 4K render.
- **A whole chunk can come back empty** (2026-12-11): HyperFrames transcribes in chunks, and the last
  chunk of a 133 s clip (116.8–133 s) returned `"words": []` although it held the closing du'a, the
  salam and "Einen gesegneten Freitag!" at speech level. The user was told the ending was missing.
  Before saying anything is "not in the recording", compare the transcript's coverage with
  `edit/silences.json` (sound between silences = speech) and re-transcribe a suspect stretch on its
  own (`ffmpeg -ss <t> -i edit/main.wav -c copy part.wav` → `hyperframes transcribe part.wav`), then
  append its words (offset by `<t>`) to `edit/transcript.json`.
- Parakeet can merge a short word into silence ("[Mich] hast du aus Feuer") — Whisper large-v3 via
  faster-whisper (cached in `~/.cache/huggingface`) is a good second opinion: pass a numpy array (its
  `av.open` breaks on file paths here), `device="cpu", compute_type="int8"` (no cuBLAS 12 DLL), and
  `KMP_DUPLICATE_LIB_OK=TRUE`.

## HyperFrames lint / render

- `gsap_css_transform_conflict`: an element with CSS `transform: translateX(-50%)` that GSAP also
  moves. Centre with `left:0; right:0; margin:0 auto; width:max-content` instead.
- `duplicate_audio_track`: adjacent clips of the same file on one track overlap after frame
  rounding → alternate `data-track-index` 0/1.
- `overlapping_gsap_tweens` at clip boundaries: end each step one frame early.
- **Black flash at a cut** (one frame: picture gone, captions still there). `data-start` and
  `data-duration` rounded separately to 4 decimals left `start + duration` 0.0001 s *before* the next
  clip's start (13.6666 vs 13.6667); a frame landing in that sliver shows neither video. Hit 3 of 20
  cuts in an 80 s Reel, and every earlier render. `build.mjs` now floors each start to the frame and
  overlaps every clip into the next by 2 ms (the later clip paints on top). Check a render with
  `ffmpeg -i x.mp4 -vf blackdetect=d=0:pix_th=0.10 -an -f null -` (quote-card dims aren't that dark).
- **Black last frame**: the renderer captures a frame *at* the composition's end, after the last clip
  has ended — the last clip now runs one frame past `total`.
- **Hard `tl.set` scale changes read as glitches**, worst when they coincide with an overlay arriving
  (the hold back to 100 % fires exactly as a quote card fades in; a punch-in lands as the hook hands
  over to the title). Punch-ins are eased glides now (`zoom.smooth`), and frame-wide overlays (card
  dim, title, hook exit) fade over 0.45–0.8 s instead of 0.25–0.3 s.
- Scaling the highlighted caption word (`scale: 1.06`) visually eats the space to its neighbour —
  highlight by colour only.
- Removing a multi-line CSS rule with `sed '/selector/d'` leaves its continuation line behind →
  `css_parse_error`. Edit generator source with a real editor.
- `composition_file_too_large` (one long generated file) is expected and harmless here.
- `build.mjs --guides` writes the safe-zone overlay **into index.html**. Rebuild without it before
  rendering; `finalize.mjs` flags a render that still has guides (from `edit/timeline.json`).
- `render --quality high` has no bitrate cap: grainy footage came out at ~270 Mbit/s (963 MB for 28 s).
  `finalize.mjs` re-encodes above 25 Mbit/s (CRF 18, ≤ 16 Mbit/s); Instagram serves ~3–4 Mbit/s anyway.
- HyperFrames already encodes BT.709 / TV range and tags it; `finalize.mjs` copies the video stream
  and only re-encodes audio (two-pass loudnorm), so the picture is never encoded twice.

## ffmpeg renderer / overlay (render.mjs, overlay.mjs)

- **libass sizes fonts by OS/2 winAscent + winDescent**, not by the em (Inter: 1.43 em, Cormorant 1.38),
  and `\an7`/`\an8` put the top of that box at the `\pos` y. CSS uses hhea ascent/descent for the line
  box. `fontmetrics.mjs` converts both ways; never type a CSS px size into `\fs`.
- **libass picks static faces by name ID 1**: `Inter` + `\b1` (Bold), `Inter ExtraBold`, `Inter Medium`.
  `\b800` on `Inter` silently falls back to another font (wider, taller).
- **No shadow under a fully transparent fill** (`\1a&HFF&`): libass skips it. The shadow layer uses `\1a&HFE&`.
- `\blur` ≈ 0.6 × the CSS text-shadow blur radius (profile-matched against Chrome).
- Fontsource ships latin and latin-ext as **separate subset files**; libass needs whole fonts — setup.mjs
  installs Google's static TTFs (`@expo-google-fonts/inter`, `…/cormorant-garamond`) into assets/fonts.
- **ffmpeg < 7 draws ASS colours with BT.601** on any video (trac #9491): the gold shifts. The renderer
  writes a compensated `edit/overlay.bt601.ass` on those versions; ≥ 7 uses the overlay as is.
- Chrome centres a soft-wrapped line **including the space it broke at** (half a space left of centre);
  hard `<br>` lines (captions) are centred exactly. overlay.mjs reproduces both.
- ASS times are centiseconds: starts and ends are floored, which on a 1/60 s frame grid neither adds a
  frame before nor drops the last one.
- Cuts are picked by **frame index** (`select=between(n,a,b)`), not by `trim`/seek timestamps: seeking
  lands wherever the container says, frame counting doesn't.
- In ffmpeg expressions don't use a one-letter placeholder that appears in a constant: replacing `P`
  turned `PI` into `(t-2.9)/0.7)I` and broke the zoom expression.
- `scale=…:eval=frame` + `crop` with the same expression works for per-frame zoom; the crop must
  compute its offsets from the expression (t), not from `iw`, which is the link's configured width.

## Linux (Fedora 45, 2026-12)

- **OpenCV 5 dropped `cv2.CascadeClassifier`** from opencv-python(-headless): Haar face detection crashes
  with AttributeError. `facedet.py` uses YuNet (`cv2.FaceDetectorYN`, model in `models/`).
- **Python 3.15 is too new** for onnxruntime and PyAV (no wheels; PyAV tries to build and fails) — the
  helper venv must be 3.10–3.13. `install.sh` fetches a private 3.12 with `uv` when the system has none.
- **ctranslate2 + pip CUDA wheels**: cuBLAS/cuDNN live in `site-packages/nvidia/*/lib`, not on the loader
  path; `whisper_gpu.py` preloads them with `ctypes.CDLL(..., RTLD_GLOBAL)` instead of LD_LIBRARY_PATH.
- **Hugging Face throttles anonymous downloads** (~2–4 MB/s): the 3 GB large-v3 model took ~14 min on
  first use. Start it early (in the background) when a Turkish job is coming.
- **HyperFrames builds whisper.cpp without CUDA** (`cmake -B build`, no `GGML_CUDA`) — CPU only, hence
  `whisper_gpu.py`.
- **NVDEC can't decode 4:4:4 H.264** ("Hardware is lacking required capabilities"); ffmpeg falls back to
  the CPU by itself — harmless (seen with synthetic yuv444 test clips, not phone footage).
- **Odd crop offsets swap U and V on GPU-decoded frames** (2026-12-18, DJI 10-bit HEVC): `-hwaccel cuda`
  hands the filters P010/NV12 (interleaved chroma); `crop=…:exact=1` at an odd x shifted the UV pairs by
  one sample, so every frame with an odd x had a blue shirt instead of a red one — a blue flicker over the
  whole tracked clip. prep's track crop now uses even x/y only. The synthetic test missed it because its
  yuv444 source decoded on the CPU into planar frames.
