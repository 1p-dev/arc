import { useEffect, useMemo, useState } from "react";
import { AssistExplainButton } from "@/site-assist/AssistPrompt";
import { BarChart, Bar, XAxis, YAxis, Tooltip, ResponsiveContainer, ReferenceLine } from "recharts";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";
import { Info, X, BarChart3, KeyRound, ScrollText } from "lucide-react";
import { Link, useLocation } from "react-router-dom";
import PageHeader from "@/components/PageHeader";
import PageShell from "@/components/PageShell";
import { ResponsiveTab, ResponsiveTabHeader } from "@/components/ui/responsive-tab-header";
import UsageCallsTab from "./usage/UsageCallsTab";
import { Skeleton } from "@/components/ui/skeleton";
import { useApiKeyUsage, useUsageData } from "../gateway/jobsApi";
import { formatCost, formatTokens } from "@/lib/format-usage";
import { useSetPageSubtitle } from "../contexts/PageSubtitleContext";
import { Notice, NoticeEnd, NoticeText, NoticeTitle } from "@/components/ui/notice";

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
    } catch {
      /* ignore */
    }
  };

  return (
    <Notice tone="info" accent>
      <Info aria-hidden="true" />
      <NoticeTitle>These numbers are estimates only.</NoticeTitle>
      <NoticeText>
        Turns a subscription or plan serves (a Claude or ChatGPT sign-in, a coding plan) are
        recorded at $0 from this version on; earlier figures for them are API-equivalent
        estimates. For real usage and billing, check your provider's usage page directly.
      </NoticeText>
      <NoticeEnd>
        <button
          onClick={handleDismiss}
          className="text-muted-foreground hover:text-foreground transition-colors shrink-0"
          title="Dismiss"
        >
          <X className="w-4 h-4" />
        </button>
      </NoticeEnd>
    </Notice>
  );
}

/**
 * Two routed tabs rather than one page that only totals things: Overview says
 * what was spent, API calls says what was actually sent. Each is its own URL,
 * so a deep link opens the view it names and Back walks between them.
 */
const TABS = [
  { key: "overview", label: "Overview", path: "/admin/usage" },
  { key: "calls", label: "API calls", path: "/admin/usage/calls" },
] as const;

type UsageTab = (typeof TABS)[number]["key"];

export function usageTabForPath(pathname: string): UsageTab {
  const segment = pathname
    .replace(/^\/admin\/usage\/?/, "")
    .split("/")
    .filter(Boolean)[0];
  return TABS.find((tab) => tab.key === segment)?.key ?? "overview";
}

const TAB_TITLES: Record<UsageTab, string> = {
  overview: "Usage",
  calls: "API calls",
};

const TAB_DESCRIPTIONS: Record<UsageTab, string> = {
  overview: "Token consumption and cost across providers, agents, and models.",
  calls:
    "Every call external apps made through the LLM endpoints, newest first. Recent calls only; the spend totals stay permanently.",
};

const TAB_PROMPTS: Record<UsageTab, string> = {
  overview:
    "Explain this Usage page: what a token is, what drives the cost, and how I find what is spending the most.",
  calls:
    "Explain the API calls tab: what each row records, why there is a prompt excerpt, what happens to failed calls, and how long rows are kept.",
};

/**
 * The Overview lays itself out by the room it has, not by the window's width: the menu and the side chat can leave it
 * 478px of a 1280px window. Under 53rem the period picker stands over the tiles, under 50rem the tables stand under
 * each other, and under 28rem the tiles are two by two.
 */
const OVERVIEW = "[container-name:usage] [container-type:inline-size]";
const PICKER_STRIP = "overflow-x-auto scrollbar-none -mx-1 px-1";
const PICKER_ABOVE = `${PICKER_STRIP} [@container_usage_(min-width:53rem)]:hidden`;
const PICKER_BESIDE = `hidden ${PICKER_STRIP} [@container_usage_(min-width:53rem)]:block`;
const TILES = "grid flex-1 grid-cols-2 gap-2 [@container_usage_(min-width:28rem)]:grid-cols-4 sm:gap-3";
const TWO_TABLES = "grid grid-cols-1 gap-6 [@container_usage_(min-width:50rem)]:grid-cols-2";

/** Labels of the Overview stat tiles, shared by the tiles and their skeleton. */
const STAT_TILE_LABELS = ["Tokens", "Cost", "Messages", "Tool calls"] as const;

