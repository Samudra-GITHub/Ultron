"""IPC protocol behaviour over a REAL loopback WebSocket: handshake content, acks, events, audio delivery, pre-roll,
backpressure, reconnect, shutdown. The microphone and detector are fakes."""

import asyncio

import numpy as np

from fakes import arun
from ipc_rig import running
from ultron_voice.microphone import MicOpenError
from ultron_voice.protocol import FLAG_FIRST, FLAG_LOOKBACK, FLAG_PREROLL


def first_sample(frame) -> int:  # noqa: ANN001
    return int(np.frombuffer(frame.pcm, dtype=np.int16)[0])


def test_welcome_describes_the_service_authoritatively(tmp_path) -> None:
    async def go() -> None:
        async with running(tmp_path, wake_enabled=True) as s:
            p, w, stack = await s.authed()
            async with stack:
                assert w["type"] == "welcome" and w["v"] == 1 and w["protocol"] == 1 and w["id"] == "hello1" and w["seq"] >= 1
                st = w["state"]
                assert st["service"]["status"] == "ready" and st["wake"]["enabled"] is True and st["wake"]["status"] == "listening"
                assert st["wake"]["phrase"] == "hey jarvis" and st["wake"]["engine"] == "openwakeword"
                assert st["mic"]["owner"] == "service" and st["mic"]["state"] == "open" and st["route"]["state"] == "local-standby"
                assert st["audio"] == {"sampleRate": 16000, "channels": 1, "encoding": "pcm_s16le", "frameMs": 40, "frameSamples": 640, "lookbackMs": 400}
                lim = w["limits"]
                assert lim["maxMessageBytes"] == 4096 and lim["audioWindowFrames"] == 25 and lim["audioQueueFrames"] == 125

    arun(go())


def test_acks_errors_and_event_ordering(tmp_path) -> None:
    async def go() -> None:
        async with running(tmp_path) as s:
            p, _, stack = await s.authed()
            async with stack:
                a = await p.request("ping")
                assert a["type"] == "ack" and a["ok"] is True and a["id"] == "r1" and "seq" not in a and "serverTimeMs" in a["result"]
                e = await p.request("capture.begin", captureId=7)
                assert e["type"] == "error" and e["code"] == "invalid_state" and e["id"] == "r2"
                st = await p.request("state.get")
                assert st["result"]["state"]["route"]["state"] == "off"
                await p.request("wake.enable")
                await p.request("wake.disable")
                evs = [m for m in p.events if "seq" in m]
                seqs = [m["seq"] for m in evs]
                assert seqs == sorted(seqs) and len(set(seqs)) == len(seqs) and all(isinstance(m["ts"], int) for m in evs)
                assert {"wake.status", "mic.status"} <= {m["type"] for m in evs}

    arun(go())


def test_standby_audio_never_crosses_the_socket(tmp_path) -> None:
    async def go() -> None:
        async with running(tmp_path, wake_enabled=True) as s:
            p, _, stack = await s.authed()
            async with stack:
                await p.request("levels.subscribe", enabled=True, hz=30)
                for chunk in range(5):
                    await s.rig.feed(*range(1 + chunk * 20, 21 + chunk * 20))
                    await asyncio.sleep(0.02)
                await p.drain(0.4)
                assert p.frames == []  # 4 seconds of "speech", zero audio frames
                assert {e["type"] for e in p.events} <= {"welcome", "ack", "lifecycle", "wake.status", "mic.status", "level", "route", "error", "notice"}
                assert p.of("level") and all(set(l) <= {"v", "type", "rms", "peak", "seq", "ts"} for l in p.of("level"))  # scalars only

    arun(go())


