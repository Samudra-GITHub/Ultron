"""IPC protocol v1: message models, limits, error codes and the binary audio frame format.

The authoritative human-readable specification is docs/DESKTOP_IPC.md. Keep the two in step.
"""

from __future__ import annotations

import json
import struct
from dataclasses import dataclass
from typing import Annotated, Any, Literal, Union

from pydantic import BaseModel, ConfigDict, Field, TypeAdapter, ValidationError

PROTOCOL_VERSION = 1
WS_PATH = "/v1"

# ---- audio format (fixed for protocol v1) ----
SAMPLE_RATE = 16_000
CHANNELS = 1
ENCODING = "pcm_s16le"
FRAME_MS = 40
FRAME_SAMPLES = SAMPLE_RATE * FRAME_MS // 1000  # 640
FRAME_BYTES = FRAME_SAMPLES * 2

# ---- limits ----
MAX_MESSAGE_BYTES = 4096  # any client -> service frame
HELLO_TIMEOUT_S = 2.0
COMMAND_TIMEOUT_S = 8.0
RATE_REFILL_PER_S = 60.0
RATE_BURST = 120.0
MAX_VIOLATIONS = 5  # invalid or rate-limited messages tolerated per VIOLATION_WINDOW_S
VIOLATION_WINDOW_S = 10.0
AUTH_MAX_FAILURES = 5
AUTH_FAILURE_WINDOW_S = 60.0
AUTH_LOCKOUT_S = 30.0
AUDIO_WINDOW_FRAMES = 25  # un-acked frames in flight (1 s)
AUDIO_QUEUE_FRAMES = 125  # frames waiting for the window (5 s), oldest dropped first
AUDIO_ACK_TIMEOUT_S = 10.0
EVENT_QUEUE_MAX = 512

# ---- WebSocket close codes (application range 4000-4999) ----
CLOSE_GOING_AWAY = 1001
CLOSE_UNSUPPORTED_DATA = 1003
CLOSE_SLOW_CONSUMER = 1013
CLOSE_BAD_REQUEST = 4400
CLOSE_UNAUTHORIZED = 4401
CLOSE_HELLO_TIMEOUT = 4408
CLOSE_REPLACED = 4409
CLOSE_RATE_LIMITED = 4429
CLOSE_ACK_TIMEOUT = 4430

# ---- error codes carried in `error` messages ----
E_UNAUTHORIZED = "unauthorized"
E_BAD_REQUEST = "bad_request"
E_UNSUPPORTED_PROTOCOL = "unsupported_protocol"
E_INVALID_STATE = "invalid_state"
E_NOT_FOUND = "not_found"
E_RATE_LIMITED = "rate_limited"
E_TIMEOUT = "timeout"
E_MIC_UNAVAILABLE = "mic_unavailable"
E_WAKE_UNAVAILABLE = "wake_unavailable"
E_NO_CLIENT = "no_client"
E_INTERNAL = "internal"

SESSION_END_REASONS = (
    "user",
    "idle",
    "no-speech",
    "farewell",
    "error",
    "superseded",
)
# Reasons the service itself can add:
SERVICE_END_REASONS = (
    "activation-timeout",
    "max-duration",
    "mic-lost",
    "client-disconnected",
    "shutdown",
    "wake-disabled",
)

_ID = Field(min_length=1, max_length=64, pattern=r"^[A-Za-z0-9._:-]+$")


