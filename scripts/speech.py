"""Where someone is speaking in edit/main.wav → edit/speech.json [[start, end], ...] (raw seconds).

  python -I speech.py <edit/main.wav> <edit/speech.json>

Silero VAD (the ONNX model bundled with faster-whisper, run by onnxruntime — no extra download). Unlike the
silence detector it tells a voice from a cough, a chair or music, so audit.mjs can compare it with the
transcript and find speech that came back without words (an empty ASR chunk, a dropped Arabic phrase).
Short pauses inside speech are kept inside one region (Silero merges them; the silence detector does the
pause cutting).
"""
import json, sys, wave

try:
    import numpy as np
    from faster_whisper.vad import VadOptions, get_speech_timestamps
except ImportError as e:
    print(json.dumps({"ok": False, "error": f"needs faster-whisper in the helper Python ({e})"})); sys.exit(3)

src, out = sys.argv[1], sys.argv[2]
with wave.open(src) as w:
    if w.getframerate() != 16000 or w.getnchannels() != 1 or w.getsampwidth() != 2:
        sys.exit("expects 16 kHz 16-bit mono (edit/main.wav)")
    audio = np.frombuffer(w.readframes(w.getnframes()), np.int16).astype(np.float32) / 32768
ts = get_speech_timestamps(audio, VadOptions(threshold=0.5, min_speech_duration_ms=200, min_silence_duration_ms=400, speech_pad_ms=60))
regions = [[round(t["start"] / 16000, 3), round(t["end"] / 16000, 3)] for t in ts]
json.dump(regions, open(out, "w"), indent=0)
print(json.dumps({"ok": True, "regions": len(regions), "speech": round(sum(e - s for s, e in regions), 1)}))
