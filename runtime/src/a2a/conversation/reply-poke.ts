/**
 * "A reply is ready": the address this instance gives a host, and what happens
 * when the host calls it.
 *
 * WHY IT EXISTS. A reply normally comes back on the stream the send holds open,
 * and the host stops watching a turn after ten minutes. A request that takes an
 * hour therefore finished with nobody listening. Operator ruling, 2026-09-21:
 * use the webhook system this product already has, not timers and chasing.
 *
 * THE POKE CARRIES NOTHING. The host POSTs to the address and this instance
 * IGNORES THE BODY. It then asks the host for the reply over the path every
 * other reply already takes (`reconcileA2aExchange`: a signed `tasks/get` and a
 * signed `tasks/resubscribe`), so authorship, exactly-once and the projection
 * are untouched, and the reply reaches the agent through the one centralised
 * session-input helper like any other peer message. A forged poke can therefore
 * say nothing; the most it can cost is one bounded pull.
 *
 * THE ADDRESS IS THE CREDENTIAL: 128 random bits in the path, minted once per
 * conversation, as a subscription in the webhook system's in-process callback
 * table (`flowdown/ingress/subscriptions.ts`, the phone lines' pattern). NOT a
 * row in the gateway's endpoint registry: the gateway claims any name that
 * registry knows before the plugin route sees it, and serves no consumer kind.
 * The rows are durable and the callback is in memory, so ONE static callback id
 * is armed at boot and serves every conversation.
 *
 * THE BRAKES, in the order they are asked: the conversation must still be ours
 * and active (which is how revocation and a deleted chat close it), its chat's
 * reply window must be open (`reply-window.ts`), one pull runs per conversation
 * at a time, and no more often than the interval below. The webhook route
 * itself has no rate limit, so these are the whole of it.
 *
 * A POKE THE LAST TWO TURN AWAY IS OWED, NOT LOST. The route answers the host
 * 200 whatever was decided here, because a consumer callback cannot choose a
 * status, so the host never tries a braked poke again. That was harmless while
 * a poke only ever followed a stream on the same conversation. It is not now:
 * the agent on the other side may send after our request has ended, once per
 * turn of its own, and two such turns inside one interval would lose the second
 * send. So the brake's own entry remembers that it turned a poke away, and ONE
 * pull runs when the interval has passed, however many pokes were turned away.
 * It meets every brake again, so it buys nobody a pull the brakes would refuse,
 * and a forged poke still costs at most one pull per interval.
 *
 * AND THE CONVERSATION'S ROW OWES IT TOO, so a restart does not forget it. The
 * timer that runs the owed pull is in memory; `pull_owed_at` on the row is
 * what a boot finds (`boot-sweep.ts` takes those first). It clears once a pull
 * that started after it has been answered, when nobody is waiting for a reply
 * any more (the window has closed), and when the conversation ends.
 *
 * REUSE. `registerSubscription` / `registerSubscriptionCallback` (the webhook
 * system), `mintEndpointName` (its 128-bit name), `resolveA2aExpectedOrigin`
 * (the one owner of this instance's public address, which the grant's return
 * origin was built from at pairing), `reconcileA2aExchange` (the pull).
 */

import {
  registerSubscriptionCallback,
  type ConsumerCallbackArgs,
} from "../../flowdown/ingress/subscription-consumers.js";
import {
  listSubscriptions,
  registerSubscription,
  unregisterSubscriptionsByOwnerTag,
} from "../../flowdown/ingress/subscriptions.js";
import { mintEndpointName } from "../../infra/webhook-endpoints.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { resolveA2aExpectedOrigin } from "../http/request-url.js";
import { normalizeA2aOrigin } from "../origin.js";
import {
  clearA2aContextPullOwed,
  getA2aContext,
  markA2aContextPullOwed,
  readA2aContextPullOwedAt,
} from "../store/contexts.js";
import { getA2aGrant } from "../store/grants.js";
import { getA2aPublishedAgent } from "../store/publications.js";
import { listA2aTasksForContext } from "../store/tasks.js";
import type { A2aContext, A2aTask } from "../store/types.js";
import { getA2aTransport, type A2aTransport } from "../transport/types.js";
import { reconcileA2aExchange } from "./reconcile.js";
import { isA2aReplyWindowOpen } from "./reply-window.js";
import { isTerminalA2aTaskState } from "./task-state.js";

