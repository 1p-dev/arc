/**
 * The two questions the standing check asks about a seat's holder, kept apart
 * from the reads so each answer can be tested on its own: does the holder's
 * session still exist, and is its agent still a local one here.
 *
 * Both must tell a read that failed from a definite no, because a definite no
 * ends the key for good (`standing.ts`). The ordinary session lookup catches
 * every error and answers "no entry" (`resolveSessionEntryByKey` in
 * `config/sessions/store.ts`), so a busy or locked store, or one not yet open
 * during the boot sweep, would read as a deleted session. A missing entry is
 * therefore confirmed with the strict reader, which says `unavailable` rather
 * than `missing` when it could not look; that is thrown, and the request is
 * refused with nothing ended.
 */

import { isRegisteredAgentId } from "../agents/agent-scope.js";
import type { AgentLocalResourcePrincipal } from "../canon/agent-local-resource-principal.js";
import type { PlayerOneConfig } from "../config/types.player-one.js";
import { DEFAULT_AGENT_ID } from "../routing/session-key.js";
import type { SeatAgentStatus } from "./decide.js";

/** What the strict session reader can answer (`getSessionEntryStrict`). */
export type StrictSessionRead = { state: "found" | "missing" | "corrupt" | "unavailable" };

export class SessionStoreUnavailableError extends Error {
  constructor() {
    super("the session store could not be read, so whether the seat's session exists is unknown");
    this.name = "SessionStoreUnavailableError";
  }
}

/**
 * Whether the holder's session row exists. An entry the lookup found is
 * enough; a missing one is believed only when the strict reader says
 * `missing`. A corrupt row still exists. Throws when the store cannot answer.
 */
export function sessionStillExists(found: unknown, strictRead: () => StrictSessionRead): boolean {
  if (found !== undefined && found !== null) {
    return true;
  }
  const read = strictRead();
  if (read.state === "unavailable") {
    throw new SessionStoreUnavailableError();
  }
  return read.state !== "missing";
}

/**
 * What the seat's agent is here. `main` cannot be deleted (`agents.delete`
 * refuses it), so a config whose `agents.list` leaves it out has not removed
 * it and its sessions still run; any other id no registration names is a
 * deleted agent. The principal of an unregistered id would read `local`
 * (`resolveAgentLocalResourcePrincipal`), so registration is asked first.
 */
export function seatAgentStatus(
  cfg: PlayerOneConfig,
  agentId: string,
  principalOf: (agentId: string) => AgentLocalResourcePrincipal,
): SeatAgentStatus {
  const registered = agentId === DEFAULT_AGENT_ID || isRegisteredAgentId(cfg, agentId);
  return registered ? principalOf(agentId) : "unregistered";
}
