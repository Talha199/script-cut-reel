---
name: script-cut-reel
description: Turn a raw talking-head recording with retakes into a finished, captioned Instagram Reel / short, rendered in one ffmpeg pass (GPU decode and encode, captions and graphics burned in with libass) — compare the transcript against the user's script to drop false starts and repeated takes, open on the strongest hook line with a headline on the first frame, remove silent pauses (protecting recitation), tone-map iPhone HDR, optionally speed up, lay a music bed under the speech, burn in word-highlight captions inside Instagram's safe zones, then loudness-finalize and write a publish package (cover, caption skeleton, upload checklist). Use when the user hands over a raw video (often with mistakes and repeated lines), a script, and optionally an intro clip and background music, and wants a clean reel / short / sermon clip / announcement. Works in German, English, French and the other European languages Parakeet covers, and in Turkish or Arabic via Whisper large-v3.
---

# Script-cut reel

Raw recording + script (+ music, + intro) → a tight vertical (or landscape) video with retakes
removed, pauses tightened, the topic on screen from the first frame, captions that follow the voice
word by word, and restrained graphics placed clear of Instagram's interface — plus a publish package.
Rendered by ffmpeg in one pass: hardware decode, frame-exact cuts, the punch-in zoom, the graphics as an
ASS overlay (libass), hardware encode. [HyperFrames](https://www.npmjs.com/package/hyperframes) (HTML → MP4)
still does the transcription, the Studio preview and, on request, the old browser render
(`render.mjs --engine hyperframes`).

`<SKILL>` below means this skill's directory. Every script takes `--project <dir>` (default: cwd).
The reasoning behind the defaults, with sources and evidence grades, is in
[references/research-2026-10.md](references/research-2026-10.md).

## What the user gives you

| Input | Required | Notes |
|---|---|---|
| Raw recording | yes | Phone HEVC/HDR is fine. Retakes, "ach, okay", long silences are expected. |
| Script | yes | The text that *should* be said. It decides which takes survive, the hook, and caption spelling. |
| Music | no | Bed ~20 dB under the speech. Must be royalty-free/licensed — baked-in commercial music gets Reels muted. |
| Intro clip | no | Generic Reels: not recommended; if the user insists ≤ 1.5–2 s, after the hook, never before it. **Freitagspredigt / Hutbe Reels: always the bundled `hutbe` intro** (see "Bundled intro"). |

If something is missing, ask once; don't block on optional inputs.

## On the user's Linux PC (Fedora, RTX 3060 Ti) — read this before the Windows-flavoured notes below

Set up 2026-12-17 without sudo (the user's sudo needs a password Claude can't type):
- **Node 24** lives in `~/.local/opt/node` (symlinked into `~/.local/bin`) — not from dnf.
- **Python scripts** (`face.py`, `recenter.py`, `matte.py`): run them with
  `~/.local/share/script-cut-reel/venv/bin/python` (keep `-I` where shown), not plain `python`. That venv
  is **Python 3.12** (from `uv`, in `~/.local/share/uv`) because Fedora's 3.15 is too new for onnxruntime,
  PyAV and the CUDA wheels. It holds OpenCV 5 (YuNet face detection), faster-whisper + cuBLAS/cuDNN wheels
  (GPU Whisper, Silero speech check). The node scripts find it themselves (`pythonBin()` in lib.mjs;
  override with `SCR_PYTHON`). `matte.py` also needs `torch` — **not** installed yet: `pip install` it
  into that venv when the user first wants the background step.
- **OpenCV 5 has no Haar cascades** — the old Haar code would crash here; `facedet.py` uses YuNet
  (`models/face_detection_yunet_2023mar.onnx`, MIT, in the repo).
- **System packages:** the installer's apt steps don't apply; anything from Fedora needs
  `sudo dnf install …` — give the user the command to run themselves. git, cmake and g++ are present
  (enough for the Whisper build that Turkish needs).
- **ffmpeg 9 (/usr/bin)** has NVENC/CUDA, zscale and libass. `install.sh` may still print "no zscale" /
  "no libass": a false alarm (`grep -q` + `pipefail` racing ffmpeg's SIGPIPE). Trust `doctor.mjs`.
- **Folders:** the Windows paths below (`~/Desktop/reels`, `~/Desktop/Desktop/Müzik`) don't exist here.
  Put reel projects in `~/Videos/reels/<YYYY-MM-DD>-<clip>/`; look for music in `~/Music` and `~/Downloads`.
- **No `ugreen-nas` skill on this PC:** ask the user how the raw clip arrives and where the reel goes.
- Ignore Windows-only advice (PowerShell, `install.ps1`, Visual Studio Build Tools, Studio holding files open).
- **Ask before running `selftest.mjs --render`** — the user stopped it during setup (2026-12-17).
- **Measured here (2026-12-18, 73 s German DJI clip):** Parakeet 9 s; Whisper large-v3 on the GPU ≈ 4 s
  + 4.5 s model load (18× real time); recenter track 13 s for the whole clip (YuNet; Haar needed 21 s,
  wobbled 22 % more and wanted zoom 1.15 vs 1.12).
- **Forced alignment (wav2vec2 / MMS) was tested and rejected (2026-12-18):** against the waveform it
  improved word starts after pauses only 240 → 208 ms mean error, made word ends worse (354 → 457 ms) and
  took 5 min on the CPU. Don't re-propose it; the waveform-based silence cuts already handle edges.

**Raw clip on the NAS / reel to the NAS → load the `ugreen-nas` skill first.** When the recording is
"on the UGREEN", "on the SD card", in a `DCIM/DJI_00x` folder, or the user wants the finished reel
put on the NAS or a link to it, follow `~/.claude/skills/ugreen-nas/SKILL.md`: download via the web
UI in Chrome (`ditibworms.ug.link`), upload only via the UGREEN NAS desktop app (Chrome can't upload
over 10 MB), Freitagspredigt reels go to `Videos/Freitagspredigt/<YYYY-MM-DD>/` as
`… - HOHE Qualitaet (4K).mp4` + `… - niedrige Qualitaet (Vorschau 720p).mp4`. Earlier reel projects
live in `~/Desktop/reels/<YYYY-MM-DD>-<clip>/` — reuse their music bed and conventions (fades, salam
at the end, title kicker "Freitagspredigt · <date>") unless told otherwise.

## What decides performance (keep in mind throughout)

Instagram's own signals are watch time, likes per reach and **sends per reach** (sends weigh most for
reaching non-followers). Insights show **Skip Rate** — the share of viewers gone within 3 s — and a
per-second retention chart. So: the topic must be clear in the first 3 seconds (spoken *and* written),
every second without information costs viewers, one idea per Reel, and an ending that doesn't say
"swipe now". Reels of 30–90 s reach best; over 3:00 they aren't recommended at all.

## Workflow

### 1. Setup (first run on a machine, or when the user asks to "set up script-cut-reel")

```bash
node <SKILL>/scripts/doctor.mjs                     # what's there, what's missing, how to fix it
```

If `node` itself is missing or the doctor reports ✗ lines, tell the user in one short list what is
missing and what the installer would do (Node 22, ffmpeg via winget/Homebrew/apt, HyperFrames'
browser, the ~640 MB Parakeet model), and **ask**. After a yes, run it in the background — it is
non-interactive with `-Yes`/`--yes`, skips the skill folder with `-DepsOnly`/`--deps-only` (this
copy is already installed), and ends with the doctor and a render self-test:

```bash
powershell -ExecutionPolicy Bypass -File "<SKILL>/install.ps1" -DepsOnly -Yes   # Windows (-SkipModel: no Parakeet)
bash "<SKILL>/install.sh" --deps-only --yes   # macOS / Linux (--skip-model, --skip-python, --no-selftest; Fedora: dnf)
```

On Linux without Node 22 the installer stops and points to nodejs.org — distribution packages are
too old. When everything is ✓, `node <SKILL>/scripts/selftest.mjs --render` (~1 min) proves the
whole pipeline on this machine.

Needs Node ≥ 22 (HyperFrames' minimum), ffmpeg ≥ 5.1 with zscale and libass (any full build; ≥ 7 renders
faster because decode, filters and encode run in parallel threads), internet on first
use. Always call HyperFrames as `npx -y hyperframes@0.8 …`: without `-y` npx stops to ask before
installing, and the pinned minor version is the one this skill is tested with.

Turkish, Arabic or another non-European language: transcription uses Whisper large-v3 instead,
which HyperFrames compiles (whisper.cpp) and downloads (~3 GB) on first use — that needs git, cmake
and a C++ compiler (Windows: Visual Studio Build Tools); `doctor` shows what's missing.

Low RAM (doctor warns under ~2 GB free) only matters for `--engine hyperframes` → `--workers 1`, and
tell the user that closing apps helps. Long installs: run them in the background and keep working.

### 2. Project + media

```bash
node <SKILL>/scripts/setup.mjs --project <dir>      # folders, fonts (Fontsource, OFL), GSAP
node <SKILL>/scripts/prep.mjs --project <dir> --main <raw> [--music <music>] [--intro hutbe] [--clean]
```

`prep` writes `edit/main.wav` first (16 kHz, raw timing), then re-encodes everything to the export size
and rate — **only the kept segments ±1 s once `edit/project.json` has segments** (`media.main.ranges` maps
times; `build` says when a segment moved outside and prep must re-run; `--full` encodes everything) —
at 4K UHD 60 fps (portrait → 2160×3840, landscape → 3840×2160; `EXPORT` in `scripts/lib.mjs`,
`scale: 2` on a 1080×1920 / 1920×1080 layout canvas) with a 1-second GOP, BT.709 colour and −16 LUFS
audio. Footage below 2160 px wide is upscaled (prep warns), and 30 fps footage gets duplicated frames at 60 fps:
- **HDR** (iPhone HLG, PQ) is detected and tone-mapped to SDR automatically — untreated it looks grey.
- **Aspect mismatches are cover-cropped**, never letterboxed (Instagram recommends bordered Reels
  less). A landscape sermon recording becomes a Reel with `--canvas portrait --focus-x <0–1>` (where
  the speaker stands); it warns about upscaling.
- `--clean`: high-pass, gentle denoise, de-ess, light compression — for noisy phone audio.
- Encodes with NVENC (+ CUDA decode) when an NVIDIA GPU works, else libx264; `--no-gpu` forces the CPU.

**Several recordings of one talk** ("both videos are one"): join them first, in recording order
(file names / timestamps), and note where each one starts — the face step needs those times:

```bash
printf "file 'a.mp4'\nfile 'b.mp4'\n" > concat.txt
ffmpeg -f concat -safe 0 -i concat.txt -map 0:v:0 -map 0:a:0 -c copy combined.mp4   # same camera settings
```

The main re-encode takes minutes: run it in the background and transcribe meanwhile
(`prep --main <raw> --audio-only` gives you the WAV in seconds).

**Face and framing — always, before the first full prep** (once `project.json` has segments, so only
kept footage is measured and encoded). **Default: one fixed crop, no face tracking.** The user had the
tracked version removed twice (2026-12-18 reel, 2026-12-25 "Yüz takibini kaldır"): the crop following
the head makes the wall behind drift. Measure once, centre once, then the frame stands still:

```bash
python <SKILL>/scripts/face.py --project <dir> [--cuts <t1,t2>]   # --cuts: where joined files / camera moves start
node <SKILL>/scripts/prep.mjs --project <dir> --main <raw> --reframe auto
```

`face.py` (OpenCV ≥ 4.8, YuNet via `facedet.py`) samples the face in each shot and picks the smallest
zoom that **centres the face horizontally** and **lifts the chin above the caption band** (y ≈ 0.53);
each shot gets its own crop, so a speaker who moved between recordings lands in the same place. A
phone propped off-centre is the norm, not the exception — so never skip the fixed centring either. It
prints the upscale; above ~1.5× the picture gets soft, so say so. `build` then anchors zooms at the
measured eyes and warns if a two-line caption would still cover the chin.

**Verify on the draft**: a contact sheet of ~12 frames with a red centre line
(`drawbox=x=iw/2-1:w=2:h=ih:color=red`) — the face must sit on the line (a natural sway of 2–4 % is fine),
the wall must not move between frames, and no caption may touch the chin or mouth.

**Face tracking — only when the user asks for it** (e.g. a speaker who walks around). The crop then
follows the face frame by frame inside prep's own encode:

```bash
python -I <SKILL>/scripts/recenter.py --project <dir> [--main <raw>] [--chin 0.52] [--zoom auto|1.19] [--max-zoom 1.3]
#   → edit/centre.json: read zoom, maxOffCentre, upscale; a swing at the very start (sitting down) is fine before segment 0
node <SKILL>/scripts/prep.mjs --project <dir> --main <raw> --reframe track [--music …] [--intro hutbe]
```

`recenter.py` detects the face ~10×/s on a small copy of the kept segments ±2 s (YuNet, upper ~70 % of
the frame, nearest to the last position), drops outliers, smooths each kept stretch (Gaussian σ 0.5 s,
so the crop glides; between takes it may jump, under the jump cut), picks the smallest zoom that
centres ~98 % of samples and puts the chin at 0.52 of the height, and holds the vertical position
constant (the head doesn't bob). prep writes `edit/centre.cmd` (crop x per frame) and crops the
full-resolution source before scaling; `build` takes the eye line from it for the zoom origin and checks
the chin against the captions. The old full re-encode still exists: `recenter.py <in> <out> --bake`
(e.g. after `matte.py`).

### 3. Transcribe, read it against the script, choose takes and the hook

```bash
node <SKILL>/scripts/transcribe.mjs --project <dir> --language de   # or tr, en, …
node <SKILL>/scripts/lines.mjs --project <dir>
```

The engine follows the language: Parakeet for its 25 European languages (German, English, French, …
— fast, precise word times), Whisper large-v3 for everything else, Turkish included (Parakeet has no
Turkish or Arabic). Whisper runs on the NVIDIA GPU through faster-whisper (`whisper_gpu.py`, ~18× real
time on the RTX 3060 Ti) when the helper Python has it, else on the CPU via HyperFrames' whisper.cpp;
`--no-gpu` forces the CPU. Neither engine transcribes Arabic phrases inside German/Turkish speech reliably —
that's what audit items 0 and 1 are for. Whisper wrote "Freitags-Predigt" and kept "sie" where Parakeet
wrote "Freitagsfredig" and dropped it — a useful second opinion on a doubtful German line
(`whisper_gpu.py edit/main.wav out.json --language de`).

`lines` prints the transcript split at pauses with **raw** timestamps and word indices. Walk it
alongside the script and build a table for the user: raw range · content · keep/cut · why.

Choosing takes:
- A take is broken if it skips or garbles script words, trails off, or is followed by a restart.
- Prefer the take that matches the script best; on a tie, the **last complete** one.
- When two takes of a closing line are equal, keep the one that runs straight into the next
  section (fewer cuts).
- Cut between takes inside the silence: segment `in` ≈ 0.15–0.25 s before the first kept word,
  `out` ≈ 0.2 s after the last — never reaching into the next take's first word.
- **Look at the mouth before the first word of the Reel and before the cut into the intro.** Speakers
  lick their lips or click their tongue right before talking (a short −35 dB blip in the WAV before the
  voice); the user wants that out. Tile the 60 fps frames of the mouth (`crop` + `tile`) and the 50 ms
  peaks; start segment 0 just before the voice onset (here 3.64 s for a word the ASR put at 3.68).

Structure (propose it in the table; the user decides):
- **Open on the hook.** The first kept sentence must stand on its own: no connective or back-reference
  ("Und…", "Also…", "dieser Punkt", "Çünkü…", "bu yüzden"). Strong types (Meta's hook guidance):
  value promise, statement of intent, question. Best: point at a *specific* gap in something the
  audience half-knows ("Den zweiten Teil dieses Verses kennen die wenigsten") — not a riddle about
  something unknown, and not the answer itself. If the strongest line sits later in the recording,
  propose moving it to the front (segments may reorder).
- **Cut preamble** ("Hallo zusammen", "liebe Geschwister") before the first real sentence — but a
  salutation, Basmala or salawat can be religiously obligatory: **ask**, and offer to move it to the
  end or into the caption instead of deleting it.
- **One idea per Reel.** If the script holds two, suggest two Reels.
- **Payoff before the last 15–20 %**, and **end on the last meaningful line** — no "das war's",
  no fade. A closing line that echoes the hook invites a rewatch.
- **One call to action**, send-type for sermons/reminders ("Schick das jemandem, der das heute hören
  muss" / "Bunu duyması gereken birine gönder"), save-type for lists/teaching. Never "comment Amin" /
  "like if you agree" — Instagram excludes engagement bait from recommendations.
- **Length:** aim for 45–75 s; say so with numbers when it runs over 90 s.

### 4. Silences + audit

```bash
node <SKILL>/scripts/silences.mjs --project <dir>   # threshold from the measured noise floor
node <SKILL>/scripts/audit.mjs --project <dir>      # after project.json has segments
```

`audit` reports:
0. **Speech without words — over the whole recording** (Silero VAD from faster-whisper vs the transcript):
   every stretch ≥ 1 s the detector hears as voice but no word covers. An empty ASR chunk shows up here
   (it once lost a closing du'a), and so does a salawat Parakeet dropped. **Before telling the user
   anything "isn't in the recording", read this list** and re-transcribe such a stretch on its own.

Then inside the kept segments:
1. **Untranscribed speech** — loud gaps between transcript words. Typical: an Arabic phrase
   ("sallallahu alayhi wa sallam") inside German speech, a name, a quote in another language.
   That audio must stay; add a `captionInserts` entry (e.g. `"(s)"`) spanning the gap.
2. **Silence over a word start** — the 50 ms dB trail tells you whether it's really silent. In
   practice the ASR puts sentence-initial words ~0.3 s early and the waveform is right; only if the
   trail shows speech-level values inside the silence should you pass a higher `--noise` (e.g. -40).
3. **Speech rate** — syllables/s after pause removal and a suggested `--speed` (≤ 1.15). It's a
   heuristic: offer it, don't apply it silently, and **never speed up recitation**.

### 5. Author `edit/project.json`

Copy `<SKILL>/templates/project.example.json`; full field reference in
[references/project-schema.md](references/project-schema.md). Essentials:
- `segments` (raw seconds, in play order), `lang` (required — Turkish uppercase needs `"tr"`)
- `hook`: 3–6 words naming the topic, a paraphrase of the spoken hook (not a duplicate of the
  captions); `*word*` for one accent word. It is on the first frame → it is also the thumbnail.
- `title` (kicker / title / subtitle) with `"after": "hook"` — or none, if the hook says it all.
- `protect`: raw ranges of Qur'an recitation, du'a or quoted verses — no pause is cut inside.
- `captionFixes` keyed by transcript word index: script spelling, punctuation, quotation marks
  („…“ for German), `""` to drop filler/ASR artifacts; `captionInserts` for audit item 1.
  Parakeet swaps German verb prefixes (it wrote "geschaffen" for a spoken "erschaffen" in a Qur'an
  paraphrase, and "die 60" for "sie in 60") — compare Qur'an/hadith paraphrases with the usual German
  wording and the speaker's recurring opener ("Hier ist sie in 60 Sekunden") before trusting the ASR.
- `captionEmphasis`: word indices of the few keywords that carry the message (≤ 1 per phrase).
  They also trigger punch-ins.
- `zoom`: automatic punch-ins are **off by default** — the user rejected them: on a jump cut the
  scale change starts with a jolt and reads as a zoom "from nothing, without animation". Use
  `{"open": 1.08}` (the gentle opening glide) and nothing else unless the user asks for zooms;
  `zoom.auto: true` turns punch-ins on (then prefer `smooth` ≥ 1.0). `zoom.open: 1.08` glides in on the first frame (pairs with a whoosh — the one move that
  lands with the hook). The origin comes from `face.py` (the eyes); set `zoom.origin` only without it.
  Optionally `zoom.push` on the one thesis sentence. `"zoom": false` for a static frame.
- `hook.top`: move the headline up (portrait default 330, minimum 270) when the head reaches into it.
- `quotes`: quote cards — **only for direct quotes**, see the rules below.
- `edit/glossary.json`: copy `templates/glossary.de.json` / `glossary.tr.json` and extend it with the
  speaker's names and recurring terms — fixes them in every caption without per-index fixes.
- `music.bed` (0.10 default), optional `theme`. A prepped intro plays after segment 0 (the hook) by
  default; `introAfter` moves it, `"introAfter": null` drops it.
- `sfx`: off by default. If the user wants sound effects, `"sfx": true` (see "Sound effects").

Edit JSON with node/Python or the Edit tool, **never PowerShell `Get-Content`/`Set-Content`**
(mangles UTF-8 and adds a BOM — see gotchas).

**Quote cards — when, and only when.** A card says "these are someone else's exact words", so it
must be true. Add one only if **all** of these hold:
1. The script marks it as a direct quote: quotation marks, or an explicit attribution followed by the
   words themselves ("Allah sagt im Koran: …", "Der Prophet ﷺ sagte: …", "Mevlânâ diyor ki: …").
2. The speaker says the quoted words verbatim. The card shows exactly the transcript words between
   `src` and `srcEnd`: put `src` on the first quoted word, after "sagte:", and fix spelling with
   `captionFixes`. If the speaker deviates from the script's wording, it's not a card.
3. The source is known from the script or confirmed by the user — never guess a surah/verse
   number, hadith collection or author.

Not a card: paraphrases ("sinngemäß", "es heißt, dass …"), summaries, the speaker's own statements, a
quote the speaker shortens on the fly, and Arabic recitation itself (no Arabic font, and the ASR
doesn't transcribe it). If the translation that follows the recitation is read verbatim, the card
goes on the translation. Keep a card under ~220 characters (split long passages at a sentence end
into consecutive cards) and the cards together under ~35 % of the Reel. `full` (default) suits a
verse or hadith as a moment of its own; `lower` keeps the face visible for shorter quotes.

### 6. Build, check, look

```bash
node <SKILL>/scripts/build.mjs --project <dir> --guides   # safe-zone overlay for checking only
node <SKILL>/scripts/stills.mjs --project <dir> --at "0,1.5,6.0,30.0,60.0"
node <SKILL>/scripts/build.mjs --project <dir>            # rebuild WITHOUT guides before rendering
```

`build` writes `edit/overlay.ass` (the graphics the renderer burns in), `index.html` (the same
composition for HyperFrames Studio / `--engine hyperframes`) and `edit/timeline.json`. `stills.mjs`
renders single frames through the real render path — cuts, zoom, overlay — in about half a second each
(`snapshots/frame-<t>.png` + `snapshots/contact-sheet.jpg`); without `--at` it picks frame 0, the
hook, the title, each quote card and a two-line caption. `build` prints a QA line — length, first word, wpm, caption reading speed, longest pause — and
warnings: over 90 s / over 3:00, first word after 0.3 s, a pause > 0.7 s, phrases over 20 chars/s,
segment edges inside a word, hook/title/refs overlapping in the top band, intro > 2 s. Fix or explain
each one.

Pick snapshot times from `edit/timeline.json`: **0 (the thumbnail)**, the hook, the title, a quote, the
inserted caption, a two-line caption, the ending. Read `snapshots/contact-sheet.jpg` with the guides
on and check:
- nothing that matters in the red zones (top 14 %, bottom 35 %, sides) or under the dashed
  button rail (bottom right);
- hook/title and the face inside the blue **3:4 grid** lines (that crop is the profile grid);
- **the face centred, and captions below the chin — never over the mouth or face** (else re-run
  `face.py` + `prep --reframe auto`); the hook headline clear of the head (`hook.top`);
- after a punch-in the eyes stay put and nothing important is cropped (else adjust `zoom.origin`,
  or lower `zoom.punch`); quote cards show the exact words, marks and source;
- correct characters („ “ · ş ğ İ), keywords emphasised sparingly.
`npx -y hyperframes@0.8 lint` only checks `index.html`, which the default render doesn't use — run it
before `--engine hyperframes` (one `composition_file_too_large` warning is expected).

### 7. Render, finalize, package

```bash
node <SKILL>/scripts/render.mjs --project <dir> --name <name>   # render → finalize → package
node <SKILL>/scripts/render.mjs --project <dir> --draft         # quick low-quality preview only
```

`render.mjs` renders with ffmpeg by default: the kept clips are picked frame by frame from the
prepared 4K60 proxy (GPU decode: CUDA on NVIDIA, VideoToolbox on a Mac), the punch-in zoom is a
per-frame scale + crop around the eyes, `edit/overlay.ass` is burned in by libass, and the encoder
(NVENC p4 · VideoToolbox · Quick Sync · else libx264) writes the delivery bitrate directly (quality
CQ 19, ≤ 60 Mbit/s), so `finalize` only re-muxes the loudness-corrected audio. It mixes the soundtrack
first (seconds), never overwrites an earlier export (`<name>.mp4`, `<name>-2.mp4`, …), refuses a build
that still has `--guides`, prints progress and the achieved frames per second, falls back to the CPU
once if a GPU step fails, then runs `finalize` and `package`. Run it in the background.
`--start/--end <s>` renders one passage at full quality; `--verbose` prints the ffmpeg command.

Speed: the old HyperFrames path decoded the footage to JPEGs and screenshotted every 4K frame in Chrome
(444 s for a 53 s 4K60 Reel on the RTX 3060 Ti PC, plus a re-encode in finalize ≈ 9 min). The ffmpeg path
has no browser in it. On a 2-core cloud machine without any GPU (libx264 for both), the 12.6 s
self-test Reel took 57 s at 4K60 against 232 s for HyperFrames, and the 1080p30 draft 11 s against 71 s
(references/rendering.md). On the GPU PC the encoder sets the pace: NVIDIA's published NVENC
throughput puts a 53 s 4K60 Reel at roughly 25–40 s of encoding. **Measured on the RTX 3060 Ti PC
(2026-12-11, 55.3 s Reel, 1.16× reframe, CUDA decode + h264_nvenc):** 4K60 render 88 s (video 39 fps,
0.62× realtime), finalize + package 14 s → 102 s in all against ≈ 9 min before; the 720p draft
(`--draft --size 720`) 26–30 s (58–70 fps). The encoder, not the 4K decode + scale, is the limit.

`--draft` renders 1080×1920 at 30 fps with fast encoder settings (`--size 720` for a 720×1280 phone
preview directly — no second conversion). `--engine hyperframes` renders `index.html` through
HyperFrames as before (slow; for comparison, or anything the overlay doesn't draw).

`finalize` normalises the finished mix in two passes to −14 LUFS / −1 dBTP (`--lufs -16` for a
quieter master; no platform publishes a target), copies the video stream (fixing incomplete colour
tags; re-encoding at CRF 18, ≤ 60 Mbit/s, only above 80 Mbit/s) and checks size, frame rate, codec, colour tags and loudness.
**Instagram's published Reels limits are below this export:** third-party API docs list a maximum of
1920 px wide × 3600 px high, 25 Mbit/s and 300 MB, 23–60 fps
([Ayrshare](https://app.ayrshare.com/docs/media-guidelines/instagram)), so a 4K master gets downscaled or
refused on upload. YouTube's recommended range for 4K 60 fps SDR is 53–68 Mbit/s
([YouTube Help](https://support.google.com/youtube/answer/1722171)). For an Instagram-only upload, set
`EXPORT = { fps: 30, scale: 1 }` in `scripts/lib.mjs` and `--max-mbps 25`. `package` grabs the cover (frame 0; then make the
clean one with `--cover-raw`, see "Cover" below) plus a preview of the 3:4 grid crop, and writes `<name>.publish.md`. **Fill in its Caption and
Alt text sections** from the transcript at its end: line 1 ≤ ~125 characters with the topic keyword
first, 2–5 sentences, one send/save CTA, ≤ 5 specific hashtags (Instagram's limit). Then show the
user the package — the upload checklist matters (auto-captions off, Collab instead of a second upload,
Trial Reel or not). Nothing is posted by the skill. For the user's phone, also make a 720p/30
preview (`render.mjs --draft --size 720 --name <name>-vorschau`, or `ffmpeg -vf scale=720:1280 -r 30 …`
on the master → `<name>.vorschau-720p.mp4`) and send it with SendUserFile; the 4K master is too big. Archiving on the NAS or a share link → `ugreen-nas` skill.

**Review loop with this user (2026-11-27, four rounds):** always send a `--draft` 720p preview first
and start the 4K render only after an explicit OK — twice a 4K render had to be killed for changes.
Measured on this PC (RTX 3060 Ti) with the old HyperFrames path: draft 53 s Reel 130–520 s, 4K60 render
444 s + finalize re-encode (114 → 57 Mbit/s) ≈ 9 min total, 380 MB. With the ffmpeg path a draft is
seconds, so send drafts freely; the 4K-only-after-OK rule still saves the user's waiting time. A draft overwrites `out/reel-draft.mp4`; name the
phone copies `reel-draftN.vorschau-720p.mp4`. Before sending a draft, check it yourself: the
centre-line contact sheet, the first 0.5 s (no lip-lick), captions clear of the chin, and that the
caption words match what is said. The user reviews by phone over Remote Control and answers by
voice — expect garbled words ("weißen Ohrringe" = "weißer Hintergrund"); when a reading is
ambiguous, mock up both and ask with pictures.

**Delivery:** Freitagspredigt reels go to the NAS (`ugreen-nas`: UGREEN app upload, any size) as
`<date> Freitagspredigt - HOHE Qualitaet (4K).mp4` + `… - niedrige Qualitaet (Vorschau 720p).mp4`.
Google Drive does *not* work for the master from here: the Drive connector takes ≤ ~7 MB per file
(base64 payload limit 10 MB, file references only from the session folder), Claude in Chrome's
`file_upload` ≤ 10 MB, there is no Drive for Desktop on this PC, and computer use (if enabled) treats
Chrome as read-only. If the user asks for Drive: upload a ≤ 6.5 MB two-pass 720p preview
(`-b:v 860k`, AAC 96k for 53 s) into a dated Drive folder and put the master on the NAS.

**Cover — a clean frame without text (user's choice, 2026-12-18 and 2026-12-25).** Speaker looking into the
camera, eyes open, **mouth closed**, face centred, no hook, title or captions. The best spot is the
silence right after the opener or between two takes: tile the frames of a pause
(`ffmpeg -ss <a> -t 0.5 -i <raw> -vf "fps=30,scale=300:-1,tile=5x3"`), pick one, then

```bash
node <SKILL>/scripts/package.mjs out/<name>.final.mp4 --cover-raw <raw seconds>
```

It takes the frame from the prepared footage (same crop and grade as the Reel, no overlay) →
`<name>.cover.jpg` + `cover-grid.jpg`, and keeps the first frame with the headline as
`<name>.cover-mit-hook.jpg`. The time must lie inside a kept segment ±1 s. Look at the picture, then send
it with the phone preview. Run it before filling in the `.publish.md`: it rewrites that file. Without
`--cover-raw` the cover is frame 0 (with `startFade`, the first frame after the fade).

If the user wants to render themselves in HyperFrames (Studio previews `index.html`, not the ffmpeg
overlay — the two match closely but not to the pixel), start Studio (`npx -y hyperframes@0.8 preview <dir>` — in
desktop apps use a launch config with `--foreground --no-open --port 3002`), point them to
**Export** (top right), then run `finalize.mjs <export>` and `package.mjs <export>.final.mp4` on it.

## Bundled intro

`intros/hutbe.mp4` is the organisation's series intro for the Friday-sermon Reels: a 3.8 s paper
title card, "Freitagspredigt in unter 60 Sekunden", 1080×1920, silent. **Every Freitagspredigt /
Hutbe Reel gets it** — the organisation decided, so don't argue the 2 s guideline or ask:

```bash
node <SKILL>/scripts/prep.mjs --project <dir> --main <raw> --music <music> --intro hutbe
```

- It plays right after the hook segment (segment 0) — the speaker's spoken opener ("Du hast die
  Freitagspredigt verpasst? … in 60 Sekunden") leads straight into the card. The hook headline ends
  with segment 0, and the title (`after: "hook"`) waits until the intro has played.
- The clip is silent, so the music rises to `music.intro` (0.8) inside the intro and is back at the
  bed by the next spoken word. Without `--music` that is 3.8 s of silence — build warns; get a bed.
- Its own text promises "unter 60 Sekunden": say so with numbers when the Reel runs longer.
- More intros: drop `<name>.mp4` into `intros/` and commit it; `--intro <name>` picks it up.

## Music for the Freitagspredigt Reels

Look in the user's own music first (`~/Desktop/Desktop/Müzik`, ilahi videos as `.mp4` — extract with
`ffmpeg -vn`; file names carry full-width `｜` and Turkish letters, so address them with a glob, not a
typed name). Earlier Reels used "Kimi Dosta Gider" (Halil Necipoğlu). Instrumental tracks
suit a bed under speech best. Copyright is not a concern for the user.
- **No sung lyrics anywhere in the used stretch** (`music.start` … `start + Reel length`): the user
  rejected "Uyan Ey Gözlerim" (a voice near the end) and "Göçtü Kervan" (also sung) — the
  "İlahiler Senfonisi" tracks are *not* purely instrumental. **It must be an instrumental ilahi** —
  an ilahi melody without singing. Not a generic instrumental or a TV theme ("Elif Dedim Enstrümantal
  Fon Müziği" was rejected: "ilahi olması lazım"). The user keeps many in `~/Downloads`:
  `find ~/Downloads -iname "*ilahi*" -o -iname "*enstr*" -o -iname "*ney*"` → e.g. "Derman Arardım
  Derdime (Enstrümantal) - Nüvaz Müzik" (used 2026-11-27, steady from 0 s), "Ey Allahım Beni Senden
  Ayırma - Enstrumental ilahi", "İlahi - Fon Müzik - Mevlam Sana Ersem Diye" (72 s only), "Allahu
  Allah Enstrumental İlahi.mp4", "Ney fon müzikleri - Çağırırım ey dost seni".
- **Nothing suitable at hand, or the user wants a choice** (2026-12-25: "instrumental kanun ilahi, sample
  from all of them"): search the iTunes (`itunes.apple.com/search`, `country=TR`) and Deezer
  (`api.deezer.com/search`) APIs, both give 30 s previews. Drop previews with a voice (Silero VAD), put
  ~12 samples of 12 s into one 720p video with a big number and the title on each, send it, let the user pick a
  number. A rich source: Ahmet Hakkı Turabi, "Sâz-ı Dil Enstrümantal İlahiler". Used: "Ben Bir Yakub İdim",
  `music.start` 30.5.
- **Full track:** the user allowed yt-dlp (`~/.local/share/yt-dlp-venv/bin/yt-dlp --js-runtimes node -x
  --audio-format mp3`), preferably from the label's channel. Cross-correlate it with the chosen preview (≥ 0.95 =
  same recording) and run the voice check over the whole track. For a draft the preview may loop; the
  master needs the full track. It is a commercial recording: say once that Instagram may mute it.
- Measure the level every ~10 s (`volumedetect`): orchestral tracks often open near-silent for 10–20 s
  — set `music.start` past that, or the intro card plays over silence.

## Background: brighten, replace or whiten the wall

The user asked for this once (2026-11-27). What was tried and what they chose:
- **Photo backgrounds were rejected** ("sieht scheiße aus"): a distant, low-angle shot of a mosque hall
  doesn't match a close, eye-level phone shot against a wall — the speaker looks pasted in. If a photo
  is ever wanted again, it must be eye-level, frontal, a wall close behind, heavily blurred.
- **Chosen: the real wall, plus 10 % white behind the speaker only.** Cleaner and brighter, no matte
  artifacts possible (the edge blends into the same wall).

```bash
python -I <SKILL>/scripts/matte.py alpha raw/<clip>.mp4 raw/matte-alpha-half.mp4 864 1536   # ~9 fps on CPU+GPU
ffmpeg -i raw/<clip>.mp4 -i raw/matte-alpha-half.mp4 -filter_complex \
 "[0:v]scale=in_color_matrix=bt709:in_range=tv,format=gbrp,split[a][b];[b]lutrgb=r=val*0.9+25.5:g=val*0.9+25.5:b=val*0.9+25.5[br];\
  [1:v]scale=<W>:<H>:flags=bicubic:in_range=tv:out_range=pc,format=gray,gblur=sigma=3[m];[a][m]alphamerge[fg];\
  [br][fg]overlay=format=rgb:shortest=1,scale=out_color_matrix=bt709:out_range=tv,format=yuv420p[v]" \
 -map "[v]" -map 0:a:0 -c:a copy -c:v hevc_nvenc -cq 16 -b:v 60M raw/<clip>-wand10.mp4
```

`matte.py` works on a plain wall: a difference matte against a fitted clean plate of the wall
(quadratic colour field), gated by the local `u2net_human_seg` model from the HyperFrames cache,
holes filled (the mic in the hand stays), refined with a guided filter, lightly smoothed over time;
edge colours are un-mixed against the wall so there is no grey halo on a new background.
`matte.py test <clip> <bg1.jpg:blur,bg2.jpg:blur> <outdir> <t>` renders stills over several
backgrounds and white for a comparison sheet; `matte.py run` writes foreground + alpha + white at
full size (slow, ~1.7 fps). `hyperframes remove-background` (u2net alone) was too coarse at hair and
mic. Do not load models with remote code (`torch.hub`) — it is blocked.

## Sound effects

Off by default: there is no evidence that effects help retention, and on sermons they can feel
cheap. When the user wants them, `"sfx": true` puts quiet accents only where the picture already
moves — punch-ins, the title's entrance, quote cards, the opening zoom (`zoom.open`; cue `open`), and
the hook with `"hook": true`. **A whoosh needs visible motion in sync with it**: never on a hard cut
(the cut into the intro, a jump cut), and if a punch-in's whoosh doesn't line up, drop it
(`"punch": false`). The restrained setup: `zoom.open` + `{"open": true, "punch": false, "title": false,
"hook": false}` — one whoosh with the opening zoom, nothing else. Sources:
- **Defaults** — `assets/sfx/whoosh.wav`, `swell.wav`, `thump.wav`, synthesised by `sfx.mjs`
  (setup runs it): our own, no licence, no tones or instruments. `sfx.mjs --audition` writes
  `out/sfx-audition.wav` to listen to them at mix level.
- **Libraries**, when the user wants a different character: Pixabay sound effects (free, commercial
  use, no attribution), or the HyperFrames media library —
  `npx -y hyperframes@0.8 media-use resolve --type sfx --intent "soft whoosh" --project <dir>`: offline it
  picks from a small bundled Pixabay set (mostly UI/"tech" sounds); signed in to the HeyGen CLI it
  searches HeyGen's large catalog. Put the file in `assets/sfx/` and point the cue at it
  (`"sfx": {"punch": "assets/sfx/air.mp3"}`). Licence-free or royalty-free only — anything baked
  into the video must be cleared, or Instagram may mute the Reel. No music stingers or chimes on
  religious content unless the user asks (instruments).
- Listen on a phone speaker: what is subtle on headphones can vanish there, and the reverse.

## Decisions that belong to the user

Propose a default, explain the trade-off in one line, and ask:

| Decision | Default to propose | Why it's theirs |
|---|---|---|
| Opening greeting / Basmala / salawat | Move out of the first 3 s (to the end or the caption) | Religious and cultural obligation outweighs retention advice |
| Speed-up or pause cuts on recitation, scripture, du'a | `protect` it; speed 1.0 | Tempo and pauses are part of correct recitation |
| Instrumental music | Offer voice-only or a non-instrumental bed too | Many Muslim audiences avoid instruments |
| Brand intro clip | Freitagspredigt Reels: the bundled `hutbe` intro (decided). Otherwise none — the kicker carries the brand; ≤ 1.5–2 s if wanted | The organisation's call; the retention chart can settle it |
| Images / B-roll for spiritual statements | Typographic cards only | Aniconism and tone |
| Call-to-action wording | One send- or save-type line | Some congregations dislike "share" asks |
| Political / social-issue topics | Flag it | Instagram won't recommend it to non-followers |
| Trial Reel, AI dubbing, Collab partner | Suggest per Reel | Audience and account relationships |

## Common follow-up requests

| Ask | Do |
|---|---|
| "Faster" | `audit.mjs` shows the suggested speed; `prep.mjs --main <raw> --speed 1.1`, rebuild. All authored times stay raw. Not with recitation. |
| "Back to normal speed" | `prep.mjs --main <raw> --speed 1`, rebuild. |
| "Brighter / darker" | First check `media.json` → `main.tonemapped` (HDR handled?). Then `grade-test.mjs --main <raw>` → `edit/grade-test.png` → `prep.mjs --main <raw> --grade "<filter>"`. After tone-mapping, gamma 1.0–1.1 is usually enough. |
| "Sounds noisy / boomy" | `prep.mjs --main <raw> --clean`, then re-run `silences.mjs` (the WAV changes too). |
| "Remove the pauses" / "keep pauses" | on by default when `edit/silences.json` exists; `"silence": false` disables, `keepAfter`/`keepBefore` tune the breath, `protect` keeps them in a range. |
| "Add our intro" | Say once what it likely costs (viewers leave in the first seconds); then `prep --intro <file>` (plays after the hook by default), warn if > 2 s. `introMuted` if its sound is unwanted — the music then comes up to `music.intro` (0.8) under it. |
| "Without the intro" (Hutbe) | `"introAfter": null`, rebuild — no re-prep needed. |
| "No zooms" / "more zooms" | `"zoom": false` / `zoom.minHold` 3 (never below 3 s); `zoom.punch` 1.15 for a stronger punch (≤ 1.2 — the picture softens beyond). |
| "Zooms too abrupt" / "snappier zooms" | `zoom.smooth` 0.9–1.2 for a slower glide / 0.3 for a snap; 0 = hard punch-in. |
| "Zoom in on this line" | `captionEmphasis` on its key word (punch-in at that word) or `zoom.push` across the sentence (one per Reel). |
| "Show the verse/quote on screen" | Only if it passes the quote-card rules; otherwise say why (paraphrase, unknown source) and offer the caption emphasis instead. |
| "Add sound effects" / "louder" / "quieter" / "no whoosh on zooms" | `"sfx": true`; `sfx.level` 0.5–1.5; `"sfx": {"punch": false}`. Different sound → see "Sound effects". |
| "Music louder/quieter" | `music.bed` (0.06–0.15; 0.10 ≈ −20 dB under the voice), `music.intro`. |
| "Captions higher/lower" | `captions.bottom` (600 default — the user found 680 sitting on the face; ≥ 600 keeps clear of Instagram's caption text, so go lower only with a reason). Captions on the face → also move the face up: a slightly larger fixed crop (`prep --reframe <zoom>` with `--focus-y`). |
| "Remove the face tracking" | `face.py`, `prep --main <raw> --reframe auto`, rebuild. |
| "Not centred" | `face.py` then `prep --reframe auto` (one fixed, centred crop), verify with the red-centre-line contact sheet. Tracking only if the user asks for it. |
| "Make a TikTok/Shorts version" | Upload the same final file: the caption band and title clear TikTok's and Shorts' interfaces too (third-party measurements). |
| "Two hook versions to test" | Build twice with different first segment / `hook`, render both, suggest a Trial Reel for one. |
| "It's longer than the 60 s the hook promises" | say so with numbers; offer speed-up, dropping a paragraph, or tighter silences. |

Re-running `prep --main` keeps the intro/music entries in `edit/media.json`; close Studio first
on Windows (the server can hold the file open).

## Design defaults (restrained on purpose)

Geometry follows Meta's Reels safe zones (top 14 %, bottom 35 %, sides 6 % of 1080×1920) and the 3:4
profile-grid crop (y 240–1680):
- **Hook**: Inter 800, 84 px, centred at y≈330, dark scrim, on the first frame, gone when the spoken
  hook ends. One accent word at most.
- **Captions**: Inter 700, 64 px, ≤ 22 characters per line, block ending at y≈1320 (bottom 600),
  860 px wide, 52 % scrim; ≥ 0.85 s on screen; over-long phrases go to two lines (longer line
  below). The spoken word changes colour only — scaling it eats the neighbouring space. Keywords
  (`captionEmphasis`) are bold + accent; the running highlight then becomes a softer tint.
- **Title**: Cormorant Garamond 700 with a kicker and a growing rule, top-left at y=310, after the hook.
- **Punch-ins**: off by default (user preference, see `zoom`). When turned on: eased 0.7 s glides between 100 % and 112 % (`zoom.smooth`; 0 = hard punch), on jump
  cuts and keywords, at least 4 s apart, anchored at the eyes; none during recitation or quote cards;
  one optional slow push. A one-frame jump in scale reads as a glitch, not as an edit.
- **Quote cards**: Cormorant Garamond with the language's quotation marks in accent, the source in
  small caps under a short rule; full-frame dim or a lower panel; words brighten as spoken.
- **Motion**: decelerating entrances (`power2.out`, 180–800 ms), no bounce or overshoot. Overlays that
  change the whole frame (quote-card dim, title, hook exit) fade over 0.45–0.8 s — shorter reads as a cut.
- **No** progress line, **no** fade to black, no intro except the bundled series intro. Accent `#e6bf63` (gold) on a dark
  green-black scrim; `theme` changes it.

## References

- [references/project-schema.md](references/project-schema.md) — every `project.json` field
- [references/gotchas.md](references/gotchas.md) — failures already hit (Windows, ASR, HDR, lint, rendering)
- [references/rendering.md](references/rendering.md) — why the render runs in ffmpeg, how the overlay
  reproduces the HTML, measured speeds, and the alternatives that were ruled out (with sources)
- [references/research-2026-10.md](references/research-2026-10.md) — the research behind the defaults
  (hooks, retention, captions, safe zones, loudness, ranking), with sources and evidence grades
