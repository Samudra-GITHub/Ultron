"""Message validation and the binary audio frame format. No sockets."""

import json
import struct

import pytest

from ultron_voice import protocol as P
from ultron_voice.protocol import AudioFrame, ProtocolError, decode_frame, parse_command, parse_hello


def j(**kw) -> str:
    return json.dumps(kw)


# ---------------- audio frame format ----------------
def test_frame_header_layout_is_exactly_as_documented() -> None:
    pcm = (b"\x01\x00" * P.FRAME_SAMPLES)
    raw = AudioFrame(capture_id=7, seq=3, flags=P.FLAG_FIRST | P.FLAG_PREROLL, captured_at_ms=123456789, pcm=pcm).encode()
    assert P.HEADER_BYTES == 28 and len(raw) == 28 + P.FRAME_BYTES == 28 + 1280
    assert raw[0:4] == b"UAF1"
    assert raw[4] == 1  # protocol version
    assert raw[5] == 0x05  # flags: FIRST | PREROLL
    assert raw[6:8] == b"\x00\x00"  # reserved
    assert struct.unpack_from("<I", raw, 8)[0] == 7  # captureId
    assert struct.unpack_from("<I", raw, 12)[0] == 3  # seq
    assert struct.unpack_from("<Q", raw, 16)[0] == 123456789  # capturedAtMs
    assert struct.unpack_from("<I", raw, 24)[0] == 1280  # payload bytes
    assert raw[28:] == pcm


def test_frame_roundtrip_and_audio_constants() -> None:
    f = AudioFrame(2**32 - 1, 2**32 - 1, P.FLAG_LOOKBACK, 2**40, b"\xff\x7f" * P.FRAME_SAMPLES)
    assert decode_frame(f.encode()) == f
    assert (P.SAMPLE_RATE, P.CHANNELS, P.ENCODING, P.FRAME_MS, P.FRAME_SAMPLES) == (16000, 1, "pcm_s16le", 40, 640)


@pytest.mark.parametrize(
    "mutate",
    [
        lambda b: b[:10],  # truncated
        lambda b: b"XXXX" + b[4:],  # magic
        lambda b: b[:4] + b"\x02" + b[5:],  # version
        lambda b: b[:6] + b"\x01\x00" + b[8:],  # reserved must be zero
        lambda b: b + b"\x00",  # length mismatch
    ],
)
def test_malformed_frames_are_rejected(mutate) -> None:  # noqa: ANN001
    good = AudioFrame(1, 0, 0, 0, b"\x00" * P.FRAME_BYTES).encode()
    with pytest.raises(ValueError):
        decode_frame(mutate(good))


# ---------------- hello ----------------
def test_hello_valid() -> None:
    h = parse_hello(j(type="hello", id="h1", protocol=1, token="x" * 40, client={"name": "renderer", "version": "1"}))
    assert h.protocol == 1 and h.client and h.client.name == "renderer"


@pytest.mark.parametrize(
    "raw,code",
    [
        (j(type="ping", id="p"), P.E_UNAUTHORIZED),  # first message must be hello
        (j(type="hello", id="h", protocol=1), P.E_BAD_REQUEST),  # no token
        (j(type="hello", id="h", protocol="1", token="t"), P.E_BAD_REQUEST),  # strict types
        (j(type="hello", id="h", protocol=1, token=""), P.E_BAD_REQUEST),
        (j(type="hello", id="h", protocol=1, token="t" * 300), P.E_BAD_REQUEST),
        (j(type="hello", id="bad id!", protocol=1, token="t"), P.E_BAD_REQUEST),
        (j(type="hello", id="h", protocol=1, token="t", extra=1), P.E_BAD_REQUEST),
        ("not json", P.E_BAD_REQUEST),
        ("[1,2]", P.E_BAD_REQUEST),
        ("x" * (P.MAX_MESSAGE_BYTES + 1), P.E_BAD_REQUEST),
    ],
)
def test_hello_rejections(raw: str, code: str) -> None:
    with pytest.raises(ProtocolError) as e:
        parse_hello(raw)
    assert e.value.code == code


