# Resident TTS worker: reads JSON-line requests from stdin ({"id","voice","text"}),
# answers on stdout with binary frames: [4B len][4B id][mp3 payload], len=0 = end marker.
# NB: on Windows asyncio does not support connect_read_pipe -> reader runs in a thread.
import asyncio
import json
import struct
import sys
import threading

from edge_tts import Communicate

loop = None


async def synth(vid: int, voice: str, text: str) -> None:
    try:
        comm = Communicate(text, voice=voice)
        async for chunk in comm.stream():
            if chunk["type"] == "audio":
                data = chunk["data"]
                sys.stdout.buffer.write(struct.pack(">II", len(data), vid))
                sys.stdout.buffer.write(data)
                sys.stdout.buffer.flush()
    except Exception:
        pass
    finally:
        sys.stdout.buffer.write(struct.pack(">II", 0, vid))
        sys.stdout.buffer.flush()


def reader() -> None:
    futures = []
    for line in sys.stdin.buffer:
        try:
            req = json.loads(line)
            futures.append(asyncio.run_coroutine_threadsafe(synth(req["id"], req["voice"], req["text"]), loop))
        except Exception:
            pass

    async def _stop() -> None:
        #stdin closed (EOF): wait for in-flight syntheses, then stop the loop
        for f in futures:
            try:
                await asyncio.wait_for(asyncio.wrap_future(f), timeout=60)
            except Exception:
                pass
        loop.stop()

    asyncio.run_coroutine_threadsafe(_stop(), loop)


def main() -> None:
    global loop
    loop = asyncio.new_event_loop()
    asyncio.set_event_loop(loop)
    t = threading.Thread(target=reader, daemon=True)
    t.start()
    loop.run_forever()


main()