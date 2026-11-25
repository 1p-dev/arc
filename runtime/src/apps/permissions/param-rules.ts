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
 * `chat.appendMessage` and `memory_accounts.*` answer every refusal, or as a request error.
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

export const APP_REFUSED_PARAMS: Readonly<Record<string, AppParamRule>> = {
  // The agent's words, the turn's system prompt and its session's overrides.
  "chat.appendMessage": {
    refused: { role: ["assistant"], extraSystemPrompt: "any", sessionOverrides: "any" },
    answer: CHAT_APPEND_ANSWER,
  },
  // The same two, as `chat.appendMessage` refuses them, and any provenance: where a message came from is the
  // runtime's to stamp, and an app's is always the app's (`sender.ts`, `appInputProvenance`). And a session id,
  // which is no session key the project fence can place: the session is named by key (`project-fence.ts`). Where
  // the reply goes is not refused: this installation's apps are the operator, and the operator's page may deliver
  // (Frank, 24 Nov 2026, 23:02).
  agent: {
    refused: { extraSystemPrompt: "any", sessionOverrides: "any", inputProvenance: "any", sessionId: "any" },
    answer: {
      in: "error",
      message: "an app sends a message to a session it names by key, never a system prompt, session overrides, a session id or provenance",
    },
  },
  // The ACP bridge's provenance and receipt: an app is never the bridge, whatever its connect frame says.
  "chat.send": {
    refused: { systemInputProvenance: "any", systemProvenanceReceipt: "any" },
    answer: { in: "error", message: "an app sends a message, never a bridge's provenance" },
  },
  // Making an account's memories automatic can bill, and `confirm` is the page's yes to that: the person's own (the
  // design review of 21 Nov 2026). An app may still move an account to when-picked.
  "memory_accounts.set_place": {
    refused: { confirm: [true], place: ["automatic"] },
    answer: {
      in: "payload",
      code: "operator_only",
      message: "Only the operator makes a memory account automatic or confirms it, on the Accounts page.",
    },
  },
  // An app tab is opened by the person or their agent; an app opening another app (or itself again) would mint a
  // session the person never asked for, as `apps.session.*` is refused to an app.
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
