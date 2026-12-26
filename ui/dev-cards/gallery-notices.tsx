/**
 * The notices gallery (lane ui-notices, ruling 65): every notice, warning, error and status widget in the chat thread
 * and around the site, drawn by its real component where one exists, so the same page shoots the "before" on main
 * and the "after" on the lane. A widget that is only markup inside a page (an error line in a settings panel) is
 * drawn as that page draws it, labelled with the file and line, and moves with the page. Nothing here ships; it sits
 * outside the app's entry graph and is served by `vite` from `ui/` at `/dev-cards/gallery-notices.html`.
 *
 * `?only=<id,id>` draws only those cases, `?skip=<id,id>` leaves them out (the modal and the toasters overlay the page,
 * so the shooter takes them on their own), `?theme=dark`. The inventory is private-repo/1p/plans/ui-cards/; the
 * shooter is gallery-notices.shoot.mjs.
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode, useEffect, useRef, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import "../src/index.css";
import { SystemNoticeCard, parseSystemEventCard } from "../src/components/assistant-ui/thread/cards";
import { TelephonyCallsContext } from "../src/components/assistant-ui/thread/contexts";
import { ChatHistoryOmissionNotice } from "../src/components/chat/ChatHistoryOmissionNotice";
import { JobCancelledCard } from "../src/components/chat/JobCancelledCard";
import { JobNeedsInputCard } from "../src/components/chat/JobNeedsInputCard";
import { TaskEventCard } from "../src/components/chat/TaskEventCard";
import { WorkerRuntimeNoticeCard } from "../src/components/chat/WorkerRuntimeNoticeCard";
import { ApiKeyExposureWarningDialog } from "../src/components/chat/ApiKeyExposureWarning";
import { ExternalAudienceNotice } from "../src/components/chat/ExternalAudienceNotice";
import { ToastCard, Toaster as SonnerToaster, toast as sonnerToast } from "../src/components/ui/sonner";
import { Toaster as RadixToaster } from "../src/components/ui/toaster";
import { toast as radixToast } from "../src/components/ui/use-toast";
import { indexTelephonyCalls } from "../src/lib/telephony-calls";
import { FailedAttemptNotice, SegmentErrorNotice } from "../src/components/assistant-ui/thread/AssistantMessage";
import { SubagentErrorNotice } from "../src/components/chat/SubagentInline";
import { SITE_CASES } from "./gallery-notices.site";
import type { NoticeCase } from "./gallery-notices.types";
import { GatewayContext } from "../src/gateway/store";
import type { GatewayClient } from "../src/gateway/client";

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
const only = params.get("only")?.split(",").filter(Boolean);
const skip = params.get("skip")?.split(",").filter(Boolean) ?? [];
document.documentElement.classList.toggle("dark", theme === "dark");
document.body.classList.add("bg-background", "text-foreground");

const sys = (type: string, severity: "info" | "warn" | "error", data?: Record<string, unknown>) => ({ type, severity, data });
/** Answers every resolve as the runtime answers a card whose billing changed since it was asked (A-1201). */
const STALE_GATEWAY = {
  status: "connected",
  error: null,
  onStatus: () => () => {},
  on: () => () => {},
  request: async () => ({
    ok: false,
    error: {
      message: "Nothing was changed: CLIProxyAPI's billing changed since this was asked. Ask again.",
      details: { reason: "terms_changed", what: "billing" },
    },
  }),
} as unknown as GatewayClient;

const notice = (type: string, severity: "info" | "warn" | "error", text: string, data?: Record<string, unknown>) => (
  <SystemNoticeCard system={sys(type, severity, data)} text={text} />
);

// An interrupted response as its row arrives: the text is the model's, the line is drawn from the marker beside it.
const ABORT_CLOSER_TEXT =
  "[Response interrupted at 2:03:22pm 11/Nov/2026 UTC: the gateway restarted before the previous run replied. The user message above may not have been acted on. Check whether its request was completed, and finish anything still outstanding.]";
