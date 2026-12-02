"""Model manifest: which files exist, their pinned hashes, and which wake models are selectable.

Wake models are replaceable through configuration only: add an entry to ``wakeModels`` and put the file next to the manifest.
"""

from __future__ import annotations

import hashlib
import json
from pathlib import Path

from pydantic import BaseModel, ConfigDict, Field, field_validator

DEFAULT_MANIFEST = Path(__file__).resolve().parent.parent.parent / "models" / "manifest.json"


class ModelIntegrityError(Exception):
    """A model file is missing, the wrong size, or does not match its pinned SHA-256."""


class FileEntry(BaseModel):
    model_config = ConfigDict(extra="forbid")
    url: str
    size: int = Field(gt=0)
    sha256: str | None = Field(default=None, pattern=r"^[0-9a-f]{64}$")


class WakeModelEntry(BaseModel):
    model_config = ConfigDict(extra="forbid")
    label: str
    phrase: str
    file: str
    threshold: float = Field(default=0.5, ge=0.0, le=1.0)
    license: str = ""


class Source(BaseModel):
    model_config = ConfigDict(extra="allow")
    repository: str
    release: str


class Manifest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    schema_version: int = Field(alias="schema")
    source: Source
    files: dict[str, FileEntry]
    features: dict[str, str]
    default_model: str = Field(alias="defaultModel")
    wake_models: dict[str, WakeModelEntry] = Field(alias="wakeModels")
    # Not part of the file: where the model files live.
    directory: Path = Field(default=DEFAULT_MANIFEST.parent, exclude=True)

    @field_validator("files")
    @classmethod
    def _plain_names(cls, v: dict[str, FileEntry]) -> dict[str, FileEntry]:
        for name in v:
            if Path(name).name != name or name in ("", ".", ".."):
                raise ValueError(f"file name must not contain a path: {name!r}")
        return v

    def model_post_init(self, _ctx: object) -> None:
        for key in (self.default_model,):
            if key not in self.wake_models:
                raise ValueError(f"defaultModel {key!r} is not in wakeModels")
        for model_id, entry in self.wake_models.items():
            if entry.file not in self.files:
                raise ValueError(f"wake model {model_id!r} refers to {entry.file!r}, which is not in files")
        for role, name in self.features.items():
            if name not in self.files:
                raise ValueError(f"feature {role!r} refers to {name!r}, which is not in files")

    @classmethod
    def load(cls, path: Path | str = DEFAULT_MANIFEST) -> "Manifest":
        p = Path(path)
        data = json.loads(p.read_text(encoding="utf-8"))
        m = cls.model_validate(data)
        m.directory = p.parent
        return m

    def path_of(self, file_name: str) -> Path:
        if file_name not in self.files:
            raise KeyError(file_name)
        return self.directory / file_name

    def wake_model_path(self, model_id: str) -> Path:
        try:
            return self.path_of(self.wake_models[model_id].file)
        except KeyError:
            raise KeyError(f"unknown wake model id: {model_id!r}") from None

    def verify(self, names: list[str] | None = None) -> None:
        """Raise ModelIntegrityError unless every (or the listed) file exists, has the expected size and the pinned hash."""
        for name in names or list(self.files):
            entry = self.files[name]
            path = self.path_of(name)
            if not path.is_file():
                raise ModelIntegrityError(f"{name}: file not found at {path}. Run scripts/fetch_models.py.")
            size = path.stat().st_size
            if size != entry.size:
                raise ModelIntegrityError(f"{name}: size {size} != expected {entry.size}")
            if entry.sha256 is None:
                raise ModelIntegrityError(f"{name}: no pinned SHA-256 in the manifest. Run scripts/fetch_models.py --pin.")
            h = hashlib.sha256()
            with path.open("rb") as f:
                for chunk in iter(lambda: f.read(1 << 20), b""):
                    h.update(chunk)
            if h.hexdigest() != entry.sha256:
                raise ModelIntegrityError(f"{name}: SHA-256 mismatch (file modified or corrupted)")
