"""The wire vocabulary the voice-bot shares with an Easy runtime.

One voice-bot serves a whole cluster. That is the constraint everything in this
module answers to: a single process talks to gateways of several versions at
once, so it cannot pick a spelling. A 0.3.171-era gateway knows only the
OpenClaw names; a current one prefers the Easy names and accepts both.

So every paired header goes out in BOTH spellings, with identical values. The
old gateway reads the twin it knows and drops the other -- its forwarding loop
is an allow-list keyed on the ``x-openclaw-`` prefix, not a validator, so an
unknown header is ignored rather than refused (``plugin/src/voice-tunnel.ts``
lines 268-272 at tag v0.3.171; the same loop in the current runtime is
``runtime/src/voice/tunnel.ts``, widened to carry both prefixes through). A new
gateway sees both twins of one request and prefers the Easy value, which is the
same value.

The same rule covers the environment and the chat target: the Easy name is
canonical, the OpenClaw name is an alias that keeps working, and the pairing
lives here rather than at each read site. The runtime's own half of this
vocabulary is ``runtime/src/canon/wire-headers.ts`` and
``runtime/src/canon/env-names.ts``; keep the two tables in step.
"""

from __future__ import annotations

import os
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:  # pragma: no cover - typing only, and it would be a cycle
    from voice_bot.models import SessionDescriptor

EASY_HEADER_PREFIX = "x-easy-"
LEGACY_HEADER_PREFIX = "x-openclaw-"

# Paired header suffixes. Each goes out under both prefixes.
SESSION_KEY_SUFFIX = "session-key"
AGENT_ID_SUFFIX = "agent-id"
TRANSPORT_SUFFIX = "transport"
VOICE_MODEL_SUFFIX = "voice-model"
VOICE_MODEL_PROVIDER_SUFFIX = "voice-model-provider"

# Born Easy: the Model Router surface header never had an OpenClaw spelling, so
# there is no twin to send. The runtime reads this header and nothing else to
# mark a request as a live call -- without it every spoken turn resolves as
# `surface=api` and a `surface=voice` routing rule only ever reaches the
# runtime-side prime turn.
ROUTING_SURFACE_HEADER = f"{EASY_HEADER_PREFIX}routing-surface"

# The OpenAI SDK requires an api_key, and the tunnel does not use it: the
# gateway rebuilds `Authorization` from its own token before proxying to
# `/v1/chat/completions` and copies only the `x-easy-*` / `x-openclaw-*`
# headers, so this string is never matched by anything at either end. Verified
# against v0.3.171 as well as the current runtime before it was renamed.
TUNNEL_API_KEY = "easy-tunnel"

# The chat target. `easy` is canonical; `openclaw` is the same target under its
# old name and keeps working, because it is set by env in deployments that are
# already running.
EASY_CHAT_TARGET = "easy"
LEGACY_CHAT_TARGET = "openclaw"


def paired_header(suffix: str, value: str) -> dict[str, str]:
    """One header suffix in both spellings, same value."""
    return {
        f"{EASY_HEADER_PREFIX}{suffix}": value,
        f"{LEGACY_HEADER_PREFIX}{suffix}": value,
    }


def gateway_headers(
    session: SessionDescriptor,
    *,
    include_voice_model: bool = False,
) -> dict[str, str]:
    """The headers for a call to an Easy runtime through the tunnel.

    ``include_voice_model`` is off by default because the two callers differ:
    a spoken turn carries the per-call voice model pin, the transcript flush
    that only persists history does not.
    """
    headers: dict[str, str] = {
        **paired_header(SESSION_KEY_SUFFIX, session.session_key),
        **paired_header(AGENT_ID_SUFFIX, session.agent_id),
        **paired_header(TRANSPORT_SUFFIX, "voice"),
        ROUTING_SURFACE_HEADER: "voice",
    }

    if include_voice_model and session.voice_model:
        headers.update(paired_header(VOICE_MODEL_SUFFIX, session.voice_model))
        if session.voice_model_provider:
            headers.update(
                paired_header(VOICE_MODEL_PROVIDER_SUFFIX, session.voice_model_provider)
            )

    return headers


def read_env(easy_name: str, legacy_name: str | None = None) -> str | None:
    """Read an environment value under the Easy name, then the OpenClaw one.

    The Easy spelling wins when both are set: it is the one this build asks
    for, and a deployment that has migrated must not be overruled by a legacy
    variable it forgot to remove.
    """
    value = os.getenv(easy_name)
    if value is not None:
        return value
    if legacy_name is None:
        return None
    return os.getenv(legacy_name)


def gateway_token() -> str | None:
    """The runtime's gateway token, under either spelling."""
    return read_env("EASY_GATEWAY_TOKEN", "OPENCLAW_GATEWAY_TOKEN")


def normalise_chat_target(raw: Any) -> str:
    """Canonicalise VOICE_CHAT_TARGET. `openclaw` means `easy`."""
    value = str(raw or "").strip().lower()
    if value == LEGACY_CHAT_TARGET:
        return EASY_CHAT_TARGET
    return value


def is_easy_target(target: Any) -> bool:
    """Is this the Easy runtime target, under either name?

    Used at the comparison sites rather than normalising once, because a
    ``ChatConfig`` can be built directly (tests, and any caller that does not
    go through ``load_config``) and both names must mean the same thing
    wherever the comparison is made.
    """
    return normalise_chat_target(target) == EASY_CHAT_TARGET
