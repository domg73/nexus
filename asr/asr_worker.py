# Resident ASR worker (voice mode): loads the bundled tinyasr native DLL and serves a
# streaming session. Everything lives inside nexus-chat/asr (self-contained).
# stdin: binary frames [4B len][4B tag][payload]
#   tag 0 = JSON command (UTF-8): {"cmd":"start"|"finish"|"file","path":...|"quit"}
#   tag 1 = PCM float32 LE, 16 kHz mono, [-1,1]
# stdout: one JSON object/array per line, flushed (events forwarded as returned by tinyasr).
import array
import ctypes
import json
import os
import struct
import sys
import time
import wave

HERE = os.path.dirname(os.path.abspath(__file__))
# native lib: Windows tinyasr.dll / Linux+WSL libtinyasr.so (argv can override)
DEFAULT_LIB = "tinyasr.dll" if sys.platform == "win32" else "libtinyasr.so"
DLL = sys.argv[1] if len(sys.argv) > 1 else os.path.join(HERE, DEFAULT_LIB)
ASR = sys.argv[2] if len(sys.argv) > 2 else os.path.join(HERE, "models", "en-es-it-pt.tzf")
VAD = sys.argv[3] if len(sys.argv) > 3 else os.path.join(HERE, "models", "silero_vad.onnx")
LANG = sys.argv[4] if len(sys.argv) > 4 else "it,en"


def emit(obj):
    sys.stdout.buffer.write(json.dumps(obj, ensure_ascii=False).encode("utf-8") + b"\n")
    sys.stdout.buffer.flush()


lib = ctypes.CDLL(DLL)
lib.tinyasr_load.restype = ctypes.c_void_p
lib.tinyasr_load.argtypes = [ctypes.c_void_p, ctypes.c_size_t, ctypes.c_void_p, ctypes.c_size_t, ctypes.c_char_p, ctypes.c_size_t]
lib.tinyasr_set_threads.argtypes = [ctypes.c_void_p, ctypes.c_uint32]
lib.tinyasr_session_new.restype = ctypes.c_void_p
lib.tinyasr_session_new.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_char_p, ctypes.c_void_p, ctypes.c_uint32, ctypes.c_int]
lib.tinyasr_session_push.restype = ctypes.c_char_p
lib.tinyasr_session_push.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_float), ctypes.c_size_t]
lib.tinyasr_session_finish.restype = ctypes.c_char_p
lib.tinyasr_session_finish.argtypes = [ctypes.c_void_p]
lib.tinyasr_session_free.argtypes = [ctypes.c_void_p]
lib.tinyasr_file_new.restype = ctypes.c_void_p
lib.tinyasr_file_new.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_float), ctypes.c_size_t, ctypes.c_char_p, ctypes.c_uint32]
lib.tinyasr_file_next.restype = ctypes.c_char_p
lib.tinyasr_file_next.argtypes = [ctypes.c_void_p]
lib.tinyasr_file_free.argtypes = [ctypes.c_void_p]

err = ctypes.create_string_buffer(512)
with open(ASR, "rb") as f:
    asr = f.read()
with open(VAD, "rb") as f:
    vad = f.read()
models = lib.tinyasr_load(asr, len(asr), vad, len(vad), err, 512)
if not models:
    emit({"type": "error", "msg": "tinyasr_load failed: " + err.value.decode("utf-8", "replace")})
    sys.exit(1)
lib.tinyasr_set_threads(models, min(4, os.cpu_count() or 1))
emit({"type": "ready", "lang": LANG})

# monotonic clock for the session (keep the callback object alive for the whole run)
ClockFn = ctypes.CFUNCTYPE(ctypes.c_double)
clock_cb = ClockFn(lambda: time.monotonic())

session = None


def do_start(lang=None):
    global session
    if session:
        do_finish(silent=True)
    langs = (lang or LANG).encode("utf-8")
    session = lib.tinyasr_session_new(models, langs, None, clock_cb, 1, 0)  # beam 1 = greedy, live
    if not session:
        emit({"type": "error", "msg": "session_new failed"})
        return
    emit({"type": "session_started", "lang": (lang or LANG), "beam": 1})


def do_push(buf: bytes):
    if not session:
        emit({"type": "error", "msg": "push with no session (start first)"})
        return
    n = len(buf) // 4
    if n == 0:
        return
    arr = (ctypes.c_float * n).from_buffer_copy(buf)
    s = lib.tinyasr_session_push(session, arr, n)
    if s:
        emit(json.loads(s.decode("utf-8")))


def do_finish(silent=False):
    global session
    if not session:
        return
    s = lib.tinyasr_session_finish(session)
    if s:
        emit(json.loads(s.decode("utf-8")))
    lib.tinyasr_session_free(session)
    session = None
    if not silent:
        emit({"type": "finished"})


def do_file(path: str):
    w = wave.open(path, "rb")
    if w.getnchannels() != 1 or w.getsampwidth() != 2 or w.getframerate() != 16000:
        emit({"type": "error", "msg": "file must be 16 kHz mono int16: " + path})
        w.close()
        return
    raw = w.readframes(w.getnframes())
    w.close()
    i16 = array.array("h")
    i16.frombytes(raw)
    f32 = array.array("f", (x / 32768.0 for x in i16))
    ptr = (ctypes.c_float * len(f32)).from_buffer(f32)
    f = lib.tinyasr_file_new(models, ptr, len(f32), LANG.encode("utf-8"), 4)
    if not f:
        emit({"type": "error", "msg": "file_new failed"})
        return
    emit({"type": "file_started", "path": path})
    t0 = time.time()
    while True:
        piece = lib.tinyasr_file_next(f)
        if not piece:
            break
        emit({"type": "file_piece", "words": json.loads(piece.decode("utf-8"))})
    lib.tinyasr_file_free(f)
    emit({"type": "file_done", "seconds": round(time.time() - t0, 2)})


while True:
    header = sys.stdin.buffer.read(8)
    if len(header) < 8:
        break
    ln, tag = struct.unpack(">II", header)
    payload = sys.stdin.buffer.read(ln) if ln else b""
    if tag == 0:
        try:
            req = json.loads(payload.decode("utf-8"))
        except Exception:
            continue
        c = req.get("cmd")
        if c == "start":
            do_start(req.get("lang"))
        elif c == "finish":
            do_finish()
        elif c == "file":
            do_file(req.get("path", ""))
        elif c == "quit":
            break
    elif tag == 1:
        do_push(payload)

do_finish(silent=True)