# ---------------- commands ----------------
def test_every_command_parses() -> None:
    cases = [
        j(type="ping", id="1"),
        j(type="state.get", id="1"),
        j(type="wake.enable", id="1"),
        j(type="wake.disable", id="1"),
        j(type="wake.configure", id="1", sensitivity=0.7, cooldownMs=3000, consecutive=3, modelId="hey_jarvis"),
        j(type="session.start", id="1"),
        j(type="session.start", id="1", autoBegin=False),
        j(type="capture.begin", id="1", captureId=5),
        j(type="session.end", id="1", reason="farewell"),
        j(type="session.mute", id="1", muted=True),
        j(type="mic.test.start", id="1"),
        j(type="mic.test.stop", id="1"),
        j(type="mic.retry", id="1"),
        j(type="devices.list", id="1"),
        j(type="device.select", id="1", deviceId=None),
        j(type="device.select", id="1", deviceId=3),
        j(type="levels.subscribe", id="1", enabled=True, hz=20),
        j(type="audio.ack", captureId=1, seq=40),
        j(type="shutdown", id="1"),
    ]
    for raw in cases:
        assert parse_command(raw).type == json.loads(raw)["type"]


@pytest.mark.parametrize(
    "raw,fragment",
    [
        (j(type="nope", id="1"), "unknown message type"),
        (j(id="1"), "unknown message type"),
        (j(type="ping"), "id"),  # id required
        (j(type="ping", id=""), "id"),
        (j(type="ping", id="a b"), "id"),
        (j(type="ping", id="1", surprise=True), "surprise"),  # unknown fields are not ignored
        (j(type="wake.configure", id="1", sensitivity=1.5), "sensitivity"),
        (j(type="wake.configure", id="1", sensitivity=-0.1), "sensitivity"),
        (j(type="wake.configure", id="1", sensitivity="0.5"), "sensitivity"),  # no coercion
        (j(type="wake.configure", id="1", cooldownMs=999999), "cooldownMs"),
        (j(type="wake.configure", id="1", consecutive=0), "consecutive"),
        (j(type="wake.configure", id="1", modelId="../../etc/passwd"), "modelId"),  # no paths
        (j(type="capture.begin", id="1", captureId=0), "captureId"),
        (j(type="capture.begin", id="1", captureId=2**32), "captureId"),
        (j(type="session.end", id="1", reason="because"), "reason"),
        (j(type="session.end", id="1", reason="mic-lost"), "reason"),  # service-only reasons cannot be sent by a client
        (j(type="session.mute", id="1", muted="yes"), "muted"),
        (j(type="device.select", id="1", deviceId=-1), "deviceId"),
        (j(type="device.select", id="1"), "deviceId"),
        (j(type="levels.subscribe", id="1", enabled=True, hz=500), "hz"),
        (j(type="audio.ack", captureId=1, seq=-1), "seq"),
        (j(type="hello", id="1", protocol=1, token="t"), "already authenticated"),
        ("{", "not valid JSON"),
        ("null", "JSON object"),
    ],
)
def test_invalid_commands_are_rejected_with_a_useful_message(raw: str, fragment: str) -> None:
    with pytest.raises(ProtocolError) as e:
        parse_command(raw)
    assert e.value.code == P.E_BAD_REQUEST and fragment in e.value.message


def test_oversized_command_is_rejected_before_parsing() -> None:
    with pytest.raises(ProtocolError, match="larger than"):
        parse_command(j(type="ping", id="1", pad="x" * P.MAX_MESSAGE_BYTES))


def test_error_keeps_the_request_id_when_it_is_usable() -> None:
    with pytest.raises(ProtocolError) as e:
        parse_command(j(type="wake.configure", id="req-9", sensitivity=5))
    assert e.value.msg_id == "req-9"
    with pytest.raises(ProtocolError) as e2:
        parse_command(j(type="wake.configure", id="x" * 100, sensitivity=5))
    assert e2.value.msg_id is None


def test_ack_and_error_shapes() -> None:
    assert P.make_ack("c1", {"a": 1}) == {"v": 1, "type": "ack", "id": "c1", "ok": True, "result": {"a": 1}}
    assert P.make_error("c1", "invalid_state", "no") == {"v": 1, "type": "error", "code": "invalid_state", "message": "no", "id": "c1"}
    assert "id" not in P.make_error(None, "rate_limited", "slow")
