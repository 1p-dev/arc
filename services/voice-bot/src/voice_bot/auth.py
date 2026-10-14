"""Who may act for a gateway on the shared voice-bot.

One voice-bot serves every tenant on a cluster, and its tunnel and HTTP
endpoints are reachable from the public voice host. What decides who may do
what:

- The tunnel (`/tunnel`). A runtime names itself with a gateway id that is a
  hash of a secret it sends alongside, so the pair can be checked without
  knowing anything about the tenant. The runtime sends `credential`, the HMAC
  of its token below, with `gatewayId = sha256(credential)[:32]`, so its token
  never leaves the tenant. Earlier runtimes (every release to 0.3.283) send
  `token`, the runtime token itself, with `gatewayId = sha256(token)[:16]`; the
  voice-bot derives the same credential from it. The two id lengths never overlap, so neither
  form can claim an id of the other, and a call started under one id of a
  runtime follows it to the other (tunnel/registry.py).
- `/start`. A runtime that announces `start-proof-v1` on its tunnel signs each
  start with its tunnel credential, over the gateway id, the agent, the chat
  and an expiry, so only that gateway can start calls on itself. Runtimes that
  do not announce it send the cluster-wide `VOICE_AUTH_SECRET` token, which
  binds only the chat.
- `/end` and `/calls`. A call's own unguessable ids are the capability: the
  voice-bot's `sessionId` from `/start`, or the runtime's `instanceId`. The
  session key and call id are predictable and authorise nothing.

`VOICE_AUTH_MODE` decides what a failed check does: `off` skips these checks,
`warn` (the default) logs one line for each check that would refuse and
refuses nothing, and `enforce` refuses. The line names the check, a reason code
and the gateway id, never a token.

The two labels below are also in the runtime (`runtime/src/voice/gateway-identity.ts`);
the shared test vector in `tests/test_voice_auth.py` and
`runtime/src/voice/tunnel.test.ts` fails when they drift apart.
"""

from __future__ import annotations

import hashlib
import hmac
import logging
import re
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any

logger = logging.getLogger(__name__)

AUTH_MODE_OFF = "off"
AUTH_MODE_WARN = "warn"
AUTH_MODE_ENFORCE = "enforce"
AUTH_MODES = (AUTH_MODE_OFF, AUTH_MODE_WARN, AUTH_MODE_ENFORCE)
DEFAULT_AUTH_MODE = AUTH_MODE_WARN

# What a runtime announces on its tunnel when it signs its own starts.
START_PROOF_CAPABILITY = "start-proof-v1"

# Stored formats, shared byte for byte with the runtime's
# voice/gateway-identity.ts. They keep the spelling they were first written
# with for good (operator ruling 45, planning/rename-player-one/PLAN.md):
# renaming them would orphan every credential and signed start in flight.
TUNNEL_CREDENTIAL_LABEL = "easy-voice-bot-credential-v1"
START_PROOF_LABEL = "easy-voice-start-v1"

TOKEN_GATEWAY_ID_LENGTH = 16
CREDENTIAL_GATEWAY_ID_LENGTH = 32

# A voice token is good from its minting until at most five minutes ahead.
VOICE_TOKEN_MAX_AHEAD_SECONDS = 300

_LOG_UNSAFE = re.compile(r"[^A-Za-z0-9._:-]")


def parse_auth_mode(raw: str | None) -> str:
    value = (raw or "").strip().lower()
    return value if value in AUTH_MODES else DEFAULT_AUTH_MODE


def log_safe(value: Any) -> str:
    """A claimed id is caller-controlled: keep log lines one line and short."""
    if value is None or value == "":
        return "-"
    return _LOG_UNSAFE.sub("?", str(value))[:80]


def refuse(mode: str, check: str, reason: str, gateway_id: Any) -> bool:
    """Record a failed check and say whether to refuse the request.

    `off` neither logs nor refuses; `warn` logs and lets the request through;
    `enforce` logs and refuses.
    """
    if mode == AUTH_MODE_OFF:
        return False
    enforce = mode == AUTH_MODE_ENFORCE
    logger.warning(
        "voice-auth %s: check=%s reason=%s gateway=%s",
        "refused" if enforce else "would refuse",
        check,
        reason,
        log_safe(gateway_id),
    )
    return enforce


