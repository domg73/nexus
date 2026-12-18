# Resident local-TTS worker (titl / teacher-in-the-loop): fully offline, distilled Kokoro voices.
# Same wire protocol as tts_worker.py (edge-tts) so server.mjs can drive either engine:
#   stdin : JSON-line requests {"id": <int>, "voice": <str>, "text": <str>}
#   stdout: binary frames [4B len BE][4B id BE][payload]; len == 0 marks end-of-request.
# payload is a complete WAV (RIFF) file: 24 kHz mono 16-bit PCM -> the browser's
# AudioContext.decodeAudioData decodes it transparently (no client-side change needed).
# Voices load lazily and are cached in-process; the first use of a voice downloads its
# ~9 MB int8 ONNX graph from HuggingFace (cached afterwards, then works fully offline).
import io
import json
import os
import sys
import wave

# Keep HuggingFace/titl chatter off stdout: the frame stream must stay pure binary.
os.environ.setdefault("HF_HUB_DISABLE_PROGRESS_BARS", "1")
os.environ.setdefault("HF_HUB_DISABLE_TELEMETRY", "1")
os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")

import numpy as np

from titl import Voice

SR = 24000  # titl output sample rate (24 kHz mono)

# Supported local voices. The server maps response language -> voice name.
VOICES = {"im_nicola": "it", "if_sara": "it", "af_heart": "en"}
DEFAULT_VOICE = "im_nicola"

_voices = {}


def get_voice(name):
    voice = _voices.get(name)
    if voice is None:
        voice = Voice.from_pretrained(name)  # downloads + caches the ONNX graph on first use
        _voices[name] = voice
    return voice


def wav_bytes(audio):
    """Wrap a float32 mono waveform in [-1, 1] as an in-memory 16-bit PCM WAV file."""
    pcm = (np.clip(audio, -1.0, 1.0) * 32767).astype("<i2")
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(SR)
        w.writeframes(pcm.tobytes())
    return buf.getvalue()


def _frame(req_id, payload):
    return len(payload).to_bytes(4, "big") + int(req_id).to_bytes(4, "big") + payload


def _end_frame(req_id):
    return (0).to_bytes(4, "big") + int(req_id).to_bytes(4, "big")


def main():
    out = sys.stdout.buffer
    while True:
        line = sys.stdin.buffer.readline()
        if not line:
            break
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line.decode("utf-8"))
        except Exception:
            continue
        req_id = req.get("id", 0)
        voice_name = req.get("voice") or DEFAULT_VOICE
        if voice_name not in VOICES:
            voice_name = DEFAULT_VOICE
        text = req.get("text") or ""
        try:
            voice = get_voice(voice_name)
            audio = voice(text, speed=1.0)
            out.write(_frame(req_id, wav_bytes(audio)))
        except Exception as exc:  # noqa: BLE001 - log + end the request cleanly
            sys.stderr.write("titl worker error: %r\n" % (exc,))
            sys.stderr.flush()
        out.write(_end_frame(req_id))
        out.flush()


if __name__ == "__main__":
    main()