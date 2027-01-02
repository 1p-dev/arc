// Structured cards rendered in place of raw system-injected message text:
// subagent context, internal task-completion events, and the small
// system-event badges (sentry, reminder, job completion, cron, abort).

import {
  Activity,
  AudioLines,
  Bell,
  CheckCircle,
  CircleX,
  ChevronDown,
  ChevronRight,
  Clock,
  KeyRound,
  Link2,
  ShieldCheck,
  Sparkles,
  Square,
  Terminal,
  Volume2,
} from "lucide-react";
import { Fragment, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { Link, useNavigate } from "react-router-dom";
import {
  A2aPairCard,
  readA2aPairCardDirection,
  readA2aPairCardId,
  readA2aPairCardProfile,
} from "@/components/chat/A2aPairCard";
import {
  A2A_CHAT_JOINED_ENTRY_TYPE,
  A2A_DELIVERY_ENTRY_TYPE,
  A2A_TRANSFER_ENTRY_TYPE,
  A2A_UNDELIVERED_ENTRY_TYPE,
  a2aDeliveryNotice,
  a2aTransferCardNotice,
  a2aTransferFolderHref,
} from "@/lib/a2a-connections";
import { CompactionEpisodeCard } from "@/components/chat/CompactionEpisodeCard";
import { ChatImportLine } from "@/components/chat/ChatImportLine";
import { PermissionRequestNoticeCard } from "@/components/permissions/PermissionRequestCard";
import { ProviderSignInCard } from "@/components/chat/ProviderSignInCard";
import { ShareNoticeLine } from "@/components/sharing/ShareNoticeLine";
import { ShareRequestCard } from "@/components/sharing/ShareRequestCard";
import { readShareRequestCard } from "@/components/sharing/share-request-data";
import type { CompactionEpisode } from "@/lib/compaction-episode";
import { TelephoneCallEndedCard, TelephoneCallStartedCard } from "@/components/chat/TelephoneCallCard";
import { formatAvailabilityUntil, isModelNotUsedInArc, isModelSwitchedOff } from "@/lib/modelAvailability";
import { billingPhraseFromWire, servedBillingNote, type BillingPhrase } from "@/lib/billingPhrase";
import { sameModelServedVia } from "@/lib/provider-display";
import { PlayerOneGatewayOkHeader } from "@/components/chat/PlayerOneGatewayOkHeader";
import { AccountIdsNote } from "@/components/chat/AccountIdsNote";
import { NoAnswerCard } from "@/components/chat/NoAnswerCard";
import { WarningSign } from "@/components/chat/WarningSign";
import { isNoAnswerFailure } from "@/lib/no-answer/older";
import { isModelFresh } from "@/components/ModelPickerModal";
import {
  groupModelsByFamily,
  resolveProviderFamily,
  compareOllamaModels,
  compareModelsByRelease,
  displayModelName,
  collapseProviderRows,
  providerRow,
} from "@/components/modelProviders";
import { AccountKindLabel } from "@/components/AccountKindLabel";
import { BillingChip } from "@/components/routing-list/BillingChip";
import { isActivePoolUnreadable } from "@/gateway/poolContext";
import type { AccountKind } from "@/lib/accountKind";
import { accountKindFor, type AccountKindEvidence } from "@/lib/providerAccountKind";
import {
  useChatModelOptional,
  useChatModelSendRef,
  useChatModelSessionKeyRef,
} from "@/contexts/ChatModelContext";
import { resolveModelRow } from "@/lib/resolveModelRow";
import { ExecApprovalCard } from "@/components/chat/ExecApprovalCard";
import { createVaultApi } from "@/gateway/vaultApi";
import { useGateway } from "@/gateway/hooks";
import { safeAppPath } from "@/lib/safe-app-path";
import { canDecideVaultInline } from "@/lib/vault-inline-decide";
import { openInbox } from "@/lib/inbox/inbox-open";
import { useOperatorIdentity } from "@/contexts/OperatorIdentityContext";
import { useProjectOptional } from "@/contexts/ProjectContext";
import { useVoiceSendRef } from "@/contexts/VoiceSendContext";
import { voiceRepairRequest } from "@/components/voice/voiceRepairRequest";
import { ABORT_NOTICE_RE, readAbortNotice, type AbortNotice } from "@/lib/abort-notice";
import { isHiddenFromOperator, isVisibleSystemNotice } from "@/lib/system-entry-visibility";
import { getAgentAvatarUrl } from "@/lib/agentAvatar";
import {
  classifyLLMError,
  describeLLMError,
  isFixedAtTheProviders,
  isProviderSideFailure,
  parseModelFailureSummary,
  parseTerminalModelFailure,
  type TerminalModelFailurePresentation,
} from "@/lib/llm-error-classifier";
import { localizeResetTimeInMessage } from "@/lib/modelAvailability";
import { readCallStateEvent, readTelephonyCallStart } from "@/lib/telephony-calls";
import { cn } from "@/lib/utils";
import { acpHarnessDisplayName } from "@/lib/acp-harness";
import {
  VAULT_BILL_NOTE_LEAD,
  VAULT_BILL_NOTE_REST,
  VAULT_FLOW_CONNECTION_NOTE,
  VAULT_WEBHOOK_NOTE,
  vaultFlowConnectionAccessLabel,
  vaultHarnessFileLabel,
  vaultHarnessFileNote,
} from "@/lib/vaultBillNote";
import { Notice, NoticeEnd, NoticeText, NoticeTitle } from "@/components/ui/notice";
import { useOrdinaryChatPlace } from "@/hooks/useOrdinaryChatPlace";
import { useIsHarnessChat } from "@/lib/harness-chat";
import { useAgentList, useConnectedModels, type ModelChoice } from "@/monitors/hooks";
import { CardActionSessionContext, MessageCallbacksContext, TelephonyCallsContext } from "./contexts";
import { AnimatedCollapse, CopyablePre, useCardExpanded, useStableToggle } from "./disclosure";
import { FoldingNotice, FoldingText } from "./folding-notice";
import { MarkdownText } from "./markdown";
import { MessageTime } from "./message-parts";
import {
  ASYNC_COMMAND_RE,
  SENTRY_OK_RE,
  SENTRY_POLL_RE,
  SCHEDULED_REMINDER_RE,
  SYSTEM_EVENT_RE,
  breakSentences,
  normaliseEventStatus,
  parseCronTrigger,
  parseJobCompletion,
  parseReminderContent,
  parseSystemEventContent,
  statusStyle,
  type ParsedInternalContext,
  type ParsedSubagentContext,
} from "./parsing";
import { formatClockTime } from "./utils";
import { Collapsible, CollapsibleContent } from "@/components/ui/collapsible";

/** The name the router's cards carry, given by the operator ("Call it 'Player One
 *  Routing'", now Arc Routing since the product became Arc). One constant, so the fallback, refusal and terminal cards cannot
 *  drift into three names for one family -- and so a card can never be titled
 *  by whatever string a provider happened to return. Exported for the tests,
 *  which assert this value rather than a literal. */
export const ROUTING_CARD_TITLE = "Arc Routing";

/** Renders a parsed subagent-context message as a structured card. */
export const SubagentContextCard = ({ data }: { data: ParsedSubagentContext }) => {
  const { onWorkspaceOpen, onPreviewUrlOpen } = useContext(MessageCallbacksContext);
  const storeKey = `subagent-${data.taskLabel || "default"}`;
  const [expandedIdx, setExpandedIdx] = useCardExpanded(storeKey);
  const [instructionsOpen, toggleInstructions] = useStableToggle(`${storeKey}-instructions`);
  const hasChildren = data.children.length > 0;

  return (
    <div className="my-2 rounded-lg border border-border overflow-hidden">
      {/* Header */}
      <div
        className={`flex items-center gap-2 px-3 py-2 bg-muted/50 ${hasChildren || data.remainder ? "border-b border-border" : ""}`}
      >
        <div className="w-1.5 h-1.5 rounded-full bg-muted-foreground shrink-0" />
        <span className="text-xs font-medium text-foreground">
          {data.taskLabel || "Subagent Results"}
        </span>
        {hasChildren && (
          <span className="ml-auto text-[11px] text-muted-foreground shrink-0">
            {data.children.length} result{data.children.length !== 1 ? "s" : ""}
          </span>
        )}
      </div>

      {/* Child results */}
      {hasChildren && (
        <div className={`divide-y divide-border ${data.remainder ? "border-b border-border" : ""}`}>
          {data.children.map((child, i) => {
            const style = statusStyle(child.status);
            const isExpanded = expandedIdx === i;
            const hasResult = child.result && child.result !== "(no output)";
            return (
              <div key={i}>
                <button
                  type="button"
                  onClick={() => hasResult && setExpandedIdx(isExpanded ? null : i)}
                  className={`w-full text-left px-3 py-2 transition-colors ${hasResult ? "cursor-pointer hover:bg-muted/30" : "cursor-default"}`}
                >
                  <div className="flex items-center gap-2">
                    {isExpanded ? (
                      <ChevronDown className="w-3 h-3 shrink-0 text-muted-foreground" />
                    ) : (
                      <ChevronRight className="w-3 h-3 shrink-0 text-muted-foreground" />
                    )}
                    <span className="flex-1 text-xs text-foreground">{child.label}</span>
                    <span
                      className={`shrink-0 px-1.5 py-0.5 rounded text-[11px] font-medium ${style.bg} ${style.text}`}
                    >
                      {style.label}
                    </span>
                  </div>
                </button>
                <AnimatedCollapse open={isExpanded && !!hasResult}>
                  <CopyablePre
                    text={child.result}
                    sizeBadge
                    className="pl-8 pr-3 py-2 border-t border-border bg-muted text-muted-foreground overflow-x-auto text-[12px] max-h-[200px] overflow-y-auto whitespace-pre-wrap"
                  />
                </AnimatedCollapse>
              </div>
            );
          })}
        </div>
      )}

      {/* Instruction / remainder text inside the card */}
      {data.remainder && (
        <div className="px-3 py-2">
          <button
            type="button"
            onClick={toggleInstructions}
            className="text-xs font-medium text-muted-foreground cursor-pointer select-none flex items-center gap-1 hover:text-foreground transition-colors"
          >
            <ChevronRight
              className={`w-3 h-3 transition-transform ${instructionsOpen ? "rotate-90" : ""}`}
            />
            Instructions
          </button>
          <AnimatedCollapse open={instructionsOpen}>
            <div className="mt-1.5 pl-4 text-sm leading-relaxed text-foreground/90 [&_p]:my-1">
              <MarkdownText
                text={breakSentences(data.remainder)}
                onWorkspaceOpen={onWorkspaceOpen}
                onPreviewUrlOpen={onPreviewUrlOpen}
              />
            </div>
          </AnimatedCollapse>
        </div>
      )}
    </div>
  );
};

/** Renders internal task completion events as structured cards. Same
 *  collapsed-by-default shell as JobCompletionCard: the header line is the
 *  toggle, the event bubbles expand on click (and each event keeps its own
 *  preview/full-result expansion inside). */
export const InternalEventCard = ({ data }: { data: ParsedInternalContext }) => {
  const navigate = useNavigate();
  const storeKey = `internal-${data.events.map((e) => e.task).join(",")}`;
  const [expandedIdx, setExpandedIdx] = useCardExpanded(storeKey);
  const [open, setOpen] = useState(false);
  const agents = useAgentList();
  const { onWorkspaceOpen, onPreviewUrlOpen } = useContext(MessageCallbacksContext);

  return (
    <div className="my-2 rounded-lg border border-border overflow-hidden">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="w-full flex items-center gap-2 px-3 py-2 bg-muted/50 text-left cursor-pointer hover:bg-muted/70 transition-colors"
      >
        <div className="w-1.5 h-1.5 rounded-full bg-brand-icon shrink-0" />
        <span className="text-xs font-medium text-foreground">
          Task {data.events.length === 1 ? "completion" : "completions"}
        </span>
        <span className="ml-auto text-[11px] text-muted-foreground">
          {data.events.length} event{data.events.length !== 1 ? "s" : ""}
        </span>
        {open ? (
          <ChevronDown className="w-3 h-3 shrink-0 text-muted-foreground" />
        ) : (
          <ChevronRight className="w-3 h-3 shrink-0 text-muted-foreground" />
        )}
      </button>
      <AnimatedCollapse open={open}>
        <div className="divide-y divide-border border-t border-border">
          {data.events.map((ev, i) => {
            const style = statusStyle(normaliseEventStatus(ev.status));
            const isExpanded = expandedIdx === i;
            const hasResult = ev.result && ev.result !== "(no output)";
            // Resolve the agent that produced the event so we can render the
            // same Slack-style bubble shape the inline transcript uses: 32px
            // round avatar on the left, bold agent name on top, prose body
            // below. Operators see who's speaking at a glance.
            const agent = ev.agentId ? agents.find((a) => a.id === ev.agentId) : undefined;
            const agentDisplayName = agent?.name || ev.agentId;
            const agentAvatar = ev.agentId ? getAgentAvatarUrl(agent ?? { id: ev.agentId }) : null;
            // Trim very long results to a 4-line preview by default; clicking
            // the bubble expands to the full CopyablePre.
            const previewText = hasResult ? ev.result.split("\n").slice(0, 8).join("\n") : "";
            const isTruncated = hasResult && ev.result.length > previewText.length;
            return (
              <div key={i} className="px-3 py-3">
                <div
                  className={`flex items-start gap-3 ${hasResult ? "cursor-pointer" : "cursor-default"}`}
                  onClick={() => hasResult && setExpandedIdx(isExpanded ? null : i)}
                  role={hasResult ? "button" : undefined}
                  tabIndex={hasResult ? 0 : undefined}
                  onKeyDown={(e) => {
                    if (!hasResult) return;
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      setExpandedIdx(isExpanded ? null : i);
                    }
                  }}
                >
                  {agentAvatar ? (
                    // Avatar and name open the agent's page like every other
                    // chat avatar; stopPropagation keeps the row's own
                    // expand-result click out of the way.
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        navigate(`/agents/${ev.agentId}`);
                      }}
                      className="group shrink-0 rounded-full cursor-pointer"
                      title={`Open ${agentDisplayName}'s page`}
                      aria-label={`Open ${agentDisplayName}'s page`}
                    >
                      <img
                        src={agentAvatar}
                        alt={agentDisplayName ?? ""}
                        className="w-8 h-8 rounded-full object-cover ring-2 ring-card group-hover:ring-primary/40 shadow-sm transition"
                        draggable={false}
                      />
                    </button>
                  ) : (
                    <div className="w-8 h-8 rounded-full bg-muted shrink-0" />
                  )}
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      {agentDisplayName &&
                        (ev.agentId ? (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              navigate(`/agents/${ev.agentId}`);
                            }}
                            className="text-[11px] font-bold text-foreground leading-tight cursor-pointer hover:underline"
                            title={`Open ${agentDisplayName}'s page`}
                          >
                            {agentDisplayName}
                          </button>
                        ) : (
                          <span className="text-[11px] font-bold text-foreground leading-tight">
                            {agentDisplayName}
                          </span>
                        ))}
                      <span className="text-[11px] text-muted-foreground truncate max-w-[260px]">
                        {ev.task}
                      </span>
                      <span
                        className={`ml-auto shrink-0 px-1.5 py-0.5 rounded text-[11px] font-medium ${style.bg} ${style.text}`}
                      >
                        {style.label}
                      </span>
                    </div>
                    {hasResult && (
                      <div className="text-[13.5px] text-foreground leading-relaxed mt-1 break-words [&_p]:my-1 [&_>:first-child]:mt-0 [&_>:last-child]:mb-0">
                        <MarkdownText
                          text={isExpanded ? ev.result : previewText}
                          onWorkspaceOpen={onWorkspaceOpen}
                          onPreviewUrlOpen={onPreviewUrlOpen}
                        />
                        {!isExpanded && isTruncated && (
                          <span className="text-muted-foreground italic"> … show full</span>
                        )}
                      </div>
                    )}
                    {ev.statsLine && (
                      <div className="text-[11px] text-muted-foreground mt-1.5">
                        {ev.statsLine.replace(/^Stats:\s*/, "")}
                      </div>
                    )}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </AnimatedCollapse>
    </div>
  );
};

