import { resolveOpenClawAgentDir } from "../../agents/agent-paths.js";
import {
  deleteAuthProfilesForProvider,
  setAuthProfileOrder,
  upsertAuthProfileWithLock,
} from "../../agents/auth-profiles.js";
import { normalizeProviderId } from "../../agents/model-selection.js";
import { discoverProviderModels } from "../../agents/providers/discover.js";
import {
  refreshProviderDiscovery,
  resolveProviderApiKeyFromAuthStore,
} from "../../agents/providers/discovery-cache.js";
import { emitCatalogChanged } from "../../agents/providers/events.js";
import { getKnownProvider } from "../../agents/providers/known-providers.js";
import { probeProviderConnection } from "../../agents/providers/probe.js";
import { assertNoCredentialFields, ProviderWriteSchema } from "../../agents/providers/schema.js";
import {
  deleteProvider,
  getProvider,
  readProviders,
  setProviderEnabled,
  setProviderOrder,
  upsertProvider,
} from "../../agents/providers/store.js";
import { loadConfig } from "../../config/config.js";
import { buildApiKeyCredential } from "../../plugins/provider-auth-helpers.js";
import { resolvePluginProviders } from "../../plugins/providers.runtime.js";
import { VAULT_CUTOVER_MARKER } from "../../vault/migration/auth-profiles.js";
import {
  deleteProviderVaultCredentials,
  storeProviderVaultCredential,
} from "../../vault/provider-credentials.js";
import {
  ErrorCodes,
  errorShape,
  formatValidationErrors,
  validateProvidersDeleteParams,
  validateProvidersGetParams,
  validateProvidersListParams,
  validateProvidersSetEnabledParams,
  validateProvidersSetOrderParams,
  validateProvidersSetAccountOrderParams,
  validateProvidersSetParams,
  validateProvidersTestParams,
  validateProvidersDiscoverParams,
  validateProvidersConnectParams,
} from "../protocol/index.js";
import type { GatewayRequestHandlers } from "./types.js";

// Providers store control plane. Provider CONNECTION lives in the gateway-owned
// SQLite store (no config writes, no restarts): the connection overlay merges it
// into `cfg.models.providers` at config resolution, so a store edit is picked up
// within the cache TTL. `providers.set` validates through the strict Zod
// write-boundary and rejects any credential field; `providers.test` is a pure,
// side-effect-free connectivity probe. The Settings -> Providers UI drives these.
//
// CREDENTIALS NEVER ENTER THE PROVIDERS STORE. Validation rejects them on the
// way in; API keys live in the encrypted vault and auth-profiles contains only
// a native vault reference.

/**
 * Validate an inbound provider payload through the credential gate then the
 * strict schema. Returns the parsed record or an error message (never throws).
 */
function parseProviderPayload(raw: unknown):
  | { ok: true; value: import("../../agents/providers/schema.js").ProviderWrite }
  | {
      ok: false;
      message: string;
    } {
  try {
    assertNoCredentialFields(raw);
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) };
  }
  const parsed = ProviderWriteSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, message: `invalid provider: ${parsed.error.message}` };
  }
  return { ok: true, value: parsed.data };
}

/**
 * Resolve the connection to probe/discover from an `{ id }` (a stored provider)
 * or an `{ provider }` (an unsaved, credential-gated payload). Shared by
 * `providers.test` and `providers.discover` so the id/inline resolution lives in
 * one place. Returns the provider id too (the discover path needs it to look up
 * the stored credential).
 */
function resolveProviderTarget(p: {
  id?: string;
  provider?: unknown;
}):
  | { ok: true; providerId: string; target: { type: string; api?: string; baseUrl?: string } }
  | { ok: false; message: string } {
  if (p.provider !== undefined) {
    const parsed = parseProviderPayload(p.provider);
    if (!parsed.ok) {
      return { ok: false, message: parsed.message };
    }
    return {
      ok: true,
      providerId: parsed.value.id,
      target: { type: parsed.value.type, api: parsed.value.api, baseUrl: parsed.value.baseUrl },
    };
  }
  if (p.id) {
    const stored = getProvider(p.id);
    if (!stored) {
      return { ok: false, message: `unknown provider: ${p.id}` };
    }
    return {
      ok: true,
      providerId: stored.id,
      target: { type: stored.type, api: stored.api, baseUrl: stored.baseUrl },
    };
  }
  return { ok: false, message: "needs an id or a provider" };
}

