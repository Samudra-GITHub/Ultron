"""SessionBridge: coordinates the microphone, wake detector, audio router and session lifecycle.

It is the authority on: whether the wake word is enabled, who owns the microphone, and where audio is allowed to go.
It knows nothing about WebSockets; DesktopIPCService feeds it commands and forwards its events.
Gemini Live is NOT here. The renderer owns that session; this class only decides when audio may flow to it.
"""

from __future__ import annotations

import asyncio
import logging
import os
import time
from collections.abc import Callable
from typing import Any

import numpy as np

from . import __version__
from .manifest import Manifest
from .microphone import AudioBackend, MicOpenError, MicrophoneService, MicState, MicStatus
from .protocol import (
    ENCODING,
    CHANNELS,
    FRAME_MS,
    FRAME_SAMPLES,
    PROTOCOL_VERSION,
    SAMPLE_RATE,
    SERVICE_END_REASONS,
    AudioFrame,
    CaptureBegin,
    DeviceSelect,
    DevicesList,
    LevelsSubscribe,
    MicRetry,
    MicTestStart,
    MicTestStop,
    Ping,
    SessionEnd,
    SessionMute,
    SessionStart,
    Shutdown,
    StateGet,
    WakeConfigure,
    WakeDisable,
    WakeEnable,
    E_INVALID_STATE,
    E_MIC_UNAVAILABLE,
    E_NO_CLIENT,
    E_NOT_FOUND,
    E_WAKE_UNAVAILABLE,
)
from .router import AudioRouter, RouterConfig, RouterError, Route
from .state_store import PersistedState, StateStore
from .wakeword import Detection, WakeConfig, WakeWordDetector, sensitivity_to_threshold

log = logging.getLogger("ultron.voice.bridge")

DetectorFactory = Callable[[Manifest, WakeConfig], Any]


class CommandError(Exception):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


class _NullDetector:
    def process(self, pcm: np.ndarray) -> list[Detection]:
        return []

    def reset(self, *, keep_cooldown: bool = True) -> None:
        pass

    def block_for(self, seconds: float) -> None:
        pass


def _default_factory(manifest: Manifest, config: WakeConfig) -> WakeWordDetector:
    return WakeWordDetector(manifest, config)


