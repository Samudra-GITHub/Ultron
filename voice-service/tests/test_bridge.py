"""SessionBridge: wake enable state, microphone ownership, wake -> active audio, session end, shutdown. Fakes only."""

import asyncio

import pytest

from fakes import arun
from harness import Rig, cmd
from ultron_voice.bridge import CommandError
from ultron_voice.microphone import MicOpenError, MicState
from ultron_voice.state_store import PersistedState


def test_wake_enable_opens_the_mic_persists_and_disable_releases_it(tmp_path) -> None:
    async def go() -> None:
        r = await Rig(tmp_path).start()
        assert r.wake["enabled"] is False and r.wake["status"] == "disabled" and r.backend.open_handles == 0
        res = await r.bridge.handle(cmd("wake.enable"))
        assert res["changed"] is True and res["wake"]["status"] == "listening"
        assert r.backend.open_handles == 1 and r.route == "local-standby"
        assert r.store.load().wakeEnabled is True  # the service owns this state, and it survives restarts
        assert (await r.bridge.handle(cmd("wake.enable")))["changed"] is False  # idempotent
        res = await r.bridge.handle(cmd("wake.disable"))
        assert res["changed"] is True and res["wake"]["status"] == "disabled"
        assert r.backend.open_handles == 0 and r.route == "off"  # the device is really released
        assert r.store.load().wakeEnabled is False
        await r.bridge.shutdown()

    arun(go())


def test_persisted_enabled_state_is_applied_at_launch(tmp_path) -> None:
    async def go() -> None:
        r = await Rig(tmp_path, wake_enabled=True).start()
        assert r.wake["enabled"] is True and r.wake["status"] == "listening" and r.backend.open_handles == 1
        await r.bridge.shutdown()
        assert r.backend.open_handles == 0

    arun(go())


def test_standby_audio_never_reaches_the_audio_sink_or_events(tmp_path) -> None:
    async def go() -> None:
        r = await Rig(tmp_path, wake_enabled=True).start()
        await r.feed(*range(1, 201))  # 8 seconds of speech while the user has not said the wake phrase
        assert r.audio == []
        assert r.detector.processed_frames == 200  # the local detector heard it
        assert all("pcm" not in str(e).lower() and "audio" not in e["type"] for e in r.events)
        await r.bridge.shutdown()

    arun(go())


def test_wake_activates_holds_audio_and_delivers_the_first_words_in_order(tmp_path) -> None:
    async def go() -> None:
        r = await Rig(tmp_path, wake_enabled=True, lookback_ms=120).start()  # 3 frames of look-back
        await r.feed(*range(1, 21))
        r.detector.arm()
        await r.feed(21)
        wake = r.of("wake")[0]
        assert wake["phrase"] == "hey jarvis" and wake["label"] == "Hey Jarvis" and wake["engine"] == "openwakeword"
        assert wake["lookbackFrames"] == 3 and r.route == "activating" and wake["captureId"] == 1
        assert r.wake["status"] == "paused"
        await r.feed(101, 102, 103)  # the first words of the instruction, before the renderer has opened Gemini
        assert r.audio == []  # nothing is sent until the renderer says it is ready
        res = await r.bridge.handle(cmd("capture.begin", captureId=1))
        assert res["flushedFrames"] == 6
        await r.feed(201, 202)
        assert r.audio_values() == [19, 20, 21, 101, 102, 103, 201, 202]  # nothing lost, nothing reordered
        assert r.route == "streaming" and r.of("capture.started")[0]["captureId"] == 1
        await r.bridge.shutdown()

    arun(go())


def test_wake_without_a_connected_renderer_is_ignored(tmp_path) -> None:
    async def go() -> None:
        r = await Rig(tmp_path, wake_enabled=True).start(client=False)
        r.detector.arm()
        await r.feed(1)
        assert r.route == "local-standby" and r.of("wake") == [] and r.audio == []
        assert r.of("notice")[0]["code"] == "wake-ignored-no-client"
        await r.bridge.shutdown()

    arun(go())