// ── System event badges / cards ──────────────────────────────────────

const CompactNoticeTime = ({ time }: { time?: Date }) => {
  if (!time || Number.isNaN(time.getTime())) return null;
  return (
    <NoticeEnd className="whitespace-nowrap text-xs font-normal tabular-nums text-muted-foreground">
      <time dateTime={time.toISOString()} title={time.toLocaleString()} data-notice-time="">
        <MessageTime date={time} />
      </time>
    </NoticeEnd>
  );
};

const SentryOkBadge = ({ time }: { time?: Date }) => (
  <Notice thread compact tone="success">
    <Activity aria-hidden="true" />
    <NoticeText>Sentry OK</NoticeText>
    <CompactNoticeTime time={time} />
  </Notice>
);

const SentryCheckBadge = ({ time }: { time?: Date }) => (
  <Notice thread compact tone="info">
    <Activity aria-hidden="true" />
    <NoticeText>Sentry check</NoticeText>
    <CompactNoticeTime time={time} />
  </Notice>
);

const ScheduledReminderCard = ({ content, time }: { content: string; time?: Date }) => (
  <FoldingNotice tone="warning" icon={<Bell aria-hidden="true" />} label="Scheduled reminder" words={content} time={time} />
);

const AsyncCommandCard = ({ time }: { time?: Date }) => (
  <Notice thread compact tone="info">
    <Terminal aria-hidden="true" />
    <NoticeText>Async command completed</NoticeText>
    <CompactNoticeTime time={time} />
  </Notice>
);

// The line and its time come from the row's marker (lib/abort-notice), never
// from the notice's text, which is written for the model. The time is a clock
// time that does not tick: the badge is a live region, and a relative time
// would have it announced again every minute.
const AbortNoticeBadge = ({ notice }: { notice: AbortNotice }) => (
  <Notice thread compact tone="warning" role="status" aria-live="polite" aria-atomic="true">
    <Square aria-hidden="true" className="fill-current" />
    <NoticeText>{notice.line}</NoticeText>
    {notice.at && (
      <NoticeEnd className="whitespace-nowrap text-xs text-muted-foreground">
        <time dateTime={notice.at.toISOString()} title={notice.at.toLocaleString()}>
          {notice.noticed ? "noticed " : ""}
          {formatClockTime(notice.at)}
        </time>
      </NoticeEnd>
    )}
  </Notice>
);

const SystemEventCard = ({ content, time }: { content: string; time?: Date }) => (
  <FoldingNotice tone="info" icon={<Activity aria-hidden="true" />} label="System event" words={content} time={time} />
);

const JobTerminalCard = ({
  title,
  summary,
  outcome,
  time,
}: {
  title: string;
  summary: string;
  outcome: "completed" | "cancelled";
  time?: Date;
}) => {
  const completed = outcome === "completed";
  return (
    <FoldingNotice
      tone={completed ? "success" : "warning"}
      icon={completed ? <CheckCircle aria-hidden="true" /> : <CircleX aria-hidden="true" />}
      label={completed ? "Job complete" : "Job cancelled"}
      name={title}
      more={summary}
      time={time}
    />
  );
};

const JobCompletionCard = (props: { title: string; summary: string; time?: Date }) => (
  <JobTerminalCard {...props} outcome="completed" />
);

const JobCancelledCard = (props: { title: string; summary: string; time?: Date }) => (
  <JobTerminalCard {...props} outcome="cancelled" />
);

const CronTriggerCard = ({ name, prompt, time }: { name: string; prompt: string; time?: Date }) => (
  <FoldingNotice tone="info" icon={<Clock aria-hidden="true" />} label="Scheduled task" name={name} more={prompt} time={time} />
);

/** Work out which provider the failed run was pinned to, so we can offer
 *  *other* providers as escape routes. Prefer the explicit model ref
 *  (`provider/id`), fall back to matching a connected model by id/name, then
 *  to whatever provider the error text itself names. */
export function failedProviderOf(
  model: string | undefined,
  message: string,
  models: ModelChoice[],
  servingProvider?: string | null,
): string | undefined {
  if (model && model.includes("/")) return model.split("/")[0];
  if (model) {
    // A bare id under two providers used to name whichever row came first,
    // so the card could blame the wrong service and compute its switch targets
    // from that name (#573). Resolve through the shared rule; on a genuine tie
    // with no routed provider, fall through to the error text rather than guess.
    const match = resolveModelRow(models, model, { servingProvider, matchName: true });
    if (match) return match.provider;
  }
  const cat = classifyLLMError(message);
  return cat && "provider" in cat ? cat.provider : undefined;
}

/** Pick switch targets: the *flagship* model of each provider family *other*
 *  than the dead one (a different provider is a different quota pool -- the
 *  useful escape from a rate-limited / out-of-credit model). Sourced from the
 *  operator's actually-connected models so every chip is a model they can run.
 *
 *  Ranking mirrors the model picker exactly: group by family, sort each with
 *  the picker's own comparator (the catalogue's `releasedAt`, newest first),
 *  and take the top row -- the row that sits at the top of that family's
 *  picker column. One per family keeps the row short and avoids offering the
 *  same quota pool twice. */
function pickSwitchTargets(models: ModelChoice[], failedProviders: string[]): ModelChoice[] {
  const failedFamilies = new Set(
    failedProviders.map((provider) => resolveProviderFamily(provider).id),
  );
  const enriched = models.filter(
    (m) =>
      isModelFresh(m) &&
      !isModelNotUsedInArc(m) &&
      !isModelSwitchedOff(m) &&
      !m.servingRefusal &&
      m.verdict?.pickable !== false,
  );
  const out: ModelChoice[] = [];
  for (const { family, models: famModels } of groupModelsByFamily(enriched)) {
    const servingFamilyId = family.router ? resolveProviderFamily(family.router.provider).id : family.id;
    if (failedFamilies.has(family.id) || failedFamilies.has(servingFamilyId)) continue;
    const top = [...famModels].sort(
      family.id === "ollama" ? compareOllamaModels : compareModelsByRelease,
    )[0];
    if (top) out.push(top);
    if (out.length >= 4) break;
  }
  return out;
}

/**
 * How the account that will serve a Switch model chip bills, read from the
 * runtime's serving account (`servedBy`, else the model row's own billing
 * phrase) instead of the collapsed provider row, so a switched-off plan never
 * hides a pay-per-use fallback key and paid-extra subscription use never reads
 * as flat-rate "Subscription".
 */
function switchTargetBadge<T extends AccountKindEvidence & { id?: string; provider: string }>(
  model: ModelChoice,
  connectedProviders: readonly T[],
  providerRows: Map<string, T>,
): { kind?: AccountKind; billing?: Extract<BillingPhrase, "plan_can_cost_extra"> } {
  const fromPhrase = (phrase: BillingPhrase) => {
    switch (phrase) {
      case "pay_per_use":
        return { kind: "api" as const };
      case "in_your_plan":
        return { kind: "subscription" as const };
      case "included":
        return { kind: "included" as const };
      case "plan_can_cost_extra":
        return { billing: "plan_can_cost_extra" as const };
      case "free":
        return {};
    }
  };
  if (model.servedBy) {
    const servedPhrase = billingPhraseFromWire(model.servedBy.billing);
    if (servedPhrase) return fromPhrase(servedPhrase);
    if (model.servedBy.billing !== undefined) return {};
    const targetProvider = model.provider.trim().toLowerCase();
    const servedRow = connectedProviders.find(
      (row) => row.id === model.servedBy!.profileId && row.provider.trim().toLowerCase() === targetProvider,
    );
    return { kind: accountKindFor(servedRow) };
  }
  const rawBilling = model.verdict?.billingPhrase ?? model.billing;
  const phrase = billingPhraseFromWire(rawBilling);
  if (phrase) return fromPhrase(phrase);
  if (rawBilling !== undefined) return {};
  return { kind: accountKindFor(providerRow(providerRows, model.provider)) };
}

/** Render a failed-run error message as a styled red alert container: the
 *  message body plus the model, no "Error:"/"Model:" labels (the container and
 *  alert icon convey it).
 *
 *  Friendly copy: developer-facing provider text (e.g. the transcript-
 *  corruption dump "messages.4.content.0: unexpected tool_use_id ...") is
 *  replaced with a human sentence from `describeLLMError`, and the raw detail is
 *  tucked behind a "Details" toggle. Categories the runtime already returns as
 *  clean prose (rate limit, quota, context overflow) are shown verbatim.
 *
 *  Recovery, matched to the failure:
 *  - Dead / throttled model (out of credit, rate-limited): the agent stays
 *    stuck because the seeded fallback chain is same-provider, so we surface
 *    "Switch model" chips from the operator's *connected* models (other
 *    providers first). One click sends `/model <ref>` via the chat send ref,
 *    setting a session override that unsticks the next turn -- no restart.
 *  - Corrupted transcript: switching model can't help, so we offer "Start a new
 *    chat", which resets this chat through the `sessions.reset` RPC (there is
 *    no typed `/reset`: text like that is words to the model).
 *
 *  Both affordances only show inside a chat tree (where a send ref is wired). */
/** The runtime prefixes some error copy with a ⚠️ emoji; the card supplies its
 *  own (better) icon, so strip the leading emoji from display text. */
function stripLeadingWarningEmoji(text: string): string {
  // Strips whitespace, U+26A0 (warning sign) and U+FE0F (variation selector)
  // by code point -- a regex class would trip no-misleading-character-class.
  let i = 0;
  while (i < text.length) {
    const code = text.charCodeAt(i);
    if (code === 0x26a0 || code === 0xfe0f || /\s/.test(text.charAt(i))) {
      i += 1;
    } else {
      break;
    }
  }
  return text.slice(i);
}

/** The line under "Start a new chat" when the runtime gave no sentence of its own: it did not answer, or refused without a reason. */
const RESET_FAILED_LINE = "Could not start a new chat. Try again.";

/** The card of a turn no account could answer, with each model by its catalogue name. */
const NoAnswerNotice = ({ failure, entryId }: { failure: TerminalModelFailurePresentation; entryId?: string }) => {
  const { models, allModels } = useConnectedModels();
  return (
    <NoAnswerCard failure={failure} entryId={entryId} nameOf={(ref) => friendlyModelRef(ref, allModels ?? models)} />
  );
};

