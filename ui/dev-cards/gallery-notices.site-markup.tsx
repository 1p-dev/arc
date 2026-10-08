/**
 * The site's notices that are markup inside a bigger component (a page, a dialog, a panel that reads its own data),
 * copied from the file and line named above each one so the notices gallery (gallery-notices.site.tsx) can draw them
 * as they are today. Class names, icons and words are the source's; an {expression} is filled with a realistic value
 * and every handler is inert. Buttons, links and the Alert primitive are the app's own components, so a restyle of
 * those shows here too. When a widget moves onto the shared notice surface it is extracted into a component of its
 * own and the gallery imports that instead of the copy.
 */
import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import {
  Activity,
  AlertCircle,
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  CirclePause,
  Copy,
  Eye,
  FileWarning,
  FlaskConical,
  Inbox,
  Info,
  KeyRound,
  Loader2,
  MessageCircle,
  MessageCircleQuestion,
  MonitorSmartphone,
  Plug2,
  RefreshCw,
  RotateCcw,
  Send,
  ShieldAlert,
  SkipForward,
  Snowflake,
  Sparkles,
  Trash2,
  TriangleAlert,
  Users,
  X,
} from "lucide-react";
import { EmptyState } from "../src/components/EmptyState";
import { ShareCard } from "../src/components/a2a/ShareCard";
import { RowAction } from "../src/components/connections/RowAction";
import { ShareLink } from "../src/components/connections/ShareLink";
import { VaultPrincipalIdentity } from "../src/components/settings/VaultAccessPanels";
import { Alert, AlertDescription, AlertTitle } from "../src/components/ui/alert";
import { Button } from "../src/components/ui/button";
import { Card } from "../src/components/ui/card";
import { Checkbox } from "../src/components/ui/checkbox";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "../src/components/ui/collapsible";
import { Input } from "../src/components/ui/input";
import { Label } from "../src/components/ui/label";
import { NOT_AGENTIC_INFO } from "../src/components/ModelCapabilityBadges";
import { GO_LIVE_RESTART_WORDS, UNENCRYPTED_BACKUP_WORDS } from "../src/gateway/backupWords";
import { foldSkipReasonLabel } from "../src/gateway/foldApi";
import { A2A_OPEN_GUARDS_BEFORE_OPENING, describeA2aOpenBusinessLimits, type A2aOpenBusinessCaps } from "../src/lib/a2a-open";
import { REMOTE_AGENT_CONTROL_REASON, directionWords } from "../src/lib/a2a-connections";
import { formatTimeUntil } from "../src/lib/duration";
import { formatEngramPauseDetail, formatEngramTime } from "../src/lib/engram-format";
import { HARNESS_KEY_PLACEHOLDER } from "../src/lib/harnessConnect";
import { cn } from "../src/lib/utils";

/** One fixed instant for every date a copy shows, so the shots do not drift between runs. */
const T = Date.parse("2026-10-08T09:14:00Z");
const noop = () => {};
/**
 * A picture the dev server serves itself. A share card's generated face comes from the runtime, which the gallery
 * does not run, and a face that fails to load is swapped for itself again and again (agentAvatar.ts compares the
 * absolute src with a relative path), which keeps the page from ever going quiet.
 */
const GALLERY_AVATAR = "/icon-192.png";

// ---------------------------------------------------------------------------------------------------------------------
// Banners
// ---------------------------------------------------------------------------------------------------------------------

/** components/setup/UpdateGate.tsx:541 */
export function UpdateBannerMarkup() {
  return (
    <div className="border-b border-red-700 bg-red-600 px-4 py-3 shrink-0">
      <div className="max-w-3xl mx-auto flex flex-wrap items-center gap-3">
        <RefreshCw className="w-5 h-5 text-white shrink-0" />
        <div className="min-w-0 flex-1">
          <p className="text-base font-semibold text-white flex items-center gap-2 flex-wrap">
            <span>Required update</span>
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-white/20 text-white text-xs font-semibold tabular-nums">
              1.42.3 <span aria-hidden="true">→</span> 1.43.0
            </span>
          </p>
          <p className="text-sm text-white/90">
            Follow the walkthrough now to complete the required update.
          </p>
        </div>
        <button
          type="button"
          onClick={noop}
          className="shrink-0 inline-flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium rounded-xl border border-white/40 bg-transparent text-white hover:bg-white/10 transition-colors"
        >
          <Plug2 className="w-3.5 h-3.5" />
          <span>Manage providers</span>
        </button>
        <button
          type="button"
          onClick={noop}
          className="shrink-0 inline-flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium rounded-xl bg-white text-red-700 hover:bg-white/90 disabled:opacity-60 transition-colors"
        >
          <SkipForward className="w-3.5 h-3.5" />
          <span>Skip update</span>
        </button>
      </div>
    </div>
  );
}

/** components/system-resources/SafeModeBanner.tsx:47 (active, not locked) */
export function SafeModeBannerMarkup() {
  const expires = new Date(T + 25 * 60_000).toLocaleTimeString();
  return (
    <div className="w-full bg-red-600 text-white px-4 md:px-6 py-2 flex items-center gap-3" role="alert">
      <ShieldAlert className="w-4 h-4 shrink-0" />
      <div className="min-w-0 flex-1">
        <p className="text-xs font-semibold">
          Safe mode is active after a probable out-of-memory restart — background work is held while the system stabilises.
        </p>
        <p className="text-[11px] text-white/85">
          {`Clears automatically at ${expires}, or clear it now if memory is already healthy.`}
        </p>
      </div>
      <button
        type="button"
        onClick={noop}
        className="shrink-0 rounded-md border border-white/60 bg-white/10 px-3 py-1 text-xs font-semibold text-white hover:bg-white/20 disabled:opacity-50"
      >
        Clear safe mode
      </button>
    </div>
  );
}

/** components/setup/BootstrapGate.tsx:396 */
export function BootstrapErrorBannerMarkup() {
  return (
    <div className="border-b border-destructive/30 bg-destructive/5 px-4 py-4 shrink-0">
      <div className="max-w-2xl mx-auto space-y-3">
        <div className="flex items-start gap-3">
          <AlertTriangle className="w-5 h-5 text-destructive shrink-0 mt-0.5" />
          <div className="space-y-1 min-w-0">
            <p className="text-sm font-medium text-destructive">
              Your AI provider returned an error
            </p>
            <p className="text-sm text-muted-foreground break-words">
              Your credit balance is too low to access the Anthropic API. Please go to Plans &amp; Billing to upgrade or purchase credits.
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2 pl-8">
          <button
            type="button"
            onClick={noop}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium rounded-xl border border-border bg-background hover:bg-accent transition-colors"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            Try again
          </button>
          <button
            type="button"
            onClick={noop}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium rounded-full bg-primary text-primary-foreground hover:bg-primary/90 transition-colors"
          >
            Manage providers
          </button>
        </div>
      </div>
    </div>
  );
}

/** components/system-resources/PressureBanner.tsx:34 (tone classes at 28, critical, and 29, high) */
export function PressureBannerMarkup({ critical }: { critical: boolean }) {
  const toneClasses = critical
    ? "border-destructive/30 bg-destructive/10 text-destructive"
    : "border-[hsl(var(--status-warn)/0.3)] bg-[hsl(var(--status-warn)/0.12)] text-[hsl(var(--status-warn))]";
  return (
    <div className="mx-auto max-w-5xl px-6 pt-4">
      <div className={`rounded-lg border px-4 py-2 flex items-center gap-2.5 ${toneClasses}`} role="status">
        <AlertTriangle className="w-4 h-4 shrink-0" />
        <p className="text-xs font-medium text-foreground">
          System under memory pressure — new background jobs may be delayed.
        </p>
      </div>
    </div>
  );
}

/** components/dashboard/DeadProviderAlert.tsx:52 (EngramCoordinatorAlert.tsx:15, its error branch, is the same box) */
export function DeadProviderAlertMarkup() {
  return (
    <section role="alert" aria-label="Provider sign-in status">
      <Link
        to="/admin/providers"
        className="flex items-start gap-3 rounded-2xl border border-destructive/35 bg-destructive/10 px-4 py-3 shadow-sm transition-colors hover:bg-destructive/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <KeyRound aria-hidden className="mt-0.5 h-5 w-5 shrink-0 text-destructive" />
        <div className="min-w-0 flex-1">
          <h2 className="text-sm font-semibold text-foreground">A provider account is signed out</h2>
          <p className="mt-0.5 text-xs text-muted-foreground">
            Anthropic (work@example.com) can no longer refresh its sign-in: the refresh token was revoked. Agents
            fall back to other accounts where they can; reconnect to restore it.
          </p>
        </div>
        <ChevronRight aria-hidden className="mt-1 h-4 w-4 shrink-0 text-muted-foreground" />
      </Link>
    </section>
  );
}

