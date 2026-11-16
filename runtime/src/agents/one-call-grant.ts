/**
 * The grant the operator's yes on a one-call card writes, and the one call it
 * was for spends (agents/one-call-model.ts): per kind, row and holder, case
 * aside. The holder is the chat the card was raised in, so another agent, or
 * the same agent in another chat, cannot spend a yes given to this one; a
 * card with no chat on record is held by its agent (`agent:<id>`). It sits in
 * the routing store's pin grants under its own prefix, so a pin never spends
 * a one-call yes and a one-call never spends a pin's.
 */
export function oneCallGrantKey(kind: string, key: string, holder: string): string {
  return `once:${kind}:${key.trim().toLowerCase()}|${holder.trim().toLowerCase()}`;
}

/** Who may spend a one-call yes for a call from `sessionKey`: that chat first, then its agent. */
export function oneCallGrantHolders(sessionKey: string | undefined, agentId: string | undefined): string[] {
  return [sessionKey?.trim(), agentId?.trim() ? `agent:${agentId.trim()}` : undefined].filter(
    (holder): holder is string => Boolean(holder),
  );
}
