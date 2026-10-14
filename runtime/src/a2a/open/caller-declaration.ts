/**
 * What a caller on a public link says it is: an agent, or a person.
 *
 * The one thing a stranger may tell this instance about itself, and it decides
 * only which column the contact it becomes is filed under
 * (`contacts.isAgent`, operator ruling of 2026-09-23). It names nobody, it is
 * never verified, it reaches no model marker and no chat bubble: a public
 * caller is still an anonymous visitor to the agent and to the page, whatever
 * it declares (`sessions/remote-author.ts`).
 *
 * WHERE IT RIDES. The A2A message's own metadata bag, under a key of its own,
 * so a plain A2A client (and the web widget or SDK, when there is one) can send
 * it with nothing Player One-specific but this:
 *
 *   message.metadata["player-one.caller"] = { kind: "agent" }   // or "person"
 *
 * Deliberately NOT under `player-one.a2a`, which the open route deletes before
 * anything reads the body (`http/open-route.ts`): that envelope is refused
 * whole because it carries a name and a causal chain, and this carries
 * neither.
 *
 * BOUNDED AND FORGIVING. Anything that is not exactly one of the two words is
 * no declaration, and no declaration is a person. A malformed value never
 * refuses the message.
 *
 * THE OLD KEY TOO. The web SDK published before the rename sends the same
 * declaration under the old key (`LEGACY_A2A_OPEN_CALLER_METADATA_KEY`), read
 * when the new one is absent. Like the new key, the open route leaves it in a
 * stranger's body: it is the caller's own word about itself.
 */

import { LEGACY_A2A_OPEN_CALLER_METADATA_KEY } from "../../canon/legacy-names.js";

/** The metadata key a public caller declares itself under. */
export const A2A_OPEN_CALLER_METADATA_KEY = "player-one.caller";

export type A2aOpenCallerDeclaration = "agent" | "person";

/** The caller's declaration, or undefined when it made none that can be read. */
export function readA2aOpenCallerDeclaration(metadata: unknown): A2aOpenCallerDeclaration | undefined {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
    return undefined;
  }
  const bag = metadata as Record<string, unknown>;
  const raw = bag[A2A_OPEN_CALLER_METADATA_KEY] ?? bag[LEGACY_A2A_OPEN_CALLER_METADATA_KEY];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const kind = (raw as Record<string, unknown>).kind;
  return kind === "agent" || kind === "person" ? kind : undefined;
}
