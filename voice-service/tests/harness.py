"""Shared async rig: a real SessionBridge wired to a fake microphone and a fake detector."""

from __future__ import annotations

import asyncio
import json
import time
from pathlib import Path
from typing import Any

import numpy as np

from fakes import Clock, FakeBackend, FakeDetector, frame
from ultron_voice.bridge import SessionBridge
from ultron_voice.manifest import DEFAULT_MANIFEST, Manifest
from ultron_voice.protocol import AudioFrame, parse_command
from ultron_voice.state_store import PersistedState, StateStore


def cmd(type_: str, **fields: Any) -> Any:
    """Build a command exactly as a client would send it (so tests also exercise validation)."""
    return parse_command(json.dumps({"type": type_, "id": "t1", **fields}))


class Rig:
    def __init__(self, tmp_path: Path, *, wake_enabled: bool = False, state: PersistedState | None = None, **bridge_kw: Any) -> None:
        self.backend = FakeBackend()
        self.detector = FakeDetector()
        self.clock = Clock()
        self.events: list[dict[str, Any]] = []
        self.audio: list[AudioFrame] = []
        self.store = StateStore(tmp_path)
        if state is not None:
            self.store.save(state)
        elif wake_enabled:
            self.store.save(PersistedState(wakeEnabled=True))
        self.manifest = Manifest.load(DEFAULT_MANIFEST)
        mic_kwargs = {"sleep": self.clock.sleep, "clock": self.clock, "watchdog_timeout_s": 1e9}
        self.bridge = SessionBridge(
            manifest=self.manifest,
            backend=self.backend,
            store=self.store,
            detector_factory=lambda m, c: self.detector,
            mic_kwargs=mic_kwargs,
            **bridge_kw,
        )
        self.bridge.set_event_sink(self.events.append)
        self.bridge.set_audio_sink(self.audio.append)

    async def start(self, *, client: bool = True) -> "Rig":
        if client:
            self.bridge.attach_client()
        await self.bridge.start()
        return self

    async def feed(self, *values: int) -> None:
        for v in values:
            self.backend.emit(frame(v))
        await asyncio.sleep(0.002)

    async def until(self, cond, timeout: float = 3.0) -> None:  # noqa: ANN001
        deadline = time.monotonic() + timeout  # real time: on Windows sleeps under ~16 ms return at once, so count nothing
        while not cond():
            await asyncio.sleep(0.02)
            if time.monotonic() > deadline:
                raise AssertionError(f"timed out waiting for condition; events so far: {[e['type'] for e in self.events]}; route={self.route}")

    def of(self, type_: str) -> list[dict[str, Any]]:
        return [e for e in self.events if e["type"] == type_]

    def audio_values(self) -> list[int]:
        return [int(np.frombuffer(f.pcm, dtype=np.int16)[0]) for f in self.audio]

    @property
    def wake(self) -> dict[str, Any]:
        return self.bridge.snapshot()["wake"]

    @property
    def route(self) -> str:
        return self.bridge.snapshot()["route"]["state"]