const ErrorBubbleCard = ({
  message,
  model,
  modelFailure,
  rawDetails,
  startRefused = false,
}: {
  message: string;
  model?: string;
  modelFailure?: TerminalModelFailurePresentation;
  rawDetails?: string;
  /** Arc itself refused or stopped the turn, no provider had a part in it: the card shows its reason alone. */
  startRefused?: boolean;
}) => {
  const [detailsOpen, setDetailsOpen] = useState(false);
  const chatModel = useChatModelOptional();
  const sendRef = useChatModelSendRef();
  const sessionKeyRef = useChatModelSessionKeyRef();
  const gateway = useGateway();
  // What the card says when the reset did not happen: the runtime's own sentence for a refusal (a chat in the Trash
  // is told to be restored first), or the card's general line when nothing was answered.
  const [resetProblem, setResetProblem] = useState<string | null>(null);
  const actionSessionKey = useContext(CardActionSessionContext);
  const sessionKey = actionSessionKey ?? sessionKeyRef.current;
  const harnessChat = useIsHarnessChat(sessionKey);
  const chatPlace = useOrdinaryChatPlace(sessionKey, false);
  const onArcChat = Boolean(sessionKey) && chatPlace.known && chatPlace.harness === null && !harnessChat;
  const activePool = chatModel?.poolContext?.activePool ?? null;
  const draftPoolId = chatModel?.poolDraft?.poolId?.trim() || undefined;
  const storeUnreadable = isActivePoolUnreadable(activePool);
  const chatPoolId = draftPoolId ?? activePool?.id;
  const chatPoolUnusable = Boolean(
    chatModel &&
      (draftPoolId
        ? storeUnreadable ||
          isActivePoolUnreadable({ id: draftPoolId }) ||
          (activePool !== null && activePool.id === draftPoolId && !activePool.exists)
        : chatModel.poolRouteFailed ||
          chatModel.poolContextOutdated ||
          !activePool ||
          !activePool.exists ||
          storeUnreadable),
  );
  const { models: connectedModels, providers: connectedProviders } = useConnectedModels(
    !chatModel || !chatPoolId || chatPoolUnusable || !onArcChat
      ? { autoFetch: false }
      : { poolId: chatPoolId },
  );
  // Each switch target's account kind ("API", "Subscription", "Included", or
  // "Plan, can cost extra"), so an escape from a failed model never lands on
  // a metered account unseen.
  const providerRows = useMemo(() => collapseProviderRows(connectedProviders), [connectedProviders]);

  const failureSummary = useMemo(
    () => (modelFailure ? null : parseModelFailureSummary(message)),
    [message, modelFailure],
  );
  const failureAttempts = useMemo(
    () => modelFailure?.attempts ?? failureSummary?.attempts ?? [],
    [failureSummary, modelFailure],
  );
  const hasModelFailure = !!modelFailure || !!failureSummary;
  const category = useMemo(
    () => (hasModelFailure || startRefused ? null : classifyLLMError(message)),
    [hasModelFailure, message, startRefused],
  );
  const copy = useMemo(() => (category ? describeLLMError(category) : null), [category]);
  const isCorrupt = category?.type === "transcript_corrupt";
  // Detail-less run failure: the durable transcript row is already the useful
  // record, so keep it compact and offer a simple continuation action.
  const isIncomplete = category?.type === "run_incomplete";
  // Provider overload / transient throttle ("temporarily limiting requests",
  // 529, etc.): the runtime usually retries and recovers, and so does a manual
  // continue. Offer Continue here too (alongside switch-model), so the user can
  // just resume rather than only switching provider.
  const isOverloaded = category?.type === "overloaded";
  // A failure no account or model can fix shows the runtime's title and words, without the providers' parts.
  const notTheProviders = !!modelFailure && !isFixedAtTheProviders(modelFailure);
  // Whether to reassure the user that Player One itself is fine and the fault is at
  // their provider. Centralised in the classifier so the policy lives in one
  // place across every error surface that reuses this card.
  const providerSide = (hasModelFailure && !notTheProviders) || isProviderSideFailure(category);

  const routedProvider = chatModel?.routedModel?.split("/")[0] ?? null;
  const failedProvider = useMemo(
    () =>
      hasModelFailure
        ? undefined
        : failedProviderOf(model, message, connectedModels, routedProvider),
    [hasModelFailure, model, message, connectedModels, routedProvider],
  );
  const failedProviders = useMemo(
    () =>
      failureAttempts.length > 0
        ? failureAttempts.map((attempt) => attempt.provider)
        : failedProvider
          ? [failedProvider]
          : [],
    [failureAttempts, failedProvider],
  );
  const switchTargets = useMemo(
    () => pickSwitchTargets(connectedModels, failedProviders),
    [connectedModels, failedProviders],
  );

  const cleanMessage = stripLeadingWarningEmoji(message);
  const canSwitch =
    !startRefused &&
    !notTheProviders &&
    !isCorrupt &&
    !isIncomplete &&
    onArcChat &&
    !chatPoolUnusable &&
    !!chatModel &&
    switchTargets.length > 0;
  const canReset = isCorrupt && !!chatModel;
  const failureLinks = modelFailure?.links ?? [];
  const canContinue = (isIncomplete || isOverloaded) && !!chatModel;
  // The runtime's own title wins whenever it sent one; this literal is the
  // fallback for a summary with no structured modelFailure. It is a UI COPY of
  // the runtime's wording for the same situation (model-fallback-failure.ts,
  // the `unknown` arm) -- keep the two in step.
  const headline =
    modelFailure?.title ??
    (failureSummary
      ? "A provider returned an error we could not read"
      : (copy?.title ?? cleanMessage));
  const failureResetAt =
    modelFailure?.resetAt ??
    modelFailure?.attempts
      ?.map((attempt) => (attempt.reason === "rate_limit" ? attempt.until : undefined))
      .filter((until): until is number => typeof until === "number" && Number.isFinite(until))
      .reduce<number | undefined>((best, until) => (best === undefined || until < best ? until : best), undefined);
  const failureHint =
    modelFailure?.message
      ? localizeResetTimeInMessage(modelFailure.message, failureResetAt)
      : failureSummary
        ? "Every configured model was tried. Review the model routing before trying again."
        : undefined;
  const showDetails = hasModelFailure || (!!copy && !isIncomplete);

  // Resets THIS chat (archives the transcript, same key) through the RPC; the
  // chat reloads on the `sessions.changed` reset that follows (useChatSync).
  const startNewChat = () => {
    const key = sessionKeyRef.current;
    if (!key) return;
    setResetProblem(null);
    gateway.request("sessions.reset", { key, reason: "reset" }).then(
      (res) => {
        if (!res.ok) setResetProblem(res.error?.message?.trim() || RESET_FAILED_LINE);
      },
      () => setResetProblem(RESET_FAILED_LINE),
    );
  };

  // Resume a detail-less failure with a normal continuation turn.
  const continueRun = () => {
    if (!sendRef.current) return;
    sendRef.current("continue", "continue");
  };

  return (
    <Notice thread tone="warning" accent>
      {/* Provider-side failures lead with the green "Player One is working" header, a
          divider, then the error -- all in this one container. */}
      {providerSide && (
        <>
          <PlayerOneGatewayOkHeader
            description={
              hasModelFailure ? "Your model providers need attention. See below." : undefined
            }
          />
          <div className="my-3 border-t border-border" />
        </>
      )}
      <div className="flex items-start gap-2.5">
        <WarningSign className="h-5 w-5 shrink-0" />
        <div className="min-w-0 flex-1">
          {/* Same family name as the fallback and refusal cards. This card is
              the end of the same walk -- the router ran out of models -- so it
              is titled the same way, above a headline that varies.
              Muted here, full strength on the strip: this card already has a
              strong headline for the eyebrow to sit above, and the strip does
              not. The WORDS are the constant; the weight answers to whatever
              else is on the card. */}
          {hasModelFailure && !notTheProviders && (
            <div className="text-xs font-semibold text-muted-foreground">
              {ROUTING_CARD_TITLE}
            </div>
          )}
          <div className={cn("notice-title", hasModelFailure && !notTheProviders && "mt-0.5")}>{headline}</div>
          {failureHint && <div className="mt-0.5 text-muted-foreground">{failureHint}</div>}
          {modelFailure?.accountIdsShown === "message" && <AccountIdsNote className="mt-0.5" />}
          {copy?.hint && <div className="mt-0.5 text-muted-foreground">{copy.hint}</div>}
          {model && (
            <div className="mt-1 text-[11px] font-mono text-muted-foreground/80 break-all">
              {model}
            </div>
          )}
          {showDetails && (
            <div className="mt-1.5">
              <button
                type="button"
                onClick={() => setDetailsOpen((v) => !v)}
                aria-expanded={detailsOpen}
                className="min-h-11 sm:min-h-0 text-[11px] text-muted-foreground hover:text-foreground transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 rounded"
              >
                {detailsOpen ? "Hide details" : "Details"}
              </button>
              <div aria-hidden={!detailsOpen}>
                <AnimatedCollapse open={detailsOpen}>
                  {modelFailure?.accountIdsShown === "details" && (
                    <AccountIdsNote className="mt-1" hidden={!detailsOpen} />
                  )}
                  {failureAttempts.length > 0 ? (
                    <ol className="mt-1 space-y-2 list-decimal pl-5 text-[11px] text-muted-foreground">
                      {failureAttempts.map((attempt, index) => (
                        <li key={`${attempt.provider}/${attempt.model}-${index}`} className="pl-1">
                          <div className="font-mono text-foreground/80 break-all">
                            {attempt.provider}/{attempt.model}
                          </div>
                          <div className="mt-0.5 break-words whitespace-pre-wrap">
                            {localizeResetTimeInMessage(
                              attempt.error,
                              typeof attempt.until === "number" && Number.isFinite(attempt.until)
                                ? attempt.until
                                : failureResetAt,
                            )}
                          </div>
                        </li>
                      ))}
                    </ol>
                  ) : (
                    <div className="mt-1 text-[11px] font-mono text-muted-foreground break-words whitespace-pre-wrap">
                      {localizeResetTimeInMessage(
                        rawDetails ? stripLeadingWarningEmoji(rawDetails) : cleanMessage,
                        failureResetAt,
                      )}
                    </div>
                  )}
                </AnimatedCollapse>
              </div>
            </div>
          )}
          {/* The same collapsed explainer the fallback cards carry. This card
              already has a "Details" list of raw attempt errors; the panel is
              the human account of the same turn -- what was tried, why it did
              not serve, and what to do -- composed in canon rather than
              assembled here. Absent on older rows, in which case nothing
              renders. */}
          {/* Same panel, same fields, same rules as the fallback card -- the
              terminal card is the end of the same walk, so an operator who
              learns to read one can read the other. It differs only in what
              the data contains: no row ever says "served". Left out where no
              model can help: its advice always ends in "pick another model". */}
          <WhyExplainer
            data={
              !notTheProviders && (modelFailure?.why || modelFailure?.errors)
                ? {
                    ...(modelFailure.why ? { why: modelFailure.why } : {}),
                    ...(modelFailure.trace ? { trace: modelFailure.trace } : {}),
                    ...(modelFailure.errors ? { errors: modelFailure.errors } : {}),
                    ...(modelFailure.remedy ? { remedy: modelFailure.remedy } : {}),
                  }
                : undefined
            }
          />
          {modelFailure && failureLinks.length > 0 && (
            <div className="mt-2 flex flex-wrap items-center gap-1.5" data-failure-links>
              <Link
                to={modelFailure.action.path}
                className="inline-flex min-h-11 sm:min-h-0 items-center px-2 py-1 rounded-lg border border-info/30 bg-info/5 text-info text-[11px] font-medium hover:bg-info/10 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
              >
                {modelFailure.action.label}
              </Link>
              {failureLinks.map((link) =>
                link.href.startsWith("/") ? (
                  <Link
                    key={link.href}
                    to={link.href}
                    className="inline-flex min-h-11 sm:min-h-0 items-center px-2 py-1 rounded-lg border border-info/30 bg-info/5 text-info text-[11px] font-medium hover:bg-info/10 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
                  >
                    {link.label}
                  </Link>
                ) : (
                  <a
                    key={link.href}
                    href={link.href}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex min-h-11 sm:min-h-0 items-center px-2 py-1 rounded-lg border border-info/30 bg-info/5 text-info text-[11px] font-medium hover:bg-info/10 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
                  >
                    {link.label}
                  </a>
                ),
              )}
            </div>
          )}
          {modelFailure?.action?.path === "/admin/models" && failureLinks.length === 0 && (
            <div className="mt-2">
              <Link
                to={modelFailure.action.path}
                className="inline-flex min-h-11 sm:min-h-0 items-center px-2 py-1 rounded-lg border border-info/30 bg-info/5 text-info text-[11px] font-medium hover:bg-info/10 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
              >
                {modelFailure.action.label}
              </Link>
            </div>
          )}
          {canReset && (
            <div className="mt-2">
              <button
                type="button"
                onClick={startNewChat}
                className="inline-flex items-center px-2 py-1 rounded-lg border border-info/30 bg-info/5 text-info text-[11px] font-medium hover:bg-info/10 transition-colors"
              >
                Start a new chat
              </button>
              {resetProblem && (
                <p role="alert" className="mt-1 text-[11px] text-destructive">
                  {resetProblem}
                </p>
              )}
            </div>
          )}
          {canContinue && (
            <div className="mt-2">
              <button
                type="button"
                onClick={continueRun}
                className="inline-flex items-center px-2 py-1 rounded-lg border border-info/30 bg-info/5 text-info text-[11px] font-medium hover:bg-info/10 transition-colors"
              >
                Continue
              </button>
            </div>
          )}
          {canSwitch && (
            <div className="mt-2 flex flex-wrap items-center gap-1.5">
              <span className="text-[11px] text-muted-foreground mr-0.5">Switch model:</span>
              {switchTargets.map((m) => {
                const badge = switchTargetBadge(m, connectedProviders, providerRows);
                return (
                  <button
                    key={`${m.provider}/${m.id}`}
                    type="button"
                    onClick={() => {
                      chatModel?.selectModel(`${m.provider}/${m.id}`);
                    }}
                    className="inline-flex items-center gap-1 px-2 py-1 rounded-lg border border-info/30 bg-info/5 text-info text-[11px] font-medium hover:bg-info/10 transition-colors"
                    title={`Switch to ${m.name}`}
                  >
                    {m.name}
                    {badge.billing ? <BillingChip phrase={badge.billing} /> : <AccountKindLabel kind={badge.kind} />}
                  </button>
                );
              })}
            </div>
          )}
          {canSwitch && (
            <div className="mt-1.5 text-[11px] text-muted-foreground">
              Adjust{" "}
              <Link to="/admin/models" className="text-info hover:underline">
                model routing
              </Link>{" "}
              if you want this to fail over automatically.
            </div>
          )}
        </div>
      </div>
    </Notice>
  );
};

/** Detect system-injected sentry / cron / exec / job-terminal / abort messages and render as cards. */
export function parseSystemEventCard(text: string, createdAt?: Date): React.ReactNode | null {
  if (ABORT_NOTICE_RE.test(text)) return <AbortNoticeBadge notice={readAbortNotice({ text, createdAt })} />;
  if (SENTRY_OK_RE.test(text)) return <SentryOkBadge time={createdAt} />;
  const job = parseJobCompletion(text);
  if (job) return <JobCompletionCard title={job.title} summary={job.summary} time={createdAt} />;
  const cron = parseCronTrigger(text);
  if (cron) return <CronTriggerCard name={cron.name} prompt={cron.prompt} time={createdAt} />;
  if (SCHEDULED_REMINDER_RE.test(text))
    return <ScheduledReminderCard content={parseReminderContent(text)} time={createdAt} />;
  if (ASYNC_COMMAND_RE.test(text)) return <AsyncCommandCard time={createdAt} />;
  if (SENTRY_POLL_RE.test(text)) return <SentryCheckBadge time={createdAt} />;
  if (SYSTEM_EVENT_RE.test(text))
    return <SystemEventCard content={parseSystemEventContent(text)} time={createdAt} />;
  return null;
}

/** System-entry types that are provider/run errors -- rendered via the existing
 *  ErrorBubbleCard so persisted entries keep the detailed failure treatment. */
const SYSTEM_ERROR_TYPES = new Set([
  "api-error",
  "rate-limit",
  "usage-limit",
  "overloaded",
  "billing",
  "auth",
  "timeout",
  "context-overflow",
  "transport",
  "run-incomplete",
]);

type SystemNoticeMeta = {
  type: string;
  severity: "info" | "warn" | "error";
  rollupKey?: string;
  data?: Record<string, unknown>;
};

/**
 * Vault access approval, inline in the chat that raised it.
 *
 * Mirrors ExecApprovalCard (components/chat/ExecApprovalCard): same append-only requested/resolved
 * lifecycle, same in-place state change (the collapse in message-converter
 * keeps only the latest entry per requestId), same optimistic local state so
 * the card settles without waiting for the entry to round-trip.
 *
 * Reads as one sentence. A permission prompt is interrupting somebody, so the
 * question -- who wants what, and why -- is the whole headline, and the
 * supporting facts sit in Details rather than competing with it. The earlier
 * version put five labelled rows above the buttons and read as a form.
 *
 * The scope that decides whether inline approval is offered at all still comes
 * first: `browser-site` scope is a wildcard pattern list that no card can show
 * honestly, and a block request is a revocation, so both get Details and the
 * review link with no inline decision.
 */
/** One piece of the card's question: `bold` for what a person scans for, `name` for text an agent chose. */
type ApprovalHeadlinePart = { text: string; bold: boolean; name?: boolean };

/**
 * A name an agent chose, such as a flow's or a trigger's, shown as a chip of its
 * own and never inside quotation marks. Quotes only mark where a name ends if
 * the name cannot hold one, and an agent writes the flow, so a name holding a
 * closing quote could finish the card's sentence and start one of its own. In a
 * chip every character stays literal and the whole name stays visibly inside it;
 * `dir` and `unicode-bidi` keep a direction override in the name from reaching
 * the text around it.
 */