/** components/dashboard/EngramCoordinatorAlert.tsx:73 (tone classes at 75 locked, 77 switched off, 78 cooldown or runtime unavailable) */
export function EngramCoordinatorAlertMarkup({ tone }: { tone: "locked" | "off" | "cooldown" }) {
  const destructive = tone === "locked";
  const muted = tone === "off";
  const Icon = destructive ? ShieldAlert : muted ? CirclePause : AlertTriangle;
  const title = destructive ? "Engram is safety-locked" : muted ? "Engram is switched off" : "Engram is in safety cooldown";
  const description = destructive
    ? "Seven consecutive Engram runs failed. Review the history, then explicitly re-enable Engram."
    : muted
      ? "No new Memory Space sleep runs will start until an operator switches Engram on."
      : `New sleep runs are paused until ${formatEngramTime(T + 45 * 60_000)}. The next run will start alone as a probation check.`;
  const detail = muted ? null : "Sleep run for studio-notes stopped: the provider answered 429 Too Many Requests.";
  return (
    <section role={muted ? "status" : "alert"} aria-label="Engram coordinator status">
      <Link
        to="/admin/engram"
        className={`group flex items-start gap-3 rounded-2xl border px-4 py-3 shadow-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
          destructive
            ? "border-destructive/35 bg-destructive/10 hover:bg-destructive/15"
            : muted
              ? "border-border bg-muted/50 hover:bg-muted/70"
              : "border-amber-500/35 bg-amber-500/10 hover:bg-amber-500/15"
        }`}
      >
        <Icon aria-hidden className={`mt-0.5 h-5 w-5 shrink-0 ${destructive ? "text-destructive" : muted ? "text-muted-foreground" : "text-amber-600 dark:text-amber-400"}`} />
        <div className="min-w-0 flex-1">
          <h2 className="text-sm font-semibold text-foreground">{title}</h2>
          <p className="mt-0.5 text-xs text-muted-foreground">{description}</p>
          {detail ? (
            <p className={`mt-1 line-clamp-2 text-xs ${destructive ? "text-destructive" : "text-amber-800 dark:text-amber-300"}`}>
              {detail}
            </p>
          ) : null}
        </div>
        <ChevronRight aria-hidden className="mt-1 h-4 w-4 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5 motion-reduce:transform-none motion-reduce:transition-none" />
      </Link>
    </section>
  );
}

/** components/dashboard/MemorySleepFaults.tsx:50 (closed, one Memory Space) */
export function MemorySleepFaultsMarkup() {
  return (
    <Collapsible open={false} asChild>
      <section
        role="alert"
        aria-label="Memory sleep errors"
        className="overflow-hidden rounded-2xl border border-amber-500/35 bg-amber-500/10 shadow-sm"
      >
        <div className="flex items-start gap-3 px-4 py-3">
          <AlertTriangle aria-hidden className="mt-0.5 h-5 w-5 shrink-0 text-amber-600 dark:text-amber-400" />
          <div className="min-w-0 flex-1">
            <h2 className="text-sm font-semibold text-foreground">Memory sleep needs attention</h2>
            <p className="mt-0.5 text-xs text-muted-foreground">
              Easy could not finish organising this Memory Space in the background. Review the affected spaces, or ask
              the assistant to investigate and repair them.
            </p>
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="hidden h-8 bg-background/75 px-3 text-xs md:inline-flex"
                onClick={noop}
              >
                <MessageCircleQuestion aria-hidden className="h-3.5 w-3.5" />
                Fix with assistant
              </Button>
              <CollapsibleTrigger asChild>
                <Button type="button" variant="ghost" size="sm" className="h-8 px-3 text-xs hover:bg-amber-500/10">
                  Show 1 affected space
                  <ChevronDown aria-hidden className="h-3.5 w-3.5 transition-transform motion-reduce:transition-none" />
                </Button>
              </CollapsibleTrigger>
            </div>
          </div>
        </div>
        <CollapsibleContent>
          <div className="divide-y divide-amber-500/15 border-t border-amber-500/20" />
        </CollapsibleContent>
      </section>
    </Collapsible>
  );
}

function JobsDismissButton() {
  return (
    <button
      onClick={noop}
      className="ml-1 shrink-0 inline-flex items-center justify-center w-6 h-6 rounded hover:bg-foreground/10 text-muted-foreground hover:text-foreground transition-colors"
      title="Dismiss this banner (re-appears if a new question is raised)"
      aria-label="Dismiss banner"
    >
      <X className="w-3.5 h-3.5" />
    </button>
  );
}

/** pages/Jobs.tsx:855 (attentionBanner, the orchestrator bailed out) */
export function JobNeedsAttentionMarkup() {
  return (
    <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-4">
      <div className="flex items-center gap-2">
        <span className="w-2 h-2 rounded-full bg-destructive" aria-hidden />
        <h3 className="text-sm font-semibold text-destructive">Needs attention</h3>
        <span className="ml-auto text-[11px] text-muted-foreground">
          Raised {new Date(T).toLocaleString()}
        </span>
        <JobsDismissButton />
      </div>
      <p className="text-sm text-foreground/90 mt-2">
        Manual intervention is needed. Inspect the runs and tasks, fix or retry failed work, then resume or close the job.
      </p>
      <p className="text-[11px] text-muted-foreground mt-2">
        Reason: Task &quot;Draft the venue email&quot; failed three times: the mailbox refused the login.
      </p>
    </div>
  );
}

/** pages/Jobs.tsx:880 (attentionBanner, the coordinator asked the operator) */
export function JobNeedsInputMarkup() {
  return (
    <div className="rounded-lg border border-warning/40 bg-warning/10 p-4">
      <div className="flex items-center gap-2">
        <span className="w-2 h-2 rounded-full bg-warning shadow-[0_0_4px_hsl(var(--warning))]" aria-hidden />
        <h3 className="text-sm font-semibold text-warning">Needs your input</h3>
        <span className="ml-auto text-[11px] text-muted-foreground">
          Asked {new Date(T).toLocaleString()}
        </span>
        <JobsDismissButton />
      </div>
      <p className="text-sm text-foreground/90 mt-2">Two venues are free on the Friday, and they differ on price and access.</p>
      <ol className="list-decimal ml-5 mt-2 space-y-1 text-sm text-foreground/80">
        <li>Should I book Casa Ellul or The Embassy?</li>
        <li>Is a deposit over £500 acceptable?</li>
      </ol>
      <p className="text-[11px] text-muted-foreground mt-3">
        Answer in the originating chat. The coordinator resumes automatically once you do.
      </p>
    </div>
  );
}

/** components/AgentVoiceEditor.tsx:309 */
export function VoiceUnavailableMarkup() {
  return (
    <div className="rounded-lg border border-yellow-500/30 bg-yellow-500/10 px-4 py-3 text-sm text-yellow-700 dark:text-yellow-400">
      Voice mode is unavailable. Set <code className="font-mono text-xs bg-yellow-500/10 px-1 py-0.5 rounded">VOICE_BOT_URL</code> on the runtime to connect to the shared voice bot.
    </div>
  );
}

/** pages/Endpoints.tsx:302 (pages/FlowRuns.tsx:169 is the same box with mb-4 and "Flows is still…") */
export function EarlyAccessMarkup() {
  return (
    <div className="flex items-start gap-2.5 rounded-lg border border-[hsl(var(--status-info)/0.3)] bg-[hsl(var(--status-info)/0.1)] px-4 py-2.5">
      <FlaskConical className="mt-0.5 h-9 w-9 shrink-0 text-[hsl(var(--status-info))]" />
      <div className="min-w-0">
        <p className="text-sm font-semibold text-foreground">Early access</p>
        <p className="mt-0.5 text-xs text-muted-foreground">
          LLM Endpoints is still in active development. It works, but please don&apos;t depend on it for mission-critical
          work just yet.
        </p>
      </div>
    </div>
  );
}

/** pages/Endpoints.tsx:314 */
export function RuntimeUnsupportedMarkup() {
  return (
    <div className="rounded-lg border border-[hsl(var(--status-warn)/0.3)] bg-[hsl(var(--status-warn)/0.08)] px-4 py-3">
      <div className="text-sm font-semibold text-foreground">Your runtime doesn&apos;t support endpoints yet</div>
      <div className="text-xs text-muted-foreground mt-0.5">
        This page needs a newer version of the Easy runtime. Update the runtime, then reload this page.
      </div>
    </div>
  );
}

/** pages/admin/AdminPhoneLines.tsx:388 (PHONE_LINES_UNAVAILABLE_MESSAGE) */
export function PhoneLinesUnavailableMarkup() {
  return (
    <div className="rounded-md border border-[hsl(var(--status-warn)/0.3)] bg-[hsl(var(--status-warn)/0.08)] px-3 py-3 text-sm text-foreground">
      Phone lines are not available on this runtime yet: it has no phone-line methods. Update the runtime and come back.
    </div>
  );
}

/** pages/Usage.tsx:40 (EstimateNotice) */
export function UsageEstimateNoticeMarkup() {
  return (
    <div className="rounded-lg border border-destructive/30 bg-destructive/12 px-4 py-3">
      <div className="flex items-start gap-3">
        <Info className="w-4 h-4 text-destructive mt-0.5 shrink-0" />
        <div className="flex-1 min-w-0">
          <p className="text-sm font-medium text-foreground">These numbers are estimates only.</p>
          <p className="text-xs text-muted-foreground mt-0.5">
            Turns a subscription or plan serves (a Claude or ChatGPT sign-in, a coding plan) are recorded at $0 from this
            version on; earlier figures for them are API-equivalent estimates. For real usage and billing, check your
            provider&apos;s usage page directly.
          </p>
        </div>
        <button onClick={noop} className="text-muted-foreground hover:text-foreground transition-colors shrink-0" title="Dismiss">
          <X className="w-4 h-4" />
        </button>
      </div>
    </div>
  );
}

