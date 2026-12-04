import type { AgentEvent } from "@earendil-works/pi-agent-core";
import type { AgentSession } from "@earendil-works/pi-coding-agent/core/agent-session";
import type { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { TimeoutError, withTimeout } from "../../../infra/timeout.js";
import { isTailLoadedSessionManager } from "../../../sessions/session-manager-tail.js";

const PERSISTENCE_LATCH_TIMEOUT_MS = 10_000;

type PersistenceLatch = {
  promise: Promise<void>;
  resolve: () => void;
};

function createLatch(): PersistenceLatch {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

/** Wait for a write the prompt announced, giving up quietly at the latch timeout. A latch never rejects. */
async function waitForLatch(latch: Promise<void>): Promise<void> {
  try {
    await withTimeout(() => latch, { timeoutMs: PERSISTENCE_LATCH_TIMEOUT_MS, label: "turn persistence" });
  } catch (error) {
    if (!TimeoutError.is(error)) {
      throw error;
    }
  }
}

export type TurnPersistenceObserver = {
  /** Wait only for concrete message writes emitted by the prompt that just settled. */
  waitForPromptWrites: () => Promise<void>;
  unsubscribe: () => void;
};

/**
 * Observe Pi's real, guarded SessionManager persistence boundary.
 *
 * Agent events are emitted synchronously before AgentSession processes its
 * asynchronous persistence queue. They tell the latch which concrete writes
 * to expect without making us drain that whole private queue (which also owns
 * retry and compaction work). The guard can clone a message before writing it,
 * so the returned SessionManager entry id, rather than object identity, is the
 * persistence evidence.
 *
 * A fresh SessionManager defers its JSONL write until the first assistant
 * message. Such a user turn is reconstructable only after that assistant write
 * flushes the transcript. Existing transcripts flush the user append itself.
 */
export function observeTurnPersistence(params: {
  session: AgentSession;
  sessionManager: SessionManager;
  onTurnPersisted?: () => void;
  /** Wait for this trailing input before acknowledging a multi-message turn. */
  requiredUserMessageIdempotencyKey?: string;
}): TurnPersistenceObserver {
  if (!params.onTurnPersisted) {
    return {
      waitForPromptWrites: async () => undefined,
      unsubscribe: () => undefined,
    };
  }

  // oxlint-disable-next-line typescript/unbound-method -- the saved method is invoked with `.call(params.sessionManager, ...)`.
  const originalAppend = params.sessionManager.appendMessage;
  const sessionFile = params.sessionManager.getSessionFile();
  const isFileBacked = params.sessionManager.isPersisted() && typeof sessionFile === "string" && sessionFile.length > 0;
  const userWrite = createLatch();
  const assistantWrite = createLatch();
  let coreUserEnded = false;
  let coreAssistantEndedAfterUser = false;
  let userWriteObserved = false;
  let assistantWriteObserved = false;
  let notified = false;
  let pendingUserEntryId: string | undefined;

  const notify = () => {
    if (notified) {
      return;
    }
    notified = true;
    pendingUserEntryId = undefined;
    params.onTurnPersisted?.();
  };

  const wrappedAppend: SessionManager["appendMessage"] = ((message: Parameters<SessionManager["appendMessage"]>[0]) => {
    const result = originalAppend.call(params.sessionManager, message);
    if (notified || !isFileBacked || typeof result !== "string") {
      return result;
    }

    const entries = params.sessionManager.getEntries();
    const persisted = entries.find((entry) => entry.type === "message" && entry.id === result);
    if (persisted?.type !== "message") {
      return result;
    }

    const persistedIdempotencyKey = (persisted.message as { idempotencyKey?: unknown }).idempotencyKey;
    const isRequiredUserWrite =
      !params.requiredUserMessageIdempotencyKey || persistedIdempotencyKey === params.requiredUserMessageIdempotencyKey;
    if (persisted.message.role === "user" && !userWriteObserved && isRequiredUserWrite) {
      userWriteObserved = true;
      pendingUserEntryId = result;
      userWrite.resolve();
      const hasAssistant =
        isTailLoadedSessionManager(params.sessionManager) ||
        entries.some(
          (entry) => entry.type === "compaction" || (entry.type === "message" && entry.message.role === "assistant"),
        );
      if (hasAssistant) {
        notify();
      }
      return result;
    }

    if (persisted.message.role === "assistant" && pendingUserEntryId && !assistantWriteObserved) {
      assistantWriteObserved = true;
      assistantWrite.resolve();
      const pendingUserIsPresent = entries.some((entry) => entry.type === "message" && entry.id === pendingUserEntryId);
      if (pendingUserIsPresent) {
        notify();
      }
    }
    return result;
  }) as SessionManager["appendMessage"];

  const unsubscribeAgent = params.session.agent.subscribe((event: AgentEvent) => {
    if (event.type !== "message_end") {
      return;
    }
    if (event.message.role === "user") {
      coreUserEnded = true;
      return;
    }
    if (event.message.role === "assistant" && (coreUserEnded || userWriteObserved)) {
      coreAssistantEndedAfterUser = true;
    }
  });

  params.sessionManager.appendMessage = wrappedAppend;
  return {
    waitForPromptWrites: async () => {
      if (notified || !isFileBacked) {
        return;
      }
      if (coreUserEnded && !userWriteObserved) {
        await waitForLatch(userWrite.promise);
      }
      if (!notified && userWriteObserved && coreAssistantEndedAfterUser && !assistantWriteObserved) {
        await waitForLatch(assistantWrite.promise);
      }
    },
    unsubscribe: () => {
      unsubscribeAgent();
      if (params.sessionManager.appendMessage === wrappedAppend) {
        params.sessionManager.appendMessage = originalAppend;
      }
    },
  };
}
