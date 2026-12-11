import type { ProviderMessagesForward, ProviderResponsesForward } from "player-one/plugin-sdk/plugin-entry";
import { CLIPROXY_PROVIDER_ID } from "./wires.js";

/**
 * Forward hooks for CLIProxyAPI on Arc's strict Anthropic Messages (`/proxy/anthropic`)
 * and OpenAI Responses (`/proxy/openai/v1/responses`) proxy surfaces.
 *
 * Unlike direct Anthropic OAuth or direct ChatGPT Codex connections, CLIProxyAPI holds
 * the upstream OAuth credentials and performs its own upstream ceremony; Arc authenticates
 * to CLIProxyAPI with the router client API key (`x-api-key` on Messages, `Authorization:
 * Bearer` on Responses), forwards safe caller headers, and rewrites `model` to `aN/<model>`
 * per attempt in the gateway.
 */

const RESPONSES_CALLER_HEADERS = new Set([
  "openai-beta",
  "originator",
  "version",
  "user-agent",
  "x-openai-subagent",
  "x-openai-memgen-request",
  "x-responsesapi-include-timing-metrics",
]);

const RESPONSES_CALLER_HEADER_PREFIXES = ["x-codex-"];

const RESPONSES_RELAYED_HEADERS = new Set([
  "x-reasoning-included",
  "x-models-etag",
  "openai-model",
  "openai-processing-ms",
  "openai-version",
  "x-cpa-trace-id",
]);

const RESPONSES_RELAYED_HEADER_PREFIXES = ["x-ratelimit-", "x-codex-"];
const RESPONSES_WITHHELD_HEADER_PREFIXES = ["x-codex-credits-"];

function callerResponsesHeaders(
  callerHeaders: Readonly<Record<string, string | string[] | undefined>>,
): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(callerHeaders)) {
    if (value === undefined) {
      continue;
    }
    if (
      RESPONSES_CALLER_HEADERS.has(name) ||
      RESPONSES_CALLER_HEADER_PREFIXES.some((prefix) => name.startsWith(prefix))
    ) {
      headers[name] = Array.isArray(value) ? value.join(",") : value;
    }
  }
  return headers;
}

function redactRouterErrorIdentifiers(text: string): string {
  return text
    .replace(/(?<![A-Za-z0-9])org-[A-Za-z0-9]+/g, "org-[redacted]")
    .replace(/(?<![A-Za-z0-9])proj_[A-Za-z0-9]+/g, "proj_[redacted]")
    .replace(/(?<![A-Za-z0-9])sk-[A-Za-z0-9_\-*.]{4,}/g, "sk-[redacted]");
}

function isCliProxyProvider(provider: string | undefined): boolean {
  return provider?.trim().toLowerCase() === CLIPROXY_PROVIDER_ID;
}

/** CLIProxyAPI strict Anthropic Messages forward (`/v1/messages` and `/v1/messages/count_tokens`). */
export function buildCliProxyMessagesForward(): ProviderMessagesForward {
  return {
    forwards: ({ model }) => model.api === "anthropic-messages" && isCliProxyProvider(model.provider),
    upstreamUrl: ({ model, route }) => {
      const path = route === "messages" ? "/v1/messages" : "/v1/messages/count_tokens";
      return `${model.baseUrl.replace(/\/+$/, "")}${path}`;
    },
    requestHeaders: () => ({ authHeader: "x-api-key" }),
    relaysReplyHeader: (name) => name.startsWith("anthropic-") || name === "x-cpa-trace-id",
  };
}

/** CLIProxyAPI native OpenAI Responses forward (`/v1/responses`). */
export function buildCliProxyResponsesForward(): ProviderResponsesForward {
  return {
    forwards: ({ model }) => model.api === "openai-responses" && isCliProxyProvider(model.provider),
    upstreamUrl: (model) => {
      const base = model.baseUrl.replace(/\/+$/, "");
      return base.endsWith("/responses") ? base : `${base}/responses`;
    },
    requestHeaders: (ctx) => ({
      ...callerResponsesHeaders(ctx.callerHeaders),
      ...(ctx.sessionId ? { "session-id": ctx.sessionId, "x-client-request-id": ctx.sessionId } : {}),
    }),
    relaysReplyHeader: (name) => {
      if (RESPONSES_WITHHELD_HEADER_PREFIXES.some((prefix) => name.startsWith(prefix))) {
        return false;
      }
      return (
        RESPONSES_RELAYED_HEADERS.has(name) ||
        RESPONSES_RELAYED_HEADER_PREFIXES.some((prefix) => name.startsWith(prefix))
      );
    },
    redactRefusalText: redactRouterErrorIdentifiers,
  };
}
