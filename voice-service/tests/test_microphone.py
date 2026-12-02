"""MicrophoneService with a FAKE audio backend: open, re-blocking, release, device loss, recovery, errors."""

import asyncio
import time

import numpy as np
import pytest

from fakes import DEVICE, Clock, FakeBackend, arun, frame
from ultron_voice.microphone import MicOpenError, MicrophoneService, MicState, classify_open_error
from ultron_voice.protocol import FRAME_SAMPLES, SAMPLE_RATE


class Harness:
    def __init__(self, **kw) -> None:
        kw.setdefault("watchdog_timeout_s", 1e9)  # only the watchdog test wants the fake clock to trip it
        self.backend = FakeBackend()
        self.clock = Clock()
        self.frames: list[np.ndarray] = []
        self.statuses: list[tuple[str, str | None]] = []
        self.lost: list[str] = []
        self.sleeps: list[float] = []

        async def sleep(s: float) -> None:
            self.sleeps.append(s)
            await self.clock.sleep(s)

        self.mic = MicrophoneService(
            self.backend,
            on_frame=lambda f: self.frames.append(f),
            on_status=lambda s: self.statuses.append((s.state.value, s.error_code)),
            on_lost=self.lost.append,
            sleep=sleep,
            clock=self.clock,
            **kw,
        )

    async def pump(self, n: int = 5) -> None:
        for _ in range(n):
            await asyncio.sleep(0.02)  # real time: closing/opening streams runs in a worker thread

    async def until(self, cond, timeout: float = 3.0) -> None:  # noqa: ANN001
        deadline = time.monotonic() + timeout  # real time: sleeps under ~16 ms return at once on Windows
        while not cond():
            await asyncio.sleep(0.02)
            if time.monotonic() > deadline:
                raise AssertionError("timed out waiting for condition")


def test_start_opens_at_16k_mono_with_40ms_blocks_and_delivers_frames() -> None:
    async def go() -> None:
        h = Harness()
        await h.mic.start()
        assert h.backend.opens == [{"device": None, "samplerate": SAMPLE_RATE, "blocksize": FRAME_SAMPLES}]
        assert h.mic.status.state == MicState.OPEN and h.mic.status.permission == "granted"
        assert h.mic.status.device == DEVICE
        h.backend.emit(frame(7))
        await h.pump()
        assert len(h.frames) == 1 and h.frames[0].dtype == np.int16 and h.frames[0].shape == (FRAME_SAMPLES,)
        await h.mic.stop()

    arun(go())


