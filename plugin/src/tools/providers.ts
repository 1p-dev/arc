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
      "Connect an AI provider for the operator using a key THEY supply in this chat (never invent or look up a key). action=list (default): the providers already connected, `accounts` (individual credentials/auth profiles, id '<provider>:<label>'), `accountOrder` (per-provider failover order), and active structured `issues` from the model router. action=available: the connectable provider CATALOGUE -- every installed provider type (incl. not-yet-connected) + a 'custom' OpenAI-compatible/Ollama option; check this first to choose. action=discover: given baseUrl (+ apiKey, apiType), fetch a CUSTOM endpoint's live model list (writes nothing) so you can show it. action=connect: connect a provider with the operator's key. TWO connect shapes: (a) a KNOWN provider -- pass `provider` (an id from available, e.g. 'anthropic', 'xai', 'zai'); its models come from the curated catalogue. (b) a CUSTOM endpoint -- pass `name` + `baseUrl` (+ apiType); discover first, then connect. The key is stored in auth-profiles, never in config. MULTIPLE ACCOUNTS of one provider: pass a distinct `label` per account (e.g. 'work', 'personal') -- they coexist and fail over; same label overwrites. action=set_order: change the failover ORDER of a provider's accounts -- pass `provider`=<id> and `order`=its account ids ('<provider>:<label>') in the new priority (first = tried first by the model router/fallback engine). Call with just `provider` (no order) first to see the current accounts + order. action=disconnect: remove a connected provider -- pass `provider`=<id> (any id shown by action=list, including custom ones); it's removed from the providers store and drops off the providers list + model picker live. Use this instead of editing config/profile files by hand. action=cooldowns: list providers currently on COOLDOWN (over their usage limit, or genuinely rate-limited too often) and when each lifts -- the model router routes around these until they recover. action=clear_cooldown: lift a provider's cooldown now -- pass `provider`=<id>; the router will use it again immediately (it re-cools on its own if the provider is still over its limit). OAuth/subscription providers (browser sign-in) can't be connected here -- tell the operator to use Settings -> Providers. Main/owner only.",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["list", "available", "discover", "connect", "set_order", "disconnect", "cooldowns", "clear_cooldown"],
          description: "What to do. Defaults to 'list'.",
        },
        provider: {
          type: "string",
          description:
            "connect (known provider): the provider id from `available` (e.g. 'anthropic', 'xai', 'zai', 'openrouter'). Connects that brand with the operator's key; its models come from the curated catalogue. Omit for a custom endpoint (use name+baseUrl instead). set_order/disconnect: the id of the provider to act on (any id from action=list, custom ids included).",
        },
        order: {
          type: "array",
          items: { type: "string" },
          description:
            "set_order: the provider's account/profile ids ('<provider>:<label>') in the new priority order (e.g. ['anthropic:default','anthropic:work']); first is tried first. Any omitted account is appended in its current order. Omit `order` entirely to just view the current accounts + order.",
        },
        label: {
          type: "string",
          description:
            "connect (optional): account label for this credential (e.g. 'work'). A DISTINCT label adds a SECOND account for the same provider; the default is 'default'. Use this to connect more than one key for one provider.",
        },
        name: {
          type: "string",
          description:
            "connect (custom endpoint): a friendly provider name; it becomes the provider id (slugified). Use for an endpoint that isn't a known provider.",
        },
        baseUrl: {
          type: "string",
          description:
            "discover/connect (custom): the endpoint base URL (host, without /v1 -- a trailing /v1 is tolerated). For Ollama, the host without /api.",
        },
        apiKey: {
          type: "string",
          description:
            "discover (optional) / connect (required): the operator's API key, OR the `vault:` reference a user_prompt secret field hands you (preferred -- keeps the raw key out of the chat). The tool resolves the reference itself. Stored in auth-profiles on connect -- never written into config. Only ever the key/reference the operator gave you in chat.",
        },
        apiType: {
          type: "string",
          enum: ["openai", "ollama"],
          description: "Custom endpoint shape: 'openai' (OpenAI-compatible, default) or 'ollama' (native).",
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
            // providers.list is the connection store (per-provider rows);
            // onboard.status carries the per-ACCOUNT view (auth profiles, id
            // '<provider>:<label>') + the failover order the engine uses. Surface
            // those plus router-owned account issues so the agent can explain the
            // real cause without parsing model error strings.
            const result = await withLoopbackGateway(async (client) => {
              const [payload, onboard, health] = await Promise.all([
                client.request<{ providers?: unknown[] }>("providers.list", {}),
                client.request<{
                  providers?: Array<Record<string, unknown>>;
                  accountOrder?: Record<string, string[]>;
                }>("onboard.status", {}),
                client.request<{ issues?: unknown[] }>("providers.health", {}),
              ]);
              return {
                providers: payload?.providers ?? [],
                accounts: onboard?.providers ?? [],
                accountOrder: onboard?.accountOrder ?? {},
                issues: health?.issues ?? [],
              };
            });
            return ok({
              ...result,
              note: "`providers` = connected provider rows. `accounts` = individual credentials, id '<provider>:<label>'. `issues` names active account failures and recovery actions. A provider with >1 account fails over in `accountOrder`; change that with action=set_order.",
            });
          }
          case "available": {
            // The connectable catalogue: every installed provider type + a
            // "custom" endpoint option, read from the real plugin registry.
            const providers = await withLoopbackGateway(async (client) => {
              const payload = await client.request<{ providers?: unknown[] }>(
                "providers.available",
                {},
              );
              return payload?.providers ?? [];
            });
            return ok({
              providers,
              note: "Connectable provider types. For a known one: connect with provider=<id> + the operator's key (add a second account with a different label). connectableByAgent:false means it needs browser sign-in -- the operator must use Settings -> Providers.",
            });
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
            if (!(typeof params.apiKey === "string" && params.apiKey.trim())) {
              return err("invalid_params", "connect needs the operator's apiKey (or the vault: reference they gave you).");
            }
            const resolvedKey = resolveApiKeyInput(params.apiKey);
            if ("error" in resolvedKey) return err("key_unresolved", resolvedKey.error);
            const apiKey = resolvedKey.key;
            if (!apiKey) {
              return err("invalid_params", "the key reference resolved to empty -- ask the operator to re-enter it.");
            }
            const label = typeof params.label === "string" ? params.label.trim() : "";

            // (a) KNOWN provider: connect the brand by id; its models come from
            // the curated catalogue. The canonical id keeps the real extension's
            // hooks; a distinct `label` adds a second account.
            const knownId =
              typeof params.provider === "string" ? params.provider.trim().toLowerCase() : "";
            if (knownId) {
              const available = await withLoopbackGateway(async (client) => {
                const payload = await client.request<{
                  providers?: Array<Record<string, unknown>>;
                }>("providers.available", {});
                return payload?.providers ?? [];
              });
              const entry = available.find((p) => String(p.id).toLowerCase() === knownId);
              if (!entry || entry.custom === true) {
                return err(
                  "unknown_provider",
                  `"${knownId}" isn't a known provider. Use action=available to see the list, or pass name+baseUrl for a custom endpoint.`,
                );
              }
              if (entry.connectableByAgent !== true) {
                return err(
                  "oauth_required",
                  `${String(entry.label ?? knownId)} uses browser sign-in (OAuth) -- I can't complete that from chat. Ask the operator to connect it in Settings -> Providers.`,
                );
              }
              const res = await withLoopbackGateway(async (client) => {
                const r = await client.request<{ profileId?: string }>("providers.connect", {
                  provider: { id: knownId, type: knownId },
                  apiKey,
                  ...(label ? { profileLabel: label } : {}),
                });
                // Flush so the new provider's models surface in the catalogue +
                // pickers (incl. the image-model list) immediately, exactly like
                // the Settings UI connect path does -- without this the provider
                // only appears after a manual cache flush.
                await client.request("models.flushCaches", {}).catch(() => {});
                return r;
              });
              return ok({
                provider: knownId,
                profile: res?.profileId ?? `${knownId}:${label || "default"}`,
                note: "Connected (caches flushed, so its models appear in the pickers right away). Models come from the curated catalogue. Connect another key with a different label to add a second account.",
              });
            }

            // (b) CUSTOM endpoint: name + baseUrl, live model discovery.
            const name = String(params.name ?? "").trim();
            if (!name) {
              return err(
                "invalid_params",
                "connect needs `provider` (a known id from action=available) or `name`+`baseUrl` (a custom endpoint).",
              );
            }
            if (!String(params.baseUrl ?? "").trim()) {
              return err("invalid_params", "connect (custom endpoint) needs baseUrl.");
            }
            const conn = normalizeConnection(params);
            if (!conn.id) return err("invalid_params", "name did not yield a usable id.");
            await withLoopbackGateway(async (client) => {
              await client.request("providers.connect", {
                provider: {
                  id: conn.id,
                  type: conn.type,
                  api: conn.api,
                  baseUrl: conn.baseUrl,
                  enabled: true,
                  discovery: true,
                },
                apiKey,
                ...(label ? { profileLabel: label } : {}),
              });
              // Flush so the live-discovered model list surfaces in the catalogue
              // + pickers immediately, like the Settings UI connect path.
              await client.request("models.flushCaches", {}).catch(() => {});
            });
            return ok({
              id: conn.id,
              baseUrl: conn.baseUrl,
              api: conn.api,
              note: "Connected. The model list is discovered live and appears right away (caches flushed).",
            });
          }
          case "set_order": {
            // Reorder a provider's ACCOUNTS (auth-profile failover order) the
            // same way the Settings UI drag does -- providers.setAccountOrder,
            // which writes auth-profiles store.order. resolveAuthProfileOrder +
            // the model-fallback engine read exactly this, so the new order is
            // the order accounts are tried. Account ids come from onboard.status
            // (the per-account view), id '<provider>:<label>'.
            const provider = typeof params.provider === "string" ? params.provider.trim() : "";
            if (!provider) {
              return err(
                "invalid_params",
                "set_order needs `provider` -- the provider whose accounts to reorder (see action=list).",
              );
            }
            const { accounts, accountOrder } = await withLoopbackGateway(async (client) => {
              const payload = await client.request<{
                providers?: Array<Record<string, unknown>>;
                accountOrder?: Record<string, string[]>;
              }>("onboard.status", {});
              return {
                accounts: payload?.providers ?? [],
                accountOrder: payload?.accountOrder ?? {},
              };
            });
            const providerAccounts = accounts.filter(
              (a) => String(a.provider).toLowerCase() === provider.toLowerCase(),
            );
            const accountIds = providerAccounts.map((a) => String(a.id));
            if (accountIds.length === 0) {
              return err(
                "not_found",
                `No accounts found for provider "${provider}". Use action=list to see providers + accounts.`,
              );
            }
            const requested = Array.isArray(params.order)
              ? params.order.map((x) => String(x).trim()).filter(Boolean)
              : null;
            if (!requested || requested.length === 0) {
              return ok({
                provider,
                accounts: providerAccounts,
                currentOrder: accountOrder[provider] ?? accountIds,
                note: "These are the provider's accounts. Call set_order again with `order` = the account ids in the priority you want (first = tried first by the router/fallback engine). One account = nothing to reorder.",
              });
            }
            // Reject unknown ids rather than silently dropping them (a typo would
            // otherwise quietly truncate the failover order).
            const unknown = requested.filter((id) => !accountIds.includes(id));
            if (unknown.length > 0) {
              return err(
                "invalid_params",
                `Unknown account id(s) for ${provider}: ${unknown.join(", ")}. Valid ids: ${accountIds.join(", ")}.`,
              );
            }
            // Append any account the caller omitted, in its current order, so a
            // partial order never drops an account from failover.
            const full = [...requested, ...accountIds.filter((id) => !requested.includes(id))];
            await withLoopbackGateway(async (client) =>
              client.request("providers.setAccountOrder", { provider, order: full }),
            );
            return ok({
              provider,
              order: full,
              note: "Account order saved. The model router + fallback engine now try these accounts in this order. It shows live in Settings -> Providers (no reload).",
            });
          }
          case "disconnect": {
            // Fully remove a connected provider: providers.delete drops its
            // providers-store row AND its credential (auth-profiles), so it
            // disappears from the providers list + model picker AND stops showing
            // as "configured" (the gateway broadcasts catalogue-changed). Never
            // hand-edit the profile/config stores for this. The id is whatever
            // action=list shows (built-in or custom).
            const targetId =
              (typeof params.provider === "string" ? params.provider.trim() : "") ||
              (typeof params.name === "string" ? params.name.trim() : "");
            if (!targetId) {
              return err(
                "invalid_params",
                "disconnect needs `provider` -- the id of the provider to remove (see action=list).",
              );
            }
            const outcome = await withLoopbackGateway(async (client) => {
              const listed = await client.request<{ providers?: Array<Record<string, unknown>> }>(
                "providers.list",
                {},
              );
              const exists = (listed?.providers ?? []).some((p) => String(p.id) === targetId);
              if (!exists) return { found: false as const };
              await client.request("providers.delete", { id: targetId });
              // Flush so the provider drops out of the catalogue + pickers (incl.
              // the image-model list) immediately, not just the providers list.
              await client.request("models.flushCaches", {}).catch(() => {});
              return { found: true as const };
            });
            if (!outcome.found) {
              return err(
                "not_found",
                `No connected provider with id "${targetId}". Use action=list to see the exact ids.`,
              );
            }
            return ok({
              id: targetId,
              note: "Removed: the provider's store row AND its credential (auth-profiles) are deleted, so it drops off the providers list + model picker and no longer shows as configured. To use it again, re-connect with the operator's key.",
            });
          }
          case "cooldowns": {
            const cooldowns = await withLoopbackGateway(async (client) => {
              const payload = await client.request<{ cooldowns?: unknown[] }>("cooldowns.list", {});
              return payload?.cooldowns ?? [];
            });
            return ok({
              cooldowns,
              note: "Providers currently on cooldown (over their usage limit, or rate-limited too often). The router routes around them until each `until` passes; lift one early with action=clear_cooldown.",
            });
          }
          case "clear_cooldown": {
            const targetId = typeof params.provider === "string" ? params.provider.trim() : "";
            if (!targetId) {
              return err(
                "invalid_params",
                "clear_cooldown needs `provider` -- the id to lift (see action=cooldowns).",
              );
            }
            await withLoopbackGateway(async (client) =>
              client.request("cooldowns.clear", { provider: targetId }),
            );
            return ok({
              provider: targetId,
              note: "Cooldown lifted. The router will route to it again; it re-cools automatically if it is still over its limit.",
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