const log = createSubsystemLogger("a2a-conversation");

const CALLBACK_ID = "a2a-reply-poke";
const OWNER_TAG_PREFIX = "a2a-reply:";
const WEBHOOK_EVENT = "webhook.fired";
/** The body is ignored, so the route is told to read almost none of it. */
const POKE_MAX_BYTES = 1024;
/** The least time between two pulls for one conversation. */
export const A2A_REPLY_POKE_MIN_INTERVAL_MS = 30_000;
/** Unfinished exchanges one poke will ask after. A conversation rarely has two. */
const PULL_MAX_TASKS = 4;

function ownerTag(contextKey: string): string {
  return `${OWNER_TAG_PREFIX}${contextKey}`;
}

function subscriptionName(filter: Record<string, unknown>): string | null {
  return typeof filter.name === "string" && filter.name ? filter.name : null;
}

/**
 * The address to hand the host with a send, or null.
 *
 * Null when this instance has no public address, in which case nothing is
 * offered and a late reply waits for the next send, as it did before. Minted on
 * the first send and found again afterwards; the origin is read on every send,
 * so an instance whose address moved offers the new one next time.
 */
export function a2aReplyPokeUrlFor(context: A2aContext): string | null {
  const origin = normalizeA2aOrigin(resolveA2aExpectedOrigin());
  if (!origin || context.role !== "client") {
    return null;
  }
  const tag = ownerTag(context.contextKey);
  const existing = listSubscriptions({ eventType: WEBHOOK_EVENT, ownerTag: tag })
    .map((row) => subscriptionName(row.filter))
    .find((name): name is string => name !== null);
  const name = existing ?? mintEndpointName();
  if (!existing) {
    registerSubscription({
      eventType: WEBHOOK_EVENT,
      filter: { name, maxBytes: POKE_MAX_BYTES },
      consumer: { kind: "callback", id: CALLBACK_ID },
      ownerTag: tag,
    });
  }
  return `${origin}/webhooks/${name}`;
}

/**
 * Take down every address whose conversation has ended. Answers how many.
 *
 * REVOCATION AND A DELETED CHAT WRITE NOTHING HERE, ON PURPOSE. Both end the
 * conversation's row (`store/contexts.ts`), whichever door they came through,
 * and that row is what a poke is checked against: an ended conversation honours
 * none from that moment. The subscription row is then only litter, removed by
 * owner tag the first time it is poked and at the next boot, so no revocation
 * path has to know that webhooks exist.
 */
export function pruneA2aReplyPokes(): number {
  let removed = 0;
  for (const row of listSubscriptions({ eventType: WEBHOOK_EVENT, enabledOnly: false })) {
    if (!row.ownerTag?.startsWith(OWNER_TAG_PREFIX)) {
      continue;
    }
    if (getA2aContext(row.ownerTag.slice(OWNER_TAG_PREFIX.length))?.state !== "active") {
      removed += unregisterSubscriptionsByOwnerTag(row.ownerTag);
    }
  }
  return removed;
}

/** Which conversation an address belongs to, read back off its owner tag. */
function conversationForPoke(name: string): A2aContext | null {
  const row = listSubscriptions({ eventType: WEBHOOK_EVENT }).find(
    (candidate) => subscriptionName(candidate.filter) === name && candidate.ownerTag?.startsWith(OWNER_TAG_PREFIX),
  );
  return row?.ownerTag ? getA2aContext(row.ownerTag.slice(OWNER_TAG_PREFIX.length)) : null;
}

export type A2aReplyPokeDeps = {
  transport?: A2aTransport | null;
  reconcile?: typeof reconcileA2aExchange;
  now?: () => number;
  /**
   * Run something once, later, and answer how to call it off. An unref'd timer
   * by default; injected so a test owns the clock instead of waiting on one.
   */
  defer?: (run: () => void, afterMs: number) => () => void;
};

