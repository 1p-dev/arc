import { useEffect, useMemo, useState } from "react";
import { AssistExplainButton } from "@/site-assist/AssistPrompt";
import { BarChart, Bar, XAxis, YAxis, Tooltip, ResponsiveContainer } from "recharts";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";
import { Info, X, BarChart3 } from "lucide-react";
import PageHeader from "@/components/PageHeader";
import PageShell from "@/components/PageShell";
import { Skeleton } from "@/components/ui/skeleton";
import { useUsageData } from "../gateway/jobsApi";
import { useSetPageSubtitle } from "../contexts/PageSubtitleContext";

const ESTIMATE_NOTICE_KEY = "oc:usage-estimate-notice-dismissed";

function EstimateNotice() {
  const [dismissed, setDismissed] = useState(() => {
    try {
      return localStorage.getItem(ESTIMATE_NOTICE_KEY) === "1";
    } catch {
      return false;
    }
  });

  if (dismissed) return null;

  const handleDismiss = () => {
    setDismissed(true);
    try {
      localStorage.setItem(ESTIMATE_NOTICE_KEY, "1");
    } catch { /* ignore */ }
  };

  return (
    <div className="rounded-lg border border-destructive/30 bg-destructive/12 px-4 py-3">
      <div className="flex items-start gap-3">
        <Info className="w-4 h-4 text-destructive mt-0.5 shrink-0" />
        <div className="flex-1 min-w-0">
          <p className="text-sm font-medium text-foreground">
            These numbers are estimates only.
          </p>
          <p className="text-xs text-muted-foreground mt-0.5">
            If you've connected via a subscription (Anthropic, ChatGPT, etc.) you can disregard these figures.
            For real usage and billing, check your provider's usage page directly.
          </p>
        </div>
        <button
          onClick={handleDismiss}
          className="text-muted-foreground hover:text-foreground transition-colors shrink-0"
          title="Dismiss"
        >
          <X className="w-4 h-4" />
        </button>
      </div>
    </div>
  );
}

type Period = "Today" | "This Week" | "This Month" | "This Year" | "All Time";
type ChartTab = "Cost" | "Tokens" | "Messages";

const periods: Period[] = ["Today", "This Week", "This Month", "This Year", "All Time"];
const chartTabs: ChartTab[] = ["Cost", "Tokens", "Messages"];

function periodToDates(period: Period): { startDate?: string; endDate?: string } {
  const now = new Date();
  const ymd = (d: Date) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  const today = ymd(now);

  switch (period) {
    case "Today":
      return { startDate: today, endDate: today };
    case "This Week": {
      const start = new Date(now);
      start.setDate(start.getDate() - start.getDay());
      return { startDate: ymd(start), endDate: today };
    }
    case "This Month":
      return { startDate: `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-01`, endDate: today };
    case "This Year":
      return { startDate: `${now.getFullYear()}-01-01`, endDate: today };
    case "All Time":
      return {};
  }
}

function periodSubtitle(period: Period): string {
  const now = new Date();
  const fmt = (d: Date) => d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
  switch (period) {
    case "Today": return fmt(now);
    case "This Week": {
      const start = new Date(now);
      start.setDate(start.getDate() - start.getDay());
      start.setHours(0, 0, 0, 0);
      return `${fmt(start)} — ${fmt(now)}`;
    }
    case "This Month": {
      const start = new Date(now.getFullYear(), now.getMonth(), 1);
      return `${fmt(start)} — ${fmt(now)}`;
    }
    case "This Year": {
      const start = new Date(now.getFullYear(), 0, 1);
      return `${fmt(start)} — ${fmt(now)}`;
    }
    case "All Time": return "All time";
  }
}

