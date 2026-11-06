"""Who may act for a gateway on the shared voice-bot.

One voice-bot serves every tenant on a cluster, and its tunnel and HTTP
endpoints are reachable from the public voice host. Each check below refuses
whatever it cannot prove; nothing lets a failed check through.

- The tunnel (`/tunnel`). A runtime sends `credential`, an HMAC of its runtime
  token, and names itself with `gatewayId = sha256(credential)[:32]`, so the
  pair can be checked without knowing anything about the tenant, and the token
  never leaves the tenant (`runtime/src/voice/gateway-identity.ts`).
- `/start`. The runtime signs each start with that credential, over the gateway
  id, the agent, the chat and an expiry (`voiceTokenV2`), so only that runtime
  can start calls on itself, and only while its tunnel is connected.
- `/end` and `/calls`. A call's own unguessable ids are the capability: the
  voice-bot's `sessionId` from `/start`, or the runtime's `instanceId`. The
  session key and call id are predictable and authorise nothing.

A refusal logs one line that names the check, a reason code and the gateway id,
never a secret.

The start label below is also in the runtime (`runtime/src/voice/gateway-identity.ts`);
the shared test vector in `tests/test_voice_auth.py` and
`runtime/src/voice/tunnel.test.ts` fails when the two drift apart.
"""

from __future__ import annotations

import hashlib
import hmac
import logging
import re
from datetime import datetime, timezone
from typing import Any

logger = logging.getLogger(__name__)

# A stored format, shared byte for byte with the runtime's
# voice/gateway-identity.ts. It keeps the spelling it was first written with
# for good (operator ruling 45, private-repo/1p/plans/rename-player-one/PLAN.md): renaming
# it would orphan every signed start in flight.
START_PROOF_LABEL = "easy-voice-start-v1"

# Hex characters in a gateway id: the start of sha256(credential).
GATEWAY_ID_LENGTH = 32

# A voice token is good from its minting until at most five minutes ahead.
VOICE_TOKEN_MAX_AHEAD_SECONDS = 300

_LOG_UNSAFE = re.compile(r"[^A-Za-z0-9._:-]")


def log_safe(value: Any) -> str:
    """A claimed id is caller-controlled: keep log lines one line and short."""
    if value is None or value == "":
        return "-"
    return _LOG_UNSAFE.sub("?", str(value))[:80]


def log_refusal(check: str, reason: str, gateway_id: Any) -> None:
    """Record a refused request: the check, why, and the gateway it named."""
    logger.warning(
        "voice-auth refused: check=%s reason=%s gateway=%s",
        check,
        reason,
        log_safe(gateway_id),
    )


def _bytes(value: str) -> bytes:
    # JSON can carry a lone surrogate, which plain UTF-8 refuses to encode;
    # it must fail a comparison, not raise.
    return value.encode("utf-8", "surrogatepass")


def constant_time_equal(a: str, b: str) -> bool:
    return hmac.compare_digest(_bytes(a), _bytes(b))


def _sha256_hex(value: str) -> str:
    return hashlib.sha256(_bytes(value)).hexdigest()


def tunnel_refusal(message: dict[str, Any], gateway_id: str) -> str | None:
    """Why the tunnel's auth message does not prove the gateway id it claims.

    None when it does: the message carries a credential whose hash is the id.
    """
    credential = message.get("credential")
    if not isinstance(credential, str) or not credential:
        return "missing_credential"
    expected = _sha256_hex(credential)[:GATEWAY_ID_LENGTH]
    if len(gateway_id) != GATEWAY_ID_LENGTH or not constant_time_equal(expected, gateway_id):
        return "credential_id_mismatch"
    return None


def parse_voice_expires(raw: Any) -> int | None:
    try:
        return int(raw)
    except (TypeError, ValueError, OverflowError):
        return None


def _fresh(expires: int) -> bool:
    now = int(datetime.now(timezone.utc).timestamp())
    return now <= expires <= now + VOICE_TOKEN_MAX_AHEAD_SECONDS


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