const ABORT_OLD_CLOSER_TEXT =
  "[Response interrupted: the previous run ended before a reply was produced (for example, the gateway restarted). The user message above may not have been acted on -- check whether its request was completed and finish anything still outstanding.]";
const ABORT_CUT_OFF_AT = new Date(2026, 10, 11, 14, 3, 22).getTime();
const ABORT_ROW_AT = new Date(2026, 10, 11, 14, 10, 0);
const abortNotice = (text: string, system: { rollupKey?: string; data?: Record<string, unknown> }) => (
  <SystemNoticeCard system={{ type: "abort", severity: "warn", ...system }} text={text} createdAt={ABORT_ROW_AT} />
);

const PHONE_START = {
  source: "conversation-mode",
  surface: "voice",
  instanceId: "inst-1",
  mode: "live-voice",
  enabled: true,
  event: "call-started",
  transport: "telephony",
  callId: "call-1",
  lineId: "line-main",
  direction: "inbound",
  from: "+44 7700 900123",
  to: "+44 20 7946 0000",
  provider: "vapi",
};
const PHONE_END = { ...PHONE_START, enabled: false, event: "call-ended" };
const T0 = Date.parse("2026-09-03T10:00:00.000Z");
const phoneIndex = indexTelephonyCalls([
  { role: "user", content: "", timestamp: T0, system: { type: "mode-change", severity: "info", data: PHONE_START } },
  { role: "user", content: "", timestamp: T0 + 272_000, system: { type: "mode-change", severity: "info", data: PHONE_END } },
] as never);

const IN_AN_HOUR = Date.now() + 3_600_000;

/** A card drawn with its Details open, so a shot shows what is in them. Pressed once: StrictMode runs the effect twice. */
const DetailsOpen = ({ children }: { children: ReactNode }) => {
  const box = useRef<HTMLDivElement>(null);
  const pressed = useRef(false);
  useEffect(() => {
    if (pressed.current) return;
    pressed.current = true;
    [...(box.current?.querySelectorAll("button") ?? [])].find((button) => button.textContent === "Details")?.click();
  }, []);
  return <div ref={box}>{children}</div>;
};

/** A sandboxed agent's failure, its accounts (made up) shown by an id: in the message, or only in Details. */
const accountIdsFailure = (accountIdsShown: "message" | "details") => {
  const inMessage = accountIdsShown === "message";
  const title = inMessage ? "Usage limit reached for anthropic/claude-opus-5" : "Claude usage limit reached";
  const message = inMessage
    ? "anthropic/claude-opus-5 on Claude (anthropic:acct-1a2b3c4d5e) hit its usage limit. Other models on Claude can still serve — pick another model, or wait for it to reset."
    : "Wait for Claude to reset, or switch to another connected provider.";
  const error = inMessage
    ? "Provider anthropic is in cooldown: claude-opus-5 on your Claude account (anthropic:acct-1a2b3c4d5e) hit its usage limit."
    : "Provider anthropic is in cooldown: All 2 Claude accounts (anthropic:acct-1a2b3c4d5e, anthropic:acct-9f8e7d6c5b) hit their usage limits.";
  return notice("rate-limit", "warn", `⚠️ ${title}. ${message}`, {
    modelFailure: {
      reason: "rate_limit",
      provider: "anthropic",
      title,
      message,
      action: { label: "Review model routing", path: "/admin/models" },
      accountIdsShown,
      attempts: [{ provider: "anthropic", model: "claude-opus-5", error, reason: "rate_limit" }],
      availableProviders: [],
      why: "Nothing could serve this turn.",
      errors: [{ ref: "anthropic/claude-opus-5", reason: "rate_limit", text: "anthropic/claude-opus-5: rate-limited", cause: true }],
      trace: [{ ref: "anthropic/claude-opus-5", outcome: "skipped", reason: "rate_limit" }],
    },
  });
};

