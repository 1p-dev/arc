/**
 * What an Arc app may not send to a method it may call: a table of parameters per method, asked once at the gate
 * with the request's parameters (`handleGatewayRequest`, `gateway/server-methods.ts`), so no handler carries its own
 * app check. Every app's words are marked as the app's (`APP_STAMPED_PARAMS`): never the agent's, a bridge's or a
 * provenance of its choosing. An app that is not this installation's also sends no turn system prompt, session
 * settings or consent that can bill (`APP_REFUSED_PARAMS`); this installation's apps send what the operator's page may.
 *
 * A check that needs state the gate lacks stays in its handler and asks a named function here: a chat another
 * instance opened is known only from the session store, so `chat.appendMessage` asks `appHostedChatRefusal`.
 */

import { ErrorCodes, errorShape } from "../../gateway/protocol/schema/error-codes.js";
import type { ErrorShape } from "../../gateway/protocol/schema/types.js";
import { appIsThisInstallations } from "./access.js";
import { appConnectionOf, type AppMarkedClient } from "./identity.js";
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

/**
 * What every app's message may not say about itself, this installation's included: whose words they are and where
 * they came from are the runtime's to stamp, so each message, answer and approval is marked with the app it came from
 * (`sender.ts`, `appInputProvenance`, `appAnswerer`). An app writes as the operator, never as the agent, a bridge or a
 * provenance of its own choosing.
 */
export const APP_STAMPED_PARAMS: Readonly<Record<string, AppParamRule>> = {
  "chat.appendMessage": {
    refused: { role: ["assistant"] },
    answer: CHAT_APPEND_ANSWER,
  },
  agent: {
    refused: { inputProvenance: "any", teamChat: "any" },
    answer: { in: "error", message: "an app's message carries the provenance the runtime stamps, never its own" },
  },
  // The ACP bridge's provenance and receipt: an app is never the bridge, whatever its connect frame says.
  "chat.send": {
    refused: { systemInputProvenance: "any", systemProvenanceReceipt: "any" },
    answer: { in: "error", message: "an app sends a message, never a bridge's provenance" },
  },
};

/**
 * What an app that is not this installation's (a downloaded one; none exist) may not send, beside the stamps above.
 * This installation's apps are the operator, like the UI (Frank, 24 Nov 2026, 23:00-23:03), and send what the
 * operator's page may.
 */
export const APP_REFUSED_PARAMS: Readonly<Record<string, AppParamRule>> = {
  // A turn's system prompt and its session's overrides.
  "chat.appendMessage": {
    refused: { extraSystemPrompt: "any", sessionOverrides: "any" },
    answer: CHAT_APPEND_ANSWER,
  },
  agent: {
    refused: { extraSystemPrompt: "any", sessionOverrides: "any" },
    answer: { in: "error", message: "an app sends a message, never a system prompt or session overrides" },
  },
  // The same context through the web chat's own door (T-9d2b4e6a1f37).
  "chat.send": {
    refused: { extraSystemPrompt: "any", sessionOverrides: "any" },
    answer: { in: "error", message: "an app sends a message, never a system prompt or session overrides" },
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
  // An app opening another app (or a configurable page, which hosts apps) would mint a session the person never asked for.
  "panels.open": {
    refused: { kind: ["app", "page"] },
    answer: { in: "error", message: "an app does not open an app or page; the person opens it, or their agent" },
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
  const app = appConnectionOf(client);
  if (!app) {
    return null;
  }
  const sent =
    params && typeof params === "object" && !Array.isArray(params) ? (params as Record<string, unknown>) : {};
  const tables = appIsThisInstallations(app) ? [APP_STAMPED_PARAMS] : [APP_STAMPED_PARAMS, APP_REFUSED_PARAMS];
  for (const table of tables) {
    const rule = Object.hasOwn(table, method) ? table[method] : undefined;
    for (const [name, refused] of Object.entries(rule?.refused ?? {})) {
      if (rule && sends(sent[name], refused)) {
        return refusalOf(rule.answer);
      }
    }
  }
  return null;
}

/**
 * `chat.appendMessage` into a chat another instance opened, whose owner door gives a turn the owner's authority.
 * The handler knows that from the session store, and asks only for an app's request (`isHostedChat` is lazy).
 */
export function appHostedChatRefusal(client: AppMarkedClient, isHostedChat: () => boolean): AppRefusal | null {
  // This installation's apps are the operator, and append where the operator's page may.
  const app = appConnectionOf(client);
  return app && !appIsThisInstallations(app) && isHostedChat() ? refusalOf(CHAT_APPEND_ANSWER) : null;
}
