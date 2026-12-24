/**
 * Who chose a session row's account. `SessionEntry.authProfileOverrideSource` stays `auto` (the placer's) or `user`
 * (named on purpose), and every routing, placement and failover reader decides on it alone. A spawned helper's
 * account, inherited from the `model@account` its spawn named, is stored as `user` (it binds exactly as one: placement
 * keeps it, a cooling or limited account fails over the same way, and a removed account stops and asks) with
 * `authProfileOverrideSpawned: true` beside it as a label of who picked it.
 *
 * The label is a separate field, not a third source, so a build that predates it still reads an exact user pin.
 * It counts only beside `user`: the one pin writer clears it on every other pick, and a placer's `auto` write or a
 * cleared source makes a stale one inert.
 *
 * A leaf on purpose: no imports, so any layer may read it.
 */

/** True when the row's account was inherited by a spawned helper rather than picked in the chat. A label only. */
export function isSpawnedAccountPin(entry: {
  authProfileOverride?: string;
  authProfileOverrideSource?: string;
  authProfileOverrideSpawned?: boolean;
}): boolean {
  return (
    Boolean(entry.authProfileOverride?.trim()) &&
    entry.authProfileOverrideSource === "user" &&
    entry.authProfileOverrideSpawned === true
  );
}

/** `sessions.patch` refuses `accountPinSource` from any connection but the runtime's own (the spawn's). */
export const ACCOUNT_PIN_SOURCE_NOT_STATED =
  "accountPinSource is stated only by the runtime's own connection, when a spawn pins its child";
