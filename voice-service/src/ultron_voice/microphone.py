"""MicrophoneService: the single owner of the physical microphone (sounddevice / PortAudio).

16 kHz, mono, int16, exact 40 ms frames. Recovers from device loss with backoff and releases the device on stop().
The audio backend is injected so everything is testable with a fake; SoundDeviceBackend is the real one.
"""

from __future__ import annotations

import asyncio
import logging
import re
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from enum import Enum
from typing import Protocol

import numpy as np

from .protocol import FRAME_MS, FRAME_SAMPLES, SAMPLE_RATE

log = logging.getLogger("ultron.voice.mic")

BACKOFF_S = (0.5, 1.0, 2.0, 4.0, 8.0, 10.0)
WATCHDOG_INTERVAL_S = 0.5
WATCHDOG_TIMEOUT_S = 2.0  # no audio block for this long while "open" = device lost
SILENT_WARN_S = 5.0  # this long without any real signal = probably blocked or hardware-muted
SILENT_PEAK = 2  # |sample| <= 2 LSB is digital silence or dither, not a microphone hearing a room


class MicState(str, Enum):
    CLOSED = "closed"
    OPENING = "opening"
    OPEN = "open"
    RECOVERING = "recovering"
    ERROR = "error"


class MicOpenError(Exception):
    """code: mic-denied | mic-missing | mic-busy | mic-error"""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


@dataclass(frozen=True)
class DeviceInfo:
    id: int
    name: str
    host_api: str
    max_input_channels: int
    default_samplerate: float
    is_default: bool

    def to_json(self) -> dict[str, object]:
        return {
            "id": self.id,
            "name": self.name,
            "hostApi": self.host_api,
            "maxInputChannels": self.max_input_channels,
            "defaultSampleRate": self.default_samplerate,
            "isDefault": self.is_default,
        }


class StreamHandle(Protocol):
    device: DeviceInfo | None

    def close(self) -> None: ...


class AudioBackend(Protocol):
    def list_devices(self) -> list[DeviceInfo]: ...

    def open(
        self,
        device_id: int | None,
        samplerate: int,
        blocksize: int,
        on_block: Callable[[np.ndarray], None],
        on_stopped: Callable[[str], None],
    ) -> StreamHandle:
        """Open an input stream. Blocks may arrive on any thread. Raises MicOpenError."""
        ...


@dataclass
class MicStatus:
    state: MicState = MicState.CLOSED
    #: unknown | granted | denied | unavailable   (the service has no way to "prompt")
    permission: str = "unknown"
    device: DeviceInfo | None = None
    error_code: str | None = None
    error_message: str | None = None
    silent: bool = False
    restarts: int = 0
    frames: int = 0

    def to_json(self) -> dict[str, object]:
        return {
            "owner": "service",
            "state": self.state.value,
            "permission": self.permission,
            "device": self.device.to_json() if self.device else None,
            "error": {"code": self.error_code, "message": self.error_message} if self.error_code else None,
            "silent": self.silent,
            "restarts": self.restarts,
            "sampleRate": SAMPLE_RATE,
            "channels": 1,
            "frameMs": FRAME_MS,
        }


def classify_open_error(message: str) -> str:
    """Best-effort mapping of PortAudio error text to a code. Unverified against every Windows driver."""
    m = message.lower()
    if re.search(r"denied|permission|not allowed|privacy", m):
        return "mic-denied"
    if re.search(r"invalid device|no default|no device|device unavailable|querying device|not found", m):
        return "mic-missing"
    if re.search(r"in use|exclusive|busy", m):
        return "mic-busy"
    return "mic-error"


