/**
 * models -- list, search, and switch the models this instance can actually run.
 *
 * Completes the runtime model surface next to whoami (what am I on) and
 * providers_info (what providers/accounts exist): this one answers "what
 * MODELS are available, on which provider, and put me on that one".
 *
 * Deliberately thin over the same paths the UI uses -- no reimplementation
 * of catalogue or switch logic:
 *   - `models.list` gateway RPC: the allowed model catalogue (config +
 *     plugin-curated provider hooks, allowlist applied) -- exactly what the
 *     UI model picker shows. Called over the loopback client.
 *   - `sessions.patch { key, model }`: the validated switch path the picker
 *     uses (alias resolution, allowlist check, override semantics, UI
 *     broadcast via sessions.changed). `model: null` resets to the agent
 *     default.
 *   - checkOnboardStatus / getSessionContextUsage (in-process): credential
 *     presence per provider, and this session's live model + context fit.
 *
 * Switching only ever targets the CALLING session (ctx.sessionKey) -- the
 * same thing the operator could do in the picker. Other sessions' models are
 * out of scope here on purpose.
 */

import { checkOnboardStatus } from "../onboard-auth.js";
import { getSessionContextUsage } from "../session-context-usage.js";
import { resolveProviderDisplay } from "../provider-display.js";
import { getStateDir } from "../openclaw-paths.js";
import { withLoopbackGateway } from "../gateway-loopback.js";
import { updateVoiceSessionLlm } from "../voice-sessions.js";
import { isSubscriptionServed } from "./model-billing.js";

function ok(data: Record<string, unknown>) {
  return { status: "ok", ...data };
}
function err(code: string, message: string) {
  return { status: "error", error: code, message };
}

/** Shape of entries returned by the `models.list` gateway RPC. */
interface CatalogModel {
  id: string;
  name?: string;
  provider: string;
  contextWindow?: number;
  reasoning?: boolean;
  input?: string[];
  /** Role suitability grades (Model Router roles); see capability field docs below. */
  capabilities?: Record<string, "native" | "limited" | "unsupported">;
  /** The provider's default pick; routing leads with it when nothing is set. */
  recommended?: boolean;
  /** Relative token cost WITHIN the provider (low/average/high). */
  tokenUsage?: "low" | "average" | "high";
  releasedAt?: string;
  tagline?: string;
  description?: string;
}

interface SessionsPatchPayload {
  ok?: boolean;
  entry?: Record<string, unknown>;
  resolved?: { modelProvider?: string; model?: string };
}

async function fetchCatalog(): Promise<CatalogModel[]> {
  return withLoopbackGateway(async (client) => {
    const payload = await client.request<{ models?: CatalogModel[] }>("models.list", {});
    return Array.isArray(payload?.models) ? payload.models : [];
  });
}

/** Provider ids with a usable credential (auth profile, env var, or config). */
function connectedProviderIds(): Set<string> {
  const ids = new Set<string>();
  try {
    for (const p of checkOnboardStatus(getStateDir()).providers) {
      ids.add(p.provider.toLowerCase());
    }
  } catch {
    // Best-effort; an empty set just means no `connected` flags.
  }
  return ids;
}

function matchesSearch(model: CatalogModel, display: string, needle: string): boolean {
  const haystack =
    `${model.provider} ${display} ${model.id} ${model.name ?? ""}`.toLowerCase();
  return haystack.includes(needle);
}

