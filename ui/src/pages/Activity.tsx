import { useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { ChevronLeft, ChevronRight, Activity as ActivityIcon, Inbox } from "lucide-react";
import { Skeleton } from "@/components/ui/skeleton";
import PageShell from "@/components/PageShell";
import { useHeaderSearch } from "@/contexts/HeaderSearchContext";
import { fuzzyMatch } from "@/lib/fuzzy-match";
import { useOperatorInbox } from "@/gateway/jobsApi";

const PAGE_SIZE = 20;

const AVATAR_COLOURS = [
  "bg-sky-100 text-[hsl(var(--status-running))] dark:bg-sky-900/40 dark:text-[hsl(var(--status-running))]",
  "bg-teal-100 text-teal-700 dark:bg-teal-900/40 dark:text-teal-300",
  "bg-purple-100 text-brand-icon dark:bg-purple-900/40 dark:text-brand-icon",
  "bg-amber-100 text-[hsl(var(--status-warn))] dark:bg-amber-900/40 dark:text-[hsl(var(--status-warn))]",
  "bg-rose-100 text-rose-700 dark:bg-rose-900/40 dark:text-rose-300",
  "bg-emerald-100 text-[hsl(var(--status-done))] dark:bg-emerald-900/40 dark:text-[hsl(var(--status-done))]",
  "bg-indigo-100 text-indigo-700 dark:bg-indigo-900/40 dark:text-indigo-300",
  "bg-orange-100 text-[hsl(var(--status-warn))] dark:bg-orange-900/40 dark:text-[hsl(var(--status-warn))]",
];

function hashStr(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = ((h << 5) - h + s.charCodeAt(i)) | 0;
  return Math.abs(h);
}

function agentName(raw: string): string {
  // "agent:claw:main" → "Claw"
  const last = raw.split(":").at(-1) ?? raw;
  if (last === "main" && raw.split(":").length > 2) {
    const second = raw.split(":")[1] ?? last;
    return second.charAt(0).toUpperCase() + second.slice(1);
  }
  return last.charAt(0).toUpperCase() + last.slice(1);
}

function relativeTime(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime();
  const secs = Math.floor(diff / 1000);
  if (secs < 60) return "just now";
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

function dateLabel(iso: string): string {
  const d = new Date(iso);
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const msgDay = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const diffDays = Math.floor((today.getTime() - msgDay.getTime()) / 86_400_000);
  if (diffDays === 0) return "Today";
  if (diffDays === 1) return "Yesterday";
  return d.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" });
}

export default function ActivityPage() {
  const navigate = useNavigate();
  const { query } = useHeaderSearch();
  const [page, setPage] = useState(0);
  const offset = page * PAGE_SIZE;
  const { messages: allMessages, total, loading, markRead } = useOperatorInbox({
    limit: PAGE_SIZE,
    offset,
    includeRead: true,
    onlyInputNeeded: false,
    toOperatorOnly: false,
  });

  // Client-side filtering by header search
  const messages = useMemo(() => {
    if (!query) return allMessages;
    return allMessages.filter((msg) =>
      fuzzyMatch(query, [msg.body, msg.subject ?? "", msg.fromAgentId, agentName(msg.fromAgentId)]),
    );
  }, [allMessages, query]);

  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  useEffect(() => {
    if (page > totalPages - 1) {
      setPage(totalPages - 1);
    }
  }, [page, totalPages]);

  const unreadIdsOnPage = useMemo(
    () =>
      messages
        .filter((msg) => msg.toAgentId === "operator" && !msg.readBy.includes("operator"))
        .map((msg) => msg.id),
    [messages],
  );

  const hasMessages = messages.length > 0;

  // Group messages by date for day separators
  const grouped = useMemo(() => {
    const groups: { label: string; items: typeof messages }[] = [];
    let currentLabel = "";
    for (const msg of messages) {
      const label = dateLabel(msg.sentAt);
      if (label !== currentLabel) {
        currentLabel = label;
        groups.push({ label, items: [] });
      }
      groups[groups.length - 1].items.push(msg);
    }
    return groups;
  }, [messages]);

  return (
    <PageShell maxWidth="full">
      <div className="space-y-6">
      {/* Page header */}
      <div className="flex items-start gap-3">
        <div className="w-10 h-10 rounded-2xl bg-sidebar-accent flex items-center justify-center shrink-0">
          <ActivityIcon className="w-5 h-5 text-brand-icon" strokeWidth={2} />
        </div>
        <div className="min-w-0 flex-1">
          <h1 className="text-2xl font-semibold leading-tight">Activity</h1>
          <p className="text-sm text-muted-foreground mt-1">
            Inbound messages, job updates, and channel events across all your agents.
          </p>
        </div>
      </div>

      {/* Mark All Read button */}
      {unreadIdsOnPage.length > 0 && (
        <div className="flex justify-center">
          <button
            onClick={() => { void markRead(unreadIdsOnPage); }}
            className="text-xs font-medium text-primary hover:text-primary/80 transition-colors px-3 py-1.5 rounded-full bg-primary/10 hover:bg-primary/15"
          >
            Mark All Read
          </button>
        </div>
      )}

      {!hasMessages && loading && (
        <div className="bg-card rounded-2xl border border-border divide-y divide-border overflow-hidden shadow-sm">
          {Array.from({ length: 5 }).map((_, i) => (
            <div key={i} className="flex items-start gap-3 px-4 py-3.5">
              <Skeleton className="w-8 h-8 rounded-full shrink-0" />
              <div className="flex-1 space-y-2">
                <div className="flex items-center gap-2">
                  <Skeleton className="h-4 w-20" />
                  <Skeleton className="h-3 w-12 ml-auto" />
                </div>
                <Skeleton className="h-3.5 w-3/4" />
                <Skeleton className="h-3 w-full" />
              </div>
            </div>
          ))}
        </div>
      )}

      {!hasMessages && !loading && (
        <div className="flex flex-col items-center justify-center text-center py-14">
          <div className="w-12 h-12 rounded-2xl bg-sidebar-accent flex items-center justify-center mb-3">
            <Inbox className="w-6 h-6 text-brand-icon" strokeWidth={1.75} />
          </div>
          <p className="text-sm font-medium text-foreground">No activity yet</p>
          <p className="text-xs text-muted-foreground mt-1 max-w-sm">
            Inbound messages and job events will appear here as your agents work.
          </p>
        </div>
      )}

      {grouped.map((group) => (
        <div key={group.label}>
          {/* Day separator */}
          <div className="flex items-center gap-3 mb-3">
            <div className="h-px flex-1 bg-border" />
            <span className="text-[11px] font-medium text-muted-foreground uppercase tracking-wider">{group.label}</span>
            <div className="h-px flex-1 bg-border" />
          </div>

          <div className="bg-card rounded-2xl border border-border divide-y divide-border overflow-hidden shadow-sm">
            {group.items.map((msg) => {
              const isRead = msg.toAgentId !== "operator" || msg.readBy.includes("operator");
              const name = agentName(msg.fromAgentId);
              const avatarColor = AVATAR_COLOURS[hashStr(msg.fromAgentId) % AVATAR_COLOURS.length];

              return (
                <button
                  key={msg.id}
                  onClick={() => navigate(`/jobs/${msg.jobId}`)}
                  className={`w-full flex items-start gap-3 px-4 py-3.5 text-left hover:bg-accent transition-colors ${!isRead ? "bg-accent/40" : ""}`}
                >
                  {/* Avatar */}
                  <div className={`w-8 h-8 rounded-full ${avatarColor} flex items-center justify-center text-xs font-bold shrink-0 mt-0.5`}>
                    {name[0]}
                  </div>

                  {/* Content */}
                  <div className="flex-1 min-w-0">
                    {/* Top row: agent name + badges + time */}
                    <div className="flex items-center gap-2">
                      <span className="text-sm font-semibold text-card-foreground">{name}</span>
                      {msg.alertKind === "task_failure" && (
                        <span className="text-[11px] px-1.5 py-0.5 rounded bg-destructive/15 text-destructive font-medium">
                          Failed
                        </span>
                      )}
                      {msg.inputNeeded && !isRead && (
                        <span className="text-[11px] px-1.5 py-0.5 rounded bg-warning/15 text-warning font-medium">
                          Needs input
                        </span>
                      )}
                      <span className="text-xs text-muted-foreground ml-auto shrink-0" title={msg.sentAt}>
                        {relativeTime(msg.sentAt)}
                      </span>
                      {!isRead && <span className="w-2 h-2 rounded-full bg-primary shrink-0" />}
                    </div>

                    {/* Subject */}
                    {msg.subject && (
                      <p className="text-sm text-card-foreground mt-0.5 truncate">{msg.subject}</p>
                    )}

                    {/* Body preview */}
                    <p className="text-xs text-muted-foreground line-clamp-2 mt-0.5 leading-relaxed">{msg.body}</p>
                  </div>
                </button>
              );
            })}
          </div>
        </div>
      ))}

      {/* Pagination */}
      {total > PAGE_SIZE && (
        <div className="flex items-center justify-between">
          <span className="text-xs text-muted-foreground">
            {total === 0 ? "0 messages" : `${offset + 1}–${Math.min(offset + messages.length, total)} of ${total}`}
          </span>
          <div className="flex items-center gap-2">
            <button
              onClick={() => setPage((p) => Math.max(0, p - 1))}
              disabled={page === 0}
              className="p-1 rounded border border-border bg-card hover:bg-accent text-muted-foreground disabled:opacity-40 transition-colors"
              aria-label="Previous page"
            >
              <ChevronLeft className="w-4 h-4" />
            </button>
            <span className="text-xs text-muted-foreground tabular-nums">
              {page + 1} / {totalPages}
            </span>
            <button
              onClick={() => setPage((p) => Math.min(totalPages - 1, p + 1))}
              disabled={page >= totalPages - 1}
              className="p-1 rounded border border-border bg-card hover:bg-accent text-muted-foreground disabled:opacity-40 transition-colors"
              aria-label="Next page"
            >
              <ChevronRight className="w-4 h-4" />
            </button>
          </div>
        </div>
      )}
      </div>
    </PageShell>
  );
}