def test_wake_to_streaming_delivers_lookback_then_held_then_live_in_order(tmp_path) -> None:
    async def go() -> None:
        async with running(tmp_path, wake_enabled=True, bridge_kw={"lookback_ms": 120}) as s:
            p, _, stack = await s.authed()
            async with stack:
                await s.rig.feed(*range(1, 21))
                s.rig.detector.arm()
                await s.rig.feed(21)
                await p.until(lambda: p.of("wake"))
                wake = p.of("wake")[0]
                cid = wake["captureId"]
                assert wake["lookbackFrames"] == 3 and wake["phrase"] == "hey jarvis"
                await s.rig.feed(101, 102, 103)  # first words, renderer not ready yet
                await p.drain(0.2)
                assert p.frames == []  # nothing is delivered before capture.begin
                ack = await p.request("capture.begin", captureId=cid)
                assert ack["ok"] and ack["result"]["flushedFrames"] == 6
                await s.rig.feed(201, 202)
                await p.until(lambda: len(p.frames) == 8)
                assert [first_sample(f) for f in p.frames] == [19, 20, 21, 101, 102, 103, 201, 202]
                assert [f.seq for f in p.frames] == list(range(8))
                assert {f.capture_id for f in p.frames} == {cid}
                assert p.frames[0].flags == FLAG_FIRST | FLAG_PREROLL | FLAG_LOOKBACK
                assert [f.flags for f in p.frames[3:6]] == [FLAG_PREROLL] * 3 and [f.flags for f in p.frames[6:]] == [0, 0]
                assert all(len(f.pcm) == 1280 for f in p.frames)
                assert p.of("route")[-1]["state"] == "streaming" and p.of("capture.started")[0]["captureId"] == cid

    arun(go())


def test_session_end_stops_audio_and_returns_to_standby(tmp_path) -> None:
    async def go() -> None:
        async with running(tmp_path, wake_enabled=True) as s:
            p, _, stack = await s.authed()
            async with stack:
                r = await p.request("session.start")
                assert r["result"]["state"] == "streaming"
                await s.rig.feed(1, 2, 3)
                await p.until(lambda: len(p.frames) == 3)
                end = await p.request("session.end", reason="farewell")
                assert end["result"]["changed"] is True
                await s.rig.feed(4, 5, 6)
                await p.drain(0.3)
                assert len(p.frames) == 3  # nothing after the end
                ended = p.of("session.ended")[0]
                assert ended["reason"] == "farewell" and ended["framesSent"] == 3
                assert p.of("route")[-1]["state"] == "local-standby"

    arun(go())


def test_backpressure_bounds_in_flight_audio_drops_the_oldest_and_keeps_order(tmp_path) -> None:
    async def go() -> None:
        async with running(tmp_path, window_frames=3, queue_frames=5) as s:
            p, _, stack = await s.authed()
            async with stack:
                await p.request("session.start")
                await s.rig.feed(1, 2, 3)
                await p.until(lambda: len(p.frames) == 3)
                await s.rig.feed(*range(4, 21))  # a burst while the client is not acknowledging anything
                await p.until(lambda: p.of("audio.dropped"), timeout=3)
                d = p.of("audio.dropped")[0]
                assert d["count"] == 12 and d["fromSeq"] == 3 and d["toSeq"] == 14  # gap is reported, never silent
                await p.drain(0.2)
                assert [f.seq for f in p.frames] == [0, 1, 2]  # window of 3: nothing more is pushed at a client that is not acking
                await p.send({"type": "audio.ack", "captureId": p.frames[0].capture_id, "seq": 2})
                await p.until(lambda: len(p.frames) == 6)
                await p.send({"type": "audio.ack", "captureId": p.frames[0].capture_id, "seq": 17})
                await p.until(lambda: len(p.frames) == 8)
                assert [f.seq for f in p.frames] == [0, 1, 2, 15, 16, 17, 18, 19]  # strictly increasing; the gap is explicit
                assert [first_sample(f) for f in p.frames] == [1, 2, 3, 16, 17, 18, 19, 20]  # content matches its sequence number

    arun(go())


def test_a_client_that_never_acknowledges_is_disconnected(tmp_path) -> None:
    async def go() -> None:
        async with running(tmp_path, window_frames=2, queue_frames=10, ack_timeout_s=0.3) as s:
            p, _, stack = await s.authed()
            async with stack:
                await p.request("session.start")
                await s.rig.feed(1, 2)
                await p.until(lambda: len(p.frames) == 2)
                await s.rig.feed(3, 4, 5)  # waiting, window full
                assert await p.close_code(timeout=4) == 4430
                await asyncio.sleep(0.1)
                assert s.rig.route == "off"  # the session ended with the connection and the mic was released
                assert s.rig.backend.open_handles == 0

    arun(go())


