from __future__ import annotations

import logging
import time
from typing import TYPE_CHECKING, Callable

from voice_bot.auth import DEFAULT_AUTH_MODE, constant_time_equal, log_safe, refuse

if TYPE_CHECKING:
    from voice_bot.tunnel.connection import TunnelConnection

logger = logging.getLogger(__name__)

# Credentials remembered per gateway id, so a second, different credential for
# an id is noticed even while its gateway is offline. Bounded: past this many,
# the NEWEST entry whose gateway is not connected is forgotten first, so a
# flood of throwaway ids evicts its own entries rather than the long-standing
# ones; an id whose runtime is connected under its other id is kept.
MAX_PINNED_GATEWAYS = 10_000

# How long after a runtime's tunnel closed a call started under that id may
# still reach the runtime under its other id (`get_for_call`).
ALIAS_TTL_SECONDS = 3 * 60 * 60


class TunnelRegistry:
    """Maps gateway IDs to their active tunnel connections.

    A runtime's id changed form once: a hash of its token, then a hash of the
    credential derived from that token. An upgrade or a rollback therefore
    restarts a runtime under a new id with the same credential. `get` answers
    for the id itself and is what starts a call. `get_for_call` also follows a
    call already in progress to the runtime's tunnel under its other id, the
    way a call follows a runtime that restarts under the same id. Both ids are
    proven: the earlier one when it connected here, the other one now.
    """

    def __init__(self, clock: Callable[[], float] = time.monotonic) -> None:
        self._clock = clock
        self._tunnels: dict[str, TunnelConnection] = {}
        self._pins: dict[str, str] = {}
        # A live verified tunnel for each credential.
        self._by_credential: dict[str, TunnelConnection] = {}
        # When each verified id's tunnel closed, for `get_for_call`'s expiry.
        self._closed_at: dict[str, float] = {}

    def register(
        self,
        gateway_id: str,
        conn: TunnelConnection,
        *,
        auth_mode: str = DEFAULT_AUTH_MODE,
    ) -> bool:
        """Make `conn` the gateway's tunnel. False when the auth mode refuses it.

        A gateway id is a hash of the gateway's own secret, so a reconnect
        presents the credential pinned for its id. A different credential for
        the id, or an unverified tunnel in place of a verified one, is not a
        reconnect.
        """
        prev = self._tunnels.get(gateway_id)
        pin = False
        if conn.verified and conn.credential:
            pinned = self._pins.get(gateway_id)
            if pinned is None:
                pin = True
            elif not constant_time_equal(pinned, conn.credential):
                if refuse(auth_mode, "tunnel", "credential_conflict", gateway_id):
                    return False
        elif prev is not None and prev.verified:
            if refuse(auth_mode, "tunnel", "unverified_replaces_verified", gateway_id):
                return False

        if prev is not None and prev is not conn:
            logger.warning("replacing existing tunnel for gateway %s", log_safe(gateway_id))
        self._tunnels[gateway_id] = conn
        self._closed_at.pop(gateway_id, None)
        if conn.verified and conn.credential:
            self._by_credential[conn.credential] = conn
        if pin:
            # After the tunnel is live, so the overflow never evicts its own pin.
            self._pin(gateway_id, conn.credential)
        logger.info(
            "tunnel registered: gateway=%s verified=%s (total=%d)",
            log_safe(gateway_id),
            conn.verified,
            len(self._tunnels),
        )
        return True

    def unregister(self, gateway_id: str, conn: TunnelConnection) -> None:
        """Drop `conn`, and only `conn`: a newer tunnel for the id stays."""
        if conn.credential and self._by_credential.get(conn.credential) is conn:
            # Another live tunnel of the same runtime (its other id, during an
            # overlapping restart) takes over the calls that follow it.
            other = next(
                (
                    live
                    for live in self._tunnels.values()
                    if live is not conn
                    and live.verified
                    and live.credential
                    and constant_time_equal(live.credential, conn.credential)
                ),
                None,
            )
            if other is not None:
                self._by_credential[conn.credential] = other
            else:
                del self._by_credential[conn.credential]
        if self._tunnels.get(gateway_id) is not conn:
            return
        del self._tunnels[gateway_id]
        if conn.verified and conn.credential:
            self._closed_at[gateway_id] = self._clock()
        logger.info("tunnel unregistered: gateway=%s (total=%d)", log_safe(gateway_id), len(self._tunnels))

    def _pin(self, gateway_id: str, credential: str) -> None:
        self._pins[gateway_id] = credential
        if len(self._pins) <= MAX_PINNED_GATEWAYS:
            return
        for candidate in reversed(list(self._pins)):
            if len(self._pins) <= MAX_PINNED_GATEWAYS:
                break
            if candidate in self._tunnels:
                continue
            if self._pins[candidate] in self._by_credential:
                # Its runtime is connected under its other id: a call in
                # progress may be following it.
                continue
            del self._pins[candidate]
            self._closed_at.pop(candidate, None)

    def get(self, gateway_id: str) -> TunnelConnection | None:
        """The tunnel connected under `gateway_id` itself. What a new call is started on."""
        return self._tunnels.get(gateway_id)

    def get_for_call(self, gateway_id: str) -> TunnelConnection | None:
        """The tunnel that serves a call already in progress under `gateway_id`.

        The id's own tunnel, or, for up to ALIAS_TTL_SECONDS after it closed,
        the runtime's tunnel under its other id. Never used to start a call.
        """
        conn = self._tunnels.get(gateway_id)
        if conn is not None:
            return conn
        closed_at = self._closed_at.get(gateway_id)
        if closed_at is None or self._clock() - closed_at > ALIAS_TTL_SECONDS:
            return None
        credential = self._pins.get(gateway_id)  # secret-scan-ok: looked up, not a value
        if credential is None:
            return None
        return self._by_credential.get(credential)

    def connected_ids(self) -> list[str]:
        return list(self._tunnels.keys())

    def status(self) -> list[dict]:
        """Each tunnel's health, without its gateway id: the id names a tenant
        and is what a start is addressed to, so it is not listed publicly."""
        return [conn.status_dict() for conn in self._tunnels.values()]


_registry: TunnelRegistry | None = None


def get_registry() -> TunnelRegistry:
    global _registry
    if _registry is None:
        _registry = TunnelRegistry()
    return _registry
