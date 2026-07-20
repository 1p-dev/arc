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
 *   - `sessions.patch { key, model?, thinkingLevel? }`: the validated switch
 *     path the picker uses (alias resolution, allowlist and effort checks,
 *     override semantics, UI broadcast via sessions.changed). A null setting
 *     resets that override to its configured default.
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
  /** Catalogue effort surface: which thinking levels this model accepts, its
   *  default, and extra toggles (fast). Stamped by loadModelCatalog. */
  effort?: {
    levels?: string[];
    native?: string;
    default?: string;
    adaptive?: boolean;
    binary?: boolean;
    toggles?: { fast?: boolean; verbosity?: boolean };
    note?: string;
  };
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

// Capability filter keys -- the SAME set the UI model picker offers
// (ui/src/components/ModelPickerModal.tsx matchesCapabilityFilters). Keep the
// two in step. Each selects a FACT off the curated grades, so an uncurated row
// (no grades) is excluded the moment any capability filter is set -- filters
// select facts, not guesses.
export const MODELS_CAPABILITY_FILTERS = [
  "subscription",
  "agentic",
  "recommended",
  "reasoning",
  "tools",
  "coding",
  "vision",
  "translate",
  "image",
] as const;
export const MODELS_USAGE_FILTERS = ["low", "average", "high"] as const;

function toFilterList(value: unknown): string[] {
  const raw = typeof value === "string" ? [value] : Array.isArray(value) ? value : [];
  return raw
    .filter((x): x is string => typeof x === "string")
    .map((x) => x.trim().toLowerCase())
    .filter(Boolean);
}

function matchesCapability(model: CatalogModel, pid: string, key: string): boolean {
  switch (key) {
    case "subscription":
      return isSubscriptionServed(pid);
    case "agentic":
      return model.capabilities?.agentic === "native";
    case "recommended":
      return model.recommended === true;
    case "reasoning":
      return model.reasoning === true;
    case "tools":
      return model.capabilities?.["tool-use"] === "native";
    case "coding":
      return model.capabilities?.coding === "native";
    case "vision":
      // vision = accepts image INPUT (distinct from `image` = generates images).
      return model.capabilities?.vision === "native" || (model.input ?? []).includes("image");
    case "translate":
      return model.capabilities?.translate === "native";
    case "image":
      // image = GENERATES images (e.g. fal/FLUX, Gemini image, gpt-image-1).
      return model.capabilities?.image === "native";
    default:
      return true;
  }
}

