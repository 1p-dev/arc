import { useCallback, useEffect, useMemo, useState } from "react";
import { INBOX_BADGE_FILL } from "@/components/inbox-unified/inbox-badge";
import { useInboxSourcesOptional } from "@/components/inbox-unified/inbox-sources-context";
import { openInbox } from "@/lib/inbox/inbox-open";
import { ArrowUpRight, Check, ChevronRight, Inbox as InboxIcon, Layers, X } from "lucide-react";
import { useOpenFullMap } from "@/components/apps/useOpenFullMap";
import { Button } from "@/components/ui/button";
import { useGatewayStatus } from "@/gateway/hooks";
import { formatDurationSpan } from "@/lib/duration";
import { getAgentAvatarUrl, handleAvatarError } from "@/lib/agentAvatar";
import { cn } from "@/lib/utils";
import type { AgentEntry } from "@/monitors/agents";
import { useAgentList } from "@/monitors/hooks";
import { OrgRow, OrgRows } from "./OrgMotion";
import { OrgTime } from "./OrgTime";
import { justFinishedOf, workingGroupsOf, type OrgFinishedItem, type OrgWorkingGroup, type OrgWorkingItem } from "./org-model";
import { useHeldValue } from "./useHeldValue";
import { useOrgActions } from "./useOrgActions";
import { useOrgSnapshot } from "./useOrgSnapshot";

const CLOCK_TICK_MS = 15_000;
const FINISHED_LIMIT = 3;

function RoundAvatar({ agent, size }: { agent: AgentEntry; size: number }) {
  return (
    <img
      src={getAgentAvatarUrl(agent)}
      onError={handleAvatarError(agent)}
      alt=""
      draggable={false}
      className="shrink-0 rounded-full object-cover [corner-shape:round]"
      style={{ width: size, height: size }}
    />
  );
}

function WorkingRowContent({
  item,
  agent,
  onOpen,
}: {
  item: OrgWorkingItem;
  agent: AgentEntry;
  onOpen: (sessionKey: string) => void;
}) {
  const duration = item.elapsedMs > 0 ? formatDurationSpan(item.elapsedMs, "elapsed") : "now";
  return (
    <button
      type="button"
      data-testid="org-working-row"
      data-stuck={item.stuck ? "true" : undefined}
      onClick={() => onOpen(item.key)}
      className={cn(
        "relative grid w-full grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-2 rounded-[10px] px-2 py-1.5 text-left transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        item.stuck
          ? "bg-[hsl(var(--status-warn)/0.09)] pl-3 hover:bg-[hsl(var(--status-warn)/0.14)]"
          : "hover:bg-[hsl(var(--button-hover))]",
      )}
    >
      {item.stuck ? (
        <span
          aria-hidden
          className="absolute bottom-1.5 left-1 top-1.5 w-[3px] rounded-full bg-[hsl(var(--status-warn))] [corner-shape:round]"
        />
      ) : null}
      <span className="mt-0.5">
        <RoundAvatar agent={agent} size={22} />
      </span>
      <span className="grid min-w-0 gap-0.5">
        <span className="flex min-w-0 items-center gap-1.5">
          <span className="truncate text-[13px] font-medium leading-[17px] text-foreground">{item.name}</span>
          {item.stuck && item.stuckLabel ? (
            <span className="shrink-0 rounded-full bg-[hsl(var(--status-warn)/0.16)] px-1.5 py-px text-[10px] font-medium leading-3.5 text-[hsl(var(--tone-warning-fg))] [corner-shape:round]">
              {item.stuckLabel}
            </span>
          ) : null}
        </span>
        <span
          className={cn(
            "truncate text-xs leading-[15px]",
            item.stuck ? "text-[hsl(var(--tone-warning-fg))]" : "text-muted-foreground",
          )}
        >
          {item.statusLine}
        </span>
      </span>
      <span
        className={cn(
          "flex shrink-0 items-center gap-1.5 pt-0.5 text-xs tabular-nums",
          item.stuck ? "font-medium text-[hsl(var(--tone-warning-fg))]" : "text-muted-foreground",
        )}
      >
        <span
          aria-hidden
          className={cn(
            "h-1.5 w-1.5 rounded-full [corner-shape:round]",
            item.stuck ? "bg-[hsl(var(--status-warn))]" : "bg-[hsl(var(--status-running))]",
          )}
        />
        <span>{duration}</span>
      </span>
    </button>
  );
}

