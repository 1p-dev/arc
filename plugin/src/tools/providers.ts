/**
 * providers -- connect an OpenAI-compatible or Ollama AI provider for the
 * operator, from chat, using a key they supply.
 *
 * Thin over the same gateway RPCs the Settings -> Providers UI uses; no local
 * logic:
 *   - `providers.list`: the connected providers.
 *   - `providers.discover`: the live model list for an endpoint (writes nothing).
 *   - `providers.connect`: store the key in auth-profiles (fail-safe writer) and
 *     save the connection with discovery on.
 *
 * The credential boundary: the operator must give the key in chat; this tool
 * never invents or fetches one. The key goes to auth-profiles, never into the
 * connection/config. The tool is main/owner-only (TOOLS_PROVISIONING, beside
 * site_admin) -- the same admin surface that already edits config -- and the
 * underlying providers.connect RPC is admin-scoped.
 *
 * Flow: discover first (show the operator the models), let them pick or take
 * all, then connect.
 */

import { withLoopbackGateway } from "../gateway-loopback.js";
import { vaultResolve } from "../vault.js";

function ok(data: Record<string, unknown>) {
  return { status: "ok", ...data };
}
function err(code: string, message: string) {
  return { status: "error", error: code, message };
}

/**
 * Resolve an apiKey input into a raw key. The operator's key reaches the agent
 * as a `vault:` secret reference (that is what a `user_prompt` secret field
 * hands over -- the raw key never enters the chat transcript), so resolve that
 * to plaintext here, plugin-side (the gateway can't -- the vault is in-process).
 * A raw key passes through unchanged. Returns `{ error }` when a vault ref can't
 * be resolved (expired, or wiped by a gateway restart since it was entered).
 */
function resolveApiKeyInput(raw: unknown): { key: string } | { error: string } {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (!value) return { key: "" };
  if (value.startsWith("vault:")) {
    const resolved = vaultResolve(value);
    if (!resolved) {
      return {
        error:
          "That key reference has expired (or the gateway restarted since the operator entered it). Ask the operator to enter the key again, then retry -- do not fall back to editing config.",
      };
    }
    return { key: resolved };
  }
  return { key: value };
}

interface DiscoverResult {
  reachable: boolean;
  status?: number;
  authRequired?: boolean;
  models: string[];
  error?: string;
}

/** Slugify a display name into a stable provider id. */
function slugId(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

/**
 * Normalise an OpenAI-compatible base URL. A bare host (no path, or just "/")
 * gets the conventional `/v1` appended; a base that ALREADY carries a path -- e.g.
 * z.ai's `https://api.z.ai/api/paas/v4`, or an explicit `.../v1` -- is used as-is,
 * so we never double up to `.../v4/v1` (which 404s on /models and /chat/completions).
 */
function openaiBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  try {
    const u = new URL(trimmed);
    if (!u.pathname || u.pathname === "/") return `${trimmed}/v1`;
    return trimmed;
  } catch {
    return trimmed;
  }
}

function normalizeConnection(params: Record<string, unknown>) {
  const isOllama = String(params.apiType ?? "openai").toLowerCase() === "ollama";
  const raw = String(params.baseUrl ?? "").trim().replace(/\/+$/, "");
  const id = slugId(String(params.name ?? params.id ?? ""));
  return {
    isOllama,
    id,
    // Ollama: the native API lives at the host root (strip a trailing /api).
    baseUrl: isOllama ? raw.replace(/\/api$/i, "") : openaiBaseUrl(raw),
    api: isOllama ? "ollama" : "openai-completions",
    type: isOllama ? "ollama" : "openai_compat",
  };
}