class SoundDeviceBackend:
    """Real microphone via sounddevice. Constructing it does not open anything."""

    #: Host APIs that accept 16 kHz and resample for us. Measured on this machine: WASAPI and WDM-KS reject 16 kHz
    #: ("Invalid sample rate" / "Invalid device"), and each physical microphone is listed once per host API.
    HOST_API = "MME"

    def __init__(self, sd_module: object | None = None) -> None:
        if sd_module is None:
            import sounddevice as sd_module  # type: ignore[no-redef]

        self._sd = sd_module

    def list_devices(self) -> list[DeviceInfo]:
        sd = self._sd
        try:
            default_in = sd.default.device[0]
            apis = sd.query_hostapis()
            out = []
            devices = list(enumerate(sd.query_devices()))
            use_api = any(apis[d["hostapi"]]["name"] == self.HOST_API for _, d in devices)
            for i, d in devices:
                if d["max_input_channels"] > 0 and (not use_api or apis[d["hostapi"]]["name"] == self.HOST_API):
                    out.append(
                        DeviceInfo(
                            id=i,
                            name=str(d["name"]),
                            host_api=str(apis[d["hostapi"]]["name"]),
                            max_input_channels=int(d["max_input_channels"]),
                            default_samplerate=float(d["default_samplerate"]),
                            is_default=(i == default_in),
                        )
                    )
            return out
        except Exception as e:  # PortAudio can fail while devices change
            raise MicOpenError("mic-error", f"could not list audio devices: {e}") from e

    def open(self, device_id, samplerate, blocksize, on_block, on_stopped):  # type: ignore[no-untyped-def]
        sd = self._sd
        closing = False

        def callback(indata, frames, time_info, status):  # type: ignore[no-untyped-def]
            if status:
                log.debug("portaudio status: %s", status)
            on_block(indata[:, 0].copy())

        def finished() -> None:
            if not closing:
                on_stopped("stream-stopped")

        try:
            stream = sd.InputStream(
                device=device_id,
                channels=1,
                samplerate=samplerate,
                dtype="int16",
                blocksize=blocksize,
                callback=callback,
                finished_callback=finished,
            )
            stream.start()
        except Exception as e:
            raise MicOpenError(classify_open_error(str(e)), f"could not open the microphone: {e}") from e

        info = next((d for d in self.list_devices() if d.id == stream.device), None) if isinstance(stream.device, int) else None

        class _Handle:
            device = info

            def close(self_inner) -> None:  # noqa: N805
                nonlocal closing
                closing = True
                try:
                    stream.stop()
                finally:
                    stream.close()

        return _Handle()


@dataclass
class _Runtime:
    generation: int = 0
    handle: StreamHandle | None = None
    carry: np.ndarray = field(default_factory=lambda: np.zeros(0, dtype=np.int16))
    last_block_at: float = 0.0
    zero_run_s: float = 0.0
    tasks: list[asyncio.Task[None]] = field(default_factory=list)


