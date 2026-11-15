// The recent calls on Admin > Phone lines: the runtime's calls table, newest
// first, one page of fifty at a time. The next page is asked for when the
// sentinel below the table scrolls into view (the shared useInfiniteSentinel,
// with the post-render geometry check the Trash page also runs so a short
// page that leaves the sentinel in view does not stall), and the Load more
// button reaches it from the keyboard. A plain shadcn Table rather than a
// virtualised list: the operator ruled that this page uses the standard
// admin components, and a virtualiser positions rows absolutely, which a
// table cannot lay out; the page size bounds the rows rendered per load.
// Below lg the same table draws each call as a stacked row on the section's
// one surface, as the lines above it are drawn.

import { useEffect, useRef } from "react";
import { Link } from "react-router-dom";
import { Loader2, MessageSquare, PhoneIncoming, PhoneOff, PhoneOutgoing } from "lucide-react";
import { LiveCallBadge } from "@/components/chat/LiveCallBadge";
import { COMMS_ACTION_BUTTON_CLASS, COMMS_ROW_BUTTON_CLASS } from "@/components/communications/communications-classes";
import { SECTION_LIST_CLASS } from "@/components/SectionHeader";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useInfiniteSentinel } from "@/hooks/useInfiniteSentinel";
import { chatPathForSessionKey } from "@/lib/chat-routes";
import {
  describePhoneCall,
  describePhoneCallOutcome,
  formatPhoneCallDuration,
  formatPhoneCallTime,
  type PhoneCallSummary,
} from "@/lib/phone-lines";

/** How far below the viewport the sentinel may sit and still count as reached (the sentinel hook's own margin). */
const PRELOAD_MARGIN_PX = 300;

export type PhoneCallsTableProps = {
  calls: PhoneCallSummary[];
  hasMore: boolean;
  loadingMore: boolean;
  onLoadMore: () => void;
  now: Date;
  /** Ids of the calls whose hang-up request is out. */
  hangingUp: ReadonlySet<string>;
  onHangUp: (call: PhoneCallSummary) => void;
};