function deferWithTimer(run: () => void, afterMs: number): () => void {
  const timer = setTimeout(run, afterMs);
  // Nothing here is worth keeping a process alive for.
  timer.unref?.();
  return () => clearTimeout(timer);
}

/** The publication's display name, so whatever the pull says names the agent a person knows. */
function publishedAgentNameFor(grantId: string): string {
  const grant = getA2aGrant(grantId);
  const publication = grant ? getA2aPublishedAgent(grant.publicationId) : null;
  return publication?.displayName ?? publication?.hostAgentId ?? "the other instance";
}

/** What became of one poke. For the log and for a test; the caller is told nothing. */
export type A2aReplyPokeOutcome =
  | "unknown_address"
  | "conversation_ended"
  | "window_closed"
  | "pull_in_flight"
  | "too_soon"
  | "no_transport"
  | "nothing_outstanding"
  | "pulled";

/** One conversation's brake: the last pull, and whether a poke was turned away since. */
type A2aPullBrake = {
  running: boolean;
  startedAtMs: number;
  /** A poke this brake turned away. One pull is owed for it, however many there were. */
  again: boolean;
  /** Calls the owed pull off, once it has been scheduled. */
  cancelOwed?: () => void;
};

const pulls = new Map<string, A2aPullBrake>();

/** For a test that needs the in-memory brakes back at zero. */
export function resetA2aReplyPokesForTests(): void {
  for (const brake of pulls.values()) {
    brake.cancelOwed?.();
  }
  pulls.clear();
}

/**
 * The exchanges one pull asks after.
 *
 * THE UNFINISHED ONES, OR ELSE THE NEWEST ONE. An unfinished exchange is a reply
 * somebody is still waiting for, and while there is one the pull asks after
 * those and nothing else, newest last. With none left there is still something
 * to collect: the agent on the other side may have SENT after our request
 * ended, and the host answers a finished task with what was sent since that
 * task's mark (`transport/server-handler.ts`, `resubscribe`). The newest task
 * is the one to name, because the host minted one per message of ours and each
 * took its mark as it was admitted, so the newest task's mark is the latest one
 * that is still BEFORE a late send. Newest by CREATION, not by last touch: a
 * cancel request or a late state touches an older row, and naming that one
 * would only read the same sends from further back.
 *
 * None at all means nothing was ever accepted here, so there is nothing to ask
 * after.
 */
function exchangesToPull(contextKey: string): A2aTask[] {
  const tasks = listA2aTasksForContext(contextKey);
  const outstanding = tasks.filter((task) => !isTerminalA2aTaskState(task.state));
  if (outstanding.length > 0) {
    // The newest, because the list is oldest first and the reply somebody is
    // waiting for belongs to the exchange they started last.
    return outstanding.slice(-PULL_MAX_TASKS);
  }
  const newest = tasks.reduce<A2aTask | undefined>(
    (latest, task) => (!latest || task.createdAtMs >= latest.createdAtMs ? task : latest),
    undefined,
  );
  return newest ? [newest] : [];
}

/**
 * Ask the host what it has for these exchanges of one conversation.
 *
 * `reconcileA2aExchange` and nothing else, so a late reply takes the path a
 * reconnect takes. Nothing is written to the chat from here: the reply itself
 * is what the person or the agent was waiting for.
 */
async function pull(
  context: A2aContext,
  exchanges: readonly A2aTask[],
  transport: A2aTransport,
  deps: A2aReplyPokeDeps,
): Promise<boolean> {
  const reconcile = deps.reconcile ?? reconcileA2aExchange;
  let answered = true;
  for (const task of exchanges) {
    const reconciled = await reconcile({
      context,
      peerTaskId: task.peerTaskId,
      // The pull's own id, so it is never mistaken for one of the
      // conversation's messages in a log or a dedupe.
      messageId: `pull:${task.peerTaskId}`,
      transport,
      publishedAgentName: publishedAgentNameFor(context.grantId),
      ...(deps.now ? { now: deps.now } : {}),
    });
    // `unknown` is the one answer that says the host could not be heard, or
    // part of what it said could not be kept; every other one is its answer.
    answered &&= reconciled.state !== "unknown";
    log.info(
      `evt=a2a_reply_poke_pulled context=${context.contextKey} task=${task.peerTaskId} state=${reconciled.state}`,
    );
  }
  return answered;
}

