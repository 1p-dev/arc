import { modelKey as buildModelKey } from "@/lib/modelKey";
import { createPortal } from "react-dom";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Info, Loader2, X } from "lucide-react";
import { toast } from "sonner";
import { ModelCapabilityBadges, describeModelCapabilities } from "@/components/ModelCapabilityBadges";
import { displayModelName, formatReleaseDate } from "@/components/modelProviders";
import { formatContextWindow } from "@/components/ModelPickerModal";
import { Button } from "@/components/ui/button";
import { useProviderUsage } from "@/gateway/jobsApi";
import { formatProviderUsageBalance } from "@/gateway/providerUsage";
import { useRoutingApi, type RoutingUnavailableModel } from "@/gateway/routing";
import { ExtraUsageRow } from "@/components/ExtraUsageRow";
import { UsageBar } from "@/components/UsageBar";
import { availabilityToneClasses } from "@/lib/modelAvailability";
import type { ModelChoice, ModelGrades } from "@/monitors/hooks";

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
              {snapshot.plan && <span>· {snapshot.plan}</span>}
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

/**
 * Power, cost and speed: the catalogue's grades, 0 to 10 on one scale across
 * every provider, so two providers' models compare directly. Speed is measured
 * at the model's quickest setting (the effort a background job's pick runs it
 * at), power at its default effort. Cost is the list price; on a plan this
 * installation pays nothing per token, so it reads as included.
 */
function ModelGradesBlock({ grades, subscription }: { grades: ModelGrades; subscription?: boolean }) {
  const cost =
    subscription === true
      ? { value: "Included", note: "in your plan" }
      : grades.cost === undefined
        ? { value: "Unknown", note: "No list price" }
        : grades.cost === 0
          ? { value: "0", note: "No per-token price" }
          : { value: String(grades.cost), note: "from its list price" };
  const tiles = [
    { key: "power", label: "Power", value: String(grades.power), outOf: true, note: "at its default effort" },
    { key: "cost", label: "Cost", value: cost.value, outOf: /^\d+$/.test(cost.value), note: cost.note },
    { key: "speed", label: "Speed", value: String(grades.speed), outOf: true, note: "at its quickest setting" },
  ];
  return (
    <div className="space-y-1.5" data-model-grades>
      <div className="grid grid-cols-3 gap-2">
        {tiles.map((tile) => (
          <div
            key={tile.key}
            data-model-grade={tile.key}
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
      <p className="text-[11px] text-muted-foreground">
        Graded 0 to 10 on one scale across every provider: 10 is the most capable, the dearest and the fastest.
      </p>
    </div>
  );
}

export function ModelInfoModal({
  model,
  subscription,
  onClose,
  container,
}: {
  model: ModelChoice;
  /** Served under a connected subscription plan -- no per-token API cost.
   *  Derived by the caller from the provider's onboard.status row and its
   *  catalogue account block (isSubscriptionServed in modelProviders). */
  subscription?: boolean;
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
  const ignored = unavailableReason !== undefined;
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
    tokenUsage: model.tokenUsage,
    recommended: model.recommended,
    subscription,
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

  const handleIgnoredChange = async () => {
    if (routingStatus !== "ready" || savingRouting) return;
    const nextIgnored = !ignored;
    setSavingRouting(true);
    try {
      await routing.setModelIgnored(modelKey, nextIgnored);
      setUnavailableReason(nextIgnored ? "operator_ignored" : undefined);
      toast.success(
        nextIgnored
          ? `${displayModelName(model)} will be skipped by automatic routing.`
          : `${displayModelName(model)} is available to automatic routing again.`,
      );
    } catch (error) {
      toast.error(
        `Couldn't ${nextIgnored ? "ignore" : "unignore"} model: ${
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
    <div data-vaul-no-drag className="fixed inset-0 z-[250] flex items-center justify-center p-4">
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
          <span className="inline-flex w-7 h-7 rounded-full bg-brand-icon/12 items-center justify-center">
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

        <div
          ref={scrollRef}
          onScroll={syncContentBelowFooter}
          className="min-h-0 flex-1 overflow-y-auto p-5 space-y-4"
        >
          <div className="flex items-center gap-1.5 flex-wrap">
            <ModelCapabilityBadges
              capabilities={model.capabilities}
              tokenUsage={model.tokenUsage}
              recommended={model.recommended}
              subscription={subscription}
            />
          </div>

          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-sm">
            <dt className="text-muted-foreground">Model</dt>
            <dd className="font-mono text-[13px] text-foreground break-all">
              {model.provider}/{model.id}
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

          {model.grades && <ModelGradesBlock grades={model.grades} subscription={subscription} />}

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
        </div>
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
            an Ignore affordance is an offer, not a state. */}
        <div
          className={`flex shrink-0 flex-col gap-3 border-t px-5 py-3.5 transition-shadow sm:flex-row sm:items-center ${
            contentBelowFooter ? "shadow-[0_-6px_14px_-8px_hsl(var(--foreground)/0.35)]" : ""
          } ${
            ignored
              ? `border-transparent ${availabilityToneClasses("intent")}`
              : "border-border bg-card"
          }`}
        >
          <p
            className={`flex-1 text-xs leading-relaxed ${ignored ? "" : "text-muted-foreground"}`}
            aria-live="polite"
          >
            {routingStatus === "loading"
              ? "Checking automatic routing status…"
              : routingStatus === "error"
                ? "Automatic routing status is unavailable while the runtime is disconnected."
                : ignored
                  ? "Automatic routing currently skips this model. It remains available for manual selection."
                  : "Ignore this model in automatic routing. It will remain available for manual selection."}
          </p>
          <Button
            type="button"
            variant={ignored ? "secondary" : "outline"}
            className="h-11 shrink-0"
            disabled={routingStatus !== "ready" || savingRouting}
            aria-label={ignored ? "Unignore model" : "Ignore model"}
            onClick={() => void handleIgnoredChange()}
          >
            {savingRouting ? (
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            ) : ignored ? (
              "Unignore"
            ) : (
              "Ignore"
            )}
          </Button>
        </div>
      </div>
    </div>,
    container ?? document.body,
  );
}
