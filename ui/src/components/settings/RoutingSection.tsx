import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Link, useInRouterContext, useLocation } from "react-router-dom";
import { toast } from "sonner";
import {
  Check,
  FlaskConical,
  GripVertical,
  Info,
  Loader2,
  Pencil,
  Plus,
  RotateCcw,
  Route,
  Sparkles,
  Trash2,
  TriangleAlert,
  Wand2,
  X,
} from "lucide-react";
import { QuietScroller } from "@/components/QuietScroller";
import { AccountKindLabel } from "@/components/AccountKindLabel";
import { ModelCapabilityBadges } from "@/components/ModelCapabilityBadges";
import { ModelRoutingEditor } from "@/components/ModelRoutingEditor";
import type { RunOnEligibilityContext } from "@/components/routing-list/RunOnButton";
import { DefaultEffortCard } from "@/components/settings/DefaultEffortSection";
import { RoutingDiagnostics } from "@/components/settings/RoutingDiagnostics";
import { AutoPickToggle } from "@/components/settings/AutoPickToggle";
import { ListScopeNote } from "@/components/settings/ListScopeNote";
import { AgentModelsDefault } from "@/components/settings/AgentModelsDefault";
import { WhatDecidesTrace } from "@/components/settings/WhatDecidesTrace";
import {
  buildWhatDecidesTrace,
  formatModelLabel,
  resolveWhatDecidesPoolHref,
  sanitizeTraceText,
} from "@/components/settings/what-decides-trace";
import type { AgentHarness } from "@/lib/harness-agents";
import { useProjectOptional } from "@/contexts/ProjectContext";
import { useAccountPools, type AccountPool } from "@/gateway/accountPools";
import { providerProfileIds, withSwitch, type ChatModelSwitch, type ChatSwitches } from "@/lib/chatModelSwitches";
import type { CoveredAccount } from "@/lib/coveredAccounts";
import type { SetChatModelSwitch } from "@/components/settings/useSwitchAsking";
import {
  isBillingChangedFailure,
  setUsedForPlace,
  UsedForBillingChangedError,
} from "@/gateway/accountUsedFor";
import type { AccountChatRefusal, SetAccountChatOptions } from "@/components/settings/AlsoUsedAutomatically";
import {
  MODEL_LIST_CONTAINER,
  MODEL_ROW_DIVIDER,
  MODEL_ROW_DRAGGING_FILL,
  MODEL_ROW_DRAG_OVER_FILL,
  MODEL_ROW_HOVER_FILL,
} from "@/components/model-row-surface";
import { cn } from "@/lib/utils";
import {
  MODELS_SUB_TABS,
  modelsSubTabDescription,
  modelsSubTabFromPath,
  modelsSubTabPath,
  type ModelsSubTab,
} from "@/components/settings/model-tabs";
import { Switch } from "@/components/ui/switch";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { formatChainRefDisplay, parseChainEntryRef, resolveChainEntryModel } from "@/lib/chainEntryDisplay";
import { chainHarnesses, runOnOption } from "@/lib/chainEntryHarness";
import {
  HARNESS_PILL_BASE,
  HARNESS_STATUS_MUTED_CLASS,
  HarnessLogo,
} from "@/pages/admin/harnesses/HarnessVisualParts";
import { AssistPromptButton } from "@/site-assist/AssistPrompt";
import { defineAssist } from "@/site-assist/schema";
import type { AccountKind } from "@/lib/accountKind";
import { allAccountsOffInArc, availabilityToneClasses, resolveChainEntryState } from "@/lib/modelAvailability";
import { chainEntryAccountKind } from "@/lib/providerAccountKind";
import { useAssistDefinitions, useSiteAssist } from "@/site-assist/SiteAssistContext";
import {
  catalogueRouteLabel,
  isAutoPick,
  listRefModels,
  RoutingSetError,
  useRoutingApi,
  withAutoPick,
  withAutoNote,
  withDefaultAutoPick,
  withDefaultChain,
  type DefaultRoutingRule,
  type ResolvedRoute,
  type RouteDroppedModel,
  type RoutingPredicate,
  type RoutingPredicateProviderInfo,
  type RoutingDiagnostic,
  type RoutingRule,
  type RoutingTable,
  type RoutingTestContext,
  type RoutingUnavailableModel,
} from "@/gateway/routing";
import { refreshConnectedModels, useAgentList, useConnectedModels, type ModelChoice, type ProviderMeta } from "@/monitors/hooks";
import { PLAYER_ONE_MARK_DATA_URI } from "@/lib/player-one-mark";
import {
  FLOWDOWN_PREVIEW_SCENARIOS,
  matchAgentScenario,
  matchScenario,
  predicateValueLabel,
  RULE_SCENARIOS,
  SCOPE_LABELS,
  SURFACE_LABELS,
  TASK_LABELS,
} from "./routing-scenarios";
import { Button } from "@/components/ui/button";
import { Notice, NoticeEnd, NoticeText, NoticeTitle } from "@/components/ui/notice";
import { LOADER_DELAY_MS, useDelayedTrue } from "@/hooks/useDelayedTrue";

// Admin → Agent Models: the Model Router. "Default" holds the catch-all chain
// (the familiar primary + fallbacks editor); "Advanced Routing" holds the
// ordered first-match rules (predicates AND together), named lists, and the
// simulator. Data lives in the runtime's routing store -- applying changes
// needs no restart.

/**
 * Extract exact pool/agent/project conditions fixed by a rule for `routing.eligibleHarnesses`.
 * Only returns context when the rule itself fixes a single pool; without a fixed pool, sending agent
 * or project lets the runtime pick a pool on its own and grey out harnesses that work in other pools.
 */
export function fixedRuleRunOnContext(
  when: readonly RoutingPredicate[],
): RunOnEligibilityContext | undefined {
  const fixed: Partial<Record<"agent" | "project" | "pool", string | null>> = {};
  for (const pred of when) {
    if (pred.provider !== "agent" && pred.provider !== "project" && pred.provider !== "pool") {
      continue;
    }
    if ((pred.op ?? "eq") !== "eq" || typeof pred.value !== "string") continue;
    const value = pred.value.trim();
    if (!value) continue;
    const prev = fixed[pred.provider];
    if (prev === undefined) {
      fixed[pred.provider] = value;
    } else if (prev !== value) {
      fixed[pred.provider] = null;
    }
  }
  if (!fixed.pool) return undefined;
  return {
    poolId: fixed.pool,
    ...(fixed.agent ? { agentId: fixed.agent } : {}),
    ...(fixed.project ? { projectId: fixed.project } : {}),
  };
}

const SURFACE_OPTIONS = ["ui", "fold", "cli", "voice", "extension", "messaging", "api"];
const TASK_OPTIONS = ["job", "flow", "run"];

/** Human labels for route.dropped reasons (Simulate's "Ignored" row). */
/** Where a simulated entry's thinking level came from (canon/thinking-precedence.ts, minus the chat-level tiers). */
const EFFORT_SOURCE_LABELS: Record<string, string> = {
  entry: "set on the route entry",
  "agent-default": "the agent's default",
  "model-default": "the model's default (Effort tab)",
  "global-default": "the global default (Effort tab)",
  catalogue: "the catalogue default",
};

const DROPPED_REASON_LABELS: Record<RouteDroppedModel["reason"], string> = {
  unparseable: "Unparseable ref",
  not_in_catalog: "Not in catalogue",
  flagged_unavailable: "Flagged unavailable",
  operator_ignored: "Ignored",
  provider_not_connected: "Provider not connected",
  provider_disabled: "Switched off by you",
  account_not_routable: "Accounts used only when you pick them",
  model_not_routable: "Only when you pick it (set by you)",
  account_removed: "Its account was removed",
  router_name: "Names the router, not one of its accounts",
  not_used_in_arc: "Not used in Arc (switched off in its account window)",
};

// Named lists are HIDDEN for now (operator call, 2026-06-12): the runtime
// supports them but nothing creates them yet, so an empty management panel
// only confuses. Flip to re-enable.
const SHOW_NAMED_LISTS = false;

const NO_SWITCHES: ChatSwitches = { allowed: new Set(), blocked: new Set() };

function switchesFrom(blocked: readonly string[], allowed: readonly string[]): ChatSwitches {
  return { allowed: new Set(allowed), blocked: new Set(blocked) };
}

function predicateValueText(value: string | string[]): string {
  return Array.isArray(value) ? value.join(", ") : value;
}

/**
 * Union of the marker-relevant capability grades across a chain's models, so
 * a rule row carries the load-bearing markers without per-model noise: a red
 * "Not Agentic" if ANY model in the chain is graded agentic-limited, a blue
 * Coding tag if any member is a coding specialist. The positive green
 * Agentic pill is deliberately NOT unioned here -- it would sit on every
 * healthy rule row and drown the warnings.
 */
function chainCapabilities(
  chain: string[],
  models: { provider: string; id: string; foldedIds?: string[]; capabilities?: Record<string, string> }[],
): Record<string, "native" | "limited" | "unsupported"> | undefined {
  const merged: Record<string, "native" | "limited" | "unsupported"> = {};
  for (const raw of chain) {
    // An entry may carry its own pinned account (`@profileId`) and thinking level (`[level]`).
    const m = resolveChainEntryModel(raw, models);
    if (m?.capabilities?.agentic === "limited" || m?.capabilities?.agentic === "unsupported") {
      merged.agentic = "limited";
    }
    if (m?.capabilities?.coding === "native") merged.coding = "native";
  }
  return Object.keys(merged).length > 0 ? merged : undefined;
}

/**
 * A chain as the router names it (`provider/model`, a bare id, a level on
 * either, or a pinned `@profileId` entry formatted cleanly without leaking
 * internal `:via:` ids or folded effort suffixes), each entry followed by the
 * kind of account behind its provider: "API", "Subscription" or "Included". An
 * entry whose provider is unknown carries no label.
 */
