"""Detector logic with a FAKE scoring model (no openWakeWord, no audio device)."""

import numpy as np
import pytest

from ultron_voice.manifest import Manifest
from ultron_voice.wakeword import (
    FRAME_SAMPLES,
    ScoringModel,
    WakeConfig,
    WakeWordDetector,
    sensitivity_to_threshold,
)


class FakeModel(ScoringModel):
    def __init__(self, scores: list[float]) -> None:
        self.scores = list(scores)
        self.frames_seen = 0
        self.resets = 0

    def predict(self, frame: np.ndarray) -> float:
        assert frame.shape == (FRAME_SAMPLES,) and frame.dtype == np.int16
        self.frames_seen += 1
        return self.scores.pop(0) if self.scores else 0.0

    def reset(self) -> None:
        self.resets += 1


class Clock:
    def __init__(self) -> None:
        self.t = 100.0

    def __call__(self) -> float:
        return self.t


def make(manifest: Manifest, scores: list[float], **cfg) -> tuple[WakeWordDetector, FakeModel, Clock]:
    model = FakeModel(scores)
    clock = Clock()
    config = WakeConfig(model_id="hey_jarvis", **cfg)
    return WakeWordDetector(manifest, config, clock=clock, model_factory=lambda *_: model), model, clock


def frames(n: int) -> np.ndarray:
    return np.zeros(FRAME_SAMPLES * n, dtype=np.int16)


def test_fires_after_consecutive_frames_above_threshold(manifest: Manifest) -> None:
    det, _, _ = make(manifest, [0.1, 0.9, 0.9], threshold=0.5, consecutive=2)
    hits = det.process(frames(3))
    assert len(hits) == 1
    assert hits[0].model_id == "hey_jarvis" and hits[0].label == "Hey Jarvis" and hits[0].score == 0.9


def test_single_spike_does_not_fire(manifest: Manifest) -> None:
    det, _, _ = make(manifest, [0.9, 0.1, 0.9, 0.1, 0.9, 0.1], threshold=0.5, consecutive=2)
    assert det.process(frames(6)) == []


def test_threshold_is_inclusive_and_configurable(manifest: Manifest) -> None:
    det, _, _ = make(manifest, [0.7, 0.7], threshold=0.7, consecutive=2)
    assert len(det.process(frames(2))) == 1
    det, _, _ = make(manifest, [0.6, 0.6], threshold=0.7, consecutive=2)
    assert det.process(frames(2)) == []


def test_cooldown_blocks_repeat_then_allows(manifest: Manifest) -> None:
    det, _, clock = make(manifest, [0.9] * 8, threshold=0.5, consecutive=1, cooldown_s=2.5)
    assert len(det.process(frames(1))) == 1
    clock.t += 1.0
    assert det.process(frames(3)) == []  # still inside the cooldown
    clock.t += 2.0
    assert len(det.process(frames(1))) == 1


def test_block_for_suppresses_detections_after_a_session(manifest: Manifest) -> None:
    det, _, clock = make(manifest, [0.9] * 20, threshold=0.5, consecutive=1, cooldown_s=1.0)
    det.block_for(3.0)
    assert det.process(frames(2)) == []
    clock.t += 3.1
    assert len(det.process(frames(1))) == 1


def test_streak_is_not_lost_across_calls_or_odd_chunk_sizes(manifest: Manifest) -> None:
    det, model, _ = make(manifest, [0.9, 0.9], threshold=0.5, consecutive=2)
    audio = frames(2)
    hits = []
    for start in range(0, audio.size, 700):  # chunks that never align with 1280
        hits += det.process(audio[start : start + 700])
    assert model.frames_seen == 2
    assert len(hits) == 1


def test_partial_frame_is_buffered_not_dropped(manifest: Manifest) -> None:
    det, model, _ = make(manifest, [], consecutive=1)
    det.process(np.zeros(FRAME_SAMPLES - 1, dtype=np.int16))
    assert model.frames_seen == 0
    det.process(np.zeros(1, dtype=np.int16))
    assert model.frames_seen == 1


def test_reset_clears_buffer_and_streak(manifest: Manifest) -> None:
    det, model, _ = make(manifest, [0.9, 0.9, 0.9], threshold=0.5, consecutive=2)
    det.process(frames(1))
    det.reset()
    assert model.resets == 1
    assert det.process(frames(1)) == []  # streak restarted: one frame is not enough


@pytest.mark.parametrize(
    "bad",
    [np.zeros(10, dtype=np.float32), np.zeros((2, 10), dtype=np.int16), [0, 1, 2], np.zeros(10, dtype=np.int32)],
)
def test_rejects_wrong_audio_shape_or_dtype(manifest: Manifest, bad) -> None:
    det, _, _ = make(manifest, [])
    with pytest.raises(ValueError):
        det.process(bad)


def test_set_threshold_applies_without_reloading(manifest: Manifest) -> None:
    det, _, _ = make(manifest, [0.6, 0.6], threshold=0.9, consecutive=2)
    det.set_threshold(0.5)
    assert len(det.process(frames(2))) == 1


def test_default_config_comes_from_the_manifest(manifest: Manifest) -> None:
    det = WakeWordDetector(manifest, model_factory=lambda *_: FakeModel([]))
    assert det.config.model_id == "hey_jarvis" and det.config.threshold == 0.5


def test_unknown_model_id_is_refused_before_loading(manifest: Manifest) -> None:
    def boom(*_):
        raise AssertionError("must not load")

    with pytest.raises(KeyError):
        WakeWordDetector(manifest, WakeConfig(model_id="hey_ultron"), model_factory=boom)


@pytest.mark.parametrize(
    "kwargs", [{"threshold": 0}, {"threshold": 1.1}, {"consecutive": 0}, {"cooldown_s": -1}, {"vad_threshold": 2}]
)
def test_invalid_config_is_rejected(kwargs) -> None:
    with pytest.raises(ValueError):
        WakeConfig(model_id="hey_jarvis", **kwargs)


def test_sensitivity_mapping() -> None:
    assert sensitivity_to_threshold(0.5) == 0.5
    assert sensitivity_to_threshold(0) == 0.9
    assert sensitivity_to_threshold(1) == 0.1
    assert sensitivity_to_threshold(-5) == 0.9 and sensitivity_to_threshold(9) == 0.1
