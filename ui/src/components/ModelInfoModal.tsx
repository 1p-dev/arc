import { modelKey as buildModelKey } from "@/lib/modelKey";
import { createPortal } from "react-dom";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Info, Loader2, X } from "lucide-react";
import { toast } from "sonner";
import { QuietScroller } from "@/components/QuietScroller";
import { AccountKindLabel } from "@/components/AccountKindLabel";
import { ModelCapabilityBadges, describeModelCapabilities } from "@/components/ModelCapabilityBadges";
import { displayModelName, formatReleaseDate, resolveProviderFamily } from "@/components/modelProviders";
import { formatContextWindow } from "@/components/ModelPickerModal";
import { meaningIndexIgnoreNote, skipState, type SkipAction } from "@/components/model-ignore-words";
import { Button } from "@/components/ui/button";
import { useProviderUsage } from "@/gateway/jobsApi";
import { formatProviderUsageBalance } from "@/gateway/providerUsage";
import { useModelPurposes, type PurposeLists } from "@/gateway/modelPurposesApi";
import { useRoutingApi, type RoutingUnavailableModel } from "@/gateway/routing";
import { ExtraUsageRow } from "@/components/ExtraUsageRow";
import { UsageBar } from "@/components/UsageBar";
import type { AccountKind } from "@/lib/accountKind";
import { formatPoolPlanLabel } from "@/lib/accountPoolDisplay";
import { availabilityToneClasses, isModelSwitchedOff } from "@/lib/modelAvailability";
import { hasPoolPlacedRefusal } from "@/lib/pickerProviderState";
import { useGateway } from "@/gateway/hooks";
import type {
  GlobalGradeName,
  ModelChoice,
  ModelGlobalGrades,
  ModelGrades,
  ModelProviderGrades,
} from "@/monitors/hooks";

// The one place a model's information is shown IN FULL: identity, window,
// release, every capability tag with its explanation, and the long
// description. Opened from the info button that every model list row carries
// (chat picker, model picker, routing chains) so the answer to "what is this
// model?" is always one click away and always the same.

export function ModelInfoButton(props: {
  onClick: () => void;
  className?: string;
  /** Red treatment when the model carries a warning flag (non-agentic). */
  warning?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        props.onClick();
      }}
      onMouseDown={(e) => e.stopPropagation()}
      draggable={false}
      title="Model information"
      aria-label="Model information"
      className={
        props.className ??
        (props.warning
          ? "shrink-0 p-1.5 rounded-full text-white bg-red-600 hover:bg-red-700 transition-colors"
          : "shrink-0 p-1.5 rounded-full text-muted-foreground hover:text-brand-icon hover:bg-muted/60 transition-colors")
      }
    >
      <Info className="w-4 h-4" strokeWidth={2.25} />
    </button>
  );
}

/** The plan's name after the account's; a reading can send the provider's code for it. */
function UsagePlan({ provider, usagePlan }: { provider: string; usagePlan: string | undefined }) {
  const plan = formatPoolPlanLabel({ provider }, usagePlan);
  return plan ? <span>· {plan}</span> : null;
}

/**
 * CURRENT usage for the accounts behind this model's provider (operator:
 * "can those modals also include the current usage meters if available?").
 *
 * Deliberately NOT the row's "High usage" / "Average usage" chip: that is a
 * static RELATIVE COST rating from the catalogue ("burns quota faster than
 * its siblings"), not consumption. Rendering it as a meter would state a
 * number we do not have. This reads the same per-account usage snapshots the
 * header chips and the providers page use -- one source, real windows.
 *
 * "If available" is load-bearing: no snapshot, no windows, nothing renders.
 * An empty meter would read as zero usage, which is a different claim from
 * "not reported".
 *
 * The BAR itself is shared (`components/UsageBar`), so a percentage shows the
 * same colour here as in the header and the composer panel. This component
 * owns only the grouping around it: which accounts, their plan and label,
 * whether the snapshot is stale, and the prepaid balance some providers
 * report instead of a quota.
 */
