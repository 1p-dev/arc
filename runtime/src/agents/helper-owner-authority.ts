import { loadSessionEntry } from "../gateway/session-utils.js";
import { type TurnOrigin, turnIsInside } from "../sessions/message-origin.js";
import { stampSessionOwnerAuthority } from "./command/session-store.js";
import type { SessionOwnerAuthoritySource } from "./session-owner-authority.js";
/**
 * A helper the operator's own chat starts carries the operator's owner flag (the Arc lead's decision of
 * 15 Dec 2026 under Frank's rule of 7 Dec: "Who may act comes down to one owner flag, set when the operator writes
 * and carried to everything it starts").
 *
 * Owner authority is the session's (`session-owner-authority.ts`). A helper's turns run on the runtime's own
 * write-scoped client, which carries none, and a new helper's row has no stamp, so every helper resolved `none` and
 * lost the owner-only tools (`nodes` among them) while its turns were inside by their origin. That is why a helper of
 * the operator's chat could run `exec host=node` (the device rule reads the origin, `operator-devices.ts`) but was
 * refused `oc_nodes` ("owner-only") on the same paired computer.
 *
 * So the start stamps the helper's row when, and only when, the turn starting it is the operator's own:
 *
 *   - its run holds owner authority through the connection or the session's stamp. Never `delegated` (a harness under
 *     its key's owner switch) or `owner-turn` (the owner's one message in a chat another instance opened): neither
 *     mints a stamp on its own session (`shouldStampSessionOwnerAuthority`), so neither mints one on a helper;
 *   - and its origin is inside (`turnIsInside`): the operator's, verified; the operator's work handed on through a
 *     teammate stays the operator's. Its session must pass that origin on (not `sessionRefused`): the owner writing
 *     in a group, contact, hosted or sandboxed agent's chat starts helpers that get nothing. A phone call, a channel stranger, a hook, an API client, a scheduled job with no
 *     inside maker, another instance, and anything one of them passed on, start helpers that get nothing.
 *
 * The facts are the run's own, read server-side where the tool was built; nothing a caller sends can set them, and
 * the stamp is written in-process, never through `sessions.patch`, so no write-scoped client can mint it.
 */

/** The starting run's facts, as the tool that starts the helper holds them. */
export type HelperStarterAuthority = {
  senderIsOwner?: boolean;
  ownerAuthoritySource?: SessionOwnerAuthoritySource;
  /** The starting turn's origin, as the run holds it. */
  origin?: TurnOrigin;
};

/** Pure. Whether a helper this turn starts carries the operator's owner flag. */
export function helperInheritsOwnerAuthority(starter: HelperStarterAuthority): boolean {
  if (starter.senderIsOwner !== true) {
    return false;
  }
  if (
    starter.ownerAuthoritySource !== "connection" &&
    starter.ownerAuthoritySource !== "session-stamp" &&
    starter.ownerAuthoritySource !== "queued-owner"
  ) {
    return false;
  }
  // Its session must also pass an inside origin on: the owner's own message in a group, contact, hosted or sandboxed
  // agent's chat is inside by its origin but is never the operator's own chat (`turnOriginHasOwnerFlag`), and a turn
  // whose owner authority was withheld (e.g. a waking harness notice) never stamps a helper.
  return (
    starter.origin !== undefined &&
    starter.origin.sessionRefused !== true &&
    starter.origin.ownerAuthorityWithheld !== true &&
    turnIsInside(starter.origin)
  );
}

export type HelperOwnerAuthorityDeps = {
  storePathFor: (sessionKey: string) => string | undefined;
  stamp: (params: { storePath: string; sessionKey: string }) => Promise<boolean>;
};

const DEFAULT_DEPS: HelperOwnerAuthorityDeps = {
  storePathFor: (sessionKey) => loadSessionEntry(sessionKey).storePath,
  stamp: (params) => stampSessionOwnerAuthority(params),
};

/**
 * Stamps a helper's row with the owner flag when its starter carries it. Call once the row exists and before its
 * first turn. Returns whether this call wrote the stamp (a row that does not exist is left alone); a failure is the
 * caller's to log, and leaves the helper without it (fails closed).
 */
export async function stampHelperOwnerAuthority(
  params: { helperSessionKey: string; starter: HelperStarterAuthority },
  deps: HelperOwnerAuthorityDeps = DEFAULT_DEPS,
): Promise<boolean> {
  if (!helperInheritsOwnerAuthority(params.starter)) {
    return false;
  }
  const storePath = deps.storePathFor(params.helperSessionKey);
  if (!storePath) {
    return false;
  }
  return await deps.stamp({ storePath, sessionKey: params.helperSessionKey });
}