class _Msg(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class ClientInfo(_Msg):
    name: str = Field(min_length=1, max_length=64)
    version: str = Field(default="", max_length=32)


class Hello(_Msg):
    type: Literal["hello"]
    id: str = _ID
    protocol: int
    token: str = Field(min_length=1, max_length=256)
    client: ClientInfo | None = None


class Ping(_Msg):
    type: Literal["ping"]
    id: str = _ID


class StateGet(_Msg):
    type: Literal["state.get"]
    id: str = _ID


class WakeEnable(_Msg):
    type: Literal["wake.enable"]
    id: str = _ID


class WakeDisable(_Msg):
    type: Literal["wake.disable"]
    id: str = _ID


class WakeConfigure(_Msg):
    type: Literal["wake.configure"]
    id: str = _ID
    sensitivity: float | None = Field(default=None, ge=0.0, le=1.0)
    cooldownMs: int | None = Field(default=None, ge=0, le=60_000)
    consecutive: int | None = Field(default=None, ge=1, le=10)
    modelId: str | None = Field(default=None, min_length=1, max_length=64, pattern=r"^[A-Za-z0-9_.-]+$")


class SessionStart(_Msg):
    type: Literal["session.start"]
    id: str = _ID
    reason: Literal["manual"] = "manual"
    #: true: start streaming immediately (the caller is ready). false: wait for capture.begin.
    autoBegin: bool = True


class CaptureBegin(_Msg):
    type: Literal["capture.begin"]
    id: str = _ID
    captureId: int = Field(ge=1, le=2**32 - 1)


class SessionEnd(_Msg):
    type: Literal["session.end"]
    id: str = _ID
    reason: Literal["user", "idle", "no-speech", "farewell", "error", "superseded"] = "user"


class SessionMute(_Msg):
    type: Literal["session.mute"]
    id: str = _ID
    muted: bool


class MicTestStart(_Msg):
    type: Literal["mic.test.start"]
    id: str = _ID


class MicTestStop(_Msg):
    type: Literal["mic.test.stop"]
    id: str = _ID


class MicRetry(_Msg):
    type: Literal["mic.retry"]
    id: str = _ID


class DevicesList(_Msg):
    type: Literal["devices.list"]
    id: str = _ID


class DeviceSelect(_Msg):
    type: Literal["device.select"]
    id: str = _ID
    #: index from `devices.list`, or null for the system default
    deviceId: int | None = Field(ge=0, le=100_000)


class LevelsSubscribe(_Msg):
    type: Literal["levels.subscribe"]
    id: str = _ID
    enabled: bool
    hz: int = Field(default=15, ge=1, le=30)


class AudioAck(_Msg):
    """Cumulative acknowledgement of audio frames. Has no reply."""

    type: Literal["audio.ack"]
    captureId: int = Field(ge=1, le=2**32 - 1)
    seq: int = Field(ge=0, le=2**32 - 1)


class Shutdown(_Msg):
    type: Literal["shutdown"]
    id: str = _ID


Command = Annotated[
    Union[
        Ping,
        StateGet,
        WakeEnable,
        WakeDisable,
        WakeConfigure,
        SessionStart,
        CaptureBegin,
        SessionEnd,
        SessionMute,
        MicTestStart,
        MicTestStop,
        MicRetry,
        DevicesList,
        DeviceSelect,
        LevelsSubscribe,
        AudioAck,
        Shutdown,
    ],
    Field(discriminator="type"),
]
_COMMAND_ADAPTER: TypeAdapter[Any] = TypeAdapter(Command)


class ProtocolError(Exception):
    def __init__(self, code: str, message: str, msg_id: str | None = None) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.msg_id = msg_id


def _loads(raw: str | bytes) -> dict[str, Any]:
    if len(raw) > MAX_MESSAGE_BYTES:
        raise ProtocolError(E_BAD_REQUEST, f"message larger than {MAX_MESSAGE_BYTES} bytes")
    try:
        obj = json.loads(raw)
    except (ValueError, UnicodeDecodeError):
        raise ProtocolError(E_BAD_REQUEST, "message is not valid JSON") from None
    if not isinstance(obj, dict):
        raise ProtocolError(E_BAD_REQUEST, "message must be a JSON object")
    return obj


def _id_of(obj: dict[str, Any]) -> str | None:
    v = obj.get("id")
    return v if isinstance(v, str) and 0 < len(v) <= 64 else None


def parse_hello(raw: str | bytes) -> Hello:
    obj = _loads(raw)
    if obj.get("type") != "hello":
        raise ProtocolError(E_UNAUTHORIZED, "the first message must be hello", _id_of(obj))
    try:
        return Hello.model_validate(obj)
    except ValidationError:
        raise ProtocolError(E_BAD_REQUEST, "invalid hello", _id_of(obj)) from None


def parse_command(raw: str | bytes) -> Any:
    obj = _loads(raw)
    t = obj.get("type")
    if t == "hello":
        raise ProtocolError(E_BAD_REQUEST, "already authenticated", _id_of(obj))
    try:
        return _COMMAND_ADAPTER.validate_python(obj)
    except ValidationError as e:
        first = e.errors()[0]
        where = ".".join(str(p) for p in first["loc"][1:]) or "message"
        kind = first["type"]
        if kind == "union_tag_invalid" or kind == "union_tag_not_found":
            raise ProtocolError(E_BAD_REQUEST, "unknown message type", _id_of(obj)) from None
        raise ProtocolError(E_BAD_REQUEST, f"invalid {where}: {first['msg']}", _id_of(obj)) from None


# ---- server -> client messages ----
def make_ack(msg_id: str, result: dict[str, Any] | None = None) -> dict[str, Any]:
    return {"v": PROTOCOL_VERSION, "type": "ack", "id": msg_id, "ok": True, "result": result or {}}


def make_error(msg_id: str | None, code: str, message: str) -> dict[str, Any]:
    out: dict[str, Any] = {"v": PROTOCOL_VERSION, "type": "error", "code": code, "message": message}
    if msg_id is not None:
        out["id"] = msg_id
    return out


# ---- binary audio frames (service -> client) ----
FLAG_PREROLL = 0x01  # captured before streaming began (held locally until the renderer was ready)
FLAG_LOOKBACK = 0x02  # captured before the wake detection instant (the bounded look-back window)
FLAG_FIRST = 0x04  # first frame delivered for this capture

_HEADER = struct.Struct("<4sBBHIIQI")
HEADER_BYTES = _HEADER.size  # 28
MAGIC = b"UAF1"
assert HEADER_BYTES == 28


@dataclass(frozen=True)
class AudioFrame:
    capture_id: int
    seq: int
    flags: int
    captured_at_ms: int  # milliseconds since service start, start of the frame
    pcm: bytes  # int16 little-endian mono, FRAME_SAMPLES samples

    def encode(self) -> bytes:
        return _HEADER.pack(MAGIC, PROTOCOL_VERSION, self.flags, 0, self.capture_id, self.seq, self.captured_at_ms, len(self.pcm)) + self.pcm


def decode_frame(data: bytes) -> AudioFrame:
    if len(data) < HEADER_BYTES:
        raise ValueError("frame shorter than header")
    magic, version, flags, reserved, capture_id, seq, at, size = _HEADER.unpack_from(data)
    if magic != MAGIC or version != PROTOCOL_VERSION or reserved != 0:
        raise ValueError("bad frame header")
    payload = data[HEADER_BYTES:]
    if len(payload) != size:
        raise ValueError("payload size mismatch")
    return AudioFrame(capture_id, seq, flags, at, payload)
