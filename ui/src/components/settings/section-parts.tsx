/**
 * Small presentational parts shared by the Admin pages that report on a
 * subsystem: status pills, labelled metrics, and the section header that pairs
 * a title with its status. Extracted from Settings.tsx when Search Index became
 * its own page and needed the same vocabulary.
 */
import { useState, type ReactNode } from "react";

export function formatDateTime(value?: string): string {
  if (!value) return "Unknown";
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return value;
  return parsed.toLocaleString();
}

export function describeRun(run: {
  runType?: string;
  source?: string;
}): string {
  const typeLabels: Record<string, string> = {
    full: "Full resync",
    scope: "Scope reindex",
    replace: "Replace",
    patch: "Patch",
    incremental: "Incremental",
  };
  const runType = typeLabels[run.runType ?? ""] ?? run.runType ?? "Run";
  const source = run.source && run.source !== "all" ? ` \u2022 ${run.source}` : "";
  return `${runType}${source}`;
}

export function RunMetric({ label, value }: { label: string; value: number }) {
  return (
    <div className="rounded-lg border border-border bg-card px-3 py-2">
      <div className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">{label}</div>
      <div className="text-sm font-medium text-foreground">{value}</div>
    </div>
  );
}

export type MetricTone = "default" | "muted" | "danger" | "mono";

export function Metric({
  label,
  value,
  tone = "default",
  fullWidth = false,
  className = "",
}: {
  label: string;
  value: ReactNode;
  tone?: MetricTone;
  fullWidth?: boolean;
  className?: string;
}) {
  const valueTone =
    tone === "danger"
      ? "text-destructive"
      : tone === "muted"
        ? "text-muted-foreground"
        : "text-foreground";
  const mono = tone === "mono" ? "font-mono" : "";
  return (
    <div className={`rounded-lg border border-border bg-card px-3 py-2.5 ${fullWidth ? "sm:col-span-full" : ""} ${className}`}>
      <div className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">{label}</div>
      <div className={`text-sm font-medium mt-0.5 break-all ${valueTone} ${mono}`}>{value}</div>
    </div>
  );
}

export type StatusTone = "ok" | "warn" | "bad" | "unknown";

export function StatusPill({ tone, label }: { tone: StatusTone; label: string }) {
  const styles: Record<StatusTone, { dot: string; bg: string; text: string }> = {
    ok: { dot: "bg-[hsl(var(--status-running))]", bg: "bg-[hsl(var(--status-running)/0.10)]", text: "text-[hsl(var(--status-running))]" },
    warn: { dot: "bg-amber-500", bg: "bg-amber-500/10", text: "text-[hsl(var(--tone-warning-fg))]" },
    bad: { dot: "bg-destructive", bg: "bg-destructive/10", text: "text-destructive" },
    unknown: { dot: "bg-muted-foreground", bg: "bg-muted", text: "text-muted-foreground" },
  };
  const s = styles[tone];
  return (
    <span className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium ${s.bg} ${s.text}`}>
      <span className={`inline-block w-1.5 h-1.5 rounded-full ${s.dot}`} />
      {label}
    </span>
  );
}

export function SessionsByAgent({ byAgent }: { byAgent: Record<string, number> }) {
  const entries = Object.entries(byAgent).sort((a, b) => b[1] - a[1]);
  const [expanded, setExpanded] = useState(false);
  const collapsedLimit = 6;
  const visible = expanded ? entries : entries.slice(0, collapsedLimit);
  const max = entries[0]?.[1] ?? 1;
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between">
        <div className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
          Sessions By Agent
        </div>
        {entries.length > collapsedLimit && (
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            className="text-xs text-muted-foreground hover:text-foreground transition-colors"
          >
            {expanded ? "Show less" : `Show all ${entries.length}`}
          </button>
        )}
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
        {visible.map(([agent, count]) => {
          const pct = Math.max(4, Math.round((count / max) * 100));
          return (
            <div key={agent} className="relative rounded-md border border-border bg-card overflow-hidden">
              <div
                className="absolute inset-y-0 left-0 bg-[hsl(var(--brand-icon)/0.10)]"
                style={{ width: `${pct}%` }}
                aria-hidden
              />
              <div className="relative flex items-center justify-between gap-2 px-2.5 py-1.5">
                <span className="text-xs font-medium text-foreground truncate">{agent}</span>
                <span className="text-xs font-mono tabular-nums text-muted-foreground shrink-0">{count}</span>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

export function SectionHeader({
  title,
  description,
  status,
}: {
  title: string;
  description?: ReactNode;
  status?: { tone: StatusTone; label: string };
}) {
  return (
    <div className="flex items-start justify-between gap-3">
      <div className="min-w-0">
        <h2 className="text-base font-semibold text-foreground mb-0.5">{title}</h2>
        {description && (
          <p className="text-xs text-muted-foreground">{description}</p>
        )}
      </div>
      {status && <div className="shrink-0 pt-0.5"><StatusPill tone={status.tone} label={status.label} /></div>}
    </div>
  );
}
