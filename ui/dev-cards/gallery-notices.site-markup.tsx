/**
 * The site's notices that are markup inside a bigger component (a page, a dialog, a panel that reads its own data),
 * copied from the file and line named above each one so the notices gallery (gallery-notices.site.tsx) can draw them
 * as they are today. Class names, icons and words are the source's; an {expression} is filled with a realistic value
 * and every handler is inert. Buttons, links, the Alert primitive and the notice surface (components/ui/notice.tsx)
 * are the app's own components, so a restyle of those shows here too. Each comment names the source line as it is
 * now and, after "main :", the line on main the before shot was copied from.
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
import { Notice, NoticeEnd, NoticeText, NoticeTitle, noticeClassName } from "../src/components/ui/notice";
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

/** components/setup/BootstrapGate.tsx:398 (main :396) */
export function BootstrapErrorBannerMarkup() {
  return (
    <div className="px-4 pt-3 shrink-0">
      <Notice tone="danger" accent className="max-w-2xl mx-auto">
        <AlertTriangle aria-hidden="true" />
        <NoticeTitle>
          Your AI provider returned an error
        </NoticeTitle>
        <NoticeText>
          Your credit balance is too low to access the Anthropic API. Please go to Plans &amp; Billing to upgrade or purchase credits.
        </NoticeText>
        <div className="flex items-center gap-2 mt-3">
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
      </Notice>
    </div>
  );
}

/** components/system-resources/PressureBanner.tsx:31 (main :34; the danger tone when critical, warning when high) */
export function PressureBannerMarkup({ critical }: { critical: boolean }) {
  return (
    <div className="mx-auto max-w-5xl px-6 pt-4">
      <Notice tone={critical ? "danger" : "warning"} accent role="status">
        <AlertTriangle aria-hidden="true" />
        <NoticeText>
          System under memory pressure — new background jobs may be delayed.
        </NoticeText>
      </Notice>
    </div>
  );
}

