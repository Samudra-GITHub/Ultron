"""AudioRouter: decides where each microphone frame goes. This is the privacy boundary.

    OFF            microphone not needed: frames are discarded.
    LOCAL_STANDBY  frames feed the wake-word detector and a small local ring buffer. NOTHING is sent anywhere.
    ACTIVATING     a session was triggered; frames are HELD locally until the renderer says it is ready (capture.begin).
    STREAMING      frames are forwarded through `send_audio`.

The only audio that was recorded before activation and is later sent is the bounded look-back window (default 400 ms)
immediately before a *wake detection*. It exists so words spoken while the detector was still deciding are not lost.
It is sent only after activation, flagged FLAG_LOOKBACK, and can be disabled with lookback_ms=0. A manual start has no look-back.
"""

from __future__ import annotations

import logging
import math
from collections import deque
from collections.abc import Callable
from dataclasses import dataclass
from enum import Enum
from typing import Protocol

import numpy as np

from .protocol import FLAG_FIRST, FLAG_LOOKBACK, FLAG_PREROLL, FRAME_MS, FRAME_SAMPLES, AudioFrame
from .wakeword import Detection

log = logging.getLogger("ultron.voice.router")

MAX_LOOKBACK_MS = 1500


class Route(str, Enum):
    OFF = "off"
    LOCAL_STANDBY = "local-standby"
    ACTIVATING = "activating"
    STREAMING = "streaming"


class RouterError(Exception):
    pass


class WakeDetectorLike(Protocol):
    def process(self, pcm: np.ndarray) -> list[Detection]: ...
    def reset(self, *, keep_cooldown: bool = True) -> None: ...
    def block_for(self, seconds: float) -> None: ...


@dataclass(frozen=True)
class RouterConfig:
    lookback_ms: int = 400
    #: Most audio held locally while waiting for capture.begin. Oldest frames are dropped first.
    hold_max_ms: int = 8000

    def __post_init__(self) -> None:
        if not 0 <= self.lookback_ms <= MAX_LOOKBACK_MS:
            raise ValueError(f"lookback_ms must be 0..{MAX_LOOKBACK_MS}")
        if self.hold_max_ms < FRAME_MS:
            raise ValueError("hold_max_ms too small")


@dataclass
class EndStats:
    capture_id: int
    frames_sent: int
    frames_dropped_while_holding: int
    source: str


@dataclass
class _Held:
    frame: np.ndarray
    at_ms: int
    seq: int
    lookback: bool


