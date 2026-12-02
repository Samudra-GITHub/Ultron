"""AudioRouter: the privacy boundary. Fake detector, no I/O."""

import numpy as np
import pytest

from fakes import FakeDetector, frame
from ultron_voice.protocol import FLAG_FIRST, FLAG_LOOKBACK, FLAG_PREROLL, FRAME_SAMPLES, AudioFrame
from ultron_voice.router import AudioRouter, Route, RouterConfig, RouterError


class Rig:
    def __init__(self, **cfg) -> None:
        self.det = FakeDetector()
        self.sent: list[AudioFrame] = []
        self.wakes: list[object] = []
        self.auto_activate = True
        self.router = AudioRouter(
            self.det,
            RouterConfig(**cfg),
            send_audio=self.sent.append,
            on_wake=self._wake,
            cooldown_s=lambda: 2.5,
        )
        self.t = 0

    def _wake(self, det) -> None:  # noqa: ANN001
        self.wakes.append(det)
        if self.auto_activate:
            self.cap = self.router.activate("wake")

    def feed(self, value: int) -> None:
        self.router.on_frame(frame(value), self.t)
        self.t += 40

    def values(self) -> list[int]:
        return [int(np.frombuffer(f.pcm, dtype=np.int16)[0]) for f in self.sent]


def test_standby_never_sends_anything() -> None:
    r = Rig()
    r.router.set_standby(True)
    for i in range(500):
        r.feed(i % 300 + 1)  # 20 seconds of "speech"
    assert r.sent == []
    assert r.det.processed_frames == 500  # it was listened to locally, and only locally
    assert r.router.route == Route.LOCAL_STANDBY


def test_off_route_discards_without_listening() -> None:
    r = Rig()
    for i in range(20):
        r.feed(5)
    assert r.sent == [] and r.det.processed_frames == 0 and r.router.route == Route.OFF


def test_wake_activates_but_sends_nothing_until_the_renderer_is_ready() -> None:
    r = Rig(lookback_ms=400)
    r.router.set_standby(True)
    for i in range(50):
        r.feed(1)
    r.det.arm()
    r.feed(2)  # detection happens on this frame
    assert len(r.wakes) == 1 and r.router.route == Route.ACTIVATING
    for v in range(10, 20):  # the user keeps talking while the renderer connects to Gemini
        r.feed(v)
    assert r.sent == []  # still nothing has left the router
    assert r.det.processed_frames == 51  # detector is not fed during the conversation


def test_preroll_flush_order_flags_and_sequence_numbers() -> None:
    r = Rig(lookback_ms=400)  # 10 frames of look-back
    r.router.set_standby(True)
    for i in range(1, 31):
        r.feed(i)  # values 1..30, long before the wake word
    r.det.arm()
    r.feed(31)  # the frame on which the detector fires is part of the look-back
    held = r.router.hold_frames
    assert held == 10
    for v in (100, 101, 102):
        r.feed(v)  # first words after the wake phrase, spoken before the renderer is ready
    assert r.sent == []
    flushed = r.router.begin_streaming(r.cap)
    assert flushed == 13
    r.feed(200)
    r.feed(201)

    assert r.values() == [22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 100, 101, 102, 200, 201]  # strictly in capture order
    assert [f.seq for f in r.sent] == list(range(15))  # gapless
    assert [f.capture_id for f in r.sent] == [r.cap] * 15
    flags = [f.flags for f in r.sent]
    assert flags[0] == FLAG_FIRST | FLAG_PREROLL | FLAG_LOOKBACK
    assert all(f == FLAG_PREROLL | FLAG_LOOKBACK for f in flags[1:10])
    assert all(f == FLAG_PREROLL for f in flags[10:13])  # held after the detection instant: pre-roll but not look-back
    assert flags[13:] == [0, 0]  # live
    assert [f.captured_at_ms for f in r.sent] == sorted(f.captured_at_ms for f in r.sent)


def test_lookback_is_bounded_and_can_be_disabled() -> None:
    for ms, expected in ((0, 0), (40, 1), (400, 10), (1500, 38)):
        r = Rig(lookback_ms=ms)
        r.router.set_standby(True)
        for i in range(100):
            r.feed(i + 1)
        r.det.arm()
        r.feed(1)
        assert r.router.hold_frames == expected, ms
    with pytest.raises(ValueError):
        RouterConfig(lookback_ms=1501)