/** Static placeholder bar heights: a skeleton must not animate its own shape. */
const SKELETON_BAR_HEIGHTS = [62, 38, 74, 45, 83, 52, 68] as const;

const TAB_ICONS: Record<UsageTab, typeof BarChart3> = {
  overview: BarChart3,
  calls: ScrollText,
};

// Rolling windows, not calendar periods. "This week" answers a different
// question from "the last seven days" -- on a Monday morning it covers a few
// hours, which is not what someone checking spend is asking for.
type Period = "Today" | "Last 7 days" | "Last 30 days" | "Last 90 days" | "All Time";
type ChartTab = "Cost" | "Tokens" | "Messages";

const periods: Period[] = ["Today", "Last 7 days", "Last 30 days", "Last 90 days", "All Time"];
const chartTabs: ChartTab[] = ["Tokens", "Cost", "Messages"];

/** Days each rolling window covers, inclusive of today. */
const PERIOD_DAYS: Partial<Record<Period, number>> = {
  Today: 1,
  "Last 7 days": 7,
  "Last 30 days": 30,
  "Last 90 days": 90,
};

const ymd = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

function periodStart(period: Period, now: Date): Date | null {
  const days = PERIOD_DAYS[period];
  if (!days) return null;
  const start = new Date(now);
  // Inclusive of today, so a 7-day window is today plus the six before it.
  start.setDate(start.getDate() - (days - 1));
  start.setHours(0, 0, 0, 0);
  return start;
}

function periodToDates(period: Period): { startDate?: string; endDate?: string } {
  const now = new Date();
  const start = periodStart(period, now);
  if (!start) return {};
  return { startDate: ymd(start), endDate: ymd(now) };
}

function periodSubtitle(period: Period): string {
  const now = new Date();
  const fmt = (d: Date) => d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
  const start = periodStart(period, now);
  if (!start) return "All time";
  if (period === "Today") return fmt(now);
  return `${fmt(start)} — ${fmt(now)}`;
}

type UsageChartRow = {
  date: string;
  value: number;
  cost: number;
  tokens: number;
  messages: number;
  toolCalls: number;
  share: number;
};

/**
 * The hover readout for the daily chart.
 *
 * The charted measure leads, because that is what the reader is pointing at,
 * and the other two follow as context: a cost spike is only explicable next to
 * the tokens and messages that produced it, and switching tab to find out lost
 * the day you were looking at. The share and the comparison to the period
 * average turn a bare number into an answer about whether this day was unusual.
 */
