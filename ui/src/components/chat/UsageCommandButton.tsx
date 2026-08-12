import { useState, useRef, useEffect, useCallback, useMemo } from "react";
import { Slash, Brain, Hash, MessageSquare, Settings, Zap, Activity } from "lucide-react";
import { Skeleton } from "@/components/ui/skeleton";
import { useProviderUsage } from "@/gateway/jobsApi";
import {
  formatProviderUsageBalance,
  formatProviderUsageFreshness,
  providerUsageAccountIssue,
} from "@/gateway/providerUsage";
import { providerStatusUrl } from "@/components/ProviderDetailModal";

// ---------------------------------------------------------------------------
// Slash commands (mirrors SlashCommandPalette catalog)
// ---------------------------------------------------------------------------

interface SlashCommand {
  command: string;
  description: string;
  category: "session" | "model" | "tools" | "info";
}

const COMMANDS: SlashCommand[] = [
  { command: "/stop", description: "Stop the current response", category: "session" },
  { command: "/compact", description: "Compact conversation context", category: "session" },
  { command: "/model", description: "Show or switch model", category: "model" },
  { command: "/think", description: "Set thinking level", category: "model" },
  { command: "/reasoning", description: "Toggle reasoning output", category: "model" },
  { command: "/verbose", description: "Toggle verbose output", category: "tools" },
  { command: "/elevated", description: "Toggle elevated mode", category: "tools" },
  { command: "/usage", description: "Show token usage", category: "tools" },
  { command: "/skill", description: "Run a skill by name", category: "tools" },
  { command: "/status", description: "Show conversation status", category: "info" },
  { command: "/commands", description: "List all commands", category: "info" },
  { command: "/context", description: "Show context usage", category: "info" },
  { command: "/whoami", description: "Show your sender identity", category: "info" },
];

const CATEGORY_LABELS: Record<string, string> = {
  session: "Conversation",
  model: "Model",
  tools: "Tools",
  info: "Info",
};

