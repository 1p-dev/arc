import { Users } from "lucide-react";
import EmptyState from "@/components/EmptyState";
import { QuestionTitle } from "@/components/operator/QuestionText";
import type { OperatorRequest } from "@/gateway/jobsApi";
import { isUrgentNotificationLevel, normalizeNotificationLevel } from "@/lib/notification-level";
import { cn } from "@/lib/utils";

function formatAge(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "—";
  const seconds = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (seconds < 60) return "just now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86400)}d ago`;
}

function statusMeta(status: OperatorRequest["status"]): { label: string; className: string } {
  switch (status) {
    case "pending":
      return {
        label: "Waiting",
        className: "bg-[hsl(var(--status-warn))/0.12] text-[hsl(var(--status-warn))]",
      };
    case "answered":
      return {
        label: "Answered",
        className: "bg-[hsl(var(--status-done))/0.12] text-[hsl(var(--status-done))]",
      };
    case "timed_out":
      return {
        label: "Timed out",
        className: "bg-destructive/10 text-destructive",
      };
    case "cancelled":
    default:
      return {
        label: "Cancelled",
        className: "bg-muted text-muted-foreground",
      };
  }
}

function levelMeta(urgency: OperatorRequest["urgency"]): { label: string; className: string } {
  const level = normalizeNotificationLevel(urgency);
  switch (level) {
    case "urgent":
      return { label: "Urgent", className: "bg-destructive/10 text-destructive" };
    case "low":
      return { label: "Low", className: "bg-muted text-muted-foreground" };
    case "normal":
    default:
      return { label: "Normal", className: "bg-accent text-foreground" };
  }
}

function recipientLabel(request: OperatorRequest): string {
  return request.recipientDisplayName?.trim() || request.recipientContactId?.trim() || "Unknown contact";
}

function channelsLabel(channels: readonly string[]): string {
  return channels.length > 0 ? channels.join(", ") : "—";
}

function senderLabel(request: OperatorRequest): string {
  return request.sender?.label?.trim() || request.source.kind;
}

