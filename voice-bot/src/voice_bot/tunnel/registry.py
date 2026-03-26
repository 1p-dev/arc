from __future__ import annotations

import logging
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from voice_bot.tunnel.connection import TunnelConnection

logger = logging.getLogger(__name__)


class TunnelRegistry:
    """Maps gateway IDs to their active tunnel connections."""

    def __init__(self) -> None:
        self._tunnels: dict[str, TunnelConnection] = {}

    def register(self, gateway_id: str, conn: TunnelConnection) -> None:
        prev = self._tunnels.get(gateway_id)
        if prev is not None:
            logger.warning("replacing existing tunnel for gateway %s", gateway_id)
        self._tunnels[gateway_id] = conn
        logger.info("tunnel registered: gateway=%s (total=%d)", gateway_id, len(self._tunnels))

    def unregister(self, gateway_id: str) -> None:
        removed = self._tunnels.pop(gateway_id, None)
        if removed:
            logger.info("tunnel unregistered: gateway=%s (total=%d)", gateway_id, len(self._tunnels))

    def get(self, gateway_id: str) -> TunnelConnection | None:
        return self._tunnels.get(gateway_id)

    def connected_ids(self) -> list[str]:
        return list(self._tunnels.keys())

    def status(self) -> dict[str, dict]:
        return {
            gw_id: conn.status_dict()
            for gw_id, conn in self._tunnels.items()
        }


_registry: TunnelRegistry | None = None


def get_registry() -> TunnelRegistry:
    global _registry
    if _registry is None:
        _registry = TunnelRegistry()
    return _registry
