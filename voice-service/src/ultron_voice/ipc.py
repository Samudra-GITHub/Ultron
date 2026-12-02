"""DesktopIPCService: authenticated loopback WebSocket between the desktop UI and the voice service.

Security layers, in order (see docs/DESKTOP_IPC.md):
  1. Bound to 127.0.0.1 only (the host is a constant, not a setting).
  2. HTTP-level checks before the upgrade: path, Host header (DNS rebinding), Origin allow-list (when an Origin is sent), lockout.
  3. Authentication: the first message must be `hello` with the per-launch secret, within HELLO_TIMEOUT_S. Constant-time compare.
     The Origin check supplements this; it never replaces it.
  4. Every later message is size-limited, rate-limited and validated against a strict schema.
"""

from __future__ import annotations

import asyncio
import hmac
import json
import logging
import time
from collections import deque
from collections.abc import Callable, Sequence
from http import HTTPStatus
from typing import Any

from websockets.asyncio.server import Server, ServerConnection, serve
from websockets.exceptions import ConnectionClosed
from websockets.http11 import Request, Response

from . import __version__
from .bridge import CommandError, SessionBridge
from .protocol import (
    AUDIO_ACK_TIMEOUT_S,
    AUDIO_QUEUE_FRAMES,
    AUDIO_WINDOW_FRAMES,
    AUTH_FAILURE_WINDOW_S,
    AUTH_LOCKOUT_S,
    AUTH_MAX_FAILURES,
    CLOSE_ACK_TIMEOUT,
    CLOSE_BAD_REQUEST,
    CLOSE_GOING_AWAY,
    CLOSE_HELLO_TIMEOUT,
    CLOSE_RATE_LIMITED,
    CLOSE_REPLACED,
    CLOSE_SLOW_CONSUMER,
    CLOSE_UNAUTHORIZED,
    CLOSE_UNSUPPORTED_DATA,
    COMMAND_TIMEOUT_S,
    E_BAD_REQUEST,
    E_INTERNAL,
    E_RATE_LIMITED,
    E_TIMEOUT,
    E_UNAUTHORIZED,
    E_UNSUPPORTED_PROTOCOL,
    EVENT_QUEUE_MAX,
    HELLO_TIMEOUT_S,
    MAX_MESSAGE_BYTES,
    MAX_VIOLATIONS,
    PROTOCOL_VERSION,
    RATE_BURST,
    RATE_REFILL_PER_S,
    VIOLATION_WINDOW_S,
    WS_PATH,
    AudioAck,
    AudioFrame,
    ProtocolError,
    Shutdown,
    make_ack,
    make_error,
    parse_command,
    parse_hello,
)

log = logging.getLogger("ultron.voice.ipc")

HOST = "127.0.0.1"  # not configurable on purpose
MIN_SECRET_CHARS = 32
_UNSEQUENCED = {"ack", "error"}


def validate_origins(origins: Sequence[str]) -> frozenset[str]:
    out: set[str] = set()
    for o in origins:
        if not (o.startswith("http://") or o.startswith("https://")) or o.endswith("/") or "*" in o or len(o) > 200:
            raise ValueError(f"invalid allowed origin: {o!r} (use exact origins like http://127.0.0.1:3000)")
        out.add(o)
    return frozenset(out)


class _TokenBucket:
    def __init__(self, rate: float, burst: float, clock: Callable[[], float]) -> None:
        self._rate, self._burst, self._clock = rate, burst, clock
        self._tokens, self._at = burst, clock()

    def take(self) -> bool:
        now = self._clock()
        self._tokens = min(self._burst, self._tokens + (now - self._at) * self._rate)
        self._at = now
        if self._tokens >= 1:
            self._tokens -= 1
            return True
        return False