def test_manual_activation_has_no_lookback() -> None:
    r = Rig(lookback_ms=400)
    r.router.set_standby(True)
    for i in range(50):
        r.feed(7)
    cap = r.router.activate("manual")
    assert r.router.hold_frames == 0
    r.router.begin_streaming(cap)
    r.feed(8)
    assert r.values() == [8]


def test_hold_buffer_is_bounded_drops_oldest_and_leaves_a_visible_gap() -> None:
    r = Rig(lookback_ms=0, hold_max_ms=200)  # 5 frames
    r.router.set_standby(True)
    r.det.arm()
    r.feed(1)
    for v in range(1, 13):
        r.feed(v)  # 12 frames while waiting
    assert r.router.hold_frames == 5
    r.router.begin_streaming(r.cap)
    assert r.values() == [8, 9, 10, 11, 12]
    assert [f.seq for f in r.sent] == [7, 8, 9, 10, 11]  # numbers are not reused: the client can see 0..6 never arrived
    stats = r.router.end()
    assert stats.frames_dropped_while_holding == 7 and stats.frames_sent == 5


def test_end_returns_to_standby_forgets_session_audio_and_blocks_retrigger() -> None:
    r = Rig(lookback_ms=400)
    r.router.set_standby(True)
    r.det.arm()
    r.feed(1)
    cap1 = r.cap
    r.router.begin_streaming(cap1)
    for v in range(20):
        r.feed(50)
    stats = r.router.end()
    assert stats.capture_id == cap1 and stats.source == "wake"
    assert r.router.route == Route.LOCAL_STANDBY
    assert r.det.resets == 1 and r.det.blocks == [2.5]
    n = len(r.sent)
    r.det.arm()
    r.feed(2)
    assert r.router.hold_frames == 1  # only the new frame: nothing from the earlier conversation leaks into look-back
    assert r.cap == cap1 + 1
    r.router.begin_streaming(r.cap)
    assert len(r.sent) == n + 1


def test_end_without_standby_goes_off() -> None:
    r = Rig()
    cap = r.router.activate("manual")
    r.router.begin_streaming(cap)
    r.router.end()
    assert r.router.route == Route.OFF


def test_mute_drops_frames_and_end_clears_it() -> None:
    r = Rig()
    cap = r.router.activate("manual")
    r.router.begin_streaming(cap)
    r.feed(1)
    r.router.set_muted(True)
    r.feed(2)
    r.router.set_muted(False)
    r.feed(3)
    assert r.values() == [1, 3]
    r.router.set_muted(True)
    r.router.end()
    assert r.router.muted is False


def test_invalid_transitions_and_frames_are_rejected() -> None:
    r = Rig()
    r.router.set_standby(True)
    cap = r.router.activate("manual")
    with pytest.raises(RouterError):
        r.router.activate("manual")  # already active
    with pytest.raises(RouterError):
        r.router.begin_streaming(cap + 1)  # wrong capture
    r.router.begin_streaming(cap)
    with pytest.raises(RouterError):
        r.router.begin_streaming(cap)  # twice
    with pytest.raises(ValueError):
        r.router.on_frame(np.zeros(100, dtype=np.int16), 0)
    with pytest.raises(ValueError):
        r.router.on_frame(np.zeros(FRAME_SAMPLES, dtype=np.float32), 0)


def test_set_standby_does_not_disturb_an_active_session() -> None:
    r = Rig()
    cap = r.router.activate("manual")
    r.router.begin_streaming(cap)
    r.router.set_standby(True)
    assert r.router.route == Route.STREAMING
    r.router.end()
    assert r.router.route == Route.LOCAL_STANDBY


def test_wake_callback_that_declines_leaves_the_router_in_standby() -> None:
    r = Rig()
    r.auto_activate = False
    r.router.set_standby(True)
    r.det.arm()
    r.feed(1)
    assert len(r.wakes) == 1 and r.router.route == Route.LOCAL_STANDBY and r.sent == []