function LeadGroup({
  group,
  agentOf,
  onOpen,
}: {
  group: OrgWorkingGroup;
  agentOf: (agentId: string) => AgentEntry;
  onOpen: (sessionKey: string) => void;
}) {
  return (
    <div data-testid="org-lead-group" className="space-y-0.5">
      <button
        type="button"
        onClick={() => onOpen(group.leadKey)}
        className="flex w-full items-center gap-2 rounded-lg px-2 py-0.5 text-left transition-colors duration-150 hover:bg-[hsl(var(--button-hover))] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <RoundAvatar agent={agentOf(group.leadAgentId)} size={18} />
        <span className="min-w-0 truncate text-xs font-semibold text-foreground">{group.leadName}</span>
        <span className="ml-auto shrink-0 text-[11px] tabular-nums text-muted-foreground">{group.items.length}</span>
      </button>
      <div className="ml-[16px] border-l border-[hsl(var(--divider))] pl-2">
        <OrgRows className="space-y-0.5">
          {group.items.map((item) => (
            <OrgRow key={item.key} id={`working:${item.key}`}>
              <WorkingRowContent item={item} agent={agentOf(item.agentId)} onOpen={onOpen} />
            </OrgRow>
          ))}
        </OrgRows>
      </div>
    </div>
  );
}

function FinishedRowContent({
  item,
  now,
  onOpen,
}: {
  item: OrgFinishedItem;
  now: number;
  onOpen: (sessionKey: string) => void;
}) {
  const meta = item.division || item.who;
  return (
    <button
      type="button"
      data-testid="org-finished-row"
      onClick={() => onOpen(item.sessionKey)}
      className="grid w-full grid-cols-[16px_minmax(0,1fr)_auto] items-start gap-2 rounded-[10px] px-2 py-1 text-left transition-colors duration-150 hover:bg-[hsl(var(--button-hover))] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <span className="mt-0.5 flex h-4 w-4 items-center justify-center rounded-full bg-[hsl(var(--status-done)/0.14)] text-[hsl(var(--tone-success-fg))] [corner-shape:round]">
        <Check className="h-2.5 w-2.5 stroke-[2.5]" aria-hidden />
      </span>
      <span className="grid min-w-0">
        <span className="truncate text-[13px] font-medium leading-[17px] text-foreground">{item.title}</span>
        <span className="flex min-w-0 items-center gap-1.5 text-xs leading-[15px] text-muted-foreground">
          {meta ? <span className="truncate">{meta}</span> : null}
          {item.milestone ? (
            <span className="shrink-0 rounded-full bg-[hsl(var(--button-hover))] px-1.5 py-px text-[10px] font-medium leading-3.5 text-foreground/80 [corner-shape:round]">
              Milestone
            </span>
          ) : null}
        </span>
      </span>
      <span className="whitespace-nowrap pt-0.5 text-xs tabular-nums text-muted-foreground">
        <OrgTime at={item.at} now={now} />
      </span>
    </button>
  );
}

/**
 * The organisation pop-up ("What's happening"):
 * 1. Working now: every running chat and helper, grouped under its lead, with one-line status,
 *    running duration, amber flag when paused or blocked, and click to open.
 * 2. Just finished: the last few significant completed tasks and milestones from the journal.
 * 3. "Open Live arc" at the bottom for the full map.
 */
