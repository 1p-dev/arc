/**
 * What an Arc app may not send to a method it may call: a table of parameters per method, asked once at the gate
 * with the request's parameters (`handleGatewayRequest`, `gateway/server-methods.ts`), so no handler carries its own
 * app check. An app writes the person's own words and nothing else: never the agent's, never a turn's system prompt
 * or its session's settings, and never a consent that can bill.
 *
 * A check that needs state the gate lacks stays in its handler and asks a named function here: a chat another
 * instance opened is known only from the session store, so `chat.appendMessage` asks `appHostedChatRefusal`.
 */

import { ErrorCodes, errorShape } from "../../gateway/protocol/schema/error-codes.js";
import type { ErrorShape } from "../../gateway/protocol/schema/types.js";
import { isAppClient, type AppMarkedClient } from "./identity.js";
import { APP_METHOD_REFUSED_CODE } from "./method-fence.js";

/** A parameter an app may not send: with any value at all, or with one of the values listed. */
export type AppRefusedParam = "any" | readonly (string | boolean)[];

/**
 * How the method answers the refusal, kept as each method answered it before the table: in the payload, the way
 * `chat.appendMessage` answers every refusal, or as a request error.
 */
export type AppRefusalAnswer = { in: "payload"; code: string; message: string } | { in: "error"; message: string };

export type AppParamRule = {
  refused: Readonly<Record<string, AppRefusedParam>>;
  answer: AppRefusalAnswer;
};

/** The arguments the gate (or a handler) responds with: `respond(false, refusal.payload, refusal.error)`. */
export type AppRefusal =
  | { payload: { error: string; message: string }; error?: undefined }
  | { payload?: undefined; error: ErrorShape };

const CHAT_APPEND_ANSWER: AppRefusalAnswer = {
  in: "payload",
  code: APP_METHOD_REFUSED_CODE,
  message: "An app adds the person's own message to an ordinary chat, and nothing else.",
};

/**
 * Every field of `agent` that says where its reply goes or whether it leaves the chat (`agent.ts`, the delivery
 * plan): `replyTo` is read before `to`, the route comes from `replyChannel` or `channel` and `replyAccountId` or
 * `accountId`, and `deliver` turns it on. The PR 195 delta review found `replyTo` open beside the refused `to`, which
 * let an app make the person's agent reply to any outside recipient, so an app sets none of them.
 */
const DELIVERY_FIELDS = [
  "to",
  "replyTo",
  "channel",
  "replyChannel",
  "accountId",
  "replyAccountId",
  "threadId",
  "groupId",
  "groupChannel",
  "groupSpace",
  "deliver",
  "bestEffortDeliver",
] as const;
const DELIVERY_REFUSED: Record<(typeof DELIVERY_FIELDS)[number], "any"> = Object.fromEntries(
  DELIVERY_FIELDS.map((name) => [name, "any" as const]),
) as Record<(typeof DELIVERY_FIELDS)[number], "any">;

export const APP_REFUSED_PARAMS: Readonly<Record<string, AppParamRule>> = {
  // The agent's words, the turn's system prompt and its session's overrides.
  "chat.appendMessage": {
    refused: { role: ["assistant"], extraSystemPrompt: "any", sessionOverrides: "any" },
    answer: CHAT_APPEND_ANSWER,
  },
  // The same two, as `chat.appendMessage` refuses them. And the two other ways to name where the turn runs: a session
  // id, which is no session key the project fence can place, and every delivery field (`DELIVERY_FIELDS`). The
  // session must be named by key (`project-fence.ts`).
  agent: {
    refused: { extraSystemPrompt: "any", sessionOverrides: "any", sessionId: "any", ...DELIVERY_REFUSED },
    answer: {
      in: "error",
      message:
        "an app sends a message to a session it names by key, never a system prompt, session overrides, a session id or a delivery field",
    },
  },
  // `deliver` is the only delivery field `chat.send` takes: it sends the reply out of the chat by the session's own route.
  "chat.send": {
    refused: { deliver: "any" },
    answer: { in: "error", message: "an app's message stays in its chat: an app sets no delivery field" },
  },
  // An app tab is opened by the person or their agent; an app opening another app (or itself again) would mint a
  // session the person never asked for.
  "panels.open": {
    refused: { kind: ["app"] },
    answer: { in: "error", message: "an app does not open an app; the person opens it, or their agent" },
  },
};

function refusalOf(answer: AppRefusalAnswer): AppRefusal {
  if (answer.in === "payload") {
    return { payload: { error: answer.code, message: answer.message } };
  }
  return {
    error: errorShape(ErrorCodes.INVALID_REQUEST, answer.message, { details: { code: APP_METHOD_REFUSED_CODE } }),
  };
}

function sends(value: unknown, refused: AppRefusedParam): boolean {
  return refused === "any" ? value !== undefined : refused.some((candidate) => candidate === value);
}

/** The gate's answer for an app's request by its parameters, or null when it may send them. */
export function appParamsRefusal(method: string, params: unknown, client: AppMarkedClient): AppRefusal | null {
  const rule = Object.hasOwn(APP_REFUSED_PARAMS, method) ? APP_REFUSED_PARAMS[method] : undefined;
  if (!rule || !isAppClient(client)) {
    return null;
  }
  const sent = params && typeof params === "object" && !Array.isArray(params) ? (params as Record<string, unknown>) : {};
  for (const [name, refused] of Object.entries(rule.refused)) {
    if (sends(sent[name], refused)) {
      return refusalOf(rule.answer);
    }
  }
  return null;
}

/**
 * `chat.appendMessage` into a chat another instance opened, whose owner door gives a turn the owner's authority.
 * The handler knows that from the session store, and asks only for an app's request (`isHostedChat` is lazy).
 */
export function appHostedChatRefusal(client: AppMarkedClient, isHostedChat: () => boolean): AppRefusal | null {
  return isAppClient(client) && isHostedChat() ? refusalOf(CHAT_APPEND_ANSWER) : null;
}
