import { useState } from "react";
import { Link } from "react-router-dom";
import {
  AlertCircle,
  ArrowRight,
  ArrowUpRight,
  ExternalLink,
  Laptop,
  Layers,
  PlugZap,
  RefreshCw,
} from "lucide-react";
import { toast } from "sonner";
import EmptyState from "@/components/EmptyState";
import { SECTION_LIST_CLASS } from "@/components/SectionHeader";
import { SegmentedFilter } from "@/components/SegmentedFilter";
import { ADMIN_ACTION_BUTTON_CLASS } from "@/components/settings/AdminSettingRow";
import { Button } from "@/components/ui/button";
import { Notice, NoticeEnd, NoticeText } from "@/components/ui/notice";
import { DEFAULT_POOL_NAME } from "@/gateway/accountPools";
import { inlineChain, type HarnessOnLimit, type HarnessPoolView } from "@/gateway/harnessPool";
import { useGateway } from "@/gateway/hooks";
import { saveRoutingProfile } from "@/gateway/routingProfiles";
import { availabilityToneClasses } from "@/lib/modelAvailability";
import { cn } from "@/lib/utils";
import { HarnessesSkeleton } from "./HarnessesSkeleton";
import {
  HARNESS_PILL_BASE,
  HARNESS_STATUS_MUTED_CLASS,
  HARNESS_STATUS_OK_CLASS,
  HarnessLogo,
} from "./HarnessVisualParts";
import {
  harnessLabel,
  harnessPath,
  MACHINES_TAB_PATH,
  ON_LIMIT_OPTIONS,
  plural,
  PROFILES_PATH,
  ruleUseLine,
  standingOf,
} from "./model";

const PRIMARY_ENDPOINT_IDS = new Set(["claude", "codex", "gemini"]);

