"""REAL-HARDWARE check. Opens the actual Windows microphone for a few seconds.

It prints statistics only (frame counts, rates, levels). No audio is written to disk or sent anywhere; the audio frames that
travel over the loopback socket are counted and discarded. It does NOT test speech: nobody is asked to say the wake phrase.

  python scripts/hardware_check.py --yes-open-microphone
"""

from __future__ import annotations

import argparse
import asyncio
import json
import sys
import tempfile
import time
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "src"))

from websockets.asyncio.client import connect  # noqa: E402

from ultron_voice.bridge import SessionBridge  # noqa: E402
from ultron_voice.ipc import DesktopIPCService  # noqa: E402
from ultron_voice.manifest import Manifest  # noqa: E402
from ultron_voice.microphone import MicrophoneService, MicState, SoundDeviceBackend  # noqa: E402
from ultron_voice.protocol import FRAME_SAMPLES, decode_frame  # noqa: E402
from ultron_voice.state_store import StateStore  # noqa: E402

SECRET = "hardware-check-" + "x" * 40
ORIGIN = "http://127.0.0.1:3123"


def stat(name: str, ok: bool, detail: str) -> bool:
    print(f"[{'PASS' if ok else 'FAIL'}] {name}: {detail}")
    return ok


async def mic_only() -> list[bool]:
    results: list[bool] = []
    frames: list[np.ndarray] = []
    mic = MicrophoneService(SoundDeviceBackend(), on_frame=frames.append)
    t0 = time.monotonic()
    await mic.start()
    results.append(stat("open 16 kHz mono", mic.status.state == MicState.OPEN, f"device={mic.status.device.name if mic.status.device else None!r} permission={mic.status.permission}"))
    await asyncio.sleep(3.0)
    elapsed = time.monotonic() - t0
    n = len(frames)
    rate = n / elapsed
    results.append(stat("frame rate", 20 <= rate <= 30, f"{n} frames in {elapsed:.2f}s = {rate:.1f}/s (expected about 25)"))
    results.append(stat("frame shape", all(f.shape == (FRAME_SAMPLES,) and f.dtype == np.int16 for f in frames), f"{FRAME_SAMPLES} int16 samples each"))
    allsamples = np.concatenate(frames) if frames else np.zeros(1, dtype=np.int16)
    rms = float(np.sqrt(np.mean((allsamples.astype(np.float64) / 32768) ** 2)))
    peak = float(np.abs(allsamples).max() / 32768)
    heard = peak >= 0.001  # about -60 dBFS: a microphone in an ordinary room is well above this
    results.append(stat("signal present", heard, f"rms={rms:.5f} peak={peak:.5f} silent_flag={mic.status.silent}" + ("" if heard else "  <- near-digital-silence: microphone muted, privacy-blocked, or gain at zero?")))
    await mic.stop()
    results.append(stat("released", mic.status.state == MicState.CLOSED, f"state={mic.status.state.value}"))
    await mic.start()
    ok = mic.status.state == MicState.OPEN
    await mic.stop()
    results.append(stat("re-open after release", ok, "second open/close cycle"))
    return results


