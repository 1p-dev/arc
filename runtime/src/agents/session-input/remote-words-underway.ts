/**
 * The remote members' words this process has answered for and not yet written: their write waits in the chat's lane
 * behind a turn. A turn that starts meanwhile has not been told of them (`sharing/files/wake-lifecycle.ts`).
 */

import { resolveGlobalSingleton } from "../../shared/global-singleton.js";

type WordsOf = { sessionKey: string; peerId: string };

/** One per process, even when the bundler emits this module into more than one chunk. */
const underway = resolveGlobalSingleton(Symbol.for("player-one.remoteWordsUnderway"), () => new Set<WordsOf>());

/** Counts one message as on its way until the returned release is called. */
export function holdRemoteWordsUnderway(words: WordsOf): () => void {
  const held = { ...words };
  underway.add(held);
  return () => {
    underway.delete(held);
  };
}

/** The authors, by peer id, with words on their way into this chat. */
export function peersWithWordsUnderway(sessionKey: string): string[] {
  return [...new Set([...underway].filter((words) => words.sessionKey === sessionKey).map((words) => words.peerId))];
}

/** For tests: a new process holds none. */
export function resetRemoteWordsUnderwayForTests(): void {
  underway.clear();
}