export function ChainRefs({
  refs,
  accountKindOf,
  models,
  providers,
  stripHarness = false,
}: {
  refs: readonly string[];
  accountKindOf: (raw: string) => AccountKind | undefined;
  models?: readonly ModelChoice[];
  providers?: readonly ProviderMeta[];
  stripHarness?: boolean;
}) {
  return (
    <>
      {refs.map((raw, i) => (
        <Fragment key={`${i}-${raw}`}>
          {i > 0 ? " → " : null}
          {formatChainRefDisplay(raw, { models, providers, stripHarness })}
          <AccountKindLabel kind={accountKindOf(raw)} className="ml-1 font-sans align-middle" />
        </Fragment>
      ))}
    </>
  );
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

let ruleSeq = 0;
/**
 * The built-in default rules (runtime routing/needs.ts, served by routing.get):
 * background jobs that run on a model picked for what they need. Read-only.
 * An operator rule that names the job's surface or scope wins, and Override
 * starts one, prefilled with the job's condition and its need.
 */
export function DefaultRulesList({
  defaultRules,
  saving,
  onOverride,
}: {
  defaultRules: readonly DefaultRoutingRule[];
  saving: boolean;
  onOverride: (rule: DefaultRoutingRule) => void;
}) {
  if (defaultRules.length === 0) return null;
  return (
    <div className="pt-4 space-y-2" data-testid="default-rules">
      <div>
        <h2 className="text-base font-semibold text-foreground mb-0.5">Default rules</h2>
        <p className="text-xs text-muted-foreground">
          Background jobs run on a model picked for what they need, on the account the chat uses. Your own
          rule for the same job always wins.
        </p>
      </div>
      <div className={MODEL_LIST_CONTAINER}>
        {defaultRules.map((rule) => {
          const condition =
            rule.surface !== undefined
              ? `Surface is ${predicateValueLabel("surface", rule.surface)}`
              : `Scope is ${predicateValueLabel("scope", rule.scope ?? "")}`;
          return (
            <div
              key={rule.id}
              data-testid={`default-rule-${rule.id}`}
              className={cn("flex items-center gap-3 px-3 py-2.5", MODEL_ROW_DIVIDER)}
            >
              <div className="flex-1 min-w-0">
                <div className="flex items-center gap-2">
                  <span className="text-sm font-medium text-foreground truncate">{condition}</span>
                  <span className="shrink-0 inline-flex px-1.5 py-0.5 rounded bg-primary/10 text-primary text-[10px] font-medium">
                    {rule.need === "fast" ? "Fast" : "Cheap"}
                  </span>
                </div>
                <div className="text-[11px] text-muted-foreground mt-0.5">
                  {rule.job}
                  {" · "}
                  {rule.overriddenBy
                    ? `Overridden by your rule "${rule.overriddenBy}"`
                    : "Your own rule for this job wins"}
                </div>
              </div>
              <button
                onClick={() => onOverride(rule)}
                disabled={saving}
                className="shrink-0 px-2.5 py-1 rounded-full border border-border text-xs font-medium text-foreground hover:bg-accent transition-colors disabled:opacity-50"
                title="Start a rule of your own for this job"
              >
                Override
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function newRuleId(existing: RoutingRule[]): string {
  const taken = new Set(existing.map((r) => r.id));
  let id: string;
  do {
    ruleSeq += 1;
    id = `rule-${ruleSeq}`;
  } while (taken.has(id));
  return id;
}

// ── Predicate editor (inside the rule modal) ────────────────────────────────

function PredicateEditor(props: {
  predicate: RoutingPredicate;
  providers: RoutingPredicateProviderInfo[];
  agents: { id: string }[];
  pools?: readonly AccountPool[];
  projects?: readonly { id: string; name: string }[];
  onChange: (next: RoutingPredicate) => void;
  onRemove: () => void;
}) {
  const { predicate, providers, agents, pools = [], projects = [], onChange, onRemove } = props;
  const provider = providers.find((p) => p.id === predicate.provider);
  const valueText = predicateValueText(predicate.value);

  const namedOptions: Array<{ value: string; label: string }> | null =
    predicate.provider === "pool" && pools.length > 0
      ? pools.map((pool) => ({ value: pool.id, label: pool.name }))
      : predicate.provider === "project" && projects.length > 0
        ? projects.map((project) => ({ value: project.id, label: project.name }))
        : provider?.options === "agents"
          ? agents.map((a) => ({ value: a.id, label: a.id }))
          : provider?.options === "surfaces"
            ? SURFACE_OPTIONS.map((s) => ({ value: s, label: SURFACE_LABELS[s] ?? s }))
            : provider?.options === "taskKinds"
              ? TASK_OPTIONS.map((t) => ({ value: t, label: TASK_LABELS[t] ?? t }))
              : provider?.options === "boolean"
                ? [
                    { value: "on", label: "on" },
                    { value: "off", label: "off" },
                  ]
                : null;

  return (
    <div className="flex items-center gap-1.5 flex-wrap">
      <select
        value={predicate.provider}
        // Switching the condition TYPE blanks the value -- an agent id makes
        // no sense as a surface, and a stale value silently mis-matches.
        onChange={(e) => onChange({ ...predicate, provider: e.target.value, value: "" })}
        className="h-9 rounded-lg border border-border bg-background px-2.5 text-sm focus:ring-2 focus:ring-brand-icon/40 outline-none transition-all"
        title={provider?.description}
      >
        {providers.map((p) => (
          <option key={p.id} value={p.id}>
            {p.label}
          </option>
        ))}
      </select>
      <select
        value={predicate.op ?? "eq"}
        onChange={(e) => onChange({ ...predicate, op: e.target.value as RoutingPredicate["op"] })}
        className="h-9 rounded-lg border border-border bg-background px-2.5 text-sm focus:ring-2 focus:ring-brand-icon/40 outline-none transition-all"
      >
        <option value="eq">is</option>
        <option value="in">is any of</option>
        <option value="matches">matches</option>
      </select>
      {namedOptions && (predicate.op ?? "eq") === "eq" ? (
        <select
          value={valueText}
          onChange={(e) => onChange({ ...predicate, value: e.target.value })}
          className="h-9 rounded-lg border border-border bg-background px-2.5 text-sm focus:ring-2 focus:ring-brand-icon/40 outline-none transition-all"
        >
          {!namedOptions.some((opt) => opt.value === valueText) && (
            <option value={valueText}>{valueText ? "Choose…" : "—"}</option>
          )}
          {namedOptions.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </select>
      ) : (
        <input
          value={valueText}
          placeholder={(predicate.op ?? "eq") === "in" ? "a, b, c" : "value"}
          onChange={(e) =>
            onChange({
              ...predicate,
              value:
                (predicate.op ?? "eq") === "in"
                  ? e.target.value.split(",").map((s) => s.trim()).filter(Boolean)
                  : e.target.value,
            })
          }
          className="h-9 w-48 rounded-lg border border-border bg-background px-2.5 text-sm font-mono focus:ring-2 focus:ring-brand-icon/40 outline-none transition-all"
        />
      )}
      <button
        onClick={onRemove}
        className="p-1.5 rounded text-muted-foreground hover:text-destructive hover:bg-destructive/10 transition-colors"
        title="Remove condition"
      >
        <Trash2 className="w-3.5 h-3.5" />
      </button>
      {/* What this condition reads, full-width under the row -- raw keys mean
          nothing without it. */}
      {provider?.description && (
        <p className="basis-full text-[11px] leading-snug text-muted-foreground">
          {provider.description}
          {(predicate.op ?? "eq") === "in" && " Separate multiple values with commas."}
          {(predicate.op ?? "eq") === "matches" && " The value is a regular expression."}
        </p>
      )}
    </div>
  );
}

// ── Rule edit modal ─────────────────────────────────────────────────────────

function RuleEditModal(props: {
  rule: RoutingRule;
  table: RoutingTable;
  providers: RoutingPredicateProviderInfo[];
  roles: readonly string[];
  agents: { id: string }[];
  pools?: readonly AccountPool[];
  projects?: readonly { id: string; name: string }[];
  /** routing_unavailable flags -- rows the router skips get an "Ignored" pill. */
  unavailableModels?: RoutingUnavailableModel[];
  /** The chat switches the page holds, and the write of one ("Use it automatically" on a refused fallback). */
  switches?: ChatSwitches;
  onSetSwitch?: SetChatModelSwitch;
  onSave: (next: RoutingRule) => void;
  onClose: () => void;
  /** Header label — "Add Rule" for a brand-new rule, "Edit Rule" otherwise. */
  title?: string;
}) {
  const { table, providers, roles, agents, pools, projects, onSave, onClose, title = "Edit Rule" } = props;
  const [draft, setDraft] = useState<RoutingRule>(() => clone(props.rule));
  const { models: connectedModels, providers: connectedProviders } = useConnectedModels();
  const chain = listRefModels(table, draft.use);
  const usesNamedList = "list" in draft.use;

  // Scenario layer: the operator picks a human-named scenario; the raw
  // predicate builder lives behind "Advanced conditions". A rule whose
  // conditions match no scenario opens with the advanced editor visible.
  const scenario = matchScenario(draft.when);
  const agentScenario = scenario ? undefined : matchAgentScenario(draft.when);
  const scenarioValue = scenario
    ? `s:${scenario.id}`
    : agentScenario
      ? `a:${agentScenario}`
      : "custom";
  const [showAdvanced, setShowAdvanced] = useState(
    () => !matchScenario(props.rule.when) && !matchAgentScenario(props.rule.when),
  );
  const applyScenarioValue = (value: string) => {
    if (value.startsWith("s:")) {
      const next = RULE_SCENARIOS.find((s) => s.id === value.slice(2));
      if (next) {
        setDraft({ ...draft, when: clone(next.when), role: draft.role ?? next.role });
        setShowAdvanced(false);
      }
    } else if (value.startsWith("a:")) {
      setDraft({ ...draft, when: [{ provider: "agent", value: value.slice(2) }] });
      setShowAdvanced(false);
    } else {
      setShowAdvanced(true);
    }
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return createPortal(
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div className="absolute inset-0 bg-background/80 backdrop-blur-sm" onClick={onClose} />
      <div className="relative flex w-full max-w-2xl flex-col max-h-[85vh] overflow-hidden bg-card border border-border rounded-xl shadow-xl animate-in fade-in zoom-in-95 duration-150">
      <QuietScroller frameClassName="flex-auto" className="overflow-y-auto bg-card">
        <div className="sticky top-0 z-10 flex items-center gap-2 px-5 py-3.5 border-b border-border bg-card/95 backdrop-blur">
          <span className="inline-flex w-7 h-7 rounded-full bg-brand-icon/[0.12] items-center justify-center">
            <Route className="w-4 h-4 text-brand-icon" strokeWidth={2.25} />
          </span>
          <span className="text-[15px] font-bold text-foreground flex-1">{title}</span>
          <button
            onClick={onClose}
            className="p-1.5 rounded-full text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
            title="Close"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-6 space-y-7">
          <div className="space-y-2.5">
            <div>
              <div className="text-base font-semibold text-foreground mb-0.5">When</div>
              <p className="text-xs text-muted-foreground">
                Pick what this rule applies to.
              </p>
            </div>
            <select
              value={scenarioValue}
              onChange={(e) => applyScenarioValue(e.target.value)}
              className="w-full h-11 rounded-lg border border-border bg-background px-3 text-sm focus:ring-2 focus:ring-brand-icon/40 outline-none transition-all"
            >
              <optgroup label="Scenarios">
                {RULE_SCENARIOS.map((s) => (
                  <option key={s.id} value={`s:${s.id}`}>
                    {s.label}
                  </option>
                ))}
              </optgroup>
              <optgroup label="A specific agent">
                {agents.map((a) => (
                  <option key={a.id} value={`a:${a.id}`}>
                    Agent is {predicateValueLabel("agent", a.id)}
                  </option>
                ))}
                {agentScenario && !agents.some((a) => a.id === agentScenario) && (
                  <option value={`a:${agentScenario}`}>
                    Agent is {predicateValueLabel("agent", agentScenario)}
                  </option>
                )}
              </optgroup>
              <option value="custom">Custom conditions…</option>
            </select>
            <p className="text-xs text-muted-foreground">
              {scenario
                ? scenario.description
                : agentScenario
                  ? `Everything the ${predicateValueLabel("agent", agentScenario)} agent runs.`
                  : "Combine raw conditions below — all of them must match."}
            </p>

            {!showAdvanced ? (
              <button
                onClick={() => setShowAdvanced(true)}
                className="flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground transition-colors"
              >
                <Plus className="w-3 h-3" />
                Advanced conditions
              </button>
            ) : (
              <div className="space-y-2.5 pt-1">
                <p className="text-[11px] leading-snug text-muted-foreground">
                  Each condition reads one fact about a run (which agent, which surface, which
                  channel, …) and compares it to your value — “is” for an exact value, “is any
                  of” for a comma-separated set, “matches” for a regular expression. ALL
                  conditions must hold for the rule to apply.
                </p>
                {draft.when.map((pred, i) => (
                  <PredicateEditor
                    key={i}
                    predicate={pred}
                    providers={providers}
                    agents={agents}
                    pools={pools}
                    projects={projects}
                    onChange={(next) => {
                      const when = [...draft.when];
                      when[i] = next;
                      setDraft({ ...draft, when });
                    }}
                    onRemove={() =>
                      setDraft({ ...draft, when: draft.when.filter((_, j) => j !== i) })
                    }
                  />
                ))}
                <button
                  onClick={() =>
                    setDraft({
                      ...draft,
                      when: [...draft.when, { provider: providers[0]?.id ?? "agent", value: "" }],
                    })
                  }
                  className="flex items-center gap-1.5 text-sm text-primary hover:underline"
                >
                  <Plus className="w-3.5 h-3.5" />
                  Add condition
                </button>
              </div>
            )}
          </div>

          <div>
            <div className="text-base font-semibold text-foreground mb-0.5">Role</div>
            <p className="text-xs text-muted-foreground mb-2">
              What this route is for — models that are weak at it get a red warning.
            </p>
            <select
              value={draft.role ?? ""}
              onChange={(e) => setDraft({ ...draft, role: e.target.value || undefined })}
              className="h-10 rounded-lg border border-border bg-background px-3 text-sm focus:ring-2 focus:ring-brand-icon/40 outline-none transition-all"
            >
              <option value="">(none)</option>
              {roles.map((r) => (
                <option key={r} value={r}>
                  {r}
                </option>
              ))}
            </select>
          </div>

          {"need" in draft.use || "role" in draft.use ? (
            <p className="text-sm text-muted-foreground" data-routing-catalogue-route>
              {"need" in draft.use ? (
                <>
                  This rule picks the <span className="font-medium text-foreground">{draft.use.need}</span> model for
                  background jobs: the best graded model among your connected providers, chosen on every call, so it
                  names no model.{" "}
                </>
              ) : (
                <>
                  This rule routes by the <span className="font-mono">{draft.use.role}</span> role: the catalogue's
                  models graded for it.{" "}
                </>
              )}
              <button
                className="text-primary hover:underline"
                onClick={() => setDraft({ ...draft, use: { models: [] } })}
              >
                Choose models instead
              </button>
              .
            </p>
          ) : usesNamedList && "list" in draft.use ? (
            <p className="text-sm text-muted-foreground">
              This rule uses the named list <span className="font-mono">{draft.use.list}</span> —{" "}
              <button
                className="text-primary hover:underline"
                onClick={() => setDraft({ ...draft, use: { models: chain } })}
              >
                convert it to an inline chain
              </button>{" "}
              to edit the models here.
            </p>
          ) : (
            <div className="space-y-5">
              <div className="space-y-2" data-routing-choose-model>
                <div>
                  <div className="text-base font-semibold text-foreground mb-0.5">Choose a model</div>
                  <p className="text-xs text-muted-foreground">
                    {isAutoPick(draft.use)
                      ? "Auto pick chooses a model on a chat's first message."
                      : "Set the model order below, or turn on Auto pick when a decision model is connected."}
                  </p>
                </div>
                <AutoPickToggle
                  on={isAutoPick(draft.use)}
                  onChange={(on) => setDraft({ ...draft, use: withAutoPick(chain, on) })}
                />
              </div>

              <div className="space-y-1.5" data-routing-choose-run-on>
                <div className="text-base font-semibold text-foreground mb-0.5">Choose where to run</div>
                <p className="text-xs text-muted-foreground">
                  Optional Run on beside each model (default Auto), separate from model Auto pick.
                </p>
              </div>

              <ModelRoutingEditor
                compact
                showRunOn
                runOnContext={fixedRuleRunOnContext(draft.when)}
                label="Models"
                subtitle={
                  isAutoPick(draft.use)
                    ? "Optional: Auto chooses among these, and they serve until it picks."
                    : "Tried in order: the first that can serve answers, the next when it cannot."
                }
                modelList={chain}
                onChange={(models) => setDraft({ ...draft, use: withAutoPick(models, isAutoPick(draft.use)) })}
                connectedModels={connectedModels}
                connectedProviders={connectedProviders}
                role={draft.role}
                unavailableModels={props.unavailableModels}
                // An Auto pick chooses among its models, so every one is an automatic pick.
                chainKind={isAutoPick(draft.use) ? "default" : "rule"}
                switches={props.switches}
                onSetSwitch={props.onSetSwitch}
              />
            </div>
          )}
        </div>

        <div className="sticky bottom-0 flex items-center justify-end gap-2 px-5 py-3.5 border-t border-border bg-card/95 backdrop-blur">
          <button
            onClick={onClose}
            className="px-4 py-2 rounded-lg border border-border text-sm font-medium text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
          >
            Cancel
          </button>
          <button
            onClick={() => {
              onSave(draft);
              onClose();
            }}
            className="flex items-center gap-1.5 px-5 py-2 rounded-full bg-primary text-primary-foreground text-sm font-semibold hover:bg-primary/90 transition-colors"
          >
            <Check className="w-4 h-4" />
            Done
          </button>
        </div>
      </QuietScroller>
      </div>
    </div>,
    document.body,
  );
}

/**
 * What the page says of the default route. A route with no model (no provider
 * is connected) has no `primary`: it names none and says why, never reads one.
 */
export function describeDefaultRoute(route: ResolvedRoute | null): {
  implicitDefault: string | null;
  noProviderConnected: boolean;
  effectiveDefaultChainLength: number | null;
} {
  const primary = route?.primary;
  return {
    implicitDefault: primary ? `${primary.provider}/${primary.model}` : null,
    noProviderConnected: route !== null && !primary,
    effectiveDefaultChainLength: route && primary ? route.fallbacks.length + 1 : null,
  };
}

// ── Simulate box ────────────────────────────────────────────────────────────

const SIMULATE_SELECT_CLASS =
  "h-11 sm:h-9 [@media(pointer:coarse)]:h-11 w-full rounded-lg border border-input bg-background px-3 text-sm text-foreground outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none";

const COARSE_TOUCH_REACH_H8 =
  "relative [@media(pointer:coarse)]:before:absolute [@media(pointer:coarse)]:before:left-1/2 [@media(pointer:coarse)]:before:top-1/2 [@media(pointer:coarse)]:before:h-11 [@media(pointer:coarse)]:before:w-[max(100%,44px)] [@media(pointer:coarse)]:before:-translate-x-1/2 [@media(pointer:coarse)]:before:-translate-y-1/2";

type SimulateAgentHarness = Pick<AgentHarness, "displayName" | "model" | "routingProfile">;

function formatHarnessWhatDecidesSummary(
  agentLabel: string,
  harness: SimulateAgentHarness,
  connectedModels: readonly ModelChoice[],
): string {
  const ownModel = harness.model?.trim() || "";
  const hasRoutingProfile = Boolean(harness.routingProfile?.trim());
  if (ownModel) {
    const modelLabel = formatModelLabel(ownModel, connectedModels);
    return hasRoutingProfile
      ? `${agentLabel} runs on ${harness.displayName} and is set to use ${modelLabel}, unless its routing profile's Run on moves it to another harness.`
      : `${agentLabel} runs on ${harness.displayName} and is set to use ${modelLabel}, unless a rule's Run on moves it to another harness.`;
  }
  return hasRoutingProfile
    ? `${agentLabel} runs on ${harness.displayName} and takes its model from its routing profile, unless that profile's Run on moves it to another harness.`
    : `${agentLabel} runs on ${harness.displayName} and uses the model that harness is set to, unless a rule's Run on moves it to another harness.`;
}

type CompletedSimulation = {
  key: string;
  agentId: string;
  poolId: string;
  route: ResolvedRoute;
};

function simulateContextKey(ctx: {
  agentId: string;
  surface: string;
  taskKind: string;
  scope: string;
  poolId: string;
  projectId: string;
}): string {
  return JSON.stringify([ctx.agentId, ctx.surface, ctx.taskKind, ctx.scope, ctx.poolId, ctx.projectId]);
}

const DEFAULT_SIMULATE_KEY = simulateContextKey({
  agentId: "",
  surface: "",
  taskKind: "",
  scope: "",
  poolId: "",
  projectId: "",
});

export function SimulateBox(props: {
  agents: { id: string; name?: string; harness?: SimulateAgentHarness }[];
  /** The kind of account behind a chain entry's provider, for the label beside it. */
  accountKindOf: (raw: string) => AccountKind | undefined;
  pools?: readonly AccountPool[];
  projects?: readonly { id: string; name: string }[];
  table?: RoutingTable;
  connectedModels?: readonly ModelChoice[];
  connectedProviders?: readonly ProviderMeta[];
  unavailable?: readonly RoutingUnavailableModel[];
  initialRoute?: ResolvedRoute | null;
}) {
  const routing = useRoutingApi();
  const inRouter = useInRouterContext();
  const [agentId, setAgentId] = useState("");
  const [surface, setSurface] = useState("");
  const [taskKind, setTaskKind] = useState("");
  const [scope, setScope] = useState("");
  const [poolId, setPoolId] = useState("");
  const [projectId, setProjectId] = useState("");
  const [sessionPin, setSessionPin] = useState("");
  const [running, setRunning] = useState(false);
  const [lastRun, setLastRun] = useState<CompletedSimulation | null>(null);
  const [error, setError] = useState<string | null>(null);
  const requestSeqRef = useRef(0);
  const showSpinner = useDelayedTrue(running, LOADER_DELAY_MS);

  const duplicateAgentNames = useMemo(() => {
    const counts = new Map<string, number>();
    for (const agent of props.agents) {
      const label = agent.name?.trim();
      if (label) counts.set(label, (counts.get(label) ?? 0) + 1);
    }
    return new Set([...counts.entries()].filter(([, count]) => count > 1).map(([name]) => name));
  }, [props.agents]);

  const formatAgentOption = useCallback(
    (agent: { id: string; name?: string }) => {
      const name = agent.name?.trim();
      if (!name || name === agent.id) return agent.id;
      return duplicateAgentNames.has(name) ? `${name} (${agent.id})` : name;
    },
    [duplicateAgentNames],
  );

  // Drop any in-flight simulation when inputs change so a late reply for earlier inputs never lands.
  const invalidateInFlight = useCallback(() => {
    requestSeqRef.current += 1;
    setRunning(false);
    setError(null);
  }, []);

  const runContext = useCallback(
    async (context: RoutingTestContext) => {
      const seq = ++requestSeqRef.current;
      const runKey = simulateContextKey({
        agentId: context.agentId ?? "",
        surface: context.surface ?? "",
        taskKind: context.taskKind ?? "",
        scope: context.scope ?? "",
        poolId: context.poolId ?? "",
        projectId: context.projectId ?? "",
      });
      // A picked pool in Simulate must never be sent together with a chat session key or sessionId:
      // runtime routing.test honours context.poolId only on a sessionless operator simulation.
      const testContext: RoutingTestContext = { ...context };
      if (testContext.poolId) {
        delete testContext.sessionId;
        delete (testContext as Record<string, unknown>).chatSessionKey;
      }
      setRunning(true);
      setError(null);
      try {
        const nextRoute = await routing.test(testContext);
        if (requestSeqRef.current !== seq) return;
        setLastRun({
          key: runKey,
          agentId: context.agentId ?? "",
          poolId: context.poolId ?? "",
          route: nextRoute,
        });
      } catch (err) {
        if (requestSeqRef.current !== seq) return;
        setError(err instanceof Error ? err.message : String(err));
        setLastRun(null);
      } finally {
        if (requestSeqRef.current === seq) {
          setRunning(false);
        }
      }
    },
    [routing],
  );

  const run = useCallback(
    () =>
      runContext({
        agentId: agentId || undefined,
        surface: surface || undefined,
        taskKind: taskKind || undefined,
        scope: scope || undefined,
        poolId: poolId || undefined,
        projectId: projectId || undefined,
        voiceMode: surface === "voice" ? true : undefined,
      }),
    [runContext, agentId, surface, taskKind, scope, poolId, projectId],
  );

  const runPreview = useCallback(
    (context: RoutingTestContext) => {
      setAgentId(context.agentId ?? "");
      setSurface(context.surface ?? "");
      setTaskKind(context.taskKind ?? "");
      setScope(context.scope ?? "");
      setPoolId(context.poolId ?? "");
      setProjectId(context.projectId ?? "");
      setSessionPin("");
      void runContext(context);
    },
    [runContext],
  );

  const currentContextKey = simulateContextKey({ agentId, surface, taskKind, scope, poolId, projectId });
  const effectiveRunKey = lastRun ? lastRun.key : DEFAULT_SIMULATE_KEY;
  const inputsStale = !error && currentContextKey !== effectiveRunKey;
  const pickedAgent = agentId ? props.agents.find((a) => a.id === agentId) : undefined;
  const pickedAgentHasHarness = Boolean(pickedAgent?.harness);
  const runAgent = !error && lastRun?.agentId ? props.agents.find((a) => a.id === lastRun.agentId) : undefined;
  const harnessSummary = useMemo(
    () =>
      runAgent?.harness
        ? formatHarnessWhatDecidesSummary(
            formatAgentOption(runAgent),
            runAgent.harness,
            props.connectedModels ?? [],
          )
        : null,
    [runAgent, formatAgentOption, props.connectedModels],
  );
  const result = lastRun?.route ?? null;
  const activeRoute = error ? null : (result ?? props.initialRoute ?? null);
  const trace = useMemo(
    () =>
      buildWhatDecidesTrace({
        route: activeRoute,
        table: props.table ?? {},
        pools: props.pools ?? [],
        activePoolId: lastRun ? lastRun.poolId || undefined : undefined,
        connectedModels: props.connectedModels ?? [],
        connectedProviders: props.connectedProviders ?? [],
        unavailable: props.unavailable ?? [],
        sessionPinModel: runAgent?.harness ? undefined : sessionPin || undefined,
      }),
    [
      activeRoute,
      props.table,
      props.pools,
      lastRun,
      props.connectedModels,
      props.connectedProviders,
      props.unavailable,
      runAgent?.harness,
      sessionPin,
    ],
  );

  const poolHref = useMemo(
    () =>
      resolveWhatDecidesPoolHref({
        route: activeRoute,
        pools: props.pools ?? [],
        activePoolId: lastRun ? lastRun.poolId || undefined : undefined,
      }),
    [activeRoute, props.pools, lastRun],
  );

  const noPrimaryReason = result?.primary
    ? null
    : trace.poolRefused && trace.poolRefusalReason
      ? `None: ${trace.poolRefusalReason}`
      : trace.poolStoreUnavailableFenced
        ? "None: pool settings could not be read"
        : trace.poolRefused && !trace.activePoolExists
          ? "None: this account pool is unavailable"
          : !trace.activePoolExists
            ? "None: assigned pool was deleted"
            : trace.poolChatDisabled
              ? `None: chat is switched off for ${trace.activePoolName}`
              : result?.reason
                ? sanitizeTraceText(result.reason, props.pools)
                : "None: no provider is connected (Admin → Accounts & Pools)";

  return (
    <div className="space-y-5" data-routing-simulate>
      <WhatDecidesTrace
        trace={trace}
        poolHref={poolHref}
        harnessSummary={harnessSummary}
        loading={running}
        stale={inputsStale}
        failed={Boolean(error)}
      />

      <div className="flex flex-wrap items-center gap-2">
        <span className="mr-1 text-xs font-medium text-muted-foreground">Quick preview</span>
        {FLOWDOWN_PREVIEW_SCENARIOS.map((scenario) => (
          <button
            key={scenario.id}
            type="button"
            onClick={() => runPreview(scenario.previewContext)}
            title={scenario.description}
            className={cn(
              COARSE_TOUCH_REACH_H8,
              "inline-flex h-8 items-center rounded-full [corner-shape:round] border border-[hsl(var(--button-border))] bg-card px-3 text-xs font-medium text-foreground transition-colors hover:bg-[hsl(var(--button-hover))] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
            )}
          >
            {scenario.label}
          </button>
        ))}
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-3">
        <label className="block">
          <span className="block text-xs font-medium text-muted-foreground mb-1.5">Agent</span>
          <select
            value={agentId}
            onChange={(e) => {
              invalidateInFlight();
              setAgentId(e.target.value);
            }}
            data-simulate-agent-select
            className={SIMULATE_SELECT_CLASS}
          >
            <option value="">Any agent</option>
            {props.agents.map((a) => (
              <option key={a.id} value={a.id}>
                {formatAgentOption(a)}
              </option>
            ))}
          </select>
        </label>
        <label className="block">
          <span className="block text-xs font-medium text-muted-foreground mb-1.5">
            Where it came from
          </span>
          <select
            value={surface}
            onChange={(e) => {
              invalidateInFlight();
              setSurface(e.target.value);
            }}
            className={SIMULATE_SELECT_CLASS}
          >
            <option value="">Any surface</option>
            {SURFACE_OPTIONS.map((s) => (
              <option key={s} value={s}>
                {SURFACE_LABELS[s] ?? s}
              </option>
            ))}
          </select>
        </label>
        <label className="block">
          <span className="block text-xs font-medium text-muted-foreground mb-1.5">
            Doing what
          </span>
          <select
            value={taskKind}
            onChange={(e) => {
              invalidateInFlight();
              setTaskKind(e.target.value);
            }}
            className={SIMULATE_SELECT_CLASS}
          >
            <option value="">Just chatting</option>
            {TASK_OPTIONS.map((t) => (
              <option key={t} value={t}>
                {TASK_LABELS[t] ?? t}
              </option>
            ))}
          </select>
        </label>
        <label className="block">
          <span className="block text-xs font-medium text-muted-foreground mb-1.5">Run scope</span>
          <select
            value={scope}
            onChange={(e) => {
              invalidateInFlight();
              setScope(e.target.value);
            }}
            className={SIMULATE_SELECT_CLASS}
          >
            <option value="">Any scope</option>
            {Object.entries(SCOPE_LABELS).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
        {(props.pools?.length ?? 0) > 0 && (
          <label className="block">
            <span className="block text-xs font-medium text-muted-foreground mb-1.5">Account pool</span>
            <select
              value={poolId}
              onChange={(e) => {
                invalidateInFlight();
                setPoolId(e.target.value);
              }}
              data-simulate-pool-select
              className={SIMULATE_SELECT_CLASS}
            >
              <option value="">Automatic (agent or project pool)</option>
              {(props.pools ?? []).map((pool) => (
                <option key={pool.id} value={pool.id}>
                  {pool.name}
                </option>
              ))}
            </select>
          </label>
        )}
        {(props.projects?.length ?? 0) > 0 && (
          <label className="block">
            <span className="block text-xs font-medium text-muted-foreground mb-1.5">Project</span>
            <select
              value={projectId}
              onChange={(e) => {
                invalidateInFlight();
                setProjectId(e.target.value);
              }}
              data-simulate-project-select
              className={SIMULATE_SELECT_CLASS}
            >
              <option value="">Any project</option>
              {(props.projects ?? []).map((project) => (
                <option key={project.id} value={project.id}>
                  {project.name}
                </option>
              ))}
            </select>
          </label>
        )}
        {(props.connectedModels?.length ?? 0) > 0 && (
          <label className="block">
            <span className="block text-xs font-medium text-muted-foreground mb-1.5">Session pin (optional)</span>
            <select
              value={pickedAgentHasHarness ? "" : sessionPin}
              onChange={(e) => setSessionPin(e.target.value)}
              disabled={pickedAgentHasHarness}
              data-simulate-pin-select
              className={cn(SIMULATE_SELECT_CLASS, "disabled:cursor-not-allowed disabled:opacity-60")}
            >
              <option value="">No pin</option>
              {(props.connectedModels ?? []).map((model) => {
                const key = `${model.provider}/${model.id}`;
                return (
                  <option key={key} value={key}>
                    {model.name || model.id}
                  </option>
                );
              })}
            </select>
            {pickedAgentHasHarness ? (
              <span
                data-simulate-pin-disabled-note
                className="mt-1 block text-xs text-muted-foreground"
              >
                Not simulated for an agent on a harness.
              </span>
            ) : null}
          </label>
        )}
      </div>

      <p className="text-xs text-muted-foreground">
        With no pin, rule, or explicit default chain, routing follows your active pool's account order (drag order under{" "}
        {inRouter ? (
          <Link to="/admin/accounts" className="font-medium text-foreground underline underline-offset-2">
            Accounts &amp; Pools
          </Link>
        ) : (
          <span className="font-medium text-foreground">Accounts &amp; Pools</span>
        )}
        ).
      </p>

      <Button
        type="button"
        size="sm"
        onClick={() => void run()}
        className={cn(
          COARSE_TOUCH_REACH_H8,
          "h-8 gap-1.5 rounded-full [corner-shape:round] px-4 text-xs font-medium",
        )}
      >
        {showSpinner ? (
          <Loader2 className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none" aria-hidden="true" />
        ) : (
          <FlaskConical className="h-3.5 w-3.5" aria-hidden="true" />
        )}
        Run simulation
      </Button>

      {error && (
        <Notice tone="danger" accent role="alert" data-simulate-error>
          <TriangleAlert aria-hidden="true" />
          <NoticeTitle>Could not run simulation</NoticeTitle>
          <NoticeText>{error}</NoticeText>
          <NoticeEnd>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className={cn(COARSE_TOUCH_REACH_H8, "h-8 text-xs")}
              onClick={() => void run()}
            >
              Retry
            </Button>
          </NoticeEnd>
        </Notice>
      )}
      {result && !harnessSummary && (
        <div
          data-simulate-result
          className="space-y-2 rounded-2xl bg-[color-mix(in_srgb,hsl(var(--brand-icon))_6%,hsl(var(--card)))] px-4 py-3.5 shadow-surface"
        >
          {inputsStale && !running ? (
            <p className="text-xs text-muted-foreground" data-simulate-result-stale>
              Showing the previous simulation — click Run simulation to refresh.
            </p>
          ) : null}
          <div className="flex flex-wrap items-baseline gap-2" data-simulate-result-model>
            <span className="text-xs text-muted-foreground w-20 shrink-0">Model</span>
            <span className="min-w-0 break-words text-sm font-semibold text-foreground font-mono">
              {sessionPin && trace.winningStepId === "session_pin" && trace.winningModelLabel ? (
                <>
                  <span className="font-sans">{trace.winningModelLabel}</span>
                  <span className="ml-1.5 font-sans text-xs font-normal text-muted-foreground">
                    (session pin override)
                  </span>
                </>
              ) : result.primary &&
                trace.activePoolExists &&
                !trace.poolStoreUnavailableFenced &&
                !trace.poolChatDisabled &&
                !trace.poolRefused ? (
                <>
                  {result.primary.provider}/{result.primary.model}
                  <AccountKindLabel
                    kind={props.accountKindOf(`${result.primary.provider}/${result.primary.model}`)}
                    className="ml-1.5 font-sans align-middle"
                  />
                </>
              ) : (
                <span className="font-sans font-normal text-muted-foreground">
                  {noPrimaryReason ?? "None: no provider is connected (Admin → Accounts & Pools)"}
                </span>
              )}
            </span>
          </div>
          <div className="flex flex-wrap items-baseline gap-2" data-simulate-result-pool>
            <span className="text-xs text-muted-foreground w-20 shrink-0">Pool</span>
            <span className="inline-flex min-w-0 flex-wrap items-center gap-1.5 break-words text-sm text-foreground">
              <span className="font-medium">{trace.activePoolName}</span>
              {trace.poolStoreUnavailableFenced || (trace.poolRefused && !trace.activePoolExists) ? (
                <span
                  className={cn(
                    "inline-flex items-center rounded-lg px-1.5 py-0.5 text-xs font-medium",
                    availabilityToneClasses("automatic"),
                  )}
                >
                  Unavailable
                </span>
              ) : !trace.activePoolExists ? (
                <span
                  className={cn(
                    "inline-flex items-center rounded-lg px-1.5 py-0.5 text-xs font-medium",
                    availabilityToneClasses("intent"),
                  )}
                >
                  Deleted
                </span>
              ) : trace.activePoolSourceLabel ? (
                <span className="text-muted-foreground">{` · ${trace.activePoolSourceLabel}`}</span>
              ) : null}
            </span>
          </div>
          {result.fallbacks.length > 0 && (
            <div className="flex flex-wrap items-baseline gap-2">
              <span className="text-xs text-muted-foreground w-20 shrink-0">Fallbacks</span>
              <span className="min-w-0 break-words text-sm font-mono text-foreground">
                <ChainRefs
                  refs={result.fallbacks}
                  accountKindOf={props.accountKindOf}
                  models={props.connectedModels}
                  providers={props.connectedProviders}
                />
              </span>
            </div>
          )}
          {(result.effort?.length ?? 0) > 0 && (
            <div className="flex flex-wrap items-baseline gap-2">
              <span className="text-xs text-muted-foreground w-20 shrink-0">Effort</span>
              <span className="min-w-0 break-words text-sm text-foreground">
                {(result.effort ?? []).map((entry) => (
                  <span key={entry.model} className="block">
                    <span className="font-mono">
                      {formatChainRefDisplay(entry.model, {
                        models: props.connectedModels,
                        providers: props.connectedProviders,
                      })
                        .split("/")
                        .pop()}
                    </span>
                    {" · "}
                    <span className="font-semibold">{entry.level}</span>
                    {entry.requested ? ` (asked for ${entry.requested})` : ""}
                    <span className="text-muted-foreground">{` · ${EFFORT_SOURCE_LABELS[entry.source] ?? entry.source}`}</span>
                  </span>
                ))}
                <span className="block text-xs text-muted-foreground">
                  A chat that sets its own level wins over these.
                </span>
              </span>
            </div>
          )}
          {(result.dropped?.length ?? 0) > 0 && (
            <div className="flex flex-wrap items-baseline gap-2">
              <span className="text-xs text-muted-foreground w-20 shrink-0">Ignored</span>
              <span className="min-w-0 break-words text-sm font-mono text-[hsl(var(--tone-warning-fg))]">
                {(result.dropped ?? [])
                  .map(
                    (d) =>
                      `${formatChainRefDisplay(d.ref, {
                        models: props.connectedModels,
                        providers: props.connectedProviders,
                      })} (${DROPPED_REASON_LABELS[d.reason] ?? d.reason})`,
                  )
                  .join(", ")}
              </span>
            </div>
          )}
          <div className="flex flex-wrap items-baseline gap-2" data-simulate-result-decided-by>
            <span className="text-xs text-muted-foreground w-20 shrink-0">Decided by</span>
            <span className="min-w-0 break-words text-sm text-foreground">
              {result.source === "rule" ? (
                <>
                  rule{" "}
                  <span className="font-mono">
                    {result.matchedRuleId ? sanitizeTraceText(result.matchedRuleId, props.pools) : ""}
                  </span>
                </>
              ) : result.source === "pool_strategy" ? (
                `${trace.activePoolName} pool strategy`
              ) : result.source === "default" ? (
                "the default order"
              ) : result.source === "platform" ? (
                "the built-in default: first provider, first model"
              ) : result.source === "need" ? (
                "a pick by need for background jobs: the best graded models among your connected providers"
              ) : result.source === "none" ? (
                result.reason ? sanitizeTraceText(result.reason, props.pools) : "no ready model"
              ) : (
                result.source
              )}
              {result.role ? ` · role: ${result.role}` : ""}
            </span>
          </div>
          {result.autoPick && (
            <div className="flex items-baseline gap-2" data-simulate-auto-pick>
              <span className="text-xs text-muted-foreground w-20 shrink-0">Auto pick</span>
              <span className="text-sm text-foreground">
                {result.autoPick.ruleId ? (
                  <>
                    rule <span className="font-mono">{result.autoPick.ruleId}</span>:{" "}
                  </>
                ) : (
                  "the default: "
                )}
                a new chat here asks your decision model for its model and effort
                {result.autoPick.models.length > 0
                  ? `, among ${result.autoPick.models
                      .map((m) =>
                        formatChainRefDisplay(m, {
                          models: props.connectedModels,
                          providers: props.connectedProviders,
                        }),
                      )
                      .join(", ")}`
                  : ", among every eligible model"}
                . Until it picks, and whenever it keeps routing's answer, it runs on the models above.
              </span>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ── Site assist ─────────────────────────────────────────────────────────────
// One definition per sub-tab: /admin/models shows the Default tab, not the
// whole page, and the assistant should know exactly which one is on screen.
// All four share the ui-models page skill (config-routing holds the deep
// routing semantics).

const MAKE_RULE_PROMPT = {
  id: "make-routing-rule",
  label: "Help me with routing rules",
  prompt:
    "What are model routing rules, and what are they used for? Explain briefly, show me my " +
    "current routing, and suggest a sensible routing setup for this installation. Ask me before " +
    "changing anything.",
};

const MODELS_PANEL = {
  // Admin surfaces auto-open the assist panel, so moving between Admin pages
  // never drops it. Shared by all four Agent Models sub-tabs.
  autoOpen: true,
  title: "Agent Models",
  placeholder: "Ask about models, effort, or routing…",
  greeting: "I can help you choose models, set effort defaults, or configure routing.",
};

const MODELS_ASSIST_DEFS = [
  defineAssist({
    id: "settings-models-default",
    title: "Default order",
    coverage: {
      level: "full",
      notes: "Provider sign-in and auth ordering live on the Accounts page.",
    },
    summary:
      "Admin → Routing & Models → Chat & Rules: the Default order, used when no pin, agent's models or rule " +
      "answers first. The first model that can serve answers; the rest are tried in order when it " +
      "cannot. Rows carry " +
      "capability badges plus state pills: \"Ignored\" when the operator ignored the model and " +
      "\"Off\"/\"Provider off\" when they turned its accounts or provider off — both in the " +
      "red-with-white of operator intent — and amber \"Cooling/Locked until\" when its accounts are " +
      "recovering on their own — each pill's tooltip names the fix. " +
      "Changes auto-save and the page updates live when routing changes via tools.",
    skills: ["ui-models"],
    panel: MODELS_PANEL,
    prompts: [
      {
        id: "choose-model",
        label: "Help me choose a model",
        prompt:
          "Help me choose the right model setup. Ask me what I mainly use my agents for and my " +
          "priorities (capability, speed, cost), then recommend a default order.",
      },
      MAKE_RULE_PROMPT,
    ],
  }),
  defineAssist({
    id: "settings-models-effort",
    title: "Default model effort",
    coverage: {
      level: "full",
      notes: "Per-chat effort is controlled from the chat composer and outranks these defaults.",
    },
    summary:
      "Admin → Routing & Models → Effort: installation-wide global and per-model thinking defaults. " +
      "Per-chat effort wins, followed by a per-model override, the global default, an agent-specific " +
      "default, and the model catalogue default. Changes apply immediately through hashed atomic config patches.",
    skills: ["ui-models"],
    panel: MODELS_PANEL,
    prompts: [
      {
        id: "review-effort-defaults",
        label: "Review my effort defaults",
        prompt:
          "Read my current effort defaults, explain which setting wins, and recommend sensible " +
          "changes for capability, speed, and token use. Ask me before changing anything.",
      },
      {
        id: "explain-effort-levels",
        label: "Explain effort levels",
        prompt:
          "Explain the effort levels available on my connected models and how global, per-model, " +
          "and per-chat settings interact. Keep it concise.",
      },
    ],
  }),
  defineAssist({
    id: "settings-models-routing",
    title: "Advanced routing rules",
    coverage: {
      level: "full",
      notes: "Provider sign-in and auth ordering live on the Accounts page.",
    },
    summary:
      "Admin → Routing & Models → Chat & Rules, Advanced Routing rules: the ordered first-match rule list. Each rule ANDs " +
      "its conditions (agent, surface, task, job, flow, channel) and routes to its own model chain; " +
      "rules are edited in a modal and scenario names compile to raw predicates. Changes auto-save.",
    skills: ["ui-models"],
    panel: MODELS_PANEL,
    prompts: [
      MAKE_RULE_PROMPT,
      {
        id: "explain-rules",
        label: "Explain my current rules",
        prompt:
          "Walk me through my current routing rules: what each one matches, which models it routes " +
          "to, and whether any are dead, shadowed by an earlier rule, or routing at a non-agentic model.",
      },
    ],
  }),
  defineAssist({
    id: "settings-models-simulate",
    title: "Routing simulator",
    coverage: {
      level: "full",
      notes: "Provider sign-in and auth ordering live on the Accounts page.",
    },
    summary:
      "Admin → Routing & Models → Chat & Rules, Simulate: resolves which model chain a given context (agent, surface, " +
      "task, job, flow, channel) would get, mirroring the routing tool's simulate action. Use it to " +
      "verify rules after changes.",
    skills: ["ui-models"],
    panel: MODELS_PANEL,
    prompts: [
      {
        id: "explain-resolution",
        label: "Explain this resolution",
        prompt:
          "Run the routing simulation for the context I'm looking at and explain why it resolves " +
          "the way it does: which rule matched (or fell through to the default order) and what " +
          "would change it.",
      },
      MAKE_RULE_PROMPT,
    ],
  }),
];

const SUBTAB_TO_ASSIST_ID: Record<ModelsSubTab, string> = {
  default: "settings-models-default",
  effort: "settings-models-effort",
  advanced: "settings-models-routing",
  simulate: "settings-models-simulate",
  // Web Search renders WebSearchSection, which publishes its own definition.
  "web-search": "settings-models-web-search",
};

// ── Section ─────────────────────────────────────────────────────────────────

export function RoutingSection({
  viewMode = "legacy",
}: {
  viewMode?: "chat-and-rules" | "effort" | "legacy";
} = {}) {
  const routing = useRoutingApi();
  const gw = useGateway();
  const { status } = useGatewayStatus();
  const agents = useAgentList();
  const { models: connectedModels, providers: connectedProviders } = useConnectedModels();
  const { pools } = useAccountPools();
  const projectCtx = useProjectOptional();
  const projects = useMemo(
    () => (projectCtx?.projects ?? []).map((project) => ({ id: project.id, name: project.name })),
    [projectCtx?.projects],
  );
  // The kind of account a chain entry runs on ("API", "Subscription" or
  // "Included"): the pinned account's own for `provider/model@profile`, else
  // the provider's, from the same onboard.status rows the pickers read; a bare
  // id finds its provider among the connected models.
  const chainAccountKind = useCallback(
    (raw: string): AccountKind | undefined =>
      chainEntryAccountKind(raw, { models: connectedModels, rows: connectedProviders }),
    [connectedModels, connectedProviders],
  );

  // URL-driven sub-tabs for legacy `/admin/models*`, or unified viewMode under `/admin/routing`.
  const location = useLocation();
  const legacySubTab = modelsSubTabFromPath(location.pathname);
  const subTab: ModelsSubTab =
    viewMode === "effort" ? "effort" : viewMode === "chat-and-rules" ? "default" : legacySubTab;
  const showDefault = viewMode === "chat-and-rules" || subTab === "default";
  const showEffort = viewMode === "effort" || (viewMode === "legacy" && subTab === "effort");
  const showRules = viewMode === "chat-and-rules" || (viewMode === "legacy" && subTab === "advanced");
  const showSimulate = viewMode === "chat-and-rules" || (viewMode === "legacy" && subTab === "simulate");

  // Support deep-link focus when redirected from `/admin/models/routing` or `/admin/models/simulate`.
  const focusSection = useMemo(() => {
    try {
      return new URLSearchParams(location.search).get("section");
    } catch {
      return null;
    }
  }, [location.search]);

  useEffect(() => {
    if (viewMode !== "chat-and-rules" || !focusSection) return;
    const id = focusSection === "rules" ? "routing-rules" : focusSection === "simulate" ? "routing-simulate" : null;
    if (!id) return;
    const el = document.getElementById(id);
    if (el && typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  }, [viewMode, focusSection]);

  const humanPredicateValue = useCallback(
    (provider: string, value: string): string => {
      if (provider === "pool") {
        return pools.find((pool) => pool.id === value)?.name ?? "Account pool";
      }
      if (provider === "project") {
        return projects.find((project) => project.id === value)?.name ?? "Project";
      }
      return predicateValueLabel(provider, value);
    },
    [pools, projects],
  );

  // Publish the ACTIVE sub-tab's assist definition while mounted (the panel
  // re-themes and the site-context marker re-anchors as the operator moves
  // between tabs); react to the panel state so the layout can reformat while
  // the assistant is open.
  useAssistDefinitions(MODELS_ASSIST_DEFS, SUBTAB_TO_ASSIST_ID[subTab], "tab");
  const { isOpen: assistOpen } = useSiteAssist();
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [serverTable, setServerTable] = useState<RoutingTable>({});
  const [draft, setDraft] = useState<RoutingTable>({});
  const [providersInfo, setProvidersInfo] = useState<RoutingPredicateProviderInfo[]>([]);
  const [roles, setRoles] = useState<readonly string[]>([]);
  const [diagnostics, setDiagnostics] = useState<RoutingDiagnostic[]>([]);
  // routing_unavailable flags: models the compiler skips wherever a chain
  // names them. Drives the per-row "Ignored" pills.
  const [unavailable, setUnavailable] = useState<RoutingUnavailableModel[]>([]);
  // Each chat model's own switch (the models blocked and those allowed one by
  // one). Display state like the flags above, not part of the draft: it is
  // written by its own call and never by the table's autosave.
  const [switches, setSwitches] = useState<ChatSwitches>(NO_SWITCHES);
  // "Agents can ask to use models outside routing", as the runtime has it; undefined until read.
  const [agentsMayAsk, setAgentsMayAskState] = useState<boolean | undefined>(undefined);
  // The built-in default rules (runtime routing/needs.ts), from routing.get.
  const [defaultRules, setDefaultRules] = useState<DefaultRoutingRule[]>([]);
  const [editingRuleIdx, setEditingRuleIdx] = useState<number | null>(null);
  const [confirmDeleteIdx, setConfirmDeleteIdx] = useState<number | null>(null);
  // A brand-new rule being composed in the modal. It is NOT in `draft` until
  // the operator clicks Done -- so cancelling adds nothing (the modal's Cancel
  // only closes; pre-committing here let a cancelled rule auto-save).
  const [newRule, setNewRule] = useState<RoutingRule | null>(null);

  // Rule drag state (mirrors ModelRoutingEditor's row drag behaviour).
  const [dragging, setDragging] = useState<number | null>(null);
  const [overIdx, setOverIdx] = useState<number | null>(null);
  const dragSrc = useRef<number | null>(null);

  const isDirty = useMemo(
    () => JSON.stringify(draft) !== JSON.stringify(serverTable),
    [draft, serverTable],
  );

  // Findings carry rule indexes from the table they diagnosed. Hide stale
  // indexes while a new draft is waiting to be checked; a save response
  // restores findings for that exact snapshot.
  useEffect(() => {
    if (isDirty) setDiagnostics([]);
  }, [draft, isDirty]);

  const loadAll = useCallback(async () => {
    setLoading(true);
    try {
      const [
        {
          table,
          unavailable: flags,
          diagnostics: findings,
          defaultRules: defaults,
          notRoutableModels: blocked,
          allowedModels: allowed,
          agentsMayAskOutsideRouting,
        },
        info,
      ] = await Promise.all([routing.getRouting(), routing.providers()]);
      setSwitches(switchesFrom(blocked, allowed));
      setAgentsMayAskState(agentsMayAskOutsideRouting);
      setServerTable(table);
      setDraft(clone(table));
      setUnavailable(flags);
      setDiagnostics(findings);
      setDefaultRules(defaults);
      setProvidersInfo(info.providers);
      setRoles(info.roles);
    } catch (err) {
      toast.error(`Couldn't load routing: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setLoading(false);
    }
  }, [routing]);

  useEffect(() => {
    if (status === "connected") void loadAll();
  }, [status, loadAll]);

  // Auto-save: the table saves itself shortly after the last edit (operator
  // call 2026-06-12 -- an explicit Apply was too easy to miss, and an
  // "unsaved" rule silently never fired). Errors surface as toasts and the
  // draft stays dirty, so the next edit retries the save.
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (loading || !isDirty) return;
    if (saveTimer.current) clearTimeout(saveTimer.current);
    const snapshot = draft;
    saveTimer.current = setTimeout(() => {
      setSaving(true);
      routing
        .setTable(snapshot)
        .then(({ diagnostics: findings }) => {
          setServerTable(clone(snapshot));
          setDiagnostics(findings);
          toast.success("Routing saved — applies to the next message.", {
            id: "routing-autosave",
          });
        })
        .catch((err) => {
          if (err instanceof RoutingSetError) setDiagnostics(err.diagnostics);
          toast.error(`Couldn't save routing: ${err instanceof Error ? err.message : String(err)}`);
        })
        .finally(() => setSaving(false));
    }, 600);
    return () => {
      if (saveTimer.current) clearTimeout(saveTimer.current);
    };
  }, [draft, isDirty, loading, routing]);

  const modalOpen = editingRuleIdx !== null || confirmDeleteIdx !== null || newRule !== null;

  // Follow EXTERNAL writes live: the routing tool (LLM set_rule/set_agent/
  // set_default), another browser tab, or the simulator's store all emit
  // route.table_updated through routing.set. Refetch silently -- but only
  // when the local draft is clean and no modal is open: a dirty draft is an
  // in-flight operator edit and wins until its auto-save lands (which emits
  // its own table_updated; by then draft == server and the refetch is a
  // no-op).
  const externalRefetchGuard = useRef({ dirty: false, saving: false, modalOpen: false });
  externalRefetchGuard.current = {
    dirty: isDirty,
    saving,
    modalOpen,
  };
  useEffect(() => {
    if (status !== "connected") return;
    const unsub = gw.on("routing.event", (event: unknown) => {
      const type = (event as { type?: string } | undefined)?.type;
      // A model was just flagged unavailable (compile drop or dispatch
      // feedback): refresh the flags so "Ignored" pills appear live. Flags
      // are display state, not the operator's draft, so no dirty guard.
      if (type === "route.model_unavailable") {
        routing
          .getRouting()
          .then(({ unavailable: flags, diagnostics: findings }) => {
            setUnavailable(flags);
            setDiagnostics(findings);
          })
          .catch(() => {});
        return;
      }
      if (type !== "route.table_updated") return;
      const guard = externalRefetchGuard.current;
      if (guard.dirty || guard.saving || guard.modalOpen) {
        // The switches are display state with their own write: follow them
        // even while an edit of the table is in flight.
        routing
          .getRouting()
          .then(({ notRoutableModels: blocked, allowedModels: allowed, agentsMayAskOutsideRouting }) => {
            setSwitches(switchesFrom(blocked, allowed));
            setAgentsMayAskState(agentsMayAskOutsideRouting);
          })
          .catch(() => {});
        return;
      }
      routing
        .getRouting()
        .then(({ table, unavailable: flags, diagnostics: findings, defaultRules: defaults, notRoutableModels: blocked, allowedModels: allowed, agentsMayAskOutsideRouting }) => {
          setSwitches(switchesFrom(blocked, allowed));
          setAgentsMayAskState(agentsMayAskOutsideRouting);
          setUnavailable(flags);
          setDiagnostics(findings);
          setDefaultRules(defaults);
          setServerTable((prev) =>
            JSON.stringify(prev) === JSON.stringify(table) ? prev : table,
          );
          setDraft((prev) =>
            JSON.stringify(prev) === JSON.stringify(table) ? prev : clone(table),
          );
        })
        .catch(() => {});
    });
    return () => unsub();
  }, [status, gw, routing]);

  // Write one chat model's switch. True when it was written; the failure is
  // told here, once, and the switches stay as they were.
  const setModelSwitch = useCallback(
    async (modelKey: string, value: ChatModelSwitch, asked?: readonly CoveredAccount[]): Promise<boolean> => {
      try {
        await routing.setModelSwitch(modelKey, value, "chat", asked);
        setSwitches((prev) => withSwitch(prev, modelKey, value));
        return true;
      } catch (err) {
        toast.error(`Couldn't change the model's switch: ${err instanceof Error ? err.message : String(err)}`);
        return false;
      }
    },
    [routing],
  );

  // Write a provider's accounts' place for chat: each stored account used automatically, or only when picked.
  // Switching the last one off also takes away the models allowed from it, which the answer names.
  // A billing refusal continues across remaining accounts so the caller can re-ask only for refused ones.
  const setAccountChat = useCallback(
    async (
      provider: string,
      on: boolean,
      options?: SetAccountChatOptions,
    ): Promise<{ ok: boolean; refused: AccountChatRefusal[] }> => {
      const targetIds = options?.profileIds
        ? [...options.profileIds]
        : providerProfileIds(provider, connectedProviders);
      const cleared: string[] = [];
      const refused: AccountChatRefusal[] = [];
      let succeededAny = false;
      try {
        for (const profileId of targetIds) {
          try {
            const answer = await setUsedForPlace(gw, {
              profileId,
              kind: "chat",
              place: on ? "routable" : "not_routable",
              ...(on && options?.shown ? { shown: options.shown } : {}),
            });
            cleared.push(...answer.clearedAllowed);
            succeededAny = true;
          } catch (err) {
            if (err instanceof UsedForBillingChangedError) {
              refused.push({ profileId, phrase: err.phrase });
              continue;
            }
            throw err;
          }
        }
        if (cleared.length > 0) setSwitches((prev) => cleared.reduce((next, key) => withSwitch(next, key, null), prev));
        if (succeededAny || refused.length > 0) {
          refreshConnectedModels(gw);
        }
        return { ok: refused.length === 0, refused };
      } catch (err) {
        if (cleared.length > 0) setSwitches((prev) => cleared.reduce((next, key) => withSwitch(next, key, null), prev));
        if (succeededAny || refused.length > 0 || isBillingChangedFailure(err)) {
          refreshConnectedModels(gw);
        }
        toast.error(`Couldn't change the account's place for chat: ${err instanceof Error ? err.message : String(err)}`);
        return { ok: false, refused };
      }
    },
    [gw, connectedProviders],
  );

  const updateRule = useCallback((index: number, next: RoutingRule) => {
    setDraft((prev) => {
      const rules = [...(prev.rules ?? [])];
      rules[index] = next;
      return { ...prev, rules };
    });
  }, []);

  const handleRuleDrop = useCallback(
    (targetIdx: number) => {
      const srcIdx = dragSrc.current;
      dragSrc.current = null;
      setDragging(null);
      setOverIdx(null);
      if (srcIdx === null || srcIdx === targetIdx) return;
      setDraft((prev) => {
        const rules = [...(prev.rules ?? [])];
        const [moved] = rules.splice(srcIdx, 1);
        rules.splice(targetIdx, 0, moved);
        return { ...prev, rules };
      });
    },
    [],
  );

  const defaultChain = listRefModels(draft, draft.default);
  const rules = draft.rules ?? [];
  const globalDiagnostics = diagnostics.filter((diagnostic) => diagnostic.ruleIndex === undefined);

  // The EFFECTIVE default-context route (routing.test with an empty context):
  // powers both the implicit-default banner (no chain configured) and the
  // dropped-entries warning (a configured chain the compiler shrank). The
  // resolver reports what it actually skipped via route.dropped, so this
  // never has to guess client-side. Re-resolves on routing events (e.g. the
  // operator drags the provider order, or a model gets flagged).
  const [defaultRoute, setDefaultRoute] = useState<ResolvedRoute | null>(null);
  // A default routed by need names no model, but it is configured.
  const defaultNeed = draft.default && "need" in draft.default ? draft.default.need : undefined;
  const noDefaultConfigured = !loading && defaultChain.length === 0 && defaultNeed === undefined;
  useEffect(() => {
    if (status !== "connected") return;
    let cancelled = false;
    const fetchDefaultRoute = () => {
      routing
        .test({})
        .then((route) => {
          if (!cancelled) setDefaultRoute(route);
        })
        .catch(() => {});
    };
    fetchDefaultRoute();
    const unsub = gw.on("routing.event", (event: unknown) => {
      const type = (event as { type?: string } | undefined)?.type;
      if (type && type !== "route.resolved") fetchDefaultRoute();
    });
    return () => {
      cancelled = true;
      unsub();
    };
  }, [status, routing, gw]);
  const { implicitDefault, noProviderConnected, effectiveDefaultChainLength } = describeDefaultRoute(defaultRoute);
  const allOffInArc =
    noProviderConnected && allAccountsOffInArc({ models: connectedModels, providers: connectedProviders });
  // What the operator can SEE on the rows below, counted through the same
  // derivation those rows render from. The old banner counted only the route
  // resolution's compile drops, so a chain with two ignored models and two
  // whose accounts the operator had turned off announced "2" above four
  // visibly unusable rows. A summary that disagrees with its own list is the
  // doctrine violation this whole lane exists to prevent.
  const defaultChainStates = defaultChain.map((ref) => ({
    ref,
    ...resolveChainEntryState({ ref, models: connectedModels, flags: unavailable, now: Date.now() }),
  }));
  const defaultBlocked = defaultChainStates.filter((entry) => entry.blocked);
  const defaultCooling = defaultChainStates.filter((entry) => !entry.blocked && entry.cooling);
  const BLOCKED_REASON_WORDS: Record<string, string> = {
    ignored: "ignored",
    unavailable: "unavailable",
    off: "off (accounts)",
    locked: "locked out",
  };
  // "2 ignored, 2 off (accounts)" -- grouped by level so the number is not
  // just right but explains itself.
  const defaultBlockedBreakdown = Object.entries(
    defaultBlocked.reduce<Record<string, number>>((acc, entry) => {
      const key = entry.summary ?? "unavailable";
      acc[key] = (acc[key] ?? 0) + 1;
      return acc;
    }, {}),
  )
    .map(([key, count]) => `${count} ${BLOCKED_REASON_WORDS[key] ?? key}`)
    .join(", ");

  if (loading) {
    return (
      <div className="bg-card shadow-surface rounded-xl p-6">
        <Loader2 className="w-5 h-5 animate-spin text-muted-foreground" />
      </div>
    );
  }

  const assistCta =
    subTab === "effort"
      ? {
          promptId: "review-effort-defaults",
          text: "Ask Arc to review your effort defaults and recommend a balanced setup.",
          button: "Review Effort",
        }
      : {
          promptId: "make-routing-rule",
          text: "Ask Arc to automatically configure routing for you.",
          button: "Configure Now",
        };

  return (
    <div className="space-y-6">

      <div className="grid grid-cols-1 lg:grid-cols-3 lg:gap-x-14 gap-6 items-start">
      {/* When the assist panel is open the right-column CTA hides AND its
          column is reclaimed -- the table spans the full grid next to the
          chat. */}
      <div className={`${assistOpen ? "lg:col-span-3" : "lg:col-span-2"} space-y-6`}>

      {/* ── Default: the catch-all chain ──────────────────── */}
      {showDefault && (
        <section id="routing-default-strategy" data-routing-section="default-strategy" className="space-y-4">
          {viewMode === "chat-and-rules" && (
            <div>
              <h2 className="text-base font-semibold text-foreground">Default strategy</h2>
              <p className="text-xs text-muted-foreground">
                Set an explicit model chain, let Auto pick, or leave the list empty to follow Default Pool account order.
              </p>
            </div>
          )}
          {(defaultBlocked.length > 0 || defaultCooling.length > 0) && (
            <Notice tone="warning" accent>
              <TriangleAlert aria-hidden="true" />
              {defaultBlocked.length > 0 && (
                <NoticeText>
                  <span className="font-semibold">
                    {defaultBlocked.length === 1
                      ? "One model in this chain won't serve"
                      : `${defaultBlocked.length} models in this chain won't serve`}
                  </span>
                  {` — ${defaultBlockedBreakdown}: `}
                  <span className="font-mono">
                    {defaultBlocked
                      .map((entry) =>
                        formatChainRefDisplay(entry.ref, {
                          models: connectedModels,
                          providers: connectedProviders,
                        }),
                      )
                      .join(", ")}
                  </span>
                  .
                </NoticeText>
              )}
              {defaultCooling.length > 0 && (
                <NoticeText>
                  {defaultCooling.length === 1
                    ? "One model is cooling down and should come back on its own: "
                    : `${defaultCooling.length} models are cooling down and should come back on their own: `}
                  <span className="font-mono">
                    {defaultCooling
                      .map((entry) =>
                        formatChainRefDisplay(entry.ref, {
                          models: connectedModels,
                          providers: connectedProviders,
                        }),
                      )
                      .join(", ")}
                  </span>
                  .
                </NoticeText>
              )}
              <NoticeText className="text-muted-foreground">
                {effectiveDefaultChainLength !== null && effectiveDefaultChainLength <= 1
                  ? "Your effective chain has no fallback: if the remaining model's provider hits a rate limit or cooldown, runs fail instead of switching model. Each entry above says why it is off — unignore it in model information, turn its accounts back on under Admin → Accounts & Pools, or replace it."
                  : "Each entry above says why it is off — unignore it in model information, turn its accounts back on under Admin → Accounts & Pools, or replace it."}
              </NoticeText>
            </Notice>
          )}
          {!loading && defaultNeed && (
            <Notice tone="info" accent data-routing-default-need={defaultNeed}>
              <Info aria-hidden="true" />
              <NoticeText>
                The default picks the {defaultNeed} model: the best graded model among your connected providers,
                chosen on every call. Now:
                {implicitDefault ? (
                  <span className="font-mono font-semibold"> {implicitDefault}</span>
                ) : (
                  " resolving…"
                )}
              </NoticeText>
              <NoticeText className="text-muted-foreground">
                Add a model below to replace it with an explicit chain.
              </NoticeText>
            </Notice>
          )}
          {noDefaultConfigured && (
            <Notice tone="info" accent data-routing-follow-default-pool>
              <Info aria-hidden="true" />
              <NoticeText>
                Following <span className="font-semibold">Default Pool</span> account order — no explicit default chain is set, so the first ready account serves:
                {implicitDefault ? (
                  <span className="font-mono font-semibold"> {implicitDefault}</span>
                ) : allOffInArc ? (
                  " none yet, because every account is off in Arc. Switch one on under Accounts & Pools."
                ) : noProviderConnected ? (
                  " none yet, because no account is connected. Connect one under Accounts & Pools."
                ) : (
                  " resolving…"
                )}
              </NoticeText>
              <NoticeText className="text-muted-foreground">
                Drag account priority or manage pools in{" "}
                <Link to="/admin/accounts" className="font-medium text-foreground underline underline-offset-2">
                  Accounts &amp; Pools
                </Link>
                , or add models below to set an explicit default chain.
              </NoticeText>
            </Notice>
          )}
          <AgentModelsDefault
            autoPick={isAutoPick(draft.default)}
            onAutoPick={(on) => setDraft((prev) => withDefaultAutoPick(prev, on))}
            autoNote={draft.autoNote ?? ""}
            onAutoNote={(note) => setDraft((prev) => withAutoNote(prev, note))}
            chain={defaultChain}
            onChainChange={(models) => setDraft((prev) => withDefaultChain(prev, models))}
            connectedModels={connectedModels}
            connectedProviders={connectedProviders}
            saving={saving}
            unavailableModels={unavailable}
            switches={switches}
            onSetSwitch={setModelSwitch}
            onSetAccountChat={setAccountChat}
            agentsMayAsk={agentsMayAsk}
            onAgentsMayAsk={async (on) => setAgentsMayAskState(await routing.setAgentsMayAsk(on))}
          />
        </section>
      )}

      {/* ── Effort: instance-wide defaults ───────────────── */}
      {showEffort && (
        <DefaultEffortCard connectedModels={connectedModels} connectedProviders={connectedProviders} />
      )}

      {/* ── Advanced Routing: rules, lists ──────── */}
      {showRules && (
        <section id="routing-rules" data-routing-section="rules" className={cn("space-y-4", viewMode === "chat-and-rules" && "pt-4 border-t border-border/60")}>
          {viewMode === "chat-and-rules" && (
            <div>
              <h2 className="text-base font-semibold text-foreground">Advanced Routing rules</h2>
              <p className="text-xs text-muted-foreground">
                Send specific agents, pools, projects, surfaces, or tasks to their own model chain. First matching rule wins.
              </p>
            </div>
          )}
          <div className="space-y-4">
            <ListScopeNote scope="advanced-routing">
              A chat's own pick comes before every rule, and the first rule that matches a run serves it.
            </ListScopeNote>
            <RoutingDiagnostics diagnostics={globalDiagnostics} />
            {rules.length === 0 ? (
              <div className="rounded-lg border border-dashed border-border px-4 py-6 text-center">
                <p className="text-sm text-muted-foreground">
                  No rules. Everything uses the default order.
                </p>
              </div>
            ) : (
              <div className={MODEL_LIST_CONTAINER}>
                {rules.map((rule, i) => {
                  const chain = listRefModels(draft, rule.use);
                  // A pick by need or a role names no model but still routes.
                  const catalogueRoute = catalogueRouteLabel(rule.use);
                  const ruleDiagnostics = diagnostics.filter(
                    (diagnostic) => diagnostic.ruleIndex === i,
                  );
                  // A rule with no models can never fire (the runtime compiler
                  // skips it) -- render it inert and keep the switch off so an
                  // "enabled" empty rule can't masquerade as active.
                  const emptyChain = chain.length === 0 && catalogueRoute === undefined;
                  const enabled = rule.enabled !== false && !emptyChain;
                  const ruleHarnesses = chainHarnesses(chain);
                  const singleUniformHarness =
                    ruleHarnesses.length === 1 &&
                    chain.length > 0 &&
                    chain.every((raw) => parseChainEntryRef(raw).harness === ruleHarnesses[0]);
                  const isDraggingThis = dragging === i;
                  const isOver = overIdx === i && dragging !== null && dragging !== i;
                  return (
                    <div
                      key={rule.id}
                      draggable
                      onDragStart={() => {
                        dragSrc.current = i;
                        setDragging(i);
                      }}
                      onDragOver={(e) => {
                        e.preventDefault();
                        setOverIdx(i);
                      }}
                      onDrop={() => handleRuleDrop(i)}
                      onDragEnd={() => {
                        dragSrc.current = null;
                        setDragging(null);
                        setOverIdx(null);
                      }}
                      className={cn(
                        "flex flex-wrap items-center gap-2 px-3 py-2.5 transition-colors",
                        MODEL_ROW_DIVIDER,
                        isDraggingThis
                          ? MODEL_ROW_DRAGGING_FILL
                          : isOver
                            ? MODEL_ROW_DRAG_OVER_FILL
                            : MODEL_ROW_HOVER_FILL,
                        !isDraggingThis && "cursor-grab active:cursor-grabbing",
                        !enabled && "opacity-60",
                      )}
                    >
                      <div className="shrink-0 text-muted-foreground/40 hover:text-muted-foreground transition-colors">
                        <GripVertical className="w-4 h-4" />
                      </div>

                      <span className="shrink-0 w-5 h-5 rounded text-[11px] font-bold flex items-center justify-center bg-muted text-muted-foreground/50">
                        {i + 1}
                      </span>

                      <div className="flex-1 min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-sm font-medium text-foreground truncate">
                            {(() => {
                              // Lead with the human scenario name where the
                              // conditions match one; raw sentences only for
                              // genuinely custom rules.
                              const scenario = matchScenario(rule.when);
                              if (scenario) return scenario.label;
                              const agentId = matchAgentScenario(rule.when);
                              if (agentId) return `Agent is ${predicateValueLabel("agent", agentId)}`;
                              return rule.when
                                .map((pred) => {
                                  const label =
                                    providersInfo.find((p) => p.id === pred.provider)?.label ??
                                    pred.provider;
                                  const op =
                                    (pred.op ?? "eq") === "eq"
                                      ? "is"
                                      : (pred.op ?? "eq") === "in"
                                        ? "is any of"
                                        : "matches";
                                  const value = Array.isArray(pred.value)
                                    ? pred.value
                                        .map((v) => humanPredicateValue(pred.provider, v))
                                        .join(", ")
                                    : humanPredicateValue(pred.provider, pred.value);
                                  return `${label} ${op} ${value}`;
                                })
                                .join(" and ");
                            })()}
                          </span>
                          {rule.role && (
                            <span className="shrink-0 inline-flex px-1.5 py-0.5 rounded bg-primary/10 text-primary text-[10px] font-medium">
                              {rule.role}
                            </span>
                          )}
                          {ruleHarnesses.map((harnessId) => {
                            const opt = runOnOption(harnessId);
                            return (
                              <span
                                key={harnessId}
                                data-rule-run-on-badge={harnessId}
                                className={cn(HARNESS_PILL_BASE, HARNESS_STATUS_MUTED_CLASS)}
                              >
                                {opt.logoId ? (
                                  <HarnessLogo id={opt.logoId} name={opt.label} className="h-3 w-3" />
                                ) : (
                                  <Sparkles className="h-3 w-3 shrink-0" aria-hidden="true" />
                                )}
                                <span>Run on: {opt.badgeLabel}</span>
                              </span>
                            );
                          })}
                        </div>
                        <div className="flex items-center gap-2 mt-0.5">
                          <span className="text-[11px] text-muted-foreground font-mono truncate">
                            {catalogueRoute ??
                              (chain.length > 0 ? (
                                <ChainRefs
                                  refs={chain}
                                  accountKindOf={chainAccountKind}
                                  models={connectedModels}
                                  providers={connectedProviders}
                                  stripHarness={singleUniformHarness}
                                />
                              ) : (
                                "(no models)"
                              ))}
                          </span>
                        </div>
                      </div>

                      <ModelCapabilityBadges
                        capabilities={chainCapabilities(chain, connectedModels)}
                      />

                      <Switch
                        checked={enabled}
                        disabled={saving || emptyChain}
                        onCheckedChange={(checked) =>
                          updateRule(i, { ...rule, enabled: checked ? undefined : false })
                        }
                        onClick={(e) => e.stopPropagation()}
                        title={
                          emptyChain
                            ? "This rule has no models — add models to enable it"
                            : enabled
                              ? "Rule is on"
                              : "Rule is off"
                        }
                      />

                      <button
                        onClick={() => setEditingRuleIdx(i)}
                        disabled={saving}
                        className="p-1.5 rounded text-muted-foreground hover:text-foreground hover:bg-accent transition-colors shrink-0 disabled:opacity-50"
                        title="Edit rule"
                      >
                        <Pencil className="w-3.5 h-3.5" />
                      </button>

                      <button
                        onClick={() => setConfirmDeleteIdx(i)}
                        disabled={saving}
                        className="p-1.5 rounded text-muted-foreground hover:text-destructive hover:bg-destructive/10 transition-colors shrink-0 disabled:opacity-50"
                        title="Delete rule"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>

                      <RoutingDiagnostics
                        diagnostics={ruleDiagnostics}
                        compact
                        className="basis-full pl-7 pt-1"
                      />
                    </div>
                  );
                })}
              </div>
            )}

            <button
              // Compose the new rule in the modal; it is only appended to the
              // draft on Done. Cancel discards it -- nothing is saved.
              onClick={() =>
                setNewRule({
                  id: newRuleId(rules),
                  when: [{ provider: "agent", value: agents[0]?.id ?? "" }],
                  use: { models: defaultChain.slice(0, 1) },
                })
              }
              disabled={saving}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-primary text-primary-foreground text-sm font-medium hover:bg-primary/90 transition-colors disabled:opacity-50"
            >
              <Plus className="w-3.5 h-3.5" />
              Add rule
            </button>

            <DefaultRulesList
              defaultRules={defaultRules}
              saving={saving}
              onOverride={(rule) =>
                setNewRule({
                  id: newRuleId(rules),
                  when: [
                    rule.surface !== undefined
                      ? { provider: "surface", value: rule.surface }
                      : { provider: "scope", value: rule.scope ?? "" },
                  ],
                  use: { need: rule.need },
                })
              }
            />
          </div>

          {SHOW_NAMED_LISTS && Object.keys(draft.lists ?? {}).filter(
            (id) => !(draft.default && "list" in draft.default && draft.default.list === id),
          ).length > 0 && (
            <div className="bg-card shadow-surface rounded-xl p-6 space-y-5">
              <div>
                <h2 className="text-base font-semibold text-foreground mb-0.5">Named Lists</h2>
                <p className="text-xs text-muted-foreground">
                  Reusable chains that rules can point at.
                </p>
              </div>
              {Object.entries(draft.lists ?? {})
                .filter(
                  ([id]) => !(draft.default && "list" in draft.default && draft.default.list === id),
                )
                .map(([id, list]) => (
                  <ModelRoutingEditor
                    key={id}
                    compact
                    label={list.label ?? id}
                    subtitle={`list: ${id}`}
                    modelList={list.models}
                    onChange={(models) =>
                      setDraft((prev) => ({
                        ...prev,
                        lists: { ...prev.lists, [id]: { ...list, models } },
                      }))
                    }
                    connectedModels={connectedModels}
                    connectedProviders={connectedProviders}
                    saving={saving}
                    unavailableModels={unavailable}
                  />
                ))}
            </div>
          )}
        </section>
      )}

      {/* ── Simulate & "What decides?" trace ──────────────── */}
      {showSimulate && (
        <section id="routing-simulate" data-routing-section="simulate" className={cn("space-y-4", viewMode === "chat-and-rules" && "pt-4 border-t border-border/60")}>
          {viewMode === "chat-and-rules" && (
            <div>
              <h2 className="text-base font-semibold text-foreground">Simulate &amp; “What decides?”</h2>
              <p className="text-xs text-muted-foreground">
                Inspect the exact resolution order for any agent, pool, project, or surface without sending a message.
              </p>
            </div>
          )}
          <SimulateBox
            agents={agents}
            accountKindOf={chainAccountKind}
            pools={pools}
            projects={projects}
            table={draft}
            connectedModels={connectedModels}
            connectedProviders={connectedProviders}
            unavailable={unavailable}
            initialRoute={defaultRoute}
          />
        </section>
      )}

      {/* Changes auto-save (debounced); a quiet indicator beats a missable Apply. */}
      {saving && (
        <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <Loader2 className="w-3 h-3 animate-spin" />
          Saving…
        </div>
      )}
      </div>

      {/* Right column: agents can do this too. Hidden while the assist panel
          is open -- the panel IS that affordance, and the freed width lets the
          routing table breathe next to the chat. */}
      {!assistOpen && (
      <div
        className="search-border-glow rounded-2xl border border-brand-icon/25 bg-brand-icon/5"
        // A pop-up blurs the whole page behind it, and a glow that turns there has the blur drawn again every frame.
        data-glow-paused={modalOpen || undefined}
      >
        {/* z-[1] keeps the content above the glow's ::after overlay (the
            class also owns its host's position -- fine here, in-flow). */}
        <div className="relative z-[1] flex flex-col items-center text-center gap-4 px-6 py-8">
          <img
            src={PLAYER_ONE_MARK_DATA_URI}
            alt=""
            aria-hidden
            draggable={false}
            className="w-14 h-14 select-none"
          />
          <p className="text-base font-medium text-foreground max-w-[24ch]">
            {assistCta.text}
          </p>
          {/* Opens the site-assist panel in place (Site context attached)
              instead of navigating away to the main chat. */}
          <AssistPromptButton
            promptId={assistCta.promptId}
            title={
              subTab === "effort"
                ? "Review effort defaults in the side panel"
                : "Set up routing together in the side panel"
            }
            icon={<Wand2 className="w-4 h-4 shrink-0" />}
            className="flex items-center gap-2 px-6 py-3 rounded-full bg-primary text-primary-foreground text-sm font-semibold shadow-md hover:bg-primary/90 hover:scale-[1.04] active:scale-[0.98] transition-all"
          >
            {assistCta.button}
          </AssistPromptButton>
        </div>
      </div>
      )}
      </div>

      {editingRuleIdx !== null && rules[editingRuleIdx] && (
        <RuleEditModal
          rule={rules[editingRuleIdx]}
          table={draft}
          providers={providersInfo}
          roles={roles}
          agents={agents}
          pools={pools}
          projects={projects}
          unavailableModels={unavailable}
          switches={switches}
          onSetSwitch={setModelSwitch}
          onSave={(next) => updateRule(editingRuleIdx, next)}
          onClose={() => setEditingRuleIdx(null)}
        />
      )}

      {newRule && (
        <RuleEditModal
          rule={newRule}
          table={draft}
          providers={providersInfo}
          roles={roles}
          agents={agents}
          pools={pools}
          projects={projects}
          unavailableModels={unavailable}
          switches={switches}
          onSetSwitch={setModelSwitch}
          title="Add Rule"
          // Commit only on Done; closing (Cancel or X) discards the rule.
          onSave={(next) =>
            setDraft((prev) => ({ ...prev, rules: [...(prev.rules ?? []), next] }))
          }
          onClose={() => setNewRule(null)}
        />
      )}

      {confirmDeleteIdx !== null &&
        rules[confirmDeleteIdx] &&
        createPortal(
          <div className="fixed inset-0 z-[210] flex items-center justify-center p-4">
            <div
              className="absolute inset-0 bg-background/80 backdrop-blur-sm"
              onClick={() => setConfirmDeleteIdx(null)}
            />
            <div className="relative w-full max-w-md bg-card border border-border rounded-xl shadow-xl p-6 space-y-5 animate-in fade-in zoom-in-95 duration-150">
              <div className="space-y-1.5">
                <h3 className="text-[15px] font-bold text-foreground">Delete this rule?</h3>
                <p className="text-sm text-muted-foreground leading-relaxed">
                  Runs that matched it will fall through to the next rule or the default order.
                  This takes effect when you Apply.
                </p>
              </div>
              <div className="flex items-center justify-end gap-2">
                <button
                  onClick={() => setConfirmDeleteIdx(null)}
                  className="px-4 py-2 rounded-lg border border-border text-sm font-medium text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
                >
                  Cancel
                </button>
                <button
                  onClick={() => {
                    const idx = confirmDeleteIdx;
                    setConfirmDeleteIdx(null);
                    setDraft((prev) => ({
                      ...prev,
                      rules: (prev.rules ?? []).filter((_, j) => j !== idx),
                    }));
                  }}
                  className="flex items-center gap-1.5 px-4 py-2 rounded-full bg-destructive text-destructive-foreground text-sm font-semibold hover:bg-destructive/90 transition-colors"
                >
                  <Trash2 className="w-4 h-4" />
                  Delete
                </button>
              </div>
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}
