"""Process bootstrap and the real entry point. A real subprocess is started, but the microphone is never opened
(wake word stays disabled, so the service has no reason to touch the device)."""

import asyncio
import io
import json
import os
import queue
import subprocess
import sys
import threading
import time
from pathlib import Path

import pytest

from fakes import FakeBackend, arun
from ipc_rig import ORIGIN, SECRET, open_peer
from ultron_voice.service import Bootstrap, read_bootstrap, run_service

ROOT = Path(__file__).resolve().parent.parent


# ---------------- bootstrap parsing ----------------
def test_bootstrap_valid() -> None:
    line = json.dumps({"secret": SECRET, "allowedOrigins": [ORIGIN], "port": 0, "stateDir": "C:/tmp/x"}) + "\n"
    b = read_bootstrap(io.StringIO(line))
    assert isinstance(b, Bootstrap) and b.secret == SECRET and b.allowedOrigins == [ORIGIN] and b.port == 0


@pytest.mark.parametrize(
    "payload",
    [
        {"secret": "short", "allowedOrigins": [ORIGIN]},
        {"secret": SECRET, "allowedOrigins": ["*"]},
        {"secret": SECRET, "allowedOrigins": ["http://x/"]},
        {"secret": SECRET, "allowedOrigins": [ORIGIN], "port": 70000},
        {"secret": SECRET, "allowedOrigins": [ORIGIN], "surprise": 1},
        {"allowedOrigins": [ORIGIN]},
    ],
)
def test_bootstrap_rejects_bad_input_without_echoing_the_secret(payload) -> None:  # noqa: ANN001
    with pytest.raises(ValueError) as e:
        read_bootstrap(io.StringIO(json.dumps(payload) + "\n"))
    assert SECRET not in str(e.value) and "short" not in str(e.value)


def test_bootstrap_rejects_empty_garbage_and_silence() -> None:
    with pytest.raises(ValueError):
        read_bootstrap(io.StringIO(""))
    with pytest.raises(ValueError):
        read_bootstrap(io.StringIO("not json\n"))

    class Blocked(io.StringIO):
        def readline(self, *a) -> str:  # noqa: ANN002
            time.sleep(1.0)
            return ""

    with pytest.raises(ValueError, match="no bootstrap"):
        read_bootstrap(Blocked(), timeout_s=0.2)


# ---------------- in-process run with the REAL detector and a fake microphone ----------------
def test_run_service_end_to_end_with_the_real_wake_model(tmp_path, real_models, capsys) -> None:
    async def go() -> None:
        backend = FakeBackend()
        stop = asyncio.Event()
        task = asyncio.create_task(
            run_service(secret=SECRET, allowed_origins=[ORIGIN], port=0, state_dir=tmp_path, backend=backend, stop=stop)  # type: ignore[arg-type]
        )
        port = 0
        for _ in range(200):
            out = capsys.readouterr().out
            if out.strip():
                info = json.loads(out.strip().splitlines()[-1])
                port = info["port"]
                break
            await asyncio.sleep(0.02)
        assert info["event"] == "listening" and info["host"] == "127.0.0.1" and info["protocol"] == 1 and port > 0
        assert SECRET not in json.dumps(info)
        async with open_peer(port) as p:
            assert (await p.hello())["type"] == "welcome"
            ack = await p.request("wake.enable")  # loads the real, hash-verified model and opens the (fake) microphone
            assert ack["ok"] and ack["result"]["wake"]["status"] == "listening"
            for _ in range(75):  # 3 s of silence through the real detector
                backend.emit(__import__("numpy").zeros(640, dtype="int16"))
                await asyncio.sleep(0)
            await p.drain(0.3)
            assert p.of("wake") == [] and p.frames == []
        stop.set()
        await asyncio.wait_for(task, 10)
        assert backend.open_handles == 0

    arun(go())


# ---------------- real subprocess ----------------
def _spawn(args: list[str], stdin: bool = False) -> tuple[subprocess.Popen, "queue.Queue[str]", "queue.Queue[str]"]:
    env = {**os.environ, "PYTHONPATH": str(ROOT / "src"), "PYTHONUNBUFFERED": "1"}
    proc = subprocess.Popen(
        [sys.executable, "-m", "ultron_voice", *args],
        cwd=ROOT,
        env=env,
        stdin=subprocess.PIPE if stdin else subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    out: queue.Queue[str] = queue.Queue()
    err: queue.Queue[str] = queue.Queue()
    for stream, q in ((proc.stdout, out), (proc.stderr, err)):
        threading.Thread(target=lambda s=stream, qq=q: [qq.put(line) for line in s], daemon=True).start()  # type: ignore[misc]
    return proc, out, err


def _wait_line(q: "queue.Queue[str]", contains: str, timeout: float = 20) -> str:
    deadline = time.monotonic() + timeout
    seen: list[str] = []
    while time.monotonic() < deadline:
        try:
            line = q.get(timeout=0.2)
        except queue.Empty:
            continue
        seen.append(line)
        if contains in line:
            return line
    raise AssertionError(f"no line containing {contains!r}; saw {seen}")


def test_dev_mode_subprocess_prints_port_on_stdout_secret_on_stderr_and_exits_on_shutdown(tmp_path) -> None:
    proc, out, err = _spawn(["--dev", "--state-dir", str(tmp_path), "--origin", ORIGIN])
    try:
        secret = _wait_line(err, "[dev] secret:").split(":", 1)[1].strip()
        info = json.loads(_wait_line(out, '"listening"'))
        assert info["host"] == "127.0.0.1" and info["protocol"] == 1
        assert secret not in json.dumps(info)  # stdout carries the port only

        async def talk() -> None:
            async with open_peer(info["port"]) as p:
                w = await p.hello(token=secret)
                assert w["type"] == "welcome" and w["state"]["wake"]["enabled"] is False and w["state"]["mic"]["state"] == "closed"  # the mic was never opened
                assert (await p.request("shutdown"))["ok"] is True

        arun(talk())
        assert proc.wait(timeout=15) == 0
    finally:
        if proc.poll() is None:
            proc.kill()


def test_production_mode_reads_the_secret_from_stdin_and_exits_when_the_parent_closes_it(tmp_path) -> None:
    proc, out, err = _spawn(["--state-dir", str(tmp_path)], stdin=True)
    try:
        assert proc.stdin is not None
        proc.stdin.write(json.dumps({"secret": SECRET, "allowedOrigins": [ORIGIN]}) + "\n")
        proc.stdin.flush()
        info = json.loads(_wait_line(out, '"listening"'))

        async def talk() -> None:
            async with open_peer(info["port"]) as p:
                assert (await p.hello())["type"] == "welcome"

        arun(talk())
        proc.stdin.close()  # the parent (Electron) went away: the service must stop and release the microphone
        assert proc.wait(timeout=15) == 0
        stderr = "".join(list(err.queue))
        assert SECRET not in stderr  # never logged
    finally:
        if proc.poll() is None:
            proc.kill()


def test_production_mode_refuses_to_start_without_a_valid_secret(tmp_path) -> None:
    proc, out, err = _spawn(["--state-dir", str(tmp_path)], stdin=True)
    try:
        assert proc.stdin is not None
        proc.stdin.write(json.dumps({"secret": "too-short"}) + "\n")
        proc.stdin.flush()
        assert proc.wait(timeout=15) == 2
        assert "invalid bootstrap" in "".join(list(err.queue)) and out.empty()
    finally:
        if proc.poll() is None:
            proc.kill()
