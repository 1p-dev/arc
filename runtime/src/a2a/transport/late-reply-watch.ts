/**
 * The host's half of a late reply: keep the address an importer offered, and
 * tell it when a turn that outlived its stream has finished.
 *
 * WHAT HAPPENS WITHOUT THIS. A reply travels on the stream the importer holds
 * open, and the watch behind that stream gives up after ten minutes. A turn that
 * takes an hour finishes with the answer in this instance's transcript and
 * nobody asking for it.
 *
 * THE ADDRESS RIDES THE SEND, in A2A's own `taskPushNotificationConfig`, and the
 * latest one is kept on the conversation's row. It is REFUSED unless its origin
 * is byte-equal to the return origin the grant was approved with at pairing, so
 * the only place a poke can go is the instance this one already talks to. A
 * refused or absent address clears the column and the message is still taken:
 * the conversation works as it did before, without late replies.
 *
 * THE WATCH IS DETACHED AND IN MEMORY. When a stream on a hosted conversation
 * ends and that conversation still has an unfinished task, one watcher per
 * conversation stays on the SAME reply source the stream used
 * (`watchA2aConversationReplies`), projecting nothing, until the chat's turn
 * settles or a day passes. Then it pokes. A restart of this instance loses the
 * watcher, deliberately: there is no durable job and no sweep. The importer's
 * next message ends a stream on the same conversation, which starts a watcher
 * again, and the pull that follows collects every unfinished exchange.
 *
 * AND WHEN THE AGENT SENDS WITH NOTHING OF THEIRS UNFINISHED. A shared chat is
 * a team chat, so the agent reaches the other side only by an explicit send,
 * and it may send after their request has ended: its owner asking it to write
 * to them is exactly that. No stream is open to carry such a send and none will
 * end, so the send itself is the second thing that starts this watcher
 * (`agents/team-chat/hosted-peer-send.ts`). ONCE PER TURN, which the one
 * watcher per conversation already is: every send of that turn is in the
 * transcript before the turn settles, so the one poke that follows has the
 * importer collect them all in one pull.
 *
 * THE POKE SAYS NOTHING. `POST {}`, unsigned, through the one guarded way out
 * with no private-network opening, three tries. The importer ignores the body
 * and pulls the reply over the signed path, so this module never decides what a
 * peer may read. THE ADDRESS IS NEVER LOGGED: its path is the importer's whole
 * credential.
 *
 * REUSE. `watchA2aConversationReplies` (when a turn has settled),
 * `createA2aGuardedFetch` (the way out), `a2aGrantReturnOrigin` (the one read
 * of the approved origin), the contexts store's two address functions.
 */

import { createSubsystemLogger } from "../../logging/subsystem.js";
import { watchA2aConversationReplies } from "../conversation/reply-source.js";
import { isTerminalA2aTaskState } from "../conversation/task-state.js";
import { A2A_OUTBOUND_CAPS, createA2aGuardedFetch } from "../outbound-fetch.js";
import { readA2aContextReplyPokeUrl, recordA2aContextReplyPokeUrl } from "../store/contexts.js";
import { a2aGrantReturnOrigin } from "../store/grants.js";
import { listA2aTasksForContext } from "../store/tasks.js";
import type { A2aContext } from "../store/types.js";
import { isA2aTwoInstanceTestMode } from "../two-instance-test-mode.js";
import { logA2aRefusal } from "./refusals.js";

const log = createSubsystemLogger("a2a-protocol");

/** How long a detached watcher stays on one conversation. */
export const A2A_LATE_REPLY_WATCH_CEILING_MS = 24 * 60 * 60 * 1000;
/** Slower than a live stream's poll: nobody is reading frames off this one. */
const LATE_REPLY_POLL_MS = 5_000;
/**
 * Three tries: at once, after half a minute, after five more.
 *
 * Spread wide on purpose. The first two-instance run showed why: an importer
 * that had just booted held its event loop for three minutes, and three tries
 * inside forty seconds all timed out against a gateway that was perfectly well.
 * A restart of the other instance is the ordinary reason a poke fails, and it
 * takes minutes, not seconds. Nothing waits on this; the watcher is detached.
 */
const POKE_ATTEMPT_DELAYS_MS = [0, 30_000, 5 * 60_000];
const POKE_URL_MAX_LENGTH = 2048;

/** The offered address if this grant may be poked there, else null. */
function approvedPokeUrl(grantId: string, offered: string | undefined): string | null {
  if (!offered) {
    return null;
  }
  const returnOrigin = a2aGrantReturnOrigin(grantId);
  let url: URL | null = null;
  try {
    url = offered.length <= POKE_URL_MAX_LENGTH ? new URL(offered) : null;
  } catch {
    url = null;
  }
  if (!url || !returnOrigin || url.origin !== returnOrigin || url.username || url.password) {
    logA2aRefusal({
      stage: "reply_poke",
      reason: "reply_poke_origin_refused",
      // The sentence, never the value: the address is a peer's string and its
      // path would be a credential if it were genuine.
      detail: "the offered address is not on the origin this grant was approved with",
      fields: { grant: grantId },
    });
    return null;
  }
  return url.toString();
}

/** One accepted send: keep the address it carried, or clear the old one. */
export async function keepA2aReplyPokeUrl(params: {
  conversation: A2aContext;
  grantId: string;
  offered: string | undefined;
  now?: () => number;
}): Promise<void> {
  await recordA2aContextReplyPokeUrl({
    contextKey: params.conversation.contextKey,
    url: approvedPokeUrl(params.grantId, params.offered),
    ...(params.now ? { now: params.now } : {}),
  });
}

