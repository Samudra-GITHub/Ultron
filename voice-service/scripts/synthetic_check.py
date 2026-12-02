"""Informational check: run WAV files through the real wake model and print scores.

NOT a hardware test and NOT a pass/fail gate. Text-to-speech is not a person speaking into a microphone, so a miss here proves
little and a hit proves little. Real-microphone checks belong to Phase G.

  python scripts/synthetic_check.py clip1.wav clip2.wav ...        (16 kHz mono 16-bit PCM WAV)
"""

from __future__ import annotations

import sys
import wave
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "src"))

from ultron_voice.manifest import Manifest  # noqa: E402
from ultron_voice.wakeword import FRAME_SAMPLES, SAMPLE_RATE, OpenWakeWordModel, WakeConfig  # noqa: E402


def read_wav(path: Path) -> np.ndarray:
    with wave.open(str(path), "rb") as w:
        if (w.getframerate(), w.getnchannels(), w.getsampwidth()) != (SAMPLE_RATE, 1, 2):
            raise SystemExit(f"{path}: need 16 kHz mono 16-bit PCM, got {w.getframerate()} Hz, {w.getnchannels()} ch, {8 * w.getsampwidth()} bit")
        return np.frombuffer(w.readframes(w.getnframes()), dtype=np.int16)


def main(paths: list[str]) -> int:
    manifest = Manifest.load()
    for p in paths:
        audio = read_wav(Path(p))
        model = OpenWakeWordModel(manifest, WakeConfig(model_id="hey_jarvis"))  # fresh, primed state for every clip
        n = audio.size // FRAME_SAMPLES
        scores = np.array([model.predict(audio[i * FRAME_SAMPLES : (i + 1) * FRAME_SAMPLES]) for i in range(n)])
        above = int((scores >= 0.5).sum())
        print(f"{Path(p).name:34s} {audio.size / SAMPLE_RATE:5.1f}s  peak={scores.max():.3f}  frames>=0.5: {above}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]) if len(sys.argv) > 1 else sys.exit(__doc__))
