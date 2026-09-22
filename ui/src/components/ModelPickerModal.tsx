/* eslint-disable react-refresh/only-export-components */
import { useState, useEffect, useMemo, useRef } from "react";
import { createPortal } from "react-dom";
import { X, Search, Check, Brain, Shield, Globe, Key, AlertTriangle, Info } from "lucide-react";
import type { ModelChoice, ProviderMeta } from "@/monitors/hooks";
import { groupModelsByFamily, resolveProviderFamily, displayModelName, compareOllamaModels, compareModelsByRelease, isSubscriptionServed, collapseProviderRows, providerRow, formatReleaseDate, NON_REASONING_AGENTIC_WARNING } from "@/components/modelProviders";
import { ModelCapabilityBadges } from "@/components/ModelCapabilityBadges";
import { ModelInfoModal } from "@/components/ModelInfoModal";
import { ProviderLogo } from "@/components/ProviderLogo";
import { useProviderAccounts } from "@/gateway/jobsApi";
import { allAccountsOperatorDisabled } from "@/gateway/providerAccounts";
import {
  availabilityPresentation,
  availabilityToneClasses,
  nearestAvailabilityDeadline,
  UNAVAILABLE_CONFIG_ROW_CLASSES,
} from "@/lib/modelAvailability";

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
 * Inline badge shown next to a model name in the picker. Driven by the
 * catalogue's `recommended` flag (one row per provider, over the wire) -- NEVER
 * a hardcoded model id. Pinning a specific id here is exactly the drift that
 * left this badge stuck on Opus 4.8 after Opus 5 shipped as the recommended
 * default: the runtime curated-models.ts is the sole source of the default pick.
 */
export function getRecommendation(
  model: Pick<ModelChoice, "recommended" | "tagline">,
): { label: string; tooltip: string; className: string } | null {
  if (model.recommended !== true) return null;
  const tagline = model.tagline?.trim();
  return {
    label: "Recommended",
    tooltip: tagline
      ? `${tagline} — the recommended default for this provider.`
      : "The recommended default for this provider.",
    className: "bg-[hsl(var(--status-done)/0.12)] text-[hsl(var(--status-done))] dark:text-[hsl(var(--status-done))]",
  };
}

// ---------------------------------------------------------------------------
// Context-window fit check
// ---------------------------------------------------------------------------

/**
 * Estimate-error cushion for moves to a smaller or unknown-current window.
 * Equal-or-larger-window moves use physical fit only. Keep this value in
 * lockstep with `MODEL_FIT_DOWNSIZE_MARGIN` in the runtime model-fit guard.
 */
const MODEL_FIT_DOWNSIZE_MARGIN = 1.05;

export type ModelFitStatus = "fits" | "too-small" | "unknown" | "cross-family";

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
  model: { contextWindow?: number; tokenizerFamily?: string; provider?: string },
  currentSessionTokens: number | undefined,
  sourceContextWindow?: number,
  activeTokenizerFamily?: string,
): ModelFitStatus {
  if (currentSessionTokens === undefined || currentSessionTokens <= 0) return "fits";
  // A size comparison across tokeniser families is meaningless, so refuse to
  // make one. Anthropic changed tokeniser at Opus 4.7 and the same thread
  // measures roughly 44% larger on the newer side; a thread sized on one side
  // would be flagged "too small" for a model that would hold it comfortably.
  // This outranks the numeric verdict rather than adjusting it, because there
  // is no correction factor we trust. The runtime admits the switch and the
  // provider decides; the picker's job is to warn, not to block.
  // Mirror the runtime's curatedTokenizerFamily fallback: an absent family
  // means "this provider's own", so a cross-PROVIDER switch is cross-family
  // too. Without this, only the Anthropic 4.7 split would ever warn, and
  // Anthropic to OpenAI -- a genuine tokeniser change -- would sail through.
  const candidateFamily = model.tokenizerFamily ?? model.provider;
  if (activeTokenizerFamily && candidateFamily && activeTokenizerFamily !== candidateFamily) {
    return "cross-family";
  }
  const ctx = model.contextWindow;
  if (!ctx || ctx <= 0) return "unknown";
  const effective =
    sourceContextWindow && sourceContextWindow > 0
      ? Math.min(currentSessionTokens, sourceContextWindow)
      : currentSessionTokens;
  if (!sourceContextWindow || sourceContextWindow <= 0) {
    // Unknown current window: we cannot tell this is a downsize, so do not
    // apply the cushion. Guessing refuses the model the thread already runs on.
    return effective < ctx ? "fits" : "too-small";
  }
  if (ctx >= sourceContextWindow) {
    // Equal-or-larger destinations are never flagged: the move cannot make the
    // session worse, and refusing would strand it on the smaller model.
    return "fits";
  }
  return effective * MODEL_FIT_DOWNSIZE_MARGIN < ctx ? "fits" : "too-small";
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
  // Anthropic family. Fable shares the Opus tier, then its release date puts
  // it directly after Opus 5.5 and ahead of Opus 4.8.
  [/fable/i, 100],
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
  // Single-segment version (e.g. `claude-opus-5`): major only, no minor. Scale
  // as MAJOR.0 (5 -> 500) so it slots correctly against MAJOR-MINOR ids
  // (`claude-opus-4-8` -> 408). Without this it fell through to 0 and read as
  // the OLDEST row in ProvidersSection's oldest-first connectivity-test pick.
  const majorMatch = m.id.match(/(\d+)/);
  if (majorMatch) return Number(majorMatch[1]) * 100;
  return 0;
}

