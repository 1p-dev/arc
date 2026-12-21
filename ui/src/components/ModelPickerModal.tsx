/* eslint-disable react-refresh/only-export-components */
import { useState, useEffect, useMemo, useRef } from "react";
import { createPortal } from "react-dom";
import { Link, useInRouterContext } from "react-router-dom";
import { X, Search, Check, Brain, Shield, Globe, Key, AlertTriangle, Info, ChevronRight } from "lucide-react";
import type { ModelChoice, ProviderMeta } from "@/monitors/hooks";
import { groupModelsByFamily, isCataloguedModel, splitUnclassified, UNCLASSIFIED_MODELS, resolveModelFamily, resolveProviderFamily, displayModelName, compareOllamaModels, compareModelsByRelease, isSubscriptionServed, collapseProviderRows, providerRow, formatReleaseDate, NON_REASONING_AGENTIC_WARNING } from "@/components/modelProviders";
import { useOperatorProviderOrder } from "@/hooks/useOperatorProviderOrder";
import { AccountKindLabel } from "@/components/AccountKindLabel";
import { accountKindFor, sharedAccountKind } from "@/lib/providerAccountKind";
import { ModelCapabilityBadges } from "@/components/ModelCapabilityBadges";
import { ModelInfoModal } from "@/components/ModelInfoModal";
import { ProviderLogo } from "@/components/ProviderLogo";
import { modelNotRoutablePresentation } from "@/lib/notRoutable";
import { modelServedByPresentation } from "@/lib/modelServedBy";
import { modelUpstreamTag } from "@/lib/modelUpstream";
import { useProviderAccounts } from "@/gateway/jobsApi";
import { allAccountsOperatorDisabled } from "@/gateway/providerAccounts";
import {
  availabilityToneClasses,
  isModelNotUsedInArc,
  isModelSwitchedOff,
  modelAvailabilityPresentation,
  nearestModelAvailabilityDeadline,
  UNAVAILABLE_CONFIG_ROW_CLASSES,
} from "@/lib/modelAvailability";

// ---------------------------------------------------------------------------
// Provider fallback icon tint (display names & logos live in modelProviders.ts
// and providerLogos.ts — Slice 6D removes the duplicate PROVIDER_DISPLAY map)
// ---------------------------------------------------------------------------

function providerColor(provider: string): string {
  const familyId = resolveProviderFamily(provider).id;
  if (familyId === "anthropic" || familyId === "mistral") {
    return "bg-[hsl(var(--status-warn)/0.12)] text-[hsl(var(--status-warn))]";
  }
  if (familyId === "openai" || familyId === "openai-codex") {
    return "bg-[hsl(var(--status-done)/0.12)] text-[hsl(var(--status-done))]";
  }
  if (familyId === "google" || familyId === "google-antigravity") {
    return "bg-blue-500/10 text-blue-600";
  }
  if (familyId === "ollama") {
    return "bg-[hsl(var(--status-running)/0.12)] text-[hsl(var(--status-running))]";
  }
  return "bg-muted text-muted-foreground";
}

