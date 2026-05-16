import { useState, useEffect, useMemo, useRef } from "react";
import { createPortal } from "react-dom";
import { X, Search, Check, Brain, Shield, Globe, Key } from "lucide-react";
import type { ModelChoice, ProviderMeta } from "@/monitors/hooks";

// ---------------------------------------------------------------------------
// Provider display helpers (shared with ProvidersSection)
// ---------------------------------------------------------------------------

const PROVIDER_DISPLAY: Record<string, { name: string; color: string }> = {
  anthropic: { name: "Anthropic", color: "bg-amber-500/10 text-amber-600" },
  "openai-codex": { name: "ChatGPT", color: "bg-emerald-500/10 text-emerald-600" },
  openai: { name: "OpenAI", color: "bg-emerald-500/10 text-emerald-600" },
  openrouter: { name: "OpenRouter", color: "bg-violet-500/10 text-violet-600" },
  gemini: { name: "Google Gemini", color: "bg-blue-500/10 text-blue-600" },
  google: { name: "Google", color: "bg-blue-500/10 text-blue-600" },
  "google-vertex": { name: "Google Vertex", color: "bg-blue-500/10 text-blue-600" },
  mistral: { name: "Mistral", color: "bg-orange-500/10 text-orange-600" },
  cohere: { name: "Cohere", color: "bg-pink-500/10 text-pink-600" },
  together: { name: "Together", color: "bg-cyan-500/10 text-cyan-600" },
  deepseek: { name: "DeepSeek", color: "bg-indigo-500/10 text-indigo-600" },
  groq: { name: "Groq", color: "bg-red-500/10 text-red-600" },
  xai: { name: "Grok (xAI)", color: "bg-neutral-500/10 text-neutral-600" },
  "cloud-ollama": { name: "Ollama Cloud", color: "bg-sky-500/10 text-sky-600" },
};

function providerDisplayName(provider: string): string {
  return PROVIDER_DISPLAY[provider]?.name ?? provider;
}

function providerColor(provider: string): string {
  return PROVIDER_DISPLAY[provider]?.color ?? "bg-muted text-muted-foreground";
}

function credTypeBadge(meta: ProviderMeta): string {
  if (meta.source === "env") return "Env var";
  if (meta.type === "oauth") return "OAuth";
  if (meta.type === "token") return "Token";
  if (meta.type === "api_key") return "API key";
  return "Profile";
}

// ---------------------------------------------------------------------------
// Per-model recommendation badges
// ---------------------------------------------------------------------------

/**
 * Inline badge shown next to a model name in the picker. Used to steer
 * operators towards the stable default (Opus 4.6) and flag newer or
 * provisional releases without removing them from the list.
 */
function getRecommendation(
  modelId: string,
): { label: string; tooltip: string; className: string } | null {
  if (/(^|\/)claude-opus-4[.\-]6(\b|$)/i.test(modelId)) {
    return {
      label: "Recommended",
      tooltip:
        "Opus 4.6 is the current recommended default. Stable behaviour with the full platform.",
      className: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400",
    };
  }
  if (/(^|\/)claude-opus-4[.\-]7(\b|$)/i.test(modelId)) {
    return {
      label: "Preview",
      tooltip:
        "Opus 4.7 is available but not yet the recommended default -- behaviour is still stabilising. Use when you specifically need 4.7.",
      className: "bg-amber-500/15 text-amber-700 dark:text-amber-400",
    };
  }
  return null;
}

// ---------------------------------------------------------------------------
// GCP toggle -- persisted via cookie, off by default
// ---------------------------------------------------------------------------

const GCP_COOKIE = "agency-show-gcp";

function readGcpCookie(): boolean {
  try {
    const match = document.cookie.match(new RegExp(`(?:^|; )${GCP_COOKIE}=([^;]*)`));
    return match?.[1] === "1";
  } catch {
    return false;
  }
}

function writeGcpCookie(enabled: boolean): void {
  const maxAge = 365 * 24 * 60 * 60;
  document.cookie = `${GCP_COOKIE}=${enabled ? "1" : "0"}; path=/; max-age=${maxAge}; SameSite=Lax`;
}