// ---------------------------------------------------------------------------
// Model freshness filter -- hide outdated models per provider
// ---------------------------------------------------------------------------

// Curation now lives at the RUNTIME, not here. The easy-models plugin curates
// anthropic / openai / openai-codex / xai / google via suppressBuiltInModel, so
// models.list is already the curated set. All UI-side freshness/allowlist
// "stopgaps" were removed deliberately: the picker must show EXACTLY what the
// runtime returns, so a curation gap is visible instead of masked. isModelFresh
// stays as a no-op (empty rules) so existing call sites don't need touching.
//
// OpenRouter is not yet gateway-curated; when it is, curate it in easy-models
// too rather than reintroducing a UI allowlist here.
const FRESHNESS_RULES: { provider: RegExp; rules: [RegExp, boolean][] }[] = [];

export function isModelFresh(m: { id: string; provider: string }): boolean {
  for (const { provider, rules } of FRESHNESS_RULES) {
    if (!provider.test(m.provider)) continue;
    for (const [re, keep] of rules) {
      if (re.test(m.id)) return keep;
    }
  }
  return true;
}

export function sortModels(models: ModelChoice[]): ModelChoice[] {
  return [...models].sort((a, b) => {
    const tierDiff = modelTier(b) - modelTier(a);
    if (tierDiff !== 0) return tierDiff;
    // Within a tier, order by catalogue release date (newest first) -- the same
    // canonical sorter the chat popover uses (compareModelsByRelease reads the
    // `releasedAt` that travels over the wire). The previous id-parsing
    // tie-break (modelVersion) returned 0 for single-segment versions like
    // `claude-opus-5`, sinking the newest Opus below `claude-opus-4-8` (408).
    const relDiff = compareModelsByRelease(a, b);
    if (relDiff !== 0) return relDiff;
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
  excludeNonChat = true,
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
  /** This is the CHAT / agent-model picker (routing, cron, voice). It excludes
   *  image/translate/judgement specialists (capabilities.chat === "unsupported")
   *  by default; pass false only for a context that should list them. */
  excludeNonChat?: boolean;
  onClose: () => void;
}) {
  const [search, setSearch] = useState("");
  const [providerFilter, setProviderFilter] = useState<string | null>(null);
  // Row whose full information modal is open (Info button on each row).
  const [infoModel, setInfoModel] = useState<ModelChoice | null>(null);
  // Availability windows expire by read-side derivation with no runtime event,
  // so one timer on the nearest deadline re-derives rather than showing a
  // lapsed cooldown indefinitely (this modal can stay open a long time).
  // Account-level truth for the group headers. Same source the main header
  // dropdown reads, so the two surfaces cannot disagree about "off".
  const { data: providerAccounts } = useProviderAccounts();
  const [, setAvailabilityTick] = useState(0);
  useEffect(() => {
    const deadline = nearestAvailabilityDeadline(
      models.map((m) => m.availability),
      Date.now(),
    );
    if (deadline === null) return;
    const timer = window.setTimeout(
      () => setAvailabilityTick((t) => t + 1),
      Math.max(250, deadline - Date.now() + 50),
    );
    return () => window.clearTimeout(timer);
  });
  // Capability filter switches. Each active key requires the model to carry
  // that EXPLICIT grade (agentic/coding/vision/tools native); usage filters
  // OR together within the usage group. Uncurated rows (no grades) only match
  // when no capability filter is active -- filters select facts, not guesses.
  const [capabilityFilters, setCapabilityFilters] = useState<Set<string>>(new Set());
  const [usageFilters, setUsageFilters] = useState<Set<string>>(new Set());
  const searchRef = useRef<HTMLInputElement>(null);
  const toggleSetEntry = (set: Set<string>, key: string): Set<string> => {
    const next = new Set(set);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    return next;
  };

  const matchesCapabilityFilters = (m: ModelChoice): boolean => {
    for (const key of capabilityFilters) {
      if (key === "subscription" && !isSubscriptionServed(m.provider, providerRow(providerMetaMap, m.provider)?.type)) return false;
      if (key === "agentic" && m.capabilities?.agentic !== "native") return false;
      if (key === "coding" && m.capabilities?.coding !== "native") return false;
      if (key === "vision" && m.capabilities?.vision !== "native" && !(m.input ?? []).includes("image")) return false;
      if (key === "tools" && m.capabilities?.["tool-use"] !== "native") return false;
      if (key === "translate" && m.capabilities?.translate !== "native") return false;
      if (key === "image" && m.capabilities?.image !== "native") return false;
      if (key === "judgement" && m.capabilities?.judgement !== "native") return false;
      if (key === "reasoning" && m.reasoning !== true) return false;
      if (key === "recommended" && m.recommended !== true) return false;
    }
    if (usageFilters.size > 0 && !(m.tokenUsage && usageFilters.has(m.tokenUsage))) return false;
    return true;
  };

  // Build a map from provider name -> meta for quick lookup
  const providerMetaMap = useMemo(
    // Was last-wins, which let a typeless env row overwrite a Max OAuth profile
    // and render a subscription as non-subscription (#524).
    () => collapseProviderRows<ProviderMeta>(connectedProviders),
    [connectedProviders],
  );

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
    return groupModelsByFamily(models.filter(isModelFresh)).map((g) => g.family.label);
  }, [models]);

  // Filtered models (provider filter + search only). No client-side curation --
  // the runtime is the sole curator.
  const filtered = useMemo(() => {
    let list = models.filter(isModelFresh);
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
    if (excludeNonChat) {
      // Chat/agent picker -- drop image/translate specialists
      // (capabilities.chat === "unsupported") so they never appear here.
      list = list.filter((m) => m.capabilities?.chat !== "unsupported");
    }
    if (capabilityFilters.size > 0 || usageFilters.size > 0) {
      list = list.filter(matchesCapabilityFilters);
    }
    return list;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- matchesCapabilityFilters reads only the filter sets + providerMetaMap below
  }, [models, search, providerFilter, capabilityFilters, usageFilters, providerMetaMap, excludeNonChat]);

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
  const activeTokenizerFamily = activeModel?.tokenizerFamily ?? activeModel?.provider;
  // Armed cross-family row: the first click warns, the second commits.
  const [armedCrossFamilyId, setArmedCrossFamilyId] = useState<string | null>(null);

  // Group filtered models into families via the shared open-fallback grouping
  // (same module the chat popover uses), sorted within each group. When a
  // current-session size is known, sink "too small" models below the fitting
  // ones so the user sees viable options first.
  const grouped = useMemo(() => {
    return groupModelsByFamily(filtered).map(({ family, models: famModels }) => {
      // Ollama (catalogue-driven, no curated tier) sorts by largest context
      // then highest model number; curated providers use the tier heuristic.
      const tierSorted =
        family.id === "ollama" ? [...famModels].sort(compareOllamaModels) : sortModels(famModels);
      if (currentSessionTokens === undefined || currentSessionTokens <= 0) {
        return { family, models: tierSorted };
      }
      const fits: ModelChoice[] = [];
      const tooSmall: ModelChoice[] = [];
      for (const m of tierSorted) {
        if (
          getModelFitStatus(m, currentSessionTokens, sourceContextWindow, activeTokenizerFamily) ===
          "too-small"
        )
          tooSmall.push(m);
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
      <div className="shrink-0 h-16 border-b border-border bg-card/80 backdrop-blur-md flex items-center gap-2 sm:gap-3 px-3 sm:px-6">
        <div className="flex items-center gap-2 shrink-0">
          <span className="inline-flex w-7 h-7 rounded-full bg-brand-icon/12 items-center justify-center">
            <Brain className="w-4 h-4 text-brand-icon" strokeWidth={2.25} />
          </span>
          <span className="hidden sm:inline text-[15px] font-bold text-foreground">Select Model</span>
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
        <div className="shrink-0 border-b border-border bg-muted/40 px-3 sm:px-6 py-2 text-[12px] text-muted-foreground">
          This thread holds about{" "}
          <span className="font-semibold text-foreground">
            {formatContextWindow(currentSessionTokens)}
          </span>{" "}
          tokens — models with a smaller context window are disabled.
        </div>
      )}

      {/* Provider filter chips */}
      {allProviders.length > 1 && (
        <div className="shrink-0 border-b border-border bg-card/50 px-3 sm:px-6 py-3 flex items-center gap-2 overflow-x-auto">
          <button
            type="button"
            onClick={() => setProviderFilter(null)}
            className={`px-3.5 py-1.5 rounded-full text-xs font-semibold transition-all shrink-0 border ${
              !providerFilter
                ? "bg-primary text-primary-foreground shadow-sm border-transparent"
                : "text-muted-foreground hover:text-brand-icon hover:bg-brand-icon/8 border-border"
            }`}
          >
            All
          </button>
          {allProviders.map((displayName) => (
            <button
              key={displayName}
              type="button"
              onClick={() => setProviderFilter(providerFilter === displayName ? null : displayName)}
              className={`px-3.5 py-1.5 rounded-full text-xs font-semibold transition-all shrink-0 border ${
                providerFilter === displayName
                  ? "bg-primary text-primary-foreground shadow-sm border-transparent"
                  : "text-muted-foreground hover:text-brand-icon hover:bg-brand-icon/8 border-border"
              }`}
            >
              {displayName}
            </button>
          ))}
        </div>
      )}

      {/* Capability / usage filter switches. These select on the EXPLICIT
          curated grades (an "Agentic" filter shows only models graded
          agentic:native -- never guessed), so the filter row is a working
          tool, not decoration. Usage chips OR together; capability chips AND.
          Same band treatment as the provider row above (border + backdrop +
          symmetric py-3) so the two chip rows read as two comfortable
          toolbars instead of one cramped block. */}
      <div className="shrink-0 border-b border-border bg-card/50 px-3 sm:px-6 py-3 flex items-center gap-2 overflow-x-auto scrollbar-none">
        {/* Same chip geometry as the provider row above, and a border in BOTH
            states (transparent when active) so toggling never shifts layout. */}
        {(
          [
            { key: "subscription", label: "Subscription" },
            { key: "agentic", label: "Agentic" },
            { key: "recommended", label: "Recommended" },
            { key: "reasoning", label: "Reasoning" },
            { key: "tools", label: "Tools" },
            { key: "coding", label: "Coding" },
            { key: "vision", label: "Vision" },
            { key: "translate", label: "Translate" },
            { key: "image", label: "Image" },
            { key: "judgement", label: "Judgement" },
          ] as const
        )
          .filter(
            (f) => !excludeNonChat || (f.key !== "image" && f.key !== "translate" && f.key !== "judgement"),
          )
          .map((f) => (
          <button
            key={f.key}
            type="button"
            onClick={() => setCapabilityFilters((prev) => toggleSetEntry(prev, f.key))}
            className={`px-3.5 py-1.5 rounded-full text-xs font-semibold transition-all shrink-0 border ${
              capabilityFilters.has(f.key)
                ? "bg-primary text-primary-foreground shadow-sm border-transparent"
                : "text-muted-foreground hover:text-brand-icon hover:bg-brand-icon/8 border-border"
            }`}
          >
            {f.label}
          </button>
        ))}
        <span className="w-px h-4 bg-border shrink-0 mx-1" />
        {(
          [
            { key: "low", label: "Low usage" },
            { key: "average", label: "Average usage" },
            { key: "high", label: "High usage" },
          ] as const
        ).map((f) => (
          <button
            key={f.key}
            type="button"
            onClick={() => setUsageFilters((prev) => toggleSetEntry(prev, f.key))}
            className={`px-3.5 py-1.5 rounded-full text-xs font-semibold transition-all shrink-0 border ${
              usageFilters.has(f.key)
                ? "bg-primary text-primary-foreground shadow-sm border-transparent"
                : "text-muted-foreground hover:text-brand-icon hover:bg-brand-icon/8 border-border"
            }`}
          >
            {f.label}
          </button>
        ))}
        {(capabilityFilters.size > 0 || usageFilters.size > 0) && (
          <button
            type="button"
            onClick={() => {
              setCapabilityFilters(new Set());
              setUsageFilters(new Set());
            }}
            className="px-3.5 py-1.5 rounded-full text-xs font-medium text-muted-foreground hover:text-foreground transition-colors shrink-0 border border-transparent"
          >
            Clear
          </button>
        )}
      </div>

      {/* Model columns -- one per provider family, scroll horizontally.
          When the columns overflow the viewport, floating left/right arrows
          page the scroll one column at a time. */}
      <div className="relative flex-1 min-h-0">
        <div className="h-full overflow-y-auto px-3 sm:px-6 py-4 sm:py-6">
        {filtered.length === 0 ? (
          <div className="text-sm text-muted-foreground text-center py-12">
            No models match your search.
          </div>
        ) : (
          /* Each provider is a full-width SECTION stacked top-to-bottom; its
             models flow left-to-right in a responsive grid (1 card per row on
             phone → up to 4 on wide screens). No ragged provider columns, no
             cut-off — natural reading order at every width. */
          <div className="space-y-7">
            {grouped.map(({ family, models: providerModels }) => {
              // Find meta from any raw provider in this group
              const firstProvider = providerModels[0]?.provider;
              const meta = providerRow(providerMetaMap, firstProvider);
              // "Off" for the whole group means exactly what the operator
              // said: all accounts are off. The family's raw provider ids come
              // from the models in it, so an aliased family (google/gemini)
              // matches on any of them.
              const familyProviderIds = new Set(providerModels.map((entry) => entry.provider.toLowerCase()));
              const familyOperatorOff = allAccountsOperatorDisabled(
                providerAccounts,
                (provider) => familyProviderIds.has(provider.toLowerCase()),
                Date.now(),
              );
              return (
                <section key={family.id} className="min-w-0">
                  {/*
                   * Provider header — pulled into its own rounded card
                   * with the brand-icon halo so each provider column
                   * reads as a coherent unit, not a header floating
                   * over a blank list.
                   */}
                  <div className="flex items-center gap-3 mb-4 px-3 py-3 rounded-xl border border-border bg-card shadow-[0_2px_12px_-4px_hsl(var(--brand-icon)/0.10)]">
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
                      <div className="flex items-center gap-1.5 min-w-0">
                        <h3 className="text-[15px] font-bold text-foreground leading-tight truncate">
                          {family.label}
                        </h3>
                        {/* Every account of this provider is switched off by
                            the operator, so the group says so once instead of
                            leaving the reader to infer it from five identical
                            row chips. Same derivation the header dropdown uses
                            to hide such a provider from the glance, and the
                            same tone map the rows use -- a group header that
                            disagreed with its own rows would be the chain
                            banner's bug in another shape. */}
                        {familyOperatorOff && (
                          <span
                            title="You turned every account of this provider off. Turn them back on in Settings → Providers."
                            className={`shrink-0 text-[10px] font-semibold px-2 py-0.5 rounded-md ${availabilityToneClasses("intent")}`}
                          >
                            Off
                          </span>
                        )}
                      </div>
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
                  {/* Models flow left-to-right, wrapping by viewport width. */}
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4 gap-2.5">
                    {providerModels.map((m) => {
                      const qualifiedId = `${m.provider}/${m.id}`;
                      const selected =
                        currentModel === qualifiedId ||
                        currentModel === m.id;
                      const recommendation = getRecommendation(m);
                      const fit = getModelFitStatus(
                        m,
                        currentSessionTokens,
                        sourceContextWindow,
                        activeTokenizerFamily,
                      );
                      // Never blocked: we cannot size-check across families,
                      // so the row stays live and asks for a confirmation.
                      const crossFamily = fit === "cross-family" && !selected;
                      const armed = crossFamily && armedCrossFamilyId === qualifiedId;
                      // Never disable the currently-active model: if the
                      // thread grew past its window after selection, the user
                      // still needs the row clickable to switch away or clear.
                      const tooSmall = fit === "too-small" && !selected;
                      const effectiveTokens =
                        currentSessionTokens && sourceContextWindow
                          ? Math.min(currentSessionTokens, sourceContextWindow)
                          : currentSessionTokens;
                      // A "Compaction Needed" row keeps its "+" column live as
                      // a CTA when the caller wires a compact handler: clicking
                      // it closes the picker and asks the caller to open the
                      // confirm dialog. Without a handler the column is
                      // disabled/greyed (cron config and other screens).
                      const showCompactCta = tooSmall && !!onCompactRequest;
                      // Specialists that cannot serve a chat/agent run at all
                      // (image generators, Live-API models). Selectable rows
                      // here feed chat sessions and routing chains, so the
                      // "+" column is disabled -- row click (info) still works.
                      const notChat = m.capabilities?.chat === "unsupported";
                      const subscription = isSubscriptionServed(m.provider, providerRow(providerMetaMap, m.provider)?.type);
                      const meta = m;
                      // Ruling 23: this picker NAMES an off state but never
                      // enforces it. It configures routing chains and admin
                      // choices, where picking a model whose accounts are
                      // currently off is legitimate (turning them back on, or
                      // configuring ahead of time) -- so `unusable` is
                      // deliberately not consulted here. The chat composer
                      // picker, which starts a run right now, is the surface
                      // that blocks.
                      const avail = availabilityPresentation(m.availability, Date.now());
                      // Something is standing in the way NOW (off, ignored or
                      // cooling). The provider intent-off flag alone does not
                      // count -- that model still serves, and greying it would
                      // claim otherwise.
                      const unavailable = !!avail?.chip;
                      return (
                        <div key={m.id} className="relative group h-full">
                          {/* The WHOLE card selects the model (click = pick,
                              click-again = clear) — the pattern every picker
                              uses. Browsing detail moved to a dedicated ⓘ button
                              so the two never fight. notChat / tooSmall guards
                              keep unselectable rows inert; a Compaction-Needed
                              row fires the compact CTA instead. */}
                          <button
                            type="button"
                            disabled={notChat || (tooSmall && !showCompactCta)}
                            onClick={() => {
                              if (notChat) return;
                              if (showCompactCta) {
                                onClose();
                                onCompactRequest?.();
                                return;
                              }
                              if (tooSmall) return;
                              // Cross-family: warn once, then honour the choice.
                              // Never refuse -- only the provider knows whether
                              // the thread fits, and compaction handles it if not.
                              if (crossFamily && !armed) {
                                setArmedCrossFamilyId(qualifiedId);
                                return;
                              }
                              if (selected && onClear) onClear();
                              else onSelect(qualifiedId);
                            }}
                            title={
                              notChat
                                ? `${displayModelName(m)} is a specialist (image, translate or judgement) — it cannot run chats or agents, so it can't be selected here.`
                                : crossFamily
                                  ? `${displayModelName(m)} counts tokens differently from your current model, so this thread's size can't be checked in advance — it may need compacting on the next turn.${armed ? " Click again to switch." : " Click to continue."}`
                                  : tooSmall && effectiveTokens
                                  ? `Compaction needed: this thread is ~${formatContextWindow(effectiveTokens)}; ${displayModelName(m)}'s window is ${formatContextWindow(m.contextWindow)}.${showCompactCta ? " Click to compact this thread." : ""}`
                                  : selected
                                    ? onClear
                                      ? "Currently selected — click to clear"
                                      : "Currently selected"
                                    : `Use ${displayModelName(m)}`
                            }
                            aria-label={selected && !tooSmall ? `Clear ${displayModelName(m)}` : `Use ${displayModelName(m)}`}
                            aria-pressed={selected}
                            className={`w-full h-full text-left rounded-xl border px-3.5 py-3 transition-all ${
                              showCompactCta
                                ? "border-destructive/30 hover:bg-destructive/5 cursor-pointer"
                                : tooSmall
                                  ? "opacity-50 border-transparent cursor-not-allowed"
                                  : notChat
                                    ? "opacity-60 border-border/60 cursor-not-allowed"
                                    : selected
                                      ? "border-2 border-brand-icon bg-brand-icon/10 shadow-[0_4px_18px_-6px_hsl(var(--brand-icon)/0.35)] cursor-pointer"
                                      : unavailable
                                        // Greyed but fully selectable: this
                                        // picker configures chains and admin
                                        // choices, where choosing a currently
                                        // -off model is legitimate. The grey
                                        // says "not serving right now", the
                                        // chips say why, and neither blocks.
                                        ? `border-border/40 hover:border-brand-icon/40 hover:shadow-sm cursor-pointer ${UNAVAILABLE_CONFIG_ROW_CLASSES}`
                                        : "border-border/60 hover:border-brand-icon/40 hover:bg-muted hover:shadow-sm cursor-pointer"
                            }`}
                          >
                            <div className="flex items-start gap-3">
                              <div className="flex-1 min-w-0">
                                <div className="flex items-center gap-1.5 flex-wrap pr-7">
                                  {selected && !tooSmall && (
                                    <Check className="w-4 h-4 text-brand-icon shrink-0" strokeWidth={3} aria-label="selected" />
                                  )}
                                  <span className={`text-[14px] truncate ${selected && !tooSmall ? "font-bold text-brand-icon" : unavailable ? "font-semibold" : "font-semibold text-foreground"}`}>
                                    {displayModelName(m)}
                                  </span>
                                  {/* Bare triangle only for UNCURATED rows (no
                                      agentic grade) the gateway flags non-reasoning. */}
                                  {m.reasoning === false && m.capabilities?.agentic === undefined && (
                                    <span title={NON_REASONING_AGENTIC_WARNING} className="inline-flex shrink-0">
                                      <AlertTriangle className="w-3.5 h-3.5 text-amber-500" aria-label="no reasoning mode -- weak for agentic use" strokeWidth={2} />
                                    </span>
                                  )}
                                  {[avail?.chip].map((chip, chipIdx) =>
                                    chip ? (
                                      <span
                                        key={chipIdx}
                                        title={chip.title}
                                        className={`text-[10px] font-semibold px-2 py-0.5 rounded-md shrink-0 ${availabilityToneClasses(chip.tone)}`}
                                      >
                                        {chip.text}
                                      </span>
                                    ) : null,
                                  )}
                                  {recommendation && (
                                    <span
                                      className={`text-[10px] font-semibold px-2 py-0.5 rounded-md shrink-0 ${recommendation.className}`}
                                      title={recommendation.tooltip}
                                    >
                                      {recommendation.label}
                                    </span>
                                  )}
                                  <ModelCapabilityBadges
                                    capabilities={m.capabilities}
                                    tokenUsage={m.tokenUsage}
                                    subscription={subscription}
                                    onBadgeClick={() => setInfoModel(m)}
                                  />
                                </div>
                                <div className="flex items-center gap-2 mt-1">
                                  {/* Quiet meta: context window + release date.
                                      Raw id lives in the info (ⓘ) panel. */}
                                  <span
                                    className={`text-[11px] shrink-0 font-medium ${
                                      tooSmall ? "text-destructive" : "text-muted-foreground/70"
                                    }`}
                                    title={m.contextWindow ? `Context window: ${m.contextWindow.toLocaleString()} tokens` : "Context window unknown"}
                                  >
                                    {formatContextWindow(m.contextWindow)} ctx
                                  </span>
                                  {meta?.releasedAt && (
                                    <>
                                      <span className="text-muted-foreground/30">·</span>
                                      <span className="text-[11px] text-muted-foreground/60 shrink-0" title={`Released ${formatReleaseDate(meta.releasedAt, "long")}`}>
                                        {formatReleaseDate(meta.releasedAt, "short")}
                                      </span>
                                    </>
                                  )}
                                  {tooSmall && (
                                    <span className="text-[10px] font-semibold text-destructive shrink-0">
                                      Compaction Needed
                                    </span>
                                  )}
                                </div>
                              </div>
                            </div>
                          </button>
                          {/* Info button — top-right corner; reveals on hover
                              (desktop) and stays tappable on touch. Sibling of
                              the select button (never nested) so it can stop
                              propagation and open details without selecting. */}
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setInfoModel(m);
                            }}
                            title={`${displayModelName(m)} — details`}
                            aria-label={`${displayModelName(m)} details`}
                            className="absolute top-2 right-2 z-10 flex h-6 w-6 items-center justify-center rounded-full text-muted-foreground/50 opacity-0 transition-all hover:bg-muted hover:text-brand-icon focus-visible:opacity-100 group-hover:opacity-100 max-sm:opacity-100"
                          >
                            <Info className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      );
                    })}
                  </div>
                </section>
              );
            })}
          </div>
        )}
        </div>
      </div>
      {infoModel && (
        <ModelInfoModal
          model={infoModel}
          subscription={isSubscriptionServed(infoModel.provider, providerRow(providerMetaMap, infoModel.provider)?.type)}
          onClose={() => setInfoModel(null)}
        />
      )}
    </div>,
    document.body,
  );
}
