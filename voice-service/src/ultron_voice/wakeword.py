"""Local wake-word detection with openWakeWord (ONNX Runtime, CPU). No audio leaves this process."""

from __future__ import annotations

import time
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path

import numpy as np

from .manifest import Manifest

SAMPLE_RATE = 16_000
FRAME_SAMPLES = 1280  # 80 ms, the frame size openWakeWord is designed around
#: openWakeWord fills its feature buffer with embeddings of RANDOM noise when created or reset (np.random in
#: AudioFeatures.__init__/reset). Measured here: for the first second or so, scores on loud noise reached 0.43 and differed
#: by up to 0.1 between identical runs. Feeding silence flushes that state; 2 s was enough in testing, we use 3 s.
WARMUP_SECONDS = 3.0


def sensitivity_to_threshold(sensitivity: float) -> float:
    """Map the UI's 0 (strict) .. 1 (sensitive) slider to a score threshold. 0.5 -> 0.5 (the library's documented default)."""
    s = min(1.0, max(0.0, sensitivity))
    return round(0.9 - 0.8 * s, 4)


@dataclass(frozen=True)
class WakeConfig:
    model_id: str
    threshold: float = 0.5
    #: Consecutive 80 ms frames that must score at or above the threshold before we fire (false-positive guard).
    consecutive: int = 2
    #: After a detection, ignore further ones for this long.
    cooldown_s: float = 2.5
    #: Optional Silero voice-activity gate inside openWakeWord (0 disables).
    vad_threshold: float = 0.0

    def __post_init__(self) -> None:
        if not 0.0 < self.threshold <= 1.0:
            raise ValueError("threshold must be in (0, 1]")
        if self.consecutive < 1:
            raise ValueError("consecutive must be >= 1")
        if self.cooldown_s < 0:
            raise ValueError("cooldown_s must be >= 0")
        if not 0.0 <= self.vad_threshold <= 1.0:
            raise ValueError("vad_threshold must be in [0, 1]")


@dataclass(frozen=True)
class Detection:
    model_id: str
    label: str
    score: float
    at: float  # monotonic seconds


class ScoringModel:
    """What the detector needs from openWakeWord. Tests substitute a fake."""

    def predict(self, frame: np.ndarray) -> float:  # pragma: no cover - interface
        raise NotImplementedError

    def reset(self) -> None:  # pragma: no cover - interface
        raise NotImplementedError


class OpenWakeWordModel(ScoringModel):
    """openWakeWord ``Model`` loaded from the pinned, hash-verified files in the manifest."""

    def __init__(self, manifest: Manifest, config: WakeConfig) -> None:
        # Import here so merely importing this module does not require the model files or onnxruntime.
        import openwakeword
        from openwakeword.model import Model
        from openwakeword.vad import VAD

        wake_file = manifest.wake_models[config.model_id].file
        use_vad = config.vad_threshold > 0
        need = [manifest.features["melspectrogram"], manifest.features["embedding"], wake_file]
        if use_vad:
            need.append(manifest.features["vad"])
        manifest.verify(need)  # refuse to load anything that is not exactly what we pinned

        wake_path = manifest.wake_model_path(config.model_id)
        self._key = wake_path.stem
        # inference_framework="onnx" is required on Windows; the library default (tflite) is not installed there.
        self._model = Model(
            wakeword_models=[str(wake_path)],
            inference_framework="onnx",
            melspec_model_path=str(manifest.path_of(manifest.features["melspectrogram"])),
            embedding_model_path=str(manifest.path_of(manifest.features["embedding"])),
        )
        if use_vad:
            # Model(vad_threshold=...) would load Silero from the package's resources folder, which our install does not have.
            self._model.vad_threshold = config.vad_threshold
            self._model.vad = VAD(model_path=str(manifest.path_of(manifest.features["vad"])))
        self.version = getattr(openwakeword, "__version__", "0.6.0")
        self._prime()

    def _prime(self) -> None:
        """Replace the library's random start-up state with a known one (silence). Deterministic afterwards."""
        silence = np.zeros(FRAME_SAMPLES, dtype=np.int16)
        for _ in range(int(WARMUP_SECONDS * SAMPLE_RATE / FRAME_SAMPLES)):
            self._model.predict(silence)

    def predict(self, frame: np.ndarray) -> float:
        scores = self._model.predict(frame)
        return float(scores[self._key])

    def reset(self) -> None:
        self._model.reset()  # re-randomizes the feature buffer ...
        self._prime()  # ... so prime it again


ModelFactory = Callable[[Manifest, WakeConfig], ScoringModel]


class WakeWordDetector:
    """Turns a stream of 16 kHz int16 mono audio into debounced wake detections.

    Feed any chunk size; frames are re-blocked to 1280 samples. Not thread-safe: call from one thread.
    """

    def __init__(
        self,
        manifest: Manifest,
        config: WakeConfig | None = None,
        *,
        clock: Callable[[], float] = time.monotonic,
        model_factory: ModelFactory = OpenWakeWordModel,
    ) -> None:
        self._manifest = manifest
        self._config = config or WakeConfig(
            model_id=manifest.default_model, threshold=manifest.wake_models[manifest.default_model].threshold
        )
        if self._config.model_id not in manifest.wake_models:
            raise KeyError(f"unknown wake model id: {self._config.model_id!r}")
        self._clock = clock
        self._factory = model_factory
        self._model = model_factory(manifest, self._config)
        self._pending = np.zeros(0, dtype=np.int16)
        self._streak = 0
        self._last_fire: float | None = None
        self.last_score = 0.0

    @property
    def config(self) -> WakeConfig:
        return self._config

    @property
    def label(self) -> str:
        return self._manifest.wake_models[self._config.model_id].label

    def set_threshold(self, threshold: float) -> None:
        """Change the threshold without reloading the model."""
        self._config = WakeConfig(**{**self._config.__dict__, "threshold": threshold})
        self._streak = 0

    def set_cooldown(self, seconds: float) -> None:
        self._config = WakeConfig(**{**self._config.__dict__, "cooldown_s": seconds})

    def reset(self, *, keep_cooldown: bool = True) -> None:
        """Forget buffered audio and model state (call when switching microphones or after a session)."""
        self._pending = np.zeros(0, dtype=np.int16)
        self._streak = 0
        self.last_score = 0.0
        self._model.reset()
        if not keep_cooldown:
            self._last_fire = None

    def block_for(self, seconds: float) -> None:
        """Suppress detections until ``seconds`` from now (used after a conversation ends)."""
        self._last_fire = self._clock() - self._config.cooldown_s + max(0.0, seconds)

    def process(self, pcm: np.ndarray) -> list[Detection]:
        if not isinstance(pcm, np.ndarray) or pcm.dtype != np.int16 or pcm.ndim != 1:
            raise ValueError("pcm must be a 1-D numpy int16 array (16 kHz mono)")
        out: list[Detection] = []
        data = np.concatenate((self._pending, pcm)) if self._pending.size else pcm
        n = data.size // FRAME_SAMPLES
        for i in range(n):
            frame = data[i * FRAME_SAMPLES : (i + 1) * FRAME_SAMPLES]
            score = self._model.predict(frame)
            self.last_score = score
            if score >= self._config.threshold:
                self._streak += 1
            else:
                self._streak = 0
            if self._streak >= self._config.consecutive:
                now = self._clock()
                self._streak = 0
                if self._last_fire is None or now - self._last_fire >= self._config.cooldown_s:
                    self._last_fire = now
                    out.append(Detection(self._config.model_id, self.label, score, now))
        self._pending = data[n * FRAME_SAMPLES :].copy()
        return out