const CATEGORY_ICONS: Record<string, typeof Zap> = {
  session: MessageSquare,
  model: Brain,
  tools: Settings,
  info: Hash,
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function formatResetTime(resetAt: number): string {
  const now = Date.now();
  const diffMs = resetAt - now;
  if (diffMs <= 0) return "Now";
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 60) return `Resets in ${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `Resets in ${hours}h`;
  const days = Math.floor(hours / 24);
  return `Resets in ${days}d`;
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

/**
 * A "/" button placed in the composer toolbar that opens a panel with
 * provider rate-limit usage bars and a scrollable command list.
 */
export function UsageCommandButton({ onCommand }: { onCommand?: (cmd: string) => void }) {
  const [open, setOpen] = useState(false);
  const panelRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);

  // Close on outside click
  useEffect(() => {
    if (!open) return;
    const handler = (e: MouseEvent) => {
      if (
        panelRef.current &&
        !panelRef.current.contains(e.target as Node) &&
        buttonRef.current &&
        !buttonRef.current.contains(e.target as Node)
      ) {
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [open]);

  // Close on Escape
  useEffect(() => {
    if (!open) return;
    const handler = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [open]);

  const handleCommand = useCallback(
    (cmd: string) => {
      setOpen(false);
      onCommand?.(cmd);
    },
    [onCommand],
  );

  // Group commands by category
  const grouped = useMemo(() => {
    const map = new Map<string, SlashCommand[]>();
    for (const cmd of COMMANDS) {
      const group = map.get(cmd.category) ?? [];
      group.push(cmd);
      map.set(cmd.category, group);
    }
    return map;
  }, []);

  return (
    <div className="relative">
      <button
        ref={buttonRef}
        type="button"
        onClick={() => setOpen((v) => !v)}
        className={`shrink-0 w-8 h-8 rounded-full flex items-center justify-center transition-colors cursor-pointer ${
          open
            ? "bg-accent text-foreground"
            : "hover:bg-accent text-muted-foreground hover:text-foreground"
        }`}
        title="Commands & usage"
        aria-label="Commands and usage"
        aria-expanded={open}
      >
        <Slash className="w-4 h-4" aria-hidden="true" />
      </button>

      {open && (
        <div
          ref={panelRef}
          className="absolute bottom-full right-0 mb-2 w-80 bg-card border border-border rounded-xl shadow-lg z-50 overflow-hidden flex flex-col"
          style={{ maxHeight: "min(480px, 65vh)" }}
        >
          {/* Provider usage bars */}
          <ProviderUsageBars />

          {/* Divider */}
          <div className="border-t border-border" />

          {/* Command list */}
          <div className="overflow-y-auto flex-1 py-1">
            {[...grouped.entries()].map(([category, cmds]) => {
              const Icon = CATEGORY_ICONS[category] ?? Hash;
              return (
                <div key={category}>
                  <div className="flex items-center gap-1.5 px-3 pt-2 pb-1 text-[10px] uppercase tracking-wider text-muted-foreground/60 font-semibold">
                    <Icon className="w-3 h-3" />
                    {CATEGORY_LABELS[category] ?? category}
                  </div>
                  {cmds.map((cmd) => (
                    <button
                      key={cmd.command}
                      type="button"
                      onClick={() => handleCommand(cmd.command)}
                      className="w-full flex items-center gap-3 px-3 py-1.5 text-left transition-colors hover:bg-accent"
                    >
                      <span className="text-sm font-mono text-foreground">{cmd.command}</span>
                      <span className="text-xs text-muted-foreground truncate">{cmd.description}</span>
                    </button>
                  ))}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Provider usage bars (rate limit windows from usage.status)
// ---------------------------------------------------------------------------

function ProviderUsageBars() {
  const { data, loading, refreshing } = useProviderUsage();
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);

  if (loading) {
    // Match skeleton count to previous data, or default to 1 provider with 3 bars
    const skeletonGroups = data?.providers
      ?.filter((p) => p.windows.length > 0 || p.balance)
      .map((p) =>
        p.windows.length > 0
          ? p.windows.map(() => ({ w: "w-24", bar: "w-[15%]" }))
          : [{ w: "w-28", bar: "w-0" }],
      ) ?? [[{ w: "w-28", bar: "w-[30%]" }, { w: "w-24", bar: "w-[8%]" }, { w: "w-32", bar: "w-[2%]" }]];

    return (
      <div className="px-3 py-3 space-y-3">
        {skeletonGroups.map((bars, gi) => (
          <div key={gi}>
            {gi > 0 && <div className="border-t border-border mb-3 -mx-3" />}
            <div className="space-y-2">
              <Skeleton className="h-3 w-20 rounded" />
              {bars.map((s, i) => (
                <div key={i}>
                  <div className="flex items-center justify-between mb-1">
                    <Skeleton className={`h-3.5 ${s.w} rounded`} />
                    <Skeleton className="h-3.5 w-8 rounded" />
                  </div>
                  <div className="h-1.5 w-full rounded-full bg-muted overflow-hidden">
                    <Skeleton className={`h-full ${s.bar} rounded-full`} />
                  </div>
                  <Skeleton className="h-2.5 w-16 rounded mt-1" />
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>
    );
  }

  const providers =
    data?.providers?.filter(
      (p) => p.windows.length > 0 || p.balance || p.error || p.refreshIssue,
    ) ?? [];

  if (providers.length === 0) {
    return (
      <div className="px-3 py-3">
        <div className="text-[10px] uppercase tracking-wider text-muted-foreground/60 font-semibold">Usage</div>
        <p className="text-xs text-muted-foreground mt-1">No usage data available</p>
      </div>
    );
  }

  return (
    <div className="px-3 py-3 space-y-3">
      {providers.map((p, idx) => {
        const statusUrl = providerStatusUrl(p.provider);
        const freshness = formatProviderUsageFreshness(
          refreshing && !p.refreshing ? { ...p, refreshing: true } : p,
          data?.updatedAt,
          now,
        );
        const actionableIssue = providerUsageAccountIssue(p);
        const legacyError = p.refreshIssue ? null : p.error;
        return (
        <div key={p.profileId ?? p.provider}>
          {idx > 0 && <div className="border-t border-border mb-3 -mx-3" />}
          <div className="flex items-center justify-between gap-2 mb-2">
            <span className="text-[10px] uppercase tracking-wider text-muted-foreground/60 font-semibold">
              {p.displayName}
            </span>
            {statusUrl && (
              <a
                href={statusUrl}
                target="_blank"
                rel="noreferrer noopener"
                onClick={(e) => e.stopPropagation()}
                className="flex items-center gap-1 text-[10px] text-muted-foreground/60 hover:text-foreground transition-colors"
                title="Service status"
              >
                <Activity className="h-3 w-3" />
                Status
              </a>
            )}
          </div>
          {p.windows.length > 0 ? (
            <div className="space-y-2">
              {p.windows.map((w, i) => (
                <UsageBar
                  key={`${w.label}-${i}`}
                  label={w.label}
                  percent={w.usedPercent}
                  resetAt={w.resetAt}
                />
              ))}
            </div>
          ) : null}
          {p.balance ? (
            <div className={`${p.windows.length > 0 ? "mt-2 border-t border-border pt-2" : ""} flex items-center justify-between gap-3`}>
              <span className="text-xs font-medium text-foreground">{p.balance.label}</span>
              <span className="text-xs tabular-nums font-semibold text-foreground">
                {formatProviderUsageBalance(p.balance)}
              </span>
            </div>
          ) : null}
          {p.windows.length === 0 && !p.balance && (p.error || p.refreshIssue) ? (
            <p className="text-xs text-muted-foreground">
              {actionableIssue?.message ??
                p.refreshIssue?.issue?.message ??
                p.refreshIssue?.message ??
                legacyError ??
                "Usage information is temporarily unavailable."}
            </p>
          ) : null}
          {freshness ? (
            <p className="mt-2 border-t border-border pt-1 text-[10px] text-muted-foreground/70">
              {freshness}
            </p>
          ) : null}
        </div>
        );
      })}
    </div>
  );
}

function UsageBar({ label, percent, resetAt }: { label: string; percent: number; resetAt?: number }) {
  const clamped = Math.max(0, Math.min(100, Math.round(percent)));
  // Colour: blue under 60%, amber 60-85%, red above 85%
  const barColor =
    clamped >= 85
      ? "bg-destructive"
      : clamped >= 60
        ? "bg-[hsl(var(--status-warn))]"
        : "bg-blue-500";

  return (
    <div>
      <div className="flex items-center justify-between mb-1">
        <span className="text-xs font-medium text-foreground">{label}</span>
        <span className="text-xs tabular-nums text-muted-foreground">{clamped}%</span>
      </div>
      <div className="h-1.5 w-full rounded-full bg-muted overflow-hidden">
        <div
          className={`h-full rounded-full transition-[width] ${barColor}`}
          style={{ width: `${clamped}%` }}
        />
      </div>
      {resetAt != null && resetAt > 0 && (
        <div className="text-[10px] text-muted-foreground/60 mt-0.5">{formatResetTime(resetAt)}</div>
      )}
    </div>
  );
}