def test_activation_timeout_returns_to_standby_without_sending_audio(tmp_path) -> None:
    async def go() -> None:
        r = await Rig(tmp_path, wake_enabled=True, activation_timeout_s=0.05).start()
        r.detector.arm()
        await r.feed(1)
        await r.feed(2, 3)
        await r.until(lambda: r.of("session.ended"))
        end = r.of("session.ended")[0]
        assert end["reason"] == "activation-timeout" and end["framesSent"] == 0
        assert r.route == "local-standby" and r.audio == [] and r.backend.open_handles == 1
        with pytest.raises(CommandError) as e:  # a late capture.begin cannot revive it
            await r.bridge.handle(cmd("capture.begin", captureId=1))
        assert e.value.code == "invalid_state"
        await r.bridge.shutdown()

    arun(go())


def test_manual_session_streams_immediately_and_end_restores_standby(tmp_path) -> None:
    async def go() -> None:
        r = await Rig(tmp_path, wake_enabled=True).start()
        await r.feed(5)
        res = await r.bridge.handle(cmd("session.start"))
        assert res["state"] == "streaming" and res["captureId"] == 1
        await r.feed(10, 11)
        assert r.audio_values() == [10, 11]  # the frame fed before the click was standby audio and is not included
        res = await r.bridge.handle(cmd("session.end", reason="user"))
        assert res["changed"] is True
        assert r.of("session.ended")[0]["reason"] == "user" and r.route == "local-standby"
        assert r.backend.open_handles == 1  # wake word is on, so the mic stays open
        assert (await r.bridge.handle(cmd("session.end")))["changed"] is False
        await r.bridge.shutdown()

    arun(go())


def test_manual_session_without_wake_word_opens_then_releases_the_mic(tmp_path) -> None:
    async def go() -> None:
        r = await Rig(tmp_path).start()
        await r.bridge.handle(cmd("session.start"))
        assert r.backend.open_handles == 1
        await r.bridge.handle(cmd("session.end"))
        assert r.backend.open_handles == 0 and r.route == "off"
        await r.bridge.shutdown()

    arun(go())


def test_start_session_rejections(tmp_path) -> None:
    async def go() -> None:
        r = await Rig(tmp_path).start(client=False)
        with pytest.raises(CommandError) as e:
            await r.bridge.handle(cmd("session.start"))
        assert e.value.code == "no_client"
        r.bridge.attach_client()
        await r.bridge.handle(cmd("session.start"))
        with pytest.raises(CommandError) as e2:
            await r.bridge.handle(cmd("session.start"))
        assert e2.value.code == "invalid_state"
        await r.bridge.shutdown()

    arun(go())


def test_mute_releases_the_device_and_session_end_while_muted_reopens_it_for_standby(tmp_path) -> None:
    async def go() -> None:
        r = await Rig(tmp_path, wake_enabled=True).start()
        await r.bridge.handle(cmd("session.start"))
        await r.bridge.handle(cmd("session.mute", muted=True))
        assert r.backend.open_handles == 0  # really released, not just ignored
        await r.bridge.handle(cmd("session.end"))
        assert r.backend.open_handles == 1  # standby needs the mic back, otherwise the wake word would be deaf
        assert r.wake["status"] == "listening" and r.bridge.router.muted is False
        r.detector.arm()
        await r.feed(1)
        assert r.route == "activating"
        await r.bridge.shutdown()

    arun(go())


def test_unmute_reopens_the_device(tmp_path) -> None:
    async def go() -> None:
        r = await Rig(tmp_path).start()
        await r.bridge.handle(cmd("session.start"))
        await r.bridge.handle(cmd("session.mute", muted=True))
        await r.bridge.handle(cmd("session.mute", muted=False))
        assert r.backend.open_handles == 1
        await r.feed(33)
        assert r.audio_values() == [33]
        assert (await r.bridge.handle(cmd("session.end")))["changed"] is True
        await r.bridge.shutdown()

    arun(go())


def test_mic_loss_during_a_session_ends_it_and_standby_recovers(tmp_path) -> None:
    async def go() -> None:
        r = await Rig(tmp_path, wake_enabled=True).start()
        await r.bridge.handle(cmd("session.start"))
        r.backend.lose("device-removed")
        await r.until(lambda: r.of("session.ended"))
        assert r.of("session.ended")[0]["reason"] == "mic-lost"
        await r.until(lambda: r.bridge.mic.status.state == MicState.OPEN)
        assert r.wake["status"] == "listening" and r.route == "local-standby"
        await r.bridge.shutdown()

    arun(go())


