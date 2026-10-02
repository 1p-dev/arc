from __future__ import annotations

import logging
from typing import TYPE_CHECKING

from voice_bot.auth import DEFAULT_AUTH_MODE, constant_time_equal, log_safe, refuse

if TYPE_CHECKING:
    from voice_bot.tunnel.connection import TunnelConnection

logger = logging.getLogger(__name__)

# Credentials remembered per gateway id, so a second, different credential for
# an id is noticed even while its gateway is offline. Bounded: past this many,
# the oldest entry whose gateway is not connected is forgotten first.
MAX_PINNED_GATEWAYS = 10_000


class TunnelRegistry:
    """Maps gateway IDs to their active tunnel connections."""

    def __init__(self) -> None:
        self._tunnels: dict[str, TunnelConnection] = {}
        self._pins: dict[str, str] = {}
        # The live verified tunnel for each credential, so a call started under
        # an earlier id of the same runtime still reaches it (`get`).
        self._by_credential: dict[str, TunnelConnection] = {}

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
        if conn.verified and conn.credential:
            pinned = self._pins.get(gateway_id)
            if pinned is None:
                self._pin(gateway_id, conn.credential)
            elif not constant_time_equal(pinned, conn.credential):
                if refuse(auth_mode, "tunnel", "credential_conflict", gateway_id):
                    return False
        elif prev is not None and prev.verified:
            if refuse(auth_mode, "tunnel", "unverified_replaces_verified", gateway_id):
                return False

        if prev is not None and prev is not conn:
            logger.warning("replacing existing tunnel for gateway %s", log_safe(gateway_id))
        self._tunnels[gateway_id] = conn
        if conn.verified and conn.credential:
            self._by_credential[conn.credential] = conn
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
            del self._by_credential[conn.credential]
        if self._tunnels.get(gateway_id) is not conn:
            return
        del self._tunnels[gateway_id]
        logger.info("tunnel unregistered: gateway=%s (total=%d)", log_safe(gateway_id), len(self._tunnels))

    def _pin(self, gateway_id: str, credential: str) -> None:
        self._pins[gateway_id] = credential
        while len(self._pins) > MAX_PINNED_GATEWAYS:
            idle = next((gid for gid in self._pins if gid not in self._tunnels), None)
            if idle is None:
                break
            del self._pins[idle]

    def get(self, gateway_id: str) -> TunnelConnection | None:
        """The tunnel that serves `gateway_id`.

        A runtime's id changed form once (sha256 of its token, then a hash of
        the credential derived from it), so an upgrade or a rollback restarts it
        under a new id with the same credential. A call started under the earlier
        id follows the runtime to its new tunnel, as a call follows a runtime
        that restarts under the same id. Both ids are proven: the earlier one
        when it connected here, the new one now.
        """
        conn = self._tunnels.get(gateway_id)
        if conn is not None:
            return conn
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