function AgentChosenName({ children }: { children: string }) {
  return (
    <code
      dir="ltr"
      data-vault-approval-name
      className="break-all rounded bg-muted px-1 py-0.5 font-mono text-[0.92em] font-medium [unicode-bidi:isolate]"
    >
      {children}
    </code>
  );
}

function VaultApprovalNoticeCard({ system }: { system: SystemNoticeMeta }) {
  const gateway = useGateway();
  const text = (key: string): string =>
    typeof system.data?.[key] === "string" ? (system.data[key] as string) : "";
  const event = text("event");
  const requestId = text("requestId");
  const itemName = text("itemName") || "Vault item";
  const itemKind = text("itemKind");
  const reviewPath = safeAppPath(system.data?.reviewPath);
  const reason = text("reason");
  const effect = text("effect") === "deny" ? "deny" : "allow";
  const decision = text("decision");
  // The runtime sets this on a pending request to use a provider API key.
  const canBill = system.data?.canBill === true;
  // A request whose recipient is a coding harness asks for a file it reads.
  const isFile = text("delivery") === "file";
  // A request whose recipient is a flow's webhook: the webhook gets the item,
  // only to check signatures, and the agent that asked does not.
  const webhookData = system.data?.flowWebhook;
  const flowWebhook =
    webhookData && typeof webhookData === "object" &&
    typeof (webhookData as { flow?: unknown }).flow === "string" &&
    typeof (webhookData as { trigger?: unknown }).trigger === "string"
      ? (webhookData as { flow: string; trigger: string })
      : undefined;
  // A request whose recipient is a Flowdown flow asking for a connected account.
  // `access` comes strictly from what the connected account itself allows.
  const flowConnectionData = system.data?.flowConnection;
  const flowConnection =
    flowConnectionData &&
    typeof flowConnectionData === "object" &&
    typeof (flowConnectionData as { flow?: unknown }).flow === "string"
      ? {
          flow: (flowConnectionData as { flow: string }).flow,
          access:
            (flowConnectionData as { access?: unknown }).access === "readonly" ||
            (flowConnectionData as { access?: unknown }).access === "readwrite" ||
            (flowConnectionData as { access?: unknown }).access === "unknown"
              ? ((flowConnectionData as { access: "readonly" | "readwrite" | "unknown" }).access)
              : ("unknown" as const),
        }
      : undefined;
  const actions = Array.isArray(system.data?.actions)
    ? (system.data.actions as unknown[]).filter((a): a is string => typeof a === "string")
    : [];
  const expiresAtMs =
    typeof system.data?.expiresAtMs === "number" ? system.data.expiresAtMs : undefined;
  // The follow-up entry rolls up over the request, so after a reload this is
  // the ONLY instant the card has. The runtime sends it with the `expired`
  // event for exactly that reason.
  const eventExpiredAtMs =
    typeof system.data?.expiredAtMs === "number" ? system.data.expiredAtMs : undefined;

  // The runtime sends structured ids; entries written before it did carry only
  // a composed "<id> in <project>" label. Transcripts are durable, so the old
  // shape has to keep rendering -- split it back rather than show a raw label
  // with a project UUID glued on in the headline.
  const splitLabel = (label: string): { id: string; project?: string } => {
    const at = label.lastIndexOf(" in ");
    return at > 0
      ? { id: label.slice(0, at), project: label.slice(at + 4) }
      : { id: label, project: undefined };
  };
  const requester = text("requesterId")
    ? { id: text("requesterId"), project: text("requesterProjectId") || undefined }
    : splitLabel(text("requesterLabel"));
  const recipient = text("recipientId")
    ? { id: text("recipientId"), project: text("recipientProjectId") || undefined }
    : splitLabel(text("recipientLabel"));

  // The entry carries the project ID, because the vault service has no config
  // to resolve names from. A UUID on a permission prompt tells the operator
  // nothing, so the name is resolved here, where the project list already is.
  const projectCtx = useProjectOptional();
  const agents = useAgentList();
  const projectName = (id: string | undefined): string | undefined => {
    if (!id) return undefined;
    return projectCtx?.projects.find((project) => project.id === id)?.name ?? id;
  };
  const agentDisplayName = (id: string | undefined): string | undefined => {
    if (!id) return undefined;
    return agents.find((agent) => agent.id === id)?.name?.trim() || id;
  };

  const [state, setState] = useState<
    "idle" | "running" | "approved" | "denied" | "expired" | "error"
  >(event === "resolved" ? (decision === "deny" ? "denied" : "approved") : "idle");
  const [detailsOpen, toggleDetails] = useStableToggle(`vault-approval:${requestId}`, false);

  useEffect(() => {
    if (event !== "requested" || !expiresAtMs) return;
    if (expiresAtMs <= Date.now()) {
      setState("expired");
      return;
    }
    const timer = window.setTimeout(() => setState("expired"), expiresAtMs - Date.now());
    return () => window.clearTimeout(timer);
  }, [event, expiresAtMs]);

  const decide = async (next: "approve" | "deny") => {
    if (!requestId) return;
    setState("running");
    try {
      await createVaultApi(gateway).decideAccessRequest(requestId, next);
      setState(next === "deny" ? "denied" : "approved");
    } catch {
      setState("error");
    }
  };

  const itemProjectId = text("itemProjectId") || undefined;
  const sourceProjectName = projectName(itemProjectId);
  const crossProject = Boolean(
    itemProjectId && recipient.project && itemProjectId !== recipient.project,
  );
  const canDecideInline =
    !crossProject &&
    canDecideVaultInline({
      waiting: event === "requested" && state === "idle",
      effect,
      itemKind,
    });
  const settled = state === "approved" || state === "denied";
  // A flow webhook only verifies signatures and does not bill like a provider API key.
  const showsBillingNote =
    canBill &&
    !flowWebhook &&
    event === "requested" &&
    effect === "allow" &&
    actions.includes("use") &&
    (state === "idle" || state === "running");
  const requesterDisplay = agentDisplayName(requester.id);
  const who = requesterDisplay || "An agent";
  const grants = actions.length ? actions.join(", ") : "access";
  const harnessName = acpHarnessDisplayName(recipient.id);
  const askedProject = projectName(recipient.project);
  const fileFor = vaultHarnessFileLabel(harnessName, askedProject);

  // The title is emphasis-carrying, not one flat string: the status word and
  // the names a person scans for are bold, the connective prose that holds the
  // sentence together is not. `b` marks a segment as one of the former.
  const b = (value: string) => ({ text: value, bold: true });
  const p = (value: string) => ({ text: value, bold: false });
  // `n` marks text an agent chose, which the card shows as a chip (`AgentChosenName`).
  const n = (value: string) => ({ text: value, bold: false, name: true });
  // "the webhook github-pr of the flow gh-pr-events in project Site": the
  // recipient the operator is granting, named the way the flow names it, with
  // the two names set apart as chips.
  const webhookName: ApprovalHeadlinePart[] = flowWebhook
    ? [
        p("the webhook "),
        n(flowWebhook.trigger),
        p(" of the flow "),
        n(flowWebhook.flow),
        ...(askedProject ? [p(" in project "), b(askedProject)] : []),
      ]
    : [];
  const webhookHeadline: ApprovalHeadlinePart[] =
    state === "approved"
      ? [b("Approved:"), p(" "), ...webhookName, p(" can verify signed deliveries with "), b(itemName)]
      : state === "denied"
        ? [b("Denied:"), p(" "), ...webhookName, p(" cannot verify with "), b(itemName)]
        : state === "expired"
          ? [b("Expired:"), p(" "), ...webhookName, p(" never got "), b(itemName)]
          : [b(who), p(" asks to let "), ...webhookName, p(" verify signed deliveries with "), b(itemName)];
  const flowRequesterIsSelf =
    Boolean(flowConnection) &&
    typeof requester.id === "string" &&
    requester.id.startsWith("flow:");
  const flowNameParts: ApprovalHeadlinePart[] = flowConnection
    ? [
        p("the flow "),
        n(flowConnection.flow),
        ...(askedProject ? [p(" in project "), b(askedProject)] : []),
      ]
    : [];
  const flowConnectionHeadline: ApprovalHeadlinePart[] =
    state === "approved"
      ? [b("Approved:"), p(" "), ...flowNameParts, p(" can use "), b(itemName)]
      : state === "denied"
        ? [b("Denied:"), p(" "), ...flowNameParts, p(" cannot use "), b(itemName)]
        : state === "expired"
          ? [b("Expired:"), p(" "), ...flowNameParts, p(" was not given "), b(itemName)]
          : flowRequesterIsSelf
            ? [
                p("The flow "),
                n(flowConnection!.flow),
                ...(askedProject ? [p(" in project "), b(askedProject)] : []),
                p(" asks to use "),
                b(itemName),
              ]
            : [b(who), p(" asks to let "), ...flowNameParts, p(" use "), b(itemName)];
  const fileHeadline: ApprovalHeadlinePart[] =
    state === "approved"
      ? [b("Approved:"), p(" "), b(fileFor), p(": "), b(itemName)]
      : state === "denied"
        ? [b("Denied:"), p(" "), b(fileFor), p(": "), b(itemName)]
        : state === "expired"
          ? [b("Expired:"), p(" "), b(fileFor), p(" was never given: "), b(itemName)]
          : [b(who), p(" asks for "), b(fileFor), p(": "), b(itemName)];
  const headline: ApprovalHeadlinePart[] = isFile
    ? fileHeadline
    : flowWebhook
      ? webhookHeadline
      : flowConnection
        ? flowConnectionHeadline
        : state === "approved"
      ? [b("Approved:"), p(" "), b(who), p(` can ${grants} `), b(itemName)]
      : state === "denied"
        ? [b("Denied:"), p(" "), b(who), p(" cannot use "), b(itemName)]
        : state === "expired"
          ? [b("Expired:"), p(" "), b(who), p(" never got "), b(itemName)]
          : effect === "deny"
            ? [b(who), p(" wants "), b(recipient.id || "an agent"), p(" blocked from "), b(itemName)]
            : reason
              ? [b(who), p(" needs approval for "), p(reason)]
              : [b(who), p(" needs approval to use "), b(itemName)];

  // A pending request for a harness's file says who can read it, whatever else
  // the card shows.
  const showsFileNote =
    isFile && event === "requested" && effect === "allow" && (state === "idle" || state === "running");
  const showsWebhookNote =
    Boolean(flowWebhook) && event === "requested" && effect === "allow" && (state === "idle" || state === "running");
  const showsFlowConnectionNote =
    Boolean(flowConnection) && event === "requested" && effect === "allow" && (state === "idle" || state === "running");
  const subline =
    state === "idle" && event === "requested"
      ? isFile || flowWebhook || flowConnection
        ? ""
        : `Requests ${grants} on ${itemName}${askedProject ? ` in ${askedProject}` : ""}`
      : settled
        ? state === "approved"
          ? "The agent was resumed."
          : "The agent was told."
        : "";

  const details: Array<[string, ReactNode]> = [
    flowConnection ? ["Account", itemName] : ["Item", itemKind ? `${itemName} (${itemKind})` : itemName],
    [
      "Requested by",
      flowRequesterIsSelf ? (
        <>
          The flow <AgentChosenName>{flowConnection!.flow}</AgentChosenName>
        </>
      ) : (
        requesterDisplay || "unknown"
      ),
    ],
    [
      "Access for",
      isFile
        ? `${harnessName} (harness agent)`
        : flowWebhook
          ? (
              <>
                The webhook <AgentChosenName>{flowWebhook.trigger}</AgentChosenName> of the flow{" "}
                <AgentChosenName>{flowWebhook.flow}</AgentChosenName>
              </>
            )
          : flowConnection
            ? (
                <>
                  The flow <AgentChosenName>{flowConnection.flow}</AgentChosenName>
                </>
              )
            : recipient.id || "unknown",
    ],
    ...(crossProject && sourceProjectName
      ? ([[flowConnection ? "Account project" : "Item project", sourceProjectName]] as Array<[string, ReactNode]>)
      : []),
    ...(askedProject
      ? ([[crossProject && flowConnection ? "Flow project" : "Project", askedProject]] as Array<[string, ReactNode]>)
      : []),
    [
      "Permissions",
      isFile
        ? "A file, for as long as the harness's session lasts"
        : flowWebhook
          ? "Verify signed deliveries (use)"
          : flowConnection
            ? vaultFlowConnectionAccessLabel(flowConnection.access)
            : grants,
    ],
    ...(effect === "deny" ? ([["Effect", "block"]] as Array<[string, ReactNode]>) : []),
    ...(reason ? ([["Reason", reason]] as Array<[string, ReactNode]>) : []),
  ];

  const settledBadly = state === "denied" || state === "expired" || state === "error";
  return (
    <Notice
      thread
      tone={state === "approved" ? "success" : settledBadly || (state === "idle" && event === "requested") ? "warning" : "neutral"}
      accent={state === "approved" || settledBadly}
      role="status"
      data-vault-approval-state={state === "idle" ? event : state}
      data-vault-approval-request={requestId}
    >
      {state === "approved" ? (
        <CheckCircle aria-hidden="true" />
      ) : state === "idle" && event === "requested" ? (
        <Clock aria-hidden="true" />
      ) : (
        <KeyRound aria-hidden="true" />
      )}
      <div className="min-w-0">
        <p
          className="leading-snug text-foreground"
          data-vault-approval-headline
        >
          {headline.map((part, index) =>
            part.name ? (
              <AgentChosenName key={index}>{part.text}</AgentChosenName>
            ) : (
              <span key={index} className={part.bold ? "font-semibold" : undefined}>
                {part.text}
              </span>
            ),
          )}
        </p>
        {subline ? (
          <p className="mt-0.5 text-muted-foreground" data-vault-approval-subline>
            {subline}
          </p>
        ) : null}
        {showsFileNote ? (
          <p className="mt-0.5 text-muted-foreground" data-vault-approval-file>
            {vaultHarnessFileNote(harnessName)}
          </p>
        ) : null}
        {showsWebhookNote ? (
          <p className="mt-0.5 text-muted-foreground" data-vault-approval-webhook>
            {VAULT_WEBHOOK_NOTE}
          </p>
        ) : null}
        {showsFlowConnectionNote ? (
          <p className="mt-0.5 text-muted-foreground" data-vault-approval-flow-connection>
            {VAULT_FLOW_CONNECTION_NOTE}
          </p>
        ) : null}
        {crossProject && sourceProjectName && askedProject && event === "requested" && (state === "idle" || state === "running") ? (
          <p className="mt-0.5 text-muted-foreground" data-vault-approval-cross-project>
            <span className="font-medium text-foreground">Cross-project access:</span> this{" "}
            {flowConnection ? "connected account" : "item"} belongs to project {sourceProjectName} and this request
            grants access in project {askedProject}. Review it in the Vault.
          </p>
        ) : null}
        {/* A yes to use a provider key lets the agent's own commands spend on
            the account, outside the "Needs your OK" check, so a pending card
            says so. A decided card does not repeat it. */}
        {showsBillingNote ? (
          <p className="mt-0.5 text-muted-foreground" data-vault-approval-bills>
            <span className="font-medium text-foreground">{VAULT_BILL_NOTE_LEAD}</span>{" "}
            {VAULT_BILL_NOTE_REST}
          </p>
        ) : null}
        {state === "error" ? (
          <p className="mt-0.5 text-destructive">
            This request expired or the decision could not be saved. Review it in the Vault.
          </p>
        ) : null}
        {/* The decision gets its own row and full-size controls. Sharing a
            line with Details and the review link made the two things that
            actually commit something look like three peers. */}
        {canDecideInline ? (
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void decide("approve")}
              className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-primary px-3.5 text-xs font-medium text-primary-foreground hover:bg-primary/90"
            >
              <ShieldCheck className="h-3.5 w-3.5" />
              Approve
            </button>
            <button
              type="button"
              onClick={() => void decide("deny")}
              className="inline-flex h-8 items-center rounded-lg border border-border bg-card px-3.5 text-xs font-medium text-foreground hover:bg-accent"
            >
              Deny
            </button>
          </div>
        ) : null}
        <div className="mt-3 flex items-center justify-between gap-3">
          <button
            type="button"
            onClick={toggleDetails}
            aria-expanded={detailsOpen}
            className="inline-flex items-center gap-1 rounded-lg py-1 text-xs font-medium text-muted-foreground hover:text-foreground"
          >
            {detailsOpen ? (
              <ChevronDown className="h-3.5 w-3.5" />
            ) : (
              <ChevronRight className="h-3.5 w-3.5" />
            )}
            Details
          </button>
          {reviewPath ? (
            <Link
              to={reviewPath}
              className="shrink-0 text-xs font-medium text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
            >
              Review in Vault
            </Link>
          ) : null}
        </div>
        <AnimatedCollapse open={detailsOpen}>
          <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 border-t border-border pt-3 text-xs text-foreground/75">
            {details.map(([label, value]) => (
              <Fragment key={label}>
                <dt className="text-muted-foreground">{label}</dt>
                <dd className="min-w-0 break-words">{value}</dd>
              </Fragment>
            ))}
          </dl>
        </AnimatedCollapse>
      </div>
    </Notice>
  );
}

