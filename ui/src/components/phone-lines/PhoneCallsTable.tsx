// The recent calls on Admin > Phone lines: the runtime's calls table, newest
// first, one page of fifty at a time. The next page is asked for when the
// sentinel below the table scrolls into view (the shared useInfiniteSentinel,
// with the post-render geometry check the Trash page also runs so a short
// page that leaves the sentinel in view does not stall), and the Load more
// button reaches it from the keyboard. A plain shadcn Table rather than a
// virtualised list: the operator ruled that this page uses the standard
// admin components, and a virtualiser positions rows absolutely, which a
// table cannot lay out; the page size bounds the rows rendered per load.

import { useEffect, useRef } from "react";
import { Link } from "react-router-dom";
import { Loader2, MessageSquare, PhoneIncoming, PhoneOff, PhoneOutgoing } from "lucide-react";
import { LiveCallBadge } from "@/components/chat/LiveCallBadge";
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
    <div className="space-y-2">
      <div className="overflow-x-auto rounded-lg border border-border bg-card shadow-sm">
        <Table aria-label="Recent calls" className="min-w-[640px]" data-phone-calls>
          <TableHeader>
            <TableRow>
              <TableHead className="h-10">When</TableHead>
              <TableHead className="h-10">Call</TableHead>
              <TableHead className="h-10 text-right">Length</TableHead>
              <TableHead className="h-10">Outcome</TableHead>
              <TableHead className="h-10 text-right">
                <span className="sr-only">Actions</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {calls.map((call) => {
              const description = describePhoneCall(call);
              const DirectionIcon = call.direction === "inbound" ? PhoneIncoming : PhoneOutgoing;
              const hangingUpNow = hangingUp.has(call.id);
              return (
                <TableRow key={call.id} data-phone-call={call.id} data-live={call.live ? "" : undefined}>
                  <TableCell className="whitespace-nowrap py-2.5 text-xs tabular-nums text-muted-foreground">
                    <time dateTime={new Date(call.startedAt).toISOString()}>{formatPhoneCallTime(call.startedAt, now)}</time>
                  </TableCell>
                  <TableCell className="py-2.5">
                    <span className="flex items-center gap-2">
                      <DirectionIcon aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                      <span className="text-foreground">{description}</span>
                      {call.lineName && <span className="text-xs text-muted-foreground">via {call.lineName}</span>}
                    </span>
                  </TableCell>
                  <TableCell className="py-2.5 text-right font-mono text-xs tabular-nums text-muted-foreground">
                    {formatPhoneCallDuration(call, nowMs)}
                  </TableCell>
                  <TableCell className="py-2.5">
                    <span className="flex items-center gap-2 text-xs text-foreground">
                      {describePhoneCallOutcome(call)}
                      {call.live && <LiveCallBadge text="Live" />}
                    </span>
                  </TableCell>
                  <TableCell className="py-2.5 text-right">
                    <span className="inline-flex items-center justify-end gap-2">
                      <Button asChild variant="outline" size="sm">
                        <Link to={chatPathForSessionKey(call.sessionKey)}>
                          <MessageSquare aria-hidden="true" />
                          Open chat<span className="sr-only">, {description}</span>
                        </Link>
                      </Button>
                      {call.live && (
                        <Button variant="outline" size="sm" onClick={() => onHangUp(call)} disabled={hangingUpNow}>
                          {hangingUpNow ? (
                            <Loader2 aria-hidden="true" className="animate-spin" />
                          ) : (
                            <PhoneOff aria-hidden="true" />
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
          <Button variant="outline" size="sm" onClick={onLoadMore} disabled={loadingMore}>
            {loadingMore && <Loader2 aria-hidden="true" className="animate-spin" />}
            {loadingMore ? "Loading…" : "Load more calls"}
          </Button>
        </div>
      )}
    </div>
  );
}

export default PhoneCallsTable;
