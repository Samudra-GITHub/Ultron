"""REAL openWakeWord model + ONNX Runtime on this machine, fed SYNTHETIC audio (silence, noise, tones).

These prove the pinned files load and run on Windows with the documented frame size, and that non-speech does not trigger.
They do NOT prove that anyone saying "Hey Jarvis" is detected: that needs a real microphone (Phase G).
"""

import shutil
import time

import numpy as np
import pytest

from ultron_voice.manifest import DEFAULT_MANIFEST, Manifest, ModelIntegrityError
from ultron_voice.wakeword import FRAME_SAMPLES, SAMPLE_RATE, OpenWakeWordModel, WakeConfig, WakeWordDetector

pytestmark = pytest.mark.model


@pytest.fixture(scope="module")
def detector(real_models: Manifest) -> WakeWordDetector:
    return WakeWordDetector(real_models, WakeConfig(model_id="hey_jarvis", threshold=0.5, consecutive=2))


def seconds(n: float, kind: str, seed: int = 0) -> np.ndarray:
    count = int(n * SAMPLE_RATE)
    rng = np.random.default_rng(seed)
    if kind == "silence":
        return np.zeros(count, dtype=np.int16)
    if kind == "noise":
        return rng.normal(0, 3000, count).clip(-32768, 32767).astype(np.int16)
    if kind == "tone":
        t = np.arange(count) / SAMPLE_RATE
        return (8000 * np.sin(2 * np.pi * 440 * t)).astype(np.int16)
    raise ValueError(kind)


def test_model_loads_from_pinned_files_with_onnx(real_models: Manifest) -> None:
    m = OpenWakeWordModel(real_models, WakeConfig(model_id="hey_jarvis"))
    score = m.predict(np.zeros(FRAME_SAMPLES, dtype=np.int16))
    assert 0.0 <= score <= 1.0


def test_tampered_model_is_refused_before_loading(real_models: Manifest, tmp_path) -> None:
    d = tmp_path / "m"
    d.mkdir()
    for p in DEFAULT_MANIFEST.parent.iterdir():
        if p.suffix in (".onnx", ".json"):
            shutil.copy(p, d / p.name)
    (d / "hey_jarvis_v0.1.onnx").write_bytes(b"\0" * real_models.files["hey_jarvis_v0.1.onnx"].size)
    with pytest.raises(ModelIntegrityError):
        OpenWakeWordModel(Manifest.load(d / "manifest.json"), WakeConfig(model_id="hey_jarvis"))


@pytest.mark.parametrize("kind", ["silence", "noise", "tone"])
@pytest.mark.parametrize("seed", [0, 1, 2])
def test_non_speech_never_triggers(detector: WakeWordDetector, kind: str, seed: int) -> None:
    detector.reset(keep_cooldown=False)
    peak = 0.0
    hits = []
    audio = seconds(20, kind, seed=seed)
    for i in range(0, audio.size, 1600):  # 100 ms chunks, like a real input callback
        hits += detector.process(audio[i : i + 1600])
        peak = max(peak, detector.last_score)
    assert hits == []
    assert peak < 0.2, f"{kind}: peak score {peak}"


def test_startup_state_is_deterministic_despite_the_librarys_random_init(real_models: Manifest) -> None:
    """Without priming, two fresh models differed by ~0.1 on identical audio because openWakeWord seeds its buffer with random noise."""
    audio = seconds(6, "noise", seed=3)

    def run(np_seed: int) -> np.ndarray:
        np.random.seed(np_seed)
        m = OpenWakeWordModel(real_models, WakeConfig(model_id="hey_jarvis"))
        return np.array([m.predict(audio[i : i + FRAME_SAMPLES]) for i in range(0, audio.size - FRAME_SAMPLES + 1, FRAME_SAMPLES)])

    a, b = run(1), run(999)
    assert np.abs(a - b).max() == 0.0
    assert a.max() < 0.2


def test_reset_restores_the_primed_state(real_models: Manifest) -> None:
    audio = seconds(4, "noise", seed=4)
    m = OpenWakeWordModel(real_models, WakeConfig(model_id="hey_jarvis"))
    first = [m.predict(audio[i : i + FRAME_SAMPLES]) for i in range(0, audio.size - FRAME_SAMPLES + 1, FRAME_SAMPLES)]
    np.random.seed(7)
    m.reset()
    second = [m.predict(audio[i : i + FRAME_SAMPLES]) for i in range(0, audio.size - FRAME_SAMPLES + 1, FRAME_SAMPLES)]
    assert np.allclose(first, second, atol=1e-6)


def test_chunking_does_not_change_scores(real_models: Manifest) -> None:
    audio = seconds(6, "noise", seed=3)
    a = OpenWakeWordModel(real_models, WakeConfig(model_id="hey_jarvis"))
    b = OpenWakeWordModel(real_models, WakeConfig(model_id="hey_jarvis"))
    whole = [a.predict(audio[i : i + FRAME_SAMPLES]) for i in range(0, audio.size - FRAME_SAMPLES + 1, FRAME_SAMPLES)]
    det = WakeWordDetector(real_models, WakeConfig(model_id="hey_jarvis"), model_factory=lambda *_: b)
    seen: list[float] = []
    orig = b.predict

    def spy(frame: np.ndarray) -> float:
        seen.append(orig(frame))
        return seen[-1]

    b.predict = spy  # type: ignore[method-assign]
    for i in range(0, audio.size, 777):
        det.process(audio[i : i + 777])
    assert len(seen) == len(whole)
    assert np.allclose(whole, seen, atol=1e-6)


def test_inference_is_fast_enough_for_realtime(detector: WakeWordDetector) -> None:
    audio = seconds(10, "noise", seed=5)
    detector.reset(keep_cooldown=False)
    t0 = time.perf_counter()
    detector.process(audio)
    elapsed = time.perf_counter() - t0
    assert elapsed < 5.0, f"10 s of audio took {elapsed:.2f} s"  # asserts real-time capability, not speed records


def test_vad_gate_loads_from_pinned_silero_file(real_models: Manifest) -> None:
    det = WakeWordDetector(real_models, WakeConfig(model_id="hey_jarvis", vad_threshold=0.5))
    det.process(seconds(2, "noise", seed=1))
    assert 0.0 <= det.last_score <= 1.0