/** Whether this entry has an intentional SystemNoticeStrip treatment.
 * Catch-all system notices are matched by their emitter metadata so a
 * model-only sibling never becomes visible by accident (`isVisibleSystemNotice`). */
function hasExplicitNoticeStrip(system: SystemNoticeMeta): boolean {
  if (
    system.type === "gateway-restart" ||
    system.type === "gateway-restart-released" ||
    system.type === "resource-pressure"
  ) {
    return true;
  }
  return isVisibleSystemNotice(system);
}

/**
 * News that also asks something of the person or says how to change it, so it never folds: a question a restart left
 * open, a chat that runs elsewhere or on another account than expected, a model that isn't used. Told by the source,
 * since it is all sent as `info`.
 */
const NOTICE_SOURCES_KEPT_WHOLE: ReadonlySet<unknown> = new Set([
  "operator-question-open",
  "account-pools",
  "ignored-rule-model",
  "model-not-used",
]);
const keptWhole = (system: SystemNoticeMeta) => NOTICE_SOURCES_KEPT_WHOLE.has(system.data?.source);

const DISK_SAFEGUARD_NOTICE_TITLE = "Work stopped: disk space critically low";
const DISK_SAFEGUARD_NOTICE_BODY =
  "Agent-owned work has stopped to protect the remaining disk space. Use one main agent to coordinate recovery; main chats remain available for that purpose. Other sessions can continue after the safeguard clears.";
/**
 * What the operator is told when the instance took the turn away.
 *
 * The server no longer claims the model chose to stop (#546), and the card must
 * not undo that by claiming something equally untrue about what happens next.
 * A RESTART is coming back on its own, so inviting a retry is honest. A STOP
 * may not be — telling someone to send again shortly, when nothing returns
 * until a human starts the instance, is the same defect one layer down.
 *
 * Both keep "the agent knows what happened": that was the reassurance the
 * original single string carried, and it is true either way. Only the
 * what-to-do-next half differs, which is the half that can lie.
 */
const GATEWAY_INTERRUPTION_NOTICE_TEXT = {
  restart:
    "The runtime restarted mid-response. The agent knows what happened, and you can send again in a moment.",
  stop:
    "The installation stopped mid-response, so this turn was cut short. The agent knows what happened. It will answer when the installation is running again.",
  // #776: boot recovery started no turn, so nothing is running and the agent
  // has not read the notice yet. The conversation is intact.
  recoveryStopped:
    "The runtime kept restarting while it resumed this response, so it stopped resuming it automatically. The conversation is kept. Send a message to continue, or its lead can release it.",
  // The same session looping again after a release (A-1125-32): only the operator can release it now.
  recoveryStoppedAgain:
    "The runtime kept restarting while it resumed this response, so it stopped resuming it automatically. The conversation is kept. Send a message to continue.",
  // #813: the installation came back more than a day after the turn was cut
  // short, so boot recovery started no turn.
  resumeExpired:
    "The installation was down for more than a day after this response was cut short, so it was not resumed automatically. The conversation is kept. Send a message to continue.",
  // The boot did start the turn again, and that turn failed (runtime
  // gateway-restart-resume-failed.ts). A model switch cannot help, so the card
  // offers the retry itself.
  resumeFailed:
    "The runtime restarted mid-response, and resuming this response failed. The conversation and the work so far are kept.",
  // The coding harness heartbeat (runtime gateway/harness-heartbeat.ts) sent a
  // coding session on again. It is the restart's entry, but a restart is not
  // what happened: nothing had been running for the session, or it waited for
  // an account limit to reset.
  resumedOrphan:
    "This coding session was cut off and nothing had resumed it, so it was resumed now. The agent knows what happened.",
  resumedReset:
    "This coding session waited for an account limit to reset, and was resumed now that it has. The agent knows what happened.",
} as const;

/** A session above this one lifted its restart-loop pause (A-1125-32): the entry's own text is the model's, this is the person's. */
const GATEWAY_RELEASED_NOTICE_TEXT =
  "A session above this one released it from the restart-loop pause, so it is resuming.";

/** Pre-#546 entries and the boot-recovery path carry no `interruptedBy`, and
 *  they are already sitting in transcripts. They keep the original wording
 *  rather than being retro-labelled with a cause nobody recorded. */
const GATEWAY_RESTART_NOTICE_TEXT =
  "The runtime restarted mid-response, the agent is aware of the situation";

function gatewayInterruptionText(data: Record<string, unknown> | undefined): string {
  if (data?.recoveryStopped === true) {
    return data.loopedAfterRelease === true
      ? GATEWAY_INTERRUPTION_NOTICE_TEXT.recoveryStoppedAgain
      : GATEWAY_INTERRUPTION_NOTICE_TEXT.recoveryStopped;
  }
  if (data?.resumeExpired === true) return GATEWAY_INTERRUPTION_NOTICE_TEXT.resumeExpired;
  if (data?.resumedBy === "orphan") return GATEWAY_INTERRUPTION_NOTICE_TEXT.resumedOrphan;
  if (data?.resumedBy === "reset") return GATEWAY_INTERRUPTION_NOTICE_TEXT.resumedReset;
  const interruptedBy = data?.interruptedBy;
  // "restart" is reserved and not emitted yet -- only the abort path sets
  // "stop" today. Kept because the distinction is the point of the field, and
  // a branch that appears with its first emitter is worse than one waiting for
  // it.
  if (interruptedBy === "restart") return GATEWAY_INTERRUPTION_NOTICE_TEXT.restart;
  if (interruptedBy === "stop") return GATEWAY_INTERRUPTION_NOTICE_TEXT.stop;
  return GATEWAY_RESTART_NOTICE_TEXT;
}

type ModelFallbackNoticeParts = {
  /** The human line: what the router did. */
  transition: string;
  /** What went wrong, in words meant for a reader. Shown on the card face:
   *  the operator asked for it there ("it shuold say want went wrong"), and
   *  removing it -- which is what e2999abaf did while fixing a raw string
   *  leaking into the title -- took information off the card instead of
   *  composing it. Presentability of this string is the runtime's job, not the
   *  UI's; a surface that hides data it distrusts is fixing the wrong layer. */
  reason: string;
  /** The provider's / router's raw string, for the disclosure only. */
  technical: string;
  /** `provider/model` that actually served, when known. The face names it in
   *  catalogue words. */
  served: string;
};

const MODEL_FALLBACK_ATTEMPT_PREFIX = "Attempting model fallback from ";
const MODEL_FALLBACK_COMPLETE_PREFIX = "Model fell back from ";

function readFallbackDataString(data: Record<string, unknown> | undefined, key: string): string {
  const value = data?.[key];
  return typeof value === "string" ? value.trim() : "";
}

/** `provider/model` in the catalogue's words (the row's name), falling back
 *  to the bare id when the catalogue does not carry it. Read from the model
 *  list the client already holds -- no lookup, nothing new on the wire. */
const isPlanModelDisplayName = (name: string): boolean => /\((?:(?:Coding|Token) Plan|subscription)\)\s*$/i.test(name);

export function friendlyModelRef(ref: string, catalogue: ModelChoice[]): string {
  const slash = ref.indexOf("/");
  const provider = slash < 0 ? "" : ref.slice(0, slash);
  const id = slash < 0 ? ref : ref.slice(slash + 1);
  const exact = catalogue.find((m) => (provider ? m.provider === provider : true) && m.id === id);
  if (exact) return displayModelName(exact);
  const tailSlash = id.lastIndexOf("/");
  const innerProvider = tailSlash > 0 ? id.slice(0, tailSlash) : "";
  const bare = tailSlash >= 0 ? id.slice(tailSlash + 1) : id;
  const inner = innerProvider ? catalogue.find((m) => m.provider === innerProvider && m.id === bare) : undefined;
  if (inner && !isPlanModelDisplayName(displayModelName(inner))) return displayModelName(inner);
  const names = new Set(
    catalogue
      .filter((m) => m.id === bare && !isPlanModelDisplayName(displayModelName(m)))
      .map((m) => displayModelName(m)),
  );
  return names.size === 1 ? [...names][0] : bare || ref;
}

function splitModelFallbackNotice(
  text: string,
  data: Record<string, unknown> | undefined,
  catalogue: ModelChoice[],
): ModelFallbackNoticeParts | null {
  const trimmed = text.trim();
  const prefix = trimmed.startsWith(MODEL_FALLBACK_COMPLETE_PREFIX)
    ? MODEL_FALLBACK_COMPLETE_PREFIX
    : trimmed.startsWith(MODEL_FALLBACK_ATTEMPT_PREFIX)
      ? MODEL_FALLBACK_ATTEMPT_PREFIX
      : undefined;

  const from = [
    readFallbackDataString(data, "fromProvider"),
    readFallbackDataString(data, "fromModel"),
  ]
    .filter(Boolean)
    .join("/");
  const to = [readFallbackDataString(data, "toProvider"), readFallbackDataString(data, "toModel")]
    .filter(Boolean)
    .join("/");
  const structuredReason = stripLeadingWarningEmoji(readFallbackDataString(data, "reason")).trim();
  // Operator intent gets calm substitution framing, never recovery language:
  // "Attempting model fallback" on a model the operator deliberately ignored
  // presented a working substitution as an outage (#496). Keyed on structured
  // data, not prose, so a reworded runtime sentence cannot re-alarm the card.
  if (from && to && readFallbackDataString(data, "cause") === "operator_intent") {
    // The SENTENCE comes from the runtime (`detail`, owned once in canon), not
    // from the UI reconstructing prose out of a cause code. The old hard-coded
    // "you've ignored ${from}" was keyed on cause alone, so a provider-off
    // displacement -- also operator intent, different reason -- wore the ignore
    // wording and told the operator something untrue about their own action.
    //
    // Rows written before that field fall back to the structured reason, which
    // stays honest across causes ("Switched off by you: <provider>/<model>").
    // Never reinstate a default sentence here: a row whose cause is intent but
    // whose reason is something other than an ignore must not be narrated as one.
    const detail = readFallbackDataString(data, "detail");
    return {
      // NOT "Fallen back": #496 ruled that an operator's own displacement gets
      // calm substitution framing, never recovery language. The operator's
      // "it should simply say 'fallen back to the model'" was said looking at
      // a FAILURE card; applying it here would re-frame their own choice as an
      // outage, which is the exact defect #496 fixed.
      transition: `Serving from ${friendlyModelRef(to, catalogue)}`,
      reason: detail || (structuredReason ? `${structuredReason}: ${from}` : from),
      served: to,
      // Nothing demoted on this path: an intent reason is a sentence about the
      // operator's own action ("Switched off by you: <provider>/<model>"),
      // composed in canon, not a provider fault code.
      technical: "",
    };
  }
  if (from && to && structuredReason) {
    return {
      // "Fallen back to <model>", the operator's own words for this card, and
      // the friendly name the rest of the product uses -- not the wire id.
      transition: `Fallen back to ${friendlyModelRef(to, catalogue)}`,
      // Back on the face. It was briefly demoted to the disclosure to stop a
      // fault code reading as the card's title; the title is a constant now,
      // so the reason can say what went wrong where it is read.
      reason: structuredReason,
      technical: structuredReason,
      served: to,
    };
  }
  if (!prefix) return null;

  const toIndex = trimmed.indexOf(" to ", prefix.length);
  const reasonStart = trimmed.indexOf(" (", toIndex + 4);
  const withoutFinalPeriod = trimmed.endsWith(".") ? trimmed.slice(0, -1) : trimmed;
  if (toIndex <= prefix.length || reasonStart <= toIndex + 4 || !withoutFinalPeriod.endsWith(")")) {
    return null;
  }

  const transition = trimmed.slice(0, reasonStart).trim();
  const reason = stripLeadingWarningEmoji(withoutFinalPeriod.slice(reasonStart + 2, -1)).trim();
  // Legacy prose with no structured data: `to` is unknown, so the face cannot
  // be recomposed as "Fallen back to X" without inventing a model. The
  // runtime's own transition sentence stands, and the reason goes back beside
  // it where it was before e2999abaf.
  return transition && reason ? { transition, reason, technical: reason, served: "" } : null;
}

/** A non-error system entry (model-fallback, gateway-restart, notice): a small
 *  muted strip with a severity-toned icon. */
