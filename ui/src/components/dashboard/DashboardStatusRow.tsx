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
import type { AutomationsFeed } from "@/hooks/useAutomationsFeed";
import { cn } from "@/lib/utils";
import { useSystemResources } from "@/monitors/hooks";
import { isStale, pressureTone, type PressureState } from "@/monitors/system-resources";
import type { Project } from "@/monitors/projects";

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
      <span className="min-w-0 flex-1 truncate">{title}</span>
      <ChevronRight aria-hidden className="h-4 w-4 shrink-0" />
    </div>
  );
  const metricsGrid = (
    <div className={`mt-auto grid gap-2 ${metrics.length === 1 ? "grid-cols-1" : "grid-cols-3"}`}>
      {metrics.map((metric) => {
        const content = (
          <>
            <div className="whitespace-nowrap text-xl font-semibold tabular-nums text-foreground">
              {metric.value}
            </div>
            <div className="mt-0.5 truncate text-xs text-muted-foreground">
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
      className="max-h-14 max-w-full object-contain object-left"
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
      to="/settings"
      aria-label="Open branding settings"
      className="group relative flex min-h-36 w-full min-w-0 flex-col overflow-hidden rounded-2xl border border-border bg-card p-5 shadow-sm transition-[border-color,box-shadow] duration-200 hover:border-brand-icon/35 hover:shadow-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring 2xl:w-fit 2xl:max-w-[28rem]"
    >
      <div
        aria-hidden
        className="pointer-events-none absolute -right-12 -top-16 h-40 w-40 rounded-full bg-brand-icon/10 blur-2xl"
      />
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

export function DashboardStatusRow({ feed: automations }: { feed: AutomationsFeed }) {
  const { selectedProject, loading: projectLoading } = useProject();
  const resources = useSystemResources();

  const liveCards = automations.cards.filter(
    (card) => card.stateKey === "working" || card.stateKey === "recovering",
  );
  const attentionCards = automations.cards.filter(
    (card) => card.stateKey === "needs_input" || card.stateKey === "attention",
  );
  const liveJobCards = liveCards.filter((card) => card.kind === "job");
  const liveJobs = liveJobCards.length;
  const onlyLiveJob = liveJobCards.length === 1 ? liveJobCards[0] : null;
  const liveJobsHref = onlyLiveJob?.href ?? "/jobs?view=active";
  const liveTasksHref = onlyLiveJob
    ? `${onlyLiveJob.href}/tasks`
    : liveJobCards.length > 0
      ? "/jobs?view=active"
      : "/automations?tab=active";
  const liveHref = liveCards.length === 1 ? liveCards[0].href : "/automations?tab=active";
  const attentionHref = attentionCards.length === 1
    ? attentionCards[0].href
    : "/automations?tab=active";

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

  const attentionCount = automations.loading ? null : attentionCards.length;

  return (
    <section aria-label="Dashboard overview" className="w-full">
      <div className="grid w-full grid-cols-1 justify-stretch gap-3 pb-3 pt-1 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-[fit-content(28rem)_minmax(0,1.35fr)_minmax(11rem,1fr)_minmax(9rem,1fr)_minmax(12rem,1.2fr)]">
        <BrandingCard />
        <CurrentProjectCard project={selectedProject} loading={projectLoading} />
        <StatusCard
          title="Live work"
          href={liveHref}
          ariaLabel={liveCards.length === 1 ? `Open ${liveCards[0].title}` : "Open active automations"}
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
              label: "Tasks",
              value: resourceReady ? snapshot?.activity.activeTasks ?? 0 : "–",
              detail: resourceReady && snapshot?.activity.queuedTasks
                ? `${snapshot.activity.queuedTasks} queued`
                : undefined,
              href: liveTasksHref,
              ariaLabel: onlyLiveJob ? `Open ${onlyLiveJob.title} tasks` : "Open active work",
            },
          ]}
        />
        <StatusCard
          title="Needs attention"
          href={attentionHref}
          ariaLabel={attentionCards.length === 1 ? `Open ${attentionCards[0].title}` : "Open automations needing attention"}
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
              label: attentionCount === 0 ? "All clear" : attentionCount === 1 ? "Item" : "Items",
              value: attentionCount ?? "–",
              detail: attentionCount === 1 ? attentionCards[0].title : undefined,
            },
          ]}
        />
        <StatusCard
          title="System resources"
          href="/manage/system"
          ariaLabel="Open system resources"
          icon={<Gauge className="h-4 w-4" />}
          accentClass={resourceReady ? resourceAccent : "text-muted-foreground"}
          className="sm:col-span-2 lg:col-span-2 2xl:col-span-1"
          metrics={[
            { label: "CPU", value: cpu },
            { label: "Memory", value: memory },
            {
              label: "State",
              value: pressureLabel(snapshot?.state, resourceStale),
            },
          ]}
        />
      </div>
    </section>
  );
}

export default DashboardStatusRow;