function UsageChartTooltip({
  active,
  payload,
  label,
  measure,
  average,
}: {
  active?: boolean;
  payload?: Array<{ payload: UsageChartRow }>;
  label?: string;
  measure: ChartTab;
  average: number;
}) {
  const row = active ? payload?.[0]?.payload : undefined;
  if (!row) return null;

  const headline =
    measure === "Cost"
      ? formatCost(row.value)
      : measure === "Tokens"
        ? formatTokens(row.value)
        : row.value.toLocaleString();

  // Against the average, not against the biggest day: "twice the usual" is a
  // judgement an operator can act on; "62% of the peak" is arithmetic.
  const ratio = average > 0 ? row.value / average : 0;
  const comparison =
    average <= 0 || row.value === 0
      ? null
      : Math.abs(ratio - 1) < 0.1
        ? "about average for this period"
        : ratio > 1
          ? `${(ratio).toFixed(ratio >= 10 ? 0 : 1)}× the daily average`
          : `${Math.round((1 - ratio) * 100)}% below the daily average`;

  const context: Array<[string, string]> =
    measure === "Cost"
      ? [["Tokens", formatTokens(row.tokens)], ["Messages", row.messages.toLocaleString()]]
      : measure === "Tokens"
        ? [["Cost", formatCost(row.cost)], ["Messages", row.messages.toLocaleString()]]
        : [["Cost", formatCost(row.cost)], ["Tokens", formatTokens(row.tokens)]];
  if (row.toolCalls > 0) context.push(["Tool calls", row.toolCalls.toLocaleString()]);

  return (
    <div className="min-w-44 rounded-lg bg-card px-3 py-2 shadow-floating">
      <div className="text-[11px] text-muted-foreground">{label}</div>
      <div className="mt-0.5 text-base font-semibold tabular-nums text-foreground">{headline}</div>
      <div className="text-[11px] text-muted-foreground">
        {measure.toLowerCase()} · {Math.round(row.share * 100)}% of the period
      </div>
      {comparison ? (
        <div className="mt-1 text-[11px] text-muted-foreground">{comparison}</div>
      ) : null}
      <dl className="mt-2 space-y-0.5 border-t border-border pt-1.5">
        {context.map(([term, value]) => (
          <div key={term} className="flex items-baseline justify-between gap-4">
            <dt className="text-[11px] text-muted-foreground">{term}</dt>
            <dd className="text-[11px] tabular-nums text-foreground">{value}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

function formatDate(isoDate: string): string {
  const [year, month, day] = isoDate.split("-").map(Number);
  return new Date(year, month - 1, day).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
  });
}

function modelLabel(provider?: string, model?: string): string {
  const m = model ?? "unknown";
  // Strip provider prefix if model already contains it (e.g. "<provider>/<model>")
  if (m.includes("/")) return m.split("/").slice(1).join("/");
  return m;
}

const COMPACT = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 2 });

/** A token count on the chart's axis, which has room for about eight characters: "1.5K", "62.5M". */
export function axisTokens(value: number): string {
  return COMPACT.format(value);
}

/** The words at the chart's average line. Tokens are written as the axis beside them writes them. */
export function chartAverageLabel(measure: ChartTab, average: number): string {
  if (measure === "Cost") return `avg ${formatCost(average)}`;
  const whole = Math.round(average);
  return `avg ${measure === "Tokens" ? axisTokens(whole) : whole.toLocaleString()}`;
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
    "The Usage page: token and cost usage broken down by provider, agent, session and external API key, with a " +
    "time-range filter. A read-only dashboard.",
  context:
    'For "which account am I on", "what plan", or "how much have I used", the `whoami` tool and the ' +
    "`providers_info` tool carry the live account, plan, and usage, and the `models-providers` skill " +
    "is the wider surface. This page is the visual breakdown; nothing here is an action. " +
    "The External API keys section is a separate ledger: those calls go straight to a model through the LLM " +
    "endpoints and never create a session, so their spend is deliberately absent from the totals, the chart " +
    "and the agent breakdown. If someone asks why a key's spend is missing from the headline figures, that is " +
    "the reason, not a fault. Keys themselves are managed on Admin > API keys.",
  panel: {
    autoOpen: true,
    title: "Usage",
    placeholder: "Ask about your usage and costs…",
  },
});

const USAGE_CALLS_ASSIST_DEF = defineAssist({
  id: "usage-calls",
  title: "API calls",
  coverage: {
    level: "full",
    notes:
      "Read-only list of individual calls through the LLM endpoints, filtered by key, model and outcome. No actions.",
  },
  summary:
    "Admin > Usage > API calls: one row per call an external app made through the LLM endpoints, newest first -- " +
    "the key that paid, the model, how big the prompt was with a short excerpt of it, tokens, cost, how long it " +
    "took, and whether it succeeded. Use it to trace a spend spike to the calls behind it, or to see what a key " +
    "did before revoking it.",
  context:
    "These calls go straight to a model and create no session, so they never appear in Overview's totals, chart " +
    "or agent breakdown -- that is deliberate, not a fault. Failed and aborted calls are listed with no tokens " +
    "and no cost because they billed nothing. The Requests figure on Admin > API keys counts every time a key " +
    "authenticated, including model listings, so it is legitimately higher than the number of calls here. Rows " +
    "age out after a rolling window while the daily spend totals are kept permanently, so an old figure stays " +
    "readable after its individual calls have gone. The excerpt is a short piece of the last user message and " +
    "never any part of the answer. Keys themselves are managed on Admin > API keys.",
  skills: ["ui-endpoints"],
  prompts: [
    {
      id: "explain-call-log",
      label: "Explain this list",
      prompt:
        "Explain the API calls list: what each row records, why there is a prompt excerpt, what happens to failed calls, and how long rows are kept.",
    },
  ],
});