function isVertexProvider(provider: string): boolean {
  return provider === "google-vertex";
}

// ---------------------------------------------------------------------------
// Model sorting -- family + tier heuristic
// ---------------------------------------------------------------------------

/** Higher = shown first. Tested against model id and name. */
const TIER_HINTS: [RegExp, number][] = [
  // Anthropic family (by tier)
  [/opus/i, 100],
  [/sonnet/i, 90],
  [/haiku/i, 80],

  // OpenAI family (by tier)
  [/o[34]-(?:pro|max)/i, 99],
  [/o[34]-(?:mini|high)/i, 95],
  [/o[34]-/i, 93],
  [/gpt-?5/i, 92],
  [/gpt-?4\.?1/i, 88],
  [/gpt-?4o(?!-mini)/i, 85],
  [/gpt-?4o-mini/i, 75],
  [/gpt-?4(?!o)/i, 70],
  [/gpt-?3/i, 40],

  // Google family
  [/gemini.*ultra/i, 98],
  [/gemini.*2\.?\d.*pro/i, 90],
  [/gemini.*pro/i, 85],
  [/gemini.*2\.?\d.*flash.*thinking/i, 82],
  [/gemini.*2\.?\d.*flash/i, 78],
  [/gemini.*flash/i, 72],
  [/gemini.*nano/i, 50],

  // DeepSeek
  [/deepseek.*r1/i, 90],
  [/deepseek.*v3/i, 85],
  [/deepseek.*coder/i, 75],
  [/deepseek.*chat/i, 70],

  // Mistral
  [/mistral.*large/i, 88],
  [/mistral.*medium/i, 75],
  [/mistral.*small/i, 65],
  [/codestral/i, 80],

  // Generic tier hints (fallback)
  [/\bpro\b/i, 70],
  [/\blarge\b/i, 68],
  [/\bmedium\b/i, 55],
  [/\bsmall\b/i, 45],
  [/\bmini\b/i, 42],
  [/\bflash\b/i, 40],
  [/\bnano\b/i, 35],
  [/\blite\b/i, 32],
];

function modelTier(m: ModelChoice): number {
  for (const [re, score] of TIER_HINTS) {
    if (re.test(m.id) || re.test(m.name)) return score;
  }
  if (m.reasoning) return 70;
  return 50;
}

/** Extract a version-like number from the id for secondary sorting (higher = newer). */
function modelVersion(m: ModelChoice): number {
  // Match patterns like 4.6, 5.3, 2.5, 3.5, etc.
  const verMatch = m.id.match(/(\d+)[\.\-](\d+)/);
  if (verMatch) return Number(verMatch[1]) * 100 + Number(verMatch[2]);
  // Match date-based versions like 20250301
  const dateMatch = m.id.match(/(\d{8})/);
  if (dateMatch) return Number(dateMatch[1]) / 100000;
  return 0;
}

// ---------------------------------------------------------------------------
// Model freshness filter -- hide outdated models per provider
// ---------------------------------------------------------------------------