/** One row of the per-turn candidate walk. Rendered in the order the runtime
 *  gives it and never re-sorted: the order IS the information -- it is what
 *  was tried, in the sequence it was tried. */
type FallbackTraceRow = {
  ref?: unknown;
  outcome?: unknown;
  reason?: unknown;
  until?: unknown;
  /** A measured detail behind the reason, e.g. "context window 400k can't hold
   *  this thread (~620k tokens)". Optional. */
  note?: unknown;
};

/** One clause of the WHY, already worded by canon. `cause` separates the models
 *  whose failure CAUSED the displacement from incidental skips that happened to
 *  be in the walk -- the live bug was a card leading with an incidental skip
 *  (kimi/k3 not in catalogue) while omitting the model that actually failed. */
type FallbackErrorRow = {
  ref?: unknown;
  reason?: unknown;
  text?: unknown;
  cause?: unknown;
};

function readTrace(data: Record<string, unknown> | undefined): FallbackTraceRow[] {
  const raw = data?.trace;
  return Array.isArray(raw) ? (raw as FallbackTraceRow[]) : [];
}

function readErrors(data: Record<string, unknown> | undefined): FallbackErrorRow[] {
  const raw = data?.errors;
  return Array.isArray(raw) ? (raw as FallbackErrorRow[]) : [];
}


/** "What you can do" -- the one line that tells a reader how to get out of it.
 *
 *  Rendering the structured rows AND the `why` prose says every failure twice;
 *  rendering only the rows would drop the remedy the prose carried. So it is
 *  read as its own field, with a fallback for rows written before that field
 *  existed: a split on the literal marker the canon composer always emitted,
 *  which is fixed by the wire contract rather than guessed from prose.
 *
 *  The fallback stays because old rows do not get rewritten -- not because the
 *  field is in doubt. Both paths fail open: no field and no marker means no
 *  line, and nothing else changes. */
const REMEDY_MARKER = "What you can do:";

function stripRemedyMarker(sentence: string): string {
  const at = sentence.indexOf(REMEDY_MARKER);
  return at < 0 ? sentence.trim() : sentence.slice(at + REMEDY_MARKER.length).trim();
}

function readRemedy(data: Record<string, unknown> | undefined, why: string): string {
  const field = readFallbackDataString(data, "remedy");
  // The field is described as the complete sentence, which may or may not carry
  // the "What you can do:" lead-in depending on how the composer emits it. The
  // UI draws that label itself, so the lead-in is stripped either way rather
  // than gambling on which -- the failure mode of guessing wrong is a card that
  // reads "What you can do: What you can do: …".
  if (field) return stripRemedyMarker(field);
  return stripRemedyMarker(why) === why.trim() ? "" : stripRemedyMarker(why);
}

/**
 * "Why am I seeing this?" -- collapsed by default, so nobody who does not care
 * sees more than they do today.
 *
 * Everything inside comes from the event: `why` is one sentence-complete string
 * composed in canon, and `trace` is the ordered candidate walk. The UI renders
 * and never composes, for the reason the ignore/provider-off mix-up taught --
 * prose assembled here from codes says the wrong thing the moment a new cause
 * appears. When `why` is absent (rows written before the field) the affordance
 * does not appear at all, rather than opening onto a thinner reconstruction.
 */
const WhyExplainer = ({
  data,
  technical,
}: {
  data?: Record<string, unknown>;
  /** The provider's / router's own words for the failure. Never rendered in the
   *  card body: it is machine text ("injected fault fault-7: overloaded on
   *  account:openai-codex:5eed0005 …") and it was leaking into the place a
   *  reader looks first. It belongs here, behind a disclosure, where someone
   *  who wants it can find it. */
  technical?: string;
}) => {
  const [open, setOpen] = useState(false);
  const why = readFallbackDataString(data, "why");
  const raw = technical?.trim() ?? "";
  const errors = readErrors(data);
  if (!why && !raw && errors.length === 0) return null;
  const trace = readTrace(data);
  const remedy = readRemedy(data, why);
  // The prose says the same failures the rows do. With rows, it would be the
  // second telling; without them, it is the only one.
  const showProse = !!why && errors.length === 0;
  return (
    <div className="mt-1.5">
      <button
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        aria-expanded={open}
        className="inline-flex items-center gap-1 text-[11px] text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
      >
        <ChevronRight className={cn("h-3 w-3 transition-transform", open && "rotate-90")} />
        {/* The label promises only what the panel can deliver. With a composed
            `why` it answers the question; with nothing but the raw string it
            would be an instrument that claims an explanation and shows a fault
            code. */}
        {why || errors.length > 0 ? "Why am I seeing this?" : "Technical details"}
      </button>
      <Collapsible open={open}>
        <CollapsibleContent>
          <div className="mt-1.5 space-y-2 rounded border border-border bg-muted/30 px-2.5 py-2">
            {showProse && (
              <p className="break-words whitespace-pre-wrap text-[11px] leading-relaxed text-foreground/80">
                {why}
              </p>
            )}
            {errors.length > 0 && (
              /* WHY: one line per model, in the order canon ranked them. The UI
                 does NOT re-rank -- causes-first is the fix for the live bug and
                 it belongs where the causes are known. Incidental skips render
                 subordinate to causes so the eye lands on the one that mattered,
                 which is a weight difference, not a hiding: both are readable. */
              <div className="space-y-1">
                <div className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
                  Why
                </div>
                <ul className="space-y-0.5">
                  {errors.map((row, index) => {
                    const clause = typeof row.text === "string" ? row.text : "";
                    if (!clause) return null;
                    return (
                      <li
                        key={`${typeof row.ref === "string" ? row.ref : index}-${index}`}
                        className={cn(
                          "break-words text-[11px] leading-relaxed",
                          row.cause === false ? "text-muted-foreground" : "text-foreground/80",
                        )}
                      >
                        {clause}
                      </li>
                    );
                  })}
                </ul>
              </div>
            )}
            {trace.length > 0 && errors.length > 0 && (
              <div className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
                To
              </div>
            )}
            {trace.length > 0 && (
              <ol className="space-y-1">
                {trace.map((row, index) => {
                  const ref = typeof row.ref === "string" ? row.ref : "";
                  const outcome = typeof row.outcome === "string" ? row.outcome : "";
                  const reason = typeof row.reason === "string" ? row.reason : "";
                  const until = typeof row.until === "number" ? row.until : undefined;
                  const note = typeof row.note === "string" ? row.note.trim() : "";
                  return (
                    <li
                      key={`${ref}-${index}`}
                      className="flex flex-wrap items-baseline gap-x-1.5 text-[11px] text-muted-foreground"
                      /* The code stays reachable on hover rather than printed.
                         Nothing is lost when a row has no canon phrase -- it is
                         just not shouted at someone reading the walk. */
                      title={reason || undefined}
                    >
                      <span
                        className={cn(
                          "font-mono",
                          outcome === "served" ? "text-foreground/80" : "line-through",
                        )}
                      >
                        {ref}
                      </span>
                      {outcome && <span>{outcome}</span>}
                      {/* No reason here, and no note when WHY is carrying them.
                          The walk answers WHAT WAS TRIED AND IN WHAT ORDER; the
                          words belong to WHY, said once. Printing the code was
                          the operator's complaint ("failed (unknown)", and
                          "(no_usable_account)" with the newer reasons), and
                          repeating canon's phrase here instead just moved the
                          problem from code-speak to saying it twice.

                          Older rows have no WHY, so their note still renders --
                          it is the only plain-words account they carry. */}
                      {note && errors.length === 0 && <span className="basis-full">{note}</span>}
                      {until !== undefined && <span>until {formatAvailabilityUntil(until)}</span>}
                    </li>
                  );
                })}
              </ol>
            )}
            {remedy && !showProse && (
              /* Kept when the rows replace the prose that carried it. Without
                 this the panel would explain the failure and say nothing about
                 getting out of it. */
              <p className="break-words text-[11px] leading-relaxed text-foreground/80">
                <span className="font-semibold">What you can do: </span>
                {remedy}
              </p>
            )}
            {raw && (
              <p className="break-words whitespace-pre-wrap font-mono text-[11px] leading-relaxed text-muted-foreground">
                {raw}
              </p>
            )}
          </div>
        </CollapsibleContent>
      </Collapsible>
    </div>
  );
};

const SystemNoticeStrip = ({
  severity,
  title,
  text,
  detail,
  headline = false,
  role,
  explain,
  technical,
  action,
  fold = severity === "info",
}: {
  severity: "info" | "warn" | "error";
  /** Names the FAMILY this card belongs to, not this instance -- "Player One Routing"
   *  for every card about the router choosing a model. The operator asked for
   *  it by name after a raw fault string turned up where a title should be:
   *  "Call it 'Player One Routing'". A constant title is the thing a raw string can
   *  never displace. */
  title?: string;
  text: string;
  detail?: string;
  headline?: boolean;
  role?: "status";
  /** Event data carrying `why` / `trace`; the affordance renders only when
   *  `why` is present. */
  explain?: Record<string, unknown>;
  /** Machine text for the disclosure -- see WhyExplainer's `technical`. */
  technical?: string;
  /** One way on from the notice, under its words (a folder to open). */
  action?: ReactNode;
  /** One line, the rest behind an arrow. News folds; what needs the person keeps its words in view, unless its caller
   *  says the head line is enough. A notice with an action or its own disclosure never folds. */
  fold?: boolean;
}) => {
  // The notice surface (components/ui/notice.tsx), as ErrorBubbleCard wears it:
  // the warning tone and its bar for anything that needs attention, with the
  // solid WarningSign instead of a thin stroke icon. Info notices stay neutral
  // with a bell.
  const attention = severity !== "info";
  // A headline with no family title is the notice's head; under a title it is
  // the line beneath it.
  const head = headline && !title;
  const look = { tone: attention ? "warning" : "neutral", accent: attention, role } as const;
  const icon = attention ? <WarningSign /> : <Bell aria-hidden="true" />;
  if (fold && !action && !explain && !technical) {
    const words = stripLeadingWarningEmoji(text);
    const more = detail && stripLeadingWarningEmoji(detail);
    if (title) return <FoldingNotice {...look} icon={icon} label={title} words={words} more={more} />;
    if (head) return <FoldingNotice {...look} icon={icon} label={words} more={more} />;
    if (!more) {
      return (
        <Notice thread {...look}>
          {icon}
          <FoldingText text={words} />
        </Notice>
      );
    }
  }
  return (
    <Notice thread {...look}>
      {icon}
      {/* One body, not two branches. The title/text/detail rows each render
          when they have something to say, so adding the family title did not
          need a third arrangement of the same three lines. */}
      {title && <NoticeTitle>{title}</NoticeTitle>}
      {head ? (
        <NoticeTitle className="whitespace-pre-wrap">{stripLeadingWarningEmoji(text)}</NoticeTitle>
      ) : (
        <NoticeText className="whitespace-pre-wrap">{stripLeadingWarningEmoji(text)}</NoticeText>
      )}
      {detail && <NoticeText className="whitespace-pre-wrap">{stripLeadingWarningEmoji(detail)}</NoticeText>}
      <WhyExplainer data={explain} technical={technical} />
      {action && <div className="mt-1">{action}</div>}
    </Notice>
  );
};

/** A restart's resume that failed: what happened, why, and a Retry that sends
 *  "continue" as the Continue on a run that did not finish does. */
const GatewayResumeFailedNotice = ({ data }: { data?: Record<string, unknown> }) => {
  const sendRef = useChatModelSendRef();
  const reason = typeof data?.rawError === "string" && data.rawError.trim() ? data.rawError.trim() : undefined;
  return (
    <SystemNoticeStrip
      severity="warn"
      text={GATEWAY_INTERRUPTION_NOTICE_TEXT.resumeFailed}
      detail={reason ? `Why: ${reason}` : undefined}
      action={
        <button
          type="button"
          onClick={() => sendRef.current?.("continue", "continue")}
          className="inline-flex items-center px-2 py-1 rounded-lg border border-info/30 bg-info/5 text-info text-[11px] font-medium hover:bg-info/10 transition-colors"
        >
          Retry
        </button>
      }
    />
  );
};

/** A voice call that a provider's terminal error ended (VoiceOrb's terminal handler): what happened, and a
 *  "Fix voice calling" that asks the agent to sort it out. Only the operator's click sends it: the call used to send
 *  it by itself, as the operator's turn, the moment the call ended. */
const VoiceCallEndedNotice = ({
  data,
  text,
  severity,
}: {
  data?: Record<string, unknown>;
  text: string;
  severity: SystemNoticeMeta["severity"];
}) => {
  const sendRef = useVoiceSendRef();
  const agentId = typeof data?.agentId === "string" && data.agentId.trim() ? data.agentId.trim() : undefined;
  const message = text.replace(/^Voice call ended:\s*/, "").trim() || text;
  return (
    <SystemNoticeStrip
      severity={severity}
      text={text}
      action={
        <button
          type="button"
          onClick={() => {
            const request = voiceRepairRequest(message, agentId);
            sendRef.current?.(request.text, request.extraSystemPrompt, request.displayText);
          }}
          className="inline-flex items-center px-2 py-1 rounded-lg border border-info/30 bg-info/5 text-info text-[11px] font-medium hover:bg-info/10 transition-colors"
        >
          Fix voice calling
        </button>
      }
    />
  );
};

/** A command the agent confirmed itself ran (runtime exec-confirm/record.ts): what ran, and the agent's reason. */
const ExecConfirmedNotice = ({ data, text }: { data?: Record<string, unknown>; text: string }) => {
  const read = (key: string) => (typeof data?.[key] === "string" ? (data[key] as string) : "");
  const command = read("command");
  const reason = read("reason");
  return (
    <SystemNoticeStrip
      severity="info"
      title={read("classId") === "recursive-force-delete" ? "Confirmed delete" : "Confirmed command"}
      text={command ? `Ran ${command}` : text}
      detail={reason ? `Reason: ${reason}` : undefined}
      role="status"
    />
  );
};

const AgentConfirmedNotice = ({ data, text }: { data?: Record<string, unknown>; text: string }) => {
  const read = (key: string) => (typeof data?.[key] === "string" ? (data[key] as string) : "");
  // A sandboxed session's record names a stand-in in `summary`; the operator reads the account's own id.
  const summary = read("operatorSummary") || read("summary");
  const reason = read("reason");
  return (
    <SystemNoticeStrip
      severity="info"
      title="Confirmed"
      text={summary ? `The agent confirmed ${summary}` : text}
      detail={reason ? `Reason: ${reason}` : undefined}
      role="status"
    />
  );
};

/** Conversation-mode transition shared by live voice and webchat Speak back.
 *  A telephone call's markers (a started entry naming a line, provider and
 *  direction; an ended entry paired to it by call id in the loaded transcript)
 *  render the call block from TelephoneCallCard instead; a browser call, and
 *  an ended entry whose start is not loaded, keep this card unchanged. */