export default function OrgPopupBody({
  sessionKey,
  onClose,
  sheet = false,
}: {
  sessionKey: string;
  onClose: () => void;
  sheet?: boolean;
}) {
  const { snapshot, failed, refreshFailed, retry } = useOrgSnapshot(sessionKey, true);
  const { status } = useGatewayStatus();
  const agents = useAgentList();
  const actions = useOrgActions(onClose);
  const inbox = useInboxSourcesOptional();
  const waitingOnYou = inbox?.needsYouCount ?? 0;
  const waitingBadgeFill = INBOX_BADGE_FILL[inbox?.badge?.tone ?? "waiting"];
  const openFullMap = useOpenFullMap(sessionKey);
  const [over, setOver] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const { value: shown, pending } = useHeldValue(snapshot, over);

  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), CLOCK_TICK_MS);
    return () => window.clearInterval(id);
  }, []);

  const agentOf = useCallback(
    (agentId: string): AgentEntry =>
      agents.find((agent) => agent.id === agentId) ?? ({ id: agentId, isDefault: false } as AgentEntry),
    [agents],
  );

  const working = useMemo(
    () => (shown ? workingGroupsOf(shown, now) : { groups: [], totalWorking: 0, stuckCount: 0 }),
    [shown, now],
  );
  const finished = useMemo(() => (shown ? justFinishedOf(shown, FINISHED_LIMIT) : []), [shown]);

  const fullMap = () => {
    onClose();
    void openFullMap();
  };

  return (
    <div
      data-testid="org-popup"
      className={cn(
        "flex min-h-0 flex-1 flex-col overflow-hidden",
        sheet
          ? "max-h-[82dvh]"
          : "max-h-[min(690px,var(--radix-popover-content-available-height,calc(100dvh-5.5rem)))] rounded-[14px]",
      )}
    >
      <div className="flex shrink-0 items-center gap-2 px-4 pb-1.5 pt-3">
        <h2 className="mr-auto text-[15px] font-semibold tracking-[-0.01em] text-foreground">What&rsquo;s happening</h2>
        <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <span
            aria-hidden
            className={cn(
              "h-1.5 w-1.5 rounded-full [corner-shape:round]",
              status === "connected" ? "bg-[hsl(var(--status-done))]" : "bg-muted-foreground/50",
            )}
          />
          {pending ? "Paused" : status === "connected" ? "Live" : "Offline"}
        </span>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="h-7 w-7 text-muted-foreground hover:text-foreground"
          aria-label="Close"
          onClick={onClose}
        >
          <X className="h-4 w-4" aria-hidden />
        </Button>
      </div>

      {waitingOnYou > 0 ? (
        // One line into the Inbox: what needs the operator lives there, not in a list of its own here.
        <div className="shrink-0 px-1.5 pb-1.5">
          <button
            type="button"
            data-testid="org-popup-waiting-on-you"
            onClick={() => {
              onClose();
              openInbox();
            }}
            className="flex h-9 w-full items-center justify-between rounded-[9px] px-2.5 text-[13px] font-medium text-foreground transition-colors duration-150 hover:bg-[hsl(var(--button-hover))] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span className="flex items-center gap-2">
              <InboxIcon className="h-3.5 w-3.5 text-muted-foreground" aria-hidden />
              <span
                data-testid="org-popup-waiting-badge"
                className={cn(
                  "flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[10px] font-semibold leading-4 [corner-shape:round]",
                  waitingBadgeFill,
                )}
              >
                {waitingOnYou}
              </span>
              <span>waiting on you</span>
            </span>
            <ChevronRight className="h-3.5 w-3.5 text-muted-foreground" aria-hidden />
          </button>
        </div>
      ) : null}

      <div
        data-testid="org-popup-body"
        className="min-h-0 flex-1 overflow-y-auto px-2 pb-1.5"
        onPointerEnter={() => setOver(true)}
        onPointerLeave={() => setOver(false)}
      >
        {!shown ? (
          <div role="status" className="space-y-2 px-2 py-8 text-center text-[13px] text-muted-foreground">
            <p>{failed ? "Could not read active work. Close this and try again." : "Reading active work..."}</p>
            {failed && retry ? (
              <Button type="button" variant="outline" size="sm" onClick={retry}>
                Retry
              </Button>
            ) : null}
          </div>
        ) : (
          <>
            {refreshFailed && retry ? (
              <div
                role="alert"
                data-testid="org-popup-refresh-error"
                className="mx-1 mb-2 flex items-center justify-between gap-2 rounded-lg bg-destructive/10 px-3 py-1.5 text-xs text-destructive"
              >
                <span>Couldn&rsquo;t refresh active work.</span>
                <button
                  type="button"
                  onClick={retry}
                  className="shrink-0 rounded-full bg-card px-2 py-0.5 text-[11px] font-medium text-foreground shadow-surface hover:bg-accent [corner-shape:round]"
                >
                  Retry
                </button>
              </div>
            ) : null}

            <section aria-label="Working now" className="space-y-1.5">
              <div className="flex items-center justify-between px-2 pt-0.5">
                <h3 className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                  <span>Working now</span>
                  <span className="tabular-nums text-foreground/80">{working.totalWorking}</span>
                </h3>
              </div>

              {working.groups.length > 0 ? (
                <div className="space-y-2">
                  {working.groups.map((group) => (
                    <LeadGroup key={group.leadKey} group={group} agentOf={agentOf} onOpen={actions.open} />
                  ))}
                </div>
              ) : (
                <p className="px-2 py-3 text-xs text-muted-foreground">Nothing is working right now.</p>
              )}
            </section>

            <div className="mx-2 my-2 border-t border-[hsl(var(--divider))]" />

            <section aria-label="Just finished" className="space-y-0.5">
              <div className="flex items-center justify-between px-2 pb-0.5">
                <h3 className="text-xs font-medium text-muted-foreground">Just finished</h3>
              </div>
              {finished.length > 0 ? (
                <OrgRows className="space-y-0.5">
                  {finished.map((item) => (
                    <OrgRow key={item.key} id={`finished:${item.key}`}>
                      <FinishedRowContent item={item} now={now} onOpen={actions.open} />
                    </OrgRow>
                  ))}
                </OrgRows>
              ) : (
                <p className="px-2 py-2 text-xs text-muted-foreground">No completed tasks yet.</p>
              )}
            </section>
          </>
        )}
      </div>

      <div className="shrink-0 border-t border-[hsl(var(--divider))] p-1.5">
        <button
          type="button"
          data-testid="open-live-arc-button"
          onClick={fullMap}
          className="flex h-9 w-full items-center justify-between rounded-[9px] px-2.5 text-[13px] font-medium text-foreground transition-colors duration-150 hover:bg-[hsl(var(--button-hover))] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <span className="flex items-center gap-2">
            <Layers className="h-3.5 w-3.5 text-muted-foreground" aria-hidden />
            <span>Open Live arc</span>
          </span>
          <ArrowUpRight className="h-3.5 w-3.5 text-muted-foreground" aria-hidden />
        </button>
      </div>
    </div>
  );
}