function formatModelChain(view: HarnessPoolView | undefined): string {
  if (!view?.rule) return "Default from pool";
  const chain = inlineChain(view.rule);
  if (chain && chain.length > 0) {
    return chain.map((m) => m.replace(/^[^/]+\//, "")).join(" → ");
  }
  const useLine = ruleUseLine(view.rule.use);
  return useLine ? useLine.charAt(0).toUpperCase() + useLine.slice(1) : "Default from pool";
}

function poolStandingSummary(
  view: HarnessPoolView | undefined,
  now: number,
): { text: string; tone: "ok" | "cooling" | "muted" } {
  if (!view) return { text: "Loading", tone: "muted" };
  const accounts = view.readyAccounts ?? view.list;
  if (!accounts || accounts.length === 0) return { text: "No accounts", tone: "muted" };
  let ready = 0;
  let cooling = 0;
  for (const entry of accounts) {
    const st = standingOf(entry, now);
    if (st === "ready") ready += 1;
    else if (st === "cooling") cooling += 1;
  }
  if (cooling > 0 && ready === 0) {
    return { text: `${cooling} cooling`, tone: "cooling" };
  }
  if (cooling > 0) {
    return { text: `${ready} ready · ${cooling} cooling`, tone: "cooling" };
  }
  if (ready > 0) {
    return { text: `${ready} ready`, tone: "ok" };
  }
  return { text: `${accounts.length} listed`, tone: "muted" };
}

function reportingSummary(view: HarnessPoolView | undefined): { reporting: string; connectors?: string } {
  const settings = view?.settings;
  if (!settings) return { reporting: "Off" };
  const reporting = settings.noReporting ? "None" : settings.reporting?.on ? "On" : "Off";
  const connectors = settings.connectors ? (settings.connectors.on ? "On" : "Off") : undefined;
  return { reporting, ...(connectors ? { connectors } : {}) };
}

export function countHarnessWarnings(views: Record<string, HarnessPoolView>, now: number): number {
  let count = 0;
  for (const view of Object.values(views)) {
    if (view.transportMode === "machine-signed-in") continue;
    const accounts = view.readyAccounts ?? view.list;
    if (!accounts || accounts.length === 0) continue;
    const hasReady = accounts.some((a) => standingOf(a, now) === "ready");
    const hasCooling = accounts.some((a) => standingOf(a, now) === "cooling");
    if (!hasReady && hasCooling) count += 1;
  }
  return count;
}

/**
 * Harnesses tab overview on Admin > Harnesses (`/admin/harnesses?tab=harnesses`):
 * - Antigravity CLI as one line linking to Machines (and Configure)
 * - Endpoint-routed harnesses showing fallback defaults (Fallback pool, Model chain,
 *   inline At a limit toggle, Reporting/Connectors) with Configure → into each
 *   harness's full detail view (`/admin/harnesses/<name>`).
 */
export function HarnessesOverviewTab({
  endpointIds,
  views,
  loading,
  error,
  now,
  reload,
}: {
  endpointIds: readonly string[];
  views: Record<string, HarnessPoolView>;
  loading: boolean;
  error: string | null;
  now: number;
  reload: () => Promise<void>;
}) {
  const gw = useGateway();
  const [savingLimitId, setSavingLimitId] = useState<string | null>(null);

  const handleLimitChange = async (harnessId: string, next: HarnessOnLimit) => {
    const view = views[harnessId];
    const name = harnessLabel(harnessId);
    if (!view?.profile) {
      toast.error(`${name} needs a model chosen first — open Configure to pick one.`);
      return;
    }
    setSavingLimitId(harnessId);
    try {
      await saveRoutingProfile(gw, { id: view.profile, onLimit: next });
      await reload();
      toast.success(
        next === "wait"
          ? `${name} will wait for an account to come back`
          : `${name} will switch to the next account`,
      );
    } catch (err) {
      toast.error(`Couldn't save ${name}'s limit option: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSavingLimitId(null);
    }
  };

  if (loading && Object.keys(views).length === 0) {
    return <HarnessesSkeleton />;
  }

  if (error && Object.keys(views).length === 0) {
    return (
      <div role="alert">
        <EmptyState
          size="lg"
          icon={AlertCircle}
          title="Harnesses could not be loaded"
          description={error}
          action={
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={ADMIN_ACTION_BUTTON_CLASS}
              onClick={() => void reload()}
            >
              <RefreshCw className="h-4 w-4" aria-hidden="true" />
              Try again
            </Button>
          }
        />
      </div>
    );
  }

  const agyView = views.antigravity;
  // Machines, not sign-ins: a machine with sign-in homes has a row per home.
  const agyOnlineMachines = new Set((agyView?.machines ?? []).filter((m) => m.online).map((m) => m.nodeId)).size;
  const agyRunningCount = (agyView?.sessions ?? []).filter(
    (s) => s.liveTurn || (s.state === "running" && !s.halted),
  ).length;

  const primaryIds: string[] = [];
  const otherIds: string[] = [];
  for (const id of endpointIds) {
    const v = views[id];
    const hasActivity = (v?.sessions.length ?? 0) > 0 || (v?.olderSessions?.total ?? 0) > 0 || Boolean(v?.rule);
    if (PRIMARY_ENDPOINT_IDS.has(id) || hasActivity) {
      primaryIds.push(id);
    } else {
      otherIds.push(id);
    }
  }

  const totalHarnesses = endpointIds.length + 1;

  return (
    <div
      className="space-y-4"
      data-admin-harnesses-tab="harnesses"
      data-assist-surface="Admin › Harnesses › Harnesses"
    >
      {error ? (
        <Notice role="status" tone="warning" accent>
          <AlertCircle aria-hidden="true" />
          <NoticeText>{error} What is shown is from the last answer.</NoticeText>
          <NoticeEnd>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={ADMIN_ACTION_BUTTON_CLASS}
              onClick={() => void reload()}
            >
              Try again
            </Button>
          </NoticeEnd>
        </Notice>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <span>
          <span className="font-medium text-foreground tabular-nums">{plural(totalHarnesses, "harness", "harnesses")}</span> ·
          Pools live in Accounts &amp; Pools (used as fallback when session, project, and coder do not pick one)
        </span>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            asChild
            variant="outline"
            size="sm"
            className={cn(ADMIN_ACTION_BUTTON_CLASS, "[@media(pointer:coarse)]:min-h-11")}
          >
            <Link to="/admin/accounts">
              <Layers className="h-3.5 w-3.5" aria-hidden="true" />
              Accounts &amp; Pools
              <ExternalLink className="h-3 w-3 text-muted-foreground" aria-hidden="true" />
            </Link>
          </Button>
          <Button
            asChild
            variant="outline"
            size="sm"
            className={cn(ADMIN_ACTION_BUTTON_CLASS, "[@media(pointer:coarse)]:min-h-11")}
          >
            <Link to={PROFILES_PATH}>
              Routing profiles
              <ExternalLink className="h-3 w-3 text-muted-foreground" aria-hidden="true" />
            </Link>
          </Button>
        </div>
      </div>

      {/* Antigravity: one line linking to Machines */}
      <div
        data-harness-overview-row="antigravity"
        className="flex flex-wrap items-center justify-between gap-3 rounded-2xl bg-card px-4 py-3 shadow-surface"
      >
        <div className="flex min-w-0 flex-wrap items-center gap-2.5">
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-muted">
            <HarnessLogo id="antigravity" name="Antigravity CLI" />
          </div>
          <span className="text-sm font-semibold text-foreground">Antigravity CLI</span>
          <span className={cn(HARNESS_PILL_BASE, HARNESS_STATUS_MUTED_CLASS)}>
            <Laptop className="h-3 w-3 shrink-0" aria-hidden="true" />
            Machine sign-in
          </span>
          <span className="text-xs text-muted-foreground">
            Pays with machine sign-ins (no account pool) ·{" "}
            <span className="tabular-nums text-foreground">
              {plural(agyOnlineMachines, "online machine")} · {agyRunningCount} running
            </span>
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            asChild
            variant="ghost"
            size="sm"
            className="h-8 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground [@media(pointer:coarse)]:min-h-11"
          >
            <Link to={harnessPath("antigravity")}>
              Configure
              <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
            </Link>
          </Button>
          <Button
            asChild
            variant="outline"
            size="sm"
            className={cn(ADMIN_ACTION_BUTTON_CLASS, "[@media(pointer:coarse)]:min-h-11")}
          >
            <Link to={MACHINES_TAB_PATH}>
              Open Machines
              <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
            </Link>
          </Button>
        </div>
      </div>

      {/* Endpoint-routed fallback defaults */}
      <ul aria-label="Endpoint-routed harness defaults" className={SECTION_LIST_CLASS}>
        {primaryIds.map((id) => {
          const view = views[id];
          const name = harnessLabel(id);
          const poolName = view?.poolName?.trim() || DEFAULT_POOL_NAME;
          const standing = poolStandingSummary(view, now);
          const { reporting, connectors } = reportingSummary(view);
          const onLimit: HarnessOnLimit = view?.onLimit ?? "fallover";
          const canToggleLimit = Boolean(view?.profile && view?.rule);
          const sessionsCount = (view?.sessions.length ?? 0) + (view?.olderSessions?.total ?? 0);

          return (
            <li key={id} data-harness-overview-row={id} className="space-y-2.5 px-4 py-3.5">
              <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
                <div className="flex min-w-0 flex-wrap items-center gap-2.5">
                  <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-muted">
                    <HarnessLogo id={id} name={name} />
                  </div>
                  <Link
                    to={harnessPath(id)}
                    className="inline-flex items-center text-sm font-semibold text-foreground underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:min-h-11"
                  >
                    {name}
                  </Link>
                  <span className={cn(HARNESS_PILL_BASE, HARNESS_STATUS_MUTED_CLASS)}>
                    <PlugZap className="h-3 w-3 shrink-0" aria-hidden="true" />
                    Arc endpoint
                  </span>
                  <span className="text-xs text-muted-foreground tabular-nums">
                    {plural(sessionsCount, "session")}
                  </span>
                </div>

                <div className="flex flex-wrap items-center gap-3">
                  <div className="flex items-center gap-2">
                    <span className="text-xs text-muted-foreground">At a limit:</span>
                    <SegmentedFilter<HarnessOnLimit>
                      label={`When an account reaches its limit for ${name}`}
                      value={onLimit}
                      options={[...ON_LIMIT_OPTIONS]}
                      disabled={!canToggleLimit || savingLimitId === id}
                      onChange={(next) => void handleLimitChange(id, next)}
                      onCard
                    />
                  </div>
                  <Button
                    asChild
                    variant="ghost"
                    size="sm"
                    className="h-8 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground [@media(pointer:coarse)]:min-h-11"
                  >
                    <Link to={harnessPath(id)} aria-label={`Configure ${name}`}>
                      Configure
                      <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                    </Link>
                  </Button>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-x-6 gap-y-1.5 rounded-lg bg-background px-3 py-2 text-xs">
                <div className="flex items-center gap-1.5">
                  <span className="text-muted-foreground">Fallback pool:</span>
                  <Link
                    to="/admin/accounts"
                    className="inline-flex items-center gap-1 font-medium text-foreground underline-offset-2 hover:underline [@media(pointer:coarse)]:min-h-11"
                  >
                    {poolName}
                    <ArrowUpRight className="h-3 w-3 text-muted-foreground" aria-hidden="true" />
                  </Link>
                  <span
                    className={cn(
                      HARNESS_PILL_BASE,
                      "text-[10px]",
                      standing.tone === "ok"
                        ? HARNESS_STATUS_OK_CLASS
                        : standing.tone === "cooling"
                          ? availabilityToneClasses("intent")
                          : HARNESS_STATUS_MUTED_CLASS,
                    )}
                  >
                    {standing.text}
                  </span>
                </div>

                <div className="flex min-w-0 items-center gap-1.5">
                  <span className="shrink-0 text-muted-foreground">Model chain:</span>
                  <span className="truncate font-medium text-foreground">{formatModelChain(view)}</span>
                </div>

                <div className="flex items-center gap-1.5 text-muted-foreground">
                  <span>Reporting:</span>
                  <span className="text-foreground">{reporting}</span>
                  {connectors ? (
                    <>
                      <span aria-hidden="true">·</span>
                      <span>Connectors:</span>
                      <span className="text-foreground">{connectors}</span>
                    </>
                  ) : null}
                </div>
              </div>
            </li>
          );
        })}

        {otherIds.length > 0 ? (
          <li className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-xs text-muted-foreground">
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
              <span className="font-medium text-foreground">Other harnesses:</span>
              {otherIds.map((id) => {
                const view = views[id];
                const name = harnessLabel(id);
                const poolName = view?.poolName?.trim() || DEFAULT_POOL_NAME;
                const standing = poolStandingSummary(view, now);
                return (
                  <Link
                    key={id}
                    to={harnessPath(id)}
                    className="inline-flex items-center gap-1.5 rounded-md py-1 underline-offset-2 hover:underline [@media(pointer:coarse)]:min-h-11"
                  >
                    <HarnessLogo id={id} name={name} className="h-3.5 w-3.5" />
                    <span className="font-medium text-foreground">{name}</span>
                    <span>
                      ({poolName} · {standing.text})
                    </span>
                  </Link>
                );
              })}
            </div>
          </li>
        ) : null}
      </ul>
    </div>
  );
}