export function PhoneCallsTable({ calls, hasMore, loadingMore, onLoadMore, now, hangingUp, onHangUp }: PhoneCallsTableProps) {
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  useInfiniteSentinel(sentinelRef, null, onLoadMore, hasMore && !loadingMore);

  // A page short enough to leave the sentinel on screen produces no
  // intersection change, so check the geometry once after each render.
  useEffect(() => {
    if (!hasMore || loadingMore) return;
    const frame = window.requestAnimationFrame(() => {
      const sentinel = sentinelRef.current;
      if (!sentinel) return;
      if (sentinel.getBoundingClientRect().top <= window.innerHeight + PRELOAD_MARGIN_PX) onLoadMore();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [hasMore, loadingMore, calls.length, onLoadMore]);

  const status = loadingMore
    ? "Loading more calls."
    : `${calls.length} ${calls.length === 1 ? "call" : "calls"} shown${hasMore ? ", more available" : ""}.`;
  const nowMs = now.getTime();

  return (
    <div className="space-y-3">
      <div className={SECTION_LIST_CLASS}>
        {/* A table from lg up; below it each call stacks in a row of its own, so a phone never scrolls sideways.
            The roles are written out because a table drawn as blocks loses them in some browsers. */}
        <Table role="table" aria-label="Recent calls" className="block lg:table" data-phone-calls>
          <TableHeader className="sr-only lg:not-sr-only">
            <TableRow role="row" className="hover:bg-transparent">
              <TableHead role="columnheader" className="h-10 px-5 text-xs">When</TableHead>
              <TableHead role="columnheader" className="h-10 px-3 text-xs">Call</TableHead>
              <TableHead role="columnheader" className="h-10 px-3 text-right text-xs">Length</TableHead>
              <TableHead role="columnheader" className="h-10 px-3 text-xs">Outcome</TableHead>
              <TableHead role="columnheader" className="h-10 px-5 text-right text-xs">
                <span className="sr-only">Actions</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody className="block lg:table-row-group">
            {calls.map((call) => {
              const description = describePhoneCall(call);
              const DirectionIcon = call.direction === "inbound" ? PhoneIncoming : PhoneOutgoing;
              const hangingUpNow = hangingUp.has(call.id);
              return (
                <TableRow
                  key={call.id}
                  role="row"
                  data-phone-call={call.id}
                  data-live={call.live ? "" : undefined}
                  className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-1.5 px-4 py-4 hover:bg-transparent sm:px-5 lg:table-row lg:p-0"
                >
                  <TableCell role="cell" className="col-start-2 row-start-1 whitespace-nowrap p-0 text-right text-xs tabular-nums text-muted-foreground lg:py-3 lg:pl-5 lg:pr-3 lg:text-left">
                    <time dateTime={new Date(call.startedAt).toISOString()}>{formatPhoneCallTime(call.startedAt, now)}</time>
                  </TableCell>
                  <TableCell role="cell" className="col-start-1 row-start-1 min-w-0 p-0 lg:px-3 lg:py-3">
                    <span className="flex min-w-0 items-start gap-2">
                      <DirectionIcon aria-hidden="true" className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                      <span className="min-w-0">
                        <span className="block text-sm font-medium text-foreground">{description}</span>
                        {call.lineName && <span className="block text-xs text-muted-foreground">via {call.lineName}</span>}
                      </span>
                    </span>
                  </TableCell>
                  <TableCell role="cell" className="col-start-2 row-start-2 p-0 text-right font-mono text-xs tabular-nums text-muted-foreground lg:px-3 lg:py-3">
                    {formatPhoneCallDuration(call, nowMs)}
                  </TableCell>
                  <TableCell role="cell" className="col-start-1 row-start-2 p-0 lg:px-3 lg:py-3">
                    <span className="flex flex-wrap items-center gap-2 pl-[1.375rem] text-xs text-foreground lg:pl-0">
                      {describePhoneCallOutcome(call)}
                      {call.live && <LiveCallBadge text="Live" />}
                    </span>
                  </TableCell>
                  <TableCell role="cell" className="col-span-2 row-start-3 p-0 pt-1.5 lg:py-3 lg:pl-3 lg:pr-5 lg:text-right">
                    <span className="flex flex-wrap items-center gap-2 lg:justify-end">
                      <Button asChild variant="outline" size="sm" className={COMMS_ROW_BUTTON_CLASS}>
                        <Link to={chatPathForSessionKey(call.sessionKey)}>
                          <MessageSquare className="h-4 w-4" aria-hidden="true" />
                          Open chat<span className="sr-only">, {description}</span>
                        </Link>
                      </Button>
                      {call.live && (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className={COMMS_ROW_BUTTON_CLASS}
                          onClick={() => onHangUp(call)}
                          disabled={hangingUpNow}
                        >
                          {hangingUpNow ? (
                            <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" />
                          ) : (
                            <PhoneOff aria-hidden="true" className="h-4 w-4" />
                          )}
                          {hangingUpNow ? "Hanging up…" : "Hang up"}
                          <span className="sr-only">, {description}</span>
                        </Button>
                      )}
                    </span>
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </div>
      <div ref={sentinelRef} className="h-px w-full" aria-hidden="true" />
      {/* Always mounted, so a screen reader hears the count change rather than a region appearing. */}
      <p role="status" aria-live="polite" className="sr-only">
        {status}
      </p>
      {hasMore && (
        <div className="flex justify-center">
          <Button type="button" variant="outline" size="sm" className={COMMS_ACTION_BUTTON_CLASS} onClick={onLoadMore} disabled={loadingMore}>
            {loadingMore && <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" />}
            {loadingMore ? "Loading…" : "Load more calls"}
          </Button>
        </div>
      )}
    </div>
  );
}

export default PhoneCallsTable;
