"""IPC security over a REAL loopback WebSocket (fake microphone and detector behind it)."""

import asyncio
import contextlib
import json
import socket

import pytest
from websockets.exceptions import InvalidStatus

from fakes import Clock, arun
from harness import Rig
from ipc_rig import ORIGIN, SECRET, open_peer, running
from ultron_voice.ipc import HOST, DesktopIPCService, validate_origins


def test_binds_to_loopback_only(tmp_path) -> None:
    async def go() -> None:
        async with running(tmp_path) as s:
            assert HOST == "127.0.0.1"
            assert [sock.getsockname()[0] for sock in s.ipc._server.sockets] == ["127.0.0.1"]  # noqa: SLF001
            lan = socket.gethostbyname(socket.gethostname())
            if not lan.startswith("127."):
                with pytest.raises(OSError):  # the service is not reachable through the machine's network address
                    await asyncio.wait_for(asyncio.open_connection(lan, s.port), 3)

    arun(go())


def test_no_hello_in_time_closes_with_4408(tmp_path) -> None:
    async def go() -> None:
        async with running(tmp_path, hello_timeout_s=0.2) as s:
            async with s.peer() as p:
                assert await p.close_code() == 4408

    arun(go())


def test_wrong_token_is_rejected_without_leaking_anything(tmp_path) -> None:
    async def go() -> None:
        async with running(tmp_path) as s:
            async with s.peer() as p:
                reply = await p.hello(token="not-the-secret")
                assert reply["type"] == "error" and reply["code"] == "unauthorized" and reply["id"] == "hello1"
                assert await p.close_code() == 4401
                assert not any(e["type"] == "welcome" for e in p.events)
                assert SECRET not in "".join(p.texts) and "state" not in reply  # nothing about the service is disclosed

    arun(go())


@pytest.mark.parametrize(
    "first,close",
    [
        ({"type": "ping", "id": "p1"}, 4401),  # commands before hello
        ({"type": "shutdown", "id": "s1"}, 4401),
        ("not json", 4400),
        ({"type": "hello", "id": "h", "protocol": 1}, 4400),  # no token
        (b"\x00\x01binary", 1003),
    ],
)
def test_nothing_works_before_authentication(tmp_path, first, close) -> None:  # noqa: ANN001
    async def go() -> None:
        async with running(tmp_path) as s:
            async with s.peer() as p:
                await p.send(first)
                assert await p.close_code() == close
            assert not s.rig.bridge.shutdown_requested.is_set()  # an unauthenticated shutdown did nothing

    arun(go())


def test_protocol_version_mismatch(tmp_path) -> None:
    async def go() -> None:
        async with running(tmp_path) as s:
            async with s.peer() as p:
                reply = await p.hello(protocol=99)
                assert reply["code"] == "unsupported_protocol" and "[1]" in reply["message"]
                assert await p.close_code() == 4400

    arun(go())


def test_origin_is_checked_in_addition_to_the_token_never_instead_of_it(tmp_path) -> None:
    async def go() -> None:
        async with running(tmp_path) as s:
            # A web page on another origin cannot even complete the handshake, whatever token it presents.
            with pytest.raises(InvalidStatus) as e:
                async with s.peer(origin="http://evil.example"):
                    pass
            assert e.value.response.status_code == 403
            with pytest.raises(InvalidStatus) as e2:
                async with s.peer(origin="null"):
                    pass
            assert e2.value.response.status_code == 403
            # The right origin with the wrong token is still refused.
            async with s.peer(origin=ORIGIN) as p:
                assert (await p.hello(token="wrong"))["code"] == "unauthorized"
            # No Origin header (the Electron main process): allowed to connect, but only authentication gets it in.
            async with s.peer(origin=None) as p:
                assert (await p.hello(token="wrong"))["code"] == "unauthorized"
            async with s.peer(origin=None) as p:
                assert (await p.hello())["type"] == "welcome"
            async with s.peer(origin=ORIGIN) as p:
                assert (await p.hello())["type"] == "welcome"

    arun(go())


def _raw_upgrade(host: str, path: str, port: int) -> bytes:
    return (
        f"GET {path} HTTP/1.1\r\nHost: {host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n"
    ).encode()


async def _status_line(port: int, request: bytes) -> str:
    r, w = await asyncio.open_connection("127.0.0.1", port)
    w.write(request)
    await w.drain()
    line = (await asyncio.wait_for(r.readline(), 3)).decode()
    w.close()
    return line.strip()


def test_dns_rebinding_and_wrong_path_are_refused_before_the_upgrade(tmp_path) -> None:
    async def go() -> None:
        async with running(tmp_path) as s:
            good = f"127.0.0.1:{s.port}"
            assert "101" in await _status_line(s.port, _raw_upgrade(good, "/v1", s.port))
            assert "403" in await _status_line(s.port, _raw_upgrade(f"evil.example:{s.port}", "/v1", s.port))  # DNS rebinding
            assert "403" in await _status_line(s.port, _raw_upgrade("127.0.0.1:9", "/v1", s.port))  # wrong port in Host
            assert "404" in await _status_line(s.port, _raw_upgrade(good, "/admin", s.port))
            assert "404" in await _status_line(s.port, _raw_upgrade(good, "/", s.port))

    arun(go())


