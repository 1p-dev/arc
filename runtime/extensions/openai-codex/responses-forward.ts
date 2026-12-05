import type { ProviderResponsesForward, ProviderRuntimeModel } from "player-one/plugin-sdk/plugin-entry";
import { deriveCodexAccountId } from "player-one/plugin-sdk/provider-auth";
import { usageLimitAnswer } from "./account-limit.js";

/**
 * What the LLM endpoint needs to forward an OpenAI Responses request to the
 * ChatGPT backend with a ChatGPT sign-in (`ProviderResponsesForward`,
 * plugins/types.ts). Self-contained in `openai-codex` for full portability.
 */

const CALLER_HEADERS = new Set([
  "openai-beta",
  "originator",
  "version",
  "user-agent",
  "x-openai-subagent",
  "x-openai-memgen-request",
  "x-responsesapi-include-timing-metrics",
]);
const CALLER_HEADER_PREFIXES = ["x-codex-"];

const RELAYED_HEADERS = new Set([
  "x-reasoning-included",
  "x-models-etag",
  "openai-model",
  "openai-processing-ms",
  "openai-version",
]);
const RELAYED_HEADER_PREFIXES = ["x-ratelimit-", "x-codex-"];
const WITHHELD_HEADER_PREFIXES = ["x-codex-credits-"];

export function relaysCodexReplyHeader(name: string): boolean {
  if (WITHHELD_HEADER_PREFIXES.some((prefix) => name.startsWith(prefix))) {
    return false;
  }
  return RELAYED_HEADERS.has(name) || RELAYED_HEADER_PREFIXES.some((prefix) => name.startsWith(prefix));
}

export function redactCodexIdentifiers(text: string): string {
  return text
    .replace(/(?<![A-Za-z0-9])org-[A-Za-z0-9]+/g, "org-[redacted]")
    .replace(/(?<![A-Za-z0-9])proj_[A-Za-z0-9]+/g, "proj_[redacted]")
    .replace(/(?<![A-Za-z0-9])sk-[A-Za-z0-9_\-*.]{4,}/g, "sk-[redacted]");
}

function callerHeadersForUpstream(
  callerHeaders: Readonly<Record<string, string | string[] | undefined>>,
): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(callerHeaders)) {
    if (value === undefined) {
      continue;
    }
    if (CALLER_HEADERS.has(name) || CALLER_HEADER_PREFIXES.some((prefix) => name.startsWith(prefix))) {
      headers[name] = Array.isArray(value) ? value.join(",") : value;
    }
  }
  return headers;
}

function sessionHeaders(sessionId: string | undefined): Record<string, string> {
  return sessionId ? { "session-id": sessionId, "x-client-request-id": sessionId } : {};
}

const CHATGPT_DEFAULT_INSTRUCTIONS = "You are a helpful assistant.";
const CHATGPT_DEFAULT_ORIGINATOR = "pi";
const CHATGPT_ORIGIN = "https://chatgpt.com";

function isChatGptBackend(model: ProviderRuntimeModel): boolean {
  try {
    const url = new URL(model.baseUrl);
    return model.api === "openai-codex-responses" && url.origin === CHATGPT_ORIGIN && !url.username && !url.password;
  } catch {
    return false;
  }
}

function chatGptUrl(model: ProviderRuntimeModel): string {
  const base = model.baseUrl.replace(/\/+$/, "");
  if (base.endsWith("/codex/responses")) {
    return base;
  }
  return base.endsWith("/codex") ? `${base}/responses` : `${base}/codex/responses`;
}

/** The ChatGPT backend (`openai-codex`, a ChatGPT sign-in). */
export function buildOpenAICodexResponsesForward(): ProviderResponsesForward {
  return {
    // The backend answers a streaming call only, so a request that does not ask for one is translated.
    forwards: ({ model, body }) => isChatGptBackend(model) && body.stream === true,
    upstreamUrl: chatGptUrl,
    // `stream: true` and an `instructions` string, which the backend refuses a call without; `input` as a list, not a
    // bare string; and no `max_output_tokens`, which it does not take. Codex sends all of these in the form it wants.
    prepareBody: ({ body }) => {
      body.stream = true;
      if (typeof body.instructions !== "string" || body.instructions.length === 0) {
        body.instructions = CHATGPT_DEFAULT_INSTRUCTIONS;
      }
      if (typeof body.input === "string") {
        body.input = [{ type: "message", role: "user", content: [{ type: "input_text", text: body.input }] }];
      }
      if (body.max_output_tokens !== undefined) {
        delete body.max_output_tokens;
        return { dropped: ["max-output-tokens"] };
      }
      return undefined;
    },
    requestHeaders: (ctx) => {
      const accountId = deriveCodexAccountId(ctx.credential);
      if (!accountId) {
        throw new Error("the ChatGPT sign-in names no account");
      }
      const caller = callerHeadersForUpstream(ctx.callerHeaders);
      const row = Object.fromEntries(
        Object.entries(ctx.model.headers ?? {}).map(([name, value]) => [name.toLowerCase(), value]),
      );
      const beta = [
        ...new Set(
          [
            "responses=experimental",
            ...(row["openai-beta"] ?? "").split(","),
            ...(caller["openai-beta"] ?? "").split(","),
          ].map((part) => part.trim()),
        ),
      ]
        .filter(Boolean)
        .join(",");
      return {
        ...caller,
        ...sessionHeaders(ctx.sessionId),
        "chatgpt-account-id": accountId,
        "openai-beta": beta,
        originator: caller.originator ?? row.originator ?? CHATGPT_DEFAULT_ORIGINATOR,
        "user-agent": caller["user-agent"] ?? row["user-agent"] ?? CHATGPT_DEFAULT_ORIGINATOR,
      };
    },
    relaysReplyHeader: relaysCodexReplyHeader,
    redactRefusalText: redactCodexIdentifiers,
    limitAnswer: usageLimitAnswer,
  };
}