async def full_service() -> list[bool]:
    results: list[bool] = []
    with tempfile.TemporaryDirectory() as td:
        bridge = SessionBridge(manifest=Manifest.load(), backend=SoundDeviceBackend(), store=StateStore(td))
        ipc = DesktopIPCService(bridge, secret=SECRET, allowed_origins=[ORIGIN], port=0)
        port = await ipc.start()
        await bridge.start()
        try:
            async with connect(f"ws://127.0.0.1:{port}/v1", origin=ORIGIN, proxy=None, compression=None) as ws:
                n = 0

                async def req(type_: str, **f):  # noqa: ANN202, ANN003
                    nonlocal n
                    n += 1
                    await ws.send(json.dumps({"type": type_, "id": f"h{n}", **f}))
                    while True:
                        m = await asyncio.wait_for(ws.recv(), 20)
                        if isinstance(m, bytes):
                            frames.append(decode_frame(m))
                            await ack(frames[-1])
                        else:
                            d = json.loads(m)
                            events.append(d)
                            if d.get("id") == f"h{n}" and d["type"] in ("ack", "error"):
                                return d

                async def ack(f) -> None:  # noqa: ANN001
                    if f.seq % 5 == 0:
                        await ws.send(json.dumps({"type": "audio.ack", "captureId": f.capture_id, "seq": f.seq}))

                async def listen(seconds: float) -> None:
                    end = time.monotonic() + seconds
                    while time.monotonic() < end:
                        try:
                            m = await asyncio.wait_for(ws.recv(), max(0.01, end - time.monotonic()))
                        except TimeoutError:
                            return
                        if isinstance(m, bytes):
                            frames.append(decode_frame(m))
                            await ack(frames[-1])
                        else:
                            events.append(json.loads(m))

                frames: list = []
                events: list = []
                await ws.send(json.dumps({"type": "hello", "id": "hello", "protocol": 1, "token": SECRET}))
                welcome = json.loads(await ws.recv())
                results.append(stat("authenticated", welcome["type"] == "welcome", f"protocol={welcome.get('protocol')}"))

                t0 = time.monotonic()
                ack_enable = await req("wake.enable")  # loads the real model, opens the real microphone
                results.append(stat("wake.enable (real model + real mic)", ack_enable["type"] == "ack" and ack_enable["result"]["wake"]["status"] == "listening", f"in {time.monotonic() - t0:.1f}s, status={ack_enable.get('result', {}).get('wake', {}).get('status')}, error={ack_enable.get('message')}"))
                await req("levels.subscribe", enabled=True, hz=10)
                await listen(3.0)
                lv = [e for e in events if e["type"] == "level"]
                results.append(stat("standby isolation (real mic)", len(frames) == 0, f"{len(frames)} audio frames crossed the socket during 3 s of standby; {len(lv)} level messages (scalars)"))
                results.append(stat("no spurious wake", not [e for e in events if e["type"] == "wake"], "no wake event from ambient sound"))

                frames.clear()
                start = await req("session.start")
                results.append(stat("session.start", start["type"] == "ack" and start["result"]["state"] == "streaming", str(start.get("result") or start)))
                await listen(2.0)
                seqs = [f.seq for f in frames]
                results.append(stat("streaming frames", len(frames) >= 40 and seqs == sorted(seqs) and len(set(seqs)) == len(seqs), f"{len(frames)} frames in 2 s, seq {seqs[:1]}..{seqs[-1:]} strictly increasing"))
                pcm = np.concatenate([np.frombuffer(f.pcm, dtype=np.int16) for f in frames]) if frames else np.zeros(1, dtype=np.int16)
                pk = np.abs(pcm.astype(np.int32)).max() / 32768
                results.append(stat("frame size", all(len(f.pcm) == 1280 for f in frames), f"1280 bytes each; peak={pk:.5f}" + ("" if pk >= 0.001 else " (near-silent input)")))
                end = await req("session.end", reason="user")
                before = len(frames)
                await listen(0.6)
                results.append(stat("session.end", end["type"] == "ack" and len(frames) == before, f"{len(frames) - before} frames after end"))
                st = await req("state.get")
                results.append(stat("back to local standby", st["result"]["state"]["route"]["state"] == "local-standby", st["result"]["state"]["route"]["state"]))
                dis = await req("wake.disable")
                results.append(stat("wake.disable releases the mic", dis["result"]["wake"]["status"] == "disabled" and bridge.mic.status.state == MicState.CLOSED, f"mic state={bridge.mic.status.state.value}"))
        finally:
            await bridge.shutdown()
            await ipc.close()
    return results


async def main() -> int:
    print("Opening the real microphone. Statistics only; nothing is stored or transmitted.\n")
    print("--- MicrophoneService on the real device ---")
    r1 = await mic_only()
    print("\n--- Full service: real mic + real openWakeWord model + real loopback WebSocket ---")
    r2 = await full_service()
    ok = all(r1 + r2)
    print("\nALL PASSED" if ok else "\nSOME CHECKS FAILED")
    return 0 if ok else 1


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--yes-open-microphone", action="store_true", help="required: confirms you agree to open the real microphone")
    if not ap.parse_args().yes_open_microphone:
        sys.exit("Refusing to open the microphone without --yes-open-microphone.")
    sys.exit(asyncio.run(main()))
