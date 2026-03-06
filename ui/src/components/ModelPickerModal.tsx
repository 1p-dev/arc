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
  onClose,
}: {
  models: ModelChoice[];
  connectedProviders?: ProviderMeta[];
  currentModel?: string;
  onSelect: (modelId: string) => void;
  onClose: () => void;
}) {
  const [search, setSearch] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);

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

  // Filtered models
  const filtered = useMemo(() => {
    let list = models;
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
  }, [models, search]);

  // Group filtered models by provider, sorted within each group
  const grouped = useMemo(() => {
    const map = new Map<string, ModelChoice[]>();
    for (const m of filtered) {
      const group = map.get(m.provider) ?? [];
      group.push(m);
      map.set(m.provider, group);
    }
    // Sort models within each provider group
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
        <button
          onClick={onClose}
          className="flex items-center gap-1.5 px-3 py-1.5 text-sm text-muted-foreground hover:text-foreground rounded-md hover:bg-muted transition-colors shrink-0"
        >
          <X className="w-3.5 h-3.5" /> Close
        </button>
      </div>

      {/* Model columns -- one per provider, scroll horizontally */}
      <div className="flex-1 overflow-auto">
        {filtered.length === 0 ? (
          <div className="text-sm text-muted-foreground text-center py-12">
            No models match your search.
          </div>
        ) : (
          <div className="inline-flex gap-6 px-6 py-6 min-w-full justify-center items-start">
            {[...grouped.entries()].map(([provider, providerModels]) => {
              const meta = providerMetaMap.get(provider);
              return (
                <div key={provider} className="w-72 shrink-0">
                  {/* Provider header */}
                  <div className="flex items-center gap-2 mb-3 px-1">
                    <div className={`w-6 h-6 rounded-md ${providerColor(provider)} flex items-center justify-center shrink-0`}>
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
                        {providerDisplayName(provider)}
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
                      return (
                        <button
                          key={m.id}
                          type="button"
                          onClick={() => onSelect(qualifiedId)}
                          className={`w-full flex items-center gap-2 px-2.5 py-2 rounded-lg text-left transition-colors ${
                            selected
                              ? "bg-primary/10 border border-primary/20"
                              : "hover:bg-muted border border-transparent"
                          }`}
                        >
                          <div className="flex-1 min-w-0">
                            <div className="flex items-center gap-1.5">
                              <span className="text-[13px] font-medium text-foreground truncate">
                                {m.name}
                              </span>
                              {m.reasoning && (
                                <Brain className="w-3 h-3 text-violet-500 shrink-0" title="reasoning" />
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
