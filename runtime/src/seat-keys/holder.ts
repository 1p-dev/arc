/**
 * The question the standing check asks about a seat key's session, kept apart
 * from the read so its answer can be tested on its own: does the session
 * still exist.
 *
 * It must tell a read that failed from a definite no, because a definite no
 * ends the key for good (`standing.ts`). The ordinary session lookup catches
 * every error and answers "no entry" (`resolveSessionEntryByKey` in
 * `config/sessions/store.ts`), so a busy or locked store, or one not yet open
 * during the boot sweep, would read as a deleted session. A missing entry is
 * therefore confirmed with the strict reader, which says `unavailable` rather
 * than `missing` when it could not look; that is thrown, and the request is
 * refused with nothing ended.
 */

/** What the strict session reader can answer (`getSessionEntryStrict`). */
export type StrictSessionRead = { state: "found" | "missing" | "corrupt" | "unavailable" };

export class SessionStoreUnavailableError extends Error {
  constructor() {
    super("the session store could not be read, so whether the seat key's session exists is unknown");
    this.name = "SessionStoreUnavailableError";
  }
}

/**
 * Whether the session's row exists. An entry the lookup found is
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