export function createModelsTool(registrationCtx?: { sessionKey?: string }) {
  const registrationSessionKey =
    typeof registrationCtx?.sessionKey === "string" ? registrationCtx.sessionKey : "";
  return {
    name: "models",
    label: "Models (list / search / switch)",
    description:
      "The live model catalogue of this instance, and the switch. action=list (default): every model the instance can run, grouped by provider, with context window, reasoning flag, the credential state, and the model THIS session is on; narrow with provider (exact id, e.g. 'anthropic') and/or search (substring across provider and model ids/names, e.g. 'opus'). Curated models also carry routing metadata: `capabilities` (role grades native|limited|unsupported -- KEY one is `agentic`: if `agentic` is `limited` the model canNOT reliably drive tool-using agent loops, so do not route autonomous work at it; other keys grade tool-use/coding/reasoning/vision/chat/passthrough), `recommended` (the provider's default pick), `tokenUsage` (relative cost WITHIN that provider: low|average|high), and `subscription` (true = plan-billed: ChatGPT/Claude/X Premium subscription or Ollama Cloud flat plan, so using it costs NO per-token money -- STRONGLY prefer subscription models when routing or suggesting; non-subscription models bill real dollars per token and need explicit operator confirmation). Subscription does NOT mean free or self-hosted: cloud-ollama is Ollama's HOSTED cloud on a PAID plan (its per-token cost fields are zero only because billing is the plan), and every subscription has finite quota/rate limits. action=switch: switch THIS session to model ('provider/model-id', a bare id from the list, or 'default' to return to the agent default) -- same validated path as the operator's model picker; takes effect from the next run. Use providers_info for account/plan detail, whoami for current-identity detail.",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["list", "switch"],
          description: "What to do. Defaults to 'list'.",
        },
        provider: {
          type: "string",
          description: "list only: limit to one provider id (e.g. 'anthropic', 'openai-codex', 'xai').",
        },
        search: {
          type: "string",
          description:
            "list only: case-insensitive substring matched against provider id/brand and model id/name (e.g. 'opus', 'grok', 'gpt').",
        },
        model: {
          type: "string",
          description:
            "switch only: target model as 'provider/model-id' (e.g. 'anthropic/claude-opus-4-8'), a bare model id, or 'default' to clear the override.",
        },
      },
    },
    async execute(_id: string, params: Record<string, unknown>, ctx?: any) {
      const sessionKey =
        (typeof ctx?.sessionKey === "string" && ctx.sessionKey) || registrationSessionKey;
      const action = typeof params.action === "string" ? params.action : "list";
      try {
        if (action === "switch") {
          return await executeSwitch(sessionKey, params);
        }
        return await executeList(sessionKey, params);
      } catch (e) {
        return err("models_failed", e instanceof Error ? e.message : String(e));
      }
    },
  };
}

async function executeList(sessionKey: string, params: Record<string, unknown>) {
  const providerFilter =
    typeof params.provider === "string" ? params.provider.trim().toLowerCase() : "";
  const needle = typeof params.search === "string" ? params.search.trim().toLowerCase() : "";

  const [catalog, usage] = await Promise.all([
    fetchCatalog(),
    sessionKey ? getSessionContextUsage(sessionKey) : Promise.resolve(null),
  ]);
  const connected = connectedProviderIds();

  // Group in catalogue order -- the curated ordering is deliberate.
  const groups = new Map<
    string,
    {
      provider: string;
      name: string;
      vendor: string | null;
      connected: boolean;
      subscription: boolean;
      models: object[];
    }
  >();
  let totalModels = 0;
  for (const m of catalog) {
    const pid = m.provider.toLowerCase();
    if (providerFilter && pid !== providerFilter) continue;
    const display = resolveProviderDisplay(m.provider);
    if (needle && !matchesSearch(m, display.name, needle)) continue;
    let group = groups.get(pid);
    if (!group) {
      group = {
        provider: m.provider,
        name: display.name,
        vendor: display.vendor ?? null,
        connected: connected.has(pid),
        // Plan-billed (ChatGPT/Claude/X Premium subscription, Ollama Cloud
        // flat plan): using these models costs plan quota, NOT per-token
        // dollars. STRONGLY prefer subscription models in routing.
        subscription: isSubscriptionServed(pid),
        models: [],
      };
      groups.set(pid, group);
    }
    group.models.push({
      id: m.id,
      name: m.name ?? m.id,
      contextWindow: m.contextWindow ?? null,
      reasoning: m.reasoning ?? false,
      subscription: isSubscriptionServed(pid),
      ...(m.input && m.input.length > 0 ? { input: m.input } : {}),
      // Curated routing/selection metadata. `agentic` is the master flag:
      // capabilities.agentic === "limited" => do NOT route autonomous
      // tool-using work at this model (it is specialised or weak); it is also
      // skipped as an implicit default. Other capability keys grade specific
      // roles (tool-use / coding / reasoning / vision / chat / passthrough)
      // as native|limited|unsupported. recommended = the provider's default
      // pick. tokenUsage = relative cost WITHIN the provider (low|average|high).
      ...(m.capabilities ? { capabilities: m.capabilities } : {}),
      ...(m.recommended ? { recommended: true } : {}),
      ...(m.tokenUsage ? { tokenUsage: m.tokenUsage } : {}),
      ...(m.tagline ? { tagline: m.tagline } : {}),
    });
    totalModels += 1;
  }

  const currentModel = usage?.modelOverride ?? usage?.model ?? null;
  const currentProvider =
    (usage?.modelOverride ? (usage?.providerOverride ?? usage?.modelProvider) : usage?.modelProvider) ??
    null;

  const notes: string[] = [];
  if (totalModels === 0) {
    const available = [...new Set(catalog.map((m) => m.provider))].sort();
    notes.push(
      providerFilter || needle
        ? `No models matched. Providers in the catalogue: ${available.join(", ") || "none"}.`
        : "The model catalogue is empty -- no providers are configured on this instance.",
    );
  }

  return ok({
    current: currentModel
      ? { provider: currentProvider, model: currentModel, contextPct: usage?.pct ?? null }
      : null,
    providers: [...groups.values()],
    totalModels,
    note: notes.length > 0 ? notes.join(" ") : undefined,
  });
}