function ProviderUsageMeters({ provider }: { provider: string }) {
  const { data } = useProviderUsage();
  const snapshots = (data?.providers ?? []).filter(
    (snapshot) => snapshot.provider === provider && (snapshot.windows?.length || snapshot.balance),
  );
  if (snapshots.length === 0) {
    return null;
  }
  return (
    <div className="space-y-3 rounded-lg border border-border bg-muted/30 px-3.5 py-3">
      <p className="text-xs font-semibold text-foreground">Current usage</p>
      {snapshots.map((snapshot, index) => (
        <div key={snapshot.profileId ?? `${snapshot.provider}-${index}`} className="space-y-2">
          {(snapshot.accountLabel || snapshot.plan) && (
            <p className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
              {snapshot.accountLabel && <span className="font-medium">{snapshot.accountLabel}</span>}
              <UsagePlan provider={snapshot.provider} usagePlan={snapshot.plan} />
              {/* Retained from an older observation -- say so rather than
                  presenting a stale figure as the current one. */}
              {snapshot.stale && <span>· not refreshed just now</span>}
            </p>
          )}
          {snapshot.windows?.map((window) => (
            <UsageBar
              key={window.label}
              label={window.label}
              percent={window.usedPercent}
              resetAt={window.resetAt}
            />
          ))}
          <ExtraUsageRow snapshot={snapshot} />
          {snapshot.balance && (
            <p className="text-[11px] text-muted-foreground">
              {snapshot.balance.label}:{" "}
              <span className="font-medium text-foreground">
                {formatProviderUsageBalance(snapshot.balance)}
              </span>
            </p>
          )}
        </div>
      ))}
    </div>
  );
}

type GradeTile = { key: string; label: string; value: string; outOf: boolean; note: string };

/** A source the catalogue's grades come from, as models.rankingSources answers it. */
type RankingSource = {
  name: string;
  url: string;
  licence: string;
  /** The credit line, as the source asks for it. */
  credit: string;
  /** What it grades: "global" (a model's own grades), "power" or "speed". */
  covers: string[];
};

function GradeTiles({ tiles, group }: { tiles: GradeTile[]; group: "global" | "provider" }) {
  return (
    <div className="grid grid-cols-3 gap-2">
      {tiles.map((tile) => (
        <div
          key={tile.key}
          data-model-grade={tile.key}
          data-model-grade-group={group}
          className="rounded-lg border border-border bg-muted/30 px-3 py-2"
        >
          <p className="text-[11px] font-medium text-muted-foreground">{tile.label}</p>
          <p className="text-base font-semibold text-foreground">
            {tile.value}
            {tile.outOf && <span className="text-xs font-normal text-muted-foreground"> / 10</span>}
          </p>
          <p className="text-[11px] leading-snug text-muted-foreground">{tile.note}</p>
        </div>
      ))}
    </div>
  );
}

const GLOBAL_GRADE_LABELS: Array<[GlobalGradeName, string, string]> = [
  ["overall", "Overall", "across its benchmarks"],
  ["reasoning", "Reasoning", "maths, science and logic"],
  ["coding", "Coding", "writing and fixing code"],
  ["agent", "Agent", "tool-using, multi-step work"],
];

/** Where the model's own grades come from, in a sentence. */
function evidenceSentence(global: ModelGlobalGrades): string {
  const entries = Object.entries(global.evidence) as Array<[GlobalGradeName, string]>;
  const makers = entries.filter(([, kind]) => kind === "maker-reported").map(([name]) => name);
  if (makers.length === 0) {
    return "From independent benchmark results.";
  }
  if (makers.length === entries.length) {
    return "From the maker's own published results, until independent results are out.";
  }
  const named = makers.map((name) => GLOBAL_GRADE_LABELS.find(([key]) => key === name)?.[1] ?? name);
  const list = named.length > 1 ? `${named.slice(0, -1).join(", ")} and ${named.at(-1)}` : named[0];
  return `${list} from the maker's own published results; the rest from independent benchmark results.`;
}

/** What the relative cost was measured from, as the tile's note. */
const RELATIVE_COST_NOTES: Record<NonNullable<ModelProviderGrades["relativeCostBasis"]>, string> = {
  price: "against its other models",
  "plan-rate": "at the plan's rate, against its other models",
  "maker-price": "from the maker's list price: how fast it uses the plan",
  estimate: "an estimate from other providers' prices",
};

/** How fast it answers here, as a line: the figures a source states, and where they come from. */
function speedFactsLine(grades: ModelProviderGrades): string | undefined {
  const parts = [
    ...(grades.tokensPerSecond !== undefined ? [`about ${Math.round(grades.tokensPerSecond)} tokens a second`] : []),
    ...(grades.timeToFirstToken !== undefined
      ? [`${grades.timeToFirstToken.toFixed(1)} s to the first token`]
      : []),
  ];
  if (parts.length === 0) {
    return undefined;
  }
  const basis = grades.speedBasis === "claim" ? " (the provider's figure)" : grades.speedBasis === "measured" ? " (measured)" : "";
  const line = parts.join(", ");
  return `${line.charAt(0).toUpperCase()}${line.slice(1)}${basis}.`;
}

