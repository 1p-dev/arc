from __future__ import annotations

import logging
from typing import TYPE_CHECKING

from voice_bot.auth import log_safe

if TYPE_CHECKING:
    from voice_bot.tunnel.connection import TunnelConnection

logger = logging.getLogger(__name__)


class TunnelRegistry:
    """Maps gateway ids to their live tunnel connections.

    Every tunnel here proved its gateway id when it connected: the id is a
    hash of the credential it sent (voice_bot/auth.py). A second tunnel under
    an id is therefore the same runtime reconnecting, and it replaces the
    first; a call in progress follows it there, because it looks its tunnel
    up by the id on every request.
    """

    def __init__(self) -> None:
        self._tunnels: dict[str, TunnelConnection] = {}

    def register(self, gateway_id: str, conn: TunnelConnection) -> None:
        """Make `conn` the gateway's tunnel."""
        prev = self._tunnels.get(gateway_id)
        if prev is not None and prev is not conn:
            logger.warning("replacing existing tunnel for gateway %s", log_safe(gateway_id))
        self._tunnels[gateway_id] = conn
        logger.info(
            "tunnel registered: gateway=%s (total=%d)",
            log_safe(gateway_id),
            len(self._tunnels),
        )

    def unregister(self, gateway_id: str, conn: TunnelConnection) -> None:
        """Drop `conn`, and only `conn`: a newer tunnel for the id stays."""
        if self._tunnels.get(gateway_id) is not conn:
            return
        del self._tunnels[gateway_id]
        logger.info("tunnel unregistered: gateway=%s (total=%d)", log_safe(gateway_id), len(self._tunnels))

    def get(self, gateway_id: str) -> TunnelConnection | None:
        """The tunnel connected under `gateway_id`."""
        return self._tunnels.get(gateway_id)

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