def test_odd_block_sizes_are_reblocked_into_exact_frames_without_losing_samples() -> None:
    async def go() -> None:
        h = Harness()
        await h.mic.start()
        stream = np.arange(3000, dtype=np.int16)
        for i in range(0, stream.size, 1000):
            h.backend.emit(stream[i : i + 1000])
        await h.pump()
        got = np.concatenate(h.frames)
        assert all(f.shape == (FRAME_SAMPLES,) for f in h.frames)
        assert got.size == (3000 // FRAME_SAMPLES) * FRAME_SAMPLES
        assert np.array_equal(got, stream[: got.size])  # order and content preserved
        await h.mic.stop()

    arun(go())


def test_stop_releases_the_device_and_drops_late_blocks() -> None:
    async def go() -> None:
        h = Harness()
        await h.mic.start()
        assert h.backend.open_handles == 1
        await h.mic.stop()
        assert h.backend.open_handles == 0
        assert h.mic.status.state == MicState.CLOSED and h.mic.status.device is None
        h.backend.emit(frame())  # a straggler from the audio thread
        await h.pump()
        assert h.frames == []
        await h.mic.stop()  # idempotent

    arun(go())


def test_start_is_idempotent() -> None:
    async def go() -> None:
        h = Harness()
        await h.mic.start()
        await h.mic.start()
        assert len(h.backend.opens) == 1
        await h.mic.stop()

    arun(go())


def test_selected_device_is_used_at_open() -> None:
    async def go() -> None:
        h = Harness()
        h.mic.set_device(2)
        await h.mic.start()
        assert h.backend.opens[0]["device"] == 2 and h.mic.status.device.name == "Fake USB Headset"
        await h.mic.stop()

    arun(go())


def test_device_loss_is_reported_then_recovered_with_backoff() -> None:
    async def go() -> None:
        h = Harness()
        await h.mic.start()
        h.backend.lose("device-removed")
        await h.until(lambda: h.mic.status.state == MicState.OPEN and h.mic.status.restarts == 1)
        assert h.lost == ["device-removed"]  # reported exactly once
        assert h.sleeps[0] == 0.5
        assert ("recovering", "mic-lost") in h.statuses  # the UI can show it while it happens
        assert h.backend.open_handles == 1 and len(h.backend.handles) == 2  # old one closed, new one open
        assert h.backend.handles[0].closed
        h.backend.emit(frame(9))
        await h.pump()
        assert len(h.frames) == 1  # audio flows again
        await h.mic.stop()

    arun(go())


def test_watchdog_treats_silence_from_the_driver_as_device_loss() -> None:
    async def go() -> None:
        h = Harness(watchdog_timeout_s=2.0, watchdog_interval_s=0.5)
        await h.mic.start()
        # no blocks arrive; the fake clock advances with each watchdog sleep
        await h.until(lambda: h.lost)
        await h.mic.stop()  # the fake clock keeps tripping the watchdog after recovery; one detection is what this test is about
        assert h.lost[0] == "no-audio" and ("recovering", "mic-lost") in h.statuses
        assert h.backend.open_handles == 0

    arun(go())


def test_permission_denied_is_reported_and_not_retried() -> None:
    async def go() -> None:
        h = Harness()
        h.backend.failures = [MicOpenError("mic-denied", "blocked by Windows privacy settings")]
        with pytest.raises(MicOpenError) as e:
            await h.mic.start()
        assert e.value.code == "mic-denied"
        await h.pump(10)
        assert h.mic.status.state == MicState.ERROR and h.mic.status.permission == "denied"
        assert len(h.backend.opens) == 1 and h.sleeps == []  # no retry loop hammering a blocked microphone
        # the user fixes the setting and asks again
        await h.mic.start()
        assert h.mic.status.state == MicState.OPEN
        await h.mic.stop()

    arun(go())


def test_transient_open_failures_retry_on_the_documented_schedule() -> None:
    async def go() -> None:
        h = Harness()
        h.backend.failures = [MicOpenError("mic-busy", "in use"), MicOpenError("mic-busy", "in use"), MicOpenError("mic-error", "x")]
        with pytest.raises(MicOpenError):
            await h.mic.start()
        await h.until(lambda: h.mic.status.state == MicState.OPEN)
        assert h.sleeps[:3] == [0.5, 1.0, 2.0]
        assert len(h.backend.opens) == 4
        await h.mic.stop()

    arun(go())


def test_stop_during_recovery_cancels_further_attempts() -> None:
    async def go() -> None:
        h = Harness()
        h.backend.failures = [MicOpenError("mic-missing", "gone")] * 50
        with pytest.raises(MicOpenError):
            await h.mic.start()
        await h.mic.stop()
        opens = len(h.backend.opens)
        await h.pump(10)  # 200 ms of real time: a surviving retry loop would have opened again
        assert len(h.backend.opens) == opens and h.mic.status.state == MicState.CLOSED

    arun(go())


def test_all_zero_input_is_flagged_silent_then_cleared() -> None:
    async def go() -> None:
        h = Harness(silent_warn_s=0.2)
        await h.mic.start()
        for _ in range(10):  # 10 x 40 ms = 400 ms of exact zeros (privacy block or hardware mute)
            h.backend.emit(np.zeros(FRAME_SAMPLES, dtype=np.int16))
        await h.pump()
        assert h.mic.status.silent is True
        h.backend.emit(frame(500))
        await h.pump()
        assert h.mic.status.silent is False
        await h.mic.stop()

    arun(go())


def test_one_lsb_dither_counts_as_silent_too() -> None:
    """The real Realtek array delivered +-1 LSB noise (peak 0.0000) in the first hardware run; that is not a heard signal."""

    async def go() -> None:
        h = Harness(silent_warn_s=0.2)
        await h.mic.start()
        rng = np.random.default_rng(0)
        for _ in range(10):
            h.backend.emit(rng.integers(-1, 2, FRAME_SAMPLES).astype(np.int16))
        await h.pump()
        assert h.mic.status.silent is True
        await h.mic.stop()

    arun(go())


@pytest.mark.parametrize(
    "text,code",
    [
        ("Access is denied", "mic-denied"),
        ("Blocked by privacy settings", "mic-denied"),
        ("Invalid device", "mic-missing"),
        ("Error querying device -1", "mic-missing"),
        ("Device is in use by another application", "mic-busy"),
        ("Unanticipated host error", "mic-error"),
    ],
)
def test_open_error_classification(text: str, code: str) -> None:
    assert classify_open_error(text) == code


def test_device_list_shows_each_microphone_once_using_the_host_api_that_accepts_16k() -> None:
    from types import SimpleNamespace

    from ultron_voice.microphone import SoundDeviceBackend

    apis = [{"name": "MME"}, {"name": "Windows WASAPI"}, {"name": "Windows WDM-KS"}]
    devices = [
        {"name": "Microphone Array (Realtek(R) Au", "hostapi": 0, "max_input_channels": 2, "default_samplerate": 44100.0},
        {"name": "Speakers", "hostapi": 0, "max_input_channels": 0, "default_samplerate": 44100.0},  # output only
        {"name": "Microphone Array (Realtek(R) Audio)", "hostapi": 1, "max_input_channels": 2, "default_samplerate": 48000.0},
        {"name": "Microphone Array (Realtek HD Audio)", "hostapi": 2, "max_input_channels": 2, "default_samplerate": 44100.0},
    ]
    fake_sd = SimpleNamespace(default=SimpleNamespace(device=(0, 1)), query_hostapis=lambda: apis, query_devices=lambda: devices)
    listed = SoundDeviceBackend(fake_sd).list_devices()
    assert [(d.id, d.host_api, d.is_default) for d in listed] == [(0, "MME", True)]
    # without MME (not expected on Windows) fall back to whatever exists rather than listing nothing
    fake_sd2 = SimpleNamespace(default=SimpleNamespace(device=(2, 1)), query_hostapis=lambda: apis[1:], query_devices=lambda: [{**devices[2], "hostapi": 0}])
    assert len(SoundDeviceBackend(fake_sd2).list_devices()) == 1