/** pages/SystemResources.tsx:1185 (tone classes at 1187, halt or shed, and 1188, conserve) */
export function WorkloadProtectionMarkup({ posture }: { posture: "halt" | "conserve" }) {
  return (
    <div
      role="status"
      className={`rounded-lg border px-4 py-3 text-sm ${
        posture === "halt"
          ? "border-destructive/30 bg-destructive/10 text-destructive"
          : "border-[hsl(var(--status-warn)/0.3)] bg-[hsl(var(--status-warn)/0.1)] text-[hsl(var(--status-warn))]"
      }`}
    >
      <span className="font-medium">Workload protection: {posture}.</span>{" "}
      {posture === "halt"
        ? "New background jobs are held. Non-main workers are asked to stop until memory recovers."
        : "Easy is observing these restrictions without enforcing them."}
    </div>
  );
}

/** pages/EngramCoordinator.tsx:126 */
export function EngramLoadErrorMarkup() {
  return (
    <div role="alert" className="rounded-xl border border-destructive/30 bg-destructive/10 px-5 py-6 text-center">
      <p className="text-sm font-semibold text-foreground">Engram status could not be loaded.</p>
      <p className="mt-1 text-xs text-muted-foreground">The runtime refused the request: timed out after 30 s.</p>
      <Button className="mt-4" size="sm" variant="outline" onClick={noop}>Try again</Button>
    </div>
  );
}

/** pages/EngramCoordinator.tsx:157 */
export function EngramRefreshErrorMarkup() {
  return (
    <div role="alert" className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-destructive/30 bg-destructive/10 px-4 py-3">
      <div className="min-w-0">
        <p className="text-sm font-semibold text-foreground">The latest Engram refresh failed</p>
        <p className="mt-0.5 break-words text-xs text-muted-foreground">The last known state remains visible. The runtime refused the request: timed out after 30 s.</p>
      </div>
      <Button type="button" size="sm" variant="outline" onClick={noop}>Try again</Button>
    </div>
  );
}

/** pages/ApiKeys.tsx:522 (pages/admin/AdminPhoneLines.tsx:394 and pages/Endpoints.tsx:321 are the same box) */
export function LoadErrorRetryMarkup() {
  return (
    <div className="flex items-start gap-3 rounded-lg border border-destructive/30 bg-destructive/5 px-4 py-3">
      <div className="min-w-0 flex-1">
        <div className="text-sm font-semibold text-foreground">Couldn&apos;t load API keys</div>
        <div className="mt-0.5 text-xs text-muted-foreground">The runtime refused the request: timed out after 30 s.</div>
      </div>
      <Button variant="outline" size="sm" className="shrink-0" onClick={noop}>
        Try again
      </Button>
    </div>
  );
}

/** pages/usage/UsageCallsTab.tsx:132 */
export function CallLogErrorMarkup() {
  return (
    <div className="rounded-lg border border-destructive/30 bg-destructive/5 px-4 py-3">
      <div className="text-sm font-semibold text-foreground">Couldn&apos;t load the call log</div>
      <div className="mt-0.5 text-xs text-muted-foreground">The runtime refused the request: timed out after 30 s.</div>
    </div>
  );
}

/** pages/Messaging.tsx:563 (pages/Alerts.tsx:404, "Couldn’t save", is the same box) */
export function TitledErrorMarkup() {
  return (
    <div role="alert" aria-live="polite" className="rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm text-destructive">
      <div className="font-medium mb-0.5">Couldn&rsquo;t load</div>
      <div className="text-xs opacity-90">The runtime refused the request: timed out after 30 s.</div>
    </div>
  );
}

/** pages/ActiveAgents.tsx:595 */
export function ErrorCardMarkup() {
  return (
    <Card className="mb-5 border-destructive/30 bg-destructive/5 px-4 py-3 text-sm text-destructive">
      The runtime refused the request: timed out after 30 s.
    </Card>
  );
}

/** pages/CronJobs.tsx:476 */
export function CronJobsErrorMarkup() {
  return (
    <div className="rounded-lg border border-destructive/30 bg-destructive/10 p-4 mb-4 text-sm text-destructive">
      Couldn&apos;t load scheduled tasks: the runtime refused the request: timed out after 30 s.
    </div>
  );
}

/** pages/Memories.tsx:1855 (MemoryDetail) */
export function MemoryDetailErrorMarkup() {
  return (
    <Card className="p-5 border-destructive/40 bg-destructive/5">
      <p className="text-sm text-destructive">Memory space &quot;studio-notes&quot; could not be read: permission denied.</p>
    </Card>
  );
}

/** components/projects/EntityProjectsTab.tsx:492 */
export function EntityProjectsErrorMarkup() {
  return (
    <div className="rounded-lg border border-destructive/30 bg-destructive/5 p-4 text-sm">
      <p className="text-destructive">The runtime refused the request: timed out after 30 s.</p>
      <Button className="mt-3" size="sm" variant="outline" onClick={noop}>
        Try again
      </Button>
    </div>
  );
}

/** components/engram/EngramSettings.tsx:252 (CoordinatorSettingsForm, a strip under the section's header) */
export function EngramSettingsInvalidMarkup() {
  return (
    <div role="alert" className="border-b border-destructive/20 bg-destructive/10 px-4 py-2 text-xs text-destructive">
      Fix the highlighted settings before saving.
    </div>
  );
}