/** The ranking sources, fetched once per page load; a failure is retried at the next card. */
let rankingSourcesRequest: Promise<RankingSource[]> | undefined;

function useRankingSources(): RankingSource[] {
  const gateway = useGateway();
  const [sources, setSources] = useState<RankingSource[]>([]);
  useEffect(() => {
    let cancelled = false;
    rankingSourcesRequest ??= gateway.request("models.rankingSources", {}).then((response) => {
      const listed = (response.ok ? (response.payload as { sources?: unknown } | undefined)?.sources : undefined) ?? [];
      return Array.isArray(listed) ? (listed as RankingSource[]) : [];
    });
    rankingSourcesRequest.then(
      (list) => {
        if (!cancelled) setSources(list);
      },
      () => {
        rankingSourcesRequest = undefined;
      },
    );
    return () => {
      cancelled = true;
    };
  }, [gateway]);
  return sources;
}

/**
 * The catalogue's grades, 0 to 10 on one scale, in its two groups. "This
 * model": the model itself across every provider (overall, reasoning, coding
 * and agent, and its speed on the maker's own API), with where the grades come
 * from. "On <provider>": the model on this provider (power at its default
 * effort, cost from its list price, speed at its quickest setting, relative cost
 * against the provider's other models; on a plan this installation pays
 * nothing per token, so cost reads as in your plan). Then the sources, with their
 * credits.
 */
function ModelGradesBlock({
  grades,
  provider,
  subscription,
  hideCost = false,
}: {
  grades: ModelGrades;
  provider: string;
  subscription?: boolean;
  hideCost?: boolean;
}) {
  const sources = useRankingSources();
  const global = grades.global;
  const onProvider = grades.provider;
  const globalTiles: GradeTile[] = global
    ? [
        ...GLOBAL_GRADE_LABELS.flatMap(([key, label, note]): GradeTile[] => {
          const value = global[key];
          return value === undefined ? [] : [{ key, label, value: String(value), outOf: true, note }];
        }),
        ...(global.speed !== undefined
          ? [
              {
                key: "reference-speed",
                label: "Speed",
                value: String(global.speed),
                outOf: true,
                note: global.reference
                  ? `on ${resolveProviderFamily(global.reference.split("/")[0] ?? "").label}'s own API`
                  : "on the maker's own API",
              },
            ]
          : []),
      ]
    : [];
  const providerTiles: GradeTile[] = onProvider
    ? (() => {
        const cost = hideCost
          ? null
          : subscription === true
            ? // "Included" is an account kind (provided with Player One), never a cost.
              { value: "In your plan", note: "drawn from your plan" }
            : onProvider.cost === undefined
              ? { value: "Unknown", note: "No list price" }
              : onProvider.cost === 0
                ? { value: "0", note: "No per-token price" }
                : { value: String(onProvider.cost), note: "from its list price" };
        return [
          { key: "power", label: "Power", value: String(onProvider.power), outOf: true, note: "at its default effort" },
          ...(cost
            ? [{ key: "cost", label: "Cost", value: cost.value, outOf: /^\d+$/.test(cost.value), note: cost.note }]
            : []),
          { key: "speed", label: "Speed", value: String(onProvider.speed), outOf: true, note: "at its quickest setting" },
          ...(!hideCost && onProvider.relativeCost !== undefined
            ? [
                {
                  key: "relative-cost",
                  label: "Relative cost",
                  value: String(onProvider.relativeCost),
                  outOf: true,
                  note: RELATIVE_COST_NOTES[onProvider.relativeCostBasis ?? "price"],
                },
              ]
            : []),
        ];
      })()
    : [];
  const covered = new Set([...(global ? ["global"] : []), ...(onProvider ? ["power", "speed"] : [])]);
  const credited = sources.filter((source) => source.covers.some((cover) => covered.has(cover)));
  const speedFacts = onProvider ? speedFactsLine(onProvider) : undefined;
  return (
    <div className="space-y-3" data-model-grades>
      <div className="space-y-1.5" data-model-grades-global>
        <p className="text-xs font-semibold text-foreground">This model</p>
        {global && globalTiles.length > 0 ? (
          <>
            <GradeTiles tiles={globalTiles} group="global" />
            {Object.keys(global.evidence).length > 0 && (
              <p className="text-[11px] text-muted-foreground">{evidenceSentence(global)}</p>
            )}
          </>
        ) : (
          <p className="text-[11px] text-muted-foreground">No grades for the model itself yet.</p>
        )}
      </div>
      {onProvider && (
        <div className="space-y-1.5" data-model-grades-provider>
          <p className="text-xs font-semibold text-foreground">On {resolveProviderFamily(provider).label}</p>
          <GradeTiles tiles={providerTiles} group="provider" />
          {speedFacts && <p className="text-[11px] text-muted-foreground">{speedFacts}</p>}
        </div>
      )}
      <p className="text-[11px] text-muted-foreground">
        Graded 0 to 10 on one scale across every provider: 10 is the most capable, the dearest and the fastest.
      </p>
      {credited.length > 0 && (
        <p className="text-[11px] text-muted-foreground" data-model-grade-sources>
          Sources:{" "}
          {credited.map((source, index) => (
            <span key={source.name}>
              {index > 0 && "; "}
              <a href={source.url} target="_blank" rel="noreferrer" className="underline underline-offset-2">
                {source.credit}
              </a>{" "}
              ({source.licence})
            </span>
          ))}
        </p>
      )}
    </div>
  );
}