/**
 * The durable half of an owed pull. Never throws: the row is a boot's reminder,
 * and a poke that could not write it is still owed by the brake in memory.
 */
async function writeOwed(what: "mark" | "clear", contextKey: string, write: () => Promise<void>): Promise<void> {
  try {
    await write();
  } catch (error) {
    log.warn(
      `evt=a2a_reply_poke_owed_unwritten context=${contextKey} what=${what}` +
        ` detail=${JSON.stringify(error instanceof Error ? error.message : String(error))}`,
    );
  }
}

/**
 * A poke was turned away by this brake: owe it one pull, once the interval has
 * passed.
 *
 * ONE, HOWEVER MANY WERE TURNED AWAY, because a pull collects everything sent
 * before it started and the host pokes only after the turn that sent has ended.
 * While a pull is RUNNING nothing is scheduled: that pull's own end does it, so
 * the wait is measured from a pull that has finished. THE ROW IS READ AGAIN when
 * the time comes and the whole of `pullA2aLateReplies` is asked again, so a
 * conversation revoked in the meantime, or a window that has closed, gets
 * nothing; and should the clock say it is still too soon, that refusal owes the
 * pull again and nothing is lost.
 */
function owePull(contextKey: string, brake: A2aPullBrake, deps: A2aReplyPokeDeps, now: () => number): void {
  brake.again = true;
  if (brake.running || brake.cancelOwed) {
    return;
  }
  const waitMs = Math.max(0, brake.startedAtMs + A2A_REPLY_POKE_MIN_INTERVAL_MS - now());
  brake.cancelOwed = (deps.defer ?? deferWithTimer)(() => {
    brake.cancelOwed = undefined;
    brake.again = false;
    // A pull that started in the meantime replaced this brake and took what
    // was owed with it.
    const context = pulls.get(contextKey) === brake ? getA2aContext(contextKey) : null;
    if (!context) {
      return;
    }
    const { outcome } = pullA2aLateReplies(context, deps);
    log.info(`evt=a2a_reply_poke_owed_pull context=${contextKey} outcome=${outcome}`);
  }, waitMs);
}

/**
 * Pull one conversation's late replies, if every brake allows it.
 *
 * THE ONE PULL PATH. A poke comes here, and so does the boot sweep
 * (`boot-sweep.ts`), which is the poke an importer missed while it was down.
 * Both meet the same four questions in the same order. `settled` resolves when
 * any pull that was started has ended, which only a test and the sweep wait on.
 */
