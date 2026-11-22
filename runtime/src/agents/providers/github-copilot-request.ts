import { createHash } from "node:crypto";
import {
  COPILOT_DEFAULT_API_BASE_URL,
  COPILOT_REQUEST_HEADERS,
  copilotApiOrigin,
  GITHUB_COPILOT_PROVIDER_ID,
} from "./github-copilot-api.js";

/**
 * What every request to GitHub Copilot's API is sent with, on every path that sends one: an agent's turn, Arc's
 * endpoint for a harness session, a probe (security review of lane O, finding 1: the endpoint once skipped the
 * plugin's hooks and sent a fine-grained token to the row's host with no integration header). Applied at the one seam
 * every provider stream passes (`agents/pi-api-registry.ts`), pure and synchronous:
 *
 * - the host: the one GitHub named for this token's account (remembered by `github-copilot-host.ts`), else the row's
 *   when it is one of GitHub's Copilot hosts, else an individual plan's. Never another host, whatever a config or a row
 *   says, so the token reaches only GitHub's Copilot hosts;
 * - the integration the request names (`COPILOT_REQUEST_HEADERS`), over any the row names;
 * - on Chat Completions, no `store`, developer role or `reasoning_effort`, as the provider path always spoke to it.
 */

type DispatchModel = {
  provider: string;
  api: string;
  baseUrl: string;
  headers?: Record<string, string>;
  compat?: unknown;
};

const HOST_TTL_MS = 30 * 60 * 1000;
const MAX_REMEMBERED = 64;
const remembered = new Map<string, { baseUrl: string; at: number }>();

function tokenKey(token: string): string {
  return createHash("sha256").update(token.trim()).digest("hex");
}

/** Remembers the host GitHub named for a token's account (by a hash of the token, never the token). */
export function rememberCopilotHost(token: string, baseUrl: string, now: number = Date.now()): void {
  const origin = copilotApiOrigin(baseUrl);
  if (!origin || !Number.isFinite(now)) {
    return;
  }
  if (remembered.size >= MAX_REMEMBERED) {
    remembered.clear();
  }
  remembered.set(tokenKey(token), { baseUrl: origin, at: now });
}

/** The host remembered for a token while it is fresh, else undefined. */
export function rememberedCopilotHost(token: string, now: number = Date.now()): string | undefined {
  const known = remembered.get(tokenKey(token));
  return known && Number.isFinite(now) && now - known.at < HOST_TTL_MS ? known.baseUrl : undefined;
}

/** The host last remembered for a token, however old: where a request goes while GitHub cannot be asked. */
export function lastCopilotHost(token: string): string | undefined {
  return remembered.get(tokenKey(token))?.baseUrl;
}

export function forgetCopilotHost(token: string): void {
  remembered.delete(tokenKey(token));
}

/** Forgets every remembered host: for tests. */
export function forgetCopilotHosts(): void {
  remembered.clear();
}

/** The model a request to Copilot's API is sent with; any other provider's model is returned as it is. */
export function copilotDispatchModel<M extends DispatchModel>(model: M, apiKey?: string): M {
  if (model.provider !== GITHUB_COPILOT_PROVIDER_ID) {
    return model;
  }
  const baseUrl =
    (apiKey ? lastCopilotHost(apiKey) : undefined) ?? copilotApiOrigin(model.baseUrl) ?? COPILOT_DEFAULT_API_BASE_URL;
  const headers = { ...model.headers, ...COPILOT_REQUEST_HEADERS };
  // The copy keeps every field of the model it was given and changes only these three, so it is still an M.
  if (model.api !== "openai-completions") {
    return { ...model, baseUrl, headers } as M;
  }
  const compat = model.compat && typeof model.compat === "object" ? model.compat : {};
  return {
    ...model,
    baseUrl,
    headers,
    compat: { ...compat, supportsStore: false, supportsDeveloperRole: false, supportsReasoningEffort: false },
  } as M;
}