def test_repeated_authentication_failures_lock_out_new_connections_temporarily(tmp_path) -> None:
    async def go() -> None:
        clock = Clock()
        async with running(tmp_path, clock=clock) as s:
            for _ in range(5):
                async with s.peer() as p:
                    assert (await p.hello(token="guess"))["code"] == "unauthorized"
            with pytest.raises(InvalidStatus) as e:  # even the right token is refused during the lockout
                async with s.peer():
                    pass
            assert e.value.response.status_code == 429
            clock.t += 31
            async with s.peer() as p:
                assert (await p.hello())["type"] == "welcome"

    arun(go())


def test_oversized_message_closes_the_connection_and_the_service_survives(tmp_path) -> None:
    async def go() -> None:
        async with running(tmp_path) as s:
            p, _, stack = await s.authed()
            async with stack:
                await p.send(json.dumps({"type": "ping", "id": "x", "pad": "A" * 5000}))
                assert await p.close_code() == 1009  # message too big
            p2, w, stack2 = await s.authed()
            async with stack2:
                assert w["type"] == "welcome"
                assert (await p2.request("ping"))["ok"] is True

    arun(go())


def test_binary_frames_from_the_client_are_refused(tmp_path) -> None:
    async def go() -> None:
        async with running(tmp_path) as s:
            p, _, stack = await s.authed()
            async with stack:
                await p.send(b"\x00" * 10)
                assert await p.close_code() == 1003

    arun(go())


def test_invalid_messages_get_errors_and_repeated_ones_get_the_client_dropped(tmp_path) -> None:
    async def go() -> None:
        async with running(tmp_path) as s:
            p, _, stack = await s.authed()
            async with stack:
                bad = [
                    "{broken",
                    json.dumps({"type": "nope", "id": "a1"}),
                    json.dumps({"type": "ping", "id": "a2", "extra": 1}),
                    json.dumps({"type": "wake.configure", "id": "a3", "sensitivity": 7}),
                ]
                for m in bad:
                    await p.send(m)
                await p.until(lambda: len(p.of("error")) == 4)
                errs = p.of("error")
                assert all(e["code"] == "bad_request" for e in errs)
                assert [e.get("id") for e in errs] == [None, "a1", "a2", "a3"]  # the id is echoed whenever it was usable
                assert (await p.request("ping"))["ok"] is True  # still connected
                for _ in range(6):
                    await p.send("{broken")
                assert await p.close_code() == 4400

    arun(go())


def test_message_flood_is_rate_limited_then_disconnected(tmp_path) -> None:
    async def go() -> None:
        async with running(tmp_path) as s:
            p, _, stack = await s.authed()
            async with stack:
                for i in range(400):
                    await p.send(json.dumps({"type": "ping", "id": f"f{i}"}))
                assert await p.close_code() == 4429
                assert any(e.get("code") == "rate_limited" for e in p.events)

    arun(go())


def test_the_secret_never_appears_in_anything_the_service_sends(tmp_path) -> None:
    async def go() -> None:
        async with running(tmp_path, wake_enabled=True) as s:
            p, welcome, stack = await s.authed()
            async with stack:
                await p.request("state.get")
                await p.request("devices.list")
                await p.request("session.start")
                await p.send("{broken")
                await p.drain(0.2)
                blob = json.dumps(welcome) + "".join(p.texts)
                assert SECRET not in blob and "token" not in blob.lower().replace("tokens", "")

    arun(go())


def test_a_newer_authenticated_connection_replaces_the_old_one_and_ends_its_session(tmp_path) -> None:
    async def go() -> None:
        async with running(tmp_path, wake_enabled=True) as s:
            a, _, stack_a = await s.authed()
            async with stack_a:
                assert (await a.request("session.start"))["ok"] is True
                b, wb, stack_b = await s.authed()
                async with stack_b:
                    assert await a.close_code() == 4409
                    assert wb["state"]["route"]["state"] == "local-standby"  # A's session was ended
                    assert (await b.request("ping"))["ok"] is True

    arun(go())


def test_construction_refuses_weak_secrets_and_sloppy_origins(tmp_path) -> None:
    rig = Rig(tmp_path)
    with pytest.raises(ValueError):
        DesktopIPCService(rig.bridge, secret="short", allowed_origins=[ORIGIN])
    for bad in ("*", "http://localhost:3000/", "ftp://x", "localhost:3000", "http://*.example.com"):
        with pytest.raises(ValueError):
            validate_origins([bad])
    assert validate_origins([ORIGIN, "http://localhost:3000"]) == {ORIGIN, "http://localhost:3000"}


def test_unauthenticated_hello_flood_cannot_starve_a_legitimate_client(tmp_path) -> None:
    async def go() -> None:
        clock = Clock()
        async with running(tmp_path, clock=clock, hello_timeout_s=0.3) as s:
            async with contextlib.AsyncExitStack() as stack:
                silent = [await stack.enter_async_context(s.peer()) for _ in range(5)]  # idle, never authenticate
                async with s.peer() as p:
                    assert (await p.hello())["type"] == "welcome"
                for peer in silent:
                    assert await peer.close_code() == 4408  # reaped by the hello timeout

    arun(go())
