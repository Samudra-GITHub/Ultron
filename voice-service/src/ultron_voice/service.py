"""Process bootstrap: read the launch secret securely, build the service, run until told to stop."""

from __future__ import annotations

import asyncio
import json
import logging
import secrets
import signal
import sys
import threading
from collections.abc import Sequence
from pathlib import Path
from typing import IO

from pydantic import BaseModel, ConfigDict, Field, ValidationError

from . import __version__
from .bridge import SessionBridge
from .ipc import MIN_SECRET_CHARS, DesktopIPCService, validate_origins
from .manifest import DEFAULT_MANIFEST, Manifest
from .microphone import AudioBackend, SoundDeviceBackend
from .protocol import PROTOCOL_VERSION
from .state_store import StateStore, default_state_dir

log = logging.getLogger("ultron.voice")

DEV_ORIGINS = ("http://localhost:3000", "http://127.0.0.1:3000")


class Bootstrap(BaseModel):
    """One JSON line on stdin, written by the parent (Electron main). Never put the secret in argv or the environment."""

    model_config = ConfigDict(extra="forbid")
    secret: str = Field(min_length=MIN_SECRET_CHARS, max_length=256)
    allowedOrigins: list[str] = Field(default_factory=list, max_length=8)
    port: int = Field(default=0, ge=0, le=65535)
    stateDir: str | None = Field(default=None, max_length=500)


def read_bootstrap(stream: IO[str], timeout_s: float = 5.0) -> Bootstrap:
    """Read and validate the bootstrap line. Raises ValueError (message never contains the secret)."""
    holder: list[str] = []
    t = threading.Thread(target=lambda: holder.append(stream.readline(8192)), daemon=True)
    t.start()
    t.join(timeout_s)
    if not holder or not holder[0].strip():
        raise ValueError("no bootstrap line received on stdin")
    try:
        data = json.loads(holder[0])
        b = Bootstrap.model_validate(data)
        validate_origins(b.allowedOrigins)
    except (ValueError, ValidationError) as e:
        raise ValueError(f"invalid bootstrap: {type(e).__name__}") from None  # no details: they could echo the secret
    return b


async def run_service(
    *,
    secret: str,
    allowed_origins: Sequence[str],
    port: int = 0,
    state_dir: Path | None = None,
    manifest_path: Path = DEFAULT_MANIFEST,
    backend: AudioBackend | None = None,
    stop: asyncio.Event | None = None,
    announce: bool = True,
) -> None:
    manifest = Manifest.load(manifest_path)
    bridge = SessionBridge(manifest=manifest, backend=backend or SoundDeviceBackend(), store=StateStore(state_dir or default_state_dir()))
    ipc = DesktopIPCService(bridge, secret=secret, allowed_origins=allowed_origins, port=port)
    bound = await ipc.start()
    await bridge.start()
    if announce:
        # The only thing written to stdout. The parent reads the port from here. The secret is never printed.
        print(json.dumps({"event": "listening", "host": "127.0.0.1", "port": bound, "protocol": PROTOCOL_VERSION, "version": __version__}), flush=True)
    stop = stop or asyncio.Event()
    waiters = [asyncio.create_task(stop.wait()), asyncio.create_task(bridge.shutdown_requested.wait())]
    await asyncio.wait(waiters, return_when=asyncio.FIRST_COMPLETED)
    for w in waiters:
        w.cancel()
    log.info("shutting down")
    await bridge.shutdown()
    await ipc.close()


def main(argv: Sequence[str] | None = None) -> int:
    import argparse

    ap = argparse.ArgumentParser(prog="ultron-voice", description="ULTRON local voice service (loopback IPC, owns the microphone).")
    ap.add_argument("--dev", action="store_true", help="development: generate a random secret and print it to stderr instead of reading stdin")
    ap.add_argument("--origin", action="append", default=[], help="allowed browser Origin (dev only; repeatable)")
    ap.add_argument("--port", type=int, default=0, help="TCP port on 127.0.0.1 (0 = pick a free one)")
    ap.add_argument("--state-dir", type=Path, default=None)
    ap.add_argument("--log-level", default="INFO", choices=["DEBUG", "INFO", "WARNING", "ERROR"])
    args = ap.parse_args(argv)

    logging.basicConfig(level=args.log_level, stream=sys.stderr, format="%(asctime)s %(levelname)s %(name)s: %(message)s")

    if args.dev:
        secret = secrets.token_urlsafe(32)
        origins = args.origin or list(DEV_ORIGINS)
        port, state_dir = args.port, args.state_dir
        print(f"[dev] secret: {secret}", file=sys.stderr, flush=True)
    else:
        try:
            b = read_bootstrap(sys.stdin)
        except ValueError as e:
            print(str(e), file=sys.stderr)
            return 2
        secret, origins, port = b.secret, b.allowedOrigins, b.port
        state_dir = Path(b.stateDir) if b.stateDir else args.state_dir

    async def runner() -> None:
        loop = asyncio.get_running_loop()
        stop = asyncio.Event()
        for name in ("SIGINT", "SIGTERM", "SIGBREAK"):
            sig = getattr(signal, name, None)
            if sig is not None:
                try:
                    signal.signal(sig, lambda *_: loop.call_soon_threadsafe(stop.set))
                except (ValueError, OSError):
                    pass
        if not args.dev:
            # Parent closed our stdin: it died or released us. Release the microphone and exit.
            def watch() -> None:
                while sys.stdin.read(1):
                    pass
                loop.call_soon_threadsafe(stop.set)

            threading.Thread(target=watch, daemon=True).start()
        await run_service(secret=secret, allowed_origins=origins, port=port, state_dir=state_dir, stop=stop)

    try:
        asyncio.run(runner())
    except KeyboardInterrupt:
        pass
    return 0