/** The thread's notices: system entries drawn by SystemNoticeCard, the event badges, the run-failure pane. */
const THREAD_CASES: NoticeCase[] = [
  // Notices drawn by SystemNoticeStrip (cards.tsx)
  { id: "mcp-notice", group: "Thread notices", where: "SystemNoticeStrip, cards.tsx:1587 (operator-request)", thread: true, node: notice("operator-request", "info", "", { uiMessage: "Notice from Claude Code (MCP)" }) },
  { id: "timer-callback", group: "Thread notices", where: "SystemNoticeStrip, cards.tsx:2216 (timer-callback)", thread: true, node: notice("timer-callback", "info", "", { uiMessage: "Scheduled callback: check the deploy", setBy: "person" }) },
  { id: "chat-joined", group: "Thread notices", where: "SystemNoticeStrip, cards.tsx:2187 (a2a chat joined)", thread: true, node: notice("a2a-chat-joined", "info", "Sam from Studio North joined this chat with an invite.") },
  { id: "browser-handback", group: "Thread notices", where: "SystemNoticeStrip, cards.tsx:2223 (browser-handback)", thread: true, node: notice("browser-handback", "info", "The login page is signed in; the agent can carry on.") },
  { id: "gateway-restart", group: "Thread notices", where: "SystemNoticeStrip, cards.tsx:2254 (gateway-restart)", thread: true, node: notice("gateway-restart", "warn", "", {}) },
  { id: "disk-safeguard", group: "Thread notices", where: "SystemNoticeStrip, cards.tsx:2063 (disk-safeguard)", thread: true, node: notice("disk-safeguard", "warn", "") },
  { id: "job-stopped", group: "Thread notices", where: "SystemNoticeStrip, cards.tsx:2098 (job-cancelled-stop)", thread: true, node: notice("job-cancelled-stop", "warn", "", { jobTitle: "Quarterly report", reason: "The operator cancelled it" }) },
  { id: "session-input-failed", group: "Thread notices", where: "SystemNoticeStrip, cards.tsx:2194 (session-input-failed)", thread: true, node: notice("session-input-failed", "warn", "The project's instructions changed while this chat was busy; they apply from the next turn.") },
  { id: "scheduled-task", group: "Thread notices", where: "ScheduledTaskAlertCard, cards.tsx:1800", thread: true, node: notice("scheduled-task-alert", "warn", "", { jobName: "Morning brief", outcome: "timed-out", timeoutSeconds: 600, failureCount: 3 }) },
  { id: "model-fallback", group: "Thread notices", where: "ModelFallbackNoticeCard, cards.tsx:1947 (Player One Routing)", thread: true, node: notice("model-fallback", "warn", "Attempting model fallback from anthropic/claude-a to openai/gpt-b (Provider unavailable (HTTP 503)).") },
  { id: "model-refused", group: "Thread notices", where: "SystemNoticeStrip, cards.tsx:2280 (model-refused)", thread: true, node: notice("model-refused", "warn", "The chosen model is not available on this account, so the chat stayed on GPT-5.") },
  // Their own components in cards.tsx and components/chat
  { id: "speak-back-on", group: "Thread notices", where: "ModeChangeNoticeCard, cards.tsx:1667", thread: true, node: notice("mode-change", "info", "Speak back is on: replies in this chat will include audio.", { source: "conversation-mode", mode: "speak-back", enabled: true }) },
  { id: "speak-back-off", group: "Thread notices", where: "ModeChangeNoticeCard, cards.tsx:1667", thread: true, node: notice("mode-change", "info", "Speak back is off: replies are text only.", { source: "conversation-mode", mode: "speak-back", enabled: false }) },
  { id: "live-voice-on", group: "Thread notices", where: "ModeChangeNoticeCard, cards.tsx:1667", thread: true, node: notice("mode-change", "info", "Live call started: replies on this session are now spoken aloud.", { source: "conversation-mode", mode: "live-voice", enabled: true }) },
  { id: "phone-started", group: "Thread notices", where: "TelephoneCallStartedCard, TelephoneCallCard.tsx:147", thread: true, node: notice("mode-change", "info", "Telephone call started.", PHONE_START) },
  {
    id: "phone-ended",
    group: "Thread notices",
    where: "TelephoneCallEndedCard, TelephoneCallCard.tsx:173",
    thread: true,
    node: (
      <TelephonyCallsContext.Provider value={{ sessionKey: "agent:main:phone-1", index: phoneIndex }}>
        {notice("mode-change", "info", "Telephone call ended.", PHONE_END)}
      </TelephonyCallsContext.Provider>
    ),
  },
  { id: "tool-guard", group: "Thread notices", where: "GuardedNoticeCard, cards.tsx:1710", thread: true, node: notice("tool-guard", "info", "The same command failed five times in a row, so the run was stopped before it spent more.", { toolName: "exec" }) },
  { id: "onboarding", group: "Thread notices", where: "OnboardingKickoffCard, cards.tsx:1735", thread: true, node: notice("onboarding-kickoff", "info", "") },
  { id: "audio-transcript", group: "Thread notices", where: "AudioTranscriptReadyCard, cards.tsx:1745", thread: true, node: notice("audio-transcript-ready", "info", "", { path: "workspace/audio/2026-10-08-standup.txt", bytes: 48_211, audioCount: 2 }) },
  { id: "connection-connected", group: "Thread notices", where: "ConnectionStatusCard, cards.tsx:1847", thread: true, node: notice("connection-status", "info", "Google Calendar connected", { provider: "Google Calendar", status: "connected" }) },
  { id: "connection-waiting", group: "Thread notices", where: "ConnectionStatusCard, cards.tsx:1847", thread: true, node: notice("connection-status", "info", "Waiting for you to approve access in the Slack window.", { provider: "Slack", status: "pending" }) },
  { id: "connection-failed", group: "Thread notices", where: "ConnectionStatusCard, cards.tsx:1847", thread: true, node: notice("connection-status", "warn", "The sign-in window was closed before access was granted.", { provider: "GitHub", status: "denied" }) },
  { id: "message-not-sent", group: "Thread notices", where: "InlineUserTurnRejectedCard, cards.tsx:1901", thread: true, node: notice("inline-user-turn-rejected", "warn", "", { attemptedBytes: 412_345, limitBytes: 262_144 }) },
  { id: "a2a-pair-requested", group: "Thread notices", where: "A2aPairCard, A2aPairCard.tsx:88", thread: true, node: notice("a2a-pair-requested", "info", "Studio North asked to connect with this installation.", { requestId: "req-1" }) },
  { id: "a2a-pair-approved", group: "Thread notices", where: "A2aPairCard, A2aPairCard.tsx:88", thread: true, node: notice("a2a-pair-approved", "info", "You can now message Studio North's agents.", { grantId: "grant-1" }) },
  { id: "a2a-pair-revoked", group: "Thread notices", where: "A2aPairCard, A2aPairCard.tsx:88", thread: true, node: notice("a2a-pair-revoked", "info", "Studio North disconnected.", { grantId: "grant-1" }) },
  {
    id: "vault-approval",
    group: "Thread notices",
    where: "VaultApprovalNoticeCard, cards.tsx:1053",
    thread: true,
    node: notice("vault-approval", "info", "", {
      event: "requested",
      requestId: "va-1",
      itemName: "Stripe live key",
      itemKind: "api-key",
      requesterId: "billing",
      recipientId: "billing",
      actions: ["read"],
      reason: "Reconcile last month's payouts",
      reviewPath: "/admin/vault",
      expiresAtMs: IN_AN_HOUR,
    }),
  },
  {
    id: "exec-approval",
    group: "Thread notices",
    where: "ExecApprovalCard, ExecApprovalCard.tsx:207",
    thread: true,
    node: notice("exec-approval", "info", "Internal approval instructions", {
      source: "exec-approval",
      approvalId: "ap-1",
      agentId: "nova",
      event: "requested",
      command: "python3 scripts/report.py --month 9",
      security: "allowlist",
      resolvedPath: "/usr/bin/python3",
      programs: ["python3"],
    }),
  },
  {
    id: "permission-request",
    group: "Thread notices",
    where: "PermissionRequestNoticeCard, PermissionRequestCard.tsx:331",
    thread: true,
    node: notice("permission-request", "info", "Nova asks to let Helper use Everything.", {
      source: "permission-request",
      requestId: "req-1",
      requesterId: "main",
      requesterName: "Nova",
      targetId: "helper",
      targetName: "Helper",
      question: "Nova asks to let Helper use Everything",
      asked: "let Helper use Everything",
      change: { kind: "mode", mode: "everything" },
      reason: "Helper builds the site and keeps being asked about npm",
    }),
  },
  {
    // A-1201: a use_for card raised before its account's billing changed. Press Allow: the stub answers as the runtime
    // does for a stale card, and the card drops Allow and says why where the buttons were.
    id: "permission-request-account-place-stale",
    group: "Thread notices",
    where: "PermissionRequestNoticeCard, PermissionRequestCard.tsx (account-place: Allow refused as stale)",
    thread: true,
    node: (
      <GatewayContext.Provider value={STALE_GATEWAY}>
        {notice("permission-request", "info", "Nova asks to use CLIProxyAPI for Chat and Making images.", {
          source: "permission-request",
          requestId: "req-stale",
          requesterId: "main",
          requesterName: "Nova",
          targetId: "main",
          targetName: "Nova",
          question: "Nova asks to use CLIProxyAPI for Chat and Making images",
          asked: "use CLIProxyAPI for Chat and Making images",
          change: {
            kind: "account-place",
            provider: "cliproxy",
            label: "CLIProxyAPI",
            routingKind: "chat",
            routingKinds: ["chat", "image-generation"],
            phrase: "pay_per_use",
            costs: [],
            stayOff: [],
          },
          reason: "Finishing the setup of CLIProxyAPI, as you asked.",
        })}
      </GatewayContext.Provider>
    ),
  },
  {
    id: "permission-request-account-billing",
    group: "Thread notices",
    where: "PermissionRequestNoticeCard, PermissionRequestCard.tsx (account-billing: an agent asks for Flat rate)",
    thread: true,
    node: notice("permission-request", "info", "Nova asks to set how CLIProxyAPI bills from Pay per use to Flat rate.", {
      source: "permission-request",
      requestId: "req-2",
      requesterId: "main",
      requesterName: "Nova",
      targetId: "main",
      targetName: "Nova",
      question:
        "Nova asks to set how CLIProxyAPI bills from Pay per use to Flat rate. That stops it counting as able to bill: no approval cards or billing holds for it, and its recorded cost reads zero. It switches no use on or off",
      asked: "set how CLIProxyAPI bills from Pay per use to Flat rate",
      change: {
        kind: "account-billing",
        profileId: "cliproxy:default",
        provider: "cliproxy",
        label: "CLIProxyAPI",
        mode: "flat_rate",
        before: "pay_per_use",
        digest: "c".repeat(64),
      },
      reason: "The router serves only your own subscriptions (Claude Code, Codex Plus), so it should read In your plan.",
    }),
  },
  {
    id: "permission-request-account-billing-model",
    group: "Thread notices",
    where: "PermissionRequestNoticeCard, PermissionRequestCard.tsx (account-billing: one model on Free)",
    thread: true,
    node: notice("permission-request", "info", "Nova asks to set how qwen3-coder:free on Team Router bills from Pay per use to Free.", {
      source: "permission-request",
      requestId: "req-3",
      requesterId: "main",
      requesterName: "Nova",
      targetId: "main",
      targetName: "Nova",
      question:
        "Nova asks to set how qwen3-coder:free on Team Router bills from Pay per use to Free. That stops it counting as able to bill: no approval cards or billing holds for it, and its recorded cost reads zero. It switches no use on or off",
      asked: "set how qwen3-coder:free on Team Router bills from Pay per use to Free",
      change: {
        kind: "account-billing",
        profileId: "openrouter:default",
        provider: "openrouter",
        label: "Team Router",
        mode: "free",
        modelId: "qwen3-coder:free",
        before: "pay_per_use",
        digest: "d".repeat(64),
      },
      reason: "OpenRouter lists this model as free.",
    }),
  },
  // The event badges and status cards (cards.tsx, components/chat)
  { id: "response-interrupted", group: "Thread status", where: "AbortNoticeBadge, cards.tsx:386 (the runtime restarted, time recorded)", thread: true, node: abortNotice(ABORT_CLOSER_TEXT, { rollupKey: "interrupted-turn", data: { reason: "gateway_restart", interruptedAt: ABORT_CUT_OFF_AT } }) },
  { id: "response-interrupted-noticed", group: "Thread status", where: "AbortNoticeBadge, cards.tsx:386 (no cause or time recorded)", thread: true, node: abortNotice(ABORT_CLOSER_TEXT, { rollupKey: "interrupted-turn", data: { reason: "run_ended" } }) },
  { id: "response-interrupted-stored", group: "Thread status", where: "AbortNoticeBadge, cards.tsx:386 (a row an older build stored)", thread: true, node: abortNotice(ABORT_OLD_CLOSER_TEXT, { rollupKey: "interrupted-turn" }) },
  { id: "response-stopped", group: "Thread status", where: "AbortNoticeBadge, cards.tsx:386 (Stop)", thread: true, node: abortNotice("[Response interrupted by user]", { data: { reason: "user_stop", interruptedAt: ABORT_CUT_OFF_AT } }) },
  { id: "response-timed-out", group: "Thread status", where: "AbortNoticeBadge, cards.tsx:386 (another abort reason)", thread: true, node: abortNotice("[Response interrupted: The response timed out.]", { data: { reason: "request_timeout", interruptedAt: ABORT_CUT_OFF_AT } }) },
  { id: "response-interrupted-text", group: "Thread status", where: "AbortNoticeBadge, cards.tsx:386 (text alone, no marker)", thread: true, node: parseSystemEventCard("[Response interrupted by user]") },
  { id: "sentry-ok", group: "Thread status", where: "SentryOkBadge, cards.tsx:351", thread: true, node: parseSystemEventCard("SENTRY_OK") },
  { id: "sentry-check", group: "Thread status", where: "SentryCheckBadge, cards.tsx:358", thread: true, node: parseSystemEventCard("Read SENTRY.md if it exists and follow it.") },
  { id: "async-command", group: "Thread status", where: "AsyncCommandCard, cards.tsx:375", thread: true, node: parseSystemEventCard("An async command you ran earlier has completed.") },
  { id: "reminder", group: "Thread status", where: "ScheduledReminderCard, cards.tsx:365", thread: true, node: parseSystemEventCard("System: [2026-10-08 09:00] A scheduled reminder has been triggered. The reminder content is:\n\nCall the venue about the Friday booking.\n\nHandle this reminder now.") },
  { id: "system-event", group: "Thread status", where: "SystemEventCard, cards.tsx:399", thread: true, node: parseSystemEventCard("System: [2026-10-08 09:00] Slack reaction added: :white_check_mark: on the release thread") },
  { id: "job-complete", group: "Thread status", where: "JobTerminalCard, cards.tsx:424", thread: true, node: parseSystemEventCard("[job-completion] **Job complete: Quarterly report** The report is in workspace/reports/q3.md.") },
  { id: "cron", group: "Thread status", where: "CronTriggerCard, cards.tsx:466", thread: true, node: parseSystemEventCard("[cron:0f3e2a1b Morning brief] Summarise the overnight email and the calendar for today.") },
  { id: "job-cancelled-pill", group: "Thread status", where: "JobCancelledCard, JobCancelledCard.tsx:16", thread: true, node: <JobCancelledCard jobId="job-1" actor="Felix" reason="Not needed this week" /> },
  { id: "task-failed-pill", group: "Thread status", where: "TaskEventCard, TaskEventCard.tsx:64", thread: true, node: <TaskEventCard type="failed" taskId="task-1" jobId="job-1" taskTitle="Draft the venue email" reason="The mailbox refused the login" /> },
  { id: "task-done-pill", group: "Thread status", where: "TaskEventCard, TaskEventCard.tsx:64", thread: true, node: <TaskEventCard type="completed" taskId="task-2" jobId="job-1" taskTitle="Book the venue" /> },
  { id: "job-needs-input", group: "Thread status", where: "JobNeedsInputCard, JobNeedsInputCard.tsx:47", thread: true, node: <JobNeedsInputCard jobId="job-1" body="Which of the two venues should I book: **Casa Ellul** or **The Embassy**?" /> },
  { id: "worker-cancelled", group: "Thread status", where: "WorkerTaskCard via WorkerRuntimeNoticeCard, WorkerTaskCard.tsx:70", thread: true, node: <WorkerRuntimeNoticeCard notice={{ kind: "cancelled", reason: "The job was cancelled by the operator" }} /> },
  // Errors in the thread
  { id: "error-provider", group: "Thread errors", where: "ErrorBubbleCard, cards.tsx:701 (api-error, provider side)", thread: true, node: notice("api-error", "error", "Provider unavailable (HTTP 503): the upstream service is overloaded.", { model: "anthropic/claude-sonnet-4-5" }) },
  { id: "error-run-incomplete", group: "Thread errors", where: "ErrorBubbleCard, cards.tsx:701 (run-incomplete)", thread: true, node: notice("run-incomplete", "error", "The run stopped before the reply was finished.") },
  { id: "error-rate-limit", group: "Thread errors", where: "ErrorBubbleCard, cards.tsx:701 (rate-limit)", thread: true, node: notice("rate-limit", "error", "429 Too Many Requests: rate limit reached for this account.", { model: "openai/gpt-5" }) },
  { id: "error-account-ids", group: "Thread errors", where: "ErrorBubbleCard, cards.tsx (a sandboxed agent, an account id in the message)", thread: true, node: accountIdsFailure("message") },
  { id: "error-account-ids-details", group: "Thread errors", where: "ErrorBubbleCard, cards.tsx (a sandboxed agent, account ids in Details only)", thread: true, node: <DetailsOpen>{accountIdsFailure("details")}</DetailsOpen> },
  { id: "large-message", group: "Thread errors", where: "ChatHistoryOmissionNotice, ChatHistoryOmissionNotice.tsx:18", thread: true, node: <ChatHistoryOmissionNotice subject="message" bytes={412_345} thread /> },
  { id: "large-result", group: "Thread errors", where: "ChatHistoryOmissionNotice, ChatHistoryOmissionNotice.tsx:18 (tool result)", thread: true, node: <ChatHistoryOmissionNotice subject="result" bytes={1_048_576} /> },
  {
    id: "failed-attempt",
    group: "Thread errors",
    where: "FailedAttemptNotice, AssistantMessage.tsx (was :866)",
    thread: true,
    node: <FailedAttemptNotice stopped={false} />,
  },
  {
    id: "segment-error",
    group: "Thread errors",
    where: "SegmentErrorNotice, AssistantMessage.tsx (was :892, a part that could not be drawn)",
    thread: true,
    node: <SegmentErrorNotice />,
  },
  { id: "subagent-error", group: "Thread errors", where: "SubagentErrorNotice, SubagentInline.tsx (was :502)", thread: true, node: <SubagentErrorNotice error="Could not read the sub-agent's transcript: session not found." /> },
  // The composer
  { id: "external-audience-line", group: "Composer", where: "ExternalAudienceNotice.tsx:33 (a line, no surface)", node: <ExternalAudienceNotice agentDisplayName="Studio North's agent" /> },
  { id: "api-key-warning", group: "Composer", where: "ApiKeyExposureWarningDialog, ApiKeyExposureWarning.tsx:27", dialog: true, node: <ApiKeyWarning /> },
  // Toasts
  { id: "toast-card", group: "Toasts", where: "ToastCard, ui/sonner.tsx:55", node: <ToastCard title="Backup finished" description="Saved to workspace/backups/2026-10-08.tar" icon={<span>✓</span>} closeAction={{ label: "Dismiss", onClick: () => {} }} /> },
  { id: "toast-card-warning", group: "Toasts", where: "ToastCard tone warning, ui/sonner.tsx:55", node: <ToastCard tone="warning" title="Storage nearly full" description="92% of the workspace is used." icon={<span>!</span>} action={{ label: "Open storage", onClick: () => {} }} closeAction={{ label: "Dismiss", onClick: () => {} }} /> },
  { id: "toast-card-danger", group: "Toasts", where: "ToastCard tone destructive, ui/sonner.tsx:55", node: <ToastCard tone="destructive" role="alert" title="Couldn't save the schedule" description="The runtime refused the change: the time is in the past." icon={<span>×</span>} closeAction={{ label: "Dismiss", onClick: () => {} }} /> },
  { id: "toast-sonner", group: "Toasts", where: "Toaster (sonner), ui/sonner.tsx:153", toaster: "sonner", node: null },
  { id: "toast-radix", group: "Toasts", where: "Toaster (radix), ui/toast.tsx:25", toaster: "radix", node: null },
];

