// Creation-time settlement of where a scheduled task's answers go. The failure
// it prevents is invisible at the moment it is made: a task whose delivery
// cannot resolve runs on time, produces its answer, and has it thrown away at
// dispatch, with nobody told (#482).
//
// A task that NAMED a destination which cannot resolve is refused, quoting the
// resolver, while the person who asked for it is still present to correct it.
// A task that named none is never refused: it delivers to the conversation it
// belongs to when that conversation can receive a channel delivery. When it
// cannot, an isolated task made in a person's web chat posts each answer back
// into that chat (delivery "chat", with the chat's key recorded here), and any
// other keeps its answers in its run history (delivery "none"). It never
// borrows whichever conversation the agent spoke in last (#532): the chat is
// the one the task was made in, by the key the task carries, and nothing else.
//
// It reuses resolveDeliveryTarget -- the exact resolver the dispatch path uses,
// with the same implicit-target rule -- so there is no second, weaker judgement
// of what is deliverable. gateway/webhook-create.ts guards agent-created
// webhooks the same way.

import type { PlayerOneConfig } from "../config/config.js";
import { resolveCronDeliveryPlan } from "./delivery-plan.js";
import { resolveDeliveryTarget } from "./isolated-agent/delivery-target.js";
import type { CronDelivery, CronJob } from "./types.js";

export type CronDeliveryPreflightJob = Pick<CronJob, "payload" | "delivery"> &
  Partial<Pick<CronJob, "sessionKey" | "sessionTarget">>;

/**
 * The chat a task could post into, as the gateway reads it
 * (`gateway/cron-chat-delivery.ts`). `sessionKey` is the chat's canonical key.
 * Only `ok` takes posts: a person's own web chat, alive and out of the Trash.
 */
export type CronDeliveryChat =
  | { state: "ok"; sessionKey: string }
  | { state: "missing" | "trashed" | "not-a-chat"; sessionKey: string };

export type CronDeliveryChatReader = (sessionKey: string) => CronDeliveryChat;

export type CronDeliveryPreflight =
  | {
      ok: true;
      /**
       * The delivery to store in place of the one asked for: set when the task
       * named no destination and the conversation it belongs to cannot receive
       * a channel delivery (posted into its chat, or kept in its run history),
       * and when a chat delivery is recorded against the task's own chat.
       */
      delivery?: CronDelivery;
    }
  | { ok: false; reason: string };

/** Did the job itself name where its output goes? "last" is not a name. */
function namesATarget(plan: { channel?: string; to?: string }): boolean {
  if (typeof plan.to === "string" && plan.to.trim()) {
    return true;
  }
  const channel = typeof plan.channel === "string" ? plan.channel.trim() : "";
  return Boolean(channel) && channel !== "last";
}

/**
 * The delivery a task that named no destination is given when its own
 * conversation cannot receive one: nothing is sent and each run's answer is
 * kept in the run log. Everything else the task set is kept as it was, so an
 * edit later naming a channel finds its other settings in place.
 */
function keptInRunHistory(delivery: CronDelivery | undefined): CronDelivery {
  return { ...delivery, mode: "none" };
}

/** The same with each answer posted into the task's own chat instead. */
function postedIntoChat(delivery: CronDelivery | undefined, sessionKey: string): CronDelivery {
  return { ...delivery, mode: "chat", sessionKey };
}

function readChatSafely(readChat: CronDeliveryChatReader, sessionKey: string): CronDeliveryChat {
  try {
    return readChat(sessionKey);
  } catch {
    return { state: "missing", sessionKey };
  }
}

/**
 * The chat an unnamed task posts into: the one it was made in, when that is a
 * person's web chat it can post into. Only an isolated run has an answer to
 * post; a run bound to a chat already answers in it.
 */
function chatForUnnamedTask(
  job: CronDeliveryPreflightJob,
  readChat: CronDeliveryChatReader | undefined,
): string | undefined {
  const sessionKey = job.sessionKey?.trim();
  if (!readChat || !sessionKey || job.sessionTarget !== "isolated" || job.payload.kind !== "agentTurn") {
    return undefined;
  }
  const chat = readChatSafely(readChat, sessionKey);
  return chat.state === "ok" ? chat.sessionKey : undefined;
}

const CHAT_STATE_WORDS: Record<Exclude<CronDeliveryChat["state"], "ok">, string> = {
  missing: "that chat no longer exists",
  trashed: "that chat is in the Trash",
  "not-a-chat": "it was not made in a person's web chat",
};

/**
 * A chat delivery asked for by name (the Scheduled Tasks form, an edit): it
 * posts into the chat that created the task and no other, so the key recorded
 * is the task's own, whatever was sent (#532).
 */
function checkChatDelivery(
  job: CronDeliveryPreflightJob,
  askedFor: string | undefined,
  readChat: CronDeliveryChatReader | undefined,
): CronDeliveryPreflight {
  const own = job.sessionKey?.trim();
  if (!own) {
    return {
      ok: false,
      reason:
        "this task has no chat to post into: it was not made in a chat. Use delivery mode none, or name a channel.",
    };
  }
  if (!readChat) {
    return askedFor && askedFor !== own
      ? { ok: false, reason: "a scheduled task posts its answers only into the chat it was made in" }
      : { ok: true, delivery: postedIntoChat(job.delivery, own) };
  }
  const chat = readChatSafely(readChat, own);
  if (chat.state !== "ok") {
    return {
      ok: false,
      reason: `this task cannot post into its chat: ${CHAT_STATE_WORDS[chat.state]}. Use delivery mode none, or name a channel.`,
    };
  }
  if (askedFor && readChatSafely(readChat, askedFor).sessionKey !== chat.sessionKey) {
    return { ok: false, reason: "a scheduled task posts its answers only into the chat it was made in" };
  }
  return { ok: true, delivery: postedIntoChat(job.delivery, chat.sessionKey) };
}

export async function checkCronDeliveryResolvable(params: {
  cfg: PlayerOneConfig;
  agentId: string;
  job: CronDeliveryPreflightJob;
  resolveTarget?: typeof resolveDeliveryTarget;
  /**
   * Reads the chat a task would post into. Without it no task is given a chat
   * delivery by default, and a chat delivery asked for is recorded unchecked.
   */
  readChat?: CronDeliveryChatReader;
}): Promise<CronDeliveryPreflight> {
  const plan = resolveCronDeliveryPlan(params.job as CronJob);
  if (plan.mode === "chat") {
    return checkChatDelivery(params.job, plan.sessionKey, params.readChat);
  }
  // Webhook delivery is validated by its own URL check, and a task with no
  // channel delivery has nothing to resolve.
  if (plan.mode !== "announce" || !plan.requested) {
    return { ok: true };
  }
  const named = namesATarget(plan);
  const resolveTarget = params.resolveTarget ?? resolveDeliveryTarget;
  const resolved = await resolveTarget(params.cfg, params.agentId, {
    channel: plan.channel ?? "last",
    to: plan.to,
    accountId: plan.accountId,
    sessionKey: params.job.sessionKey,
    implicitTargetScope: named ? "any-recent-conversation" : "bound-session",
  });
  if (resolved.ok) {
    return { ok: true };
  }
  if (!named) {
    const chat = chatForUnnamedTask(params.job, params.readChat);
    return {
      ok: true,
      delivery: chat ? postedIntoChat(params.job.delivery, chat) : keptInRunHistory(params.job.delivery),
    };
  }
  return {
    ok: false,
    reason: `this task has nowhere to deliver: ${resolved.error.message}`,
  };
}
