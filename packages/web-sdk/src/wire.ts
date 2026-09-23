/**
 * The A2A shapes this client sends and reads, in the SDK's own types.
 *
 * TYPES ONLY from `@a2a-js/sdk`: the values (the protobuf message codecs) live
 * in the client bundle the transport already carries, so importing them from
 * the package root would put a second copy of every codec in the page. The two
 * enum values this file needs are therefore numbers, and
 * `test/wire.test.ts` pins them against the SDK's own enums.
 *
 * WHAT EASY READS AND WRITES, beyond plain A2A, and where the runtime owns it:
 *
 *   message.metadata["easy.caller"]  = { kind }   `runtime/src/a2a/open/caller-declaration.ts`
 *   message.metadata["easy.visitor"] = { id }     the visitor-id contract (see `agent.ts`)
 *   reply.metadata["easy.a2a"].author             `runtime/src/a2a/wire/reply-author.ts`
 *   refusal.metadata.reason                       `runtime/src/a2a/open/limits.ts`
 */

import type { Message, Part, SendMessageRequest, StreamResponse, Task } from "@a2a-js/sdk";
import { isLimitRefusalCode, LimitReachedError } from "./errors.js";

/** `Role.ROLE_USER` in the SDK's enum. */
export const ROLE_USER = 1 as Message["role"];

/** The key a public caller declares itself under. */
export const CALLER_METADATA_KEY = "easy.caller";
/** The key a stable visitor id rides under. */
export const VISITOR_METADATA_KEY = "easy.visitor";
/** The one key Easy writes into a reply's metadata. */
export const EASY_METADATA_KEY = "easy.a2a";
/** The key a refusing message names its limit under. */
export const REFUSAL_METADATA_KEY = "reason";

export type Caller = "person" | "agent";

/** A task's state, in A2A's own words. */
export type TaskStateName =
  | "submitted"
  | "working"
  | "input-required"
  | "auth-required"
  | "completed"
  | "canceled"
  | "failed"
  | "rejected"
  | "unknown";

/** `TaskState` in the SDK's enum, by number. */
const TASK_STATE_NAMES: Record<number, TaskStateName> = {
  1: "submitted",
  2: "working",
  3: "completed",
  4: "failed",
  5: "canceled",
  6: "input-required",
  7: "rejected",
  8: "auth-required",
};

export function taskStateName(state: number | undefined): TaskStateName {
  return (state !== undefined && TASK_STATE_NAMES[state]) || "unknown";
}

/**
 * Whether the turn is over and nothing more will come on this task: a terminal
 * state, or one that waits for the person.
 */
export function isTurnOver(state: TaskStateName): boolean {
  return (
    state === "completed" ||
    state === "failed" ||
    state === "canceled" ||
    state === "rejected" ||
    state === "input-required" ||
    state === "auth-required"
  );
}

/** Who answered, when the reply says. */
export type Author = { kind: "agent" | "person"; name: string };

function newMessageId(): string {
  const crypto = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (crypto?.randomUUID) return crypto.randomUUID();
  return `m-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

/**
 * One message from the person or agent using the link.
 *
 * A task id is never sent: every message is a new task in the conversation,
 * and the server issues it.
 */
export function buildSendRequest(params: {
  text: string;
  contextId?: string;
  caller: Caller;
  visitorId?: string;
}): SendMessageRequest {
  const metadata: Record<string, unknown> = { [CALLER_METADATA_KEY]: { kind: params.caller } };
  if (params.visitorId) {
    metadata[VISITOR_METADATA_KEY] = { id: params.visitorId };
  }
  const part: Part = { content: { $case: "text", value: params.text }, metadata: undefined, filename: "", mediaType: "" };
  return {
    tenant: "",
    message: {
      messageId: newMessageId(),
      contextId: params.contextId ?? "",
      taskId: "",
      role: ROLE_USER,
      parts: [part],
      metadata,
      extensions: [],
      referenceTaskIds: [],
    },
    configuration: undefined,
    metadata: undefined,
  };
}

/**
 * The text of a list of parts, a blank line between them. Files and data are
 * not text and are skipped. A blocking send's answer carries one part for each
 * message the agent wrote, so this is also how a streamed reply is joined.
 */
export const PART_SEPARATOR = "\n\n";

export function partsText(parts: readonly Part[] | undefined): string {
  const texts: string[] = [];
  for (const part of parts ?? []) {
    if (part.content?.$case === "text" && part.content.value) {
      texts.push(part.content.value);
    }
  }
  return texts.join(PART_SEPARATOR);
}

/** Who wrote this message, when it says. */
export function messageAuthor(message: Message | undefined): Author | undefined {
  const easy = message?.metadata?.[EASY_METADATA_KEY] as { author?: { kind?: unknown; displayName?: unknown } } | undefined;
  const author = easy?.author;
  if (!author || (author.kind !== "agent" && author.kind !== "person") || typeof author.displayName !== "string") {
    return undefined;
  }
  return { kind: author.kind, name: author.displayName };
}

/**
 * Throw when this message is the link saying no.
 *
 * A limit is answered as an agent message so any A2A client can show it; this
 * client turns it into an error, so an app cannot mistake it for the agent.
 */
export function throwIfRefusal(message: Message): void {
  const reason = message.metadata?.[REFUSAL_METADATA_KEY];
  if (isLimitRefusalCode(reason)) {
    const notice = partsText(message.parts);
    throw new LimitReachedError(reason, notice || reason, { notice });
  }
}

export function isTask(result: Message | Task): result is Task {
  return "status" in result;
}

export type Frame = NonNullable<StreamResponse["payload"]>;

/** 128 random bits, base64url, no padding: 22 characters. */
export function mintVisitorId(): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export const VISITOR_ID_PATTERN = /^[A-Za-z0-9_-]{22}$/;