def _bytes(value: str) -> bytes:
    # JSON can carry a lone surrogate, which plain UTF-8 refuses to encode;
    # it must fail a comparison, not raise.
    return value.encode("utf-8", "surrogatepass")


def constant_time_equal(a: str, b: str) -> bool:
    return hmac.compare_digest(_bytes(a), _bytes(b))


def _sha256_hex(value: str) -> str:
    return hashlib.sha256(_bytes(value)).hexdigest()


def tunnel_credential_from_token(token: str) -> str:
    """The per-gateway key both sides derive from the runtime token."""
    return hmac.new(_bytes(token), _bytes(TUNNEL_CREDENTIAL_LABEL), hashlib.sha256).hexdigest()


@dataclass(frozen=True)
class TunnelAuth:
    verified: bool
    # Why the tunnel is not verified; None when it is.
    reason: str | None = None
    # The per-gateway key that signs this gateway's starts. Only a verified
    # tunnel has one; the runtime token itself is never kept.
    credential: str | None = None
    capabilities: frozenset[str] = field(default_factory=frozenset)


def verify_tunnel_auth(message: dict[str, Any], gateway_id: str) -> TunnelAuth:
    """Check that the tunnel's auth message proves the gateway id it claims."""
    raw_capabilities = message.get("capabilities")
    capabilities = frozenset(
        item.strip()
        for item in (raw_capabilities if isinstance(raw_capabilities, list) else [])
        if isinstance(item, str) and item.strip()
    )

    credential = message.get("credential")
    if isinstance(credential, str) and credential:
        expected = _sha256_hex(credential)[:CREDENTIAL_GATEWAY_ID_LENGTH]
        if len(gateway_id) != CREDENTIAL_GATEWAY_ID_LENGTH or not constant_time_equal(expected, gateway_id):
            return TunnelAuth(False, "credential_id_mismatch", capabilities=capabilities)
        return TunnelAuth(True, credential=credential, capabilities=capabilities)

    token = message.get("token")
    if isinstance(token, str) and token:
        expected = _sha256_hex(token)[:TOKEN_GATEWAY_ID_LENGTH]
        if len(gateway_id) != TOKEN_GATEWAY_ID_LENGTH or not constant_time_equal(expected, gateway_id):
            return TunnelAuth(False, "token_id_mismatch", capabilities=capabilities)
        return TunnelAuth(
            True,
            credential=tunnel_credential_from_token(token),  # secret-scan-ok: derived at runtime
            capabilities=capabilities,
        )

    return TunnelAuth(False, "missing_token", capabilities=capabilities)


def parse_voice_expires(raw: Any) -> int | None:
    try:
        return int(raw)
    except (TypeError, ValueError, OverflowError):
        return None


def _fresh(expires: int) -> bool:
    now = int(datetime.now(timezone.utc).timestamp())
    return now <= expires <= now + VOICE_TOKEN_MAX_AHEAD_SECONDS


def verify_voice_token(secret: str, session_key: str, token: str, expires: int) -> bool:
    """The shared-secret token: an HMAC-SHA256 of "sessionKey:expires" keyed by the shared secret."""
    if not _fresh(expires):
        return False
    expected = hmac.new(_bytes(secret), _bytes(f"{session_key}:{expires}"), hashlib.sha256).hexdigest()
    return constant_time_equal(expected, str(token))


def sign_start(
    credential: str,
    *,
    gateway_id: str,
    agent_id: str,
    session_key: str,
    expires: int,
) -> str:
    message = "\n".join([START_PROOF_LABEL, gateway_id, agent_id, session_key, str(expires)])
    return hmac.new(_bytes(credential), _bytes(message), hashlib.sha256).hexdigest()


def verify_start_proof(
    credential: str,
    *,
    gateway_id: str,
    agent_id: str,
    session_key: str,
    token: str,
    expires: int,
) -> bool:
    """The gateway's own token for one start: bound to its id, the agent and the chat."""
    if not _fresh(expires):
        return False
    expected = sign_start(
        credential,
        gateway_id=gateway_id,
        agent_id=agent_id,
        session_key=session_key,
        expires=expires,
    )
    return constant_time_equal(expected, str(token))