export type A2aLateReplyDeps = {
  watchReplies?: typeof watchA2aConversationReplies;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
};

/**
 * Tell the importer a reply is ready. Answers whether any attempt was taken.
 *
 * The address is read when the poke is SENT, so a watcher that outlived a newer
 * send uses the newer address, and one whose address was cleared sends nothing.
 */
export async function pokeA2aImporter(
  conversation: Pick<A2aContext, "contextKey" | "grantId">,
  deps: A2aLateReplyDeps = {},
): Promise<boolean> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  for (const [attempt, delayMs] of POKE_ATTEMPT_DELAYS_MS.entries()) {
    await sleep(delayMs);
    const url = readA2aContextReplyPokeUrl(conversation.contextKey);
    const origin = a2aGrantReturnOrigin(conversation.grantId);
    if (!url || !origin) {
      return false;
    }
    let outcome: string;
    try {
      const guarded = createA2aGuardedFetch({
        // NO PRIVATE-NETWORK OPENING. The return origin came out of the other
        // instance's pairing body, which no person here typed, so a literal
        // private address in it must not become reachable (`outbound-fetch.ts`
        // says so to its first caller, which is this). The one exception is two
        // instances on one machine in a test, which have no address but
        // loopback; `two-instance-test-mode.ts` owns that condition.
        destination: { origin, personApprovedOrigin: isA2aTwoInstanceTestMode() },
        caps: A2A_OUTBOUND_CAPS.poke,
        ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
        auditContext: "a2a-reply-poke",
      });
      const response = await guarded(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      await response.body?.cancel().catch(() => {});
      if (response.ok) {
        log.info(`evt=a2a_reply_poke_sent context=${conversation.contextKey} attempt=${attempt + 1}`);
        return true;
      }
      if (response.status === 404) {
        // The importer took the address down. Trying again cannot help.
        log.info(`evt=a2a_reply_poke_gone context=${conversation.contextKey}`);
        return false;
      }
      outcome = `status_${response.status}`;
    } catch (error) {
      // The error's NAME only. A fetch failure's message can carry the URL.
      outcome = error instanceof Error ? error.name : "error";
    }
    log.warn(`evt=a2a_reply_poke_failed context=${conversation.contextKey} attempt=${attempt + 1} outcome=${outcome}`);
  }
  return false;
}

const watching = new Set<string>();

/** For a test that needs the in-memory set back at zero. */
export function resetA2aLateReplyWatchersForTests(): void {
  watching.clear();
}

/**
 * Why somebody should stay on a hosted conversation's chat.
 *
 *   `stream_ended`  a stream on it has just ended. Something is owed only if a
 *                   task of theirs is still unfinished, which is asked here.
 *   `late_send`     the agent has just sent to the other side with NOTHING of
 *                   theirs unfinished. The send is what is owed, so no task is
 *                   asked about; the caller has already established that none
 *                   is open, which is why it came here at all.
 */
export type A2aLateReplyCause = "stream_ended" | "late_send";

/**
 * Something on this hosted conversation may be owed to the other side with no
 * stream left to carry it. If there is somewhere to say so, stay on the chat
 * until its turn settles, then poke.
 *
 * Returns the watcher's promise for a test, or null when none was started: the
 * conversation has no address, a watcher already, or (for a stream that ended)
 * no unfinished task.
 */
export function watchForA2aLateReply(
  conversation: A2aContext,
  deps: A2aLateReplyDeps = {},
  cause: A2aLateReplyCause = "stream_ended",
): Promise<void> | null {
  const contextKey = conversation.contextKey;
  try {
    if (watching.has(contextKey) || !readA2aContextReplyPokeUrl(contextKey)) {
      return null;
    }
    if (
      cause === "stream_ended" &&
      !listA2aTasksForContext(contextKey).some((task) => !isTerminalA2aTaskState(task.state))
    ) {
      return null;
    }
  } catch (error) {
    // Called from a stream's `finally`, where a throw would replace the
    // stream's own outcome. A store that cannot be read starts no watcher.
    log.warn(`evt=a2a_late_reply_watch_failed context=${contextKey} detail=${JSON.stringify(error instanceof Error ? error.name : "error")}`);
    return null;
  }
  watching.add(contextKey);
  const watch = deps.watchReplies ?? watchA2aConversationReplies;
  return (async () => {
    try {
      for await (const output of watch({
        localSessionKey: conversation.localSessionKey,
        // NOTHING IS PROJECTED. This watcher wants the moment the turn settles
        // and never a row: what the importer may read is decided when it pulls.
        project: () => null,
        deps: { deadlineMs: A2A_LATE_REPLY_WATCH_CEILING_MS, pollMs: LATE_REPLY_POLL_MS, ...(deps.sleep ? { sleep: deps.sleep } : {}) },
      })) {
        if (output.kind === "settled" && output.reason !== "deadline") {
          watching.delete(contextKey);
          await pokeA2aImporter(conversation, deps);
        }
      }
    } catch (error) {
      log.warn(
        `evt=a2a_late_reply_watch_failed context=${contextKey}` +
          ` detail=${JSON.stringify(error instanceof Error ? error.name : "error")}`,
      );
    } finally {
      watching.delete(contextKey);
    }
  })();
}