export function pullA2aLateReplies(
  context: A2aContext,
  deps: A2aReplyPokeDeps = {},
): { outcome: A2aReplyPokeOutcome; settled: Promise<void> } {
  const done = Promise.resolve();
  const now = deps.now ?? Date.now;
  if (context.state !== "active") {
    // Revoked or deleted since the address was minted. It stops answering now.
    unregisterSubscriptionsByOwnerTag(ownerTag(context.contextKey));
    return { outcome: "conversation_ended", settled: done };
  }
  const contextKey = context.contextKey;
  const owed = () =>
    writeOwed("mark", contextKey, () => markA2aContextPullOwed({ contextKey, ...(deps.now ? { now: deps.now } : {}) }));
  if (!isA2aReplyWindowOpen(context, now)) {
    // Nobody is waiting for a reply any more, so nothing is owed one: the next
    // send opens the window again and its own exchange carries what is there.
    // Read before it is written, so a poke at a closed window costs no write.
    return {
      outcome: "window_closed",
      settled:
        readA2aContextPullOwedAt(contextKey) === undefined
          ? done
          : writeOwed("clear", contextKey, () => clearA2aContextPullOwed({ contextKey })),
    };
  }
  // The row is marked once per owed pull, not once per poke: a brake that
  // already owes one has marked it, so a flood of pokes costs no writes.
  const last = pulls.get(contextKey);
  if (last?.running) {
    const marked = last.again;
    owePull(contextKey, last, deps, now);
    return { outcome: "pull_in_flight", settled: marked ? done : owed() };
  }
  if (last && now() - last.startedAtMs < A2A_REPLY_POKE_MIN_INTERVAL_MS) {
    const marked = last.again;
    owePull(contextKey, last, deps, now);
    return { outcome: "too_soon", settled: marked ? done : owed() };
  }
  const transport = deps.transport === undefined ? getA2aTransport() : deps.transport;
  if (!transport) {
    // Heard and not served. Nothing in memory runs it later; the row does, at
    // the next boot.
    return { outcome: "no_transport", settled: owed() };
  }
  const exchanges = exchangesToPull(contextKey);
  if (exchanges.length === 0) {
    return { outcome: "nothing_outstanding", settled: done };
  }
  // THIS PULL STARTS AFTER ANY POKE THE OLD BRAKE TURNED AWAY, so it collects
  // what that poke was about and the owed pull is called off with it.
  last?.cancelOwed?.();
  const brake: A2aPullBrake = { running: true, startedAtMs: now(), again: false };
  pulls.set(contextKey, brake);
  const settled = pull(context, exchanges, transport, deps)
    .then(async (answered) => {
      // HONOURED: the host answered for every exchange, so every poke owed
      // before this pull started has had its pull. One owed since is left.
      if (answered) {
        await writeOwed("clear", contextKey, () =>
          clearA2aContextPullOwed({ contextKey, startedAtMs: brake.startedAtMs }),
        );
      }
    })
    .catch((error: unknown) => {
      log.warn(
        `evt=a2a_reply_poke_pull_failed context=${contextKey}` +
          ` detail=${JSON.stringify(error instanceof Error ? error.message : String(error))}`,
      );
    })
    .finally(() => {
      brake.running = false;
      if (brake.again) {
        owePull(contextKey, brake, deps, now);
      }
    });
  return { outcome: "pulled", settled };
}

/**
 * One poke. THE BODY IS NEVER READ: `args` is taken for the address alone.
 */
export function handleA2aReplyPoke(
  args: Pick<ConsumerCallbackArgs, "trigger">,
  deps: A2aReplyPokeDeps = {},
): { outcome: A2aReplyPokeOutcome; settled: Promise<void> } {
  const name = typeof args.trigger.name === "string" ? args.trigger.name : "";
  const context = name ? conversationForPoke(name) : null;
  return context ? pullA2aLateReplies(context, deps) : { outcome: "unknown_address", settled: Promise.resolve() };
}

/**
 * Arm the one callback every conversation's address points at. Boot, idempotent.
 *
 * NOT AWAITED INSIDE THE CALLBACK. The webhook route answers once the callback
 * returns, and a pull holds a stream open for as long as the host watches; the
 * host's POST must not wait on that. The route answers 200 whatever was decided
 * here, so a caller holding a live address learns nothing about whether the
 * window is open or a pull ran.
 */
export function installA2aReplyPokeCallback(deps?: A2aReplyPokeDeps): void {
  try {
    const pruned = pruneA2aReplyPokes();
    if (pruned > 0) {
      log.info(`evt=a2a_reply_poke_pruned addresses=${pruned}`);
    }
  } catch (error) {
    // Litter, not authority: an ended conversation honours no poke whether or
    // not its row was removed, so a boot never fails over this.
    log.warn(
      `evt=a2a_reply_poke_prune_failed detail=${JSON.stringify(error instanceof Error ? error.message : String(error))}`,
    );
  }
  registerSubscriptionCallback(CALLBACK_ID, (args) => {
    const { outcome } = handleA2aReplyPoke(args, deps);
    if (outcome === "too_soon" || outcome === "pull_in_flight") {
      // Turned away by a brake, and owed one pull when the interval has passed.
      log.info(`evt=a2a_reply_poke_owed reason=${outcome}`);
    } else if (outcome !== "pulled") {
      log.info(`evt=a2a_reply_poke_ignored reason=${outcome}`);
    }
  });
}
