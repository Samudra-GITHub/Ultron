"""Deterministic fakes. Nothing here touches a real microphone, model or network beyond loopback."""

from __future__ import annotations

import asyncio
from collections.abc import Callable
from typing import Any

import numpy as np

from ultron_voice.microphone import DeviceInfo, MicOpenError
from ultron_voice.protocol import FRAME_SAMPLES
from ultron_voice.wakeword import Detection

DEVICE = DeviceInfo(id=1, name="Fake Microphone", host_api="Fake", max_input_channels=1, default_samplerate=16000.0, is_default=True)
DEVICE2 = DeviceInfo(id=2, name="Fake USB Headset", host_api="Fake", max_input_channels=1, default_samplerate=16000.0, is_default=False)


def arun(coro: Any) -> Any:
    return asyncio.run(coro)


def frame(value: int = 1000, n: int = FRAME_SAMPLES) -> np.ndarray:
    return np.full(n, value, dtype=np.int16)


class FakeHandle:
    def __init__(self, device: DeviceInfo) -> None:
        self.device = device
        self.closed = False

    def close(self) -> None:
        self.closed = True


class FakeBackend:
    """Scriptable AudioBackend. `emit` pushes a block as if PortAudio called back."""

    def __init__(self) -> None:
        self.devices = [DEVICE, DEVICE2]
        self.opens: list[dict[str, Any]] = []
        self.handles: list[FakeHandle] = []
        self.failures: list[MicOpenError] = []
        self._on_block: Callable[[np.ndarray], None] | None = None
        self._on_stopped: Callable[[str], None] | None = None

    # AudioBackend
    def list_devices(self) -> list[DeviceInfo]:
        return list(self.devices)

    def open(self, device_id, samplerate, blocksize, on_block, on_stopped):  # type: ignore[no-untyped-def]
        self.opens.append({"device": device_id, "samplerate": samplerate, "blocksize": blocksize})
        if self.failures:
            raise self.failures.pop(0)
        self._on_block, self._on_stopped = on_block, on_stopped
        chosen = next((d for d in self.devices if d.id == device_id), DEVICE) if device_id is not None else DEVICE
        h = FakeHandle(chosen)
        self.handles.append(h)
        return h

    # test controls
    @property
    def open_handles(self) -> int:
        return sum(1 for h in self.handles if not h.closed)

    def emit(self, block: np.ndarray) -> None:
        assert self._on_block is not None, "stream not open"
        self._on_block(block)

    def lose(self, reason: str = "device-removed") -> None:
        assert self._on_stopped is not None
        self._on_stopped(reason)


class FakeDetector:
    """WakeDetectorLike with a manual trigger. Records everything the router does to it."""

    def __init__(self, model_id: str = "hey_jarvis") -> None:
        self.model_id = model_id
        self.processed_frames = 0
        self.armed = False
        self.resets = 0
        self.blocks: list[float] = []
        self.threshold: float | None = None
        self.cooldown: float | None = None

    def arm(self) -> None:
        self.armed = True

    def process(self, pcm: np.ndarray) -> list[Detection]:
        self.processed_frames += 1
        if self.armed:
            self.armed = False
            return [Detection(self.model_id, "Hey Jarvis", 0.97, 0.0)]
        return []

    def reset(self, *, keep_cooldown: bool = True) -> None:
        self.resets += 1

    def block_for(self, seconds: float) -> None:
        self.blocks.append(seconds)

    def set_threshold(self, t: float) -> None:
        self.threshold = t

    def set_cooldown(self, s: float) -> None:
        self.cooldown = s


class Clock:
    def __init__(self, t: float = 1000.0) -> None:
        self.t = t

    def __call__(self) -> float:
        return self.t

    async def sleep(self, seconds: float) -> None:
        self.t += seconds
        await asyncio.sleep(0)