async function executeSwitch(sessionKey: string, params: Record<string, unknown>) {
  if (!sessionKey) {
    return err("no_session", "No session key for this tool call, so there is nothing to switch.");
  }
  const raw = typeof params.model === "string" ? params.model.trim() : "";
  if (!raw) {
    return err(
      "model_required",
      "Pass model: 'provider/model-id', a bare model id from action=list, or 'default'.",
    );
  }
  const resetToDefault = raw.toLowerCase() === "default";

  // Snapshot before the patch: what we are on, and how full the context is,
  // so we can warn when the target window is smaller than the live prompt.
  const usage = await getSessionContextUsage(sessionKey);
  const previousModel = usage?.modelOverride ?? usage?.model ?? null;
  const previousProvider =
    (usage?.modelOverride ? (usage?.providerOverride ?? usage?.modelProvider) : usage?.modelProvider) ??
    null;

  const { payload, catalog } = await withLoopbackGateway(async (client) => {
    // Same connection for both calls; the catalogue is only needed to report
    // the target's context window after the gateway has validated the switch.
    const patched = await client.request<SessionsPatchPayload>("sessions.patch", {
      key: sessionKey,
      model: resetToDefault ? null : raw,
    });
    const list = await client.request<{ models?: CatalogModel[] }>("models.list", {});
    return { payload: patched, catalog: Array.isArray(list?.models) ? list.models : [] };
  });

  const resolvedModel = payload?.resolved?.model ?? null;
  const resolvedProvider = payload?.resolved?.modelProvider ?? null;
  const entry = resolvedModel
    ? catalog.find(
        (m) =>
          m.id === resolvedModel &&
          (!resolvedProvider || m.provider.toLowerCase() === resolvedProvider.toLowerCase()),
      )
    : undefined;

  // Active voice call on this session: keep the per-call LLM in lockstep so
  // the switch takes effect on the very next spoken turn. The session-store
  // entry written by sessions.patch lives in the gateway's memory and reaches
  // the plugin's reader only after a lazy disk flush; the voice registry is
  // shared in-process and the model hook reads it immediately.
  const voiceUpdated = resetToDefault
    ? updateVoiceSessionLlm(sessionKey, null, null)
    : updateVoiceSessionLlm(sessionKey, resolvedProvider, resolvedModel);

  const notes: string[] = [
    "The switch applies from the next run; the turn currently executing finishes on the previous model.",
  ];
  if (voiceUpdated) {
    notes.push("Live voice call: the next spoken reply uses the new model.");
  }
  if (resetToDefault) {
    notes.push("Override cleared -- the session is back on the agent default.");
  }
  const targetWindow = entry?.contextWindow;
  if (targetWindow && usage && usage.effective > 0) {
    if (usage.effective >= targetWindow) {
      notes.push(
        `Warning: the current prompt (~${usage.effective} tokens) does not fit the target model's ` +
          `${targetWindow}-token window -- the next run will have to compact before it can reply.`,
      );
    } else if (usage.effective >= targetWindow * 0.8) {
      notes.push(
        `Note: the current prompt (~${usage.effective} tokens) is already over 80% of the target ` +
          `model's ${targetWindow}-token window.`,
      );
    }
  }

  return ok({
    switched: { provider: resolvedProvider, model: resolvedModel },
    previous: previousModel ? { provider: previousProvider, model: previousModel } : null,
    contextWindow: targetWindow ?? null,
    note: notes.join(" "),
  });
}
