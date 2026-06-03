/* eslint-disable react-refresh/only-export-components */
import { useState, useEffect, useMemo, useRef } from "react";
import { createPortal } from "react-dom";
import { X, Search, Check, Brain, Shield, Globe, Key, ChevronDown } from "lucide-react";
import type { ModelChoice, ProviderMeta } from "@/monitors/hooks";
import { groupModelsByFamily, resolveProviderFamily, displayModelName } from "@/components/modelProviders";
import { getModelMeta, formatReleaseDate } from "@/components/modelMeta";
import { ProviderLogo } from "@/components/ProviderLogo";

// ---------------------------------------------------------------------------
// Provider display helpers (shared with ProvidersSection)
// ---------------------------------------------------------------------------

const PROVIDER_DISPLAY: Record<string, { name: string; color: string }> = {
  anthropic: { name: "Anthropic", color: "bg-[hsl(var(--status-warn)/0.12)] text-[hsl(var(--status-warn))]" },
  "openai-codex": { name: "ChatGPT", color: "bg-[hsl(var(--status-done)/0.12)] text-[hsl(var(--status-done))]" },
  openai: { name: "OpenAI", color: "bg-[hsl(var(--status-done)/0.12)] text-[hsl(var(--status-done))]" },
  openrouter: { name: "OpenRouter", color: "bg-brand-icon/12 text-brand-icon" },
  gemini: { name: "Google Gemini", color: "bg-blue-500/10 text-blue-600" },
  google: { name: "Google", color: "bg-blue-500/10 text-blue-600" },
  "google-vertex": { name: "Google Vertex", color: "bg-blue-500/10 text-blue-600" },
  mistral: { name: "Mistral", color: "bg-[hsl(var(--status-warn)/0.12)] text-[hsl(var(--status-warn))]" },
  cohere: { name: "Cohere", color: "bg-pink-500/10 text-pink-600" },
  together: { name: "Together", color: "bg-cyan-500/10 text-cyan-600" },
  deepseek: { name: "DeepSeek", color: "bg-indigo-500/10 text-indigo-600" },
  groq: { name: "Groq", color: "bg-destructive/12 text-destructive" },
  xai: { name: "Grok (xAI)", color: "bg-neutral-500/10 text-neutral-600" },
  "cloud-ollama": { name: "Ollama Cloud", color: "bg-[hsl(var(--status-running)/0.12)] text-[hsl(var(--status-running))]" },
  "easy-dev-fake": { name: "Easy Development", color: "bg-violet-500/10 text-violet-600" },
};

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
 * operators towards the current default (Opus 4.8) without removing older
 * releases from the list.
 */