export const providersHandlers: GatewayRequestHandlers = {
  "providers.list": async ({ params, respond }) => {
    if (!validateProvidersListParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid providers.list params: ${formatValidationErrors(
            validateProvidersListParams.errors,
          )}`,
        ),
      );
      return;
    }
    respond(true, { providers: readProviders() }, undefined);
  },

  "providers.get": async ({ params, respond }) => {
    if (!validateProvidersGetParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid providers.get params: ${formatValidationErrors(
            validateProvidersGetParams.errors,
          )}`,
        ),
      );
      return;
    }
    const { id } = params as { id: string };
    respond(true, { provider: getProvider(id) ?? null }, undefined);
  },

  "providers.set": async ({ params, respond }) => {
    if (!validateProvidersSetParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid providers.set params: ${formatValidationErrors(
            validateProvidersSetParams.errors,
          )}`,
        ),
      );
      return;
    }
    const parsed = parseProviderPayload((params as { provider: unknown }).provider);
    if (!parsed.ok) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, parsed.message));
      return;
    }
    try {
      const discovery = parsed.value.discovery ?? false;
      upsertProvider({
        id: parsed.value.id,
        type: parsed.value.type,
        baseUrl: parsed.value.baseUrl,
        api: parsed.value.api,
        enabled: parsed.value.enabled ?? true,
        discovery,
        meta: parsed.value.meta,
        position: parsed.value.position,
      });
      // A newly enabled discovery provider has no models in the cache yet, and
      // the background refresh is TTL-gated (up to 5 min), so the picker would
      // show it empty until the TTL lapsed. Kick an immediate refresh (bypasses
      // the TTL); discovery-cache then invalidates the model catalogue when it
      // lands, so the new provider's models appear within seconds.
      if (discovery) {
        void refreshProviderDiscovery().catch(() => {});
      }
      // Tell connected UIs to refetch their model/provider lists (the store is
      // separate from openclaw.json, so this write emits no config.changed of its
      // own). For a discovery provider the refresh above lands the live list a
      // beat later and emits again, so the new models appear without a reload.
      emitCatalogChanged("providers.set");
      respond(true, { ok: true }, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },

  "providers.delete": async ({ params, respond }) => {
    if (!validateProvidersDeleteParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid providers.delete params: ${formatValidationErrors(
            validateProvidersDeleteParams.errors,
          )}`,
        ),
      );
      return;
    }
    const { id } = params as { id: string };
    try {
      deleteProvider(id);
      // "Remove a provider" removes the CREDENTIAL too, not just the store row.
      // Otherwise hasAuthForProvider keeps seeing the key and the provider still
      // shows as "configured" after a disconnect.
      const removedProfiles = await deleteAuthProfilesForProvider({
        provider: id,
        agentDir: resolveOpenClawAgentDir(),
      });
      const labels = removedProfiles.map((profileId) => {
        const separator = profileId.indexOf(":");
        return separator >= 0 ? profileId.slice(separator + 1) : "default";
      });
      let removedVaultItems: string[] = [];
      let vaultCleanupPending = false;
      try {
        removedVaultItems = await deleteProviderVaultCredentials({
          provider: id,
          labels,
          profileIds: removedProfiles,
        });
      } catch {
        // The provider and its runtime binding are already gone. A locked vault
        // may leave an encrypted, unbound item for later operator cleanup, but
        // must not make the disconnected credential usable again.
        vaultCleanupPending = true;
      }
      emitCatalogChanged("providers.delete");
      respond(
        true,
        { ok: true, removedProfiles, removedVaultItems, vaultCleanupPending },
        undefined,
      );
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },

  "providers.setEnabled": async ({ params, respond }) => {
    if (!validateProvidersSetEnabledParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid providers.setEnabled params: ${formatValidationErrors(
            validateProvidersSetEnabledParams.errors,
          )}`,
        ),
      );
      return;
    }
    const { id, enabled } = params as { id: string; enabled: boolean };
    try {
      setProviderEnabled(id, enabled);
      emitCatalogChanged("providers.setEnabled");
      respond(true, { ok: true }, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },

  "providers.setOrder": async ({ params, respond }) => {
    if (!validateProvidersSetOrderParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid providers.setOrder params: ${formatValidationErrors(
            validateProvidersSetOrderParams.errors,
          )}`,
        ),
      );
      return;
    }
    const { ids } = params as { ids: string[] };
    try {
      setProviderOrder(ids);
      emitCatalogChanged("providers.setOrder");
      respond(true, { ok: true }, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },

  // Per-provider ACCOUNT (auth-profile) failover order. `order` is the ordered
  // list of profile ids for ONE provider (e.g. anthropic:default before
  // anthropic:work). This is what resolveAuthProfileOrder reads, so the
  // model-fallback engine tries the operator's preferred account first, then
  // falls over (cooldown-aware) to the next. An empty `order` clears the explicit
  // order (back to round-robin). Distinct from providers.setOrder (provider-level).
  "providers.setAccountOrder": async ({ params, respond }) => {
    if (!validateProvidersSetAccountOrderParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid providers.setAccountOrder params: ${formatValidationErrors(
            validateProvidersSetAccountOrderParams.errors,
          )}`,
        ),
      );
      return;
    }
    const { provider, order } = params as { provider: string; order: string[] };
    try {
      await setAuthProfileOrder({ provider, order, agentDir: resolveOpenClawAgentDir() });
      emitCatalogChanged("providers.setAccountOrder");
      respond(true, { ok: true }, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },

  "providers.test": async ({ params, respond }) => {
    if (!validateProvidersTestParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid providers.test params: ${formatValidationErrors(
            validateProvidersTestParams.errors,
          )}`,
        ),
      );
      return;
    }
    // Probe an unsaved connection (UI "Test" before save) or a stored one by id.
    const resolved = resolveProviderTarget(params as { id?: string; provider?: unknown });
    if (!resolved.ok) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, resolved.message));
      return;
    }
    try {
      respond(true, { result: await probeProviderConnection(resolved.target) }, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },

  "providers.discover": async ({ params, respond }) => {
    if (!validateProvidersDiscoverParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid providers.discover params: ${formatValidationErrors(
            validateProvidersDiscoverParams.errors,
          )}`,
        ),
      );
      return;
    }
    const p = params as { id?: string; provider?: unknown; apiKey?: string };
    const resolved = resolveProviderTarget(p);
    if (!resolved.ok) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, resolved.message));
      return;
    }
    // A just-entered key (pre-save UI confirm step) wins; otherwise resolve the
    // stored key from auth-profiles. Either way the key is used only for this
    // discovery fetch and is never persisted.
    try {
      const apiKey =
        typeof p.apiKey === "string" && p.apiKey.trim()
          ? p.apiKey.trim()
          : await resolveProviderApiKeyFromAuthStore(resolved.providerId);
      respond(
        true,
        { result: await discoverProviderModels(resolved.target, { apiKey }) },
        undefined,
      );
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },

  // Connect a provider in ONE admin-gated step: store the API key in the
  // encrypted vault, write only its native reference to auth-profiles (via the
  // fail-safe locked writer -- never inline, never in the connection), and save
  // the connection. This is what lets an agent (or the UI
  // key-entry card) connect a provider from a key the operator supplied, instead
  // of the operator hand-entering base URL / api / model. The `provider` payload
  // is still credential-gated; the key rides as the separate `apiKey` param.
  //
  // Connection facts + discovery mode come from the KNOWN_PROVIDERS registry
  // when the caller omits them: a known CURATED built-in (zai, anthropic, ...)
  // connects discovery:FALSE so the curated catalogue drives its model list (a
  // /models scan would override the curated set); an aggregator / unknown
  // provider defaults discovery:TRUE so its live /models populate the picker. An
  // explicit caller value always wins.
  "providers.connect": async ({ params, respond }) => {
    if (!validateProvidersConnectParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid providers.connect params: ${formatValidationErrors(
            validateProvidersConnectParams.errors,
          )}`,
        ),
      );
      return;
    }
    const p = params as { provider: unknown; apiKey: string };
    const parsed = parseProviderPayload(p.provider);
    if (!parsed.ok) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, parsed.message));
      return;
    }
    const apiKey = p.apiKey.trim();
    if (!apiKey) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "apiKey is required"));
      return;
    }
    try {
      const providerId = normalizeProviderId(parsed.value.id);
      const known = getKnownProvider(providerId);
      // Multi-account: the credential is stored under `<provider>:<label>`
      // (default "default"). A DISTINCT label adds a SECOND account for the same
      // provider instead of overwriting the first -- and resolveAuthProfileOrder
      // scans every `<provider>:*` store profile into the failover chain, so the
      // new account is picked up automatically with no auth.order config wiring.
      // The provider id stays CANONICAL, so the real provider extension's hooks
      // (tool-stream, thinking policy, usage) apply to every account.
      const labelRaw = (params as { profileLabel?: unknown }).profileLabel;
      const label =
        (typeof labelRaw === "string"
          ? labelRaw
              .trim()
              .toLowerCase()
              .replace(/[^a-z0-9._-]+/g, "-")
          : "") || "default";
      // 1) Key -> encrypted vault. The stable provider+label source id means
      //    reconnecting the same account creates a new immutable version rather
      //    than another item. The provider integration receives use-only access.
      const storedCredential = await storeProviderVaultCredential({
        provider: providerId,
        label,
        value: apiKey,
      });
      // 2) Native vault ref -> auth-profiles (the fail-safe locked writer).
      //    The cutover marker deliberately suppresses ENV/config fallback for
      //    this account after a successful connect.
      const authStore = await upsertAuthProfileWithLock({
        profileId: `${providerId}:${label}`,
        credential: /* secret-scan-ok */ buildApiKeyCredential(providerId, storedCredential.ref, {
          vaultCutover: VAULT_CUTOVER_MARKER,
          vaultMigrationSource: storedCredential.sourceId,
          vaultManaged: "provider-connect-v1",
        }),
        agentDir: resolveOpenClawAgentDir(),
      });
      if (!authStore) {
        throw new Error(`Unable to update auth profile ${providerId}:${label}`);
      }
      // 3) Connection -> providers store. EVERY connected provider gets a store
      //    entry so it appears in the Settings -> Providers list (the overlay
      //    surfaces it as a config models.providers entry the UI lists). A KNOWN
      //    curated built-in connects discovery:FALSE -- its models come from the
      //    curated catalogue, not a live /models scan -- while still showing in
      //    the list; a custom endpoint connects discovery:TRUE so its live
      //    /models populate. Base URL / api fall back to KNOWN_PROVIDERS so a
      //    built-in connects from a key alone. Explicit caller value wins.
      const discovery = parsed.value.discovery ?? (known ? !known.curated : true);
      upsertProvider({
        id: parsed.value.id,
        type: parsed.value.type,
        baseUrl: parsed.value.baseUrl ?? known?.baseUrl,
        api: parsed.value.api ?? known?.api,
        enabled: parsed.value.enabled ?? true,
        discovery,
        meta: parsed.value.meta,
        position: parsed.value.position,
      });
      if (discovery) {
        void refreshProviderDiscovery().catch(() => {});
      }
      // Refetch model/provider lists on every connected UI (this modal, the agent
      // `providers` tool, a second tab). Curated built-ins show immediately;
      // discovery providers reappear when the refresh above lands their live list.
      emitCatalogChanged("providers.connect");
      respond(
        true,
        { ok: true, profileId: `${providerId}:${label}`, provider: providerId },
        undefined,
      );
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },

  // The connectable CATALOGUE: every loaded provider plugin (incl. not-yet-
  // connected ones) + its auth kinds, plus a synthetic "custom" entry for an
  // arbitrary OpenAI-compatible / Ollama endpoint. This is the REAL list (read
  // from the loaded plugin registry, never a hardcoded skill list) so an agent
  // can see what it can connect and pick intelligently. READ-scoped, no side
  // effects. `connectableByAgent` is true when the agent can connect it with a
  // pasted key/token; oauth / device_code need the browser sign-in (UI only).
  "providers.available": async ({ params, respond }) => {
    if (!validateProvidersListParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid providers.available params: ${formatValidationErrors(
            validateProvidersListParams.errors,
          )}`,
        ),
      );
      return;
    }
    try {
      const plugins = resolvePluginProviders({
        config: loadConfig(),
        bundledProviderAllowlistCompat: true,
        bundledProviderVitestCompat: true,
      });
      const seen = new Set<string>();
      const available: Array<Record<string, unknown>> = [];
      for (const plugin of plugins) {
        const id = normalizeProviderId(plugin.id);
        if (!id || seen.has(id)) {
          continue;
        }
        // Skip the easy-models curation hooks (easy-curated-*): they register a
        // suppressBuiltInModel hook for an EXISTING provider, they are not
        // connectable provider types, so they don't belong in this catalogue.
        if (id.startsWith("easy-curated-")) {
          continue;
        }
        seen.add(id);
        const authKinds = Array.from(new Set((plugin.auth ?? []).map((method) => method.kind)));
        const known = getKnownProvider(id);
        available.push({
          id,
          label: plugin.label ?? id,
          authKinds,
          // The agent can paste a key/token; oauth + device_code need the browser.
          connectableByAgent: authKinds.some((kind) => kind === "api_key" || kind === "token"),
          ...(known?.baseUrl ? { baseUrl: known.baseUrl } : {}),
        });
      }
      available.sort((a, b) => String(a.label).localeCompare(String(b.label)));
      // The catch-all: any OpenAI-compatible or Ollama endpoint by URL + key.
      available.push({
        id: "custom",
        label: "Custom (OpenAI-compatible or Ollama endpoint)",
        authKinds: ["api_key"],
        connectableByAgent: true,
        custom: true,
      });
      respond(true, { providers: available }, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },
};
