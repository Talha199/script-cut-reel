"""Whisper large-v3 on an NVIDIA GPU (faster-whisper / CTranslate2) for the languages Parakeet lacks
(Turkish, Arabic, ...). transcribe.mjs calls it instead of HyperFrames' whisper.cpp, which is built
without CUDA and runs on the CPU.

  python -I whisper_gpu.py <edit/main.wav> <out.json> --language tr [--model large-v3] [--compute float16]

Writes [{text, start, end}] — the same word list HyperFrames writes. Prints one JSON line at the end:
{"ok": true, "words": N, "seconds": S, "realtime": R}. Exit code 3 = no usable GPU (caller falls back).
Needs: pip install faster-whisper nvidia-cublas-cu12 "nvidia-cudnn-cu12>=9,<10" (CUDA libraries as wheels,
no system CUDA install). The model (~3 GB) downloads to ~/.cache/huggingface on first use.
"""
import argparse, ctypes, glob, json, os, sys, time, wave

ap = argparse.ArgumentParser()
ap.add_argument("wav"); ap.add_argument("out")
ap.add_argument("--language", default="auto")  # auto: Whisper detects it
ap.add_argument("--model", default="large-v3")
ap.add_argument("--compute", default="float16")
ap.add_argument("--beam", type=int, default=5)
a = ap.parse_args()

# CTranslate2 looks for cuBLAS / cuDNN on the system library path; the pip wheels put them in
# site-packages/nvidia/*/lib. Loading them first (RTLD_GLOBAL) makes them visible without LD_LIBRARY_PATH.
for pat in ("cublas/lib/libcublasLt.so*", "cublas/lib/libcublas.so*", "cudnn/lib/libcudnn*.so*"):
    for base in sys.path:
        for lib in sorted(glob.glob(os.path.join(base, "nvidia", pat))):
            try:
                ctypes.CDLL(lib, mode=ctypes.RTLD_GLOBAL)
            except OSError:
                pass

try:
    import numpy as np
    import ctranslate2
    from faster_whisper import WhisperModel
except ImportError as e:
    print(json.dumps({"ok": False, "error": f"faster-whisper not installed ({e})"})); sys.exit(3)
if ctranslate2.get_cuda_device_count() < 1:
    print(json.dumps({"ok": False, "error": "no CUDA device"})); sys.exit(3)

with wave.open(a.wav) as w:
    if w.getsampwidth() != 2 or w.getnchannels() != 1:
        sys.exit("expects 16-bit mono PCM (prep.mjs writes edit/main.wav that way)")
    rate = w.getframerate()
    audio = np.frombuffer(w.readframes(w.getnframes()), np.int16).astype(np.float32) / 32768
if rate != 16000:
    sys.exit(f"expects 16 kHz audio, got {rate}")

t0 = time.time()
model = WhisperModel(a.model, device="cuda", compute_type=a.compute)
t_load = time.time() - t0
# condition_on_previous_text=False: no repetition loops across a long recording. VAD skips the long
# silences between takes (where Whisper likes to invent text); audit.mjs still checks for speech
# that came back without words.
segs, info = model.transcribe(audio, language=None if a.language == "auto" else a.language, word_timestamps=True, beam_size=a.beam,
                              condition_on_previous_text=False, vad_filter=True,
                              vad_parameters={"min_silence_duration_ms": 1000, "speech_pad_ms": 300})
words = []
for s in segs:
    for wd in s.words or []:
        t = wd.word.strip()
        if t:
            words.append({"text": t, "start": round(wd.start, 3), "end": round(wd.end, 3)})
secs = time.time() - t0
json.dump(words, open(a.out, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
dur = len(audio) / 16000
print(json.dumps({"ok": True, "words": len(words), "seconds": round(secs, 1), "load": round(t_load, 1),
                  "realtime": round(dur / max(secs - t_load, 1e-3), 1), "model": a.model, "language": info.language}))
