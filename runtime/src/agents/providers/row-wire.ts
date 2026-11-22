import { getKnownProvider } from "./known-providers.js";

/** The API and base URL a model is sent on, or a connection names (`models.providers.<id>`). */
export interface Wire {
  api?: string;
  baseUrl?: string;
}

function sameUrl(a: string, b: string): boolean {
  return a.trim().replace(/\/+$/, "") === b.trim().replace(/\/+$/, "");
}

/**
 * The API and base URL one of a provider's models is sent on, from the model's own (a catalogue row, as the registry
 * holds it, or a plugin's model) and the provider's connection. The one rule for it (#164).
 *
 * The curated row owns its wire (operator ruling, 22 Nov 2026). Connecting a built-in provider on Accounts stores the
 * API and base URL of its KNOWN_PROVIDERS entry, and those once replaced every row's at dispatch, so a provider whose
 * rows use several wires sent some on the wrong one: OpenCode Zen's Claude rows on Chat Completions, Vercel AI
 * Gateway's GPT rows on Anthropic Messages, GitHub Copilot's GPT-4.1 on Responses, which Copilot refuses. So, for a
 * curated built-in provider:
 *
 * - the connection's API replaces the row's only when it differs from the entry's. Equal to it, it is the default that
 *   connecting filled in, now or in an older build, and not a choice; an operator who typed the same value chose
 *   nothing a row would notice;
 * - a row on a wire the entry serves at a path of its own (`baseUrlByApi`) keeps that path while the connection names
 *   the entry's base URL. Any other base URL the connection names (a region, a proxy) is the operator's, and wins.
 *
 * Any other provider (a custom endpoint, or a built-in whose models are discovered live) is the operator's own: its
 * connection's API and base URL are the wire of every model it serves, as before.
 */
export function rowWire(params: { provider: string; row: Wire; connection: Wire }): Wire {
  const { row, connection } = params;
  const known = getKnownProvider(params.provider);
  if (!known?.curated) {
    return { api: connection.api ?? row.api, baseUrl: connection.baseUrl ?? row.baseUrl };
  }
  const api = connection.api && connection.api !== known.api ? connection.api : row.api;
  const wirePath = api ? known.baseUrlByApi?.[api] : undefined;
  const namedHost =
    connection.baseUrl && !(wirePath && sameUrl(connection.baseUrl, known.baseUrl)) ? connection.baseUrl : undefined;
  return { api, baseUrl: namedHost ?? wirePath ?? row.baseUrl };
}
