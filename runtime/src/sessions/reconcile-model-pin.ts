// A chat's pin, brought up to date where it is read: a superseded model moves
// to its successor, and a model pinned on a per-token key moves to the
// subscription the operator's provider order puts first. Both moves rewrite the
// entry in hand at once and persist that one entry off the caller's path,
// through a locked point update that only replaces it while it still names the
// old pin, so an operator's pick made in between always wins.
//
// ONE entry point for every reader: the two turn paths (commands/agent.ts and
// auto-reply/reply/model-selection.ts) and the chat's own read when the page
// opens it (gateway/server-methods/chat.ts resolveChatActivitySnapshot and
// chat.history), so the chip shows what the next turn will actually run. The
// order is the superseded move first, then the provider move on its result.

import type { PlayerOneConfig } from "../config/config.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { preferSubscriptionForSessionModelPin, returnMovedPinWhenUnlisted } from "./subscription-preferred-pin.js";
import { supersedeSessionModelPin } from "./superseded-model-pin.js";

/** Returns true when either move changed the entry. No scan and no store read: only `entry` is touched. */
export function reconcileSessionModelPin(params: {
  entry: SessionEntry | undefined;
  cfg: PlayerOneConfig | undefined;
  storePath?: string;
  sessionKey?: string;
}): boolean {
  // Harness chats store their model on `acp.runtimeOptions.model` beside the pin:
  // rewriting `providerOverride`/`modelOverride` alone would leave the two out of step.
  if (!params.entry || params.entry.acp) {
    return false;
  }
  const superseded = supersedeSessionModelPin({
    entry: params.entry,
    storePath: params.storePath,
    sessionKey: params.sessionKey,
  });
  // A moved pin whose plan left the routing list goes back first, so the move below asks afresh (and is refused).
  const returned = returnMovedPinWhenUnlisted({
    entry: params.entry,
    storePath: params.storePath,
    sessionKey: params.sessionKey,
  });
  const moved = preferSubscriptionForSessionModelPin(params);
  return superseded || returned || moved;
}