/** The note for the model Search chats by meaning is built on, while it is in use for that; undefined for any other. */
function meaningIndexNote(lists: PurposeLists | undefined, modelKey: string): string | undefined {
  // A row under Turned off is paused already, so ignoring it changes nothing there.
  const index = [...(lists?.routable ?? []), ...(lists?.notRoutable ?? [])].find((row) => row.meaningIndex);
  if (!index?.id || buildModelKey(index.provider, index.id) !== modelKey) return undefined;
  return meaningIndexIgnoreNote(Boolean(lists?.routable.some((row) => row.usable && row.key !== index.key)));
}

export function ModelInfoModal({
  model,
  subscription: subscriptionProp,
  accountKind,
  offInArc = false,
  onClose,
  container,
}: {
  model: ModelChoice;
  /** Served under a connected subscription plan -- no per-token API cost.
   *  Derived by the caller from the provider's onboard.status row and its
   *  catalogue account block (isSubscriptionServed in modelProviders). When
   *  absent, read from `accountKind`. */
  subscription?: boolean;
  /** The kind of account behind the model's provider ("API", "Subscription"
   *  or "Included"), read by the caller off the same row (accountKindFor in
   *  lib/providerAccountKind); shown beside the provider's name. */
  accountKind?: AccountKind;
  /** True when the picker group's placed account is switched off in Arc. */
  offInArc?: boolean;
  onClose: () => void;
  /**
   * Where to portal the modal. The page body by default. Pass the open sheet's
   * own element when opening from inside a modal drawer: the drawer turns off
   * pointer events, scrolling and focus for everything outside itself, so a
   * modal portalled to the body could not be clicked closed, scrolled or
   * focused. Inside the sheet it is part of the sheet.
   */
  container?: Element | null;
}) {
  const meta = model;
  const switchedOff = isModelSwitchedOff(model);
  const rowOffInArc = offInArc && !model.servedBy && (hasPoolPlacedRefusal(model) || switchedOff);
  const rowRefusedWithoutPlaced =
    offInArc && !model.servedBy && Boolean(model.servingRefusal) && !hasPoolPlacedRefusal(model);
  const hideCost = rowOffInArc || rowRefusedWithoutPlaced;
  const subscription = !hideCost && (subscriptionProp ?? accountKind === "subscription");
  const routing = useRoutingApi();
  // Both the Ignored lookup below and setModelIgnored use this one value, so
  // the read and the write cannot disagree. Idempotent per #491: a model id
  // that already carries its provider must not double the prefix, or the key
  // written here is one the router never reads.
  const modelKey = buildModelKey(model.provider, model.id);
  const titleId = useId();
  const [routingStatus, setRoutingStatus] = useState<"loading" | "ready" | "error">(
    "loading",
  );
  const [unavailableReason, setUnavailableReason] = useState<
    RoutingUnavailableModel["reason"] | undefined
  >();
  const [savingRouting, setSavingRouting] = useState(false);
  const ignored = unavailableReason === "operator_ignored";
  const skip = skipState(unavailableReason);
  const { purposes } = useModelPurposes();
  const indexNote =
    routingStatus === "ready" && unavailableReason === undefined
      ? meaningIndexNote(purposes?.purposes.embedding?.lists, modelKey)
      : undefined;
  // Does content still sit BELOW the pinned footer? Drives its top shadow, so
  // the shadow means "there is more to scroll past me" rather than decorating
  // the edge permanently. Re-checked after every render, not just on scroll
  // and mount: the usage meters arrive asynchronously and grow the body, and
  // a mount-time measurement would have been taken before they existed.
  const scrollRef = useRef<HTMLDivElement>(null);
  const [contentBelowFooter, setContentBelowFooter] = useState(false);
  const syncContentBelowFooter = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    // setState with an unchanged value bails out, so this cannot loop.
    setContentBelowFooter(el.scrollHeight - el.scrollTop - el.clientHeight > 1);
  }, []);
  useEffect(syncContentBelowFooter);
  const details = describeModelCapabilities({
    capabilities: model.capabilities,
    recommended: model.recommended,
    accountKind: hideCost ? undefined : accountKind,
  });

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  useEffect(() => {
    let cancelled = false;
    setRoutingStatus("loading");
    setUnavailableReason(undefined);
    routing.getRouting().then(
      ({ unavailable }) => {
        if (cancelled) return;
        setUnavailableReason(
          unavailable.find((entry) => entry.modelKey === modelKey)?.reason,
        );
        setRoutingStatus("ready");
      },
      () => {
        if (cancelled) return;
        setRoutingStatus("error");
      },
    );
    return () => {
      cancelled = true;
    };
  }, [modelKey, routing]);

  const handleSkipAction = async (action: SkipAction) => {
    if (routingStatus !== "ready" || savingRouting) return;
    setSavingRouting(true);
    try {
      await routing.setModelIgnored(modelKey, action.ignore);
      setUnavailableReason(action.ignore ? "operator_ignored" : undefined);
      toast.success(action.done(displayModelName(model)));
    } catch (error) {
      toast.error(
        `Couldn't ${action.label.toLowerCase()} model: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    } finally {
      setSavingRouting(false);
    }
  };

  return createPortal(
    // data-vaul-no-drag: inside a drawer, a swipe on the modal must scroll the
    // modal rather than drag the sheet away underneath it.
    // pointer-events-auto: over a sheet or dialog the body is pointer-events none, which this would inherit.
    <div data-vaul-no-drag className="pointer-events-auto fixed inset-0 z-[250] flex items-center justify-center p-4">
      <div className="absolute inset-0 bg-background/80 backdrop-blur-sm" onClick={onClose} />
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        // The body scrolls, not the dialog. When the dialog itself was the
        // scroll container the scrollbar ran its full height, past the header
        // and down the side of the Ignore bar -- track alongside two rows that
        // never move. A flex column with the overflow on the middle child puts
        // the bar against the content it actually scrolls.
        className="relative flex w-full max-w-lg max-h-[85vh] flex-col overflow-hidden bg-card border border-border rounded-xl shadow-xl animate-in fade-in zoom-in-95 duration-150"
      >
        <div className="flex shrink-0 items-center gap-2 px-5 py-3.5 border-b border-border bg-card">
          <span className="inline-flex w-7 h-7 rounded-full bg-brand-icon/[0.12] items-center justify-center">
            <Info className="w-4 h-4 text-brand-icon" strokeWidth={2.25} />
          </span>
          <span id={titleId} className="text-[15px] font-bold text-foreground flex-1 truncate">
            {displayModelName(model)}
          </span>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close model information"
            className="flex h-11 w-11 items-center justify-center rounded-full text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
            title="Close"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <QuietScroller
          ref={scrollRef}
          onScroll={syncContentBelowFooter}
          frameClassName="flex-auto"
          className="overflow-y-auto p-5 space-y-4"
        >
          <div className="flex items-center gap-1.5 flex-wrap">
            <ModelCapabilityBadges capabilities={model.capabilities} recommended={model.recommended} />
          </div>

          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-sm">
            <dt className="text-muted-foreground">Model</dt>
            <dd className="font-mono text-[13px] text-foreground break-all">
              {model.provider}/{model.id}
            </dd>
            <dt className="text-muted-foreground">Provider</dt>
            <dd className="flex flex-wrap items-center gap-1.5 text-foreground" data-model-info-provider>
              {resolveProviderFamily(model.provider).label}
              <AccountKindLabel kind={accountKind} />
              {rowOffInArc && (
                <span
                  data-model-info-off-in-arc
                  title="The placed account for this group is switched off in Arc. Turn it back on in Admin → Accounts & Pools."
                  className={`shrink-0 text-[10px] font-semibold px-2 py-0.5 rounded-md ${availabilityToneClasses("intent")}`}
                >
                  Off in Arc
                </span>
              )}
            </dd>
            <dt className="text-muted-foreground">Context window</dt>
            <dd className="text-foreground">
              {model.contextWindow
                ? `${formatContextWindow(model.contextWindow)} (${model.contextWindow.toLocaleString()} tokens)`
                : "Unknown"}
            </dd>
            <dt className="text-muted-foreground">Reasoning mode</dt>
            <dd className="text-foreground">{model.reasoning === false ? "No" : model.reasoning ? "Yes" : "Unknown"}</dd>
            {meta?.releasedAt && (
              <>
                <dt className="text-muted-foreground">Released</dt>
                <dd className="text-foreground">{formatReleaseDate(meta.releasedAt, "long")}</dd>
              </>
            )}
          </dl>

          {(rowOffInArc || rowRefusedWithoutPlaced) && (
            <div
              data-model-info-status
              className="space-y-1 rounded-lg border border-border bg-muted/30 px-3.5 py-2.5 text-xs leading-relaxed text-muted-foreground"
            >
              {rowOffInArc ? (
                <>
                  {switchedOff && <p>{model.verdict?.explanation?.trim() || "Switched off for chat."}</p>}
                  <p>Off in Arc. Switch it on in Accounts to use it.</p>
                </>
              ) : (
                <p>{model.servingRefusal?.message}</p>
              )}
            </div>
          )}

          {model.grades && (
            <ModelGradesBlock
              grades={model.grades}
              provider={model.provider}
              subscription={subscription}
              hideCost={hideCost}
            />
          )}

          {meta?.description && (
            <p className="text-[13px] leading-relaxed text-muted-foreground">{meta.description}</p>
          )}

          {details.length > 0 && (
            <div className="space-y-1.5 rounded-lg border border-border bg-muted/30 px-3.5 py-3">
              {details.map((d) => (
                <p key={d.title} className="text-xs leading-relaxed">
                  <span className="font-semibold text-foreground">{d.title}.</span>{" "}
                  <span className="text-muted-foreground">{d.body}</span>
                </p>
              ))}
            </div>
          )}

          <ProviderUsageMeters provider={model.provider} />
        </QuietScroller>
        {/* Held at the modal's bottom edge so it stays reachable however far
            the body scrolls -- the usage meters made this modal long enough
            that the control was scrolling out of sight. It is a flex row of
            the dialog rather than a sticky child of the scroll area, so the
            scrollbar stops above it; the top shadow appears only while there
            is still content below, which is the cue that used to come from
            content passing behind it.

            Ignoring a model is operator intent, so while ACTIVE it carries the
            intent tone from the shared palette -- the same red the row's
            "Ignored" pill uses, for the same fact. Inactive it stays neutral:
            an Ignore affordance is an offer, not a state. So does a model Arc
            skips by itself, which nobody ignored. */}
        <div
          data-ignore-footer
          className={`flex shrink-0 flex-col gap-3 border-t px-5 py-3.5 transition-shadow sm:flex-row sm:items-center ${
            contentBelowFooter ? "shadow-[0_-6px_14px_-8px_hsl(var(--foreground)/0.35)]" : ""
          } ${
            ignored
              ? `border-transparent ${availabilityToneClasses("intent")}`
              : "border-border bg-card"
          }`}
        >
          <div
            className={`flex-1 space-y-1.5 text-xs leading-relaxed ${ignored ? "" : "text-muted-foreground"}`}
            aria-live="polite"
          >
            <p>
              {routingStatus === "loading"
                ? "Checking automatic routing status…"
                : routingStatus === "error"
                  ? "Automatic routing status is unavailable while the runtime is disconnected."
                  : skip.text}
            </p>
            {indexNote ? <p data-ignore-index-note>{indexNote}</p> : null}
          </div>
          {skip.action ? (
            <Button
              type="button"
              variant={ignored ? "secondary" : "outline"}
              className="h-11 shrink-0"
              disabled={routingStatus !== "ready" || savingRouting}
              aria-label={`${skip.action.label} model`}
              onClick={() => (skip.action ? void handleSkipAction(skip.action) : undefined)}
            >
              {savingRouting ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : skip.action.label}
            </Button>
          ) : null}
        </div>
      </div>
    </div>,
    container ?? document.body,
  );
}
