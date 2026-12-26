import { useState } from "react";
import { Link } from "react-router-dom";
import {
  AlertTriangle,
  ArrowRight,
  ArrowUpRight,
  ChevronDown,
  Info,
  Layers,
  Monitor,
  RefreshCw,
  Server,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Notice, NoticeEnd, NoticeText } from "@/components/ui/notice";
import { useProjectOptional } from "@/contexts/ProjectContext";
import type { AccountPool } from "@/gateway/accountPools";
import type {
  AvailableMachineOption,
  CoderProjectRef,
  CoderRunningSessionRef,
  HarnessCoderOverviewRow,
} from "@/gateway/harnessManager";
import type { ProviderAccountsMap } from "@/gateway/providerAccounts";
import { LOADER_DELAY_MS, useDelayedTrue } from "@/hooks/useDelayedTrue";
import { chatPathForSessionKey } from "@/lib/chat-routes";
import { formatExactInstant, formatRelativeInstant } from "@/lib/duration";
import { availabilityToneClasses } from "@/lib/modelAvailability";
import { PROJECT_ADVANCED_ROUTE } from "@/lib/project-routes";
import { newChatPathForSelection } from "@/lib/sidebar-agent-scope";
import { cn } from "@/lib/utils";
import { HARNESS_PILL_BASE } from "./HarnessVisualParts";
import {
  formatPoolAssignedBy,
  formatProfileLabel,
  formatProviderAccountSource,
  formatStorePlace,
  formatWhyRouteLine,
  projectIdOfSession,
  resolveCoderSessionTitle,
  resolveSessionPayerSummary,
  resolveSessionTargetDisplay,
  resolveWhyActivePool,
  sessionStateBadge,
  useCoderSessionWhy,
  type CoderSessionRowMeta,
} from "./coder-session-why";
import { harnessPath, MACHINES_TAB_PATH } from "./model";

const WHY_LINK_CLASS =
  "inline-flex shrink-0 items-center gap-1 font-medium text-foreground underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-sm [@media(pointer:coarse)]:min-h-11";

function formatMachineLabel(machine: string | null): string {
  return machine ?? "local";
}

