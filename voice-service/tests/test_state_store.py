from pathlib import Path

from ultron_voice.state_store import PersistedState, StateStore


def test_defaults_are_conservative(tmp_path: Path) -> None:
    s = StateStore(tmp_path).load()
    assert s.wakeEnabled is False  # an always-on microphone is opt-in
    assert (s.sensitivity, s.cooldownMs, s.consecutive, s.deviceId) == (0.5, 2500, 2, None)


def test_roundtrip_and_atomic_file(tmp_path: Path) -> None:
    store = StateStore(tmp_path / "nested")
    store.save(PersistedState(wakeEnabled=True, sensitivity=0.8, deviceId=2, modelId="hey_jarvis"))
    assert store.load() == PersistedState(wakeEnabled=True, sensitivity=0.8, deviceId=2, modelId="hey_jarvis")
    assert not list((tmp_path / "nested").glob("*.tmp"))


def test_corrupt_file_resets_to_defaults_and_keeps_a_copy(tmp_path: Path) -> None:
    (tmp_path / "state.json").write_text("{not json", encoding="utf-8")
    store = StateStore(tmp_path)
    assert store.load() == PersistedState()
    assert (tmp_path / "state.corrupt.json").exists()


def test_out_of_range_values_are_not_trusted(tmp_path: Path) -> None:
    (tmp_path / "state.json").write_text('{"wakeEnabled": true, "sensitivity": 9}', encoding="utf-8")
    assert StateStore(tmp_path).load() == PersistedState()  # invalid file is discarded as a whole


def test_unknown_keys_are_ignored(tmp_path: Path) -> None:
    (tmp_path / "state.json").write_text('{"wakeEnabled": true, "futureThing": 1}', encoding="utf-8")
    assert StateStore(tmp_path).load().wakeEnabled is True