function getRecommendation(
  modelId: string,
): { label: string; tooltip: string; className: string } | null {
  if (/(^|\/)claude-opus-4[.-]8(\b|$)/i.test(modelId)) {
    return {
      label: "Recommended",
      tooltip:
        "Opus 4.8 is the current recommended default. Anthropic's most capable model for complex reasoning and agentic coding.",
      className: "bg-[hsl(var(--status-done)/0.12)] text-[hsl(var(--status-done))] dark:text-[hsl(var(--status-done))]",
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
// Context-window fit check
// ---------------------------------------------------------------------------

/**
 * Multiplier applied on top of the candidate model's published context window
 * before comparing to the current thread's input-token usage. Matches the
 * server-side guard in `assertSessionFitsCandidateModel`: a switch is refused
 * when `effective * MODEL_FIT_MARGIN >= contextWindow`. The 15% headroom
 * leaves room for one reply + system prompt additions per run.
 */
const MODEL_FIT_MARGIN = 1.15;

export type ModelFitStatus = "fits" | "too-small" | "unknown";

/**
 * `currentSessionTokens` is the session_index `inputTokens` column, which is
 * the CUMULATIVE input tokens across every turn of the session. It is NOT the
 * current outgoing prompt size (which is what actually has to fit the target
 * model's window). On a long Claude 1M session this cumulative figure can
 * easily exceed 300k while the actual sendable prompt -- after compaction
 * trims the transcript -- is well under 100k.
 *
 * Until the plugin ships a separate "last-turn prompt size" column (queued),
 * the safe approximation is: cap the cumulative figure at the SOURCE model's
 * context window. The outgoing prompt cannot physically exceed the window
 * the model is currently running in, so any cumulative value larger than
 * that is over-counted and would falsely flag legitimate switches as
 * too-small.
 *
 * Caller passes `sourceContextWindow` = the current/active model's window
 * (typically read from the same models[] list as the target model). When
 * unset (e.g. callers that don't know the source model) the cap is skipped
 * and behaviour reduces to the previous shape.
 */
export function getModelFitStatus(
  model: { contextWindow?: number },
  currentSessionTokens: number | undefined,
  sourceContextWindow?: number,
): ModelFitStatus {
  if (currentSessionTokens === undefined || currentSessionTokens <= 0) return "fits";
  const ctx = model.contextWindow;
  if (!ctx || ctx <= 0) return "unknown";
  const effective =
    sourceContextWindow && sourceContextWindow > 0
      ? Math.min(currentSessionTokens, sourceContextWindow)
      : currentSessionTokens;
  return ctx >= effective * MODEL_FIT_MARGIN ? "fits" : "too-small";
}

/** Human-readable context window: "1M", "200k", or "?" when missing. */
export function formatContextWindow(n: number | undefined): string {
  if (!n || n <= 0) return "?";
  if (n >= 1_000_000) {
    const m = n / 1_000_000;
    return Number.isInteger(m) ? `${m}M` : `${m.toFixed(1).replace(/\.0$/, "")}M`;
  }
  return `${Math.round(n / 1000)}k`;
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
  [/gpt-?4.?1/i, 88],
  [/gpt-?4o(?!-mini)/i, 85],
  [/gpt-?4o-mini/i, 75],
  [/gpt-?4(?!o)/i, 70],
  [/gpt-?3/i, 40],

  // Google family
  [/gemini.*ultra/i, 98],
  [/gemini.*2.?\d.*pro/i, 90],
  [/gemini.*pro/i, 85],
  [/gemini.*2.?\d.*flash.*thinking/i, 82],
  [/gemini.*2.?\d.*flash/i, 78],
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

/** Extract a version-like number from the id (higher = newer). Used for
 *  newest-first sorting in the picker and oldest-first selection in the
 *  provider connectivity test. Only reads `m.id`. */
export function modelVersion(m: { id: string }): number {
  // Match patterns like 4.6, 5.3, 2.5, 3.5, etc.
  const verMatch = m.id.match(/(\d+)[.-](\d+)/);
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
    provider: /^openai$/,
    rules: [
      // Keep GPT-5.3 and newer; drop everything else (gpt-5.2, gpt-5,
      // gpt-5-mini/nano, gpt-4*, gpt-3*, etc.).
      [/gpt-5[.-]5/, true],
      [/gpt-5[.-]4/, true],
      [/gpt-5[.-]3/, true],
      [/gpt-/, false],
    ],
  },
  {
    provider: /^openai-codex$/,
    rules: [
      [/spark/, false],
      // gpt-5.3-codex was withdrawn by OpenAI and no longer resolves on a
      // Codex/ChatGPT subscription (see plugin/src/removed-models.ts). Hide it
      // -- a stale tenant config can still carry it in models.providers, and
      // the connectivity test picks the oldest model, so it must not appear.
      [/gpt-5[.-]3-codex/, false],
      // Keep GPT-5.3 and newer Codex variants; drop the rest.
      [/gpt-5[.-]5/, true],
      [/gpt-5[.-]4/, true],
      [/gpt-5[.-]3/, true],
      [/gpt-/, false],
    ],
  },
  // Direct-xai curation is owned by the plugin's easy-models catalogue
  // (CURATED_XAI + suppressBuiltInModel), so models.list is already curated for
  // the `xai` provider -- no UI freshness rule needed here (a stale rule here
  // would fight the plugin and hide the curated default). OpenRouter-proxied
  // x-ai/* rows are still filtered in the openrouter block below.
  {
    provider: /^google(-vertex)?$/,
    rules: [
      // Hide the superseded Gemini 3 Pro Preview; the 3.1 line stays (its ids
      // are "gemini-3.1-*" so they don't match this literal "gemini-3-pro").
      [/gemini-3-pro-preview/, false],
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
      [/anthropic\/claude-opus-4[.-]8/, true],
      [/anthropic\/claude-opus-4[.-]7/, true],
      [/anthropic\/claude-sonnet-4[.-]6/, true],
      [/anthropic\/claude-haiku-4[.-]5/, true],
      [/anthropic\/claude/, false],

      // -- OpenAI --
      [/openai\/gpt-5[.-]5/, true],
      [/openai\/gpt-5[.-]4/, true],
      [/openai\/gpt-5[.-]3/, true],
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
      [/deepseek\/deepseek-v3[.-]2/, true],
      [/deepseek\//, false],

      // -- Qwen --
      [/qwen\/qwen3[.-]5/, true],
      [/qwen\/qwen3-coder/, true],
      [/qwen\/qwen3-next/, true],
      [/qwen\/qwen3-vl-235b/, true],
      [/qwen\/qwen3-vl-30b/, true],
      [/qwen\/qwen/, false],

      // -- Mistral --
      [/mistralai\/mistral-large-2512/, true],
      [/mistralai\/mistral-medium-3[.-]1/, true],
      [/mistralai\/mistral-small-3[.-]2/, true],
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
      [/x-ai\/grok-4[.-]1-fast/, true],
      [/x-ai\/grok-code-fast/, true],
      [/x-ai\//, false],

      // -- Cohere --
      [/cohere\/command-a/, true],
      [/cohere\//, false],

      // -- MiniMax --
      [/minimax\/minimax-m2[.-]5/, true],
      [/minimax\//, false],

      // -- z-ai (GLM) --
      [/z-ai\/glm-5/, true],
      [/z-ai\/glm-4[.-]7/, true],
      [/z-ai\/glm-4[.-]6v/, true],
      [/z-ai\//, false],

      // -- MoonshotAI (Kimi) --
      [/moonshotai\/kimi-k2[.-]5/, true],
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
      [/aion-labs\/aion-2[.-]0/, true],
      [/aion-labs\//, false],

      // -- AllenAI --
      [/allenai\/olmo-3[.-]1/, true],
      [/allenai\//, false],

      // -- Arcee --
      [/arcee-ai\/coder-large/, true],
      [/arcee-ai\/maestro/, true],
      [/arcee-ai\/virtuoso/, true],
      [/arcee-ai\//, false],

      // -- Baidu --
      [/baidu\/ernie-4[.-]5-300b/, true],
      [/baidu\/ernie-4[.-]5-vl-424b/, true],
      [/baidu\//, false],

      // -- ByteDance --
      [/bytedance-seed\/seed-2[.-]0-mini/, true],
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
  currentSessionTokens,
  onSelect,
  onClear,
  onCompactRequest,
  onClose,
}: {
  models: ModelChoice[];
  connectedProviders?: ProviderMeta[];
  currentModel?: string;
  /**
   * Current thread's input-token usage. When set, models whose published
   * context window can't hold this thread (with the same 1.15x margin as the
   * server guard) are rendered disabled with a "Compaction Needed"
   * caption. The server is the source of truth — this is a UX hint that
   * prevents a round-trip refusal.
   */
  currentSessionTokens?: number;
  onSelect: (modelId: string) => void;
  /** Called when the user clicks the already-selected model (toggle off). */
  onClear?: () => void;
  /**
   * Called when the operator clicks a "Compaction Needed" row. When provided,
   * those rows stay clickable -- the picker closes itself and fires this
   * callback so the caller can open the compact-now confirm dialog. When
   * omitted, those rows remain disabled (purely informational).
   */
  onCompactRequest?: () => void;
  onClose: () => void;
}) {
  const [search, setSearch] = useState("");
  const [providerFilter, setProviderFilter] = useState<string | null>(null);
  const [showGcp, setShowGcp] = useState(readGcpCookie);
  // Which model row has its capability detail expanded (one at a time).
  const [expandedModelId, setExpandedModelId] = useState<string | null>(null);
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

  // Family labels for the filter chips. Built from the same shared grouping the
  // columns use (and the chat popover uses), in family order, so chips and
  // columns line up and the two pickers label providers identically.
  const allProviders = useMemo(() => {
    let base = models.filter(isModelFresh);
    if (!showGcp) base = base.filter((m) => !isVertexProvider(m.provider));
    return groupModelsByFamily(base).map((g) => g.family.label);
  }, [models, showGcp]);

  // Filtered models (freshness + GCP toggle + provider + search)
  const filtered = useMemo(() => {
    let list = models.filter(isModelFresh);
    if (!showGcp) {
      list = list.filter((m) => !isVertexProvider(m.provider));
    }
    if (providerFilter) {
      list = list.filter((m) => resolveProviderFamily(m.provider).label === providerFilter);
    }
    if (search.trim()) {
      const q = search.toLowerCase();
      list = list.filter(
        (m) =>
          displayModelName(m).toLowerCase().includes(q) ||
          m.name.toLowerCase().includes(q) ||
          m.id.toLowerCase().includes(q) ||
          m.provider.toLowerCase().includes(q) ||
          resolveProviderFamily(m.provider).label.toLowerCase().includes(q),
      );
    }
    return list;
  }, [models, search, providerFilter, showGcp]);

  // The currently-active model -- used as the cap for `currentSessionTokens`
  // in getModelFitStatus. See the comment on that function for why this
  // matters: the cumulative input-token counter can exceed the actual
  // outgoing-prompt size by a lot on long sessions, so we cap it at the
  // window of the model the session is currently RUNNING in (a hard upper
  // bound on the real prompt size). Matched on either `<provider>/<id>` or
  // bare `<id>` because callers pass either form.
  const activeModel = useMemo(() => {
    if (!currentModel) return null;
    return (
      models.find((m) => `${m.provider}/${m.id}` === currentModel || m.id === currentModel) ?? null
    );
  }, [currentModel, models]);
  const sourceContextWindow = activeModel?.contextWindow;

  // Group filtered models into families via the shared open-fallback grouping
  // (same module the chat popover uses), sorted within each group. When a
  // current-session size is known, sink "too small" models below the fitting
  // ones so the user sees viable options first.
  const grouped = useMemo(() => {
    return groupModelsByFamily(filtered).map(({ family, models: famModels }) => {
      const tierSorted = sortModels(famModels);
      if (currentSessionTokens === undefined || currentSessionTokens <= 0) {
        return { family, models: tierSorted };
      }
      const fits: ModelChoice[] = [];
      const tooSmall: ModelChoice[] = [];
      for (const m of tierSorted) {
        if (getModelFitStatus(m, currentSessionTokens, sourceContextWindow) === "too-small") tooSmall.push(m);
        else fits.push(m);
      }
      return { family, models: [...fits, ...tooSmall] };
    });
  }, [filtered, currentSessionTokens, sourceContextWindow]);

  /*
   * Vibrant Figma mirror for the model picker:
   *  - Header is now 64px tall with the same indigo radial gradient
   *    the dashboard uses, so the picker feels like part of the app
   *    not a flat modal slammed on top.
   *  - Search input is a full pill (`rounded-full`) with a focus ring
   *    in the brand-icon hue.
   *  - Provider filter chips are pilled and use the brand-icon hover.
   *  - Close button is a circular icon button on the right edge of
   *    the header — matches the rest of the app's pill language.
   */
  const backdropStyle = {
    backgroundImage:
      "radial-gradient(1200px 600px at 100% 0%, hsl(var(--brand-icon) / 0.10), transparent 60%), radial-gradient(900px 700px at 0% 100%, hsl(var(--brand-icon) / 0.06), transparent 55%)",
  } as const;
  return createPortal(
    <div className="fixed inset-0 z-[200] flex flex-col bg-background animate-in fade-in duration-150" style={backdropStyle}>
      {/* Header with search */}
      <div className="shrink-0 h-16 border-b border-border bg-card/80 backdrop-blur-md flex items-center gap-3 px-6">
        <div className="flex items-center gap-2 shrink-0">
          <span className="inline-flex w-7 h-7 rounded-full bg-brand-icon/12 items-center justify-center">
            <Brain className="w-4 h-4 text-brand-icon" strokeWidth={2.25} />
          </span>
          <span className="text-[15px] font-bold text-foreground">Select Model</span>
        </div>
        <div className="flex-1 flex justify-center">
          <div className="relative w-full max-w-md">
            <Search className="absolute left-4 top-1/2 -translate-y-1/2 w-4 h-4 text-brand-icon" strokeWidth={2.25} />
            <input
              ref={searchRef}
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search models..."
              className="w-full bg-muted rounded-full pl-10 pr-4 py-2.5 text-sm text-foreground placeholder:text-muted-foreground outline-none focus:ring-2 focus:ring-brand-icon/40 focus:bg-card transition-all"
            />
          </div>
        </div>
        <label className="flex items-center gap-1.5 text-xs font-semibold text-muted-foreground cursor-pointer select-none shrink-0 hover:text-foreground transition-colors">
          <input
            type="checkbox"
            checked={showGcp}
            onChange={toggleGcp}
            className="w-4 h-4 rounded border-border accent-primary cursor-pointer"
          />
          GCP
        </label>
        <button
          onClick={onClose}
          className="inline-flex items-center justify-center w-10 h-10 rounded-full text-muted-foreground hover:text-foreground hover:bg-muted transition-colors shrink-0"
          title="Close"
          aria-label="Close model picker"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      {/*
       * Thread-size banner — surfaces the number that explains why some
       * models are disabled. Only shown when the caller knows the current
       * session's token usage.
       */}
      {currentSessionTokens !== undefined && currentSessionTokens > 0 && (
        <div className="shrink-0 border-b border-border bg-muted/40 px-6 py-2 text-[12px] text-muted-foreground">
          This thread holds about{" "}
          <span className="font-semibold text-foreground">
            {formatContextWindow(currentSessionTokens)}
          </span>{" "}
          tokens — models with a smaller context window are disabled.
        </div>
      )}

      {/* Provider filter chips */}
      {allProviders.length > 1 && (
        <div className="shrink-0 border-b border-border bg-card/50 px-6 py-3 flex items-center gap-2 overflow-x-auto">
          <button
            type="button"
            onClick={() => setProviderFilter(null)}
            className={`px-3.5 py-1.5 rounded-full text-xs font-semibold transition-all shrink-0 ${
              !providerFilter
                ? "bg-primary text-primary-foreground shadow-sm"
                : "text-muted-foreground hover:text-brand-icon hover:bg-brand-icon/8 border border-border"
            }`}
          >
            All
          </button>
          {allProviders.map((displayName) => (
            <button
              key={displayName}
              type="button"
              onClick={() => setProviderFilter(providerFilter === displayName ? null : displayName)}
              className={`px-3.5 py-1.5 rounded-full text-xs font-semibold transition-all shrink-0 ${
                providerFilter === displayName
                  ? "bg-primary text-primary-foreground shadow-sm"
                  : "text-muted-foreground hover:text-brand-icon hover:bg-brand-icon/8 border border-border"
              }`}
            >
              {displayName}
            </button>
          ))}
        </div>
      )}

      {/* Model columns -- one per provider family, scroll horizontally */}
      <div className="flex-1 overflow-auto">
        {filtered.length === 0 ? (
          <div className="text-sm text-muted-foreground text-center py-12">
            No models match your search.
          </div>
        ) : (
          <div className="inline-flex gap-5 px-6 py-6 min-w-full justify-center items-start">
            {grouped.map(({ family, models: providerModels }) => {
              // Find meta from any raw provider in this group
              const firstProvider = providerModels[0]?.provider;
              const meta = providerMetaMap.get(firstProvider);
              return (
                <div key={family.id} className="w-80 shrink-0">
                  {/*
                   * Provider header — pulled into its own rounded card
                   * with the brand-icon halo so each provider column
                   * reads as a coherent unit, not a header floating
                   * over a blank list.
                   */}
                  <div className="flex items-center gap-3 mb-4 px-3 py-3 rounded-lg border border-border bg-card shadow-[0_2px_12px_-4px_hsl(var(--brand-icon)/0.10)]">
                    {/* Brand logo first; the credential-type icon (Globe/
                        Shield/Key) only takes over when we don't have a
                        brand asset for this provider id. Without this, every
                        column rendered the same generic icon — Grok, Claude,
                        Gemini all looked identical regardless of selection. */}
                    <ProviderLogo
                      providerId={firstProvider}
                      name={family.label}
                      className="h-10 w-10 rounded-full"
                      fallbackClassName={`rounded-full ${providerColor(firstProvider)}`}
                      fallback={
                        meta?.source === "env" ? (
                          <Globe className="w-5 h-5" strokeWidth={2.25} />
                        ) : meta?.type === "oauth" ? (
                          <Shield className="w-5 h-5" strokeWidth={2.25} />
                        ) : (
                          <Key className="w-5 h-5" strokeWidth={2.25} />
                        )
                      }
                    />
                    <div className="min-w-0 flex-1">
                      <h3 className="text-[15px] font-bold text-foreground leading-tight truncate">
                        {family.label}
                      </h3>
                      <div className="flex items-center gap-2 mt-0.5">
                        {meta && (
                          <span className="text-[11px] text-muted-foreground font-semibold">
                            {credTypeBadge(meta)}
                          </span>
                        )}
                        <span className="text-[11px] text-muted-foreground/60">
                          {providerModels.length} model{providerModels.length !== 1 ? "s" : ""}
                        </span>
                      </div>
                    </div>
                  </div>
                  {/* Model list */}
                  <div className="space-y-1.5">
                    {providerModels.map((m) => {
                      const qualifiedId = `${m.provider}/${m.id}`;
                      const selected =
                        currentModel === qualifiedId ||
                        currentModel === m.id;
                      const recommendation = getRecommendation(m.id);
                      const fit = getModelFitStatus(m, currentSessionTokens, sourceContextWindow);
                      // Never disable the currently-active model: if the
                      // thread grew past its window after selection, the user
                      // still needs the row clickable to switch away or clear.
                      const tooSmall = fit === "too-small" && !selected;
                      const effectiveTokens =
                        currentSessionTokens && sourceContextWindow
                          ? Math.min(currentSessionTokens, sourceContextWindow)
                          : currentSessionTokens;
                      // A "Compaction Needed" row becomes a CTA when the caller
                      // wires a compact handler: it stays clickable, closes the
                      // picker, and asks the caller to open the confirm dialog.
                      // Without a handler the row keeps its old disabled/greyed
                      // behaviour (cron config and other configuration screens).
                      const showCompactCta = tooSmall && !!onCompactRequest;
                      const meta = getModelMeta(m);
                      const isExpanded = expandedModelId === m.id;
                      return (
                        <div
                          key={m.id}
                          className={`rounded-lg transition-all ${
                            showCompactCta
                              ? "border border-destructive/30"
                              : tooSmall
                                ? "opacity-50 border border-transparent"
                                : selected
                                  ? "bg-brand-icon/10 border-2 border-brand-icon shadow-[0_4px_18px_-6px_hsl(var(--brand-icon)/0.35)]"
                                  : "border border-transparent hover:bg-muted hover:border-brand-icon/30"
                          }`}
                        >
                          <div className="flex items-stretch">
                            <button
                              type="button"
                              disabled={tooSmall && !showCompactCta}
                              onClick={() => {
                                if (showCompactCta) {
                                  onClose();
                                  onCompactRequest?.();
                                  return;
                                }
                                if (tooSmall) return;
                                if (selected && onClear) onClear();
                                else onSelect(qualifiedId);
                              }}
                              title={
                                tooSmall && effectiveTokens
                                  ? `Compaction needed: this thread is ~${formatContextWindow(effectiveTokens)}; ${displayModelName(m)}'s window is ${formatContextWindow(m.contextWindow)}.${showCompactCta ? " Click to compact this thread." : ""}`
                                  : undefined
                              }
                              className={`flex-1 min-w-0 flex items-center gap-3 px-4 py-3 rounded-lg text-left ${tooSmall && !showCompactCta ? "cursor-not-allowed" : "cursor-pointer"}`}
                            >
                              <div className="flex-1 min-w-0">
                                <div className="flex items-center gap-1.5 flex-wrap">
                                  <span className={`text-[14px] truncate ${selected && !tooSmall ? "font-bold text-brand-icon" : "font-semibold text-foreground"}`}>
                                    {displayModelName(m)}
                                  </span>
                                  {m.reasoning && (
                                    <span title="reasoning" className="inline-flex shrink-0">
                                      <Brain className="w-3.5 h-3.5 text-brand-icon" aria-label="reasoning" strokeWidth={2.25} />
                                    </span>
                                  )}
                                  {recommendation && (
                                    <span
                                      className={`text-[10px] font-semibold px-2 py-0.5 rounded-full shrink-0 ${recommendation.className}`}
                                      title={recommendation.tooltip}
                                    >
                                      {recommendation.label}
                                    </span>
                                  )}
                                </div>
                                <div className="flex items-center gap-2 mt-1">
                                  <span className="text-[11px] text-muted-foreground font-mono truncate">
                                    {m.id}
                                  </span>
                                  {/*
                                   * Always render the context-window pill. When the
                                   * catalogue lacks the field we show "?" so the
                                   * gap is visible instead of silently hidden.
                                   */}
                                  <span
                                    className={`text-[11px] shrink-0 px-1.5 py-0.5 rounded-full bg-muted font-medium ${
                                      tooSmall ? "text-destructive" : "text-muted-foreground"
                                    }`}
                                    title={m.contextWindow ? `Context window: ${m.contextWindow.toLocaleString()} tokens` : "Context window unknown"}
                                  >
                                    {formatContextWindow(m.contextWindow)}
                                  </span>
                                  {meta?.releasedAt && (
                                    <span className="text-[11px] text-muted-foreground/70 shrink-0" title={`Released ${formatReleaseDate(meta.releasedAt, "long")}`}>
                                      {formatReleaseDate(meta.releasedAt, "short")}
                                    </span>
                                  )}
                                  {tooSmall && (
                                    <span className="text-[10px] font-semibold text-destructive shrink-0">
                                      Compaction Needed
                                    </span>
                                  )}
                                </div>
                              </div>
                              {selected && !tooSmall && (
                                <div className="w-6 h-6 rounded-full bg-brand-icon text-white flex items-center justify-center shrink-0 shadow-sm">
                                  <Check className="w-3.5 h-3.5" strokeWidth={3} />
                                </div>
                              )}
                            </button>
                            {meta && (
                              <button
                                type="button"
                                onClick={() => setExpandedModelId(isExpanded ? null : m.id)}
                                className="shrink-0 self-stretch px-2.5 rounded-r-lg text-muted-foreground hover:text-brand-icon hover:bg-muted/60 transition-colors"
                                title={isExpanded ? "Hide details" : "Show details"}
                                aria-expanded={isExpanded}
                                aria-label={isExpanded ? "Hide model details" : "Show model details"}
                              >
                                <ChevronDown className={`w-4 h-4 transition-transform ${isExpanded ? "rotate-180" : ""}`} strokeWidth={2.25} />
                              </button>
                            )}
                          </div>
                          {meta && isExpanded && (
                            <div className="px-4 pb-3 pt-2 space-y-1 border-t border-border/60">
                              {meta.releasedAt && (
                                <div className="text-[11px] font-semibold text-foreground">
                                  Released {formatReleaseDate(meta.releasedAt, "long")}
                                </div>
                              )}
                              <p className="text-[12px] leading-relaxed text-muted-foreground">
                                {meta.description}
                              </p>
                            </div>
                          )}
                        </div>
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