class MicrophoneService:
    """Opens, watches, recovers and releases the microphone. Frames are delivered on the event loop thread."""

    def __init__(
        self,
        backend: AudioBackend,
        *,
        on_frame: Callable[[np.ndarray], None],
        on_status: Callable[[MicStatus], None] = lambda _s: None,
        on_lost: Callable[[str], None] = lambda _r: None,
        frame_samples: int = FRAME_SAMPLES,
        samplerate: int = SAMPLE_RATE,
        sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
        clock: Callable[[], float] = time.monotonic,
        backoff_s: tuple[float, ...] = BACKOFF_S,
        watchdog_timeout_s: float = WATCHDOG_TIMEOUT_S,
        watchdog_interval_s: float = WATCHDOG_INTERVAL_S,
        silent_warn_s: float = SILENT_WARN_S,
    ) -> None:
        self._backend = backend
        self._on_frame = on_frame
        self._on_status = on_status
        self._on_lost = on_lost
        self._frame_samples = frame_samples
        self._samplerate = samplerate
        self._sleep = sleep
        self._clock = clock
        self._backoff = backoff_s
        self._watchdog_timeout = watchdog_timeout_s
        self._watchdog_interval = watchdog_interval_s
        self._silent_warn = silent_warn_s
        self._status = MicStatus()
        self._rt = _Runtime()
        self._device_id: int | None = None
        self._loop: asyncio.AbstractEventLoop | None = None
        self._lock = asyncio.Lock()

    # ---------------- public ----------------
    @property
    def status(self) -> MicStatus:
        return self._status

    @property
    def is_open(self) -> bool:
        return self._status.state == MicState.OPEN

    @property
    def wants_recovery(self) -> bool:
        return self._status.state == MicState.RECOVERING

    def list_devices(self) -> list[DeviceInfo]:
        return self._backend.list_devices()

    def set_device(self, device_id: int | None) -> None:
        """Takes effect at the next open."""
        self._device_id = device_id

    async def start(self) -> None:
        """Open the microphone. Idempotent. Raises MicOpenError if the first attempt fails (transient failures keep retrying)."""
        async with self._lock:
            if self._status.state in (MicState.OPEN, MicState.OPENING):
                return
            self._loop = asyncio.get_running_loop()
            self._cancel_tasks()
            self._set(state=MicState.OPENING, error_code=None, error_message=None)
            try:
                await self._open_once()
            except MicOpenError as e:
                self._fail(e)
                if e.code != "mic-denied":
                    self._schedule_recovery()
                raise

    async def stop(self) -> None:
        """Release the device. Idempotent."""
        async with self._lock:
            self._cancel_tasks()
            await self._close_handle()
            self._rt.generation += 1  # drop any late blocks
            self._rt.carry = np.zeros(0, dtype=np.int16)
            if self._status.state != MicState.CLOSED:
                self._set(state=MicState.CLOSED, device=None, silent=False, error_code=None, error_message=None)

    # ---------------- internals ----------------
    def _set(self, **changes: object) -> None:
        for k, v in changes.items():
            setattr(self._status, k, v)
        self._on_status(self._status)

    async def _open_once(self) -> None:
        loop = asyncio.get_running_loop()
        gen = self._rt.generation = self._rt.generation + 1
        self._rt.carry = np.zeros(0, dtype=np.int16)
        self._rt.zero_run_s = 0.0

        def on_block(block: np.ndarray) -> None:  # PortAudio thread
            loop.call_soon_threadsafe(self._deliver, gen, block)

        def on_stopped(reason: str) -> None:  # PortAudio thread
            loop.call_soon_threadsafe(self._stopped, gen, reason)

        handle = await loop.run_in_executor(
            None, lambda: self._backend.open(self._device_id, self._samplerate, self._frame_samples, on_block, on_stopped)
        )
        self._rt.handle = handle
        self._rt.last_block_at = self._clock()
        self._set(state=MicState.OPEN, permission="granted", device=handle.device, error_code=None, error_message=None, silent=False)
        self._rt.tasks.append(asyncio.create_task(self._watchdog(gen)))

    async def _close_handle(self) -> None:
        handle, self._rt.handle = self._rt.handle, None
        if handle is not None:
            try:
                await asyncio.get_running_loop().run_in_executor(None, handle.close)
            except Exception:  # already gone
                log.debug("closing stream failed", exc_info=True)

    def _cancel_tasks(self) -> None:
        current = asyncio.current_task()
        for t in self._rt.tasks:
            if t is not current:
                t.cancel()
        self._rt.tasks = [t for t in self._rt.tasks if t is current]

    def _fail(self, e: MicOpenError) -> None:
        permission = {"mic-denied": "denied", "mic-missing": "unavailable"}.get(e.code, self._status.permission)
        self._set(state=MicState.ERROR, permission=permission, device=None, error_code=e.code, error_message=e.message)

    def _deliver(self, gen: int, block: np.ndarray) -> None:
        if gen != self._rt.generation or self._status.state != MicState.OPEN:
            return
        self._rt.last_block_at = self._clock()
        data = np.concatenate((self._rt.carry, block)) if self._rt.carry.size else block
        n = self._frame_samples
        whole = data.size // n
        for i in range(whole):
            frame = data[i * n : (i + 1) * n]
            self._status.frames += 1
            self._track_silence(frame)
            try:
                self._on_frame(frame)
            except Exception:
                log.exception("frame handler failed")
        self._rt.carry = data[whole * n :].copy()

    def _track_silence(self, frame: np.ndarray) -> None:
        if int(np.abs(frame.astype(np.int32)).max(initial=0)) > SILENT_PEAK:
            self._rt.zero_run_s = 0.0
            if self._status.silent:
                self._set(silent=False)
        else:
            self._rt.zero_run_s += FRAME_MS / 1000 * (frame.size / self._frame_samples)
            if self._rt.zero_run_s >= self._silent_warn and not self._status.silent:
                self._set(silent=True)

    def _stopped(self, gen: int, reason: str) -> None:
        if gen == self._rt.generation and self._status.state == MicState.OPEN:
            asyncio.ensure_future(self._lost(reason))

    async def _watchdog(self, gen: int) -> None:
        try:
            while gen == self._rt.generation:
                await self._sleep(self._watchdog_interval)
                if gen == self._rt.generation and self._status.state == MicState.OPEN:
                    if self._clock() - self._rt.last_block_at > self._watchdog_timeout:
                        await self._lost("no-audio")
                        return
        except asyncio.CancelledError:
            pass

    async def _lost(self, reason: str) -> None:
        async with self._lock:
            if self._status.state != MicState.OPEN:
                return
            log.warning("microphone lost: %s", reason)
            self._cancel_tasks()
            self._rt.generation += 1
            await self._close_handle()
            self._set(state=MicState.RECOVERING, device=None, silent=False, error_code="mic-lost", error_message=f"microphone stopped delivering audio ({reason})")
            self._schedule_recovery()
        try:
            self._on_lost(reason)
        except Exception:
            log.exception("on_lost handler failed")

    def _schedule_recovery(self) -> None:
        self._rt.tasks.append(asyncio.create_task(self._recover()))

    async def _recover(self) -> None:
        attempt = 0
        try:
            while True:
                await self._sleep(self._backoff[min(attempt, len(self._backoff) - 1)])
                attempt += 1
                async with self._lock:
                    if self._status.state not in (MicState.RECOVERING, MicState.ERROR):
                        return
                    self._status.restarts += 1
                    try:
                        await self._open_once()
                        log.info("microphone recovered after %d attempt(s)", attempt)
                        return
                    except MicOpenError as e:
                        self._status.state = MicState.RECOVERING
                        if e.code == "mic-denied":
                            self._fail(e)
                            return  # needs the user to fix the Windows privacy setting; do not hammer it
                        self._set(error_code=e.code, error_message=e.message)
        except asyncio.CancelledError:
            pass
