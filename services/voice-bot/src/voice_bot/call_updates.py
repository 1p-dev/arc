"""The live realtime calls the runtime can send the agent's updates to (wire.CAPABILITY_FAST_VOICE_UPDATE).

A realtime call registers its voice model's ``tell_update`` under the call's
instance id while its pipeline runs (bot._run_realtime_session), and the
runtime's ``POST /calls/{call_id}/update`` reaches it here. The instance id is
the call's own unguessable id, the one /end and /calls/{call_id} take.
"""

from __future__ import annotations

from typing import Awaitable, Callable

Tell = Callable[[str], Awaitable[bool]]

_tellers: dict[str, Tell] = {}


def register_call(instance_id: str | None, tell: Tell) -> None:
    if instance_id:
        _tellers[instance_id] = tell


def unregister_call(instance_id: str | None, tell: Tell) -> None:
    # A bound method is a new object each time it is read, so the same one compares equal, not identical.
    if instance_id and _tellers.get(instance_id) == tell:
        _tellers.pop(instance_id, None)


async def tell_call(instance_id: str | None, text: str) -> bool | None:
    """Give the call's voice model the update: whether it took it, or None when no realtime call runs under that id."""
    tell = _tellers.get(instance_id or "")
    if tell is None:
        return None
    return await tell(text)
