"""Real DesktopIPCService on a real loopback WebSocket, with a fake microphone and fake detector behind it."""

from __future__ import annotations

import asyncio
import contextlib
import json
import time
from collections.abc import AsyncIterator
from pathlib import Path
from typing import Any

from websockets.asyncio.client import ClientConnection, connect
from websockets.exceptions import ConnectionClosed

from harness import Rig
from ultron_voice.ipc import DesktopIPCService
from ultron_voice.protocol import AudioFrame, decode_frame

SECRET = "test-secret-0123456789-abcdefghijklmnopqrstuvwxyz"
ORIGIN = "http://127.0.0.1:3123"


class Peer:
    def __init__(self, ws: ClientConnection) -> None:
        self.ws = ws
        self.events: list[dict[str, Any]] = []
        self.frames: list[AudioFrame] = []
        self.texts: list[str] = []
        self._n = 0

    async def send(self, obj: Any) -> None:
        await self.ws.send(obj if isinstance(obj, (str, bytes)) else json.dumps(obj))

    async def _take(self, timeout: float) -> Any:
        msg = await asyncio.wait_for(self.ws.recv(), timeout)
        if isinstance(msg, bytes):
            self.frames.append(decode_frame(msg))
            return msg
        self.texts.append(msg)
        d = json.loads(msg)
        self.events.append(d)
        return d

    async def hello(self, token: str = SECRET, **over: Any) -> dict[str, Any]:
        await self.send({"type": "hello", "id": "hello1", "protocol": 1, "token": token, "client": {"name": "tests", "version": "0"}, **over})
        return await self._take(3)

    async def request(self, type_: str, **fields: Any) -> dict[str, Any]:
        self._n += 1
        rid = f"r{self._n}"
        await self.send({"type": type_, "id": rid, **fields})
        while True:
            m = await self._take(12)  # loading the real wake model takes about 3 s the first time
            if isinstance(m, dict) and m.get("id") == rid and m["type"] in ("ack", "error"):
                return m

    async def until(self, pred, timeout: float = 3.0) -> None:  # noqa: ANN001
        deadline = time.monotonic() + timeout
        while not pred():
            left = deadline - time.monotonic()
            if left <= 0:
                raise AssertionError(f"timed out; events={[e['type'] for e in self.events]} frames={len(self.frames)}")
            try:
                await self._take(left)
            except TimeoutError:
                continue

    async def drain(self, seconds: float) -> None:
        end = time.monotonic() + seconds
        while time.monotonic() < end:
            try:
                await self._take(max(0.01, end - time.monotonic()))
            except TimeoutError:
                return

    def of(self, type_: str) -> list[dict[str, Any]]:
        return [e for e in self.events if e["type"] == type_]

    async def close_code(self, timeout: float = 3.0) -> int | None:
        """Read until the server closes the connection and return the close code."""
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            try:
                await self._take(max(0.01, deadline - time.monotonic()))
            except ConnectionClosed:
                return self.ws.close_code
            except TimeoutError:
                break
        return self.ws.close_code


@contextlib.asynccontextmanager
async def open_peer(port: int, *, origin: str | None = ORIGIN, headers: dict[str, str] | None = None) -> AsyncIterator[Peer]:
    async with connect(
        f"ws://127.0.0.1:{port}/v1", origin=origin, additional_headers=headers, proxy=None, compression=None, open_timeout=3, ping_interval=None
    ) as ws:
        yield Peer(ws)


async def connect_authed(port: int, **kw: Any) -> tuple[Peer, dict[str, Any], contextlib.AsyncExitStack]:
    stack = contextlib.AsyncExitStack()
    peer = await stack.enter_async_context(open_peer(port, **kw))
    welcome = await peer.hello()
    assert welcome["type"] == "welcome", welcome
    return peer, welcome, stack


class Running:
    def __init__(self, rig: Rig, ipc: DesktopIPCService, port: int) -> None:
        self.rig, self.ipc, self.port = rig, ipc, port

    def peer(self, **kw: Any):  # noqa: ANN201
        return open_peer(self.port, **kw)

    async def authed(self, **kw: Any) -> tuple[Peer, dict[str, Any], contextlib.AsyncExitStack]:
        return await connect_authed(self.port, **kw)


@contextlib.asynccontextmanager
async def running(tmp_path: Path, *, wake_enabled: bool = False, bridge_kw: dict[str, Any] | None = None, **ipc_kw: Any) -> AsyncIterator[Running]:
    rig = Rig(tmp_path, wake_enabled=wake_enabled, **(bridge_kw or {}))
    ipc_kw.setdefault("secret", SECRET)
    ipc_kw.setdefault("allowed_origins", [ORIGIN])
    ipc = DesktopIPCService(rig.bridge, port=0, **ipc_kw)
    port = await ipc.start()
    await rig.bridge.start()
    try:
        yield Running(rig, ipc, port)
    finally:
        await rig.bridge.shutdown()
        await ipc.close()
