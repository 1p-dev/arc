import { useMemo, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import {
  Activity,
  CheckCircle2,
  ChevronRight,
  CircleAlert,
  FolderKanban,
  Gauge,
} from "lucide-react";
import { ProjectAvatar } from "@/components/projects/ProjectAvatar";
import { useSiteSettings } from "@/contexts/SiteSettingsContext";
import { useProject } from "@/contexts/ProjectContext";
import {
  useProviderHealth,
  useProviderUsage,
  type ProviderHealthSummary,
  type ProviderUsageSummary,
} from "@/gateway/jobsApi";
import type { AutomationsFeed } from "@/hooks/useAutomationsFeed";
import { cn } from "@/lib/utils";
import { useSystemResources } from "@/monitors/hooks";
import { isStale, pressureTone, type PressureState } from "@/monitors/system-resources";
import type { Project } from "@/monitors/projects";
import { dashboardWorkHref } from "./dashboard-links";

interface Metric {
  label: string;
  value: ReactNode;
  detail?: string;
  href?: string;
  ariaLabel?: string;
}

const STATUS_CARD_CLASS =
  "group relative flex min-h-36 w-full min-w-0 flex-col overflow-hidden rounded-2xl border border-border bg-card p-4 text-left shadow-sm transition-[border-color,box-shadow] duration-200 hover:border-brand-icon/35 hover:shadow-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

function StatusCard({
  title,
  href,
  icon,
  metrics,
  ariaLabel,
  accentClass = "text-brand-icon",
  className,
}: {
  title: string;
  href: string;
  icon: ReactNode;
  metrics: Metric[];
  ariaLabel: string;
  accentClass?: string;
  className?: string;
}) {
  const header = (
    <div className="flex items-center gap-2 text-xs font-semibold text-muted-foreground">
      <span className={accentClass}>{icon}</span>
      <span className="min-w-0 flex-1 leading-tight">{title}</span>
      <ChevronRight aria-hidden className="h-4 w-4 shrink-0" />
    </div>
  );
  const metricColumns =
    metrics.length === 1 ? "grid-cols-1" : metrics.length === 2 ? "grid-cols-2" : "grid-cols-3";
  const metricsGrid = (
    <div className={`mt-auto grid gap-2 ${metricColumns}`}>
      {metrics.map((metric) => {
        const content = (
          <>
            <div className="whitespace-nowrap text-xl font-semibold tabular-nums text-foreground">
              {metric.value}
            </div>
            <div className="mt-0.5 whitespace-nowrap text-xs text-muted-foreground">
              {metric.label}
            </div>
            {metric.detail ? (
              <div className="truncate text-xs text-muted-foreground/75">{metric.detail}</div>
            ) : null}
          </>
        );
        return metric.href ? (
          <Link
            key={metric.label}
            to={metric.href}
            aria-label={metric.ariaLabel}
            className="min-w-0 rounded-lg -m-1 p-1 transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {content}
          </Link>
        ) : (
          <div key={metric.label} className="min-w-0">
            {content}
          </div>
        );
      })}
    </div>
  );
  const hasMetricLink = metrics.some((metric) => Boolean(metric.href));

  if (hasMetricLink) {
    return (
      <div className={cn(STATUS_CARD_CLASS, className)}>
        <Link
          to={href}
          aria-label={ariaLabel}
          className="rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {header}
        </Link>
        {metricsGrid}
      </div>
    );
  }

  return (
    <Link to={href} aria-label={ariaLabel} className={cn(STATUS_CARD_CLASS, className)}>
      {header}
      {metricsGrid}
    </Link>
  );
}

function BrandLogo({ candidates, name }: { candidates: string[]; name: string }) {
  const [candidateIndex, setCandidateIndex] = useState(0);
  const logoSrc = candidates[candidateIndex];

  if (!logoSrc) {
    return (
      <div className="line-clamp-2 text-2xl font-semibold leading-tight text-foreground">
        {name}
      </div>
    );
  }

  return (
    <img
      src={logoSrc}
      alt={name}
      className="h-auto w-full max-h-24 max-w-full object-contain object-left"
      onError={() => setCandidateIndex((index) => index + 1)}
    />
  );
}

function BrandingCard() {
  const { settings, siteLogoUrl } = useSiteSettings();
  const logoCandidates = useMemo(
    () => [...new Set([siteLogoUrl, settings.siteLogoDataUrl].filter(Boolean))] as string[],
    [settings.siteLogoDataUrl, siteLogoUrl],
  );
  const candidateKey = logoCandidates.join("\u0000");
  const tagline = settings.siteDescription.trim();

  return (
    <Link
      to="/admin/branding"
      aria-label="Open branding settings"
      className="group relative flex min-h-36 w-full min-w-0 flex-col overflow-hidden rounded-2xl border border-border bg-card p-5 shadow-sm transition-[border-color,box-shadow] duration-200 hover:border-brand-icon/35 hover:shadow-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring 2xl:w-fit 2xl:max-w-[16rem]"
    >
      <div className="relative flex min-h-0 flex-1 items-center">
        <BrandLogo
          key={candidateKey}
          candidates={logoCandidates}
          name={settings.siteName}
        />
      </div>
      <div className="relative mt-2 flex items-end gap-3">
        <p className="min-w-0 flex-1 line-clamp-2 text-xs leading-relaxed text-muted-foreground">
          {tagline || settings.siteName}
        </p>
        <ChevronRight aria-hidden className="h-4 w-4 shrink-0 text-muted-foreground" />
      </div>
    </Link>
  );
}

function CurrentProjectCard({
  project,
  loading,
}: {
  project: Project | null;
  loading: boolean;
}) {
  const counts = project?.counts;
  const automationCount = counts
    ? counts.job + counts.flow + counts.scheduled_task
    : null;
  const name = project?.name || "Current project";
  const description = loading
    ? "Loading project…"
    : project?.description?.trim() || null;

  return (
    <Link
      to="/project"
      aria-label={project ? `Open ${project.name} project` : "Open current project"}
      className="group relative flex min-h-36 w-full min-w-0 flex-col overflow-hidden rounded-2xl border border-border bg-card p-4 text-left shadow-sm transition-[border-color,box-shadow] duration-200 hover:border-brand-icon/35 hover:shadow-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <div className="flex min-w-0 items-center gap-3">
        {project ? (
          <ProjectAvatar
            project={project}
            size="header"
            className="bg-brand-icon/10"
          />
        ) : (
          <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-brand-icon/10 text-brand-icon">
            <FolderKanban aria-hidden className="h-5 w-5" />
          </span>
        )}
        <div className="min-w-0 flex-1">
          <div className="text-xs font-semibold text-muted-foreground">Current project</div>
          <div className="line-clamp-2 text-sm font-semibold text-foreground">{name}</div>
        </div>
        <ChevronRight aria-hidden className="h-4 w-4 shrink-0 text-muted-foreground" />
      </div>
      {description ? (
        <p className="mt-2 line-clamp-2 text-xs leading-relaxed text-muted-foreground">
          {description}
        </p>
      ) : null}
      <div className="mt-auto flex items-center gap-3 text-xs tabular-nums text-muted-foreground">
        <span className="whitespace-nowrap">{loading ? "–" : counts?.agent ?? "–"} agents</span>
        <span className="whitespace-nowrap">{loading ? "–" : counts?.workspace ?? "–"} spaces</span>
        <span className="whitespace-nowrap">{loading ? "–" : automationCount ?? "–"} automations</span>
      </div>
    </Link>
  );
}

function pressureLabel(state: PressureState | undefined, stale: boolean): string {
  if (stale) return "Stale";
  if (!state) return "–";
  return state.charAt(0).toUpperCase() + state.slice(1);
}

export type ProviderAttentionItem = {
  key: string;
  provider: string;
  title: string;
};

/** Merge persisted router state with live credential-resolution errors. */
export function collectProviderAttentionItems(
  health: ProviderHealthSummary | null,
  usage: ProviderUsageSummary | null,
): ProviderAttentionItem[] {
  const items = new Map<string, ProviderAttentionItem>();
  for (const issue of health?.issues ?? []) {
    if (!issue.attention) continue;
    items.set(`profile:${issue.profileId}`, {
      key: `profile:${issue.profileId}`,
      provider: issue.provider,
      title: issue.title,
    });
  }
  for (const [index, snapshot] of (usage?.providers ?? []).entries()) {
    const issue = snapshot.issue;
    const legacySignedOut = snapshot.error?.trim() === "Signed out";
    if (!issue?.attention && !legacySignedOut) continue;
    const key = snapshot.profileId
      ? `profile:${snapshot.profileId}`
      : `provider:${snapshot.provider}:${issue?.reason ?? "auth"}:${index}`;
    if (!snapshot.profileId) {
      const sameProviderReason = [...items.values()].some(
        (item) => item.provider === snapshot.provider && item.title === issue?.title,
      );
      if (sameProviderReason) continue;
    }
    items.set(key, {
      key,
      provider: snapshot.provider,
      title: issue?.title ?? `${snapshot.displayName} sign-in expired`,
    });
  }
  return [...items.values()];
}

/**
 * The status cards, then any warning cards passed as children: they continue
 * the same grid, so warnings wrap onto a second row instead of stacking as
 * banners under it (each renders nothing when there is nothing to say).
 */
export function DashboardStatusRow({ feed: automations, children }: { feed: AutomationsFeed; children?: ReactNode }) {
  const { selectedProject, loading: projectLoading } = useProject();
  const resources = useSystemResources();
  const providerHealth = useProviderHealth();
  const providerUsage = useProviderUsage();

  const liveCards = automations.cards.filter(
    (card) => card.stateKey === "working" || card.stateKey === "recovering",
  );
  const attentionCards = automations.cards.filter(
    (card) => card.stateKey === "needs_input" || card.stateKey === "attention",
  );
  const liveJobCards = liveCards.filter((card) => card.kind === "job");
  const liveJobs = liveJobCards.length;
  const onlyLiveJob = liveJobCards.length === 1 ? liveJobCards[0] : null;
  const liveJobsHref = onlyLiveJob?.href ?? "/jobs/view/active";
  const liveHref = liveCards.length === 1 ? liveCards[0].href : dashboardWorkHref("active");
  const providerAttention = collectProviderAttentionItems(
    providerHealth.data,
    providerUsage.data,
  );
  // Health is the cheap authoritative source for router state; usage augments it
  // with refresh failures that happen before the router can persist anything.
  // Show whichever source has arrived instead of hiding a known issue behind a
  // slow or unavailable usage endpoint.
  const providerAttentionReady = providerHealth.data !== null || providerUsage.data !== null;
  const providerAttentionCount = providerAttentionReady ? providerAttention.length : null;
  const automationAttentionCount = automations.loading ? null : attentionCards.length;
  const attentionCount =
    automationAttentionCount === null || providerAttentionCount === null
      ? null
      : automationAttentionCount + providerAttentionCount;
  const onlyAutomationAttention = attentionCount === 1 && attentionCards.length === 1;
  const onlyProviderAttention = attentionCount === 1 && providerAttention.length === 1;
  const onlyProviderCategory = attentionCards.length === 0 && providerAttention.length > 0;
  const attentionHref = onlyAutomationAttention
    ? attentionCards[0].href
    : onlyProviderCategory
      ? "/admin/providers"
      : dashboardWorkHref("active");

  const snapshot = resources.data?.snapshot ?? null;
  const resourceReady = Boolean(resources.data?.available && snapshot);
  const resourceStale = snapshot && resources.data
    ? resources.data.stale || isStale(
      resources.data.lastReceivedAtMs,
      snapshot.sampleIntervalMs,
      Date.now(),
    )
    : false;
  const cpu = resourceReady && snapshot?.cpu.percent != null
    ? `${Math.round(snapshot.cpu.percent)}%`
    : "–";
  const memory = resourceReady && snapshot?.memory.fraction != null
    ? `${Math.round(snapshot.memory.fraction * 100)}%`
    : "–";
  const resourceTone = snapshot ? pressureTone(snapshot.state) : null;
  const resourceAccent = resourceTone === "bad"
    ? "text-destructive"
    : resourceTone === "warn"
      ? "text-warning"
      : "text-success";

  return (
    <section aria-label="Dashboard overview" className="w-full">
      <div className="grid w-full grid-cols-1 justify-stretch gap-3 pb-3 pt-1 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-[fit-content(16rem)_minmax(0,1.35fr)_minmax(16rem,1fr)_minmax(9rem,1fr)_minmax(12rem,1.2fr)]">
        <BrandingCard />
        <CurrentProjectCard project={selectedProject} loading={projectLoading} />
        <StatusCard
          title="Live work"
          href={liveHref}
          ariaLabel={liveCards.length === 1 ? `Open ${liveCards[0].title}` : "Show running work"}
          icon={<Activity className="h-4 w-4" />}
          metrics={[
            {
              label: "Agents",
              value: resourceReady ? resources.data?.agentsRunning ?? 0 : "–",
              href: "/manage/active-agents/by-project",
              ariaLabel: "Open active agents",
            },
            {
              label: "Jobs",
              value: automations.loading ? "–" : liveJobs,
              href: liveJobsHref,
              ariaLabel: onlyLiveJob ? `Open ${onlyLiveJob.title} job` : "Open active jobs",
            },
            {
              label: "Commands",
              value: resourceReady ? snapshot?.activity.activeTasks ?? 0 : "–",
              detail: resourceReady ? `${snapshot?.activity.queuedTasks ?? 0} queued` : undefined,
              href: "/manage/active-agents/by-project",
              ariaLabel: resourceReady
                ? `Open commands: ${snapshot?.activity.activeTasks ?? 0} active, ${snapshot?.activity.queuedTasks ?? 0} queued`
                : "Open commands",
            },
          ]}
        />
        <StatusCard
          title="Needs attention"
          href={attentionHref}
          ariaLabel={onlyAutomationAttention
            ? `Open ${attentionCards[0].title}`
            : onlyProviderCategory
              ? onlyProviderAttention
                ? `Open provider issue: ${providerAttention[0].title}`
                : "Open providers needing attention"
              : "Open items needing attention"}
          icon={attentionCount === 0
            ? <CheckCircle2 className="h-4 w-4" />
            : <CircleAlert className="h-4 w-4" />}
          accentClass={attentionCount === null
            ? "text-muted-foreground"
            : attentionCount === 0
              ? "text-success"
              : "text-warning"}
          metrics={[
            {
              label: "Work",
              value: automationAttentionCount ?? "–",
              detail: attentionCards.length === 1 ? attentionCards[0].title : undefined,
              href: dashboardWorkHref("active"),
              ariaLabel: "Open work needing attention",
            },
            {
              label: "Providers",
              value: providerAttentionCount ?? "–",
              href: "/admin/providers",
              ariaLabel: "Open providers needing attention",
            },
          ]}
        />
        <StatusCard
          title="System resources"
          href="/admin/resources"
          ariaLabel="Open system resources"
          icon={<Gauge className="h-4 w-4" />}
          accentClass={resourceReady ? resourceAccent : "text-muted-foreground"}
          className="sm:col-span-2 lg:col-span-2 2xl:col-span-1"
          metrics={[
            {
              label: "CPU",
              value: cpu,
              href: "/admin/resources#cpu",
              ariaLabel: "Open CPU history",
            },
            {
              label: "Memory",
              value: memory,
              href: "/admin/resources#memory",
              ariaLabel: "Open memory history",
            },
            {
              // No href: the card's own title already opens the page, and a
              // second link with the same destination would repeat the
              // accessible name for no navigational gain.
              label: "State",
              value: pressureLabel(snapshot?.state, resourceStale),
            },
          ]}
        />
        {children}
      </div>
    </section>
  );
}

export default DashboardStatusRow;