class _AudioPump:
    """Sends audio frames in order with a bounded un-acked window and a bounded waiting queue.

    When the client cannot keep up the OLDEST waiting frames are dropped (stale speech is worse than a gap). Sequence numbers
    are never reused, so the client sees the gap, and an `audio.dropped` event reports it.
    """

    def __init__(
        self,
        send: Callable[[bytes], Any],
        emit: Callable[[dict[str, Any]], None],
        close: Callable[[int, str], Any],
        *,
        window: int,
        queue_frames: int,
        ack_timeout_s: float,
        clock: Callable[[], float],
    ) -> None:
        self._send, self._emit, self._close = send, emit, close
        self._window, self._queue_max, self._ack_timeout, self._clock = window, queue_frames, ack_timeout_s, clock
        self._queue: deque[AudioFrame] = deque()
        self._inflight: deque[int] = deque()
        self._capture: int | None = None
        self._wake = asyncio.Event()
        self._dropped = 0
        self._drop_from = self._drop_to = -1
        self._last_report = 0.0
        self._stalled_since: float | None = None
        self.frames_sent = 0
        self.frames_dropped = 0

    def offer(self, frame: AudioFrame) -> None:
        if frame.capture_id != self._capture:
            self._capture = frame.capture_id
            self._queue.clear()
            self._inflight.clear()
            self._stalled_since = None
        self._queue.append(frame)
        while len(self._queue) > self._queue_max:
            old = self._queue.popleft()
            self._dropped += 1
            self.frames_dropped += 1
            self._drop_from = old.seq if self._drop_from < 0 else self._drop_from
            self._drop_to = old.seq
        self._wake.set()

    def ack(self, capture_id: int, seq: int) -> None:
        if capture_id != self._capture:
            return
        while self._inflight and self._inflight[0] <= seq:
            self._inflight.popleft()
        self._stalled_since = None
        self._wake.set()

    def _report_drops(self, force: bool = False) -> None:
        now = self._clock()
        if self._dropped and (force or now - self._last_report >= 1.0):
            self._emit(
                {"type": "audio.dropped", "captureId": self._capture, "count": self._dropped, "fromSeq": self._drop_from, "toSeq": self._drop_to}
            )
            self._dropped, self._drop_from, self._drop_to, self._last_report = 0, -1, -1, now

    async def run(self) -> None:
        while True:
            try:
                await asyncio.wait_for(self._wake.wait(), timeout=0.5)
            except TimeoutError:
                pass
            self._wake.clear()
            while self._queue and len(self._inflight) < self._window:
                frame = self._queue.popleft()
                self._inflight.append(frame.seq)
                await self._send(frame.encode())
                self.frames_sent += 1
            self._report_drops()
            if self._queue and len(self._inflight) >= self._window:
                self._stalled_since = self._stalled_since or self._clock()
                if self._clock() - self._stalled_since > self._ack_timeout:
                    await self._close(CLOSE_ACK_TIMEOUT, "audio not acknowledged")
                    return


class _Client:
    def __init__(self, ws: ServerConnection) -> None:
        self.ws = ws
        self.queue: deque[dict[str, Any]] = deque()
        self.level: dict[str, Any] | None = None
        self.wake = asyncio.Event()
        self.slow = False
        self.pump: _AudioPump | None = None

    def enqueue(self, msg: dict[str, Any]) -> None:
        if msg.get("type") == "level":
            self.level = msg  # coalesce: only the latest level matters
        else:
            if len(self.queue) >= EVENT_QUEUE_MAX:
                self.slow = True
            else:
                self.queue.append(msg)
        self.wake.set()