def test_client_disconnect_ends_the_session_and_clears_subscriptions(tmp_path) -> None:
    async def go() -> None:
        r = await Rig(tmp_path, wake_enabled=True).start()
        await r.bridge.handle(cmd("levels.subscribe", enabled=True, hz=10))
        await r.bridge.handle(cmd("session.start"))
        await r.bridge.detach_client()
        assert r.of("session.ended")[0]["reason"] == "client-disconnected"
        assert r.route == "local-standby" and r.backend.open_handles == 1
        before = len(r.of("level"))
        await r.feed(1, 2, 3)
        assert len(r.of("level")) == before  # no one is listening any more
        await r.bridge.shutdown()

    arun(go())


def test_max_session_duration_ends_a_runaway_session(tmp_path) -> None:
    async def go() -> None:
        r = await Rig(tmp_path, wake_enabled=True, max_session_s=0.05).start()
        await r.bridge.handle(cmd("session.start"))
        await r.until(lambda: r.of("session.ended"))
        assert r.of("session.ended")[0]["reason"] == "max-duration"
        await r.bridge.shutdown()

    arun(go())


def test_wake_configure_applies_persists_and_validates(tmp_path) -> None:
    async def go() -> None:
        r = await Rig(tmp_path, wake_enabled=True).start()
        res = await r.bridge.handle(cmd("wake.configure", sensitivity=1.0, cooldownMs=4000, consecutive=3))
        assert res["wake"]["threshold"] == 0.1 and res["wake"]["cooldownMs"] == 4000
        assert r.detector.threshold == 0.1 and r.detector.cooldown == 4.0
        saved = r.store.load()
        assert (saved.sensitivity, saved.cooldownMs, saved.consecutive) == (1.0, 4000, 3)
        with pytest.raises(CommandError) as e:
            await r.bridge.handle(cmd("wake.configure", modelId="hey_ultron"))
        assert e.value.code == "not_found"
        await r.bridge.shutdown()

    arun(go())


def test_mic_permission_failure_is_reported_but_wake_intent_is_kept(tmp_path) -> None:
    async def go() -> None:
        r = await Rig(tmp_path).start()
        r.backend.failures = [MicOpenError("mic-denied", "blocked by Windows privacy settings")]
        with pytest.raises(CommandError) as e:
            await r.bridge.handle(cmd("wake.enable"))
        assert e.value.code == "mic_unavailable"
        assert r.wake["enabled"] is True and r.wake["status"] == "error"  # intent is authoritative; status tells the truth
        mic = r.bridge.snapshot()["mic"]
        assert mic["permission"] == "denied" and mic["error"]["code"] == "mic-denied" and mic["owner"] == "service"
        res = await r.bridge.handle(cmd("mic.retry"))  # user fixed the setting
        assert res["mic"]["state"] == "open" and r.wake["status"] == "listening"
        await r.bridge.shutdown()

    arun(go())


def test_detector_load_failure_is_reported(tmp_path) -> None:
    async def go() -> None:
        r = Rig(tmp_path)
        r.bridge._factory = lambda m, c: (_ for _ in ()).throw(RuntimeError("model tampered"))  # noqa: SLF001
        await r.start()
        with pytest.raises(CommandError) as e:
            await r.bridge.handle(cmd("wake.enable"))
        assert e.value.code == "wake_unavailable" and "model tampered" in e.value.message
        assert r.wake["status"] == "error" and r.backend.open_handles == 0  # no microphone opened for a detector that cannot run
        await r.bridge.shutdown()

    arun(go())