def test_reconnect_after_a_dropped_connection_gets_authoritative_state(tmp_path) -> None:
    async def go() -> None:
        async with running(tmp_path, wake_enabled=True) as s:
            p, _, stack = await s.authed()
            async with stack:
                r = await p.request("session.start")
                assert r["result"]["captureId"] == 1
                await s.rig.feed(1, 2)
                await p.until(lambda: len(p.frames) == 2)
            # connection dropped abruptly (renderer crashed or reloaded)
            for _ in range(100):
                if s.rig.route == "local-standby":
                    break
                await asyncio.sleep(0.02)
            assert s.rig.route == "local-standby" and s.rig.backend.open_handles == 1  # back to standby, mic still owned by the service
            p2, w2, stack2 = await s.authed()
            async with stack2:
                assert w2["state"]["route"]["state"] == "local-standby" and w2["state"]["wake"]["enabled"] is True
                r2 = await p2.request("session.start")
                assert r2["result"]["captureId"] == 2  # a fresh capture, never a continuation of the old one
                await s.rig.feed(9)
                await p2.until(lambda: len(p2.frames) == 1)
                assert p2.frames[0].capture_id == 2 and p2.frames[0].seq == 0

    arun(go())


def test_wake_enabled_state_is_owned_by_the_service_and_survives_clients(tmp_path) -> None:
    async def go() -> None:
        async with running(tmp_path) as s:
            p, w, stack = await s.authed()
            async with stack:
                assert w["state"]["wake"]["enabled"] is False
                ack = await p.request("wake.enable")
                assert ack["ok"] and ack["result"]["wake"]["status"] == "listening"
            p2, w2, stack2 = await s.authed()
            async with stack2:
                assert w2["state"]["wake"]["enabled"] is True and w2["state"]["wake"]["status"] == "listening"
            assert s.rig.store.load().wakeEnabled is True

    arun(go())


def test_microphone_loss_and_recovery_are_visible_to_the_ui(tmp_path) -> None:
    async def go() -> None:
        async with running(tmp_path, wake_enabled=True) as s:
            p, _, stack = await s.authed()
            async with stack:
                s.rig.backend.lose("device-removed")
                await p.until(lambda: any(e["type"] == "mic.status" and e["state"] == "recovering" for e in p.events))
                await p.until(lambda: any(e["type"] == "mic.status" and e["state"] == "open" for e in p.events[-6:]))
                await p.until(lambda: p.of("wake.status")[-1]["status"] == "listening")
                assert "recovering" in [e["status"] for e in p.of("wake.status")]

    arun(go())


def test_command_errors_carry_the_request_id_and_a_stable_code(tmp_path) -> None:
    async def go() -> None:
        async with running(tmp_path) as s:
            p, _, stack = await s.authed()
            async with stack:
                s.rig.backend.failures = [MicOpenError("mic-denied", "blocked by Windows privacy settings")]
                e = await p.request("session.start")
                assert e["type"] == "error" and e["code"] == "mic_unavailable" and e["id"] == "r1" and "privacy" in e["message"]
                m = await p.request("devices.list")
                assert [d["name"] for d in m["result"]["devices"]] == ["Fake Microphone", "Fake USB Headset"]
                nf = await p.request("device.select", deviceId=99)
                assert nf["code"] == "not_found"

    arun(go())


def test_shutdown_command_is_acknowledged_then_requests_exit(tmp_path) -> None:
    async def go() -> None:
        async with running(tmp_path) as s:
            p, _, stack = await s.authed()
            async with stack:
                ack = await p.request("shutdown")
                assert ack["ok"] is True
                assert s.rig.bridge.shutdown_requested.is_set()
                assert await p.close_code() is not None

    arun(go())


def test_service_stop_closes_clients_with_going_away_and_releases_the_microphone(tmp_path) -> None:
    async def go() -> None:
        async with running(tmp_path, wake_enabled=True) as s:
            p, _, stack = await s.authed()
            async with stack:
                await s.rig.bridge.shutdown()
                await s.ipc.close()
                assert await p.close_code() == 1001
                assert s.rig.backend.open_handles == 0

    arun(go())