/** Rules: [regex matching model id, true = KEEP]. First match wins; no match = keep. */
const FRESHNESS_RULES: { provider: RegExp; rules: [RegExp, boolean][] }[] = [
  // Note: `^anthropic$` rules deliberately absent. The agency-agent plugin
  // curates that provider's catalogue via registerProvider hooks -- the list
  // the gateway returns is already filtered to the allowlist, so UI-side
  // rules would just add redundancy. See plugin/src/anthropic-catalog.ts.
  {
    provider: /^openai-codex$/,
    rules: [
      // Older Codex variants (5.1, 5.2, 5.2-codex) are plan-gated by OpenAI
      // and hard-reject on ChatGPT Plus. Keep 5.3-codex, 5.4, and 5.5; hide
      // the spark side-variant and everything older.
      [/spark/, false],
      [/gpt-5[.\-]5/, true],
      [/gpt-5[.\-]4/, true],
      [/gpt-5[.\-]3-codex/, true],
      [/gpt-5/, false],
    ],
  },
  {
    provider: /^xai$/,
    rules: [
      // Keep current-gen: grok-4.20 (flagship), grok-4.1 family (incl. fast),
      // grok-4-fast tier, grok-code. Block legacy grok-3/grok-4-0709.
      [/grok-4[.\-]20/, true],
      [/grok-4[.\-]1/, true],
      [/grok-4-fast/, true],
      [/grok-code/, true],
      [/grok-/, false],
    ],
  },
  {
    provider: /^google(-vertex)?$/,
    rules: [
      // Gemini 3.x: keep all current-gen models
      [/gemini-3/, true],
      // Everything else (1.5, 2.0, 2.5): hide
      [/gemini/, false],
    ],
  },
  {
    provider: /^openrouter$/,
    rules: [
      // -- Anthropic --
      [/anthropic\/claude-opus-4[.\-]7/, true],
      [/anthropic\/claude-opus-4[.\-]6/, true],
      [/anthropic\/claude-sonnet-4[.\-]6/, true],
      [/anthropic\/claude-haiku-4[.\-]5/, true],
      [/anthropic\/claude/, false],

      // -- OpenAI --
      [/openai\/gpt-5[.\-]5/, true],
      [/openai\/gpt-5[.\-]4/, true],
      [/openai\/gpt-5-nano/, true],
      [/openai\/gpt-audio/, true],
      [/openai\/gpt-oss-120b/, true],
      [/openai\/o3/, true],
      [/openai\/o4-mini/, true],
      [/openai\/gpt/, false],
      [/openai\/o1/, false],
      [/openai\/o3-mini/, false],

      // -- Google --
      [/google\/gemini-3/, true],
      [/google\/gemma-3n/, true],
      [/google\/gemini/, false],
      [/google\/gemma/, false],

      // -- Meta --
      [/meta-llama\/llama-4/, true],
      [/meta-llama\/llama-guard-4/, true],
      [/meta-llama\//, false],

      // -- DeepSeek --
      [/deepseek\/deepseek-r1-0528/, true],
      [/deepseek\/deepseek-v3[.\-]2/, true],
      [/deepseek\//, false],

      // -- Qwen --
      [/qwen\/qwen3[.\-]5/, true],
      [/qwen\/qwen3-coder/, true],
      [/qwen\/qwen3-next/, true],
      [/qwen\/qwen3-vl-235b/, true],
      [/qwen\/qwen3-vl-30b/, true],
      [/qwen\/qwen/, false],

      // -- Mistral --
      [/mistralai\/mistral-large-2512/, true],
      [/mistralai\/mistral-medium-3[.\-]1/, true],
      [/mistralai\/mistral-small-3[.\-]2/, true],
      [/mistralai\/mistral-small-creative/, true],
      [/mistralai\/codestral-2508/, true],
      [/mistralai\/devstral-medium/, true],
      [/mistralai\/devstral-small/, true],
      [/mistralai\/ministral-14b/, true],
      [/mistralai\/pixtral-large/, true],
      [/mistralai\/voxtral/, true],
      [/mistralai\//, false],

      // -- x-ai (Grok) --
      [/x-ai\/grok-4(?!-fast)/, true],
      [/x-ai\/grok-4[.\-]1-fast/, true],
      [/x-ai\/grok-code-fast/, true],
      [/x-ai\//, false],

      // -- Cohere --
      [/cohere\/command-a/, true],
      [/cohere\//, false],

      // -- MiniMax --
      [/minimax\/minimax-m2[.\-]5/, true],
      [/minimax\//, false],

      // -- z-ai (GLM) --
      [/z-ai\/glm-5/, true],
      [/z-ai\/glm-4[.\-]7/, true],
      [/z-ai\/glm-4[.\-]6v/, true],
      [/z-ai\//, false],

      // -- MoonshotAI (Kimi) --
      [/moonshotai\/kimi-k2[.\-]5/, true],
      [/moonshotai\//, false],

      // -- NousResearch --
      [/nousresearch\/hermes-4/, true],
      [/nousresearch\//, false],

      // -- NVIDIA --
      [/nvidia\/nemotron-3-nano/, true],
      [/nvidia\//, false],

      // -- Amazon --
      [/amazon\/nova-2-lite/, true],
      [/amazon\/nova-premier/, true],
      [/amazon\/nova-pro/, true],
      [/amazon\//, false],

      // -- Aion Labs --
      [/aion-labs\/aion-2[.\-]0/, true],
      [/aion-labs\//, false],

      // -- AllenAI --
      [/allenai\/olmo-3[.\-]1/, true],
      [/allenai\//, false],

      // -- Arcee --
      [/arcee-ai\/coder-large/, true],
      [/arcee-ai\/maestro/, true],
      [/arcee-ai\/virtuoso/, true],
      [/arcee-ai\//, false],

      // -- Baidu --
      [/baidu\/ernie-4[.\-]5-300b/, true],
      [/baidu\/ernie-4[.\-]5-vl-424b/, true],
      [/baidu\//, false],

      // -- ByteDance --
      [/bytedance-seed\/seed-2[.\-]0-mini/, true],
      [/bytedance/, false],

      // -- Inception --
      [/inception\/mercury-2/, true],
      [/inception\/mercury-coder/, true],
      [/inception\/mercury(?!-)/, false],

      // -- Inflection --
      [/inflection\/inflection-3-productivity/, true],
      [/inflection\//, false],

      // -- Liquid --
      [/liquid\//, false],

      // -- Community / RP / niche (bulk remove) --
      [/alpindale\//, false],
      [/anthracite-org\//, false],
      [/cognitivecomputations\//, false],
      [/gryphe\//, false],
      [/mancer\//, false],
      [/neversleep\//, false],
      [/nex-agi\//, false],
      [/raifle\//, false],
      [/sao10k\//, false],
      [/switchpoint\//, false],
      [/thedrummer\//, false],
      [/tngtech\//, false],
      [/undi95\//, false],
      [/alfredpros\//, false],
      [/eleutherai\//, false],

      // -- OpenRouter meta-models --
      [/openrouter\/bodybuilder/, false],
    ],
  },
];

export function isModelFresh(m: { id: string; provider: string }): boolean {
  for (const { provider, rules } of FRESHNESS_RULES) {
    if (!provider.test(m.provider)) continue;
    for (const [re, keep] of rules) {
      if (re.test(m.id)) return keep;
    }
  }
  return true;
}

function sortModels(models: ModelChoice[]): ModelChoice[] {
  return [...models].sort((a, b) => {
    const tierDiff = modelTier(b) - modelTier(a);
    if (tierDiff !== 0) return tierDiff;
    // Within same tier, prefer newer versions
    const verDiff = modelVersion(b) - modelVersion(a);
    if (verDiff !== 0) return verDiff;
    return a.name.localeCompare(b.name);
  });
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export function ModelPickerModal({
  models,
  connectedProviders,
  currentModel,
  onSelect,
  onClear,
  onClose,
}: {
  models: ModelChoice[];
  connectedProviders?: ProviderMeta[];
  currentModel?: string;
  onSelect: (modelId: string) => void;
  /** Called when the user clicks the already-selected model (toggle off). */
  onClear?: () => void;
  onClose: () => void;
}) {
  const [search, setSearch] = useState("");
  const [providerFilter, setProviderFilter] = useState<string | null>(null);
  const [showGcp, setShowGcp] = useState(readGcpCookie);
  const searchRef = useRef<HTMLInputElement>(null);

  const toggleGcp = () => {
    const next = !showGcp;
    setShowGcp(next);
    writeGcpCookie(next);
  };

  // Build a map from provider name -> meta for quick lookup
  const providerMetaMap = useMemo(() => {
    const map = new Map<string, ProviderMeta>();
    if (connectedProviders) {
      for (const p of connectedProviders) map.set(p.provider, p);
    }
    return map;
  }, [connectedProviders]);

  // Auto-focus search
  useEffect(() => {
    const t = setTimeout(() => searchRef.current?.focus(), 50);
    return () => clearTimeout(t);
  }, []);

  // Lock body scroll
  useEffect(() => {
    document.body.style.overflow = "hidden";
    return () => { document.body.style.overflow = ""; };
  }, []);

  // Escape to close
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [onClose]);

  // All unique display-name providers (for filter chips and grouping)
  const allProviders = useMemo(() => {
    const seen = new Set<string>();
    const result: string[] = [];
    for (const m of models) {
      if (!isModelFresh(m)) continue;
      if (!showGcp && isVertexProvider(m.provider)) continue;
      const display = providerDisplayName(m.provider);
      if (!seen.has(display)) {
        seen.add(display);
        result.push(display);
      }
    }
    return result.sort((a, b) => a.localeCompare(b));
  }, [models, showGcp]);

  // Filtered models (freshness + GCP toggle + provider + search)
  const filtered = useMemo(() => {
    let list = models.filter(isModelFresh);
    if (!showGcp) {
      list = list.filter((m) => !isVertexProvider(m.provider));
    }
    if (providerFilter) {
      list = list.filter((m) => providerDisplayName(m.provider) === providerFilter);
    }
    if (search.trim()) {
      const q = search.toLowerCase();
      list = list.filter(
        (m) =>
          m.name.toLowerCase().includes(q) ||
          m.id.toLowerCase().includes(q) ||
          m.provider.toLowerCase().includes(q) ||
          providerDisplayName(m.provider).toLowerCase().includes(q),
      );
    }
    return list;
  }, [models, search, providerFilter, showGcp]);

  // Group filtered models by display name, sorted within each group
  const grouped = useMemo(() => {
    const map = new Map<string, ModelChoice[]>();
    for (const m of filtered) {
      const display = providerDisplayName(m.provider);
      const group = map.get(display) ?? [];
      group.push(m);
      map.set(display, group);
    }
    for (const [key, group] of map) {
      map.set(key, sortModels(group));
    }
    return map;
  }, [filtered]);

  return createPortal(
    <div className="fixed inset-0 z-[200] flex flex-col bg-background animate-in fade-in duration-150">
      {/* Header with search */}
      <div className="shrink-0 h-12 border-b border-border bg-card flex items-center gap-3 px-4">
        <span className="text-sm font-semibold text-foreground shrink-0">Select Model</span>
        <div className="flex-1 flex justify-center">
          <div className="relative w-full max-w-sm">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-muted-foreground" />
            <input
              ref={searchRef}
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search models..."
              className="w-full bg-muted rounded-lg pl-8 pr-3 py-1.5 text-sm text-foreground placeholder:text-muted-foreground outline-none focus:ring-2 focus:ring-ring"
            />
          </div>
        </div>
        <label className="flex items-center gap-1.5 text-xs text-muted-foreground cursor-pointer select-none shrink-0 hover:text-foreground transition-colors">
          <input
            type="checkbox"
            checked={showGcp}
            onChange={toggleGcp}
            className="w-3.5 h-3.5 rounded border-border accent-primary cursor-pointer"
          />
          GCP
        </label>
        <button
          onClick={onClose}
          className="flex items-center gap-1.5 px-3 py-1.5 text-sm text-muted-foreground hover:text-foreground rounded-md hover:bg-muted transition-colors shrink-0"
        >
          <X className="w-3.5 h-3.5" /> Close
        </button>
      </div>

      {/* Provider filter chips */}
      {allProviders.length > 1 && (
        <div className="shrink-0 border-b border-border bg-card/50 px-4 py-2 flex items-center gap-1.5 overflow-x-auto">
          <button
            type="button"
            onClick={() => setProviderFilter(null)}
            className={`px-2.5 py-1 rounded-md text-xs font-medium transition-colors shrink-0 ${
              !providerFilter
                ? "bg-primary text-primary-foreground"
                : "text-muted-foreground hover:text-foreground hover:bg-muted"
            }`}
          >
            All
          </button>
          {allProviders.map((displayName) => (
            <button
              key={displayName}
              type="button"
              onClick={() => setProviderFilter(providerFilter === displayName ? null : displayName)}
              className={`px-2.5 py-1 rounded-md text-xs font-medium transition-colors shrink-0 ${
                providerFilter === displayName
                  ? "bg-primary text-primary-foreground"
                  : "text-muted-foreground hover:text-foreground hover:bg-muted"
              }`}
            >
              {displayName}
            </button>
          ))}
        </div>
      )}

      {/* Model columns -- one per provider, scroll horizontally */}
      <div className="flex-1 overflow-auto">
        {filtered.length === 0 ? (
          <div className="text-sm text-muted-foreground text-center py-12">
            No models match your search.
          </div>
        ) : (
          <div className="inline-flex gap-6 px-6 py-6 min-w-full justify-center items-start">
            {[...grouped.entries()].map(([displayName, providerModels]) => {
              // Find meta from any raw provider in this group
              const firstProvider = providerModels[0]?.provider;
              const meta = providerMetaMap.get(firstProvider);
              return (
                <div key={displayName} className="w-72 shrink-0">
                  {/* Provider header */}
                  <div className="flex items-center gap-2 mb-3 px-1">
                    <div className={`w-6 h-6 rounded-md ${providerColor(firstProvider)} flex items-center justify-center shrink-0`}>
                      {meta?.source === "env" ? (
                        <Globe className="w-3.5 h-3.5" />
                      ) : meta?.type === "oauth" ? (
                        <Shield className="w-3.5 h-3.5" />
                      ) : (
                        <Key className="w-3.5 h-3.5" />
                      )}
                    </div>
                    <div className="min-w-0">
                      <h3 className="text-sm font-bold text-foreground leading-tight">
                        {displayName}
                      </h3>
                      <div className="flex items-center gap-1.5">
                        {meta && (
                          <span className="text-[10px] text-muted-foreground/60 font-medium">
                            {credTypeBadge(meta)}
                          </span>
                        )}
                        <span className="text-[10px] text-muted-foreground/40">
                          {providerModels.length} model{providerModels.length !== 1 ? "s" : ""}
                        </span>
                      </div>
                    </div>
                  </div>
                  {/* Model list */}
                  <div className="space-y-0.5">
                    {providerModels.map((m) => {
                      const qualifiedId = `${m.provider}/${m.id}`;
                      const selected =
                        currentModel === qualifiedId ||
                        currentModel === m.id;
                      const recommendation = getRecommendation(m.id);
                      return (
                        <button
                          key={m.id}
                          type="button"
                          onClick={() => selected && onClear ? onClear() : onSelect(qualifiedId)}
                          className={`w-full flex items-center gap-2 px-2.5 py-2 rounded-lg text-left transition-colors ${
                            selected
                              ? "bg-primary/10 border border-primary/20"
                              : "hover:bg-muted border border-transparent"
                          }`}
                        >
                          <div className="flex-1 min-w-0">
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <span className="text-[13px] font-medium text-foreground truncate">
                                {m.name}
                              </span>
                              {m.reasoning && (
                                <Brain className="w-3 h-3 text-violet-500 shrink-0" title="reasoning" />
                              )}
                              {recommendation && (
                                <span
                                  className={`text-[10px] font-medium px-1.5 py-0.5 rounded-full shrink-0 ${recommendation.className}`}
                                  title={recommendation.tooltip}
                                >
                                  {recommendation.label}
                                </span>
                              )}
                            </div>
                            <div className="flex items-center gap-2 mt-0.5">
                              <span className="text-[11px] text-muted-foreground font-mono truncate">
                                {m.id}
                              </span>
                              {m.contextWindow && (
                                <span className="text-[10px] text-muted-foreground/50 shrink-0">
                                  {Math.round(m.contextWindow / 1000)}k
                                </span>
                              )}
                            </div>
                          </div>
                          {selected && (
                            <Check className="w-3.5 h-3.5 text-primary shrink-0" />
                          )}
                        </button>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}