def test_device_selection(tmp_path) -> None:
    async def go() -> None:
        r = await Rig(tmp_path, wake_enabled=True).start()
        listed = await r.bridge.handle(cmd("devices.list"))
        assert [d["id"] for d in listed["devices"]] == [1, 2]
        with pytest.raises(CommandError) as e:
            await r.bridge.handle(cmd("device.select", deviceId=99))
        assert e.value.code == "not_found"
        await r.bridge.handle(cmd("device.select", deviceId=2))
        assert r.backend.opens[-1]["device"] == 2 and r.store.load().deviceId == 2
        assert r.bridge.snapshot()["mic"]["device"]["name"] == "Fake USB Headset"
        await r.bridge.handle(cmd("session.start"))
        with pytest.raises(CommandError) as e2:
            await r.bridge.handle(cmd("device.select", deviceId=1))
        assert e2.value.code == "invalid_state"
        await r.bridge.shutdown()

    arun(go())


def test_levels_are_metadata_only_and_opt_in(tmp_path) -> None:
    async def go() -> None:
        r = await Rig(tmp_path, wake_enabled=True).start()
        await r.feed(1000, 1000)
        assert r.of("level") == []  # default: nothing
        await r.bridge.handle(cmd("levels.subscribe", enabled=True, hz=30))
        r.clock.t += 1  # (bridge uses its own clock; just feed enough frames)
        await r.feed(*([3000] * 20))
        levels = r.of("level")
        assert levels and set(levels[0]) == {"type", "rms", "peak"} and 0 < levels[0]["rms"] <= 1
        assert r.audio == []
        await r.bridge.handle(cmd("levels.subscribe", enabled=False))
        n = len(r.of("level"))
        await r.feed(*([3000] * 20))
        assert len(r.of("level")) == n
        await r.bridge.shutdown()

    arun(go())


def test_mic_test_works_without_wake_word_and_never_routes_audio(tmp_path) -> None:
    async def go() -> None:
        r = await Rig(tmp_path).start()
        await r.bridge.handle(cmd("mic.test.start"))
        assert r.backend.open_handles == 1 and r.route == "off" and r.bridge.snapshot()["mic"]["test"] is True
        await r.feed(*([2000] * 5))
        assert r.audio == [] and r.detector.processed_frames == 0
        await r.bridge.handle(cmd("mic.test.stop"))
        assert r.backend.open_handles == 0
        await r.bridge.shutdown()

    arun(go())


def test_shutdown_ends_the_session_and_releases_everything(tmp_path) -> None:
    async def go() -> None:
        r = await Rig(tmp_path, wake_enabled=True).start()
        await r.bridge.handle(cmd("session.start"))
        await r.bridge.shutdown()
        assert r.of("session.ended")[0]["reason"] == "shutdown"
        assert r.backend.open_handles == 0
        assert [e["phase"] for e in r.of("lifecycle")] == ["ready", "stopping"]

    arun(go())


def test_shutdown_command_requests_exit(tmp_path) -> None:
    async def go() -> None:
        r = await Rig(tmp_path).start()
        assert not r.bridge.shutdown_requested.is_set()
        await r.bridge.handle(cmd("shutdown"))
        assert r.bridge.shutdown_requested.is_set()
        await r.bridge.shutdown()

    arun(go())


def test_snapshot_carries_everything_the_frontend_asked_for(tmp_path) -> None:
    async def go() -> None:
        r = await Rig(tmp_path, state=PersistedState(wakeEnabled=True, modelId="hey_jarvis")).start()
        s = r.bridge.snapshot()
        assert s["service"]["status"] == "ready" and s["service"]["protocol"] == 1 and s["service"]["version"]
        assert s["mic"]["owner"] == "service" and s["mic"]["device"]["name"] == "Fake Microphone" and s["mic"]["permission"] == "granted"
        assert s["wake"]["phrase"] == "hey jarvis" and s["wake"]["engine"] == "openwakeword" and s["wake"]["modelId"] == "hey_jarvis"
        assert s["wake"]["availableModels"][0]["id"] == "hey_jarvis"
        assert s["route"] == {"state": "local-standby", "captureId": None, "source": None}
        assert s["capabilities"] == {"wakeWord": True, "micTest": True, "voicePreview": False, "deviceSelection": True, "levels": True, "spectrum": False}
        assert s["audio"] == {"sampleRate": 16000, "channels": 1, "encoding": "pcm_s16le", "frameMs": 40, "frameSamples": 640, "lookbackMs": 400}
        await r.bridge.shutdown()

    arun(go())
