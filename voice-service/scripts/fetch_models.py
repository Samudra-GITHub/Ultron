"""Download the openWakeWord model files listed in models/manifest.json, with integrity checks.

Standard library only. Safe to run repeatedly.

  python scripts/fetch_models.py                 # download missing files, verify against pinned hashes
  python scripts/fetch_models.py --pin           # first run: record SHA-256 in the manifest
  python scripts/fetch_models.py --cross-check   # also compare with the digest GitHub reports for each release asset

Why not openwakeword.utils.download_models(): it does no size or hash check and does not raise on HTTP errors,
so an error page could be saved as a model.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
MANIFEST = ROOT / "models" / "manifest.json"
API_RELEASE = "https://api.github.com/repos/dscripka/openWakeWord/releases/tags/{tag}"
ALLOWED_HOSTS = {"github.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com"}
USER_AGENT = "ultron-voice-fetch/1"


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def http_get(url: str, *, max_bytes: int) -> bytes:
    host = urllib.parse.urlparse(url).hostname or ""
    if urllib.parse.urlparse(url).scheme != "https" or host not in ALLOWED_HOSTS | {"api.github.com"}:
        raise SystemExit(f"refusing to fetch from unexpected URL: {url}")
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, timeout=60) as resp:  # follows redirects (to GitHub's asset CDN)
        if resp.status != 200:
            raise SystemExit(f"{url}: HTTP {resp.status}")
        data = resp.read(max_bytes + 1)
    if len(data) > max_bytes:
        raise SystemExit(f"{url}: larger than expected ({max_bytes} bytes)")
    return data


def release_digests(tag: str) -> dict[str, tuple[int, str | None]]:
    raw = http_get(API_RELEASE.format(tag=tag), max_bytes=4_000_000)
    out: dict[str, tuple[int, str | None]] = {}
    for asset in json.loads(raw).get("assets", []):
        digest = asset.get("digest")
        out[asset["name"]] = (asset["size"], digest.split(":", 1)[1] if isinstance(digest, str) and digest.startswith("sha256:") else None)
    return out


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--pin", action="store_true", help="record SHA-256 for files whose hash is not pinned yet")
    ap.add_argument("--cross-check", action="store_true", help="compare size and digest with GitHub's release metadata")
    args = ap.parse_args()

    manifest = json.loads(MANIFEST.read_text(encoding="utf-8"))
    files: dict[str, dict] = manifest["files"]
    dest = MANIFEST.parent
    github = release_digests(manifest["source"]["release"]) if args.cross_check else {}
    changed = False
    failures = 0

    for name, meta in files.items():
        if Path(name).name != name:
            raise SystemExit(f"manifest file name must not contain a path: {name}")
        target = dest / name
        pinned = meta.get("sha256")
        if target.exists() and target.stat().st_size == meta["size"] and (pinned is None or sha256_file(target) == pinned):
            data_ok = True
            print(f"[have] {name}")
        else:
            print(f"[get ] {name} ({meta['size']} bytes) <- {meta['url']}")
            data = http_get(meta["url"], max_bytes=meta["size"])
            if len(data) != meta["size"]:
                print(f"  FAIL size {len(data)} != expected {meta['size']}")
                failures += 1
                continue
            digest = hashlib.sha256(data).hexdigest()
            if pinned and digest != pinned:
                print(f"  FAIL sha256 {digest} != pinned {pinned}")
                failures += 1
                continue
            part = target.with_suffix(target.suffix + ".part")
            part.write_bytes(data)
            part.replace(target)
            data_ok = True

        digest = sha256_file(target)
        if pinned is None:
            if args.pin:
                meta["sha256"] = digest
                changed = True
                print(f"  pinned sha256 {digest}")
            else:
                print(f"  NOT PINNED (sha256 {digest}); run with --pin after reviewing")
                failures += 1
        if args.cross_check and data_ok:
            gh = github.get(name)
            if gh is None:
                print("  cross-check: asset not in release metadata")
                failures += 1
            elif gh[0] != meta["size"]:
                print(f"  cross-check FAIL: GitHub size {gh[0]} != {meta['size']}")
                failures += 1
            elif gh[1] is None:
                print("  cross-check: GitHub reports no digest for this asset (size matches)")
            elif gh[1] != digest:
                print(f"  cross-check FAIL: GitHub digest {gh[1]} != local {digest}")
                failures += 1
            else:
                print("  cross-check OK: size and digest match GitHub's release metadata")

    if changed:
        MANIFEST.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
        print("manifest updated")
    print("OK" if not failures else f"{failures} problem(s)")
    return 1 if failures else 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except urllib.error.URLError as e:
        sys.exit(f"network error: {e}")