export function WaitingOnOthersList({
  requests,
  compact = false,
}: {
  requests: readonly OperatorRequest[];
  compact?: boolean;
}) {
  if (requests.length === 0) {
    if (compact) {
      return (
        <p data-testid="waiting-on-others-empty" className="py-8 text-center text-xs text-muted-foreground">
          Nothing waiting on others
        </p>
      );
    }
    return (
      <div data-testid="waiting-on-others-empty" className="rounded-lg border border-dashed border-border bg-card">
        <EmptyState
          icon={Users}
          title="Nothing waiting on others"
          description="Questions and notices sent to teammates or customers will appear here so you can track replies."
        />
      </div>
    );
  }

  if (compact) {
    return (
      <div data-testid="waiting-on-others-list" className="divide-y divide-border/50">
        {requests.map((req) => {
          const status = statusMeta(req.status);
          const level = levelMeta(req.urgency);
          const urgent = isUrgentNotificationLevel(req.urgency);
          return (
            <div key={req.id} data-waiting-on-other-item={req.id} className="px-4 py-3">
              <div className="mb-1 flex items-center gap-1.5 flex-wrap">
                <span className="text-xs font-semibold text-foreground">{recipientLabel(req)}</span>
                <span
                  data-testid="waiting-other-status"
                  className={cn(
                    "inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-semibold",
                    status.className,
                  )}
                >
                  {status.label}
                </span>
                <span
                  data-testid="waiting-other-level"
                  className={cn(
                    "inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-semibold",
                    level.className,
                  )}
                >
                  {level.label}
                </span>
                <span
                  data-testid="waiting-other-age"
                  className="ml-auto text-[11px] text-muted-foreground"
                  title={new Date(req.createdAt).toLocaleString()}
                >
                  {formatAge(req.createdAt)}
                </span>
              </div>
              {urgent && req.reason?.trim() ? (
                <p
                  data-testid="waiting-other-reason"
                  className="mb-0.5 text-[11px] font-medium text-destructive break-words"
                >
                  Urgent: {req.reason.trim()}
                </p>
              ) : null}
              <p className="text-xs text-foreground whitespace-pre-wrap break-words">
                <QuestionTitle text={req.question} />
              </p>
              {req.status === "answered" && req.answer?.trim() ? (
                <p className="mt-1 text-[11px] text-muted-foreground truncate" title={req.answer.trim()}>
                  Reply: {req.answer.trim()}
                </p>
              ) : null}
              <p className="mt-1 text-[11px] text-muted-foreground">
                via <span data-testid="waiting-other-channel">{channelsLabel(req.channels)}</span> · from{" "}
                {senderLabel(req)}
              </p>
            </div>
          );
        })}
      </div>
    );
  }

  return (
    <div data-testid="waiting-on-others-list" className="rounded-lg bg-card shadow-surface overflow-hidden">
      <table className="w-full text-xs">
        <thead className="bg-[color-mix(in_srgb,hsl(var(--muted))_50%,hsl(var(--card)))]">
          <tr>
            <th className="text-left px-4 py-3 font-semibold uppercase tracking-wide text-[11px] text-muted-foreground">
              Recipient
            </th>
            <th className="text-left px-4 py-3 font-semibold uppercase tracking-wide text-[11px] text-muted-foreground">
              Item
            </th>
            <th className="text-left px-4 py-3 font-semibold uppercase tracking-wide text-[11px] text-muted-foreground">
              Channel
            </th>
            <th className="text-left px-4 py-3 font-semibold uppercase tracking-wide text-[11px] text-muted-foreground">
              Level
            </th>
            <th className="text-left px-4 py-3 font-semibold uppercase tracking-wide text-[11px] text-muted-foreground">
              Age
            </th>
            <th className="text-left px-4 py-3 font-semibold uppercase tracking-wide text-[11px] text-muted-foreground">
              Status
            </th>
          </tr>
        </thead>
        <tbody>
          {requests.map((req) => {
            const status = statusMeta(req.status);
            const level = levelMeta(req.urgency);
            const urgent = isUrgentNotificationLevel(req.urgency);
            return (
              <tr
                key={req.id}
                data-waiting-on-other-item={req.id}
                className="border-t border-border hover:bg-muted/30 transition-colors"
              >
                <td className="px-4 py-3 font-semibold text-foreground whitespace-nowrap">
                  {recipientLabel(req)}
                </td>
                <td className="px-4 py-3 text-foreground max-w-[24rem]">
                  <div className="truncate">
                    <QuestionTitle text={req.question} />
                  </div>
                  {urgent && req.reason?.trim() ? (
                    <div
                      data-testid="waiting-other-reason"
                      className="truncate text-[11px] font-medium text-destructive mt-0.5"
                      title={req.reason.trim()}
                    >
                      Urgent: {req.reason.trim()}
                    </div>
                  ) : null}
                  {req.status === "answered" && req.answer?.trim() ? (
                    <div className="truncate text-[11px] text-muted-foreground mt-0.5" title={req.answer.trim()}>
                      Reply: {req.answer.trim()}
                    </div>
                  ) : null}
                  <div className="text-[11px] text-muted-foreground mt-0.5">from {senderLabel(req)}</div>
                </td>
                <td data-testid="waiting-other-channel" className="px-4 py-3 text-muted-foreground whitespace-nowrap">
                  {channelsLabel(req.channels)}
                </td>
                <td className="px-4 py-3 whitespace-nowrap">
                  <span
                    data-testid="waiting-other-level"
                    className={cn(
                      "inline-flex items-center rounded-full px-2.5 py-0.5 text-[11px] font-semibold",
                      level.className,
                    )}
                  >
                    {level.label}
                  </span>
                </td>
                <td
                  data-testid="waiting-other-age"
                  className="px-4 py-3 text-muted-foreground whitespace-nowrap"
                  title={new Date(req.createdAt).toLocaleString()}
                >
                  {formatAge(req.createdAt)}
                </td>
                <td className="px-4 py-3 whitespace-nowrap">
                  <span
                    data-testid="waiting-other-status"
                    className={cn(
                      "inline-flex items-center rounded-full px-2.5 py-0.5 text-[11px] font-semibold",
                      status.className,
                    )}
                  >
                    {status.label}
                  </span>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