const ModeChangeNoticeCard = ({ text, data }: { text: string; data?: Record<string, unknown> }) => {
  const telephony = useContext(TelephonyCallsContext);
  const phoneStart = readTelephonyCallStart({ type: "mode-change", data });
  if (phoneStart) return <TelephoneCallStartedCard start={phoneStart} />;
  const callState = readCallStateEvent({ type: "mode-change", data });
  if (callState?.event === "call-ended") {
    const record = telephony.index.calls.get(callState.callId);
    if (record?.ended) return <TelephoneCallEndedCard record={record} />;
  }
  const mode = typeof data?.mode === "string" ? data.mode : "";
  const enabled = data?.enabled === true;
  const isSpeakBack = mode === "speak-back";
  const Icon = mode === "live-voice" ? AudioLines : Volume2;
  return (
    <Notice
      thread
      tone={enabled ? "info" : "neutral"}
      accent={enabled}
      role="status"
      data-conversation-mode={mode || undefined}
      data-enabled={enabled ? "true" : "false"}
    >
      <Icon aria-hidden="true" />
      <NoticeText>{text}</NoticeText>
    </Notice>
  );
};

/** A tool-failure guard stepped in (loop STOP / circuit-breaker abort / auto-load
 *  cap). Rendered as a calm, protective notice — a shield icon and a neutral/blue
 *  accent, deliberately NOT the amber error/abort styling — because the platform
 *  protected the run rather than something failing. */
const GuardedNoticeCard = ({ text, data }: { text: string; data?: Record<string, unknown> }) => {
  const toolName = typeof data?.toolName === "string" ? (data.toolName as string) : undefined;
  return (
    <FoldingNotice
      tone="info"
      accent
      icon={<ShieldCheck aria-hidden="true" />}
      label="Platform stepped in"
      words={stripLeadingWarningEmoji(text)}
      more={
        toolName && (
          <>
            Tool: <span className="font-mono">{toolName}</span>
          </>
        )
      }
    />
  );
};

const CONNECTION_FAILURE_STATUSES = new Set(["failed", "denied", "expired", "error"]);

/** The durable first-run trigger. It is deliberately compact: the onboarding
 * conversation itself provides the detail, while this row makes the automatic
 * start visible and distinguishable from an operator message. */
const OnboardingKickoffCard = () => {
  // Their card's name when sign-up gave one, so it matches the greeting under it; "Player One" until they have one.
  const { displayName } = useOperatorIdentity();
  return (
    <Notice thread tone="info" accent data-onboarding-kickoff="true">
      <Sparkles aria-hidden="true" />
      <NoticeTitle>Welcome {displayName}!</NoticeTitle>
    </Notice>
  );
};

function AudioTranscriptReadyCard({ data }: { data?: Record<string, unknown> }) {
  const transcriptPath = typeof data?.path === "string" ? data.path.trim() : "";
  const bytes = data?.bytes;
  if (
    !transcriptPath ||
    typeof bytes !== "number" ||
    !Number.isSafeInteger(bytes) ||
    bytes < 0
  ) {
    return null;
  }
  const audioCount =
    typeof data?.audioCount === "number" &&
    Number.isSafeInteger(data.audioCount) &&
    data.audioCount > 0
      ? data.audioCount
      : 1;
  const size =
    bytes < 1024
      ? `${bytes.toLocaleString()} bytes`
      : `${Math.ceil(bytes / 1024).toLocaleString()} KiB`;

  return (
    <FoldingNotice
      tone="info"
      accent
      role="status"
      data-audio-transcript-ready="true"
      icon={<AudioLines aria-hidden="true" />}
      label="Audio transcript ready"
      words={`${audioCount > 1 ? `${audioCount} recordings, ` : ""}${size} saved for the agent`}
      more={<span className="break-all font-mono text-[12px]">{transcriptPath}</span>}
    />
  );
}

/** What Arc does about a task refused for unreadable settings (`cron/owner-notice.ts`); a value not known here promises nothing. */
function settingsRetryWords(retry: unknown): string {
  switch (retry) {
    case "scheduled":
      return "Nothing was started, and Arc will try it again by itself.";
    case "switched-off":
      return "Nothing was started. The task is switched off, so run it from its page if you still need it.";
    case "scheduler-off":
      return "Nothing was started. Scheduled tasks are switched off on this Arc, so run it from its page if you still need it.";
    default:
      return "Nothing was started.";
  }
}

/** A calm adapter/account status card. OAuth callbacks use this typed entry so
 *  connection state is visible without pretending that the system was a user. */
/**
 * A scheduled task broke, or came back.
 *
 * Built from the entry's data rather than its text, because the text is written
 * for the model (it ends by asking the agent to relay it) and this card is for
 * the person. It exists at all because the agent's relayed sentence needs a
 * model turn to land, and the commonest reason every schedule on a tenant fails
 * at once is that models are not answering -- which is precisely when the owner
 * most needs to see something.
 */
const ScheduledTaskAlertCard = ({
  severity,
  data,
}: {
  severity: "info" | "warn" | "error";
  data?: Record<string, unknown>;
}) => {
  const name =
    typeof data?.jobName === "string" && data.jobName.trim() ? data.jobName.trim() : "A scheduled task";
  const outcome = typeof data?.outcome === "string" ? data.outcome : "failed";
  const failures =
    typeof data?.failureCount === "number" && Number.isFinite(data.failureCount)
      ? Math.max(0, Math.floor(data.failureCount))
      : 0;
  const ceiling =
    typeof data?.timeoutSeconds === "number" && Number.isFinite(data.timeoutSeconds)
      ? Math.round(data.timeoutSeconds)
      : undefined;
  const recovered = outcome === "recovered";
  // A one-time task that may already have done part of its work: Arc does not run it again by itself.
  const acted = !recovered && data?.acted === true;
  // It ran in the main chat, whose own turn may be resumed.
  const chatMayCarryOn = acted && data?.mainChat === true;
  // Refused before it started, because its agent's settings could not be read.
  const settingsUnreadable = outcome === "failed" && data?.settingsUnreadable === true;
  const headline = recovered
    ? `${name} is working again`
    : outcome === "timed-out"
      ? ceiling === undefined
        ? `${name} ran out of time`
        : `${name} ran out of time at its ${ceiling}s limit`
      : outcome === "delivery-failed"
        ? `${name} could not deliver its result`
        : settingsUnreadable
          ? `${name} did not run`
          : `${name} did not finish`;
  const detail = settingsUnreadable
    ? `Arc couldn't read its agent's settings. ${settingsRetryWords(data?.settingsRetry)}`
    : acted
    ? `Part of its work may already be done, so Arc won't run it again.${chatMayCarryOn ? " The chat may still carry on with the work." : ""} Check what was done, then run it again from its page if you still need it.`
    : recovered
    ? failures > 1
      ? `It had failed ${failures} times.`
      : undefined
    : failures > 1
      ? `${failures} failures since it last worked.`
      : undefined;
  // These two end in what to do, which stays in view. Otherwise the head line says it, and the count folds.
  const saysWhatToDo = acted || settingsUnreadable;
  return (
    <SystemNoticeStrip
      severity={recovered ? "info" : severity}
      title={saysWhatToDo ? "Scheduled task" : undefined}
      text={headline}
      detail={detail}
      headline
      role="status"
      fold={!saysWhatToDo}
    />
  );
};

const ConnectionStatusCard = ({
  severity,
  text,
  data,
}: {
  severity: SystemNoticeMeta["severity"];
  text: string;
  data?: Record<string, unknown>;
}) => {
  const provider =
    typeof data?.provider === "string" && data.provider.trim()
      ? data.provider.trim()
      : typeof data?.service === "string" && data.service.trim()
        ? data.service.trim()
        : "Connection";
  const status =
    typeof data?.status === "string" && data.status.trim()
      ? data.status.trim().toLowerCase()
      : "updated";
  const connected = status === "connected";
  const waiting = status === "pending" || status === "waiting" || status === "authorising";
  const failed = CONNECTION_FAILURE_STATUSES.has(status);
  const headline = connected
    ? `${provider} connected`
    : waiting
      ? `Connecting ${provider}`
      : failed
        ? `${provider} connection failed`
        : `${provider} connection updated`;
  const showDetail = text.trim().toLowerCase() !== headline.toLowerCase();

  const Icon = connected ? CheckCircle : waiting ? Clock : Link2;
  const icon = failed ? <WarningSign /> : <Icon aria-hidden="true" />;
  const look = {
    tone: connected ? "success" : waiting ? "info" : failed ? "warning" : "neutral",
    accent: connected || waiting || failed,
    role: "status",
    "data-connection-status": status,
  } as const;
  // Only news folds. One that failed, or waits for the person, says what to do. The severity tells a failure whose
  // status has no words of its own here ("refused", "parked").
  if (severity === "info" && !failed && !waiting) {
    return <FoldingNotice {...look} icon={icon} label={headline} words={showDetail ? text : undefined} />;
  }
  return (
    <Notice thread {...look}>
      {icon}
      <NoticeTitle>{headline}</NoticeTitle>
      {showDetail && <NoticeText className="whitespace-pre-wrap">{text}</NoticeText>}
    </Notice>
  );
};

function InlineUserTurnRejectedCard({ data }: { data?: Record<string, unknown> }) {
  const attemptedBytes = data?.attemptedBytes;
  const limitBytes = data?.limitBytes;
  if (
    typeof attemptedBytes !== "number" ||
    !Number.isSafeInteger(attemptedBytes) ||
    attemptedBytes < 0 ||
    typeof limitBytes !== "number" ||
    !Number.isSafeInteger(limitBytes) ||
    limitBytes < 0
  ) {
    return null;
  }
  const formattedLimit =
    limitBytes % 1024 === 0
      ? `${(limitBytes / 1024).toLocaleString()} KiB (${limitBytes.toLocaleString()} bytes)`
      : `${limitBytes.toLocaleString()} bytes`;

  return (
    <Notice thread tone="warning" accent role="alert" data-inline-user-turn-rejected="true">
      <WarningSign />
      <NoticeTitle>Message not sent</NoticeTitle>
      <NoticeText>
        Inline text was {attemptedBytes.toLocaleString()} bytes. The limit is {formattedLimit}.
      </NoticeText>
      <NoticeText>
        Cut the long text, then paste it into the composer again. Arc will add it as a
        pasted-text attachment.
      </NoticeText>
    </Notice>
  );
}

/** Render a structured system entry (runtime `__playerOne.kind:"system"`) only
 *  when that type has an explicit UI treatment. Model-only and unknown entries
 *  stay in transcript context without appearing in the chat. */
/** The displacement card. Its own component because naming the served model in
 *  catalogue words needs the model list, and SystemNoticeCard returns early a
 *  dozen times before reaching this branch -- a hook up there would run on
 *  every card type or not at all. */
const ModelFallbackNoticeCard = ({
  system,
  text,
}: {
  system: SystemNoticeMeta;
  text: string;
}) => {
  // Fetching: the terminal failure card in this same file already pulls the
  // catalogue, so any chat showing a routing failure has paid for it. Skipping
  // the fetch would save nothing on those chats and would show the wire id on
  // a cold load -- the exact thing the operator asked us to stop doing.
  const { models: catalogue } = useConnectedModels();
  const parts = splitModelFallbackNotice(text, system.data, catalogue);
  // A turn that fell back onto an account that bills says so beside the reason (T-01ba3cb8b672).
  const billing = parts?.served ? servedBillingNote(parts.served, catalogue) : undefined;
  // The same model on another provider's account names that account, or the card reads as no change.
  const from = [readFallbackDataString(system.data, "fromProvider"), readFallbackDataString(system.data, "fromModel")].join("/");
  const via = parts?.served ? sameModelServedVia(from, parts.served) : undefined;
  return parts ? (
    <SystemNoticeStrip
      severity={system.severity}
      title={ROUTING_CARD_TITLE}
      text={via ? `${parts.transition} via ${via}` : parts.transition}
      detail={[parts.reason, billing].filter(Boolean).join(" · ") || undefined}
      explain={system.data}
      // Only when it adds something. On the structured path the face already
      // carries this string, and a disclosure that reveals the line above it
      // is an affordance that promises more and delivers the same.
      technical={parts.technical === parts.reason ? undefined : parts.technical}
    />
  ) : (
    // Unparsed: `text` is the runtime's whole sentence, which is the most human
    // thing available. The title still belongs -- it is the family's name, not
    // a summary of this row.
    <SystemNoticeStrip
      severity={system.severity}
      title={ROUTING_CARD_TITLE}
      text={text}
      explain={system.data}
    />
  );
};

/** The folder a received set is in, drawn by the renderer every `workspace://` link in a reply goes through. */
function A2aTransferFolderLink({ link }: { link: { workspaceId: string; folder: string } }) {
  const { onWorkspaceOpen } = useContext(MessageCallbacksContext);
  return (
    <MarkdownText text={`[${link.folder}](${a2aTransferFolderHref(link)})`} onWorkspaceOpen={onWorkspaceOpen} />
  );
}

/**
 * The queued system events the runtime told the agent about at the start of a
 * turn (`system-events`: a reaction, a pin, a setting changed): one small grey
 * line each, drawn from the entry's `data.events`, never from its text, and
 * never inside the person's bubble. A model switch or an effort change is not
 * among them; the runtime leaves those to their own dividers.
 */
function SystemEventLines({ data }: { data?: Record<string, unknown> }) {
  const raw: unknown = data?.events;
  const events = (Array.isArray(raw) ? (raw as unknown[]) : []).filter(
    (event): event is { at?: unknown; text: string } =>
      !!event &&
      typeof event === "object" &&
      typeof (event as { text?: unknown }).text === "string" &&
      (event as { text: string }).text.trim().length > 0,
  );
  if (events.length === 0) return null;
  return (
    <div className="my-1 space-y-0.5" data-testid="system-event-lines">
      {events.map((event, index) => {
        const at = typeof event.at === "number" && Number.isFinite(event.at) ? new Date(event.at) : undefined;
        return (
          <div
            key={index}
            className="flex items-start gap-1.5 text-[11px] leading-snug text-muted-foreground"
            title={at?.toLocaleString()}
          >
            <Activity className="mt-px h-3 w-3 shrink-0" aria-hidden="true" />
            <div className="min-w-0 flex-1">
              <FoldingText text={event.text} stacked />
            </div>
          </div>
        );
      })}
    </div>
  );
}

/** The runtime's own short line for an entry (`data.uiMessage`), else `fallback`. The entry text is the model's. */
function runtimeLine(system: SystemNoticeMeta, fallback: string): string {
  const uiMessage = system.data?.uiMessage;
  return typeof uiMessage === "string" && uiMessage.trim() ? uiMessage.trim() : fallback;
}

