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
import type { CompactionEpisode } from "@/lib/compaction-episode";
import { TelephoneCallEndedCard, TelephoneCallStartedCard } from "@/components/chat/TelephoneCallCard";
import { formatAvailabilityUntil } from "@/lib/modelAvailability";
import { EasyGatewayOkHeader } from "@/components/chat/EasyGatewayOkHeader";
import { isModelFresh } from "@/components/ModelPickerModal";
import {
  groupModelsByFamily,
  resolveProviderFamily,
  compareOllamaModels,
  compareModelsByRelease,
  displayModelName,
} from "@/components/modelProviders";
import {
  useChatModelOptional,
  useChatModelSendRef,
  useChatModelSessionKeyRef,
} from "@/contexts/ChatModelContext";
import { resolveModelRow } from "@/lib/resolveModelRow";
import {
  expiredApprovalMessage,
  formatApprovalCountdown,
  describeAlwaysAllow,
  resolveExecApproval,
  type ExecApprovalDecision,
} from "@/gateway/execApprovals";
import { createVaultApi } from "@/gateway/vaultApi";
import { useGateway } from "@/gateway/hooks";
import { useProjectOptional } from "@/contexts/ProjectContext";
import { getAgentAvatarUrl } from "@/lib/agentAvatar";
import {
  classifyLLMError,
  describeLLMError,
  isProviderSideFailure,
  parseModelFailureSummary,
  parseTerminalModelFailure,
  type TerminalModelFailurePresentation,
} from "@/lib/llm-error-classifier";
import { readCallStateEvent, readTelephonyCallStart } from "@/lib/telephony-calls";
import { cn } from "@/lib/utils";
import { useAgentList, useConnectedModels, type ModelChoice } from "@/monitors/hooks";
import { MessageCallbacksContext, TelephonyCallsContext } from "./contexts";
import { AnimatedCollapse, CopyablePre, useCardExpanded, useStableToggle } from "./disclosure";
import { MarkdownText } from "./markdown";
import {
  ABORT_NOTICE_RE,
  ASYNC_COMMAND_RE,
  parseAbortNoticeReason,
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

/** The name the router's cards carry, given by the operator: "Call it 'Easy
 *  Routing'". One constant, so the fallback, refusal and terminal cards cannot
 *  drift into three names for one family -- and so a card can never be titled
 *  by whatever string a provider happened to return. Exported for the tests,
 *  which assert this value rather than a literal. */
export const ROUTING_CARD_TITLE = "Easy Routing";

/** Renders a parsed subagent-context message as a structured card. */
export const SubagentContextCard = ({ data }: { data: ParsedSubagentContext }) => {
  const { onArtifactOpen, onWorkspaceOpen, onPreviewUrlOpen } = useContext(MessageCallbacksContext);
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
        <div className="w-1.5 h-1.5 rounded-full bg-blue-500 shrink-0" />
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
                onArtifactOpen={onArtifactOpen}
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
  const { onArtifactOpen, onWorkspaceOpen, onPreviewUrlOpen } = useContext(MessageCallbacksContext);

  return (
    <div className="my-2 rounded-lg border border-border overflow-hidden">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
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
            const agentDisplayName = agent?.identity?.name || agent?.name || ev.agentId;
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
                          onArtifactOpen={onArtifactOpen}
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

const SentryOkBadge = () => (
  <div className="my-2 inline-flex items-center gap-1.5 rounded-xl border border-border bg-muted/50 px-3 py-1.5">
    <Activity className="w-3.5 h-3.5 text-[hsl(var(--status-done))] shrink-0" />
    <span className="text-xs font-medium text-muted-foreground">Sentry OK</span>
  </div>
);

const SentryCheckBadge = () => (
  <div className="my-2 inline-flex items-center gap-1.5 rounded-xl border border-border bg-muted/50 px-3 py-1.5">
    <Activity className="w-3.5 h-3.5 text-blue-500 shrink-0" />
    <span className="text-xs font-medium text-muted-foreground">Sentry check</span>
  </div>
);

const ScheduledReminderCard = ({ content }: { content: string }) => (
  <div className="my-2 rounded-lg border border-border overflow-hidden">
    <div className="flex items-center gap-2 px-3 py-2 bg-muted/50 border-b border-border">
      <Bell className="w-3.5 h-3.5 text-[hsl(var(--status-warn))] shrink-0" />
      <span className="text-xs font-medium text-foreground">Scheduled reminder</span>
    </div>
    <div className="px-3 py-2 text-xs text-muted-foreground whitespace-pre-wrap">{content}</div>
  </div>
);

const AsyncCommandCard = () => (
  <div className="my-2 inline-flex items-center gap-1.5 rounded-xl border border-border bg-muted/50 px-3 py-1.5">
    <Terminal className="w-3.5 h-3.5 text-brand-icon shrink-0" />
    <span className="text-xs font-medium text-muted-foreground">Async command completed</span>
  </div>
);

const AbortNoticeBadge = ({ reason }: { reason?: string | null }) => (
  <div
    className="my-2 inline-flex items-center gap-1.5 rounded-xl border border-border bg-muted/50 px-3 py-1.5"
    role="status"
    aria-live="polite"
    aria-atomic="true"
  >
    <Square
      aria-hidden="true"
      className="w-3 h-3 text-[hsl(var(--status-warn))] shrink-0 fill-orange-500"
    />
    <span className="text-xs font-medium text-muted-foreground">
      {reason ? `Response interrupted — ${reason}` : "Response interrupted"}
    </span>
  </div>
);

const SystemEventCard = ({ content }: { content: string }) => (
  <div className="my-2 rounded-lg border border-border overflow-hidden">
    <div className="flex items-center gap-2 px-3 py-2 bg-muted/50 border-b border-border">
      <Activity className="w-3.5 h-3.5 text-blue-500 shrink-0" />
      <span className="text-xs font-medium text-foreground">System event</span>
    </div>
    <div className="px-3 py-2 text-xs text-muted-foreground whitespace-pre-wrap">{content}</div>
  </div>
);

// Collapsed by default: the header line (check + title) is usually all the
// operator needs; the summary expands on click for the ones they care about.
const JobTerminalCard = ({
  title,
  summary,
  outcome,
}: {
  title: string;
  summary: string;
  outcome: "completed" | "cancelled";
}) => {
  const [open, setOpen] = useState(false);
  const hasSummary = !!summary;
  const completed = outcome === "completed";
  return (
    <div className="my-2 rounded-lg border border-border overflow-hidden">
      <button
        type="button"
        onClick={() => hasSummary && setOpen((v) => !v)}
        className={`w-full flex items-center gap-2 px-3 py-2 bg-muted/50 text-left transition-colors ${hasSummary ? "cursor-pointer hover:bg-muted/70" : "cursor-default"}`}
      >
        {completed ? (
          <CheckCircle className="w-3.5 h-3.5 text-[hsl(var(--status-done))] shrink-0" />
        ) : (
          <CircleX className="w-3.5 h-3.5 text-[hsl(var(--status-warn))] shrink-0" />
        )}
        <span className="text-xs font-medium text-foreground">
          {completed ? "Job complete" : "Job cancelled"}
        </span>
        <span className="ml-auto text-[11px] text-muted-foreground truncate max-w-[60%]">
          {title}
        </span>
        {hasSummary &&
          (open ? (
            <ChevronDown className="w-3 h-3 shrink-0 text-muted-foreground" />
          ) : (
            <ChevronRight className="w-3 h-3 shrink-0 text-muted-foreground" />
          ))}
      </button>
      <AnimatedCollapse open={open && hasSummary}>
        <div className="px-3 py-2 text-xs text-muted-foreground whitespace-pre-wrap border-t border-border">
          {summary}
        </div>
      </AnimatedCollapse>
    </div>
  );
};

const JobCompletionCard = (props: { title: string; summary: string }) => (
  <JobTerminalCard {...props} outcome="completed" />
);

const JobCancelledCard = (props: { title: string; summary: string }) => (
  <JobTerminalCard {...props} outcome="cancelled" />
);

const CronTriggerCard = ({ name, prompt }: { name: string; prompt: string }) => (
  <div className="my-2 rounded-lg border border-border overflow-hidden">
    <div className="flex items-center gap-2 px-3 py-2 bg-muted/50 border-b border-border">
      <Clock className="w-3.5 h-3.5 text-[hsl(var(--status-running))] shrink-0" />
      <span className="text-xs font-medium text-foreground">Cron job</span>
      <span className="ml-auto text-[11px] text-muted-foreground truncate max-w-[60%]">{name}</span>
    </div>
    {prompt && (
      <div className="px-3 py-2 text-xs text-muted-foreground whitespace-pre-wrap">{prompt}</div>
    )}
  </div>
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
  const enriched = models.filter(isModelFresh);
  const out: ModelChoice[] = [];
  for (const { family, models: famModels } of groupModelsByFamily(enriched)) {
    if (failedFamilies.has(family.id)) continue;
    const top = [...famModels].sort(
      family.id === "ollama" ? compareOllamaModels : compareModelsByRelease,
    )[0];
    if (top) out.push(top);
    if (out.length >= 4) break;
  }
  return out;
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
/** Solid warning sign: filled amber triangle with a dark exclamation. An inline
 *  SVG (Twemoji-style) rather than a stroke icon or the ⚠️ emoji, so it renders
 *  large, saturated, and identically on every platform. */
const WarningSign = ({ className }: { className?: string }) => (
  <svg viewBox="0 0 24 24" className={className} aria-hidden="true">
    <path
      d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 22h16a2 2 0 0 0 1.73-4Z"
      fill="#fbbf24"
      stroke="#f59e0b"
      strokeWidth="1"
      strokeLinejoin="round"
    />
    <path d="M12 9.2v4.4" stroke="#451a03" strokeWidth="2.2" strokeLinecap="round" />
    <path d="M12 17.3h.01" stroke="#451a03" strokeWidth="2.7" strokeLinecap="round" />
  </svg>
);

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

const ErrorBubbleCard = ({
  message,
  model,
  modelFailure,
  rawDetails,
}: {
  message: string;
  model?: string;
  modelFailure?: TerminalModelFailurePresentation;
  rawDetails?: string;
}) => {
  const [detailsOpen, setDetailsOpen] = useState(false);
  const chatModel = useChatModelOptional();
  const sendRef = useChatModelSendRef();
  const sessionKeyRef = useChatModelSessionKeyRef();
  const gateway = useGateway();
  const [resetFailed, setResetFailed] = useState(false);
  const { models: connectedModels } = useConnectedModels();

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
    () => (hasModelFailure ? null : classifyLLMError(message)),
    [hasModelFailure, message],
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
  // Whether to reassure the user that Easy itself is fine and the fault is at
  // their provider. Centralised in the classifier so the policy lives in one
  // place across every error surface that reuses this card.
  const providerSide = hasModelFailure || isProviderSideFailure(category);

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
  const canSwitch = !isCorrupt && !isIncomplete && !!chatModel && switchTargets.length > 0;
  const canReset = isCorrupt && !!chatModel;
  const canContinue =
    (isIncomplete ||
      isOverloaded ||
      modelFailure?.reason === "overloaded" ||
      modelFailure?.reason === "rate_limit") &&
    !!chatModel;
  // The runtime's own title wins whenever it sent one; this literal is the
  // fallback for a summary with no structured modelFailure. It is a UI COPY of
  // the runtime's wording for the same situation (model-fallback-failure.ts,
  // the `unknown` arm) -- keep the two in step.
  const headline =
    modelFailure?.title ??
    (failureSummary
      ? "A provider returned an error we could not read"
      : (copy?.title ?? cleanMessage));
  const failureHint =
    modelFailure?.message ??
    (failureSummary
      ? "Every configured model was tried. Review the model routing before trying again."
      : undefined);
  const showDetails = hasModelFailure || (!!copy && !isIncomplete);

  // Resets THIS chat (archives the transcript, same key) through the RPC; the
  // chat reloads on the `sessions.changed` reset that follows (useChatSync).
  const startNewChat = () => {
    const key = sessionKeyRef.current;
    if (!key) return;
    setResetFailed(false);
    gateway.request("sessions.reset", { key, reason: "reset" }).then(
      (res) => {
        if (!res.ok) setResetFailed(true);
      },
      () => setResetFailed(true),
    );
  };

  // Resume a detail-less failure with a normal continuation turn.
  const continueRun = () => {
    if (!sendRef.current) return;
    sendRef.current("continue", "continue");
  };

  return (
    <div className="relative my-3 rounded-xl border border-border bg-card shadow-md border-l-4 border-l-amber-400 dark:border-l-amber-500 py-3 pl-4 pr-4">
      {/* Provider-side failures lead with the green "Easy is working" header, a
          divider, then the error -- all in this one container. */}
      {providerSide && (
        <>
          <EasyGatewayOkHeader
            description={
              hasModelFailure ? "Your model providers need attention. See below." : undefined
            }
          />
          <div className="my-3 border-t border-border" />
        </>
      )}
      <div className="flex items-start gap-3">
        <WarningSign className="w-9 h-9 shrink-0 -mt-1" />
        <div className="min-w-0 flex-1">
          {/* Same family name as the fallback and refusal cards. This card is
              the end of the same walk -- the router ran out of models -- so it
              is titled the same way, above a headline that varies.
              Muted here, full strength on the strip: this card already has a
              strong headline for the eyebrow to sit above, and the strip does
              not. The WORDS are the constant; the weight answers to whatever
              else is on the card. */}
          {hasModelFailure && (
            <div className="text-xs font-semibold text-muted-foreground break-words">
              {ROUTING_CARD_TITLE}
            </div>
          )}
          <div
            className={cn(
              "text-sm font-semibold text-foreground break-words",
              hasModelFailure && "mt-0.5",
            )}
          >
            {headline}
          </div>
          {failureHint && (
            <div className="mt-1 text-[12px] text-muted-foreground break-words">{failureHint}</div>
          )}
          {copy?.hint && (
            <div className="mt-1 text-[12px] text-muted-foreground break-words">{copy.hint}</div>
          )}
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
                  {failureAttempts.length > 0 ? (
                    <ol className="mt-1 space-y-2 list-decimal pl-5 text-[11px] text-muted-foreground">
                      {failureAttempts.map((attempt, index) => (
                        <li key={`${attempt.provider}/${attempt.model}-${index}`} className="pl-1">
                          <div className="font-mono text-foreground/80 break-all">
                            {attempt.provider}/{attempt.model}
                          </div>
                          <div className="mt-0.5 break-words whitespace-pre-wrap">
                            {attempt.error}
                          </div>
                        </li>
                      ))}
                    </ol>
                  ) : (
                    <div className="mt-1 text-[11px] font-mono text-muted-foreground break-words whitespace-pre-wrap">
                      {rawDetails ? stripLeadingWarningEmoji(rawDetails) : cleanMessage}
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
              the data contains: no row ever says "served". */}
          <WhyExplainer
            data={
              modelFailure?.why || modelFailure?.errors
                ? {
                    ...(modelFailure.why ? { why: modelFailure.why } : {}),
                    ...(modelFailure.trace ? { trace: modelFailure.trace } : {}),
                    ...(modelFailure.errors ? { errors: modelFailure.errors } : {}),
                    ...(modelFailure.remedy ? { remedy: modelFailure.remedy } : {}),
                  }
                : undefined
            }
          />
          {modelFailure?.action.path === "/admin/models" && (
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
              {resetFailed && (
                <p role="alert" className="mt-1 text-[11px] text-destructive">
                  Could not start a new chat. Try again.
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
              {switchTargets.map((m) => (
                <button
                  key={`${m.provider}/${m.id}`}
                  type="button"
                  onClick={() => {
                    chatModel?.selectModel(`${m.provider}/${m.id}`);
                  }}
                  className="inline-flex items-center px-2 py-1 rounded-lg border border-info/30 bg-info/5 text-info text-[11px] font-medium hover:bg-info/10 transition-colors"
                  title={`Switch to ${m.name}`}
                >
                  {m.name}
                </button>
              ))}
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
    </div>
  );
};

/** Detect system-injected sentry / cron / exec / job-terminal / abort messages and render as cards. */
export function parseSystemEventCard(text: string): React.ReactNode | null {
  if (ABORT_NOTICE_RE.test(text)) return <AbortNoticeBadge reason={parseAbortNoticeReason(text)} />;
  if (SENTRY_OK_RE.test(text)) return <SentryOkBadge />;
  const job = parseJobCompletion(text);
  if (job) return <JobCompletionCard title={job.title} summary={job.summary} />;
  const cron = parseCronTrigger(text);
  if (cron) return <CronTriggerCard name={cron.name} prompt={cron.prompt} />;
  if (SCHEDULED_REMINDER_RE.test(text))
    return <ScheduledReminderCard content={parseReminderContent(text)} />;
  if (ASYNC_COMMAND_RE.test(text)) return <AsyncCommandCard />;
  if (SENTRY_POLL_RE.test(text)) return <SentryCheckBadge />;
  if (SYSTEM_EVENT_RE.test(text))
    return <SystemEventCard content={parseSystemEventContent(text)} />;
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
  data?: Record<string, unknown>;
};

function ExecApprovalNoticeCard({ system }: { system: SystemNoticeMeta }) {
  const gateway = useGateway();
  const event = typeof system.data?.event === "string" ? system.data.event : "";
  const approvalId = typeof system.data?.approvalId === "string" ? system.data.approvalId : "";
  const command = typeof system.data?.command === "string" ? system.data.command : "Command";
  const decision = typeof system.data?.decision === "string" ? system.data.decision : "";
  const alwaysAllow = describeAlwaysAllow({
    security: typeof system.data?.security === "string" ? system.data.security : null,
    resolvedPath: typeof system.data?.resolvedPath === "string" ? system.data.resolvedPath : null,
    alwaysAllowPersists:
      typeof system.data?.alwaysAllowPersists === "boolean" ? system.data.alwaysAllowPersists : null,
  });
  // Set by this card's own click, or read off the resolved follow-up after a
  // reload: either way the operator is told the answer was the standing one.
  const [answeredAlways, setAnsweredAlways] = useState(decision === "allow-always");
  const expiresAtMs =
    typeof system.data?.expiresAtMs === "number" ? system.data.expiresAtMs : undefined;
  // The follow-up entry rolls up over the request, so after a reload this is
  // the ONLY instant the card has. The runtime sends it with the `expired`
  // event for exactly that reason.
  const eventExpiredAtMs =
    typeof system.data?.expiredAtMs === "number" ? system.data.expiredAtMs : undefined;
  const [state, setState] = useState<
    "idle" | "running" | "approved" | "denied" | "expired" | "error"
  >(event === "resolved" ? (decision === "deny" ? "denied" : "approved") : "idle");
  // When it expired, as opposed to when it was DUE to: a late click is answered
  // by the runtime, which knows the instant the command was dropped, and the
  // card says that instant rather than its own guess.
  const [expiredAtMs, setExpiredAtMs] = useState<number | undefined>(undefined);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const counting = event === "requested" && state === "idle" && expiresAtMs !== undefined;

  useEffect(() => {
    if (!counting) return;
    const tick = () => {
      const now = Date.now();
      setNowMs(now);
      if (expiresAtMs !== undefined && now >= expiresAtMs) setState("expired");
    };
    tick();
    const timer = window.setInterval(tick, 1_000);
    return () => window.clearInterval(timer);
  }, [counting, expiresAtMs]);

  const decide = async (next: ExecApprovalDecision) => {
    if (!approvalId) return;
    setState("running");
    try {
      const result = await resolveExecApproval(gateway, approvalId, next);
      if (result.ok) {
        setAnsweredAlways(next === "allow-always");
        setState(next === "deny" ? "denied" : "approved");
        return;
      }
      if (result.expiredAtMs !== undefined) {
        setExpiredAtMs(result.expiredAtMs);
        setState("expired");
        return;
      }
      setState("error");
    } catch {
      setState("error");
    }
  };

  const expiredAt = expiredAtMs ?? eventExpiredAtMs ?? expiresAtMs;

  const requested = event === "requested";
  const completed = event === "completed";
  const failed = event === "failed";
  // An expiry is its own event now. Before 0.3.206 the runtime sent a timeout
  // as `denied`, so the card an operator returned to said "Command not run"
  // with no time and no buttons -- indistinguishable from a deny they had made
  // themselves, and with nothing left to click to find out otherwise.
  const expired = event === "expired" || state === "expired";
  const denied = !expired && (event === "denied" || state === "denied");
  // The local state wins once it has moved off "idle": a requested card that
  // timed out is expired, and the attribute has to say so.
  const cardState = state === "idle" ? event || state : state;
  const title = completed
    ? "Command finished"
    : failed
      ? "Command failed"
      : expired
        ? "Approval expired"
        : denied
          ? "Command not run"
          : state === "approved"
            ? "Command approved"
            : "Command needs approval";

  return (
    <div
      className={cn(
        "my-2 rounded-lg border border-border bg-card px-3 py-2 text-xs",
        (failed || denied || expired || state === "error") && "border-l-4 border-l-amber-400",
        completed && "border-l-4 border-l-[hsl(var(--status-done))]",
      )}
      role="status"
      data-exec-approval-state={cardState}
    >
      <div className="flex items-start gap-2">
        {completed || state === "approved" ? (
          <CheckCircle className="mt-0.5 h-4 w-4 shrink-0 text-[hsl(var(--status-done))]" />
        ) : event === "requested" && state === "idle" ? (
          <Clock className="mt-0.5 h-4 w-4 shrink-0 text-amber-500" />
        ) : (
          <Terminal className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
        )}
        <div className="min-w-0 flex-1">
          <p className="font-medium text-foreground/90">{title}</p>
          {/* The command is the decision surface, so it gets its own scroll
              box. Unbounded, a long command pushes Run and Deny off a phone
              screen; capped with `overflow-hidden` -- which is what the
              operator inbox did -- it is simply cut off. Capped and scrollable
              is the only shape that leaves the whole command reachable and the
              buttons on screen. `overscroll-contain` keeps a flick inside the
              box off the thread behind it, and the touch-action trio says both
              axes pan and pinch-zoom still works. */}
          <p
            data-exec-approval-command
            className="mt-1 max-h-[min(16rem,45dvh)] touch-pan-x touch-pan-y touch-pinch-zoom overflow-auto overscroll-contain whitespace-pre-wrap break-words rounded bg-muted/60 px-2 py-1 font-mono text-[11px] text-foreground/75"
          >
            {command}
          </p>
          {counting && expiresAtMs !== undefined ? (
            <p className="mt-1 text-[11px] tabular-nums text-muted-foreground" data-exec-approval-countdown>
              Expires in {formatApprovalCountdown(expiresAtMs - nowMs)}
            </p>
          ) : null}
          {answeredAlways && !denied && !expired ? (
            <p className="mt-1 text-[11px] text-muted-foreground" data-exec-approval-always>
              {alwaysAllow.program
                ? `${alwaysAllow.program} now runs for this agent without asking.`
                : "This program now runs for this agent without asking."}
            </p>
          ) : null}
          {expired && expiredAt !== undefined ? (
            <p className="mt-1 text-[11px] text-muted-foreground" data-exec-approval-expiry>
              {expiredApprovalMessage(expiredAt)}
            </p>
          ) : null}
          {state === "error" ? (
            <p className="mt-1 text-[11px] text-destructive">
              This approval expired or could not be saved.
            </p>
          ) : null}
          {/* The buttons stay on an expired card, disabled. Removing them
              answers "where did the prompt go?"; disabling them answers "you
              were too late", which is the question the operator is asking. */}
          {(requested || expired) && (state === "idle" || state === "expired") ? (
            <div className="mt-2 flex gap-1.5">
              <button
                type="button"
                disabled={expired}
                onClick={() => void decide("allow-once")}
                className="inline-flex items-center gap-1 rounded-xl bg-primary px-2.5 py-1 text-[11px] font-medium text-primary-foreground hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-primary"
              >
                <Terminal className="h-3 w-3" />
                Run
              </button>
              {alwaysAllow.offered ? (
                <button
                  type="button"
                  disabled={expired}
                  onClick={() => void decide("allow-always")}
                  title={`Run it now, and stop asking before ${alwaysAllow.program ?? "this program"} runs for this agent`}
                  className="rounded-xl border border-primary/40 bg-card px-2.5 py-1 text-[11px] font-medium text-foreground hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-card"
                >
                  Always allow
                </button>
              ) : null}
              <button
                type="button"
                disabled={expired}
                onClick={() => void decide("deny")}
                className="rounded-xl border border-border bg-card px-2.5 py-1 text-[11px] font-medium text-foreground hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-card"
              >
                Deny
              </button>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}

/**
 * Vault access approval, inline in the chat that raised it.
 *
 * Mirrors ExecApprovalNoticeCard above: same append-only requested/resolved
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
function VaultApprovalNoticeCard({ system }: { system: SystemNoticeMeta }) {
  const gateway = useGateway();
  const text = (key: string): string =>
    typeof system.data?.[key] === "string" ? (system.data[key] as string) : "";
  const event = text("event");
  const requestId = text("requestId");
  const itemName = text("itemName") || "Vault item";
  const itemKind = text("itemKind");
  const reviewPath = text("reviewPath");
  const reason = text("reason");
  const effect = text("effect") === "deny" ? "deny" : "allow";
  const decision = text("decision");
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
  const projectName = (id: string | undefined): string | undefined => {
    if (!id) return undefined;
    return projectCtx?.projects.find((project) => project.id === id)?.name ?? id;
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

  const canDecideInline =
    event === "requested" && state === "idle" && effect === "allow" && itemKind !== "browser-site";
  const settled = state === "approved" || state === "denied";
  const who = requester.id || "An agent";
  const grants = actions.length ? actions.join(", ") : "access";

  // The title is emphasis-carrying, not one flat string: the status word and
  // the names a person scans for are bold, the connective prose that holds the
  // sentence together is not. `b` marks a segment as one of the former.
  const b = (value: string) => ({ text: value, bold: true });
  const p = (value: string) => ({ text: value, bold: false });
  const headline: Array<{ text: string; bold: boolean }> =
    state === "approved"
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

  const askedProject = projectName(recipient.project);
  const subline =
    state === "idle" && event === "requested"
      ? `Requests ${grants} on ${itemName}${askedProject ? ` in ${askedProject}` : ""}`
      : settled
        ? state === "approved"
          ? "The agent was resumed."
          : "The agent was told."
        : "";

  const details: Array<[string, string]> = [
    ["Item", itemKind ? `${itemName} (${itemKind})` : itemName],
    ["Requested by", requester.id || "unknown"],
    ["Access for", recipient.id || "unknown"],
    ...(askedProject ? ([["Project", askedProject]] as Array<[string, string]>) : []),
    ["Permissions", grants],
    ...(effect === "deny" ? ([["Effect", "block"]] as Array<[string, string]>) : []),
    ...(reason ? ([["Reason", reason]] as Array<[string, string]>) : []),
  ];

  return (
    <div
      className={cn(
        "my-2 rounded-lg border border-border bg-card px-4 py-3 text-xs",
        (state === "denied" || state === "expired" || state === "error") &&
          "border-l-4 border-l-amber-400",
        state === "approved" && "border-l-4 border-l-[hsl(var(--status-done))]",
      )}
      role="status"
      data-vault-approval-state={state === "idle" ? event : state}
      data-vault-approval-request={requestId}
    >
      <div className="flex items-start gap-2.5">
        {state === "approved" ? (
          <CheckCircle className="mt-0.5 h-4 w-4 shrink-0 text-[hsl(var(--status-done))]" />
        ) : state === "idle" && event === "requested" ? (
          <Clock className="mt-0.5 h-4 w-4 shrink-0 text-amber-500" />
        ) : (
          <KeyRound className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
        )}
        <div className="min-w-0 flex-1">
          <p
            className="text-sm leading-snug text-foreground"
            data-vault-approval-headline
          >
            {headline.map((part, index) => (
              <span key={index} className={part.bold ? "font-semibold" : undefined}>
                {part.text}
              </span>
            ))}
          </p>
          {subline ? (
            <p className="mt-1 text-xs text-muted-foreground" data-vault-approval-subline>
              {subline}
            </p>
          ) : null}
          {state === "error" ? (
            <p className="mt-1 text-xs text-destructive">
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
      </div>
    </div>
  );
}

const VISIBLE_VOICE_NOTICE_EVENTS = new Set([
  "error",
  "no-response",
  "reconnected",
  // Kept for historical transcripts; current call start/end entries use
  // type:"mode-change" and their dedicated mode card.
  "call-started",
  "call-ended",
]);

/** A surface-presence announcement -- "Surface attached: rider-desktop (native
 *  chat window on ...)", and its detach twin -- written by the runtime's
 *  surface-presence registry (runtime/src/sessions/surface-presence.ts) for
 *  every surface it tracks: webchat, the Site Assist panel, the Easy Rider
 *  window and extension, any channel.
 *
 *  The operator never sees these (ruling, 2026-09-11): which window a chat is
 *  open in is not news to the person sitting in front of it. Only the
 *  rendering goes. The entry stays in the transcript and still reaches the
 *  model through the wire adapter, because the agent does need to know which
 *  surface it is talking through. */
function isSurfacePresenceNotice(system: SystemNoticeMeta): boolean {
  return system.type === "system-notice" && system.data?.source === "surface";
}

/** Whether this entry has an intentional SystemNoticeStrip treatment.
 * Catch-all system notices are matched by their emitter metadata so a
 * model-only sibling never becomes visible by accident. */
function hasExplicitNoticeStrip(system: SystemNoticeMeta): boolean {
  if (system.type === "gateway-restart" || system.type === "resource-pressure") {
    return true;
  }
  if (system.type !== "system-notice") {
    return false;
  }

  const source = typeof system.data?.source === "string" ? system.data.source : undefined;
  const event = typeof system.data?.event === "string" ? system.data.event : undefined;
  if (source === "project-assignment") {
    return true;
  }
  if (source === "voice") {
    return event !== undefined && VISIBLE_VOICE_NOTICE_EVENTS.has(event);
  }
  return false;
}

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
    "The runtime kept restarting while it resumed this response, so it stopped resuming it automatically. The conversation is kept. Send a message to continue.",
  // #813: the installation came back more than a day after the turn was cut
  // short, so boot recovery started no turn.
  resumeExpired:
    "The installation was down for more than a day after this response was cut short, so it was not resumed automatically. The conversation is kept. Send a message to continue.",
} as const;

/** Pre-#546 entries and the boot-recovery path carry no `interruptedBy`, and
 *  they are already sitting in transcripts. They keep the original wording
 *  rather than being retro-labelled with a cause nobody recorded. */
const GATEWAY_RESTART_NOTICE_TEXT =
  "The runtime restarted mid-response, the agent is aware of the situation";

function gatewayInterruptionText(data: Record<string, unknown> | undefined): string {
  if (data?.recoveryStopped === true) return GATEWAY_INTERRUPTION_NOTICE_TEXT.recoveryStopped;
  if (data?.resumeExpired === true) return GATEWAY_INTERRUPTION_NOTICE_TEXT.resumeExpired;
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
function friendlyModelRef(ref: string, catalogue: ModelChoice[]): string {
  const slash = ref.indexOf("/");
  const provider = slash < 0 ? "" : ref.slice(0, slash);
  const id = slash < 0 ? ref : ref.slice(slash + 1);
  const match = catalogue.find((m) => (provider ? m.provider === provider : true) && m.id === id);
  return match ? displayModelName(match) : id || ref;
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
      {open && (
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
      )}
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
}: {
  severity: "info" | "warn" | "error";
  /** Names the FAMILY this card belongs to, not this instance -- "Easy Routing"
   *  for every card about the router choosing a model. The operator asked for
   *  it by name after a raw fault string turned up where a title should be:
   *  "Call it 'Easy Routing'". A constant title is the thing a raw string can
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
}) => {
  // Same visual language as ErrorBubbleCard: flat card, amber accent edge for
  // anything that needs attention, the solid WarningSign instead of a thin
  // stroke icon. Info notices stay muted with a bell.
  const accent =
    severity === "info"
      ? "border-l-2 border-l-border"
      : "border-l-4 border-l-amber-400 dark:border-l-amber-500";
  return (
    <div
      className={`my-2 rounded-lg border border-border bg-card px-3 py-2 text-xs flex items-start gap-2.5 ${accent}`}
      role={role}
    >
      {severity === "info" ? (
        <Bell className="w-4 h-4 shrink-0 mt-0.5 text-muted-foreground" />
      ) : (
        <WarningSign className="w-5 h-5 shrink-0" />
      )}
      {/* One body, not two branches. The title/text/detail rows each render
          when they have something to say, so adding the family title did not
          need a third arrangement of the same three lines. */}
      <div className="min-w-0">
        {title && (
          <div className="font-semibold text-foreground break-words">{title}</div>
        )}
        <div
          className={cn(
            "break-words whitespace-pre-wrap",
            title && "mt-0.5",
            headline ? "font-medium text-foreground/90" : "text-foreground/80",
          )}
        >
          {stripLeadingWarningEmoji(text)}
        </div>
        {detail && (
          <div className="mt-0.5 break-words whitespace-pre-wrap text-muted-foreground">
            {stripLeadingWarningEmoji(detail)}
          </div>
        )}
        <WhyExplainer data={explain} technical={technical} />
        {action && <div className="mt-1">{action}</div>}
      </div>
    </div>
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
    <div
      className={cn(
        "my-2 flex items-center gap-2.5 rounded-lg border border-border bg-card px-3 py-2 text-xs",
        enabled && "border-l-4",
        enabled && isSpeakBack && "border-l-[hsl(var(--status-active))]",
        enabled && !isSpeakBack && "border-l-brand-icon",
        !enabled && "border-l-2 border-l-border",
      )}
      role="status"
      data-conversation-mode={mode || undefined}
      data-enabled={enabled ? "true" : "false"}
    >
      <Icon
        className={cn(
          "h-4 w-4 shrink-0",
          enabled && isSpeakBack && "text-[hsl(var(--status-active))]",
          enabled && !isSpeakBack && "text-brand-icon",
          !enabled && "text-muted-foreground",
        )}
      />
      <div className="min-w-0 break-words text-foreground/80">{text}</div>
    </div>
  );
};

/** A tool-failure guard stepped in (loop STOP / circuit-breaker abort / auto-load
 *  cap). Rendered as a calm, protective notice — a shield icon and a neutral/blue
 *  accent, deliberately NOT the amber error/abort styling — because the platform
 *  protected the run rather than something failing. */
const GuardedNoticeCard = ({ text, data }: { text: string; data?: Record<string, unknown> }) => {
  const toolName = typeof data?.toolName === "string" ? (data.toolName as string) : undefined;
  return (
    <div className="my-2 rounded-lg border border-border bg-card px-3 py-2 text-xs flex items-start gap-2.5 border-l-4 border-l-blue-400 dark:border-l-blue-500">
      <ShieldCheck className="w-4 h-4 shrink-0 mt-0.5 text-blue-500 dark:text-blue-400" />
      <div className="min-w-0">
        <div className="font-medium text-foreground/90">Platform stepped in</div>
        <div className="min-w-0 break-words whitespace-pre-wrap text-foreground/70 mt-0.5">
          {stripLeadingWarningEmoji(text)}
        </div>
        {toolName && (
          <div className="mt-1 text-[11px] text-muted-foreground">
            Tool: <span className="font-mono">{toolName}</span>
          </div>
        )}
      </div>
    </div>
  );
};

const CONNECTION_FAILURE_STATUSES = new Set(["failed", "denied", "expired", "error"]);

/** The durable first-run trigger. It is deliberately compact: the onboarding
 * conversation itself provides the detail, while this row makes the automatic
 * start visible and distinguishable from an operator message. */
const OnboardingKickoffCard = () => (
  <div
    className="my-2 flex items-center gap-2.5 rounded-lg border border-border border-l-4 border-l-blue-400 bg-card px-3 py-2 text-xs dark:border-l-blue-500"
    data-onboarding-kickoff="true"
  >
    <Sparkles className="h-4 w-4 shrink-0 text-brand-icon" aria-hidden="true" />
    <div className="font-medium text-foreground/90">Welcome to Easy onboarding</div>
  </div>
);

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
    <div
      className="my-2 flex items-start gap-2.5 rounded-lg border border-border border-l-4 border-l-blue-400 bg-card px-3 py-2 text-xs dark:border-l-blue-500"
      role="status"
      data-audio-transcript-ready="true"
    >
      <AudioLines className="mt-0.5 h-4 w-4 shrink-0 text-brand-icon" aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <div className="font-medium text-foreground/90">Audio transcript ready</div>
        <div className="mt-0.5 text-muted-foreground">
          {audioCount > 1 ? `${audioCount} recordings, ` : ""}
          {size} saved for the agent
        </div>
        <div className="mt-1 break-all font-mono text-[11px] text-foreground/70">
          {transcriptPath}
        </div>
      </div>
    </div>
  );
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
  const headline = recovered
    ? `${name} is working again`
    : outcome === "timed-out"
      ? ceiling === undefined
        ? `${name} ran out of time`
        : `${name} ran out of time at its ${ceiling}s limit`
      : outcome === "delivery-failed"
        ? `${name} could not deliver its result`
        : `${name} did not finish`;
  const detail = recovered
    ? failures > 1
      ? `It had failed ${failures} times.`
      : undefined
    : failures > 1
      ? `${failures} failures since it last worked.`
      : undefined;
  return (
    <SystemNoticeStrip
      severity={recovered ? "info" : severity}
      title="Scheduled task"
      text={headline}
      detail={detail}
      headline
      role="status"
    />
  );
};

const ConnectionStatusCard = ({ text, data }: { text: string; data?: Record<string, unknown> }) => {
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

  return (
    <div
      className={cn(
        "my-2 rounded-lg border border-border bg-card px-3 py-2 text-xs flex items-start gap-2.5 border-l-4",
        connected && "border-l-[hsl(var(--status-done))]",
        waiting && "border-l-blue-400 dark:border-l-blue-500",
        failed && "border-l-amber-400 dark:border-l-amber-500",
        !connected && !waiting && !failed && "border-l-border",
      )}
      role="status"
      data-connection-status={status}
    >
      {connected ? (
        <CheckCircle className="w-4 h-4 shrink-0 mt-0.5 text-[hsl(var(--status-done))]" />
      ) : waiting ? (
        <Clock className="w-4 h-4 shrink-0 mt-0.5 text-blue-500" />
      ) : failed ? (
        <WarningSign className="w-5 h-5 shrink-0" />
      ) : (
        <Link2 className="w-4 h-4 shrink-0 mt-0.5 text-muted-foreground" />
      )}
      <div className="min-w-0">
        <div className="font-medium text-foreground/90">{headline}</div>
        {showDetail && (
          <div className="mt-0.5 break-words whitespace-pre-wrap text-muted-foreground">{text}</div>
        )}
      </div>
    </div>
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
    <div
      className="my-2 flex items-start gap-2.5 rounded-lg border border-border border-l-4 border-l-amber-400 bg-amber-50/60 px-3 py-2 text-xs dark:border-l-amber-500 dark:bg-amber-950/15"
      role="alert"
      data-inline-user-turn-rejected="true"
    >
      <WarningSign className="mt-0.5 h-5 w-5 shrink-0" />
      <div className="min-w-0">
        <div className="font-medium text-foreground/90">Message not sent</div>
        <div className="mt-0.5 text-muted-foreground">
          Inline text was {attemptedBytes.toLocaleString()} bytes. The limit is {formattedLimit}.
        </div>
        <div className="mt-1 text-foreground/80">
          Cut the long text, then paste it into the composer again. Easy will add it as a
          pasted-text attachment.
        </div>
      </div>
    </div>
  );
}

/** Render a structured system entry (runtime `__openclaw.kind:"system"`) only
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
  return parts ? (
    <SystemNoticeStrip
      severity={system.severity}
      title={ROUTING_CARD_TITLE}
      text={parts.transition}
      detail={parts.reason || undefined}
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

export function SystemNoticeCard(
  { system, text, episode }: { system: SystemNoticeMeta; text: string; episode?: CompactionEpisode },
) {
  // Voice interruptions already render beside the caller's next message using
  // the authoritative [[e:voice-interrupt]] marker. Hide the duplicate system
  // entry here; the runtime model-context adapter omits that same duplicate.
  if (system.data?.source === "voice" && system.data?.event === "interrupted") {
    return null;
  }
  if (isSurfacePresenceNotice(system)) {
    return null;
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
    return <ExecApprovalNoticeCard system={system} />;
  }
  if (system.type === "vault-approval") {
    return <VaultApprovalNoticeCard system={system} />;
  }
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
        role="status"
      />
    );
  }
  if (system.type === "onboarding-kickoff") {
    return <OnboardingKickoffCard />;
  }
  if (system.type === "connection-status") {
    return <ConnectionStatusCard text={text} data={system.data} />;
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
    return (
      <SystemNoticeStrip
        severity="warn"
        text="Automatic update skipped"
        detail={text}
        headline
        role="status"
      />
    );
  }
  if (system.type === "timer-callback") {
    const uiMessage =
      typeof system.data?.uiMessage === "string" && system.data.uiMessage.trim()
        ? system.data.uiMessage.trim()
        : "Scheduled callback";
    return <SystemNoticeStrip severity="info" text={uiMessage} role="status" />;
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
  if (hasExplicitNoticeStrip(system)) {
    return (
      <SystemNoticeStrip
        severity={system.severity}
        text={
          system.type === "gateway-restart" ? gatewayInterruptionText(system.data) : text
        }
      />
    );
  }
  if (SYSTEM_ERROR_TYPES.has(system.type)) {
    const raw = typeof system.data?.rawError === "string" ? (system.data.rawError as string) : text;
    const model =
      typeof system.data?.model === "string" ? (system.data.model as string) : undefined;
    const modelFailure = parseTerminalModelFailure(system.data?.modelFailure);
    return (
      <ErrorBubbleCard
        message={text}
        model={model}
        modelFailure={modelFailure ?? undefined}
        rawDetails={raw}
      />
    );
  }
  // Abort notice: reuse the existing badge. The human reason is parsed from the
  // notice text (same text the legacy text-matched path uses).
  if (system.type === "abort") {
    return <AbortNoticeBadge reason={parseAbortNoticeReason(text)} />;
  }
  // A tool-failure guard stepped in: a distinct, protective card (not an error).
  if (system.type === "tool-guard") {
    return <GuardedNoticeCard text={text} data={system.data} />;
  }
  if (system.type === "model-fallback") {
    return <ModelFallbackNoticeCard system={system} text={text} />;
  }
  if (system.type === "model-refused") {
    // Carries `why` but never `trace`: nothing was tried, so there is no walk
    // to show. The explainer renders the sentence alone.
    return (
      <SystemNoticeStrip
        severity={system.severity}
        title={ROUTING_CARD_TITLE}
        text={text}
        explain={system.data}
      />
    );
  }
  return null;
}