function credTypeBadge(meta: ProviderMeta): string {
  if (meta.source === "env") return "Env var";
  if (meta.accountKind === "subscription") return "Subscription";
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
 * once left this badge stuck on an old flagship after its successor became the
 * recommended default: the catalogue is the sole source of the default pick.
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
 * model's window). On a long session in a 1M window this cumulative figure can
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
  // make one. A provider can change tokeniser between two of its own models
  // (Anthropic has), and the same thread then measures much larger on the
  // newer side; a thread sized on one side would be flagged "too small" for a
  // model that would hold it comfortably.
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
// Model sorting
// ---------------------------------------------------------------------------

/**
 * Newest release first, by the catalogue's `releasedAt`: the same comparator
 * the chat popover uses, so the two pickers order a family identically. The
 * id is never read, because which model is newer is a catalogue fact.
 */
export function sortModels(models: ModelChoice[]): ModelChoice[] {
  return [...models].sort(compareModelsByRelease);
}

// ---------------------------------------------------------------------------
// Model freshness filter -- hide outdated models per provider
// ---------------------------------------------------------------------------

// Curation now lives at the RUNTIME, not here. The player-one-models plugin curates
// anthropic / openai / openai-codex / xai / google via suppressBuiltInModel, so
// models.list is already the curated set. All UI-side freshness/allowlist
// "stopgaps" were removed deliberately: the picker must show EXACTLY what the
// runtime returns, so a curation gap is visible instead of masked. isModelFresh
// stays as a no-op (empty rules) so existing call sites don't need touching.
//
// OpenRouter is not yet gateway-curated; when it is, curate it in player-one-models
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
  // Groups whose "More models" fold the operator opened, in memory only (group ids are not stable).
  const [openMore, setOpenMore] = useState<ReadonlySet<string>>(() => new Set());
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
    const deadline = nearestModelAvailabilityDeadline(models, Date.now());
    if (deadline === null) return;
    const timer = window.setTimeout(
      () => setAvailabilityTick((t) => t + 1),
      Math.max(250, deadline - Date.now() + 50),
    );
    return () => window.clearTimeout(timer);
  });
  // Capability filter switches. Each active key requires the model to carry
  // that EXPLICIT grade (agentic/coding/vision/tools native). Uncurated rows
  // (no grades) only match when no capability filter is active -- filters
  // select facts, not guesses.
  const [capabilityFilters, setCapabilityFilters] = useState<Set<string>>(new Set());
  const searchRef = useRef<HTMLInputElement>(null);
  const toggleSetEntry = (set: Set<string>, key: string): Set<string> => {
    const next = new Set(set);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    return next;
  };

  const matchesCapabilityFilters = (m: ModelChoice): boolean => {
    for (const key of capabilityFilters) {
      if (key === "subscription") {
        const servedBilling = m.servedBy?.billing;
        const isSub = servedBilling
          ? servedBilling === "in_your_plan" || servedBilling === "plan_can_cost_extra"
          : isSubscriptionServed(providerRow(providerMetaMap, m.provider));
        if (!isSub) return false;
      }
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
    return true;
  };

  // Build a map from provider name -> meta for quick lookup
  const providerMetaMap = useMemo(
    // Was last-wins, which let a typeless env row overwrite a Max OAuth profile
    // and render a subscription as non-subscription (#524).
    () => collapseProviderRows<ProviderMeta>(connectedProviders),
    [connectedProviders],
  );
  // Provider groups follow the operator's provider order, with a subscription
  // above a per-token key the order leaves level (canon/provider-preference).
  const providerOrder = useOperatorProviderOrder();
  const ranking = useMemo(
    () => ({
      providerOrder,
      isSubscriptionProvider: (provider: string) => isSubscriptionServed(providerRow(providerMetaMap, provider)),
    }),
    [providerOrder, providerMetaMap],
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

  // The filter chips, one per group. Built from the same shared grouping the
  // columns use (and the chat popover uses), in family order, so chips and
  // columns line up and the two pickers label providers identically. A chip is
  // keyed on its group's id, never its label: a router's "Antigravity" group
  // and Arc's own direct Antigravity provider are different accounts.
  const routerLabelOf = useMemo(
    () => (provider: string) => providerRow(providerMetaMap, provider)?.customName,
    [providerMetaMap],
  );
  const inRouter = useInRouterContext();
  const visibleModels = useMemo(() => models.filter((m) => isModelFresh(m) && !isModelNotUsedInArc(m)), [models]);
  const allProviders = useMemo(() => {
    return groupModelsByFamily(visibleModels, ranking, { routerLabelOf }).map((g) => g.family);
  }, [visibleModels, ranking, routerLabelOf]);
  const activeFilter = providerFilter && allProviders.some((f) => f.id === providerFilter) ? providerFilter : null;

  // Filtered models (provider filter + search only). No client-side curation --
  // the runtime is the sole curator.
  const filtered = useMemo(() => {
    let list = visibleModels;
    if (activeFilter) {
      list = list.filter((m) => resolveModelFamily(m, { routerLabelOf }).id === activeFilter);
    }
    if (search.trim()) {
      const q = search.toLowerCase();
      list = list.filter((m) => {
        const fam = resolveModelFamily(m, { routerLabelOf });
        return (
          displayModelName(m).toLowerCase().includes(q) ||
          m.name.toLowerCase().includes(q) ||
          m.id.toLowerCase().includes(q) ||
          m.provider.toLowerCase().includes(q) ||
          Boolean(m.servedBy?.label?.toLowerCase().includes(q)) ||
          fam.label.toLowerCase().includes(q) ||
          Boolean(fam.router?.label.toLowerCase().includes(q))
        );
      });
    }
    if (excludeNonChat) {
      // Chat/agent picker -- drop image/translate specialists
      // (capabilities.chat === "unsupported") so they never appear here.
      list = list.filter((m) => m.capabilities?.chat !== "unsupported");
    }
    if (capabilityFilters.size > 0) {
      list = list.filter(matchesCapabilityFilters);
    }
    return list;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- matchesCapabilityFilters reads only the filter sets + providerMetaMap below
  }, [visibleModels, search, activeFilter, capabilityFilters, providerMetaMap, excludeNonChat, routerLabelOf]);
  const allOffInArc =
    !search.trim() &&
    !activeFilter &&
    capabilityFilters.size === 0 &&
    models.length > 0 &&
    visibleModels.length === 0 &&
    models.every((m) => isModelNotUsedInArc(m));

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
    const groups = groupModelsByFamily(filtered, ranking, { routerLabelOf }).filter(
      ({ family }) => !activeFilter || family.id === activeFilter,
    );
    return groups.map(({ family, models: famModels }) => {
      // Ollama sorts by largest context window first; every other family by
      // release date, newest first.
      const sorted =
        family.id === "ollama" ? [...famModels].sort(compareOllamaModels) : sortModels(famModels);
      if (currentSessionTokens === undefined || currentSessionTokens <= 0) {
        return { family, models: sorted };
      }
      const fits: ModelChoice[] = [];
      const tooSmall: ModelChoice[] = [];
      for (const m of sorted) {
        if (
          getModelFitStatus(m, currentSessionTokens, sourceContextWindow, activeTokenizerFamily) ===
          "too-small"
        )
          tooSmall.push(m);
        else fits.push(m);
      }
      return { family, models: [...fits, ...tooSmall] };
    });
  }, [filtered, currentSessionTokens, sourceContextWindow, ranking, activeFilter, routerLabelOf]);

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
              !activeFilter
                ? "bg-primary text-primary-foreground shadow-sm border-transparent"
                : "text-muted-foreground hover:text-brand-icon hover:bg-brand-icon/8 border-border"
            }`}
          >
            All
          </button>
          {allProviders.map((family) => (
            <button
              key={family.id}
              type="button"
              data-provider-filter={family.id}
              title={family.router ? `${family.label} via ${family.router.label}` : undefined}
              onClick={() => setProviderFilter(activeFilter === family.id ? null : family.id)}
              className={`px-3.5 py-1.5 rounded-full text-xs font-semibold transition-all shrink-0 border ${
                activeFilter === family.id
                  ? "bg-primary text-primary-foreground shadow-sm border-transparent"
                  : "text-muted-foreground hover:text-brand-icon hover:bg-brand-icon/8 border-border"
              }`}
            >
              {family.label}
              {family.router && <span className="font-medium opacity-70"> · {family.router.label}</span>}
            </button>
          ))}
        </div>
      )}

      {/* Capability filter switches. These select on the EXPLICIT curated
          grades (an "Agentic" filter shows only models graded agentic:native
          -- never guessed), so the filter row is a working tool, not
          decoration. Capability chips AND together.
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
            { key: "judgement", label: "Decision" },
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
        {capabilityFilters.size > 0 && (
          <button
            type="button"
            onClick={() => setCapabilityFilters(new Set())}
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
          allOffInArc ? (
            <div className="flex flex-col items-center justify-center gap-3 py-12 text-center" data-empty-all-off-in-arc>
              <p className="text-sm text-muted-foreground">No models you can pick: every account is off in Arc</p>
              {inRouter ? (
                <Link
                  to="/admin/accounts"
                  onClick={onClose}
                  className="inline-flex items-center rounded-md border border-border bg-card px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-accent"
                >
                  Open Accounts
                </Link>
              ) : (
                <a
                  href="/admin/accounts"
                  onClick={onClose}
                  className="inline-flex items-center rounded-md border border-border bg-card px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-accent"
                >
                  Open Accounts
                </a>
              )}
            </div>
          ) : (
            <div className="text-sm text-muted-foreground text-center py-12">
              No models match your search.
            </div>
          )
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
              // The kind of account the group's providers share ("API",
              // "Subscription" or "Included"), read off the same rows the
              // group order ranks by; none where they differ.
              const familyAccountKind =
                sharedAccountKind(
                  [...new Set(providerModels.map((entry) => entry.provider))].map((provider) =>
                    accountKindFor(providerRow(providerMetaMap, provider)),
                  ),
                );
              const familyProviderList = [...new Set(providerModels.map((entry) => entry.provider))];
              const familyOffInArc =
                !familyOperatorOff &&
                familyProviderList.length > 0 &&
                familyProviderList.every((provider) => providerRow(providerMetaMap, provider)?.uses?.arc?.allowed === false) &&
                !providerModels.some((entry) => !isModelSwitchedOff(entry) && Boolean(entry.servedBy));
              // Catalogue models first; the ones it does not know behind a "More models" fold, muted (Frank, 30 Nov).
              // A model in use is never folded, and a search opens every fold so no match is hidden.
              const { main: mainModels, folded: foldedModels } = splitUnclassified(
                providerModels,
                (m) => currentModel === `${m.provider}/${m.id}` || currentModel === m.id,
              );
              // A search opens every fold and hides its toggle, which could change nothing while it lasts.
              const searching = search.trim() !== "";
              const foldOpen = searching || openMore.has(family.id);
              const foldId = `more-models-${family.id}`;
              const renderCard = (m: ModelChoice) => {
                  const qualifiedId = `${m.provider}/${m.id}`;
                  const selected =
                    currentModel === qualifiedId ||
                    currentModel === m.id;
                  const recommendation = getRecommendation(m);
                  const upstreamTag = modelUpstreamTag(m);
                  const spokenMarks = upstreamTag ? `, ${upstreamTag.label}` : "";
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
                  const accountKind = accountKindFor(providerRow(providerMetaMap, m.provider));
                  const served = modelServedByPresentation(m);
                  const cardAccountKind =
                    served?.kind === "served"
                      ? served.billing === "pay_per_use"
                        ? "api"
                        : served.billing === "in_your_plan" || served.billing === "plan_can_cost_extra"
                          ? "subscription"
                          : served.billing === "included"
                            ? "included"
                            : accountKind
                      : accountKind;
                  const meta = m;
                  // Ruling 23: this picker NAMES an off or refused state
                  // without blocking admin chain configuration, where picking
                  // a model whose accounts are currently off is legitimate
                  // (turning them back on, or configuring ahead of time).
                  const avail = modelAvailabilityPresentation(m, Date.now());
                  const switchedOff = isModelSwitchedOff(m);
                  // Something is standing in the way NOW (off, ignored,
                  // refused or cooling).
                  const unavailable = !!avail?.chip;
                  // Marked, never blocked: a model kept out of automatic
                  // use still serves when it is picked here.
                  const notRoutable = modelNotRoutablePresentation(m);
                  return (
                    <div
                      key={m.id}
                      data-unclassified={isCataloguedModel(m) ? undefined : true}
                      className={`relative group h-full ${isCataloguedModel(m) ? "" : "opacity-70"}`}
                    >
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
                            ? `${displayModelName(m)} is a specialist (image, translate or decision model) — it cannot run chats or agents, so it can't be selected here.`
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
                        aria-label={`${selected && !tooSmall ? "Clear" : "Use"} ${displayModelName(m)}${spokenMarks}`}
                        aria-pressed={selected}
                        className={`w-full h-full flex flex-col justify-start text-left rounded-xl border px-3.5 py-3 transition-all ${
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
                              {upstreamTag && (
                                <span
                                  title={upstreamTag.title}
                                  className="text-[10px] font-semibold px-2 py-0.5 rounded-md shrink-0 text-muted-foreground shadow-[inset_0_0_0_1px_hsl(var(--input))]"
                                >
                                  {upstreamTag.label}
                                </span>
                              )}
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
                              {notRoutable && (
                                <span
                                  title={notRoutable.title}
                                  className="text-[10px] font-semibold px-2 py-0.5 rounded-md shrink-0 text-muted-foreground shadow-[inset_0_0_0_1px_hsl(var(--input))]"
                                >
                                  {notRoutable.chip}
                                </span>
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
                                accountKind={
                                  served?.kind === "refused" || (familyOffInArc && switchedOff && !m.servedBy)
                                    ? undefined
                                    : cardAccountKind
                                }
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
                            {served?.kind === "served" && (
                              <div data-served-by className="flex items-center gap-1.5 flex-wrap mt-1.5">
                                <span data-served-by-label className="text-[11px] text-muted-foreground truncate">
                                  Account: <span className="font-medium text-foreground/80">{served.label}</span>
                                </span>
                                {served.payPerUseTag && (
                                  <span
                                    data-served-by-billing
                                    title="This account bills per use."
                                    className="text-[10px] font-semibold px-1.5 py-0.5 rounded-md shrink-0 bg-[#fdf3e2] text-[hsl(var(--tone-warning-fg))] dark:bg-[#3a2f1c] dark:text-[#f0b45a]"
                                  >
                                    {served.payPerUseTag}
                                  </span>
                                )}
                              </div>
                            )}
                            {served?.kind === "refused" && (
                              <p data-serving-refusal className="mt-1.5 text-[11px] leading-[1.4] text-muted-foreground">
                                {familyOffInArc ? "Off in Arc. Switch it on in Accounts to use it." : served.message}
                              </p>
                            )}
                            {!served && switchedOff && m.verdict?.explanation && (
                              <p data-switched-off-reason className="mt-1.5 text-[11px] leading-[1.4] text-muted-foreground">
                                {m.verdict.explanation}
                              </p>
                            )}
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
              };
              return (
                <section key={family.id} className="min-w-0" data-model-group={family.id}>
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
                      providerId={family.logoId ?? firstProvider}
                      name={family.label}
                      className="h-10 w-10 rounded-full"
                      fallbackClassName={`rounded-full ${providerColor(family.logoId ?? firstProvider)}`}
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
                          {family.router && <span className="sr-only">{` via ${family.router.label}`}</span>}
                        </h3>
                        <AccountKindLabel kind={familyAccountKind} />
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
                            title="You turned every account of this provider off. Turn them back on in Admin → Accounts."
                            className={`shrink-0 text-[10px] font-semibold px-2 py-0.5 rounded-md ${availabilityToneClasses("intent")}`}
                          >
                            Off
                          </span>
                        )}
                        {familyOffInArc && (
                          <span
                            data-group-off-in-arc
                            title="The placed account for this group is switched off in Arc. Turn it back on in Admin → Accounts."
                            className={`shrink-0 text-[10px] font-semibold px-2 py-0.5 rounded-md ${availabilityToneClasses("intent")}`}
                          >
                            Off in Arc
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-2 mt-0.5">
                        {family.router && (
                          <span aria-hidden className="text-[11px] text-muted-foreground font-semibold" data-router-via>
                            via {family.router.label}
                          </span>
                        )}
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
                    {mainModels.map(renderCard)}
                  </div>
                  {foldedModels.length > 0 && !searching && (
                    <button
                      type="button"
                      data-unclassified-toggle
                      aria-expanded={foldOpen}
                      aria-controls={foldId}
                      title={UNCLASSIFIED_MODELS.title}
                      onClick={() =>
                        setOpenMore((cur) => {
                          const next = new Set(cur);
                          if (next.has(family.id)) next.delete(family.id);
                          else next.add(family.id);
                          return next;
                        })
                      }
                      className="mt-3 inline-flex items-center gap-1 rounded-md px-1 py-0.5 text-xs font-semibold text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-icon/40"
                    >
                      <ChevronRight className={`h-3.5 w-3.5 transition-transform motion-reduce:transition-none ${foldOpen ? "rotate-90" : ""}`} aria-hidden />
                      {UNCLASSIFIED_MODELS.label} ({foldedModels.length})
                    </button>
                  )}
                  {foldedModels.length > 0 && foldOpen && (
                    <div
                      id={foldId}
                      role="group"
                      aria-label={UNCLASSIFIED_MODELS.label}
                      data-unclassified-models
                      className="mt-2 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4 gap-2.5"
                    >
                      {foldedModels.map(renderCard)}
                    </div>
                  )}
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
          subscription={isSubscriptionServed(providerRow(providerMetaMap, infoModel.provider))}
          accountKind={accountKindFor(providerRow(providerMetaMap, infoModel.provider))}
          onClose={() => setInfoModel(null)}
        />
      )}
    </div>,
    document.body,
  );
}