/** components/engram/EngramHistory.tsx:375 (RunHistoryList, a strip over the list) */
export function EngramHistoryErrorMarkup() {
  return (
    <div role="alert" className="flex flex-wrap items-center justify-between gap-3 border-b border-destructive/20 bg-destructive/10 px-4 py-3">
      <p className="min-w-0 flex-1 break-words text-xs text-destructive">
        Run history could not be updated: The runtime refused the request: timed out after 30 s.
      </p>
      <Button type="button" size="sm" variant="outline" onClick={noop}>Try again</Button>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------------------------
// Inline errors
// ---------------------------------------------------------------------------------------------------------------------

/** pages/Devices.tsx:516 (pages/Connections.tsx:181, pages/Voice.tsx:626 and components/connections/PeopleSection.tsx:305 are the same box) */
export function ErrorLineMarkup() {
  return (
    <div className="rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">
      The runtime refused the request: timed out after 30 s.
    </div>
  );
}

/** pages/Voice.tsx:632 */
export function CallErrorMarkup() {
  return (
    <div className="rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">
      <div className="mb-1 font-medium">Call error</div>
      The voice bot closed the connection: no microphone permission.
    </div>
  );
}

/** components/connections/JoinChatSection.tsx:78 (RequestAccessSection.tsx:285 and chat/InviteToChatDialog.tsx:84 are the same line) */
export function RefusalLineMarkup() {
  return (
    <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/5 p-3 text-xs text-destructive">
      That invite has already been used. Ask Studio North for a new one.
    </p>
  );
}

/** components/phone-lines/PhoneLineEditor.tsx:215 (inside the stable region at 213) */
export function ServerRefusalMarkup() {
  return (
    <div role="alert" aria-live="polite" className="block">
      <p className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
        The runtime refused the line: the number +44 20 7946 0000 is already used by the line &quot;Reception&quot;.
      </p>
    </div>
  );
}

/** components/voice/VoiceCredentialSetup.tsx:146 */
export function VoiceCredentialErrorMarkup() {
  return (
    <div className="rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive">
      ElevenLabs rejected the key: invalid API key.
    </div>
  );
}

/** components/workspace/CloudFoldersDialog.tsx:658 */
export function StorageFullMarkup() {
  return (
    <div role="alert" className="rounded-xl border border-destructive/40 bg-destructive/5 px-3 py-2.5">
      <div className="flex items-start gap-2">
        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-destructive" />
        <div className="min-w-0">
          <div className="text-sm font-medium text-destructive">Not enough workspace storage</div>
          <div className="mt-0.5 text-xs text-muted-foreground">
            The selected folders hold 14.2 GB; this workspace has 9.8 GB free.
          </div>
          <div className="mt-1 text-[11px] text-muted-foreground">
            3 cloud items did not report a size, so the real total may be higher.
          </div>
        </div>
      </div>
    </div>
  );
}

/** pages/Contacts.tsx:1436 (ContactEditor) */
export function ContactErrorMarkup() {
  return (
    <div className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
      A contact with the email sam@example.com already exists.
    </div>
  );
}

/** pages/Memories.tsx:2875 (MemoryAccessPanel) */
export function MemoryAccessErrorMarkup() {
  return (
    <div className="rounded-lg border border-destructive/30 bg-destructive/5 p-4">
      <p className="text-sm text-destructive">Global Memory access could not be loaded: the runtime refused the request.</p>
      <Button type="button" variant="outline" className="mt-3 min-h-11" onClick={noop}>
        Try again
      </Button>
    </div>
  );
}

/** pages/admin/AdminPhoneLines.tsx:559 */
export function PhoneCallsErrorMarkup() {
  return (
    <div role="alert" className="rounded-lg border border-destructive/30 bg-destructive/5 px-4 py-3 text-xs text-muted-foreground">
      The call log could not be read: the runtime refused the request: timed out after 30 s.
    </div>
  );
}

/** pages/admin/search/SearchIndexPanel.tsx:163 */
export function IndexRunErrorMarkup() {
  return (
    <div className="mt-3 flex items-start gap-2 rounded-lg border border-destructive/20 bg-destructive/5 px-3 py-2 text-xs text-destructive">
      <AlertTriangle aria-hidden="true" className="mt-0.5 h-3.5 w-3.5 shrink-0" />
      <span className="min-w-0 break-words">The indexer stopped at item 18,402: the embedding provider answered 503 Service Unavailable.</span>
    </div>
  );
}

/** pages/admin/search/SearchIndexPanel.tsx:283 */
export function IndexLastErrorMarkup() {
  return (
    <div className="rounded-lg border border-destructive/20 bg-destructive/5 px-3 py-2 text-xs text-destructive break-all">
      <span className="font-semibold">Last error: </span>connect ECONNREFUSED 10.0.4.12:6333 (search index unreachable)
    </div>
  );
}

/** pages/flows/EntryPointInputDialog.tsx:135 */
export function EntryPointErrorsMarkup() {
  return (
    <div role="alert" className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs text-destructive">
      <div>&quot;Invoice month&quot; is required.</div>
      <div>The flow refused to start: the entry point expects a number for &quot;Days overdue&quot;.</div>
    </div>
  );
}

/** pages/flows/FlowLibraryTable.tsx:917 (parse error) and 923 (no accepted build yet), one box in two tones */
export function FlowBuildNoticeMarkup({ tone }: { tone: "error" | "warn" }) {
  if (tone === "error") {
    return (
      <div className="flex items-start gap-2 rounded-xl border border-destructive/30 bg-destructive/12 px-3 py-2.5 text-[12px] text-destructive">
        <AlertTriangle className="h-4 w-4 mt-0.5 shrink-0" strokeWidth={2.25} />
        <span><span className="font-semibold">Parse error:</span> line 14: unknown step &quot;send_mail&quot;; did you mean &quot;send-email&quot;?</span>
      </div>
    );
  }
  return (
    <div className="flex items-start gap-2 rounded-xl border border-[hsl(var(--status-warn)/0.3)] bg-[hsl(var(--status-warn)/0.12)] px-3 py-2.5 text-[12px] text-[hsl(var(--status-warn))]">
      <AlertTriangle className="h-4 w-4 mt-0.5 shrink-0" strokeWidth={2.25} />
      <span>No accepted build yet. Compile and accept the flow before triggers will execute.</span>
    </div>
  );
}

/** components/settings/VaultAccessPanels.tsx:575 (the review dialog, whose body is text-sm) */
export function ApprovalUnavailableMarkup() {
  return (
    <div className="space-y-4 text-sm">
      <div className="rounded-md border border-destructive/30 bg-destructive/5 p-3 text-destructive" role="status">
        <p className="font-medium">Approval is unavailable</p>
        <ul className="mt-1 list-disc space-y-1 pl-5">
          <li>The requester could not be verified against the agent roster.</li>
          <li>The recipient project no longer exists.</li>
        </ul>
      </div>
    </div>
  );
}

/** components/settings/VaultSection.tsx:1097 (VaultDeleteReferences, the check failed) */
export function VaultCheckFailedMarkup() {
  return (
    <div className="rounded-lg border border-destructive/40 bg-destructive/5 px-3 py-3 text-sm text-destructive">
      <div className="flex gap-2">
        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
        <p>We couldn&apos;t check everything that uses this item, so normal deletion is blocked. Force deleting may break integrations or leave stale settings behind.</p>
      </div>
    </div>
  );
}

/** components/setup/ProviderSetupScreen.tsx:1882 (the error phase; the notice at 1248 has the same classes in another order) */
export function ProviderSetupErrorMarkup() {
  return (
    <div role="alert" className="bg-destructive/10 text-destructive rounded-lg px-4 py-3 text-sm">
      The provider refused the key: 401 Unauthorized (invalid x-api-key).
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------------------------
// Inline warnings
// ---------------------------------------------------------------------------------------------------------------------

/** components/AgentVoiceEditor.tsx:316 */
export function VoicePlanRefusedMarkup() {
  return (
    <div role="status" className="flex items-start gap-2 rounded-md border border-amber-500/30 bg-amber-500/5 p-3 text-xs text-amber-800 dark:text-amber-200">
      <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      <span>This voice needs the ElevenLabs Creator plan; your account is on Starter, so calls use the default voice.</span>
    </div>
  );
}

/** components/ModelRoutingEditor.tsx:488 */
export function NoFailoverMarkup() {
  return (
    <div role="alert" className="flex items-start gap-3 px-4 py-3 rounded-lg border border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300">
      <TriangleAlert className="w-5 h-5 shrink-0 mt-0.5" />
      <p className="text-sm leading-relaxed">
        <span className="font-semibold">This route has no automatic failover.</span>{" "}
        If this model reaches a quota or fails, the turn stops. No other model chain is appended automatically; add
        another model here to continue on failure.
      </p>
    </div>
  );
}

/** components/ModelRoutingEditor.tsx:505 */
export function NonAgenticMarkup() {
  return (
    <div className="flex items-start gap-3.5 px-4 py-3.5 rounded-lg bg-red-600 text-white shadow-sm">
      <TriangleAlert className="w-8 h-8 shrink-0 mt-0.5" strokeWidth={2.25} />
      <p className="text-sm leading-relaxed">
        <span className="font-bold">You have selected a non-agentic LLM</span>, so runs routed here may fail to drive
        tools or multi-step work. {NOT_AGENTIC_INFO}
      </p>
    </div>
  );
}

/** components/settings/RoutingSection.tsx:1261 */
export function ChainBlockedMarkup() {
  return (
    <div className="flex items-start gap-2.5 px-4 py-3.5 rounded-xl border border-amber-500/40 bg-amber-500/10">
      <TriangleAlert className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
      <div className="flex-1 min-w-0 space-y-1">
        <p className="text-sm text-foreground">
          <span className="font-semibold">One model in this chain won&apos;t serve</span>
          {" — 1 off (accounts): "}
          <span className="font-mono">openai/gpt-5</span>.
        </p>
        <p className="text-sm text-foreground">
          {"One model is cooling down and should come back on its own: "}
          <span className="font-mono">anthropic/claude-sonnet-4-5</span>.
        </p>
        <p className="text-xs text-muted-foreground">
          Each entry above says why it is off — unignore it in model information, turn its accounts back on under Settings → Providers, or replace it.
        </p>
      </div>
    </div>
  );
}

/** components/settings/VaultAccessPanels.tsx:569 (the review dialog, whose body is text-sm) */
export function BroadRightsMarkup() {
  return (
    <div className="space-y-4 text-sm">
      <p className="flex items-start gap-2 rounded-md border border-amber-500/30 bg-amber-500/5 p-3 text-amber-800 dark:text-amber-200">
        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
        <span>This request has broad or sensitive rights. Check the recipient and scope carefully.</span>
      </p>
    </div>
  );
}

/** components/setup/SetupForm.tsx:464 */
export function WakingUpMarkup() {
  return (
    <div className="flex items-start gap-2 rounded-lg border border-amber-300/60 bg-amber-50 p-3 text-sm text-amber-800 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-300">
      <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" />
      <span>Your installation is still waking up. You can sign in now and we&rsquo;ll keep trying to connect, it can take up to 10 minutes.</span>
    </div>
  );
}

/** components/engram/EngramSettings.tsx:872 */
export function EngramLastFailureMarkup() {
  return (
    <div className="flex gap-3 rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 py-3">
      <AlertTriangle aria-hidden className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
      <p className="min-w-0 break-words text-xs text-muted-foreground">
        Last suspicious failure: {formatEngramTime(T)}.{" "}
        Sleep run for studio-notes stopped: the provider answered 429 Too Many Requests.
      </p>
    </div>
  );
}

/** pages/Memories.tsx:854 (TrashView's purge dialog; RemoveSpaceDialog's "Heads up" at 2021 is the same box) */
export function DeleteHeadsUpMarkup() {
  return (
    <div className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2.5 text-sm text-destructive">
      <div className="font-medium">About to delete</div>
      <div className="text-xs mt-1 text-destructive/90 break-all">
        <code>workspace/.trash/studio-notes-2026-09-30</code>
      </div>
      <div className="text-xs mt-1 text-destructive/80">
        1,284 file(s), 48.2 MB.
        <> Originally trashed 30 Sept 2026.</>
      </div>
    </div>
  );
}

/** pages/Memories.tsx:2973 (MemoryAccessPanel) */
export function GlobalWriteMarkup() {
  return (
    <div className="rounded-lg border border-destructive/30 bg-destructive/5 p-4">
      <p className="text-sm font-semibold text-destructive">
        Global write access affects every agent
      </p>
      <p className="mt-1 text-xs text-muted-foreground">
        Only use this for knowledge that every agent is trusted to change.
      </p>
      <Label className="mt-3 flex min-h-11 cursor-pointer items-center gap-3 text-sm">
        <Checkbox checked={false} onCheckedChange={noop} />
        I understand that every agent can update this Memory Space.
      </Label>
    </div>
  );
}

/** components/settings/VaultSection.tsx:1113 (VaultDeleteReferences, items still use it) */
export function VaultReferencesMarkup() {
  return (
    <div className="rounded-lg border border-destructive/40 bg-destructive/5 px-3 py-3">
      <div className="flex gap-2 text-sm text-destructive">
        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
        <p>
          2 things still use this item and will break. Remove them first, or force delete if that breakage is intentional.
        </p>
      </div>
      <div className="mt-3 max-h-48 space-y-2 overflow-y-auto pr-1">
        <div className="rounded-md border border-border bg-background/70 px-3 py-2 text-xs">
          <div className="font-medium text-foreground">mcp server</div>
          <div className="mt-0.5 break-words text-muted-foreground">stripe (Settings → MCP servers)</div>
          <div className="mt-0.5 break-words text-muted-foreground">API key for the Stripe tools</div>
        </div>
        <div className="rounded-md border border-border bg-background/70 px-3 py-2 text-xs">
          <div className="font-medium text-foreground">scheduled task</div>
          <div className="mt-0.5 break-words text-muted-foreground">Invoice reminders</div>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------------------------
// Info callouts
// ---------------------------------------------------------------------------------------------------------------------

/** components/connections/OpenLinkLimitsForm.tsx:116 */
export function LinkLimitsMarkup() {
  const summary = describeA2aOpenBusinessLimits({ dailyAllowance: 200, turnsPerConversation: null, retentionDays: null } as A2aOpenBusinessCaps);
  return (
    <div className="rounded-lg border border-border bg-muted/30 p-3 text-[11px] text-muted-foreground" role="status">
      <p className="text-foreground">
        {summary.on.length > 0 ? `Limits you chose: ${summary.on.join("; ")}.` : "You chose no limits."}
      </p>
      {summary.off.length > 0 ? <p className="mt-1">Off: {summary.off.join("; ")}.</p> : null}
      <p className="mt-1">{A2A_OPEN_GUARDS_BEFORE_OPENING}</p>
    </div>
  );
}

/** components/settings/RoutingSection.tsx:1300 (the no-default notice at 1320 is the same box) */
export function RoutingDefaultMarkup() {
  return (
    <div data-routing-default-need="agentic" className="flex items-start gap-2.5 px-4 py-3.5 rounded-xl border border-brand-icon/25 bg-brand-icon/5">
      <Info className="w-4 h-4 text-brand-icon shrink-0 mt-0.5" />
      <div className="flex-1 min-w-0 space-y-1">
        <p className="text-sm text-foreground">
          The default picks the agentic model: the best graded model among your connected providers, chosen on every
          call. Now:
          <span className="font-mono font-semibold"> anthropic/claude-sonnet-4-5</span>
        </p>
        <p className="text-xs text-muted-foreground">
          Add a model below to replace it with an explicit chain.
        </p>
      </div>
    </div>
  );
}

/** pages/Memories.tsx:2379 (SleepEditor, a sleep run in progress) */
export function SleepingMarkup() {
  return (
    <div className="flex flex-col gap-3 rounded-md bg-primary/5 border border-primary/30 px-4 py-3 mb-5 sm:flex-row sm:items-center">
      <div className="flex min-w-0 flex-1 items-start gap-3">
        <Loader2 className="mt-0.5 w-4 h-4 shrink-0 animate-spin text-primary motion-reduce:animate-none" />
        <div className="min-w-0 text-sm">
          <div className="font-medium text-foreground">Sleeping…</div>
          <div className="text-xs text-muted-foreground">Reading the inbox, preserving useful detail and organising the Memory Space through Engram.</div>
        </div>
      </div>
      <Button asChild variant="outline" size="sm" className="shrink-0 self-start bg-background/80 sm:self-center">
        <Link to="/chat/agent:main:engram-1">
          <MessageCircle className="mr-2 h-3.5 w-3.5" />
          View sleep session
        </Link>
      </Button>
    </div>
  );
}

/** pages/Endpoints.tsx:336 */
export function KeysMovedMarkup() {
  return (
    <div className="flex items-start gap-2.5 rounded-lg border border-brand-icon/25 bg-brand-icon/5 px-3 py-2.5 text-xs text-muted-foreground">
      <Info aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0 text-brand-icon" />
      <span>
        The keys apps authenticate with live on{" "}
        <Link to="/admin/api-keys" className="font-medium text-foreground underline underline-offset-2 hover:text-brand-icon">
          API keys
        </Link>
        , under Security. Create one there before connecting an app.
      </span>
    </div>
  );
}

/** components/settings/VaultAccessPanels.tsx:586 (the review dialog, whose body is text-sm) */
export function ApprovalNoteMarkup() {
  return (
    <div className="space-y-4 text-sm">
      <p className="rounded-md bg-muted/50 p-3 text-muted-foreground">
        If approved, this access stays active until an operator removes it. The stated reason is context, not proof of
        identity.
      </p>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------------------------
// Accent rows
// ---------------------------------------------------------------------------------------------------------------------

/** components/InstructionsEditor.tsx:160 */
export function InstructionsCostMarkup() {
  return (
    <div className="rounded-lg border-l-4 border-l-amber-400 border border-border bg-card p-4">
      <div className="flex items-start gap-2">
        <AlertTriangle aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0 text-[hsl(var(--status-warn))]" />
        <div className="space-y-1 text-sm">
          <p className="text-foreground">Instructions in ALL-AGENTS.md are loaded for every agent on this Easy site, on every turn.</p>
          <p className="text-muted-foreground">
            Keep them short: every line adds recurring prompt tokens to every turn in this scope.
          </p>
        </div>
      </div>
    </div>
  );
}

/** components/InstructionsEditor.tsx:203 (pages/AgentDetail.tsx:1979 is the same box with mb-4) */
export function InstructionsCutMarkup() {
  return (
    <div
      role="alert"
      data-instruction-cut-warning="true"
      className="flex items-start gap-2 rounded-lg border border-l-4 border-border border-l-amber-400 bg-card p-4 text-sm"
    >
      <AlertTriangle aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0 text-[hsl(var(--status-warn))]" />
      <div className="space-y-1">
        <p className="text-foreground">
          ALL-AGENTS.md is 26,410 characters, over the 25,000-character limit for always-on instructions, so characters
          25,001 to 26,410 (1,410 characters) are left out of every prompt until it is shortened.
        </p>
        <p className="text-muted-foreground">
          Shorten it so every agent reads all of it. A save over the limit is refused until it fits.
        </p>
      </div>
    </div>
  );
}

/** pages/AgentDetail.tsx:609 (with ImportedProfileRefresh's button, drawn as components/agents/ImportedProfileRefresh.tsx draws it) */
export function RemoteAgentMarkup() {
  return (
    <div
      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border border-l-4 border-l-blue-400 bg-card px-3 py-2 dark:border-l-blue-500"
      role="status"
      data-remote-agent-notice="true"
    >
      <p className="min-w-0 text-xs text-muted-foreground">{REMOTE_AGENT_CONTROL_REASON}</p>
      <Button
        variant="outline"
        size="sm"
        className="h-8 shrink-0 text-xs"
        onClick={noop}
        title="Ask the installation that shares this agent for its name, description and picture again."
      >
        <RefreshCw aria-hidden="true" />
        Refresh card
      </Button>
    </div>
  );
}

/** pages/Memories.tsx:2399 (SleepEditor) */
export function SleepFaultMarkup() {
  return (
    <div className="mb-5 flex items-start gap-3 rounded-md border border-amber-400/50 border-l-4 border-l-amber-400 bg-amber-500/10 px-4 py-3 text-sm">
      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
      <div className="min-w-0">
        <div className="font-medium text-foreground">Automatic sleep needs attention</div>
        <p className="mt-1 text-xs text-muted-foreground">The sleep agent stopped before writing its summary: context window exceeded.</p>
        <p className="mt-1 text-xs text-muted-foreground">Fix the problem, then queue another pass when the global safety controls allow it. A later verified run clears this warning.</p>
      </div>
    </div>
  );
}

/** components/mcp/HarnessSetup.tsx:118 (HarnessConnect, no key held yet) */
export function HarnessNoKeyMarkup() {
  return (
    <div
      className="flex flex-wrap items-center gap-2 rounded-md border border-l-4 border-border border-l-amber-400 px-3 py-2 text-xs text-muted-foreground"
      data-harness-no-key
    >
      <span className="min-w-0 flex-1">
        No key yet, so everything below says <code className="font-mono text-foreground">{HARNESS_KEY_PLACEHOLDER}</code>
        . Choose or create one in step 1 and it fills in.
      </span>
      <Button variant="outline" size="sm" className="h-8 text-xs" onClick={noop}>
        <KeyRound aria-hidden="true" />
        Choose a key
      </Button>
    </div>
  );
}

/** components/mcp/HarnessKeyPicker.tsx:472 (HeldKey, a key just created, masked) */
export function HeldKeyMarkup() {
  return (
    <div className="space-y-1.5 rounded-lg border border-l-4 border-border border-l-primary p-3" data-harness-key-held="created">
      <div className="flex flex-wrap items-center gap-1">
        <code className="min-w-0 flex-1 truncate rounded bg-muted/60 px-2 py-1.5 font-mono text-xs" aria-label="Claude Code key">
          easy_sk_3f9a2c71••••••••
        </code>
        <Button variant="ghost" size="sm" className="h-8 text-xs" aria-label="Show key" onClick={noop}>
          <Eye aria-hidden="true" />
          Show
        </Button>
        <Button variant="ghost" size="sm" className="h-8 text-xs" aria-label="Copy key" onClick={noop}>
          <Copy aria-hidden="true" />
          Copy
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">New key, filled into everything below. Once you leave this page it cannot be shown again.</p>
    </div>
  );
}

/** components/connections/OpenLinksSection.tsx:233 (PublishSection.tsx:365 is the same box with its title and link only) */
export function FreshLinkMarkup() {
  return (
    <div role="status">
      <div className="rounded-lg border border-border border-l-4 border-l-primary bg-card p-3">
        <p className="text-xs font-medium text-foreground">
          The address for Ledger. It is not shown again.
        </p>
        <ShareLink url="https://studio-north.host.example.com/a2a/open/7f3c2a91e04b/card.json" label="Address" className="mt-1.5" />
        <p className="mt-1.5 text-xs text-muted-foreground">
          For whoever builds the client: this address is itself the agent card URL. Give it to an A2A client as the
          card URL, not as a base to add a well-known path to.
        </p>
      </div>
    </div>
  );
}

/** pages/Connections.tsx:197 (inside the status region at 194) */
export function RequestsWaitingMarkup() {
  return (
    <div role="status">
      <div
        className="mb-6 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border border-l-4 border-l-amber-400 bg-card p-3 dark:border-l-amber-500"
        data-connections-waiting={1}
      >
        <p className="text-sm text-foreground">1 request is waiting for you.</p>
        <Button variant="outline" size="sm" className="h-11 shrink-0 text-xs sm:h-8" onClick={noop}>
          Review requests
        </Button>
      </div>
    </div>
  );
}

/** components/connections/IncomingRequestsSection.tsx:179 (IncomingRequestRow) */
export function IncomingRequestMarkup() {
  const remaining = formatTimeUntil(T + 14 * 60_000, T);
  return (
    <ul className="space-y-2">
      <li className="rounded-lg border border-border border-l-4 border-l-amber-400 bg-card p-3 dark:border-l-amber-500" data-a2a-request="req-1">
        <p className="text-sm font-medium text-foreground">Studio North wants this agent</p>
        <ShareCard
          card={{ displayName: "Ledger", description: "Books, invoices and VAT returns for the studio.", fetched: true }}
          agent={{ id: "ledger", identity: { avatarUrl: GALLERY_AVATAR } }}
          direction="export"
          compact
          className="mt-1.5"
        />
        <p className="mt-1.5 text-[11px] text-muted-foreground">{directionWords("export").sentence}</p>
        <p className="text-[11px] text-muted-foreground">
          {`Their code is good for another ${remaining}`}
          {" · 4 tries left"}
        </p>
        <p className="text-[11px] text-muted-foreground">
          Approving also lets this installation send later messages in those conversations back to https://studio-north.host.example.com.
        </p>
        <div className="mt-2 flex flex-col gap-2 sm:flex-row sm:items-end">
          <div className="min-w-0 flex-1 space-y-1">
            <Label htmlFor="gallery-incoming-code" className="text-xs font-medium text-foreground">
              Code they sent you
            </Label>
            <Input
              id="gallery-incoming-code"
              defaultValue=""
              autoComplete="off"
              spellCheck={false}
              placeholder="XXXXX-XXXXX-XXXXX-XXXXX-XXXXX-XXXXX"
              className="h-11 w-full font-mono text-sm sm:h-8"
            />
            <p className="text-[11px] text-muted-foreground">
              Paste it as it came. Spaces, hyphens and capitals do not matter.
            </p>
          </div>
          <RowAction primary icon={Check} onClick={noop}>
            Approve
          </RowAction>
          <RowAction destructive icon={X} onClick={noop}>
            Turn down
          </RowAction>
        </div>
      </li>
    </ul>
  );
}

/** components/settings/VaultAccessPanels.tsx:429 (AccessRequestsPanel's row; tone at 430 to 432, highlight at 433) */
export function AccessRequestMarkup({ effect, highlighted = false }: { effect: "allow" | "deny"; highlighted?: boolean }) {
  return (
    <div className="divide-y divide-border/40 outline-none">
      <div
        className={cn(
          "flex flex-col gap-3 rounded-r-md border-l-4 py-3 pl-3 sm:flex-row sm:items-center sm:justify-between",
          effect === "deny" ? "border-l-destructive" : "border-l-amber-400 dark:border-l-amber-500",
          highlighted && "rounded-md bg-amber-500/10 px-3",
        )}
      >
        <div className="min-w-0 space-y-2">
          <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
            <span className="text-sm font-medium text-foreground">Stripe live key</span>
            <Link to="/admin/vault/item-1" className="min-h-11 py-2 text-xs text-brand-icon underline-offset-2 hover:underline sm:min-h-0 sm:py-0">
              Open item
            </Link>
          </div>
          <VaultPrincipalIdentity
            resolution={{ typeLabel: "Agent", displayName: "Billing", exactId: "billing", scopeLabel: "Project: Accounts", status: "known", warnings: [] }}
            compact
          />
          <div className="text-xs text-muted-foreground">
            <span>Requested by </span>
            <span className="font-medium text-foreground">Nova</span>
            <span> · </span>
            <code className="break-all font-mono" translate="no">main</code>
            <span> · 8 Oct 2026</span>
          </div>
          <p className="text-xs text-muted-foreground">
            Asks to {effect === "deny" ? "find, use" : "use"}
            {effect === "deny" ? " · Billing should not see the live key at all" : " · Reconcile last month's payouts"}
          </p>
        </div>
        <div className="flex shrink-0 gap-1">
          <Button type="button" size="sm" variant="ghost" className="min-h-11 px-3 text-xs sm:min-h-9" onClick={noop}>
            <X className="h-3.5 w-3.5" aria-hidden="true" />
            Deny
          </Button>
          <Button type="button" size="sm" className="min-h-11 px-3 text-xs sm:min-h-9" onClick={noop}>
            <ShieldAlert className="h-3.5 w-3.5" aria-hidden="true" />
            Review approval
          </Button>
        </div>
      </div>
    </div>
  );
}

/** components/settings/VaultAccessPanels.tsx:774 (CapabilityAccessPanel's request row) */
export function CapabilityRequestMarkup() {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-border border-l-4 border-l-amber-400 p-3 dark:border-l-amber-500">
      <div className="min-w-0 space-y-1">
        <p className="text-sm font-medium">Run shell commands</p>
        <p className="text-xs text-muted-foreground">Helper · Project: Website · helper</p>
        <p className="text-xs text-muted-foreground">Builds the site and keeps being asked about npm</p>
      </div>
      <div className="flex items-center gap-2">
        <Button size="sm" variant="outline" onClick={noop}>
          <X className="h-4 w-4" />
          Deny
        </Button>
        <Button size="sm" onClick={noop}>
          <ShieldAlert className="h-4 w-4" aria-hidden="true" />
          Review approval
        </Button>
      </div>
    </div>
  );
}

/** components/engram/EngramSettings.tsx:487 (SafetyControls, a Memory Space paused on its own) */
export function PausedSpaceMarkup() {
  return (
    <ul aria-label="Paused Memory Spaces" className="mt-3 space-y-2">
      <li className="flex flex-wrap items-center justify-between gap-3 rounded-md border-l-4 border-l-amber-400 bg-[hsl(var(--status-warn)/0.06)] px-3 py-2">
        <div className="min-w-0">
          <Link to="/manage/memories/studio-notes" className="block max-w-full truncate text-sm font-medium text-foreground hover:underline">
            Studio notes
          </Link>
          <p className="mt-0.5 break-words text-xs text-muted-foreground">
            {formatEngramPauseDetail({ cooldownUntil: T + 6 * 3_600_000, parkSignature: "provider/rate_limited", consecutiveParks: 2 })}
          </p>
        </div>
        <Button type="button" size="sm" variant="outline" aria-label="Resume Studio notes now" onClick={noop}>
          Resume now
        </Button>
      </li>
    </ul>
  );
}

/** pages/backups/ExportNotes.tsx:152 (the box variant; border tone at 153, items left out, and 154, files flagged only) */
export function ExportNotesMarkup({ skipped }: { skipped: boolean }) {
  return (
    <Collapsible
      open={false}
      className={cn("rounded-lg border border-l-4 border-border bg-card px-3 py-2 text-sm", skipped ? "border-l-amber-400" : "border-l-blue-400")}
    >
      <p>
        {skipped ? "3 items were left out of this backup." : null}
        {skipped ? " " : null}
        2 files looked like they contain a password or key; the list says what was done with each.
      </p>
      <CollapsibleTrigger className="group mt-1 inline-flex min-h-8 items-center gap-1 text-xs text-primary hover:underline">
        <ChevronDown className="h-3.5 w-3.5 transition-transform group-data-[state=open]:rotate-180" aria-hidden="true" />
        {skipped ? "Show what and why" : "Show the files"}
      </CollapsibleTrigger>
    </Collapsible>
  );
}

/** pages/backups/restore/DropZone.tsx:171 (a rejected file and a missing part) */
export function DropZoneNoticeMarkup() {
  return (
    <div className="space-y-2 rounded-lg border border-l-4 border-border border-l-amber-400 bg-card px-4 py-3 text-sm">
      <p>
        <span className="font-medium">holiday-photos.zip</span> isn&apos;t part of an Easy backup.
      </p>
      <p>
        Still needed: <span className="font-medium">part 3</span>. Drop it here to carry on.
      </p>
    </div>
  );
}

/** pages/backups/restore/RestoreTab.tsx:189 (Notice; tone classes at 191 error, 193 warn, 194 info) */
export function RestoreNoticeMarkup({ tone }: { tone: "error" | "warn" | "info" }) {
  const title = tone === "error" ? "This backup won't fit on this instance" : tone === "warn" ? "Not encrypted" : "Easy is restarting";
  let children: ReactNode;
  if (tone === "error") {
    children = (
      <>
        <p className="text-sm text-muted-foreground">
          It needs about 12.4 GB; this instance has 8.1 GB free. Free up space, or ask your provider for more storage, then try again.
        </p>
        <Button type="button" variant="ghost" size="sm" className="h-8" onClick={noop}>
          <RotateCcw className="h-4 w-4" aria-hidden="true" />
          Start over
        </Button>
      </>
    );
  } else if (tone === "warn") {
    children = <p className="text-sm text-muted-foreground">{UNENCRYPTED_BACKUP_WORDS}</p>;
  } else {
    children = (
      <p className="flex items-center gap-2 text-sm text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
        Easy restarts once so the restored plugins and hooks load. This page reconnects by itself.
      </p>
    );
  }
  return (
    <div
      className={
        tone === "error"
          ? "space-y-2 rounded-lg border border-l-4 border-border border-l-destructive bg-card px-4 py-3"
          : tone === "warn"
            ? "space-y-2 rounded-lg border border-l-4 border-border border-l-amber-400 bg-card px-4 py-3"
            : "space-y-2 rounded-lg border border-l-4 border-border border-l-blue-400 bg-card px-4 py-3"
      }
    >
      <p className="text-sm font-medium text-foreground">{title}</p>
      {children}
    </div>
  );
}

/** pages/backups/restore/RestoreTab.tsx:596 (HoldPanel) */
export function HoldPanelMarkup() {
  return (
    <div className="space-y-3 rounded-lg border border-l-4 border-border border-l-amber-400 bg-card px-4 py-3">
      <div className="flex items-center gap-2 text-sm font-medium">
        <AlertTriangle className="h-4 w-4 text-[hsl(var(--status-warn))]" aria-hidden="true" />
        5 items are switched off until you go live
      </div>
      <ul className="space-y-1 text-sm" aria-label="Switched off until Go live">
        <li>2 channel accounts: telegram (default), discord (studio)</li>
        <li>3 scheduled tasks: Morning brief, Weekly report, Invoice reminders</li>
      </ul>
      <p className="text-sm text-muted-foreground">
        Stop the old instance first, then press Go live. Two instances on one Telegram bot, Discord bot, WhatsApp session or mailbox fight over it, and a shared sign-in stops working on whichever refreshes second.
      </p>
      <p className="text-sm text-muted-foreground">{GO_LIVE_RESTART_WORDS}</p>
      <Button type="button" onClick={noop}>
        Go live
      </Button>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------------------------
// The Alert primitive, as each site passes it
// ---------------------------------------------------------------------------------------------------------------------

/** components/fold/FoldUnindexedStrip.tsx:151 (closed, with a Retry) */
export function FoldUnindexedMarkup() {
  return (
    <Alert className={cn("border-l-4 border-l-amber-400 text-left")} data-testid="fold-unindexed-strip">
      <FileWarning className="h-4 w-4 text-amber-500" aria-hidden="true" />
      <AlertDescription className="space-y-3">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
          <div className="space-y-1">
            <p className="font-medium text-foreground">14 files in this project could not be indexed</p>
          </div>
          <div className="flex shrink-0 flex-wrap gap-2">
            <Button size="sm" variant="outline" className="h-8 text-xs" onClick={noop}>
              <RefreshCw className={cn("mr-1.5 h-3.5 w-3.5")} aria-hidden="true" />
              Retry
            </Button>
            <Button size="sm" variant="outline" className="h-8 text-xs" onClick={noop}>
              <Sparkles className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
              Ask the agent to prepare them
            </Button>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
          <span className="whitespace-nowrap">
            <span className="font-semibold tabular-nums text-foreground">9</span> {foldSkipReasonLabel("file_too_large")}
          </span>
          <span className="whitespace-nowrap">
            <span className="font-semibold tabular-nums text-foreground">5</span> {foldSkipReasonLabel("parse_error")}
          </span>
          <span className="whitespace-nowrap">
            120 {foldSkipReasonLabel("tiny_file")} (fine)
          </span>
        </div>
        <div className="space-y-2">
          <Button size="sm" variant="ghost" className="h-7 px-1 text-xs" onClick={noop} aria-expanded={false}>
            <ChevronDown className={cn("mr-1 h-3.5 w-3.5 transition-transform")} aria-hidden="true" />
            Show the files (14)
          </Button>
        </div>
      </AlertDescription>
    </Alert>
  );
}

/** pages/Fold.tsx:720 (components/fold/FoldRuntimeUi.tsx:397 passes the same props with an AlertTriangle and the error) */
export function FoldNotConnectedAlert() {
  return (
    <Alert variant="destructive">
      <AlertCircle className="h-4 w-4" aria-hidden="true" />
      <AlertDescription>
        Fold is not connected. Ask your administrator to connect it.
      </AlertDescription>
    </Alert>
  );
}

/** pages/Fold.tsx:728 (the "Project unavailable." Alert at 734 passes the same props) */
export function FoldRefreshAlert() {
  return (
    <Alert>
      <AlertCircle className="h-4 w-4" aria-hidden="true" />
      <AlertDescription>Could not refresh. Showing the last available information.</AlertDescription>
    </Alert>
  );
}

/** pages/projects/FoldSourcesPanel.tsx:255 */
export function FoldSourcesErrorAlert() {
  return (
    <Alert variant="destructive">
      <AlertCircle className="h-4 w-4" />
      <AlertTitle>Fold sources could not be loaded</AlertTitle>
      <AlertDescription className="space-y-3">
        <p>The runtime refused the request: timed out after 30 s.</p>
        <Button type="button" variant="outline" className="min-h-11" onClick={noop}>
          Try again
        </Button>
      </AlertDescription>
    </Alert>
  );
}

/** pages/projects/FoldSourcesPanel.tsx:698 (FoldSourceEditor) */
export function FoldSourceNotSavedAlert() {
  return (
    <Alert variant="destructive">
      <AlertCircle className="h-4 w-4" />
      <AlertTitle>Fold source not saved</AlertTitle>
      <AlertDescription>Fold refused the source: the folder workspace/design-assets does not exist.</AlertDescription>
    </Alert>
  );
}

/** pages/projects/ProjectContextPanel.tsx:822 (BulkResultSummary; destructive when something failed, default otherwise) */
export function BulkResultAlert({ failed }: { failed: boolean }) {
  return (
    <Alert variant={failed ? "destructive" : "default"}>
      {failed ? <AlertCircle className="h-4 w-4" /> : <Check className="h-4 w-4" />}
      <AlertTitle>
        {failed ? 3 : 4} updated, 5 unchanged
        {failed ? ", 1 failed" : ""}
      </AlertTitle>
      <AlertDescription>
        {failed ? (
          <ul className="mt-2 space-y-1">
            <li>design-assets: Fold refused the source: path not found</li>
          </ul>
        ) : (
          <p>Project knowledge is up to date.</p>
        )}
      </AlertDescription>
    </Alert>
  );
}

/** components/settings/DevelopmentTestingSection.tsx:255 */
export function DiskTestAlert() {
  return (
    <Alert id="disk-test-warning" className="border-[hsl(var(--status-warn)/0.35)] bg-[hsl(var(--status-warn)/0.08)]">
      <AlertTriangle className="h-4 w-4 text-[hsl(var(--status-warn))]" aria-hidden="true" />
      <AlertTitle>High-impact test</AlertTitle>
      <AlertDescription>
        Values at or below 1% exercise the real stop behaviour: active non-main agent work stops and new non-main work stays blocked until recovery. One main agent remains available.
      </AlertDescription>
    </Alert>
  );
}

/** components/assistant-ui/thread/Thread.tsx:194 (EntryNavigationNotice, the message is gone) */
export function EntryNavigationMarkup() {
  return (
    <div className="mx-auto w-full max-w-[720px] px-4 pt-3">
      <Alert className="bg-muted/20">
        <AlertCircle className="h-4 w-4" />
        <AlertTitle>Message unavailable</AlertTitle>
        <AlertDescription>This message is no longer present in the chat.</AlertDescription>
      </Alert>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------------------------
// Other notices
// ---------------------------------------------------------------------------------------------------------------------

const PROVIDER_ALERT_NOTICE_CLASS =
  "h-full rounded-md border border-red-700/30 bg-red-700/10 px-2.5 py-2 text-xs leading-snug "
  + "text-red-700 dark:border-red-400/30 dark:bg-red-400/10 dark:text-red-400";

/**
 * components/Layout.tsx:1156 (issue), 1183 (cooldown) and 1215 (usage), all wearing PROVIDER_ALERT_NOTICE_CLASS
 * (Layout.tsx:184). Framed at a narrow width, as the provider popover shows it.
 */
export function ProviderAlertNoticeMarkup({ kind }: { kind: "issue" | "cooldown" | "usage" }) {
  let body: ReactNode;
  if (kind === "issue") {
    body = (
      <div className="flex items-start gap-2">
        <X className="mt-px h-4 w-4 shrink-0 opacity-90" />
        <div className="min-w-0">
          <div className="font-medium">Signed out</div>
          <div>This account&apos;s sign-in has expired. Reconnect it under Settings → Providers.</div>
          <div className="mt-0.5 break-words opacity-80">invalid_grant: refresh token revoked (HTTP 401)</div>
        </div>
      </div>
    );
  } else if (kind === "cooldown") {
    body = (
      <div className="flex items-start gap-2">
        <Snowflake className="mt-px h-4 w-4 shrink-0 opacity-90" />
        <div className="min-w-0">
          <div>Paused, over its usage limit.</div>
          <div>
            Back in <span className="font-semibold tabular-nums">2h 14m</span>
          </div>
          <button
            type="button"
            onClick={noop}
            className="mt-1.5 inline-flex items-center rounded-md border border-red-700/40 px-2 py-0.5 text-xs font-medium transition-colors hover:bg-red-700/15 dark:border-red-400/40 dark:hover:bg-red-400/15"
          >
            Clear cooldown
          </button>
        </div>
      </div>
    );
  } else {
    body = (
      <div className="flex items-start gap-2">
        <Activity className="mt-px h-4 w-4 shrink-0 opacity-90" />
        <div className="min-w-0">
          <div className="font-medium">Usage alert</div>
          <div>Provider usage is at 85% or above.</div>
        </div>
      </div>
    );
  }
  return (
    <div className="max-w-sm">
      <div className="min-w-0 flex-[1_1_10rem] self-center p-2">
        <div className={PROVIDER_ALERT_NOTICE_CLASS}>{body}</div>
      </div>
    </div>
  );
}

/** pages/Devices.tsx:526 (two requests: a new machine, and a reinstall on a known one) */
export function PendingDevicesMarkup() {
  return (
    <section className="rounded-xl border-2 border-amber-500/40 bg-amber-500/[0.04] p-3 sm:p-4 space-y-3">
      <h2 className="text-sm font-semibold text-foreground">
        Pending requests (2)
      </h2>
      <ul className="space-y-3">
        <li className="rounded-lg border border-border bg-card p-3">
          <div className="flex items-center gap-2 flex-wrap">
            <MonitorSmartphone className="w-4 h-4 text-muted-foreground shrink-0" />
            <span className="text-sm font-medium text-foreground truncate">Felix&apos;s MacBook Pro</span>
            <span className="text-[11px] text-muted-foreground">asked 2 min ago</span>
          </div>
          <div className="text-[11px] text-muted-foreground mt-0.5">macOS · Apple M3 Pro</div>
          <div className="flex items-center gap-2 flex-wrap mt-2">
            <Button size="sm" className="h-8 text-xs" onClick={noop}>
              <Check />
              Approve
            </Button>
            <Button variant="outline" size="sm" className="h-8 text-xs border-destructive/40 text-destructive hover:bg-destructive/5 hover:text-destructive" onClick={noop}>
              <X />
              Reject
            </Button>
          </div>
        </li>
        <li className="rounded-lg border border-border bg-card p-3">
          <div className="flex items-center gap-2 flex-wrap">
            <MonitorSmartphone className="w-4 h-4 text-muted-foreground shrink-0" />
            <span className="text-sm font-medium text-foreground truncate">Studio desktop</span>
            <span className="text-[11px] text-muted-foreground">asked 1 h ago</span>
          </div>
          <div className="text-[11px] text-muted-foreground mt-0.5">Windows · x64</div>
          <div className="text-[11px] text-muted-foreground mt-0.5">Same machine as Studio PC, new install</div>
          <div className="flex items-center gap-2 flex-wrap mt-2">
            <Button size="sm" className="h-8 text-xs" onClick={noop}>
              <Check />
              Approve and replace Studio PC
            </Button>
            <Button variant="outline" size="sm" className="h-8 text-xs" onClick={noop}>
              Approve as a new device
            </Button>
            <Button variant="outline" size="sm" className="h-8 text-xs border-destructive/40 text-destructive hover:bg-destructive/5 hover:text-destructive" onClick={noop}>
              <X />
              Reject
            </Button>
          </div>
        </li>
      </ul>
    </section>
  );
}

/** components/settings/VaultSection.tsx:879 (the Items tab) */
export function VaultRequestsWaitingMarkup() {
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-lg border border-amber-500/30 bg-amber-500/5 px-3 py-2 text-xs text-amber-700 dark:text-amber-300">
      <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
      <span>2 sharing requests waiting for a decision.</span>
      <button type="button" className="font-medium underline underline-offset-2" onClick={noop}>
        Review
      </button>
    </div>
  );
}

/** pages/AgentDetail.tsx:798 */
export function DangerZoneMarkup() {
  return (
    <div className="rounded-lg border border-destructive/30 bg-destructive/5 p-5">
      <div className="flex items-center gap-2 mb-2">
        <AlertTriangle className="w-4 h-4 text-destructive" />
        <h3 className="text-sm font-bold text-destructive">Danger zone</h3>
      </div>
      <p className="text-sm text-muted-foreground mb-4">
        Permanently delete this agent, its workspaces, sessions, Fold project, and connected cloud storage. This action cannot be undone.
      </p>
      <button
        type="button"
        onClick={noop}
        className="inline-flex items-center gap-2 px-5 py-2 rounded-full border border-destructive text-destructive text-sm font-semibold hover:bg-destructive hover:text-destructive-foreground transition-colors"
      >
        <Trash2 className="w-3.5 h-3.5" />
        Delete this agent
      </button>
    </div>
  );
}

/** pages/projects/ProjectDashboard.tsx:1425 (ProjectAdvanced: the card and its header band; the delete form below is left out) */
export function DeleteProjectMarkup() {
  return (
    <Card className="overflow-hidden border-destructive/30">
      <div className="border-b border-destructive/20 bg-destructive/5 p-5">
        <div className="flex items-start gap-3">
          <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-destructive" />
          <div>
            <h2 className="text-base font-semibold">Delete project</h2>
            <p className="mt-1 text-sm text-muted-foreground">
              Deletion is handled as a logged assistant workflow so every item can be inspected before anything changes.
            </p>
          </div>
        </div>
      </div>
    </Card>
  );
}

/** pages/Alerts.tsx:412 ("Waiting for you", with one PendingRow as Alerts.tsx:773 draws it) */
export function AlertsWaitingMarkup() {
  return (
    <section className="rounded-lg border border-[hsl(var(--status-warn))/0.3] bg-[hsl(var(--status-warn))/0.06] p-5">
      <div className="flex items-center gap-2 mb-4">
        <Inbox className="w-4 h-4 text-[hsl(var(--status-warn))]" />
        <h2 className="text-sm font-bold text-foreground">Waiting for you</h2>
        <span className="text-xs text-muted-foreground">1 pending</span>
      </div>
      <div className="space-y-4">
        <div className="rounded-xl border border-[hsl(var(--status-warn))/0.25] bg-card p-5">
          <div className="flex items-start justify-between gap-3 mb-3">
            <div className="min-w-0">
              <p className="text-sm text-foreground whitespace-pre-wrap break-words leading-relaxed">
                Should I send the September invoice reminders today, or wait until after the bank holiday?
              </p>
              <p className="text-[11px] text-muted-foreground mt-1.5">
                from agent · {new Date(T).toLocaleString()}
              </p>
            </div>
            <button onClick={noop} className="shrink-0 text-xs font-semibold text-muted-foreground hover:text-destructive cursor-pointer">
              Dismiss
            </button>
          </div>
          <div className="flex items-center gap-2">
            <input
              type="text"
              defaultValue=""
              placeholder="Type your reply…"
              className="flex-1 rounded-lg border border-border bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-brand-icon focus:ring-2 focus:ring-brand-icon/20 transition-colors"
            />
            <button
              onClick={noop}
              disabled
              className="shrink-0 inline-flex items-center gap-1.5 rounded-full bg-primary text-primary-foreground px-4 py-2 text-sm font-semibold disabled:opacity-50 hover:bg-primary/90 cursor-pointer transition-colors"
            >
              <Send className="w-3.5 h-3.5" />
              Reply
            </button>
          </div>
        </div>
      </div>
    </section>
  );
}

// ---------------------------------------------------------------------------------------------------------------------
// Empty states
// ---------------------------------------------------------------------------------------------------------------------

/** components/ProjectScopedEmptyState.tsx:32 (one project selected; it reads useProject, so it is drawn here with the real EmptyState) */
export function ProjectScopedEmptyMarkup() {
  return (
    <div>
      <EmptyState icon={Users} title="No agents in this project" description="Add existing items to this project or switch projects." />
      <div className="-mt-8 flex justify-center gap-2 pb-10">
        <Button className="min-h-11" onClick={noop}>
          Add…
        </Button>
        <Button size="sm" variant="outline" onClick={noop}>Switch to Default Project</Button>
      </div>
    </div>
  );
}

/** components/settings/VaultSection.tsx:1107 (VaultDeleteReferences, nothing uses the item) */
export function VaultNoReferencesMarkup() {
  return (
    <div className="rounded-lg border border-border bg-muted/20 px-3 py-3 text-sm text-muted-foreground">
      Nothing is using this item.
    </div>
  );
}

/** components/InstructionsEditor.tsx:236 */
export function InstructionsEmptyMarkup() {
  return (
    <div className="rounded-lg border border-dashed border-border p-6 text-center text-sm text-muted-foreground">
      No instructions yet. Saving here creates the file.
    </div>
  );
}
