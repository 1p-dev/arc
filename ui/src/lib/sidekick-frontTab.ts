/**
 * Which tab the person is looking at, as the Sidekick extension reports it.
 *
 * A module-level store rather than context, for the same reason the presence
 * registry is one: the bridge that hears the message and the provider that
 * reports presence are in different parts of the tree, and this is one value
 * for the whole document.
 *
 * `null` means there is nothing to say, which a pause, an Off connection and a
 * tab on the never-capture list all amount to. `undefined` means this document
 * is not framed by an extension that reports tabs at all, and the two must stay
 * different: the runtime leaves a reported tab standing on `undefined` and
 * clears it on `null`.
 */
import { useSyncExternalStore } from "react";

export type SidekickFrontTab = { host: string; title: string } | null;

let current: SidekickFrontTab | undefined;
const listeners = new Set<() => void>();

export function setSidekickFrontTab(next: SidekickFrontTab): void {
  const before = current === undefined ? "" : JSON.stringify(current);
  const after = JSON.stringify(next);
  if (before === after) return;
  current = next;
  for (const listener of listeners) listener();
}

export function getSidekickFrontTab(): SidekickFrontTab | undefined {
  return current;
}

/** For tests, which must not inherit another case's tab. */
export function resetSidekickFrontTab(): void {
  current = undefined;
  for (const listener of listeners) listener();
}

export function useSidekickFrontTab(): SidekickFrontTab | undefined {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => current,
    () => undefined,
  );
}
