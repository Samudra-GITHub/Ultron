import pytest

from ultron_voice.manifest import DEFAULT_MANIFEST, Manifest, ModelIntegrityError


@pytest.fixture(scope="session")
def manifest() -> Manifest:
    return Manifest.load(DEFAULT_MANIFEST)


@pytest.fixture(scope="session")
def real_models(manifest: Manifest) -> Manifest:
    """The pinned model files. Tests using this are skipped (not faked) when the files are not downloaded."""
    try:
        manifest.verify()
    except ModelIntegrityError as e:
        pytest.skip(f"pinned model files unavailable: {e}")
    return manifest