/** components/dashboard/DeadProviderAlert.tsx:55 (main :52; EngramCoordinatorAlert.tsx:18, its error branch, is the same box) */
export function DeadProviderAlertMarkup() {
  return (
    <section role="alert" aria-label="Provider sign-in status">
      <Link
        to="/admin/providers"
        className={cn(
          noticeClassName({ tone: "danger", accent: true }, false),
          "flex items-start gap-3 px-[14px] py-3 transition-shadow hover:[--notice-shadow:var(--shadow-raised)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        )}
      >
        <KeyRound aria-hidden className="mt-0.5 h-4 w-4 shrink-0 text-[hsl(var(--notice-icon))]" />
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

/** components/dashboard/EngramCoordinatorAlert.tsx:79 (main :73; the danger tone when locked, neutral with no bar when switched off, warning in cooldown or with the runtime unavailable) */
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
        className={cn(
          noticeClassName({ tone: destructive ? "danger" : muted ? "neutral" : "warning", accent: !muted }, false),
          "group flex items-start gap-3 px-[14px] py-3 transition-shadow hover:[--notice-shadow:var(--shadow-raised)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        )}
      >
        <Icon aria-hidden className="mt-0.5 h-4 w-4 shrink-0 text-[hsl(var(--notice-icon))]" />
        <div className="min-w-0 flex-1">
          <h2 className="text-sm font-semibold text-foreground">{title}</h2>
          <p className="mt-0.5 text-xs text-muted-foreground">{description}</p>
          {detail ? (
            <p className="mt-1 line-clamp-2 text-xs">
              {detail}
            </p>
          ) : null}
        </div>
        <ChevronRight aria-hidden className="mt-1 h-4 w-4 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5 motion-reduce:transform-none motion-reduce:transition-none" />
      </Link>
    </section>
  );
}

/** components/dashboard/MemorySleepFaults.tsx:52 (main :50; closed, one Memory Space) */
export function MemorySleepFaultsMarkup() {
  return (
    <Collapsible open={false} asChild>
      <section
        role="alert"
        aria-label="Memory sleep errors"
        className={cn(noticeClassName({ tone: "warning", accent: true }, false), "overflow-hidden")}
      >
        <div className="flex items-start gap-3 px-[14px] py-3">
          <AlertTriangle aria-hidden className="mt-0.5 h-4 w-4 shrink-0 text-[hsl(var(--notice-icon))]" />
          <div className="min-w-0 flex-1">
            <h2 className="text-sm font-semibold text-foreground">Memory sleep needs attention</h2>
            <p className="mt-0.5 text-xs text-muted-foreground">
              Player One could not finish organising this Memory Space in the background. Review the affected spaces, or ask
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
                <Button type="button" variant="ghost" size="sm" className="h-8 px-3 text-xs">
                  Show 1 affected space
                  <ChevronDown aria-hidden className="h-3.5 w-3.5 transition-transform motion-reduce:transition-none" />
                </Button>
              </CollapsibleTrigger>
            </div>
          </div>
        </div>
        <CollapsibleContent>
          <div className="divide-y divide-border border-t border-border" />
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

/** pages/Jobs.tsx:856 (main :855; attentionBanner, the orchestrator bailed out) */
export function JobNeedsAttentionMarkup() {
  return (
    <Notice tone="danger" accent>
      <span className="notice-icon flex items-center justify-center" aria-hidden="true">
        <span className="w-2 h-2 rounded-full bg-current" />
      </span>
      <h3 className="notice-title">Needs attention</h3>
      <NoticeEnd className="flex items-center gap-2">
        <span className="text-[11px] text-muted-foreground">
          Raised {new Date(T).toLocaleString()}
        </span>
        <JobsDismissButton />
      </NoticeEnd>
      <NoticeText>
        Manual intervention is needed. Inspect the runs and tasks, fix or retry failed work, then resume or close the job.
      </NoticeText>
      <p className="text-[11px] text-muted-foreground mt-2">
        Reason: Task &quot;Draft the venue email&quot; failed three times: the mailbox refused the login.
      </p>
    </Notice>
  );
}

/** pages/Jobs.tsx:883 (main :880; attentionBanner, the coordinator asked the operator) */
export function JobNeedsInputMarkup() {
  return (
    <Notice tone="warning" accent>
      <span className="notice-icon flex items-center justify-center" aria-hidden="true">
        <span className="w-2 h-2 rounded-full bg-current" />
      </span>
      <h3 className="notice-title">Needs your input</h3>
      <NoticeEnd className="flex items-center gap-2">
        <span className="text-[11px] text-muted-foreground">
          Asked {new Date(T).toLocaleString()}
        </span>
        <JobsDismissButton />
      </NoticeEnd>
      <NoticeText>Two venues are free on the Friday, and they differ on price and access.</NoticeText>
      <ol className="list-decimal ml-5 mt-2 space-y-1 text-sm text-foreground/80">
        <li>Should I book Casa Ellul or The Embassy?</li>
        <li>Is a deposit over £500 acceptable?</li>
      </ol>
      <p className="text-[11px] text-muted-foreground mt-3">
        Answer in the originating chat. The coordinator resumes automatically once you do.
      </p>
    </Notice>
  );
}

/** components/AgentVoiceEditor.tsx:310 (main :309) */
export function VoiceUnavailableMarkup() {
  return (
    <Notice tone="warning" accent>
      <NoticeText>
        Voice mode is unavailable. Set <code className="font-mono text-xs bg-muted px-1 py-0.5 rounded">VOICE_BOT_URL</code> on the runtime to connect to the shared voice bot.
      </NoticeText>
    </Notice>
  );
}

/** pages/Endpoints.tsx:303 (main :302; pages/FlowRuns.tsx:170 is the same box with mb-4 and "Flows is still…") */
export function EarlyAccessMarkup() {
  return (
    <Notice tone="info" accent>
      <FlaskConical aria-hidden="true" />
      <NoticeTitle>Early access</NoticeTitle>
      <NoticeText>
        LLM Endpoints is still in active development. It works, but please don&apos;t depend on it for mission-critical
        work just yet.
      </NoticeText>
    </Notice>
  );
}

/** pages/Endpoints.tsx:313 (main :314) */
export function RuntimeUnsupportedMarkup() {
  return (
    <Notice tone="warning" accent>
      <NoticeTitle>Your runtime doesn&apos;t support endpoints yet</NoticeTitle>
      <NoticeText>
        This page needs a newer version of the Player One runtime. Update the runtime, then reload this page.
      </NoticeText>
    </Notice>
  );
}

/** pages/admin/AdminPhoneLines.tsx:389 (main :388; PHONE_LINES_UNAVAILABLE_MESSAGE) */
export function PhoneLinesUnavailableMarkup() {
  return (
    <Notice tone="warning" accent>
      <NoticeText>
        Phone lines are not available on this runtime yet: it has no phone-line methods. Update the runtime and come back.
      </NoticeText>
    </Notice>
  );
}

/** pages/Usage.tsx:41 (main :40; EstimateNotice) */
export function UsageEstimateNoticeMarkup() {
  return (
    <Notice tone="info" accent>
      <Info aria-hidden="true" />
      <NoticeTitle>These numbers are estimates only.</NoticeTitle>
      <NoticeText>
        Turns a subscription or plan serves (a Claude or ChatGPT sign-in, a coding plan) are recorded at $0 from this
        version on; earlier figures for them are API-equivalent estimates. For real usage and billing, check your
        provider&apos;s usage page directly.
      </NoticeText>
      <NoticeEnd>
        <button onClick={noop} className="text-muted-foreground hover:text-foreground transition-colors shrink-0" title="Dismiss">
          <X className="w-4 h-4" />
        </button>
      </NoticeEnd>
    </Notice>
  );
}

/** pages/SystemResources.tsx:1184 (main :1185; the danger tone for halt or shed, warning for conserve) */
export function WorkloadProtectionMarkup({ posture }: { posture: "halt" | "conserve" }) {
  return (
    <Notice role="status" tone={posture === "halt" ? "danger" : "warning"} accent>
      <NoticeText>
        <span className="font-medium">Workload protection: {posture}.</span>{" "}
        {posture === "halt"
          ? "New background jobs are held. Non-main workers are asked to stop until memory recovers."
          : "Player One is observing these restrictions without enforcing them."}
      </NoticeText>
    </Notice>
  );
}

/** pages/EngramCoordinator.tsx:127 (main :126) */
export function EngramLoadErrorMarkup() {
  return (
    <Notice role="alert" tone="danger" accent className="text-center">
      <NoticeTitle>Engram status could not be loaded.</NoticeTitle>
      <NoticeText>The runtime refused the request: timed out after 30 s.</NoticeText>
      <div className="mt-4">
        <Button size="sm" variant="outline" onClick={noop}>Try again</Button>
      </div>
    </Notice>
  );
}

/** pages/EngramCoordinator.tsx:160 (main :157) */
export function EngramRefreshErrorMarkup() {
  return (
    <Notice role="alert" tone="danger" accent className="mb-4">
      <NoticeTitle>The latest Engram refresh failed</NoticeTitle>
      <NoticeText>The last known state remains visible. The runtime refused the request: timed out after 30 s.</NoticeText>
      <NoticeEnd>
        <Button type="button" size="sm" variant="outline" onClick={noop}>Try again</Button>
      </NoticeEnd>
    </Notice>
  );
}

/** pages/ApiKeys.tsx:523 (main :522; pages/admin/AdminPhoneLines.tsx:395, with role alert, and pages/Endpoints.tsx:320 are the same box) */
export function LoadErrorRetryMarkup() {
  return (
    <Notice tone="danger" accent>
      <NoticeTitle>Couldn&apos;t load API keys</NoticeTitle>
      <NoticeText>The runtime refused the request: timed out after 30 s.</NoticeText>
      <NoticeEnd>
        <Button variant="outline" size="sm" className="shrink-0" onClick={noop}>
          Try again
        </Button>
      </NoticeEnd>
    </Notice>
  );
}

/** pages/usage/UsageCallsTab.tsx:133 (main :132) */
export function CallLogErrorMarkup() {
  return (
    <Notice tone="danger" accent>
      <NoticeTitle>Couldn&apos;t load the call log</NoticeTitle>
      <NoticeText>The runtime refused the request: timed out after 30 s.</NoticeText>
    </Notice>
  );
}

/** pages/Messaging.tsx:561 (main :563; pages/Alerts.tsx:406, "Couldn’t save", is the same box without the role) */
export function TitledErrorMarkup() {
  return (
    <Notice role="alert" aria-live="polite" tone="danger" accent>
      <NoticeTitle>Couldn&rsquo;t load</NoticeTitle>
      <NoticeText>The runtime refused the request: timed out after 30 s.</NoticeText>
    </Notice>
  );
}

/** pages/ActiveAgents.tsx:596 (main :595) */
export function ErrorCardMarkup() {
  return (
    <Notice tone="danger" accent className="mb-5">
      <NoticeText>The runtime refused the request: timed out after 30 s.</NoticeText>
    </Notice>
  );
}

/** pages/CronJobs.tsx:477 (main :476) */
export function CronJobsErrorMarkup() {
  return (
    <Notice tone="danger" accent className="mb-4">
      <NoticeText>Couldn&apos;t load scheduled tasks: the runtime refused the request: timed out after 30 s.</NoticeText>
    </Notice>
  );
}

/** pages/Memories.tsx:1856 (main :1855; MemoryDetail) */
export function MemoryDetailErrorMarkup() {
  return (
    <Notice tone="danger" accent>
      <NoticeText>Memory space &quot;studio-notes&quot; could not be read: permission denied.</NoticeText>
    </Notice>
  );
}

/** components/projects/EntityProjectsTab.tsx:493 (main :492) */
export function EntityProjectsErrorMarkup() {
  return (
    <Notice tone="danger" accent>
      <NoticeText>The runtime refused the request: timed out after 30 s.</NoticeText>
      <div>
        <Button className="mt-3" size="sm" variant="outline" onClick={noop}>
          Try again
        </Button>
      </div>
    </Notice>
  );
}

/** components/engram/EngramSettings.tsx:251 (main :252; CoordinatorSettingsForm, under the section's header) */
export function EngramSettingsInvalidMarkup() {
  return (
    <Notice role="alert" tone="danger" accent className="mx-4 mt-3">
      <NoticeText>Fix the highlighted settings before saving.</NoticeText>
    </Notice>
  );
}

/** components/engram/EngramHistory.tsx:376 (main :375; RunHistoryList, over the list) */
export function EngramHistoryErrorMarkup() {
  return (
    <Notice role="alert" tone="danger" accent className="mx-4 my-3">
      <NoticeText>
        Run history could not be updated: The runtime refused the request: timed out after 30 s.
      </NoticeText>
      <NoticeEnd>
        <Button type="button" size="sm" variant="outline" onClick={noop}>Try again</Button>
      </NoticeEnd>
    </Notice>
  );
}

// ---------------------------------------------------------------------------------------------------------------------
// Inline errors
// ---------------------------------------------------------------------------------------------------------------------

/** pages/Devices.tsx:517 (main :516; pages/Connections.tsx:181, pages/Voice.tsx:627 and components/connections/PeopleSection.tsx:306 are the same box, Connections and PeopleSection with role alert) */
export function ErrorLineMarkup() {
  return (
    <Notice tone="danger" accent>
      <NoticeText>The runtime refused the request: timed out after 30 s.</NoticeText>
    </Notice>
  );
}

/** pages/Voice.tsx:633 (main :632) */
export function CallErrorMarkup() {
  return (
    <Notice tone="danger" accent>
      <NoticeTitle>Call error</NoticeTitle>
      <NoticeText>The voice bot closed the connection: no microphone permission.</NoticeText>
    </Notice>
  );
}

/** components/connections/JoinChatSection.tsx:79 (main :78; RequestAccessSection.tsx:286 and chat/InviteToChatDialog.tsx:85 are the same box) */
export function RefusalLineMarkup() {
  return (
    <Notice role="alert" tone="danger" accent>
      <NoticeText>That invite has already been used. Ask Studio North for a new one.</NoticeText>
    </Notice>
  );
}

/** components/phone-lines/PhoneLineEditor.tsx:216 (main :215; inside the stable region at 214) */
export function ServerRefusalMarkup() {
  return (
    <div role="alert" aria-live="polite" className="block">
      <Notice tone="danger" accent>
        <NoticeText>
          The runtime refused the line: the number +44 20 7946 0000 is already used by the line &quot;Reception&quot;.
        </NoticeText>
      </Notice>
    </div>
  );
}

/** components/voice/VoiceCredentialSetup.tsx:147 (main :146) */
export function VoiceCredentialErrorMarkup() {
  return (
    <Notice tone="danger" accent>
      <NoticeText>ElevenLabs rejected the key: invalid API key.</NoticeText>
    </Notice>
  );
}

/** components/workspace/CloudFoldersDialog.tsx:659 (main :658) */
export function StorageFullMarkup() {
  return (
    <Notice role="alert" tone="danger" accent>
      <AlertTriangle aria-hidden="true" />
      <NoticeTitle>Not enough workspace storage</NoticeTitle>
      <NoticeText>
        The selected folders hold 14.2 GB; this workspace has 9.8 GB free.
      </NoticeText>
      <NoticeText>
        3 cloud items did not report a size, so the real total may be higher.
      </NoticeText>
    </Notice>
  );
}

/** pages/Contacts.tsx:1437 (main :1436; ContactEditor) */
export function ContactErrorMarkup() {
  return (
    <Notice tone="danger" accent>
      <NoticeText>A contact with the email sam@example.com already exists.</NoticeText>
    </Notice>
  );
}

/** pages/Memories.tsx:2874 (main :2875; MemoryAccessPanel) */
export function MemoryAccessErrorMarkup() {
  return (
    <Notice tone="danger" accent>
      <NoticeText>Global Memory access could not be loaded: the runtime refused the request.</NoticeText>
      <div>
        <Button type="button" variant="outline" className="mt-3 min-h-11" onClick={noop}>
          Try again
        </Button>
      </div>
    </Notice>
  );
}

/** pages/admin/AdminPhoneLines.tsx:560 (main :559) */
export function PhoneCallsErrorMarkup() {
  return (
    <Notice role="alert" tone="danger" accent>
      <NoticeText>The call log could not be read: the runtime refused the request: timed out after 30 s.</NoticeText>
    </Notice>
  );
}

/** pages/admin/search/SearchIndexPanel.tsx:164 (main :163) */
export function IndexRunErrorMarkup() {
  return (
    <Notice tone="danger" accent className="mt-3">
      <AlertTriangle aria-hidden="true" />
      <NoticeText>The indexer stopped at item 18,402: the embedding provider answered 503 Service Unavailable.</NoticeText>
    </Notice>
  );
}

/** pages/admin/search/SearchIndexPanel.tsx:284 (main :283) */
export function IndexLastErrorMarkup() {
  return (
    <Notice tone="danger" accent className="break-all">
      <NoticeText><span className="font-semibold">Last error: </span>connect ECONNREFUSED 10.0.4.12:6333 (search index unreachable)</NoticeText>
    </Notice>
  );
}

/** pages/flows/EntryPointInputDialog.tsx:136 (main :135) */
export function EntryPointErrorsMarkup() {
  return (
    <Notice role="alert" tone="danger" accent>
      <NoticeText>&quot;Invoice month&quot; is required.</NoticeText>
      <NoticeText>The flow refused to start: the entry point expects a number for &quot;Days overdue&quot;.</NoticeText>
    </Notice>
  );
}

/** pages/flows/FlowLibraryTable.tsx:918 (main :917; parse error, danger) and 924 (main :923; no accepted build yet, warning) */
export function FlowBuildNoticeMarkup({ tone }: { tone: "error" | "warn" }) {
  if (tone === "error") {
    return (
      <Notice tone="danger" accent>
        <AlertTriangle aria-hidden="true" />
        <NoticeText><span className="font-semibold">Parse error:</span> line 14: unknown step &quot;send_mail&quot;; did you mean &quot;send-email&quot;?</NoticeText>
      </Notice>
    );
  }
  return (
    <Notice tone="warning" accent>
      <AlertTriangle aria-hidden="true" />
      <NoticeText>No accepted build yet. Compile and accept the flow before triggers will execute.</NoticeText>
    </Notice>
  );
}

/** components/settings/VaultAccessPanels.tsx:575 (main :575; the review dialog, whose body is text-sm) */
export function ApprovalUnavailableMarkup() {
  return (
    <div className="space-y-4 text-sm">
      <Notice tone="danger" accent role="status">
        <NoticeTitle>Approval is unavailable</NoticeTitle>
        <ul className="mt-1 list-disc space-y-1 pl-5">
          <li>The requester could not be verified against the agent roster.</li>
          <li>The recipient project no longer exists.</li>
        </ul>
      </Notice>
    </div>
  );
}

/** components/settings/VaultSection.tsx:1100 (main :1097; VaultDeleteReferences, the check failed) */
export function VaultCheckFailedMarkup() {
  return (
    <Notice tone="danger" accent>
      <AlertTriangle aria-hidden="true" />
      <NoticeText>We couldn&apos;t check everything that uses this item, so normal deletion is blocked. Force deleting may break integrations or leave stale settings behind.</NoticeText>
    </Notice>
  );
}

/** components/setup/ProviderSetupScreen.tsx:1883 (main :1882; the error phase; the notice at 1249 is the same box with role status) */
export function ProviderSetupErrorMarkup() {
  return (
    <Notice role="alert" tone="danger" accent>
      <NoticeText>The provider refused the key: 401 Unauthorized (invalid x-api-key).</NoticeText>
    </Notice>
  );
}

// ---------------------------------------------------------------------------------------------------------------------
// Inline warnings
// ---------------------------------------------------------------------------------------------------------------------

/** components/AgentVoiceEditor.tsx:317 (main :316) */
export function VoicePlanRefusedMarkup() {
  return (
    <Notice role="status" tone="warning" accent>
      <AlertTriangle aria-hidden="true" />
      <NoticeText>This voice needs the ElevenLabs Creator plan; your account is on Starter, so calls use the default voice.</NoticeText>
    </Notice>
  );
}

/** components/ModelRoutingEditor.tsx:487 (main :488) */
export function NoFailoverMarkup() {
  return (
    <Notice tone="warning" accent role="alert">
      <TriangleAlert aria-hidden="true" />
      <NoticeTitle>This route has no automatic failover.</NoticeTitle>
      <NoticeText>
        If this model reaches a quota or fails, the turn stops. No other model chain is appended automatically; add
        another model here to continue on failure.
      </NoticeText>
    </Notice>
  );
}

/** components/ModelRoutingEditor.tsx:503 (main :505) */
export function NonAgenticMarkup() {
  return (
    <Notice tone="danger" accent>
      <TriangleAlert aria-hidden="true" />
      <NoticeText>
        <span className="font-bold">You have selected a non-agentic LLM</span>, so runs routed here may fail to drive
        tools or multi-step work. {NOT_AGENTIC_INFO}
      </NoticeText>
    </Notice>
  );
}

/** components/settings/RoutingSection.tsx:1262 (main :1261) */
export function ChainBlockedMarkup() {
  return (
    <Notice tone="warning" accent>
      <TriangleAlert aria-hidden="true" />
      <NoticeText>
        <span className="font-semibold">One model in this chain won&apos;t serve</span>
        {" — 1 off (accounts): "}
        <span className="font-mono">openai/gpt-5</span>.
      </NoticeText>
      <NoticeText>
        {"One model is cooling down and should come back on its own: "}
        <span className="font-mono">anthropic/claude-sonnet-4-5</span>.
      </NoticeText>
      <NoticeText className="text-muted-foreground">
        Each entry above says why it is off — unignore it in model information, turn its accounts back on under Settings → Providers, or replace it.
      </NoticeText>
    </Notice>
  );
}

/** components/settings/VaultAccessPanels.tsx:569 (main :569; the review dialog, whose body is text-sm) */
export function BroadRightsMarkup() {
  return (
    <div className="space-y-4 text-sm">
      <Notice tone="warning" accent>
        <AlertTriangle aria-hidden="true" />
        <NoticeText>This request has broad or sensitive rights. Check the recipient and scope carefully.</NoticeText>
      </Notice>
    </div>
  );
}

/** components/setup/SetupForm.tsx:465 (main :464) */
export function WakingUpMarkup() {
  return (
    <Notice tone="warning" accent>
      <AlertTriangle aria-hidden="true" />
      <NoticeText>Your installation is still waking up. You can sign in now and we&rsquo;ll keep trying to connect, it can take up to 10 minutes.</NoticeText>
    </Notice>
  );
}

/** components/engram/EngramSettings.tsx:873 (main :872) */
export function EngramLastFailureMarkup() {
  return (
    <Notice tone="warning" accent>
      <AlertTriangle aria-hidden="true" />
      <NoticeText>
        Last suspicious failure: {formatEngramTime(T)}.{" "}
        Sleep run for studio-notes stopped: the provider answered 429 Too Many Requests.
      </NoticeText>
    </Notice>
  );
}

/** pages/Memories.tsx:855 (main :854; TrashView's purge dialog; RemoveSpaceDialog's "Heads up" at 2022 is the same box) */
export function DeleteHeadsUpMarkup() {
  return (
    <Notice tone="danger" accent>
      <NoticeTitle>About to delete</NoticeTitle>
      <NoticeText className="break-all">
        <code>workspace/.trash/studio-notes-2026-09-30</code>
      </NoticeText>
      <NoticeText>
        1,284 file(s), 48.2 MB.
        <> Originally trashed 30 Sept 2026.</>
      </NoticeText>
    </Notice>
  );
}

/** pages/Memories.tsx:2974 (main :2973; MemoryAccessPanel) */
export function GlobalWriteMarkup() {
  return (
    <Notice tone="danger" accent>
      <NoticeTitle>
        Global write access affects every agent
      </NoticeTitle>
      <NoticeText>
        Only use this for knowledge that every agent is trusted to change.
      </NoticeText>
      <Label className="mt-3 flex min-h-11 cursor-pointer items-center gap-3 text-sm">
        <Checkbox checked={false} onCheckedChange={noop} />
        I understand that every agent can update this Memory Space.
      </Label>
    </Notice>
  );
}

/** components/settings/VaultSection.tsx:1114 (main :1113; VaultDeleteReferences, items still use it) */
export function VaultReferencesMarkup() {
  return (
    <Notice tone="danger" accent>
      <AlertTriangle aria-hidden="true" />
      <NoticeText>
        2 things still use this item and will break. Remove them first, or force delete if that breakage is intentional.
      </NoticeText>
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
    </Notice>
  );
}

// ---------------------------------------------------------------------------------------------------------------------
// Info callouts
// ---------------------------------------------------------------------------------------------------------------------

/** components/connections/OpenLinkLimitsForm.tsx:117 (main :116) */
export function LinkLimitsMarkup() {
  const summary = describeA2aOpenBusinessLimits({ dailyAllowance: 200, turnsPerConversation: null, retentionDays: null } as A2aOpenBusinessCaps);
  return (
    <Notice role="status">
      <NoticeText>
        {summary.on.length > 0 ? `Limits you chose: ${summary.on.join("; ")}.` : "You chose no limits."}
      </NoticeText>
      {summary.off.length > 0 ? <NoticeText className="text-muted-foreground">Off: {summary.off.join("; ")}.</NoticeText> : null}
      <NoticeText className="text-muted-foreground">{A2A_OPEN_GUARDS_BEFORE_OPENING}</NoticeText>
    </Notice>
  );
}

/** components/settings/RoutingSection.tsx:1297 (main :1300; the no-default notice at 1314 is the same box) */
export function RoutingDefaultMarkup() {
  return (
    <Notice tone="info" accent data-routing-default-need="agentic">
      <Info aria-hidden="true" />
      <NoticeText>
        The default picks the agentic model: the best graded model among your connected providers, chosen on every
        call. Now:
        <span className="font-mono font-semibold"> anthropic/claude-sonnet-4-5</span>
      </NoticeText>
      <NoticeText className="text-muted-foreground">
        Add a model below to replace it with an explicit chain.
      </NoticeText>
    </Notice>
  );
}

/** pages/Memories.tsx:2380 (main :2379; SleepEditor, a sleep run in progress) */
export function SleepingMarkup() {
  return (
    <div className={cn(noticeClassName({ tone: "info", accent: true }, false), "flex flex-col gap-3 px-[14px] py-3 mb-5 sm:flex-row sm:items-center")}>
      <div className="flex min-w-0 flex-1 items-start gap-3">
        <Loader2 className="mt-0.5 h-4 w-4 shrink-0 animate-spin text-[hsl(var(--notice-icon))] motion-reduce:animate-none" />
        <div className="min-w-0">
          <NoticeTitle>Sleeping…</NoticeTitle>
          <NoticeText>Reading the inbox, preserving useful detail and organising the Memory Space through Engram.</NoticeText>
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

/** pages/Endpoints.tsx:335 (main :336) */
export function KeysMovedMarkup() {
  return (
    <Notice tone="info" accent>
      <Info aria-hidden="true" />
      <NoticeText>
        The keys apps authenticate with live on{" "}
        <Link to="/admin/api-keys" className="font-medium text-foreground underline underline-offset-2 hover:text-brand-icon">
          API keys
        </Link>
        , under Security. Create one there before connecting an app.
      </NoticeText>
    </Notice>
  );
}

/** components/settings/VaultAccessPanels.tsx:586 (main :586; the review dialog, whose body is text-sm) */
export function ApprovalNoteMarkup() {
  return (
    <div className="space-y-4 text-sm">
      <Notice>
        <NoticeText>
          If approved, this access stays active until an operator removes it. The stated reason is context, not proof of
          identity.
        </NoticeText>
      </Notice>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------------------------
// Accent rows
// ---------------------------------------------------------------------------------------------------------------------

/** components/InstructionsEditor.tsx:161 (main :160) */
export function InstructionsCostMarkup() {
  return (
    <Notice tone="warning" accent>
      <AlertTriangle aria-hidden="true" />
      <NoticeText>Instructions in ALL-AGENTS.md are loaded for every agent on this Player One site, on every turn.</NoticeText>
      <NoticeText className="text-muted-foreground">
        Keep them short: every line adds recurring prompt tokens to every turn in this scope.
      </NoticeText>
    </Notice>
  );
}

/** components/InstructionsEditor.tsx:194 (main :203; pages/AgentDetail.tsx:1982 is the same box with mb-4 and its own second line) */
export function InstructionsCutMarkup() {
  return (
    <Notice
      tone="warning"
      accent
      role="alert"
      data-instruction-cut-warning="true"
    >
      <AlertTriangle aria-hidden="true" />
      <NoticeText>
        ALL-AGENTS.md is 26,410 characters, over the 25,000-character limit for always-on instructions, so characters
        25,001 to 26,410 (1,410 characters) are left out of every prompt until it is shortened.
      </NoticeText>
      <NoticeText className="text-muted-foreground">
        Shorten it so every agent reads all of it. A save over the limit is refused until it fits.
      </NoticeText>
    </Notice>
  );
}

/** pages/AgentDetail.tsx:609 (main :609; with ImportedProfileRefresh's button, drawn as components/agents/ImportedProfileRefresh.tsx draws it) */
export function RemoteAgentMarkup() {
  return (
    <Notice
      tone="info"
      accent
      role="status"
      data-remote-agent-notice="true"
    >
      <NoticeText>{REMOTE_AGENT_CONTROL_REASON}</NoticeText>
      <NoticeEnd>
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
      </NoticeEnd>
    </Notice>
  );
}

/** pages/Memories.tsx:2400 (main :2399; SleepEditor) */
export function SleepFaultMarkup() {
  return (
    <Notice tone="warning" accent className="mb-5">
      <AlertTriangle aria-hidden="true" />
      <NoticeTitle>Automatic sleep needs attention</NoticeTitle>
      <NoticeText>The sleep agent stopped before writing its summary: context window exceeded.</NoticeText>
      <NoticeText>Fix the problem, then queue another pass when the global safety controls allow it. A later verified run clears this warning.</NoticeText>
    </Notice>
  );
}

/** components/mcp/HarnessSetup.tsx:118 (main :118; HarnessConnect, no key held yet) */
export function HarnessNoKeyMarkup() {
  return (
    <Notice tone="warning" accent data-harness-no-key>
      <NoticeText>
        No key yet, so everything below says <code className="font-mono text-foreground">{HARNESS_KEY_PLACEHOLDER}</code>
        . Choose or create one in step 1 and it fills in.
      </NoticeText>
      <NoticeEnd>
        <Button variant="outline" size="sm" className="h-8 text-xs" onClick={noop}>
          <KeyRound aria-hidden="true" />
          Choose a key
        </Button>
      </NoticeEnd>
    </Notice>
  );
}

/** components/mcp/HarnessKeyPicker.tsx:472 (main :472; HeldKey, a key just created, masked) */
export function HeldKeyMarkup() {
  return (
    <Notice
      tone="info"
      accent
      className="space-y-1.5"
      data-harness-key-held="created"
    >
      <div className="flex flex-wrap items-center gap-1">
        <code className="min-w-0 flex-1 truncate rounded bg-muted/60 px-2 py-1.5 font-mono text-xs" aria-label="Claude Code key">
          player_one_sk_3f9a2c71••••••••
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
      <NoticeText className="text-muted-foreground">New key, filled into everything below. Once you leave this page it cannot be shown again.</NoticeText>
    </Notice>
  );
}

/** components/connections/OpenLinksSection.tsx:234 (main :233; PublishSection.tsx:366 is the same box with its title and link only) */
export function FreshLinkMarkup() {
  return (
    <div role="status">
      <Notice tone="info" accent>
        <NoticeTitle>
          The address for Ledger. It is not shown again.
        </NoticeTitle>
        <ShareLink url="https://studio-north.1p.dev/a2a/open/7f3c2a91e04b/card.json" label="Address" className="mt-1.5" />
        <NoticeText className="mt-1.5">
          For whoever builds the client: this address is itself the agent card URL. Give it to an A2A client as the
          card URL, not as a base to add a well-known path to.
        </NoticeText>
      </Notice>
    </div>
  );
}

/** pages/Connections.tsx:197 (main :197; inside the status region at 193) */
export function RequestsWaitingMarkup() {
  return (
    <div role="status">
      <div
        className={cn(
          noticeClassName({ tone: "warning", accent: true }, false),
          "mb-6 flex flex-wrap items-center justify-between gap-2 px-[14px] py-3",
        )}
        data-connections-waiting={1}
      >
        <p>1 request is waiting for you.</p>
        <Button variant="outline" size="sm" className="h-11 shrink-0 text-xs sm:h-8" onClick={noop}>
          Review requests
        </Button>
      </div>
    </div>
  );
}

/** components/connections/IncomingRequestsSection.tsx:179 (main :179; IncomingRequestRow) */
export function IncomingRequestMarkup() {
  const remaining = formatTimeUntil(T + 14 * 60_000, T);
  return (
    <ul className="space-y-2">
      <li className={noticeClassName({ tone: "warning", accent: true })} data-a2a-request="req-1">
        <NoticeTitle>Studio North wants this agent</NoticeTitle>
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
          Approving also lets this installation send later messages in those conversations back to https://studio-north.1p.dev.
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

/** components/settings/VaultAccessPanels.tsx:430 (main :429; AccessRequestsPanel's row; tone at 430, highlight at 433) */
export function AccessRequestMarkup({ effect, highlighted = false }: { effect: "allow" | "deny"; highlighted?: boolean }) {
  return (
    <div className="space-y-2 outline-none">
      <div
        className={cn(
          noticeClassName({ tone: effect === "deny" ? "danger" : "warning", accent: true }, false),
          "flex flex-col gap-3 px-[14px] py-3 sm:flex-row sm:items-center sm:justify-between",
          highlighted && "[--notice-shadow:var(--shadow-raised)]",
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

/** components/settings/VaultAccessPanels.tsx:776 (main :774; CapabilityAccessPanel's request row) */
export function CapabilityRequestMarkup() {
  return (
    <div
      className={cn(
        noticeClassName({ tone: "warning", accent: true }, false),
        "flex flex-wrap items-center justify-between gap-3 px-[14px] py-3",
      )}
    >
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

/** components/engram/EngramSettings.tsx:486 (main :487; SafetyControls, a Memory Space paused on its own) */
export function PausedSpaceMarkup() {
  return (
    <ul aria-label="Paused Memory Spaces" className="mt-3 space-y-2">
      <li
        className={cn(
          noticeClassName({ tone: "warning", accent: true }, false),
          "flex flex-wrap items-center justify-between gap-3 px-[14px] py-3",
        )}
      >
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

/** pages/backups/ExportNotes.tsx:154 (main :152; the box variant; the warning tone when items were left out, info when files were only flagged) */
export function ExportNotesMarkup({ skipped }: { skipped: boolean }) {
  return (
    <Collapsible
      open={false}
      className={cn(
        noticeClassName({ tone: skipped ? "warning" : "info", accent: true }, false),
        "px-[14px] py-3",
      )}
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

/** pages/backups/restore/DropZone.tsx:172 (main :171; a rejected file and a missing part) */
export function DropZoneNoticeMarkup() {
  return (
    <Notice tone="warning" accent className="space-y-2">
      <p>
        <span className="font-medium">holiday-photos.zip</span> isn&apos;t part of a Player One backup.
      </p>
      <p>
        Still needed: <span className="font-medium">part 3</span>. Drop it here to carry on.
      </p>
    </Notice>
  );
}

/** pages/backups/restore/RestoreTab.tsx:193 (main :189; RestoreNotice: the danger tone for error, warning for warn, info for info) */
export function RestoreNoticeMarkup({ tone }: { tone: "error" | "warn" | "info" }) {
  const title = tone === "error" ? "This backup won't fit on this instance" : tone === "warn" ? "Not encrypted" : "Player One is restarting";
  let children: ReactNode;
  if (tone === "error") {
    children = (
      <>
        <p className="text-muted-foreground">
          It needs about 12.4 GB; this instance has 8.1 GB free. Free up space, or ask your provider for more storage, then try again.
        </p>
        <Button type="button" variant="ghost" size="sm" className="h-8" onClick={noop}>
          <RotateCcw className="h-4 w-4" aria-hidden="true" />
          Start over
        </Button>
      </>
    );
  } else if (tone === "warn") {
    children = <p className="text-muted-foreground">{UNENCRYPTED_BACKUP_WORDS}</p>;
  } else {
    children = (
      <p className="flex items-center gap-2 text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
        Player One restarts once so the restored plugins and hooks load. This page reconnects by itself.
      </p>
    );
  }
  return (
    <Notice tone={tone === "error" ? "danger" : tone === "warn" ? "warning" : "info"} accent className="space-y-2">
      <NoticeTitle>{title}</NoticeTitle>
      <div className="space-y-2">{children}</div>
    </Notice>
  );
}

/** pages/backups/restore/RestoreTab.tsx:593 (main :596; HoldPanel) */
export function HoldPanelMarkup() {
  return (
    <Notice tone="warning" accent className="gap-y-3">
      <AlertTriangle aria-hidden="true" />
      <NoticeTitle>
        5 items are switched off until you go live
      </NoticeTitle>
      <ul className="space-y-1 text-sm" aria-label="Switched off until Go live">
        <li>2 channel accounts: telegram (default), discord (studio)</li>
        <li>3 scheduled tasks: Morning brief, Weekly report, Invoice reminders</li>
      </ul>
      <NoticeText>
        Stop the old instance first, then press Go live. Two instances on one Telegram bot, Discord bot, WhatsApp session or mailbox fight over it, and a shared sign-in stops working on whichever refreshes second.
      </NoticeText>
      <NoticeText>{GO_LIVE_RESTART_WORDS}</NoticeText>
      <Button type="button" className="justify-self-start" onClick={noop}>
        Go live
      </Button>
    </Notice>
  );
}

// ---------------------------------------------------------------------------------------------------------------------
// The Alert primitive, as each site passes it
// ---------------------------------------------------------------------------------------------------------------------

/** components/fold/FoldUnindexedStrip.tsx:151 (main :151; closed, with a Retry) */
export function FoldUnindexedMarkup() {
  return (
    <Alert tone="warning" accent className={cn("text-left")} data-testid="fold-unindexed-strip">
      <FileWarning aria-hidden="true" />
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

/** pages/Fold.tsx:720 (main :720; components/fold/FoldRuntimeUi.tsx:397 passes the same props with an AlertTriangle and the error) */
export function FoldNotConnectedAlert() {
  return (
    <Alert variant="destructive">
      <AlertCircle aria-hidden="true" />
      <AlertDescription>
        Fold is not connected. Ask your administrator to connect it.
      </AlertDescription>
    </Alert>
  );
}

/** pages/Fold.tsx:728 (main :728; the "Project unavailable." Alert at 734 is the same box, neutral with no bar) */
export function FoldRefreshAlert() {
  return (
    <Alert tone="warning" accent>
      <AlertCircle aria-hidden="true" />
      <AlertDescription>Could not refresh. Showing the last available information.</AlertDescription>
    </Alert>
  );
}

/** pages/projects/FoldSourcesPanel.tsx:255 (main :255) */
export function FoldSourcesErrorAlert() {
  return (
    <Alert variant="destructive">
      <AlertCircle aria-hidden="true" />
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

/** pages/projects/FoldSourcesPanel.tsx:698 (main :698; FoldSourceEditor) */
export function FoldSourceNotSavedAlert() {
  return (
    <Alert variant="destructive">
      <AlertCircle aria-hidden="true" />
      <AlertTitle>Fold source not saved</AlertTitle>
      <AlertDescription>Fold refused the source: the folder workspace/design-assets does not exist.</AlertDescription>
    </Alert>
  );
}

/** pages/projects/ProjectContextPanel.tsx:822 (main :822; BulkResultSummary; the danger tone when something failed, success otherwise) */
export function BulkResultAlert({ failed }: { failed: boolean }) {
  return (
    <Alert variant={failed ? "destructive" : "default"} tone={failed ? "danger" : "success"} accent>
      {failed ? <AlertCircle aria-hidden="true" /> : <Check aria-hidden="true" />}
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

/** components/settings/DevelopmentTestingSection.tsx:255 (main :255) */
export function DiskTestAlert() {
  return (
    <Alert id="disk-test-warning" tone="warning" accent>
      <AlertTriangle aria-hidden="true" />
      <AlertTitle>High-impact test</AlertTitle>
      <AlertDescription>
        Values at or below 1% exercise the real stop behaviour: active non-main agent work stops and new non-main work stays blocked until recovery. One main agent remains available.
      </AlertDescription>
    </Alert>
  );
}

/** components/assistant-ui/thread/Thread.tsx:194 (main :194; EntryNavigationNotice, the message is gone) */
export function EntryNavigationMarkup() {
  return (
    <div className="mx-auto w-full max-w-[720px] px-4 pt-3">
      <Alert>
        <AlertCircle aria-hidden="true" />
        <AlertTitle>Message unavailable</AlertTitle>
        <AlertDescription>This message is no longer present in the chat.</AlertDescription>
      </Alert>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------------------------
// Other notices
// ---------------------------------------------------------------------------------------------------------------------

/**
 * components/Layout.tsx:1147 (main :1156; issue), 1170 (main :1183; cooldown) and 1198 (main :1215; usage). Framed at
 * a narrow width, as the provider popover shows it.
 */
export function ProviderAlertNoticeMarkup({ kind }: { kind: "issue" | "cooldown" | "usage" }) {
  let notice: ReactNode;
  if (kind === "issue") {
    notice = (
      <Notice tone="danger" accent className="h-full content-start">
        <X aria-hidden="true" />
        <NoticeTitle>Signed out</NoticeTitle>
        <NoticeText>This account&apos;s sign-in has expired. Reconnect it under Settings → Providers.</NoticeText>
        <NoticeText className="mt-0.5 break-words opacity-80">invalid_grant: refresh token revoked (HTTP 401)</NoticeText>
      </Notice>
    );
  } else if (kind === "cooldown") {
    notice = (
      <Notice tone="warning" accent className="h-full content-start">
        <Snowflake aria-hidden="true" />
        <NoticeText>Paused, over its usage limit.</NoticeText>
        <NoticeText>
          Back in{" "}
          <span className="font-semibold tabular-nums">2h 14m</span>
        </NoticeText>
        <button
          type="button"
          onClick={noop}
          className="mt-1.5 inline-flex items-center justify-self-start rounded-md border border-border px-2 py-0.5 text-xs font-medium transition-colors hover:bg-muted"
        >
          Clear cooldown
        </button>
      </Notice>
    );
  } else {
    notice = (
      <Notice tone="warning" accent className="h-full content-start">
        <Activity aria-hidden="true" />
        <NoticeTitle>Usage alert</NoticeTitle>
        <NoticeText>Provider usage is at 85% or above.</NoticeText>
      </Notice>
    );
  }
  return (
    <div className="max-w-sm">
      <div className="min-w-0 flex-[1_1_10rem] self-center p-2">{notice}</div>
    </div>
  );
}

/** pages/Devices.tsx:527 (main :526; two requests: a new machine, and a reinstall on a known one) */
export function PendingDevicesMarkup() {
  return (
    <Notice tone="warning" accent className="space-y-3">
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
    </Notice>
  );
}

/** components/settings/VaultSection.tsx:880 (main :879; the Items tab) */
export function VaultRequestsWaitingMarkup() {
  return (
    <Notice tone="warning" accent>
      <AlertTriangle aria-hidden="true" />
      <NoticeText>2 sharing requests waiting for a decision.</NoticeText>
      <NoticeEnd>
        <button type="button" className="font-medium underline underline-offset-2" onClick={noop}>
          Review
        </button>
      </NoticeEnd>
    </Notice>
  );
}

/** pages/AgentDetail.tsx:804 (main :798) */
export function DangerZoneMarkup() {
  return (
    <Notice tone="danger" accent>
      <AlertTriangle aria-hidden="true" />
      <NoticeTitle><h3>Danger zone</h3></NoticeTitle>
      <NoticeText>
        Permanently delete this agent, its workspaces, sessions, Fold project, and connected cloud storage. This action cannot be undone.
      </NoticeText>
      <div className="mt-3">
        <button
          type="button"
          onClick={noop}
          className="inline-flex items-center gap-2 px-5 py-2 rounded-full border border-destructive text-destructive text-sm font-semibold hover:bg-destructive hover:text-destructive-foreground transition-colors"
        >
          <Trash2 className="w-3.5 h-3.5" />
          Delete this agent
        </button>
      </div>
    </Notice>
  );
}

/** pages/projects/ProjectDashboard.tsx:1426 (main :1425; ProjectAdvanced: the card and its notice; the delete form below is left out) */
export function DeleteProjectMarkup() {
  return (
    <Card className="overflow-hidden border-destructive/30">
      <Notice tone="danger" accent className="mx-5 mt-5">
        <AlertTriangle aria-hidden="true" />
        <h2 className="notice-title">Delete project</h2>
        <NoticeText>
          Deletion is handled as a logged assistant workflow so every item can be inspected before anything changes.
        </NoticeText>
      </Notice>
    </Card>
  );
}

/** pages/Alerts.tsx:414 (main :412; "Waiting for you", with one PendingRow as Alerts.tsx:775 draws it) */
export function AlertsWaitingMarkup() {
  return (
    <Notice tone="warning" accent>
      <div className="flex items-center gap-2 mb-4">
        <Inbox className="w-4 h-4 text-[hsl(var(--notice-icon))]" />
        <h2 className="text-sm font-bold text-foreground">Waiting for you</h2>
        <span className="text-xs text-muted-foreground">1 pending</span>
      </div>
      <div className="space-y-4">
        <div className={cn(noticeClassName({}, false), "px-[14px] py-3")}>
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
    </Notice>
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

/** components/settings/VaultSection.tsx:1108 (main :1107; VaultDeleteReferences, nothing uses the item) */
export function VaultNoReferencesMarkup() {
  return (
    <Notice>
      <NoticeText>Nothing is using this item.</NoticeText>
    </Notice>
  );
}

/** components/InstructionsEditor.tsx:226 (main :236) */
export function InstructionsEmptyMarkup() {
  return (
    <Notice className="text-center">
      <NoticeText>No instructions yet. Saving here creates the file.</NoticeText>
    </Notice>
  );
}