function formatDate(isoDate: string): string {
  const [year, month, day] = isoDate.split("-").map(Number);
  return new Date(year, month - 1, day).toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(0)}K`;
  return String(n);
}

function formatCost(n: number): string {
  if (n === 0) return "$0.00";
  if (n < 0.01) return `$${n.toFixed(4)}`;
  return `$${n.toFixed(2)}`;
}

function modelLabel(provider?: string, model?: string): string {
  const m = model ?? "unknown";
  // Strip provider prefix if model already contains it (e.g. "anthropic/claude-opus-4-6")
  if (m.includes("/")) return m.split("/").slice(1).join("/");
  return m;
}

function agentLabel(agentId: string): string {
  const last = agentId.split(":").at(-1) ?? agentId;
  return last.charAt(0).toUpperCase() + last.slice(1);
}

const USAGE_ASSIST_DEF = defineAssist({
  id: "usage",
  title: "Usage",
  coverage: {
    level: "info",
    notes:
      "Read-only dashboards; the account and live usage are also available to the assistant through " +
      "its tools.",
  },
  summary:
    "The Usage page: token and cost usage broken down by provider, agent, and session, with a " +
    "time-range filter. A read-only dashboard.",
  context:
    "For \"which account am I on\", \"what plan\", or \"how much have I used\", the `whoami` tool and the " +
    "`providers_info` tool carry the live account, plan, and usage, and the `models-providers` skill " +
    "is the wider surface. This page is the visual breakdown; nothing here is an action.",
  panel: {
    autoOpen: true,
    title: "Usage",
    placeholder: "Ask about your usage and costs…",
  },
});

export default function Usage() {
  useAssistDefinition(USAGE_ASSIST_DEF, "page");
  const [period, setPeriod] = useState<Period>("This Week");
  const [chartTab, setChartTab] = useState<ChartTab>("Cost");

  const { startDate, endDate } = useMemo(() => periodToDates(period), [period]);
  const { data, loading, error } = useUsageData(startDate, endDate);

  const setSubtitle = useSetPageSubtitle("/admin/usage");
  useEffect(() => {
    setSubtitle(periodSubtitle(period));
  }, [period, setSubtitle]);

  const chartData = useMemo(() => {
    if (!data) return [];
    return data.daily.map((d) => ({
      date: formatDate(d.date),
      value: chartTab === "Cost" ? d.cost : chartTab === "Tokens" ? d.tokens : d.messages,
    }));
  }, [data, chartTab]);

  const totals = data?.totals;
  const hasCost = (totals?.totalCost ?? 0) > 0;
  const totalPct = (n: number, total: number) =>
    total > 0 ? Math.round((n / total) * 1000) / 10 : 0;

  const totalTokens = totals?.totalTokens ?? 0;
  const byModel = data?.byModel ?? [];
  const byAgent = data?.byAgent ?? [];

  const periodPicker = (
    <div className="flex bg-muted rounded-lg p-0.5 shrink-0">
      {periods.map((p) => (
        <button
          key={p}
          onClick={() => setPeriod(p)}
          className={`px-3 py-1.5 text-xs font-medium rounded-xl transition-colors ${
            period === p
              ? "bg-card text-foreground shadow-sm"
              : "text-muted-foreground hover:text-foreground"
          }`}
        >
          {p}
        </button>
      ))}
    </div>
  );

  if (loading) {
    return (
      <PageShell>
        <div className="space-y-6">
          <PageHeader
            icon={BarChart3}
            title="Usage"
            titleAction={(
              <AssistExplainButton
                prompt="Explain this Usage page: what a token is, what drives the cost, and how I find what is spending the most."
                title="Ask Easy Support about usage"
              />
            )}
            description="Token consumption and cost across providers, agents, and models."
          />

          <EstimateNotice />
          <div className="flex items-center justify-between gap-4">
            <div className="flex gap-6">
              <Skeleton className="h-5 w-24" />
              <Skeleton className="h-5 w-20" />
              <Skeleton className="h-5 w-28" />
              <Skeleton className="h-5 w-24" />
            </div>
            {periodPicker}
          </div>
          <div className="bg-card rounded-lg border border-border shadow-sm p-5">
            <div className="flex items-center justify-between mb-4">
              <Skeleton className="h-4 w-20" />
              <Skeleton className="h-7 w-40 rounded-lg" />
            </div>
            <div className="h-64 flex items-end gap-2 px-8 pb-4">
              {Array.from({ length: 7 }, (_, i) => (
                <Skeleton key={i} className="flex-1 rounded-t" style={{ height: `${30 + Math.random() * 60}%` }} />
              ))}
            </div>
          </div>
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            {[0, 1].map((i) => (
              <div key={i} className="bg-card rounded-lg border border-border shadow-sm p-5 space-y-4">
                <Skeleton className="h-4 w-24" />
                {Array.from({ length: 3 }, (_, j) => (
                  <div key={j} className="flex items-center gap-4">
                    <Skeleton className="h-4 w-32" />
                    <Skeleton className="h-1.5 w-16 rounded-full" />
                    <Skeleton className="h-4 w-12 ml-auto" />
                  </div>
                ))}
              </div>
            ))}
          </div>
        </div>
      </PageShell>
    );
  }

  return (
    <PageShell>
      <div className="space-y-6">
      <PageHeader
        icon={BarChart3}
        title="Usage"
        description="Token consumption and cost across providers, agents, and models."
      />

      <EstimateNotice />
      {/* Period picker first on mobile, then a 2x2 grid of stat tiles —
          the previous inline "12.3M tokens · $14.04 cost · 324 messages …"
          row wrapped awkwardly and read as plain copy. Tile geometry
          gives each metric the same visual weight on every viewport. */}
      <div className="overflow-x-auto scrollbar-none -mx-1 px-1 sm:hidden">{periodPicker}</div>
      <div className="flex items-center justify-between gap-4">
        {totals ? (
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 sm:gap-3 flex-1">
            <div className="rounded-lg border border-border bg-card px-3 py-2.5">
              <div className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">Tokens</div>
              <div className="text-sm sm:text-base font-bold text-card-foreground tabular-nums">{formatTokens(totals.totalTokens)}</div>
            </div>
            {hasCost && (
              <div className="rounded-lg border border-border bg-card px-3 py-2.5">
                <div className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">Cost</div>
                <div className="text-sm sm:text-base font-bold text-card-foreground tabular-nums">{formatCost(totals.totalCost)}</div>
              </div>
            )}
            <div className="rounded-lg border border-border bg-card px-3 py-2.5">
              <div className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">Messages</div>
              <div className="text-sm sm:text-base font-bold text-card-foreground tabular-nums">{data?.messages.total ?? 0}</div>
            </div>
            <div className="rounded-lg border border-border bg-card px-3 py-2.5">
              <div className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">Tool calls</div>
              <div className="text-sm sm:text-base font-bold text-card-foreground tabular-nums">{data?.messages.toolCalls ?? 0}</div>
            </div>
          </div>
        ) : (
          <span />
        )}
        <div className="hidden sm:block overflow-x-auto scrollbar-none -mx-1 px-1">
          {periodPicker}
        </div>
      </div>

      {/* Chart */}
      <div className="bg-card rounded-lg border border-border shadow-sm p-3 sm:p-5">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 mb-4">
          <h2 className="text-sm font-semibold text-card-foreground">Over Time</h2>
          <div className="flex bg-muted rounded-lg p-0.5 self-start sm:self-auto">
            {chartTabs.map((t) => (
              <button
                key={t}
                onClick={() => setChartTab(t)}
                className={`px-3 py-1 text-xs font-medium rounded-xl transition-colors ${
                  chartTab === t
                    ? "bg-card text-foreground shadow-sm"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                {t}
              </button>
            ))}
          </div>
        </div>
        <div className="h-64">
          {error ? (
            <div className="h-full flex items-center justify-center text-sm text-muted-foreground">
              Failed to load usage data
            </div>
          ) : chartData.length === 0 ? (
            <div className="h-full flex items-center justify-center text-sm text-muted-foreground">
              No activity in this period
            </div>
          ) : (
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={chartData}>
                <XAxis dataKey="date" tick={{ fontSize: 11 }} stroke="hsl(var(--muted-foreground))" />
                <YAxis
                  tick={{ fontSize: 11 }}
                  stroke="hsl(var(--muted-foreground))"
                  allowDecimals={chartTab === "Cost"}
                  tickFormatter={chartTab === "Cost" ? (v) => `$${v.toFixed(2)}` : undefined}
                />
                <Tooltip
                  contentStyle={{
                    backgroundColor: "hsl(var(--card))",
                    border: "1px solid hsl(var(--border))",
                    borderRadius: "8px",
                    fontSize: "12px",
                  }}
                  formatter={(value: number) => [
                    chartTab === "Cost" ? formatCost(value) : value.toLocaleString(),
                    chartTab,
                  ]}
                />
                <Bar dataKey="value" fill="hsl(var(--primary))" radius={[4, 4, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          )}
        </div>
      </div>

      {/* By Model + By Agent */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <div className="bg-card rounded-lg border border-border shadow-sm p-5">
          <h2 className="text-sm font-semibold text-card-foreground mb-4">By Model</h2>
          {byModel.length === 0 ? (
            <p className="text-sm text-muted-foreground">No model usage in this period</p>
          ) : (
            <table className="w-full">
              <thead>
                <tr className="text-xs text-muted-foreground uppercase tracking-wider">
                  <th className="text-left pb-3 font-medium">Model</th>
                  {hasCost && <th className="text-left pb-3 font-medium">Cost</th>}
                  <th className="text-left pb-3 font-medium">%</th>
                  <th className="text-right pb-3 font-medium">Tokens</th>
                </tr>
              </thead>
              <tbody>
                {byModel.map((m, i) => {
                  const pct = totalPct(m.totals.totalTokens, totalTokens);
                  return (
                    <tr key={i} className="border-t border-border">
                      <td className="py-3 text-sm font-medium text-card-foreground">
                        {modelLabel(m.provider, m.model)}
                        {m.provider && (
                          <span className="ml-1.5 text-[11px] text-muted-foreground">{m.provider.split("/")[0]}</span>
                        )}
                      </td>
                      {hasCost && (
                        <td className="py-3 text-sm text-card-foreground">{formatCost(m.totals.totalCost)}</td>
                      )}
                      <td className="py-3">
                        <div className="flex items-center gap-2">
                          <div className="w-16 h-1.5 bg-muted rounded-full overflow-hidden">
                            <div className="h-full bg-warning rounded-full" style={{ width: `${Math.min(pct, 100)}%` }} />
                          </div>
                          <span className="text-xs text-muted-foreground">{pct}%</span>
                        </div>
                      </td>
                      <td className="py-3 text-sm text-muted-foreground text-right">
                        {formatTokens(m.totals.totalTokens)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>

        <div className="bg-card rounded-lg border border-border shadow-sm p-5">
          <h2 className="text-sm font-semibold text-card-foreground mb-4">By Agent</h2>
          {byAgent.length === 0 ? (
            <p className="text-sm text-muted-foreground">No agent activity in this period</p>
          ) : (
            <table className="w-full">
              <thead>
                <tr className="text-xs text-muted-foreground uppercase tracking-wider">
                  <th className="text-left pb-3 font-medium">Agent</th>
                  {hasCost && <th className="text-left pb-3 font-medium">Cost</th>}
                  <th className="text-left pb-3 font-medium">%</th>
                  <th className="text-right pb-3 font-medium">Tokens</th>
                </tr>
              </thead>
              <tbody>
                {byAgent.map((a) => {
                  const pct = totalPct(a.totals.totalTokens, totalTokens);
                  return (
                    <tr key={a.agentId} className="border-t border-border">
                      <td className="py-3">
                        <div className="flex items-center gap-2">
                          <div className="w-6 h-6 rounded-full bg-muted flex items-center justify-center text-[11px] font-medium text-muted-foreground">
                            {agentLabel(a.agentId)[0]}
                          </div>
                          <span className="text-sm font-medium text-card-foreground">{agentLabel(a.agentId)}</span>
                        </div>
                      </td>
                      {hasCost && (
                        <td className="py-3 text-sm text-card-foreground">{formatCost(a.totals.totalCost)}</td>
                      )}
                      <td className="py-3">
                        <div className="flex items-center gap-2">
                          <div className="w-16 h-1.5 bg-muted rounded-full overflow-hidden">
                            <div className="h-full bg-primary rounded-full" style={{ width: `${Math.min(pct, 100)}%` }} />
                          </div>
                          <span className="text-xs text-muted-foreground">{pct}%</span>
                        </div>
                      </td>
                      <td className="py-3 text-sm text-muted-foreground text-right">
                        {formatTokens(a.totals.totalTokens)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      </div>
      </div>
    </PageShell>
  );
}