export function createModelsTool(registrationCtx?: { sessionKey?: string }) {
  const registrationSessionKey =
    typeof registrationCtx?.sessionKey === "string" ? registrationCtx.sessionKey : "";
  return {
    name: "models",
    label: "Models (list / search / switch model or thinking)",
    description:
      "The live model catalogue of this instance, and the switch. action=list (default): every model the instance can run, grouped by provider, with context window, reasoning flag, effort surface (`effort`: the thinking levels the model accepts + its default; `current` carries this session's thinkingLevel/fastMode), the credential state, and the model THIS session is on; narrow with provider (exact id, e.g. 'anthropic') and/or search (substring across provider and model ids/names, e.g. 'opus'). Curated models also carry routing metadata: `capabilities` (role grades native|limited|unsupported -- KEY one is `agentic`: if `agentic` is `limited` the model canNOT reliably drive tool-using agent loops, so do not route autonomous work at it; other keys grade tool-use/coding/reasoning/vision/chat/passthrough), `recommended` (the provider's default pick), `tokenUsage` (relative cost WITHIN that provider: low|average|high), and `subscription` (true = plan-billed: ChatGPT/Claude/X Premium subscription or Ollama Cloud flat plan, so using it costs NO per-token money -- STRONGLY prefer subscription models when routing or suggesting; non-subscription models bill real dollars per token and need explicit operator confirmation). Subscription does NOT mean free or self-hosted: cloud-ollama is Ollama's HOSTED cloud on a PAID plan (its per-token cost fields are zero only because billing is the plan), and every subscription has finite quota/rate limits. action=switch: change THIS session's model and/or thinkingLevel through the same validated path as the operator's picker; both take effect from the next run. Use model='default' or thinkingLevel='default' to clear the corresponding override. Use providers_info for account/plan detail, whoami for current-identity detail.",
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
        capabilities: {
          type: "array",
          items: { type: "string", enum: [...MODELS_CAPABILITY_FILTERS] },
          description:
            "list only: keep only models matching ALL of these curated capability facts. image = GENERATES images (fal/FLUX, Gemini image, gpt-image-1); vision = accepts image INPUT; agentic = drives tool-using agent loops; tools = strong tool-use; coding / translate / reasoning; recommended = the provider's default pick; subscription = plan-billed. Same set as the UI model picker. Uncurated models (no grades) are excluded when any capability filter is set.",
        },
        usage: {
          type: "array",
          items: { type: "string", enum: [...MODELS_USAGE_FILTERS] },
          description:
            "list only: keep only models whose tokenUsage tier is one of these (relative cost WITHIN the provider).",
        },
        model: {
          type: "string",
          description:
            "switch only: target model as 'provider/model-id' (e.g. 'anthropic/claude-opus-4-8'), a bare model id, or 'default' to clear the override.",
        },
        thinkingLevel: {
          type: "string",
          enum: [
            "default",
            "off",
            "minimal",
            "low",
            "medium",
            "high",
            "xhigh",
            "max",
            "adaptive",
          ],
          description:
            "switch only: thinking level for this session, or 'default' to clear the override. Unsupported levels fail without changing the session; use action=list to inspect each model's effort.levels first.",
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
  const capabilityFilters = toFilterList(params.capabilities);
  const usageFilters = toFilterList(params.usage);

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
    if (capabilityFilters.length > 0 && !capabilityFilters.every((k) => matchesCapability(m, pid, k)))
      continue;
    if (usageFilters.length > 0 && !(m.tokenUsage && usageFilters.includes(m.tokenUsage))) continue;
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
      // Effort surface: the thinking levels this model accepts + its default,
      // so an agent can see what /think-style control is available per model.
      ...(m.effort ? { effort: m.effort } : {}),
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
      providerFilter || needle || capabilityFilters.length > 0 || usageFilters.length > 0
        ? `No models matched. Providers in the catalogue: ${available.join(", ") || "none"}.`
        : "The model catalogue is empty -- no providers are configured on this instance.",
    );
  }

  return ok({
    current: currentModel
      ? {
          provider: currentProvider,
          model: currentModel,
          contextPct: usage?.pct ?? null,
          // The session's effort surface: its thinking level (null = agent
          // default) and fast-mode toggle, matching whoami.
          thinkingLevel: usage?.thinkingLevel ?? null,
          fastMode: usage?.fastMode ?? null,
        }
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
  const rawModel = typeof params.model === "string" ? params.model.trim() : "";
  const rawThinking = typeof params.thinkingLevel === "string" ? params.thinkingLevel.trim() : "";
  if (!rawModel && !rawThinking) {
    return err(
      "change_required",
      "Pass model and/or thinkingLevel. Use 'default' to clear either override.",
    );
  }
  const resetModelToDefault = rawModel.toLowerCase() === "default";
  const resetThinkingToDefault = rawThinking.toLowerCase() === "default";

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
      ...(rawModel ? { model: resetModelToDefault ? null : rawModel } : {}),
      ...(rawThinking ? { thinkingLevel: resetThinkingToDefault ? null : rawThinking } : {}),
      ...(rawThinking && !resetThinkingToDefault ? { rejectUnsupportedThinkingLevel: true } : {}),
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

  const notes: string[] = [
    "The switch applies from the next run; the turn currently executing finishes on the previous model.",
  ];
  if (resetModelToDefault) {
    notes.push("Override cleared -- the session is back on the agent default.");
  }
  if (resetThinkingToDefault) {
    notes.push("Thinking override cleared -- the session is back on its configured default.");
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
    thinkingLevel: payload?.entry?.thinkingLevel ?? null,
    previous: previousModel ? { provider: previousProvider, model: previousModel } : null,
    contextWindow: targetWindow ?? null,
    note: notes.join(" "),
  });
}
