"""Manifest parsing and integrity checks. No audio, no model inference."""

import json
import shutil
from pathlib import Path

import pytest
from pydantic import ValidationError

from ultron_voice.manifest import DEFAULT_MANIFEST, Manifest, ModelIntegrityError


def test_default_manifest_is_valid_and_names_the_documented_model(manifest: Manifest) -> None:
    assert manifest.default_model == "hey_jarvis"
    entry = manifest.wake_models["hey_jarvis"]
    assert entry.file == "hey_jarvis_v0.1.onnx"
    assert entry.threshold == 0.5
    assert "non-commercial" in entry.license.lower()
    assert set(manifest.features) == {"melspectrogram", "embedding", "vad"}
    assert manifest.source.release == "v0.5.1"
    # sizes are the ones GitHub reports for the v0.5.1 release assets
    assert {n: f.size for n, f in manifest.files.items()} == {
        "hey_jarvis_v0.1.onnx": 1271370,
        "embedding_model.onnx": 1326578,
        "melspectrogram.onnx": 1087958,
        "silero_vad.onnx": 1807522,
    }


def test_every_download_url_is_the_official_release(manifest: Manifest) -> None:
    for name, f in manifest.files.items():
        assert f.url == f"https://github.com/dscripka/openWakeWord/releases/download/v0.5.1/{name}"


def test_all_hashes_are_pinned(manifest: Manifest) -> None:
    assert all(f.sha256 for f in manifest.files.values())


def _copy_models(tmp_path: Path) -> Path:
    d = tmp_path / "models"
    d.mkdir()
    for p in DEFAULT_MANIFEST.parent.iterdir():
        if p.suffix in (".onnx", ".json"):
            shutil.copy(p, d / p.name)
    return d


def test_verify_passes_for_the_real_files(real_models: Manifest) -> None:
    real_models.verify()


def test_verify_detects_tampering(real_models: Manifest, tmp_path: Path) -> None:
    d = _copy_models(tmp_path)
    m = Manifest.load(d / "manifest.json")
    m.verify()
    target = d / "hey_jarvis_v0.1.onnx"
    blob = bytearray(target.read_bytes())
    blob[1000] ^= 0xFF  # flip one byte, same size
    target.write_bytes(bytes(blob))
    with pytest.raises(ModelIntegrityError, match="SHA-256 mismatch"):
        m.verify()


def test_verify_detects_truncation_and_missing(real_models: Manifest, tmp_path: Path) -> None:
    d = _copy_models(tmp_path)
    m = Manifest.load(d / "manifest.json")
    (d / "embedding_model.onnx").write_bytes(b"<html>404</html>")  # what an unchecked download could have saved
    with pytest.raises(ModelIntegrityError, match="size"):
        m.verify(["embedding_model.onnx"])
    (d / "melspectrogram.onnx").unlink()
    with pytest.raises(ModelIntegrityError, match="not found"):
        m.verify(["melspectrogram.onnx"])


def test_unpinned_hash_is_refused(tmp_path: Path) -> None:
    data = json.loads(DEFAULT_MANIFEST.read_text(encoding="utf-8"))
    data["files"]["hey_jarvis_v0.1.onnx"]["sha256"] = None
    (tmp_path / "manifest.json").write_text(json.dumps(data), encoding="utf-8")
    m = Manifest.load(tmp_path / "manifest.json")
    (tmp_path / "hey_jarvis_v0.1.onnx").write_bytes(b"x" * m.files["hey_jarvis_v0.1.onnx"].size)
    with pytest.raises(ModelIntegrityError, match="no pinned SHA-256"):
        m.verify(["hey_jarvis_v0.1.onnx"])


@pytest.mark.parametrize(
    "mutate",
    [
        lambda d: d["files"].update({"../evil.onnx": d["files"]["silero_vad.onnx"]}),  # path in file name
        lambda d: d["wakeModels"]["hey_jarvis"].update({"file": "not_listed.onnx"}),
        lambda d: d.update({"defaultModel": "nope"}),
        lambda d: d["features"].update({"vad": "missing.onnx"}),
        lambda d: d["files"]["silero_vad.onnx"].update({"sha256": "XYZ"}),
        lambda d: d["wakeModels"]["hey_jarvis"].update({"threshold": 1.5}),
        lambda d: d.update({"surprise": 1}),
    ],
)
def test_invalid_manifests_are_rejected(tmp_path: Path, mutate) -> None:
    data = json.loads(DEFAULT_MANIFEST.read_text(encoding="utf-8"))
    mutate(data)
    (tmp_path / "manifest.json").write_text(json.dumps(data), encoding="utf-8")
    with pytest.raises((ValidationError, ValueError)):
        Manifest.load(tmp_path / "manifest.json")


def test_unknown_wake_model_id(manifest: Manifest) -> None:
    with pytest.raises(KeyError, match="unknown wake model id"):
        manifest.wake_model_path("hey_ultron")