export function SystemNoticeCard(
  {
    system,
    text,
    createdAt,
    episode,
    entryId,
  }: {
    system: SystemNoticeMeta;
    text: string;
    createdAt?: Date;
    episode?: CompactionEpisode;
    /** The transcript entry this card is drawn from. */
    entryId?: string;
  },
) {
  // Entries the operator never sees (surface presence, the voice-interruption
  // duplicate, the share wake). The converter reads the same answer.
  if (isHiddenFromOperator(system)) {
    return null;
  }
  if (system.type === "system-events") {
    return <SystemEventLines data={system.data} />;
  }
  // A chat brought in from another assistant: one line at its top saying where
  // from and when. The entry's text is for the agent, never shown.
  if (system.type === "chat-import") {
    return <ChatImportLine data={system.data} text={text} />;
  }
  if (system.type === "inline-user-turn-rejected") {
    return <InlineUserTurnRejectedCard data={system.data} />;
  }
  if (system.type === "audio-transcript-ready") {
    return <AudioTranscriptReadyCard data={system.data} />;
  }
  if (system.type === "compaction" && episode) {
    return <CompactionEpisodeCard episode={episode} />;
  }
  if (system.type === "mode-change") {
    return <ModeChangeNoticeCard text={text} data={system.data} />;
  }
  if (system.type === "exec-approval") {
    return <ExecApprovalCard data={system.data} />;
  }
  if (system.type === "exec-confirmed") {
    return <ExecConfirmedNotice data={system.data} text={text} />;
  }
  // An agent confirmed a call a tool would otherwise have refused as unusual (A-1126-37): what it reached, and why.
  if (system.type === "agent-confirmed") {
    return <AgentConfirmedNotice data={system.data} text={text} />;
  }
  if (system.type === "vault-approval") {
    return <VaultApprovalNoticeCard system={system} />;
  }
  if (system.type === "permission-request") return <PermissionRequestNoticeCard system={system} />;
  // GitHub Copilot's sign-in started from this chat: GitHub's code and page, from the runtime's entry alone.
  if (system.type === "provider-sign-in") return <ProviderSignInCard system={system} />;
  // Sharing (private-repo/1p/plans/shared-documents/ D5, D23): a join request is a card, a
  // notice is one status line in the person's words (ShareNoticeLine, from the
  // notice's data; the runtime's text is the model's), and the wake that starts
  // a turn draws nothing (`isHiddenFromOperator`). `share-announcement` never reaches here: the
  // converter keeps it for the model alone.
  if (system.type === "share-request") return <ShareRequestCard card={readShareRequestCard(system.data)} />;
  if (system.type === "share-notice") return <ShareNoticeLine data={system.data} text={text} />;
  if (system.type === "disk-safeguard") {
    return (
      <SystemNoticeStrip
        severity="warn"
        text={DISK_SAFEGUARD_NOTICE_TITLE}
        detail={DISK_SAFEGUARD_NOTICE_BODY}
        headline
        role="status"
      />
    );
  }
  if (system.type === "job-completion") {
    const title =
      typeof system.data?.jobTitle === "string" && system.data.jobTitle.trim()
        ? system.data.jobTitle.trim()
        : "Completed job";
    const summary = typeof system.data?.summary === "string" ? system.data.summary.trim() : "";
    return <JobCompletionCard title={title} summary={summary} />;
  }
  if (system.type === "job-cancelled") {
    const title =
      typeof system.data?.jobTitle === "string" && system.data.jobTitle.trim()
        ? system.data.jobTitle.trim()
        : "Cancelled job";
    const reason = typeof system.data?.reason === "string" ? system.data.reason.trim() : "";
    return <JobCancelledCard title={title} summary={reason} />;
  }
  // The coordinator side of a cancellation. The person cancelled the job and
  // the agent driving it was interrupted, so say so plainly: without this the
  // chat just stops mid-sentence and looks like a crash.
  if (system.type === "job-cancelled-stop") {
    const title =
      typeof system.data?.jobTitle === "string" && system.data.jobTitle.trim()
        ? system.data.jobTitle.trim()
        : "this job";
    const reason = typeof system.data?.reason === "string" ? system.data.reason.trim() : "";
    return (
      <SystemNoticeStrip
        severity="warn"
        text={`Stopped work on "${title}"`}
        detail={
          reason
            ? `The job was cancelled, so work stopped here. Reason: ${reason}`
            : "The job was cancelled, so work stopped here."
        }
        headline
        fold
        role="status"
      />
    );
  }
  if (system.type === "onboarding-kickoff") {
    return <OnboardingKickoffCard />;
  }
  if (system.type === "connection-status") {
    return <ConnectionStatusCard severity={system.severity} text={text} data={system.data} />;
  }
  if (system.type === "scheduled-task-alert") {
    return <ScheduledTaskAlertCard severity={system.severity} data={system.data} />;
  }
  // The three pairing notices. Passive: the only way to act on one is to be a
  // person on the Connections page, so the card offers a way there and nothing
  // else -- no code is in the entry and none can be entered here.
  if (system.type === "a2a-pair-requested") {
    return (
      <A2aPairCard
        kind="requested"
        text={text}
        requestId={readA2aPairCardId(system.data, "requestId")}
        profile={readA2aPairCardProfile(system.data)}
        direction={readA2aPairCardDirection(system.data)}
      />
    );
  }
  if (system.type === "a2a-pair-approved") {
    return (
      <A2aPairCard
        kind="approved"
        text={text}
        grantId={readA2aPairCardId(system.data, "grantId")}
        profile={readA2aPairCardProfile(system.data)}
        direction={readA2aPairCardDirection(system.data)}
      />
    );
  }
  if (system.type === "a2a-pair-revoked") {
    return (
      <A2aPairCard
        kind="revoked"
        text={text}
        grantId={readA2aPairCardId(system.data, "grantId")}
        profile={readA2aPairCardProfile(system.data)}
        direction={readA2aPairCardDirection(system.data)}
      />
    );
  }
  // A message to another installation that will not be answered: one calm line
  // chosen from the state. The entry's own text is the runtime's detail and is
  // never shown; a state with no sentence (the two retired ones) draws nothing.
  if (system.type === A2A_DELIVERY_ENTRY_TYPE) {
    const notice = a2aDeliveryNotice(system);
    return notice ? (
      <SystemNoticeStrip severity={notice.state === "failed" ? "warn" : "info"} text={notice.text} role="status" />
    ) : null;
  }
  // A set of files that arrived from another installation, or did not get
  // where it was going. The sentence is this instance's own, as written; the
  // folder opens through the chat's one workspace-link renderer, and only when
  // the entry names the workspace it is in (`a2aTransferCardNotice`).
  if (system.type === A2A_TRANSFER_ENTRY_TYPE) {
    const notice = a2aTransferCardNotice(system);
    if (!notice) return null;
    return (
      <SystemNoticeStrip
        severity={notice.state === "failed" ? "warn" : "info"}
        text={text}
        role="status"
        action={notice.folderLink ? <A2aTransferFolderLink link={notice.folderLink} /> : undefined}
      />
    );
  }
  // A message to the other installation that could not be announced. One muted
  // line, the runtime's own sentence, and nothing to press: nothing here can
  // hurry it along and it arrives on their next check in.
  if (system.type === A2A_UNDELIVERED_ENTRY_TYPE) {
    return <SystemNoticeStrip severity="warn" text={text} role="status" />;
  }
  // Somebody from another installation joined this hosted chat with an invite.
  // One quiet line, the runtime's own words, naming the contact they are here.
  if (system.type === A2A_CHAT_JOINED_ENTRY_TYPE) {
    return <SystemNoticeStrip severity="info" text={text} role="status" />;
  }
  if (system.type === "session-input-failed") {
    const inboxKind = system.data?.inboxKind;
    const stoppedPartway = typeof system.data?.stoppedPartway === "string";
    const inboxHeading =
      inboxKind === "reply"
        ? stoppedPartway
          ? "Your Inbox reply stopped partway"
          : "Your Inbox reply wasn't delivered"
        : inboxKind === "answer"
          ? stoppedPartway
            ? "Your Inbox answer stopped partway"
            : "Your Inbox answer wasn't delivered"
          : null;
    const heading = inboxHeading ?? (stoppedPartway ? "Turn stopped partway" : "Automatic update skipped");
    return (
      <SystemNoticeStrip
        severity="warn"
        text={heading}
        detail={text}
        headline
        fold={inboxHeading !== null && !stoppedPartway}
        role="status"
      />
    );
  }
  // An operator request and the chats it touched (runtime
  // channels/operator/request-entries.ts): a question or notice sent from a
  // chat, the answer handed back to it, a reply passed on. The runtime's own
  // short line; the entry text is the model's instruction, not for the page.
  if (system.type === "operator-request") {
    // The entry it belongs to opens in the Inbox panel, over this chat.
    const requestId = typeof system.data?.requestId === "string" ? system.data.requestId.trim() : "";
    return (
      <SystemNoticeStrip
        severity="info"
        text={runtimeLine(system, "Operator request")}
        role="status"
        action={
          requestId ? (
            <button
              type="button"
              data-open-in-inbox={requestId}
              onClick={() => openInbox(requestId)}
              className="inline-flex items-center rounded-lg px-2 py-1 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              Open in Inbox
            </button>
          ) : undefined
        }
      />
    );
  }
  if (system.type === "timer-callback") {
    return <SystemNoticeStrip severity="info" text={runtimeLine(system, "Scheduled callback")} role="status" />;
  }
  // A lock changing hands (runtime locks/notice.ts): granted, timed out, broken
  // by the operator, or a wait that ran out. It is often why an agent or a
  // coding harness starts a turn, so the chat shows that cause (roll 52).
  if (system.type === "lock") {
    return <SystemNoticeStrip severity="info" text={runtimeLine(system, "Lock changed")} role="status" />;
  }
  if (system.type === "browser-handback") {
    return (
      <SystemNoticeStrip
        severity="info"
        text="Operator finished the browser step"
        detail={text}
        headline
        role="status"
      />
    );
  }
  if (system.type === "browser-control-request") {
    return (
      <SystemNoticeStrip
        severity="info"
        text="Operator requested browser control"
        headline
        role="status"
      />
    );
  }
  if (system.type === "gateway-restart" && system.data?.resumeFailed === true) {
    return <GatewayResumeFailedNotice data={system.data} />;
  }
  if (
    system.type === "system-notice" &&
    system.data?.source === "voice" &&
    system.data?.event === "error" &&
    system.data?.terminal === true
  ) {
    return <VoiceCallEndedNotice data={system.data} text={text} severity={system.severity} />;
  }
  // A turn refused because the instance was stopping or restarting: it never began, so the words for a turn that was
  // cut short would be wrong. The runtime's own say which it was, and what to do.
  const refusedByRestart =
    system.type === "gateway-restart" ? parseTerminalModelFailure(system.data?.modelFailure) : null;
  if (refusedByRestart) {
    return (
      <SystemNoticeStrip
        severity={system.severity}
        text={refusedByRestart.title}
        detail={refusedByRestart.message}
        headline
      />
    );
  }
  if (hasExplicitNoticeStrip(system)) {
    return (
      <SystemNoticeStrip
        fold={keptWhole(system) ? false : undefined}
        severity={system.severity}
        text={
          system.type === "gateway-restart"
            ? gatewayInterruptionText(system.data)
            : system.type === "gateway-restart-released"
              ? GATEWAY_RELEASED_NOTICE_TEXT
              : text
        }
        // What the person had answered, when their card refused it in the end: shown to them alone.
        detail={system.data?.source === "card-answer" && typeof system.data.answer === "string" ? system.data.answer : undefined}
      />
    );
  }
  if (SYSTEM_ERROR_TYPES.has(system.type)) {
    const raw = typeof system.data?.rawError === "string" ? (system.data.rawError as string) : text;
    const model =
      typeof system.data?.model === "string" ? (system.data.model as string) : undefined;
    const modelFailure = parseTerminalModelFailure(system.data?.modelFailure);
    if (modelFailure && system.data?.startRefused !== true && isNoAnswerFailure(modelFailure)) {
      return <NoAnswerNotice failure={modelFailure} entryId={entryId} />;
    }
    return (
      <ErrorBubbleCard
        message={text}
        model={model}
        modelFailure={modelFailure ?? undefined}
        rawDetails={raw}
        startRefused={system.data?.startRefused === true}
      />
    );
  }
  if (system.type === "abort") {
    return <AbortNoticeBadge notice={readAbortNotice({ system, text, createdAt })} />;
  }
  // A tool-failure guard stepped in: a distinct, protective card (not an error).
  if (system.type === "tool-guard") {
    return <GuardedNoticeCard text={text} data={system.data} />;
  }
  if (system.type === "model-fallback") {
    return <ModelFallbackNoticeCard system={system} text={text} />;
  }
  // A user-pinned account hit a limit and a sibling in the same pool took over
  // (runtime/src/agents/pi-embedded-runner/run.ts, runtime/src/gateway/server-chat.ts).
  if (system.type === "account-failover") {
    // A sandboxed session's notice names stand-ins in `text`; the operator's own sentence rides in `operatorText`.
    const operatorText = typeof system.data?.operatorText === "string" ? system.data.operatorText.trim() : "";
    // Whole: it can end in how to use the first account here, or in the new one costing extra.
    return <SystemNoticeStrip severity={system.severity} text={operatorText || text} role="status" fold={false} />;
  }
  // The one line a coding harness's `/model` message gets in the chat
  // (runtime/src/gateway/server-methods/chat-send-harness-model.ts).
  if (system.type === "harness-model") {
    return (
      <SystemNoticeStrip
        severity={system.severity}
        text={text}
        role="status"
        fold={keptWhole(system) ? false : undefined}
      />
    );
  }
  // A Player One AI plan is running low: one line per usage window cycle
  // (runtime/src/agents/providers/player-one-plan-usage-notice.ts).
  if (system.type === "usage-notice") {
    return <SystemNoticeStrip severity={system.severity} text={text} role="status" />;
  }
  // A coding harness's chat carried on in a new session with none of its earlier turns
  // (runtime/src/acp/harness-client/fresh-session.ts).
  if (system.type === "harness-session-fresh") {
    return <SystemNoticeStrip severity={system.severity} text={text} role="status" />;
  }
  if (system.type === "model-refused") {
    // Carries `why` but never `trace`: nothing was tried, so there is no walk
    // to show. The explainer renders the sentence alone.
    // A sandboxed session's `text` leaves the account's name out; `operatorText` keeps it.
    const operatorText = typeof system.data?.operatorText === "string" ? system.data.operatorText.trim() : "";
    return (
      <SystemNoticeStrip
        severity={system.severity}
        title={ROUTING_CARD_TITLE}
        text={operatorText || text}
        explain={system.data}
      />
    );
  }
  return null;
}