function ApiKeyWarning() {
  return (
    <ApiKeyExposureWarningDialog
      warning={{
        open: true,
        warningDisabled: false,
        requestSend: () => {},
        dismissWarning: () => {},
        sendAnyway: () => {},
        setWarningDisabled: () => {},
      }}
    />
  );
}

const CASES = [...THREAD_CASES, ...SITE_CASES].filter((c) => (!only || only.includes(c.id)) && !skip.includes(c.id));

function Case({ c }: { c: NoticeCase }) {
  return (
    <section className="g-case" data-section={c.id} data-dialog={c.dialog ? "true" : undefined} data-toaster={c.toaster}>
      <p className="g-label">
        <span>{c.id}</span>
        <small>{c.where}</small>
      </p>
      {c.thread ? (
        <div className="g-chat">
          <p className="g-line">Here is where things stand.</p>
          {c.node}
          <p className="g-line">I will carry on from here.</p>
        </div>
      ) : (
        c.node
      )}
    </section>
  );
}

let fired = false;

function Gallery() {
  useEffect(() => {
    const ids = CASES.map((c) => c.id);
    // After the toasters have subscribed (a toast fired before Sonner's Toaster mounts is dropped), and once under
    // StrictMode's second effect run.
    const fire = window.setTimeout(() => {
      if (fired) return;
      fired = true;
      if (ids.includes("toast-sonner")) {
        sonnerToast("Settings saved", { duration: Infinity });
        sonnerToast.success("Agent created", { description: "Nova is ready in the Main project.", duration: Infinity });
        sonnerToast.error("Couldn't reach the runtime", { description: "Check the connection and try again.", duration: Infinity });
      }
      if (ids.includes("toast-radix")) {
        radixToast({ title: "Copied", description: "The link is on your clipboard." });
      }
    }, 200);
    void document.fonts.ready.then(() => {
      window.setTimeout(() => document.body.setAttribute("data-gallery-ready", "true"), 600);
    });
    return () => window.clearTimeout(fire);
  }, []);
  let group = "";
  const out: ReactNode[] = [];
  for (const c of CASES) {
    if (c.group !== group) {
      group = c.group;
      out.push(
        <h2 className="g-group" key={`g-${group}`}>
          {group}
        </h2>,
      );
    }
    out.push(<Case key={c.id} c={c} />);
  }
  return (
    <div className="g-wrap">
      <div className="g-top">
        <h1>Notices gallery ({theme})</h1>
      </div>
      {out}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <MemoryRouter>
      <Gallery />
      <SonnerToaster />
      <RadixToaster />
    </MemoryRouter>
  </StrictMode>,
);