export function createProvidersTool() {
  return {
    name: "providers",
    label: "Connect AI providers (discover models + connect with a key)",
    description:
      "Connect an OpenAI-compatible or Ollama AI provider for the operator, using a key THEY supply in this chat (never invent or look up a key). action=list (default): the connected providers. action=discover: given baseUrl (+ apiKey, apiType), fetch the endpoint's live model list -- writes nothing -- so you can show it and let the operator pick or take all. action=connect: given name, baseUrl, apiKey (+ apiType), save the connection (live model discovery stays on) and store the key securely in auth-profiles (never in config). Always discover first, show the models, confirm with the operator, then connect. apiType: 'openai' (OpenAI-compatible, /v1/models -- the default) or 'ollama' (native, /api/tags). This is the proper path -- do NOT hand-write provider config. Main/owner only.",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["list", "discover", "connect"],
          description: "What to do. Defaults to 'list'.",
        },
        name: {
          type: "string",
          description: "connect: a friendly provider name; it becomes the provider id (slugified).",
        },
        baseUrl: {
          type: "string",
          description:
            "discover/connect: the provider's base URL (host, without /v1 -- a trailing /v1 is tolerated). For Ollama, the host without /api.",
        },
        apiKey: {
          type: "string",
          description:
            "discover (optional) / connect (required): the operator's API key, OR the `vault:` reference a user_prompt secret field hands you (preferred -- keeps the raw key out of the chat). The tool resolves the reference itself. Used to reach the endpoint and, on connect, stored in auth-profiles -- never written into config. Only ever the key/reference the operator gave you in chat.",
        },
        apiType: {
          type: "string",
          enum: ["openai", "ollama"],
          description: "Endpoint shape: 'openai' (OpenAI-compatible, default) or 'ollama' (native).",
        },
      },
      required: [],
    },
    // The runtime invokes tools as execute(toolCallId, params, signal, onUpdate)
    // -- params is the SECOND arg. Reading it as the first (a single-arg
    // signature) binds `params` to the toolCallId STRING, so params.action is
    // undefined and every call silently defaults to "list". Match the contract
    // every other plugin tool uses.
    execute: async (_id: string, params: Record<string, unknown>) => {
      const action = typeof params.action === "string" ? params.action : "list";
      try {
        switch (action) {
          case "list": {
            const providers = await withLoopbackGateway(async (client) => {
              const payload = await client.request<{ providers?: unknown[] }>("providers.list", {});
              return payload?.providers ?? [];
            });
            return ok({ providers });
          }
          case "discover": {
            if (!String(params.baseUrl ?? "").trim()) {
              return err("invalid_params", "discover needs baseUrl.");
            }
            const conn = normalizeConnection(params);
            const resolvedKey = resolveApiKeyInput(params.apiKey);
            if ("error" in resolvedKey) return err("key_unresolved", resolvedKey.error);
            const apiKey = resolvedKey.key || undefined;
            const payload = await withLoopbackGateway(async (client) =>
              client.request<{ result?: DiscoverResult }>("providers.discover", {
                provider: {
                  id: conn.id || "discover-probe",
                  type: conn.type,
                  api: conn.api,
                  baseUrl: conn.baseUrl,
                },
                ...(apiKey ? { apiKey } : {}),
              }),
            );
            const disc = payload?.result;
            const models = disc?.models ?? [];
            if (models.length === 0) {
              return err(
                disc?.authRequired ? "auth_required" : "no_models",
                disc?.authRequired
                  ? "The endpoint is reachable but rejected the key (401/403). Check the API key."
                  : (disc?.error ?? "No models found at this endpoint. Check the base URL."),
              );
            }
            return ok({
              models,
              count: models.length,
              note: "Show these to the operator, then connect (action=connect) -- all of them, or the subset they pick.",
            });
          }
          case "connect": {
            const name = String(params.name ?? "").trim();
            if (!name) return err("invalid_params", "connect needs a name.");
            if (!String(params.baseUrl ?? "").trim()) {
              return err("invalid_params", "connect needs baseUrl.");
            }
            if (!(typeof params.apiKey === "string" && params.apiKey.trim())) {
              return err("invalid_params", "connect needs the operator's apiKey (or the vault: reference they gave you).");
            }
            const resolvedKey = resolveApiKeyInput(params.apiKey);
            if ("error" in resolvedKey) return err("key_unresolved", resolvedKey.error);
            const apiKey = resolvedKey.key;
            if (!apiKey) {
              return err("invalid_params", "the key reference resolved to empty -- ask the operator to re-enter it.");
            }
            const conn = normalizeConnection(params);
            if (!conn.id) return err("invalid_params", "name did not yield a usable id.");
            await withLoopbackGateway(async (client) =>
              client.request("providers.connect", {
                provider: {
                  id: conn.id,
                  type: conn.type,
                  api: conn.api,
                  baseUrl: conn.baseUrl,
                  enabled: true,
                  discovery: true,
                },
                apiKey,
              }),
            );
            return ok({
              id: conn.id,
              baseUrl: conn.baseUrl,
              api: conn.api,
              note: "Connected. The model list is discovered live and appears within a short refresh (use oc_flush_model_caches to see it immediately).",
            });
          }
          default:
            return err("invalid_action", `Unknown action: ${action}`);
        }
      } catch (e) {
        return err("providers_failed", e instanceof Error ? e.message : String(e));
      }
    },
  };
}