export default function Usage() {
  const { pathname } = useLocation();
  const tab = usageTabForPath(pathname);
  useAssistDefinition(tab === "calls" ? USAGE_CALLS_ASSIST_DEF : USAGE_ASSIST_DEF, "page");
  const [period, setPeriod] = useState<Period>("Last 7 days");
  const [chartTab, setChartTab] = useState<ChartTab>("Tokens");

  const { startDate, endDate } = useMemo(() => periodToDates(period), [period]);
  const overviewActive = tab === "overview";
  const { data, loading, error } = useUsageData(startDate, endDate, overviewActive);
  // External API keys call the LLM endpoints directly and create no session, so
  // none of this spend appears in the figures above. It is a separate ledger and
  // is presented as one, rather than being quietly folded into the totals.
  const { data: keyUsage } = useApiKeyUsage({ startDate, endDate });

  const setSubtitle = useSetPageSubtitle("/admin/usage");
  useEffect(() => {
    // The period only describes the Overview figures; the call log has its own
    // window and would be mislabelled by it.
    setSubtitle(tab === "overview" ? periodSubtitle(period) : "");
  }, [period, setSubtitle, tab]);

  // Where metering changed, in this chart's own x vocabulary. Days before it
  // could not count the platform's own model calls, so the boundary is drawn
  // rather than letting the step read as a spending spike.
  const meteringMarker = useMemo(() => {
    if (!data?.meteringChangedAt) return null;
    const changed = new Date(data.meteringChangedAt);
    const isoDay = `${changed.getUTCFullYear()}-${String(changed.getUTCMonth() + 1).padStart(2, "0")}-${String(changed.getUTCDate()).padStart(2, "0")}`;
    if (!data.daily.some((d) => d.date === isoDay)) return null;
    return { label: formatDate(isoDay), date: changed };
  }, [data]);

  // Every day carries all three measures, not just the charted one: hovering a
  // cost spike should answer "how many tokens was that" without switching tab.
  const chartData = useMemo(() => {
    if (!data) return [];
    const rows = data.daily.map((d) => ({
      date: formatDate(d.date),
      value: chartTab === "Cost" ? d.cost : chartTab === "Tokens" ? d.tokens : d.messages,
      cost: d.cost,
      tokens: d.tokens,
      messages: d.messages,
      toolCalls: d.toolCalls,
    }));
    const total = rows.reduce((sum, row) => sum + row.value, 0);
    return rows.map((row) => ({
      ...row,
      share: total > 0 ? row.value / total : 0,
    }));
  }, [data, chartTab]);

  /** The period's daily mean, drawn on the chart so "a big day" is a comparison
   *  rather than an impression. Days with no activity still count: excluding
   *  them would flatter every average on a quiet week. */
  const chartAverage = useMemo(() => {
    if (chartData.length === 0) return 0;
    return chartData.reduce((sum, row) => sum + row.value, 0) / chartData.length;
  }, [chartData]);

  const averageLabel = chartAverageLabel(chartTab, chartAverage);
  const showsAverage = chartAverage > 0 && chartData.length > 1;

  const totals = data?.totals;
  const hasCost = (totals?.totalCost ?? 0) > 0;
  const totalPct = (n: number, total: number) =>
    total > 0 ? Math.round((n / total) * 1000) / 10 : 0;

  const totalTokens = totals?.totalTokens ?? 0;
  const byModel = data?.byModel ?? [];
  const byAgent = data?.byAgent ?? [];

  // Only keys that actually spent something in this period. A key that exists
  // and has done nothing belongs on the API keys page, not in a spend report.
  const spendingKeys = useMemo(
    () => (keyUsage?.keys ?? []).filter((entry) => entry.totals.calls > 0),
    [keyUsage],
  );
  const keyTotals = useMemo(
    () =>
      spendingKeys.reduce(
        (acc, entry) => ({
          calls: acc.calls + entry.totals.calls,
          tokens: acc.tokens + entry.totals.totalTokens,
          cost: acc.cost + entry.totals.costUsd,
        }),
        { calls: 0, tokens: 0, cost: 0 },
      ),
    [spendingKeys],
  );

  const periodPicker = (
    <div className="flex w-fit bg-muted rounded-lg p-0.5 shrink-0">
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

  const stickyHeader = (
    <ResponsiveTabHeader>
      {TABS.map(({ key, label, path }) => (
        <ResponsiveTab key={key} asChild active={tab === key}>
          <Link to={path} aria-current={tab === key ? "page" : undefined}>
            {label}
          </Link>
        </ResponsiveTab>
      ))}
    </ResponsiveTabHeader>
  );

  const pageHeader = (
    <PageHeader
      icon={TAB_ICONS[tab]}
      title={TAB_TITLES[tab]}
      description={TAB_DESCRIPTIONS[tab]}
      titleAction={
        <AssistExplainButton prompt={TAB_PROMPTS[tab]} title="Help with usage" />
      }
    />
  );

  if (tab === "calls") {
    return (
      <PageShell stickyHeader={stickyHeader} fullBleedHeader pageHeader={pageHeader}>
        <div className="space-y-6" data-assist-surface="Admin › Usage › API calls">
          <UsageCallsTab />
        </div>
      </PageShell>
    );
  }

  // First load only. Changing period keeps the figures on screen and fades
  // them (below) rather than swapping the page for a skeleton, which is what
  // made the chart jump on every period change.
  if (loading && !data) {
    return (
      <PageShell stickyHeader={stickyHeader} fullBleedHeader pageHeader={pageHeader}>
        <div className={`${OVERVIEW} space-y-6`} data-assist-surface="Admin › Usage › Overview">
          <EstimateNotice />
          <div className={PICKER_ABOVE}>{periodPicker}</div>
          <div className="flex items-center justify-between gap-4">
            {/* Mirrors the real tile grid: four surfaced tiles, not the inline
                stat row this page stopped using. A skeleton that does not match
                its content is a layout jump waiting to happen. */}
            <div className={TILES}>
              {STAT_TILE_LABELS.map((label) => (
                <div key={label} className="rounded-lg bg-card shadow-surface px-3 py-2.5">
                  <div className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
                    {label}
                  </div>
                  <Skeleton className="mt-1 h-5 w-16" />
                </div>
              ))}
            </div>
            <div className={PICKER_BESIDE}>
              {periodPicker}
            </div>
          </div>
          <div className="bg-card rounded-lg shadow-surface p-5">
            <div className="flex items-center justify-between mb-4">
              <Skeleton className="h-4 w-20" />
              <Skeleton className="h-7 w-40 rounded-lg" />
            </div>
            <div className="h-64 flex items-end gap-2 px-8 pb-4">
              {/* Fixed heights: Math.random() here re-rolled every render, so
                  the placeholder itself flickered. */}
              {SKELETON_BAR_HEIGHTS.map((height, i) => (
                <Skeleton key={i} className="flex-1 rounded-t" style={{ height: `${height}%` }} />
              ))}
            </div>
          </div>
          <div className={TWO_TABLES}>
            {[0, 1].map((i) => (
              <div
                key={i}
                className="bg-card rounded-lg shadow-surface p-5 space-y-4"
              >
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
    <PageShell stickyHeader={stickyHeader} fullBleedHeader pageHeader={pageHeader}>
      <div
        // Refetching fades the figures in place. Nothing unmounts, so the chart
        // keeps its geometry and the page does not jump between periods.
        className={`${OVERVIEW} space-y-6 transition-opacity duration-200 motion-reduce:transition-none ${
          loading ? "opacity-50" : "opacity-100"
        }`}
        data-assist-surface="Admin › Usage › Overview"
      >
        <EstimateNotice />
        {/* Period picker first where there is little room, then a 2x2 grid of stat tiles —
          the previous inline "12.3M tokens · $14.04 cost · 324 messages …"
          row wrapped awkwardly and read as plain copy. Tile geometry
          gives each metric the same visual weight on every viewport. */}
        <div className={PICKER_ABOVE}>{periodPicker}</div>
        <div className="flex items-center justify-between gap-4">
          {totals ? (
            <div className={TILES}>
              <div className="rounded-lg bg-card shadow-surface px-3 py-2.5">
                <div className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
                  Tokens
                </div>
                <div className="text-sm sm:text-base font-bold text-card-foreground tabular-nums">
                  {formatTokens(totals.totalTokens)}
                </div>
              </div>
              {hasCost && (
                <div className="rounded-lg bg-card shadow-surface px-3 py-2.5">
                  <div className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
                    Cost
                  </div>
                  <div className="text-sm sm:text-base font-bold text-card-foreground tabular-nums">
                    {formatCost(totals.totalCost)}
                  </div>
                </div>
              )}
              <div className="rounded-lg bg-card shadow-surface px-3 py-2.5">
                <div className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
                  Messages
                </div>
                <div className="text-sm sm:text-base font-bold text-card-foreground tabular-nums">
                  {data?.messages.total ?? 0}
                </div>
              </div>
              <div className="rounded-lg bg-card shadow-surface px-3 py-2.5">
                <div className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
                  Tool calls
                </div>
                <div className="text-sm sm:text-base font-bold text-card-foreground tabular-nums">
                  {data?.messages.toolCalls ?? 0}
                </div>
              </div>
            </div>
          ) : (
            <span />
          )}
          <div className={PICKER_BESIDE}>
            {periodPicker}
          </div>
        </div>

        {/* Chart */}
        <div className="bg-card rounded-lg shadow-surface p-3 sm:p-5">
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
                {/* The average's label stands right of the plot, so the plot leaves it the room. */}
                <BarChart data={chartData} margin={{ top: 5, right: showsAverage ? averageLabel.length * 6 + 8 : 5, bottom: 5, left: 5 }}>
                  <XAxis
                    dataKey="date"
                    tick={{ fontSize: 11 }}
                    stroke="hsl(var(--muted-foreground))"
                  />
                  <YAxis
                    tick={{ fontSize: 11 }}
                    stroke="hsl(var(--muted-foreground))"
                    allowDecimals={chartTab === "Cost"}
                    tickFormatter={chartTab === "Cost" ? (v) => `$${v.toFixed(2)}` : chartTab === "Tokens" ? axisTokens : undefined}
                  />
                  {/* cursor={false}: recharts' default is a grey block dropped
                      over the hovered band, which covers the bar the reader is
                      trying to read. On a bar chart the mark is the hit target,
                      so the bar itself answers the hover instead. */}
                  <Tooltip
                    cursor={false}
                    content={<UsageChartTooltip measure={chartTab} average={chartAverage} />}
                  />
                  <Bar
                    dataKey="value"
                    fill="hsl(var(--primary))"
                    radius={[4, 4, 0, 0]}
                    activeBar={{ fill: "hsl(var(--primary) / 0.82)", stroke: "hsl(var(--primary))", strokeWidth: 1 }}
                  />
                  {showsAverage && (
                    <ReferenceLine
                      y={chartAverage}
                      stroke="hsl(var(--muted-foreground))"
                      strokeDasharray="3 3"
                      strokeWidth={1}
                      label={{
                        value: averageLabel,
                        position: "right",
                        fill: "hsl(var(--muted-foreground))",
                        fontSize: 10,
                      }}
                    />
                  )}
                  {meteringMarker && (
                    <ReferenceLine
                      x={meteringMarker.label}
                      stroke="hsl(var(--muted-foreground))"
                      strokeDasharray="4 4"
                      strokeWidth={1}
                      label={{
                        value: "New usage metering",
                        position: "insideTopRight",
                        fill: "hsl(var(--muted-foreground))",
                        fontSize: 10,
                      }}
                    />
                  )}
                </BarChart>
              </ResponsiveContainer>
            )}
          </div>
          {meteringMarker && (
            <p className="mt-3 text-xs text-muted-foreground">
              Metering changed on{" "}
              {meteringMarker.date.toLocaleDateString("en-US", { month: "short", day: "numeric" })}:
              from then on these figures also include the platform's own model calls, such as
              conversation compaction. Earlier days could not count them, so a step at the line is
              the measurement changing, not spending.
            </p>
          )}
        </div>

        {/* By Model + By Agent */}
        <div className={TWO_TABLES}>
          <div className="bg-card rounded-lg shadow-surface p-5 overflow-x-auto">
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
                            <span className="ml-1.5 text-[11px] text-muted-foreground">
                              {m.provider.split("/")[0]}
                            </span>
                          )}
                        </td>
                        {hasCost && (
                          <td className="py-3 text-sm text-card-foreground">
                            {formatCost(m.totals.totalCost)}
                          </td>
                        )}
                        <td className="py-3">
                          <div className="flex items-center gap-2">
                            <div className="w-16 h-1.5 bg-muted rounded-full overflow-hidden">
                              <div
                                className="h-full bg-warning rounded-full"
                                style={{ width: `${Math.min(pct, 100)}%` }}
                              />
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

          <div className="bg-card rounded-lg shadow-surface p-5 overflow-x-auto">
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
                            <span className="text-sm font-medium text-card-foreground">
                              {agentLabel(a.agentId)}
                            </span>
                          </div>
                        </td>
                        {hasCost && (
                          <td className="py-3 text-sm text-card-foreground">
                            {formatCost(a.totals.totalCost)}
                          </td>
                        )}
                        <td className="py-3">
                          <div className="flex items-center gap-2">
                            <div className="w-16 h-1.5 bg-muted rounded-full overflow-hidden">
                              <div
                                className="h-full bg-primary rounded-full"
                                style={{ width: `${Math.min(pct, 100)}%` }}
                              />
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

        {/* External API keys. Separate from everything above: these calls go
          straight to a model through the LLM endpoints and never create a
          session, so they are absent from the totals, the chart and By Agent. */}
        <div className="bg-card rounded-lg shadow-surface p-5" id="api-keys">
          <div className="flex flex-wrap items-start justify-between gap-2 mb-4">
            <div className="min-w-0">
              <h2 className="text-sm font-semibold text-card-foreground">External API keys</h2>
              <p className="text-xs text-muted-foreground mt-0.5">
                Apps calling this installation's LLM endpoints directly. Counted separately from
                everything above, which covers work done by agents.
              </p>
            </div>
            {keyTotals.calls > 0 && (
              <div className="text-right shrink-0">
                <div className="text-sm font-bold text-card-foreground tabular-nums">
                  {formatCost(keyTotals.cost)}
                </div>
                <div className="text-[11px] text-muted-foreground tabular-nums">
                  {formatTokens(keyTotals.tokens)} tokens · {keyTotals.calls} calls
                </div>
              </div>
            )}
          </div>
          {spendingKeys.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              No external key activity in this period. Keys are managed on{" "}
              <Link
                to="/admin/api-keys"
                className="underline underline-offset-2 hover:text-foreground"
              >
                API keys
              </Link>
              .
            </p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[560px]">
                <thead>
                  <tr className="text-xs text-muted-foreground uppercase tracking-wider">
                    <th className="text-left pb-3 font-medium">Key</th>
                    <th className="text-left pb-3 font-medium">Cost</th>
                    <th className="text-left pb-3 font-medium">%</th>
                    <th className="text-right pb-3 font-medium">Calls</th>
                    <th className="text-right pb-3 font-medium">Tokens</th>
                  </tr>
                </thead>
                <tbody>
                  {spendingKeys.map((entry) => {
                    const pct = totalPct(entry.totals.totalTokens, keyTotals.tokens);
                    return (
                      <tr key={entry.id} className="border-t border-border">
                        <td className="py-3">
                          <div className="flex items-center gap-2">
                            <KeyRound
                              className="h-3.5 w-3.5 shrink-0 text-muted-foreground"
                              aria-hidden
                            />
                            <div className="min-w-0">
                              <div className="text-sm font-medium text-card-foreground truncate">
                                {entry.name}
                                {entry.revokedAt !== null && (
                                  <span className="ml-1.5 text-[11px] font-normal text-muted-foreground">
                                    revoked
                                  </span>
                                )}
                              </div>
                              {entry.byModel.length > 0 && (
                                <div className="text-[11px] text-muted-foreground truncate">
                                  {entry.byModel.length === 1
                                    ? modelLabel(undefined, entry.byModel[0].model)
                                    : `${modelLabel(undefined, entry.byModel[0].model)} +${entry.byModel.length - 1} more`}
                                </div>
                              )}
                            </div>
                          </div>
                        </td>
                        <td className="py-3 text-sm text-card-foreground tabular-nums">
                          {formatCost(entry.totals.costUsd)}
                        </td>
                        <td className="py-3">
                          <div className="flex items-center gap-2">
                            <div className="w-16 h-1.5 bg-muted rounded-full overflow-hidden">
                              <div
                                className="h-full bg-primary rounded-full"
                                style={{ width: `${Math.min(pct, 100)}%` }}
                              />
                            </div>
                            <span className="text-xs text-muted-foreground">{pct}%</span>
                          </div>
                        </td>
                        <td className="py-3 text-sm text-muted-foreground text-right tabular-nums">
                          {entry.totals.calls}
                        </td>
                        <td className="py-3 text-sm text-muted-foreground text-right tabular-nums">
                          {formatTokens(entry.totals.totalTokens)}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    </PageShell>
  );
}