class SessionBridge:
    def __init__(
        self,
        *,
        manifest: Manifest,
        backend: AudioBackend,
        store: StateStore,
        detector_factory: DetectorFactory = _default_factory,
        lookback_ms: int = 400,
        hold_max_ms: int = 8000,
        activation_timeout_s: float = 10.0,
        max_session_s: float = 1800.0,
        clock: Callable[[], float] = time.monotonic,
        mic_kwargs: dict[str, Any] | None = None,
    ) -> None:
        self._manifest = manifest
        self._store = store
        self._factory = detector_factory
        self._activation_timeout_s = activation_timeout_s
        self._max_session_s = max_session_s
        self._clock = clock
        self._t0 = clock()
        self._persist = store.load()
        if self._persist.modelId is None or self._persist.modelId not in manifest.wake_models:
            self._persist = self._persist.model_copy(update={"modelId": manifest.default_model})
        self._lookback_ms = lookback_ms
        self._events: Callable[[dict[str, Any]], None] = lambda _e: None
        self._audio: Callable[[AudioFrame], None] = lambda _f: None
        self._client = False
        self._detector: Any = _NullDetector()
        self._detector_model: str | None = None
        self._wake_error: str | None = None
        self._wake_loading = False
        self._last_triggered_at: int | None = None
        self._mic_test = False
        self._levels_hz = 0
        self._level_acc = (0.0, 0.0, 0)  # sum of squares, peak, samples
        self._level_last = 0.0
        self._activation_handle: asyncio.TimerHandle | None = None
        self._max_handle: asyncio.TimerHandle | None = None
        self._pending: set[asyncio.Task[Any]] = set()
        self.shutdown_requested = asyncio.Event()
        self._started = False
        self._closed = False
        self._router = AudioRouter(
            _NullDetector(),
            RouterConfig(lookback_ms=lookback_ms, hold_max_ms=hold_max_ms),
            send_audio=lambda f: self._audio(f),
            on_wake=self._on_wake,
            cooldown_s=lambda: self._persist.cooldownMs / 1000,
        )
        self._mic = MicrophoneService(
            backend,
            on_frame=self._on_frame,
            on_status=self._on_mic_status,
            on_lost=self._on_mic_lost,
            **(mic_kwargs or {}),
        )
        self._mic.set_device(self._persist.deviceId)

    # ---------------- wiring ----------------
    def set_event_sink(self, fn: Callable[[dict[str, Any]], None]) -> None:
        self._events = fn

    def set_audio_sink(self, fn: Callable[[AudioFrame], None]) -> None:
        self._audio = fn

    @property
    def router(self) -> AudioRouter:
        return self._router

    @property
    def mic(self) -> MicrophoneService:
        return self._mic

    def _emit(self, type_: str, **fields: Any) -> None:
        try:
            self._events({"type": type_, **fields})
        except Exception:
            log.exception("event sink failed")

    def _spawn(self, coro: Any) -> None:
        t = asyncio.ensure_future(coro)
        self._pending.add(t)
        t.add_done_callback(self._pending.discard)

    @staticmethod
    def _epoch_ms() -> int:
        return int(time.time() * 1000)

    # ---------------- lifecycle ----------------
    async def start(self) -> None:
        self._started = True
        self._emit("lifecycle", phase="ready")
        if self._persist.wakeEnabled:
            try:
                await self._ensure_detector()
                self._router.set_standby(True)
                await self._sync_mic()
            except (CommandError, MicOpenError) as e:
                log.warning("wake word could not start at launch: %s", e)
            self._emit_wake_status()

    async def shutdown(self, reason: str = "shutdown") -> None:
        self._emit("lifecycle", phase="stopping", reason=reason)
        self._closed = True
        await self._end("shutdown")
        self._cancel_timers()
        self._mic_test = False
        await self._mic.stop()
        for t in list(self._pending):
            t.cancel()

    def attach_client(self) -> None:
        self._client = True

    async def detach_client(self) -> None:
        self._client = False
        self._levels_hz = 0
        self._mic_test = False
        await self._end("client-disconnected")
        await self._sync_mic()

    # ---------------- snapshot ----------------
    def _wake_json(self) -> dict[str, Any]:
        m = self._manifest.wake_models[self._persist.modelId or self._manifest.default_model]
        mic = self._mic.status
        if not self._persist.wakeEnabled:
            status = "disabled"
        elif self._wake_error:
            status = "error"
        elif self._wake_loading:
            status = "loading"
        elif not self._router.is_idle:
            status = "paused"  # a conversation is running; the detector is not fed
        elif mic.state == MicState.OPEN:
            status = "listening"
        elif mic.state in (MicState.OPENING, MicState.RECOVERING):
            status = "recovering"
        else:
            status = "error"
        err = self._wake_error or (mic.error_message if status in ("error", "recovering") else None)
        return {
            "enabled": self._persist.wakeEnabled,
            "status": status,
            "phrase": m.phrase,
            "label": m.label,
            "modelId": self._persist.modelId,
            "engine": "openwakeword",
            "engineVersion": "0.6.0",
            "sensitivity": self._persist.sensitivity,
            "threshold": sensitivity_to_threshold(self._persist.sensitivity),
            "cooldownMs": self._persist.cooldownMs,
            "consecutive": self._persist.consecutive,
            "lastTriggeredAt": self._last_triggered_at,
            "license": m.license,
            "error": err,
            "availableModels": [{"id": k, "label": v.label, "phrase": v.phrase} for k, v in self._manifest.wake_models.items()],
        }

    def snapshot(self) -> dict[str, Any]:
        return {
            "service": {
                "status": "ready" if self._started else "starting",
                "version": __version__,
                "protocol": PROTOCOL_VERSION,
                "pid": os.getpid(),
                "uptimeMs": int((self._clock() - self._t0) * 1000),
            },
            "mic": self._mic.status.to_json() | {"muted": self._router.muted, "test": self._mic_test},
            "wake": self._wake_json(),
            "route": self._route_json(),
            "capabilities": {
                "wakeWord": True,
                "micTest": True,
                "voicePreview": False,  # playback is owned by the renderer
                "deviceSelection": True,
                "levels": True,
                "spectrum": False,
            },
            "audio": {
                "sampleRate": SAMPLE_RATE,
                "channels": CHANNELS,
                "encoding": ENCODING,
                "frameMs": FRAME_MS,
                "frameSamples": FRAME_SAMPLES,
                "lookbackMs": self._lookback_ms,
            },
        }

    def _route_json(self) -> dict[str, Any]:
        return {"state": self._router.route.value, "captureId": self._router.capture_id, "source": self._router.source}

    def _emit_route(self, **extra: Any) -> None:
        self._emit("route", **self._route_json(), **extra)

    def _emit_wake_status(self) -> None:
        self._emit("wake.status", **self._wake_json())

    # ---------------- microphone ----------------
    def _mic_wanted(self) -> bool:
        if self._closed:  # after shutdown nothing may reopen the microphone (a late client disconnect would otherwise)
            return False
        if not self._router.is_idle:
            return not self._router.muted
        return self._persist.wakeEnabled or self._mic_test

    async def _sync_mic(self, *, raise_errors: bool = False) -> None:
        """Make the microphone's open/closed state match what is currently needed."""
        try:
            if self._mic_wanted():
                if not self._mic.is_open and not self._mic.wants_recovery:
                    await self._mic.start()
            elif self._mic.status.state != MicState.CLOSED:
                await self._mic.stop()
        except MicOpenError as e:
            log.warning("microphone unavailable: %s", e.message)
            if raise_errors:
                raise CommandError(E_MIC_UNAVAILABLE, e.message) from e
        finally:
            self._emit_wake_status()

    def _on_mic_status(self, status: MicStatus) -> None:
        self._emit("mic.status", **(status.to_json() | {"muted": self._router.muted, "test": self._mic_test}))
        self._emit_wake_status()

    def _on_mic_lost(self, reason: str) -> None:
        if not self._router.is_idle:
            self._spawn(self._end("mic-lost"))

    def _on_frame(self, pcm: np.ndarray) -> None:
        now = self._clock()
        self._router.on_frame(pcm, max(0, int((now - self._t0) * 1000) - FRAME_MS))
        if self._levels_hz:
            f = pcm.astype(np.float32) / 32768.0
            s, p, n = self._level_acc
            self._level_acc = (s + float(np.dot(f, f)), max(p, float(np.abs(f).max())), n + f.size)
            if now - self._level_last >= 1.0 / self._levels_hz:
                s, p, n = self._level_acc
                self._emit("level", rms=round(float(np.sqrt(s / max(n, 1))), 4), peak=round(p, 4))
                self._level_acc, self._level_last = (0.0, 0.0, 0), now

    # ---------------- wake detector ----------------
    async def _ensure_detector(self) -> None:
        model_id = self._persist.modelId or self._manifest.default_model
        if self._detector_model == model_id and not isinstance(self._detector, _NullDetector):
            return
        self._wake_loading = True
        self._emit_wake_status()
        cfg = WakeConfig(
            model_id=model_id,
            threshold=sensitivity_to_threshold(self._persist.sensitivity),
            consecutive=self._persist.consecutive,
            cooldown_s=self._persist.cooldownMs / 1000,
        )
        try:
            detector = await asyncio.get_running_loop().run_in_executor(None, self._factory, self._manifest, cfg)
        except Exception as e:  # missing or tampered model, onnxruntime problem
            self._wake_error = f"wake word model failed to load: {e}"
            log.error(self._wake_error)
            raise CommandError(E_WAKE_UNAVAILABLE, self._wake_error) from e
        finally:
            self._wake_loading = False
        self._wake_error = None
        self._detector, self._detector_model = detector, model_id
        self._router.set_detector(detector)
        self._emit_wake_status()

    def _on_wake(self, det: Detection) -> None:
        if not self._client:
            log.info("wake word heard but no renderer is connected; ignoring")
            self._emit("notice", code="wake-ignored-no-client", message="Wake word detected but no ULTRON window is connected.")
            return
        capture_id = self._router.activate("wake")
        self._last_triggered_at = self._epoch_ms()
        held = self._router.hold_frames
        self._emit(
            "wake",
            phrase=self._manifest.wake_models[det.model_id].phrase,
            label=det.label,
            modelId=det.model_id,
            engine="openwakeword",
            score=round(det.score, 4),
            at=self._last_triggered_at,
            captureId=capture_id,
            lookbackFrames=held,
        )
        self._emit_route(reason="wake")
        self._arm_activation_timer(capture_id)
        self._emit_wake_status()

    # ---------------- timers ----------------
    def _arm_activation_timer(self, capture_id: int) -> None:
        loop = asyncio.get_running_loop()

        def fire() -> None:
            log.debug("activation timer fired (capture %s, route %s)", capture_id, self._router.route.value)
            if self._router.route == Route.ACTIVATING and self._router.capture_id == capture_id:
                self._spawn(self._end("activation-timeout"))

        self._activation_handle = loop.call_later(self._activation_timeout_s, fire)
        self._max_handle = loop.call_later(self._max_session_s, lambda: self._spawn(self._end_if("max-duration", capture_id)))

    def _cancel_timers(self) -> None:
        for h in (self._activation_handle, self._max_handle):
            if h is not None:
                h.cancel()
        self._activation_handle = self._max_handle = None

    async def _end_if(self, reason: str, capture_id: int) -> None:
        if self._router.capture_id == capture_id:
            await self._end(reason)

    # ---------------- session end ----------------
    async def _end(self, reason: str) -> bool:
        if self._router.is_idle:
            return False
        assert reason in SERVICE_END_REASONS or reason in ("user", "idle", "no-speech", "farewell", "error", "superseded")
        stats = self._router.end()
        self._cancel_timers()
        self._emit(
            "session.ended",
            captureId=stats.capture_id,
            reason=reason,
            source=stats.source,
            framesSent=stats.frames_sent,
            droppedWhileHolding=stats.frames_dropped_while_holding,
            at=self._epoch_ms(),
        )
        self._emit_route(reason=reason)
        await self._sync_mic()  # re-opens the mic for standby if mute had released it, or releases it if no longer needed
        return True

    # ---------------- commands ----------------
    async def handle(self, cmd: Any) -> dict[str, Any]:
        if isinstance(cmd, Ping):
            return {"serverTimeMs": self._epoch_ms()}
        if isinstance(cmd, StateGet):
            return {"state": self.snapshot()}
        if isinstance(cmd, WakeEnable):
            return await self._wake_enable()
        if isinstance(cmd, WakeDisable):
            return await self._wake_disable()
        if isinstance(cmd, WakeConfigure):
            return await self._wake_configure(cmd)
        if isinstance(cmd, SessionStart):
            return await self._session_start(cmd)
        if isinstance(cmd, CaptureBegin):
            return self._capture_begin(cmd)
        if isinstance(cmd, SessionEnd):
            return {"changed": await self._end(cmd.reason)}
        if isinstance(cmd, SessionMute):
            return await self._session_mute(cmd)
        if isinstance(cmd, MicTestStart):
            self._mic_test = True
            await self._sync_mic(raise_errors=True)
            return {"mic": self._mic.status.to_json()}
        if isinstance(cmd, MicTestStop):
            self._mic_test = False
            await self._sync_mic()
            return {"mic": self._mic.status.to_json()}
        if isinstance(cmd, MicRetry):
            await self._sync_mic(raise_errors=True)
            return {"mic": self._mic.status.to_json()}
        if isinstance(cmd, DevicesList):
            devices = await asyncio.get_running_loop().run_in_executor(None, self._mic.list_devices)
            return {"devices": [d.to_json() for d in devices], "selected": self._persist.deviceId}
        if isinstance(cmd, DeviceSelect):
            return await self._device_select(cmd)
        if isinstance(cmd, LevelsSubscribe):
            self._levels_hz = cmd.hz if cmd.enabled else 0
            self._level_acc, self._level_last = (0.0, 0.0, 0), 0.0
            return {"enabled": cmd.enabled, "hz": self._levels_hz}
        if isinstance(cmd, Shutdown):
            self.shutdown_requested.set()
            return {}
        raise CommandError("unknown_command", "unsupported command")  # unreachable: validated upstream

    def _save(self, **changes: Any) -> None:
        self._persist = self._persist.model_copy(update=changes)
        try:
            self._store.save(self._persist)
        except OSError as e:
            log.warning("could not save state: %s", e)

    async def _wake_enable(self) -> dict[str, Any]:
        changed = not self._persist.wakeEnabled
        self._save(wakeEnabled=True)
        try:
            await self._ensure_detector()
        except CommandError:
            self._emit_wake_status()
            raise
        self._router.set_standby(True)
        await self._sync_mic(raise_errors=True)
        return {"changed": changed, "wake": self._wake_json()}

    async def _wake_disable(self) -> dict[str, Any]:
        changed = self._persist.wakeEnabled
        self._save(wakeEnabled=False)
        self._router.set_standby(False)
        await self._sync_mic()
        return {"changed": changed, "wake": self._wake_json()}

    async def _wake_configure(self, c: WakeConfigure) -> dict[str, Any]:
        updates: dict[str, Any] = {}
        if c.modelId is not None:
            if c.modelId not in self._manifest.wake_models:
                raise CommandError(E_NOT_FOUND, f"unknown wake model: {c.modelId}")
            updates["modelId"] = c.modelId
        for field, value in (("sensitivity", c.sensitivity), ("cooldownMs", c.cooldownMs), ("consecutive", c.consecutive)):
            if value is not None:
                updates[field] = value
        if updates:
            self._save(**updates)
        if hasattr(self._detector, "set_threshold"):
            self._detector.set_threshold(sensitivity_to_threshold(self._persist.sensitivity))
            self._detector.set_cooldown(self._persist.cooldownMs / 1000)
        if "modelId" in updates and self._persist.wakeEnabled:
            self._detector_model = None
            await self._ensure_detector()
        self._emit_wake_status()
        return {"wake": self._wake_json()}

    async def _session_start(self, cmd: SessionStart) -> dict[str, Any]:
        if not self._client:
            raise CommandError(E_NO_CLIENT, "no client attached")
        if not self._router.is_idle:
            raise CommandError(E_INVALID_STATE, f"a session is already {self._router.route.value}")
        self._mic_test = False
        try:
            if not self._mic.is_open:
                await self._mic.start()
        except MicOpenError as e:
            raise CommandError(E_MIC_UNAVAILABLE, e.message) from e
        if not self._router.is_idle:  # another command raced us while the mic was opening
            raise CommandError(E_INVALID_STATE, "a session started meanwhile")
        capture_id = self._router.activate("manual")
        self._arm_activation_timer(capture_id)
        flushed = 0
        if cmd.autoBegin:
            flushed = self._router.begin_streaming(capture_id)
            self._after_begin(capture_id)
        self._emit_route(reason="manual")
        self._emit_wake_status()
        return {"captureId": capture_id, "state": self._router.route.value, "flushedFrames": flushed}

    def _after_begin(self, capture_id: int) -> None:
        if self._activation_handle is not None:
            self._activation_handle.cancel()
            self._activation_handle = None
        self._emit("capture.started", captureId=capture_id, source=self._router.source)

    def _capture_begin(self, cmd: CaptureBegin) -> dict[str, Any]:
        try:
            flushed = self._router.begin_streaming(cmd.captureId)
        except RouterError as e:
            raise CommandError(E_INVALID_STATE, str(e)) from e
        self._after_begin(cmd.captureId)
        self._emit_route(reason="capture-begin")
        self._emit_wake_status()
        return {"captureId": cmd.captureId, "flushedFrames": flushed}

    async def _session_mute(self, cmd: SessionMute) -> dict[str, Any]:
        if self._router.is_idle:
            raise CommandError(E_INVALID_STATE, "no session to mute")
        self._router.set_muted(cmd.muted)
        await self._sync_mic(raise_errors=True)  # mute really releases the device; unmute reopens it
        self._emit("mic.status", **(self._mic.status.to_json() | {"muted": cmd.muted, "test": self._mic_test}))
        return {"muted": cmd.muted}

    async def _device_select(self, cmd: DeviceSelect) -> dict[str, Any]:
        if not self._router.is_idle:
            raise CommandError(E_INVALID_STATE, "cannot change the microphone during a session")
        if cmd.deviceId is not None:
            devices = await asyncio.get_running_loop().run_in_executor(None, self._mic.list_devices)
            if cmd.deviceId not in {d.id for d in devices}:
                raise CommandError(E_NOT_FOUND, f"no input device with id {cmd.deviceId}")
        self._save(deviceId=cmd.deviceId)
        self._mic.set_device(cmd.deviceId)
        if self._mic.status.state != MicState.CLOSED:
            await self._mic.stop()
            await self._sync_mic(raise_errors=True)
        return {"selected": cmd.deviceId}
