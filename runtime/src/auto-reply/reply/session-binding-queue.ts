/**
 * One chat opens once. Messages that arrive while it is opening queue behind it.
 *
 * `initSessionState` point-reads the session entry, and a key nobody has bound
 * yet makes it mint a fresh `sessionId` and ask the store to bind it with
 * "this key must still be absent". That is correct for one message and wrong
 * for two: callers in the same tick all read absent, all mint a different
 * generation, the first binds, and the store refuses the rest with
 * `session generation changed before transcript binding (missing -> <gen>)`.
 *
 * The 0.3.206 integration-5 probe watched three of four `chat.send` calls into
 * a brand-new chat die there (abnormality 2). Every one was answered
 * `{"status":"started"}`, every one was stored in the transcript, every one was
 * stamped `api-error`, and none was ever answered -- silent input loss, because
 * the throw happens BEFORE the steer and follow-up queues that order a mid-run
 * message. Serialising the session-init per chat puts those messages back on
 * the ordinary path: the second caller reads the generation the first bound and
 * becomes an ordinary later message, steered into the live run or queued behind
 * it exactly as one sent a second later already is.
 *
 * Per chat, and only around the binding: two different chats opening at once
 * never wait on each other, and the section is store reads plus one point
 * write, not a turn.
 */

import { TimeoutError, withTimeout } from "../../infra/timeout.js";

/** The queue tail per session key. Absent means nothing holds the chat. */
const SESSION_BINDING_TAIL = new Map<string, Promise<void>>();

/**
 * How long a waiter will hold for the caller ahead of it before going anyway.
 *
 * The guarded section is bounded I/O, so this should never fire. It exists
 * because the alternative to a safety valve on a queue that every inbound
 * message passes through is one wedged session-init silencing a chat for ever;
 * going ahead at worst restores the unserialised behaviour for that message.
 */
const SESSION_BINDING_WAIT_CEILING_MS = 30_000;

/** Wait for the caller ahead to release the chat, or go anyway at the ceiling. The gate never rejects. */
async function waitForHolder(previous: Promise<void>): Promise<void> {
  try {
    await withTimeout(() => previous, { timeoutMs: SESSION_BINDING_WAIT_CEILING_MS, label: "session binding wait" });
  } catch (error) {
    if (!TimeoutError.is(error)) {
      throw error;
    }
  }
}

/**
 * Run `task` with this chat's session binding held, waiting for any caller
 * already holding it. FIFO, so messages are bound in the order they arrived.
 */
export async function withSessionBindingQueue<T>(sessionKey: string, task: () => Promise<T>): Promise<T> {
  const key = sessionKey.trim();
  if (!key) {
    return await task();
  }
  const previous = SESSION_BINDING_TAIL.get(key);
  let release!: () => void;
  // Never rejects: it is a gate, not the task's result, so a failed session
  // init releases the chat rather than rejecting everyone waiting on it.
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  SESSION_BINDING_TAIL.set(key, held);
  if (previous) {
    await waitForHolder(previous);
  }
  try {
    return await task();
  } finally {
    release();
    // Only the tail clears the entry; a waiter that has already queued behind
    // this one is the new tail and keeps the chat's place.
    if (SESSION_BINDING_TAIL.get(key) === held) {
      SESSION_BINDING_TAIL.delete(key);
    }
  }
}

export const __testing = {
  SESSION_BINDING_WAIT_CEILING_MS,
  queueDepth: () => SESSION_BINDING_TAIL.size,
};