class DesktopIPCService:
    def __init__(
        self,
        bridge: SessionBridge,
        *,
        secret: str,
        allowed_origins: Sequence[str],
        port: int = 0,
        clock: Callable[[], float] = time.monotonic,
        window_frames: int = AUDIO_WINDOW_FRAMES,
        queue_frames: int = AUDIO_QUEUE_FRAMES,
        ack_timeout_s: float = AUDIO_ACK_TIMEOUT_S,
        hello_timeout_s: float = HELLO_TIMEOUT_S,
        command_timeout_s: float = COMMAND_TIMEOUT_S,
    ) -> None:
        if len(secret) < MIN_SECRET_CHARS:
            raise ValueError(f"secret must be at least {MIN_SECRET_CHARS} characters")
        self._bridge = bridge
        self._secret = secret.encode()
        self._origins = validate_origins(allowed_origins)
        self._port = port
        self._clock = clock
        self._window, self._queue_frames, self._ack_timeout = window_frames, queue_frames, ack_timeout_s
        self._hello_timeout, self._command_timeout = hello_timeout_s, command_timeout_s
        self._server: Server | None = None
        self._hosts: frozenset[str] = frozenset()
        self._client: _Client | None = None
        self._failures: deque[float] = deque()
        self._locked_until = 0.0
        self._seq = 0
        self._closing = False

    # ---------------- lifecycle ----------------
    @property
    def port(self) -> int:
        assert self._server is not None, "not started"
        return self._server.sockets[0].getsockname()[1]

    async def start(self) -> int:
        self._server = await serve(
            self._handler,
            HOST,
            self._port,
            process_request=self._process_request,
            max_size=MAX_MESSAGE_BYTES,
            max_queue=8,
            compression=None,
            ping_interval=10,
            ping_timeout=10,
            open_timeout=5,
            close_timeout=2,
            server_header=None,
            logger=logging.getLogger("ultron.voice.ws"),
        )
        for sock in self._server.sockets:
            if sock.getsockname()[0] != HOST:  # defence in depth: never listen anywhere else
                self._server.close()
                raise RuntimeError(f"bound to {sock.getsockname()[0]} instead of {HOST}")
        port = self.port
        self._hosts = frozenset({f"{HOST}:{port}", f"localhost:{port}"})
        log.info("IPC listening on %s:%d", HOST, port)
        return port

    async def close(self) -> None:
        self._closing = True
        client = self._client
        if client is not None:
            try:
                await client.ws.close(CLOSE_GOING_AWAY, "service stopping")
            except Exception:
                pass
        if self._server is not None:
            self._server.close()
            await self._server.wait_closed()

    # ---------------- HTTP-level gate ----------------
    def _process_request(self, conn: ServerConnection, request: Request) -> Response | None:
        if request.path.split("?", 1)[0] != WS_PATH:
            return conn.respond(HTTPStatus.NOT_FOUND, "not found\n")
        if request.headers.get("Host", "").lower() not in self._hosts:
            return conn.respond(HTTPStatus.FORBIDDEN, "forbidden\n")  # DNS rebinding or a wrong target
        origin = request.headers.get("Origin")
        if origin is not None and origin not in self._origins:
            return conn.respond(HTTPStatus.FORBIDDEN, "forbidden\n")
        if self._clock() < self._locked_until:
            return conn.respond(HTTPStatus.TOO_MANY_REQUESTS, "too many failed attempts\n")
        return None

    def _note_auth_failure(self) -> None:
        now = self._clock()
        self._failures.append(now)
        while self._failures and now - self._failures[0] > AUTH_FAILURE_WINDOW_S:
            self._failures.popleft()
        if len(self._failures) >= AUTH_MAX_FAILURES:
            self._locked_until = now + AUTH_LOCKOUT_S
            self._failures.clear()
            log.warning("too many failed authentications; refusing connections for %ds", AUTH_LOCKOUT_S)

    # ---------------- connection ----------------
    async def _handler(self, ws: ServerConnection) -> None:
        client = _Client(ws)
        try:
            hello_id = await self._authenticate(ws)
            if hello_id is None:
                return
            await self._takeover(client)
            await self._serve(client, hello_id)
        except ConnectionClosed:
            pass
        except Exception:
            log.exception("connection handler failed")
            try:
                await ws.close(1011, "internal error")
            except Exception:
                pass
        finally:
            if self._client is client:
                self._client = None
                self._bridge.set_event_sink(lambda _e: None)
                self._bridge.set_audio_sink(lambda _f: None)
                await self._bridge.detach_client()

    async def _reject(self, ws: ServerConnection, code: str, message: str, close: int, msg_id: str | None = None) -> None:
        try:
            await ws.send(json.dumps(make_error(msg_id, code, message)))
        except ConnectionClosed:
            return
        await ws.close(close, message[:100])

    async def _authenticate(self, ws: ServerConnection) -> str | None:
        """Returns the hello message id when authenticated, else None (the connection has been closed)."""
        try:
            raw = await asyncio.wait_for(ws.recv(), self._hello_timeout)
        except TimeoutError:
            await ws.close(CLOSE_HELLO_TIMEOUT, "hello timeout")
            return None
        if isinstance(raw, bytes):
            await ws.close(CLOSE_UNSUPPORTED_DATA, "text frames only")
            return None
        try:
            hello = parse_hello(raw)
        except ProtocolError as e:
            self._note_auth_failure()
            await self._reject(ws, e.code, "authentication required" if e.code == E_UNAUTHORIZED else e.message, CLOSE_UNAUTHORIZED if e.code == E_UNAUTHORIZED else CLOSE_BAD_REQUEST, e.msg_id)
            return None
        if hello.protocol != PROTOCOL_VERSION:
            await self._reject(ws, E_UNSUPPORTED_PROTOCOL, f"supported protocol versions: [{PROTOCOL_VERSION}]", CLOSE_BAD_REQUEST, hello.id)
            return None
        if not hmac.compare_digest(hello.token.encode(), self._secret):
            self._note_auth_failure()
            await self._reject(ws, E_UNAUTHORIZED, "authentication failed", CLOSE_UNAUTHORIZED, hello.id)
            return None
        return hello.id

    async def _takeover(self, client: _Client) -> None:
        """A newer authenticated connection replaces the old one (for example a renderer reload)."""
        old = self._client
        if old is not None:
            self._client = None
            try:
                await old.ws.close(CLOSE_REPLACED, "replaced by a newer connection")
            except Exception:
                pass
            self._bridge.set_event_sink(lambda _e: None)
            self._bridge.set_audio_sink(lambda _f: None)
            await self._bridge.detach_client()  # ends the old client's session
        self._client = client
        client.pump = _AudioPump(
            client.ws.send,
            client.enqueue,
            client.ws.close,
            window=self._window,
            queue_frames=self._queue_frames,
            ack_timeout_s=self._ack_timeout,
            clock=self._clock,
        )
        self._bridge.set_event_sink(client.enqueue)
        self._bridge.set_audio_sink(client.pump.offer)
        self._bridge.attach_client()

    async def _serve(self, client: _Client, hello_id: str) -> None:
        ws = client.ws
        client.enqueue(
            {
                "type": "welcome",
                "protocol": PROTOCOL_VERSION,
                "serviceVersion": __version__,
                "state": self._bridge.snapshot(),
                "limits": {
                    "maxMessageBytes": MAX_MESSAGE_BYTES,
                    "audioWindowFrames": self._window,
                    "audioQueueFrames": self._queue_frames,
                    "audioAckTimeoutS": self._ack_timeout,
                    "rateBurst": RATE_BURST,
                    "rateRefillPerS": RATE_REFILL_PER_S,
                },
                "serverTimeMs": int(time.time() * 1000),
                "id": hello_id,
            }
        )
        assert client.pump is not None
        tasks = [asyncio.create_task(self._writer(client)), asyncio.create_task(client.pump.run()), asyncio.create_task(self._reader(client))]
        try:
            await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        finally:
            for t in tasks:
                t.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
        if not ws.close_code:
            await ws.close(CLOSE_GOING_AWAY, "closing")

    async def _writer(self, client: _Client) -> None:
        ws = client.ws
        while True:
            await client.wake.wait()
            client.wake.clear()
            if client.slow:
                await ws.close(CLOSE_SLOW_CONSUMER, "slow consumer")
                return
            while client.queue or client.level:
                if client.queue:
                    msg = client.queue.popleft()
                else:
                    msg, client.level = client.level, None
                assert msg is not None
                out = {"v": PROTOCOL_VERSION, **msg}
                if msg["type"] not in _UNSEQUENCED:
                    self._seq += 1
                    out["seq"] = self._seq
                    out["ts"] = int(time.time() * 1000)
                await ws.send(json.dumps(out, separators=(",", ":")))

    @staticmethod
    async def _flush(client: _Client) -> None:
        """Give the writer a moment to deliver queued errors/acks before we close or return."""
        for _ in range(100):
            if not client.queue and not client.wake.is_set():
                return
            await asyncio.sleep(0.01)

    async def _reader(self, client: _Client) -> None:
        ws = client.ws
        bucket = _TokenBucket(RATE_REFILL_PER_S, RATE_BURST, self._clock)
        violations: deque[float] = deque()

        def violation() -> bool:
            now = self._clock()
            violations.append(now)
            while violations and now - violations[0] > VIOLATION_WINDOW_S:
                violations.popleft()
            return len(violations) > MAX_VIOLATIONS

        async for message in ws:
            if isinstance(message, bytes):
                await ws.close(CLOSE_UNSUPPORTED_DATA, "text frames only")
                return
            if not bucket.take():
                client.enqueue(make_error(None, E_RATE_LIMITED, "too many messages"))
                if violation():
                    await self._flush(client)
                    await ws.close(CLOSE_RATE_LIMITED, "rate limit exceeded")
                    return
                continue
            try:
                cmd = parse_command(message)
            except ProtocolError as e:
                client.enqueue(make_error(e.msg_id, e.code, e.message))
                if violation():
                    await self._flush(client)
                    await ws.close(CLOSE_BAD_REQUEST, "too many invalid messages")
                    return
                continue
            if isinstance(cmd, AudioAck):
                assert client.pump is not None
                client.pump.ack(cmd.captureId, cmd.seq)
                continue
            try:
                result = await asyncio.wait_for(self._bridge.handle(cmd), self._command_timeout)
                client.enqueue(make_ack(cmd.id, result))
            except CommandError as e:
                client.enqueue(make_error(cmd.id, e.code, e.message))
            except TimeoutError:
                client.enqueue(make_error(cmd.id, E_TIMEOUT, "command timed out"))
            except Exception:
                log.exception("command %s failed", cmd.type)
                client.enqueue(make_error(cmd.id, E_INTERNAL, "internal error"))
            if isinstance(cmd, Shutdown):
                await self._flush(client)  # let the ack reach the client before the connection is torn down
                return  # the process owner reacts to bridge.shutdown_requested