function SessionRowWithWhy({
  coder,
  session,
  meta,
  sessionMetaError,
  now,
  pools,
  poolsSupported,
  projectById,
  projectsUnreadable,
  availableMachines,
  providerAccounts,
}: {
  coder: HarnessCoderOverviewRow;
  session: CoderRunningSessionRef;
  meta?: CoderSessionRowMeta;
  sessionMetaError?: string | null;
  now: number;
  pools: readonly AccountPool[];
  poolsSupported: boolean;
  projectById: ReadonlyMap<string, CoderProjectRef>;
  projectsUnreadable: boolean;
  availableMachines: readonly AvailableMachineOption[];
  providerAccounts: ProviderAccountsMap | null;
}) {
  const [open, setOpen] = useState(false);
  const projectCtx = useProjectOptional();

  const sessionProjectId = projectIdOfSession(session, meta);
  const sessionProject = sessionProjectId
    ? projectById.get(sessionProjectId)
    : coder.projects.length === 1 && !session.projectUnreadable
      ? coder.projects[0]
      : undefined;
  const sessionProjectName =
    (session.projectUnreadable ? undefined : meta?.projectName) ?? sessionProject?.name ?? null;
  const effectiveProjectId = sessionProjectId ?? sessionProject?.id;

  const title = resolveCoderSessionTitle({
    sessionKey: session.sessionKey,
    overviewLabel: session.label,
    meta,
  });

  const machineLabel = formatMachineLabel(coder.machine);
  const targetDisplay = resolveSessionTargetDisplay({
    coder,
    target: meta?.sessionTarget,
    availableMachines,
  });
  const targetBlocked = targetDisplay.mismatched || targetDisplay.unreadable;
  const TargetIcon =
    targetDisplay.icon === "warning"
      ? AlertTriangle
      : targetDisplay.icon === "server"
        ? Server
        : Monitor;
  const newChatHref = newChatPathForSelection(coder.agentId);
  const stateBadge = sessionStateBadge(meta);
  const payer = resolveSessionPayerSummary({
    coder,
    session,
    meta,
    pools,
    poolsSupported,
    projectById,
    projectsUnreadable,
    providerAccounts,
  });
  const relativeLast = formatRelativeInstant(session.lastActivityAt, now, { midSentence: false });

  // On-demand only: routing.test + harnesses.pool.effective never run until this session's Why is opened.
  const why = useCoderSessionWhy({
    open,
    sessionKey: session.sessionKey,
    agentId: coder.agentId,
    harnessId: coder.harnessId,
    transportMode: coder.transportMode,
    projectId: effectiveProjectId,
  });
  const showChecking = useDelayedTrue(why.loading && !why.data, LOADER_DELAY_MS);

  const whyPool = resolveWhyActivePool({
    why: why.data,
    coder,
    session,
    sessionProject,
    meta,
    pools,
    poolsSupported,
    projectsUnreadable,
  });
  const whyRouteLine = formatWhyRouteLine({
    transportMode: coder.transportMode,
    meta,
  });

  const isMachine = coder.transportMode === "machine-signed-in";
  // The pool stored on the chat and the account it was last on don't say who pays next.
  const payerUnknown = !isMachine && Boolean(session.projectUnreadable) && whyPool.unreadable;
  const poolLinkId = isMachine
    ? payer.poolId
    : whyPool.unreadable
      ? null
      : whyPool.poolId;
  const poolLinkName = isMachine
    ? payer.poolName
    : whyPool.unreadable || !whyPool.poolId
      ? null
      : whyPool.poolName;
  const poolHref = poolLinkId
    ? `/admin/accounts?pool=${encodeURIComponent(poolLinkId)}`
    : "/admin/accounts";

  const storedAssignedBy = formatPoolAssignedBy(meta?.poolAssignedBy);
  const storedPoolName = meta?.poolId && !payerUnknown
    ? (pools.find((p) => p.id === meta.poolId)?.name ?? meta.poolId)
    : null;

  const accountDetail = (() => {
    if (!meta?.providerAccount || payerUnknown) return null;
    const label = formatProfileLabel(meta.providerAccount.profileId, providerAccounts);
    if (!label) return null;
    const rawOverrideLabel =
      meta.providerAccount.override &&
      meta.providerAccount.override.profileId !== meta.providerAccount.profileId
        ? formatProfileLabel(meta.providerAccount.override.profileId, providerAccounts)
        : null;
    return {
      label,
      source: formatProviderAccountSource(meta.providerAccount.source),
      overrideLabel: rawOverrideLabel && rawOverrideLabel !== label ? rawOverrideLabel : null,
    };
  })();

  const handleOpenProjectSettings = () => {
    if (effectiveProjectId && projectCtx?.setSelectedProjectId) {
      projectCtx.setSelectedProjectId(effectiveProjectId);
    }
  };

  // NOTE: Never put viewport breakpoint classes (sm:/md:/lg:/xl:) inside [data-coders-table];
  // layout responds to container width (`coders-table`) and flex-wrap so it stacks beside the chat panel.
  return (
    <Collapsible open={open} onOpenChange={setOpen} data-coder-session-row={session.sessionKey}>
      <div className="border-t border-border/50">
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 px-4 py-2 [@container_coders-table_(min-width:50rem)]:pl-14">
          {/* Left: state pill, chat link (sibling of disclosure button, never nested), project */}
          <div className="flex min-w-0 max-w-full flex-1 flex-wrap items-center gap-x-2 gap-y-1">
            <div className="flex min-w-0 max-w-full items-center gap-x-2">
              <span
                title={stateBadge.title}
                data-coder-session-state={session.sessionKey}
                className={cn(HARNESS_PILL_BASE, stateBadge.toneClass)}
              >
                {stateBadge.label}
              </span>
              <Link
                to={chatPathForSessionKey(session.sessionKey)}
                title={title}
                className="inline-flex min-w-0 max-w-full items-center text-xs font-medium text-foreground underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-sm [@media(pointer:coarse)]:min-h-11"
              >
                <span className="block truncate">{title}</span>
              </Link>
            </div>
            {targetDisplay.warningBadge ? (
              <span
                title={targetDisplay.warningMessage ?? undefined}
                data-coder-session-target-warning={session.sessionKey}
                className={cn(HARNESS_PILL_BASE, availabilityToneClasses("automatic"))}
              >
                <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden="true" />
                {targetDisplay.warningBadge}
              </span>
            ) : null}
            {sessionProjectName ? (
              <span className="max-w-full truncate text-xs text-muted-foreground">· {sessionProjectName}</span>
            ) : null}
          </div>

          {/* Right: where it runs, who pays, last active, disclosure toggle */}
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
            <span
              className="inline-flex items-center gap-1"
              data-coder-session-runs-on={session.sessionKey}
            >
              <TargetIcon
                className={cn(
                  "h-3 w-3 shrink-0",
                  targetDisplay.unreadable && "text-[hsl(var(--tone-warning-fg))]",
                )}
                aria-hidden="true"
              />
              {targetDisplay.unreadable ? (
                <span className="font-medium text-[hsl(var(--tone-warning-fg))]">
                  {targetDisplay.whereHeading}
                </span>
              ) : (
                <>
                  <span className="text-foreground">{targetDisplay.harnessLabel}</span>
                  <span>· {targetDisplay.placeLabel}</span>
                </>
              )}
            </span>

            <span
              className="inline-flex items-center gap-1"
              data-coder-session-pays={session.sessionKey}
            >
              <Layers className="h-3 w-3 shrink-0" aria-hidden="true" />
              {targetBlocked ? (
                <span className="text-muted-foreground">Won&apos;t run here</span>
              ) : (
                <span
                  className={cn(
                    payer.unreadable
                      ? "font-medium text-[hsl(var(--tone-warning-fg))]"
                      : "text-foreground",
                  )}
                >
                  {payer.label}
                </span>
              )}
            </span>

            <span
              className="tabular-nums"
              title={formatExactInstant(session.lastActivityAt)}
            >
              {relativeLast}
            </span>

            <CollapsibleTrigger asChild>
              <button
                type="button"
                aria-expanded={open}
                aria-label={`Why ${title} runs here`}
                data-coder-session-toggle={session.sessionKey}
                className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-xs font-medium text-muted-foreground transition-colors duration-150 hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:min-h-11"
              >
                <span>Why</span>
                <ChevronDown
                  className={cn(
                    "h-3.5 w-3.5 shrink-0 transition-transform duration-150 motion-reduce:transition-none",
                    open && "rotate-180",
                  )}
                  aria-hidden="true"
                />
              </button>
            </CollapsibleTrigger>
          </div>
        </div>

        {targetDisplay.warningMessage ? (
          <div className="px-4 pb-2 [@container_coders-table_(min-width:50rem)]:pl-14">
            <Notice
              role="status"
              tone="warning"
              accent
              data-coder-session-target-notice={session.sessionKey}
              className="py-2 text-xs"
            >
              <AlertTriangle aria-hidden="true" />
              <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                <NoticeText>{targetDisplay.warningMessage}</NoticeText>
                <Link
                  to={newChatHref}
                  data-coder-session-new-chat={session.sessionKey}
                  className={cn(WHY_LINK_CLASS, "text-xs [@media(pointer:coarse)]:min-w-11")}
                >
                  Open a new chat
                  <ArrowRight className="h-3 w-3 text-muted-foreground" aria-hidden="true" />
                </Link>
              </div>
            </Notice>
          </div>
        ) : null}

        <CollapsibleContent className="border-t border-border/50 bg-muted/25">
          <div
            data-coder-session-why={session.sessionKey}
            className="space-y-2 px-4 py-3 text-xs [@container_coders-table_(min-width:50rem)]:pl-14"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 font-medium text-foreground">
                <Info className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                <span>Why this session is running here</span>
              </div>
              {showChecking ? (
                <span role="status" aria-live="polite" className="text-muted-foreground">
                  Checking live route…
                </span>
              ) : null}
            </div>

            {why.error || sessionMetaError ? (
              <Notice
                role="status"
                aria-live="polite"
                tone="warning"
                accent
                data-coder-session-why-error={session.sessionKey}
              >
                <AlertTriangle aria-hidden="true" />
                <NoticeText>
                  {why.error
                    ? `Could not read live route: ${why.error}`
                    : `Could not read stored session details: ${sessionMetaError}`}
                </NoticeText>
                {why.error ? (
                  <NoticeEnd>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="h-7 gap-1 px-2 text-xs [@media(pointer:coarse)]:min-h-11"
                      onClick={why.retry}
                    >
                      <RefreshCw className="h-3 w-3" aria-hidden="true" />
                      Try again
                    </Button>
                  </NoticeEnd>
                ) : null}
              </Notice>
            ) : null}

            <div className="divide-y divide-border/50">
              {/* Fact 1: Where it runs (recorded sessionTarget first, fallback to today's harness and computer) */}
              <div
                className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5 py-2 first:pt-1"
                data-why-where={session.sessionKey}
              >
                <div className="min-w-0 space-y-0.5">
                  <div>
                    <span className="text-muted-foreground">Where it runs: </span>
                    <span
                      className={cn(
                        "font-medium",
                        targetDisplay.unreadable
                          ? "text-[hsl(var(--tone-warning-fg))]"
                          : "text-foreground",
                      )}
                    >
                      {targetDisplay.whereHeading}
                    </span>
                    {targetDisplay.offline ? (
                      <span
                        className={cn(
                          HARNESS_PILL_BASE,
                          availabilityToneClasses("automatic"),
                          "ml-1.5 align-middle text-[10px]",
                        )}
                      >
                        Offline
                      </span>
                    ) : null}
                  </div>
                  <p
                    className={cn(
                      targetDisplay.unreadable
                        ? "font-medium text-[hsl(var(--tone-warning-fg))]"
                        : "text-muted-foreground",
                    )}
                  >
                    {targetDisplay.subline}
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                  <Link to={MACHINES_TAB_PATH} data-why-link="machines" className={WHY_LINK_CLASS}>
                    Machines
                    <ArrowRight className="h-3 w-3 text-muted-foreground" aria-hidden="true" />
                  </Link>
                  <Link
                    to={harnessPath(coder.harnessId)}
                    data-why-link="harness"
                    className={WHY_LINK_CLASS}
                  >
                    Harness defaults
                    <ArrowRight className="h-3 w-3 text-muted-foreground" aria-hidden="true" />
                  </Link>
                </div>
              </div>

              {/* Fact 2: Who pays (pool in force from routing.test + stored session row + account) */}
              <div
                className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5 py-2"
                data-why-pays={session.sessionKey}
              >
                <div className="min-w-0 space-y-0.5">
                  {targetBlocked ? (
                    <>
                      <div>
                        <span className="text-muted-foreground">Who pays: </span>
                        <span className="font-medium text-muted-foreground">
                          Nothing — this chat won&apos;t run here
                        </span>
                      </div>
                      <p className="text-muted-foreground">
                        A new chat uses {coder.name}&apos;s current settings.
                      </p>
                    </>
                  ) : isMachine ? (
                    <>
                      <div>
                        <span className="text-muted-foreground">Who pays: </span>
                        <span className="font-medium text-foreground">
                          {coder.machineSignIn
                            ? coder.machineSignIn.email || "Not signed in"
                            : "Machine sign-in"}
                        </span>
                        <span className="text-muted-foreground">
                          {" "}
                          · {machineLabel} ({formatStorePlace(coder.machineSignIn?.storeId)})
                        </span>
                      </div>
                      {accountDetail ? (
                        <p className="text-muted-foreground">
                          Account: <span className="text-foreground">{accountDetail.label}</span> (
                          {accountDetail.source})
                        </p>
                      ) : null}
                      {payer.poolName ? (
                        <p className="text-muted-foreground">
                          Project pool: {payer.poolName} (machine-signed-in coders pay from the computer sign-in).
                        </p>
                      ) : null}
                    </>
                  ) : (
                    <>
                      <div>
                        <span className="text-muted-foreground">Who pays: </span>
                        <span
                          className={cn(
                            "font-medium",
                            whyPool.unreadable
                              ? "text-[hsl(var(--tone-warning-fg))]"
                              : "text-foreground",
                          )}
                        >
                          {whyPool.poolName}
                        </span>
                        {whyPool.payerSummary ? (
                          <span className="text-muted-foreground"> · {whyPool.payerSummary}</span>
                        ) : null}
                      </div>
                      <p
                        className={cn(
                          whyPool.unreadable
                            ? "font-medium text-[hsl(var(--tone-warning-fg))]"
                            : "text-muted-foreground",
                        )}
                      >
                        {whyPool.reasonLine}
                      </p>
                      {storedPoolName ? (
                        <p className="text-muted-foreground" data-why-stored-pool={session.sessionKey}>
                          Stored on session: <span className="text-foreground">{storedPoolName}</span>
                          {storedAssignedBy ? ` (${storedAssignedBy})` : ""}
                          {meta?.poolCoversChildren !== undefined
                            ? ` · ${meta.poolCoversChildren ? "covers helpers" : "does not cover helpers"}`
                            : ""}
                        </p>
                      ) : null}
                      {accountDetail && !whyPool.unknown ? (
                        <p className="text-muted-foreground" data-why-account={session.sessionKey}>
                          Account: <span className="text-foreground">{accountDetail.label}</span> (
                          {accountDetail.source}
                          {accountDetail.overrideLabel
                            ? `; next turn prefers ${accountDetail.overrideLabel}`
                            : ""}
                          )
                        </p>
                      ) : null}
                    </>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                  {isMachine ? (
                    <Link
                      to={MACHINES_TAB_PATH}
                      data-why-link="machines-sign-ins"
                      className={WHY_LINK_CLASS}
                    >
                      Manage sign-ins
                      <ArrowRight className="h-3 w-3 text-muted-foreground" aria-hidden="true" />
                    </Link>
                  ) : null}
                  {targetBlocked ? (
                    !isMachine ? (
                      <Link to="/admin/accounts" data-why-link="pool" className={WHY_LINK_CLASS}>
                        Open Accounts &amp; Pools
                        <ArrowUpRight className="h-3 w-3 text-muted-foreground" aria-hidden="true" />
                      </Link>
                    ) : null
                  ) : !isMachine || poolLinkId ? (
                    <Link to={poolHref} data-why-link="pool" className={WHY_LINK_CLASS}>
                      {poolLinkName ? `Open ${poolLinkName}` : "Open Accounts & Pools"}
                      <ArrowUpRight className="h-3 w-3 text-muted-foreground" aria-hidden="true" />
                    </Link>
                  ) : null}
                  {effectiveProjectId ? (
                    <Link
                      to={PROJECT_ADVANCED_ROUTE}
                      onClick={handleOpenProjectSettings}
                      data-why-link="project-pool"
                      className={WHY_LINK_CLASS}
                    >
                      Project pool
                      <ArrowRight className="h-3 w-3 text-muted-foreground" aria-hidden="true" />
                    </Link>
                  ) : null}
                </div>
              </div>

              {/* Fact 3: Model & routing rules */}
              <div
                className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5 py-2 last:pb-1"
                data-why-model={session.sessionKey}
              >
                <div className="min-w-0">
                  <span className="text-muted-foreground">Model &amp; rules: </span>
                  <span className="font-medium text-foreground">{whyRouteLine}</span>
                  {sessionProjectName ? (
                    <span className="text-muted-foreground"> · Project: {sessionProjectName}</span>
                  ) : null}
                </div>
                <Link to="/admin/routing" data-why-link="routing" className={WHY_LINK_CLASS}>
                  Edit in Routing &amp; Models
                  <ArrowRight className="h-3 w-3 text-muted-foreground" aria-hidden="true" />
                </Link>
              </div>
            </div>
          </div>
        </CollapsibleContent>
      </div>
    </Collapsible>
  );
}

/**
 * Live sessions nested directly under one coding agent row in `CodersTab`.
 * Flat inside the agent's list item (no cards inside cards), using container queries only.
 */
export function CoderSessionsList({
  coder,
  now,
  pools,
  poolsSupported,
  projectById,
  projectsUnreadable = false,
  availableMachines = [],
  sessionMetaByKey,
  sessionMetaError,
  providerAccounts,
}: {
  coder: HarnessCoderOverviewRow;
  now: number;
  pools: readonly AccountPool[];
  poolsSupported: boolean;
  projectById: ReadonlyMap<string, CoderProjectRef>;
  projectsUnreadable?: boolean;
  availableMachines?: readonly AvailableMachineOption[];
  sessionMetaByKey: Readonly<Record<string, CoderSessionRowMeta>>;
  sessionMetaError?: string | null;
  providerAccounts: ProviderAccountsMap | null;
}) {
  if (coder.runningSessions.length === 0) return null;

  const extraCount = Math.max(0, coder.runningCount - coder.runningSessions.length);

  return (
    <div data-coder-sessions-for={coder.agentId}>
      {coder.runningSessions.map((session) => (
        <SessionRowWithWhy
          key={session.sessionKey}
          coder={coder}
          session={session}
          meta={sessionMetaByKey[session.sessionKey]}
          sessionMetaError={sessionMetaError}
          now={now}
          pools={pools}
          poolsSupported={poolsSupported}
          projectById={projectById}
          projectsUnreadable={projectsUnreadable}
          availableMachines={availableMachines}
          providerAccounts={providerAccounts}
        />
      ))}
      {extraCount > 0 ? (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/50 px-4 py-1.5 text-xs text-muted-foreground [@container_coders-table_(min-width:50rem)]:pl-14">
          <span className="tabular-nums">
            Showing {coder.runningSessions.length} of {coder.runningCount} running sessions
          </span>
          <Link to={harnessPath(coder.harnessId)} className={WHY_LINK_CLASS}>
            View all in {coder.harnessName}
            <ArrowRight className="h-3 w-3 text-muted-foreground" aria-hidden="true" />
          </Link>
        </div>
      ) : null}
    </div>
  );
}
