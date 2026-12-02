"""Persisted service settings. The service, not the UI, is the authority on whether the wake word is enabled."""

from __future__ import annotations

import json
import logging
import os
from pathlib import Path

from pydantic import BaseModel, ConfigDict, Field, ValidationError

log = logging.getLogger("ultron.voice.state")


class PersistedState(BaseModel):
    model_config = ConfigDict(extra="ignore")
    wakeEnabled: bool = False  # off until the user turns it on (always-on microphone needs consent)
    modelId: str | None = Field(default=None, max_length=64)
    sensitivity: float = Field(default=0.5, ge=0.0, le=1.0)
    cooldownMs: int = Field(default=2500, ge=0, le=60_000)
    consecutive: int = Field(default=2, ge=1, le=10)
    deviceId: int | None = Field(default=None, ge=0)


def default_state_dir() -> Path:
    base = os.environ.get("LOCALAPPDATA") or str(Path.home())
    return Path(base) / "ULTRON" / "voice-service"


class StateStore:
    def __init__(self, directory: Path | str) -> None:
        self._dir = Path(directory)
        self._path = self._dir / "state.json"

    @property
    def path(self) -> Path:
        return self._path

    def load(self) -> PersistedState:
        try:
            raw = self._path.read_text(encoding="utf-8")
        except FileNotFoundError:
            return PersistedState()
        except OSError as e:
            log.warning("could not read %s: %s", self._path, e)
            return PersistedState()
        try:
            return PersistedState.model_validate(json.loads(raw))
        except (ValueError, ValidationError):
            backup = self._path.with_suffix(".corrupt.json")
            try:
                self._path.replace(backup)
            except OSError:
                pass
            log.warning("state file was invalid; reset to defaults (kept as %s)", backup.name)
            return PersistedState()

    def save(self, state: PersistedState) -> None:
        self._dir.mkdir(parents=True, exist_ok=True)
        tmp = self._path.with_suffix(".tmp")
        tmp.write_text(state.model_dump_json(indent=2), encoding="utf-8")
        tmp.replace(self._path)  # atomic on the same volume