class AudioRouter:
    def __init__(
        self,
        detector: WakeDetectorLike,
        config: RouterConfig,
        *,
        send_audio: Callable[[AudioFrame], None],
        on_wake: Callable[[Detection], None],
        cooldown_s: Callable[[], float] = lambda: 2.5,
    ) -> None:
        self._detector = detector
        self._config = config
        self._send = send_audio
        self._on_wake = on_wake
        self._cooldown_s = cooldown_s
        ring = max(1, math.ceil(MAX_LOOKBACK_MS / FRAME_MS))
        self._ring: deque[tuple[np.ndarray, int]] = deque(maxlen=ring)
        self._hold: deque[_Held] = deque()
        self._standby = False
        self._route = Route.OFF
        self._muted = False
        self._capture_id = 0
        self._source = ""
        self._seq = 0
        self._sent = 0
        self._dropped_hold = 0
        self._first_sent = False

    # ---------------- state ----------------
    @property
    def route(self) -> Route:
        return self._route

    @property
    def capture_id(self) -> int | None:
        return self._capture_id if self._route in (Route.ACTIVATING, Route.STREAMING) else None

    @property
    def source(self) -> str | None:
        return self._source if self.capture_id is not None else None

    @property
    def is_idle(self) -> bool:
        return self._route in (Route.OFF, Route.LOCAL_STANDBY)

    @property
    def muted(self) -> bool:
        return self._muted

    @property
    def hold_frames(self) -> int:
        return len(self._hold)

    def set_detector(self, detector: WakeDetectorLike) -> None:
        self._detector = detector

    def set_standby(self, enabled: bool) -> None:
        """Wake word on/off. Only changes the route while idle."""
        self._standby = enabled
        if self.is_idle:
            self._route = Route.LOCAL_STANDBY if enabled else Route.OFF
            self._ring.clear()

    def set_muted(self, muted: bool) -> None:
        self._muted = muted

    # ---------------- frames ----------------
    def on_frame(self, pcm: np.ndarray, captured_at_ms: int) -> None:
        if pcm.dtype != np.int16 or pcm.shape != (FRAME_SAMPLES,):
            raise ValueError(f"expected {FRAME_SAMPLES} int16 samples")
        route = self._route
        if route == Route.LOCAL_STANDBY:
            self._ring.append((pcm, captured_at_ms))
            for det in self._detector.process(pcm):
                self._on_wake(det)  # the caller may call activate() synchronously
                break
        elif route == Route.ACTIVATING:
            self._admit_to_hold(pcm, captured_at_ms)
        elif route == Route.STREAMING:
            if self._muted:
                return
            self._emit(pcm, captured_at_ms, self._take_seq(), preroll=False, lookback=False)
        # Route.OFF: discard

    def _take_seq(self) -> int:
        s = self._seq
        self._seq += 1
        return s

    def _admit_to_hold(self, pcm: np.ndarray, at_ms: int, *, lookback: bool = False) -> None:
        self._hold.append(_Held(pcm, at_ms, self._take_seq(), lookback))
        limit = max(1, self._config.hold_max_ms // FRAME_MS)
        while len(self._hold) > limit:
            self._hold.popleft()  # sequence numbers are not reused, so the client sees a gap
            self._dropped_hold += 1

    def _emit(self, pcm: np.ndarray, at_ms: int, seq: int, *, preroll: bool, lookback: bool) -> None:
        flags = (FLAG_PREROLL if preroll else 0) | (FLAG_LOOKBACK if lookback else 0)
        if not self._first_sent:
            flags |= FLAG_FIRST
            self._first_sent = True
        self._sent += 1
        self._send(AudioFrame(self._capture_id, seq, flags, at_ms, pcm.tobytes()))

    # ---------------- transitions ----------------
    def activate(self, source: str) -> int:
        """Start a capture. source: "wake" (includes the look-back window) or "manual" (starts at this instant)."""
        if not self.is_idle:
            raise RouterError(f"cannot activate while {self._route.value}")
        self._capture_id += 1
        self._source = source
        self._seq = 0
        self._sent = 0
        self._dropped_hold = 0
        self._first_sent = False
        self._hold.clear()
        if source == "wake" and self._config.lookback_ms > 0:
            n = math.ceil(self._config.lookback_ms / FRAME_MS)
            for pcm, at in list(self._ring)[-n:]:
                self._admit_to_hold(pcm, at, lookback=True)
        self._ring.clear()  # standby audio is never reused for anything else
        self._route = Route.ACTIVATING
        return self._capture_id

    def begin_streaming(self, capture_id: int) -> int:
        """The renderer is ready: flush what was held, in order, then go live. Returns the number of held frames flushed."""
        if self._route != Route.ACTIVATING or capture_id != self._capture_id:
            raise RouterError("no matching capture is waiting to begin")
        held, self._hold = list(self._hold), deque()
        self._route = Route.STREAMING  # set first so sends below are consistent if the sink re-enters
        for h in held:
            self._emit(h.frame, h.at_ms, h.seq, preroll=True, lookback=h.lookback)
        return len(held)

    def end(self) -> EndStats:
        """Stop the capture and return to standby (or off). Standby state is rebuilt from scratch."""
        stats = EndStats(self._capture_id, self._sent, self._dropped_hold, self._source)
        self._hold.clear()
        self._ring.clear()
        self._muted = False
        self._route = Route.LOCAL_STANDBY if self._standby else Route.OFF
        self._detector.reset()  # forget buffered audio and the model's context from the conversation
        self._detector.block_for(self._cooldown_s())  # do not re-trigger on the tail of the conversation
        return stats
