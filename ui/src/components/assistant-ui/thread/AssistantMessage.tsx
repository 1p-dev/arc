// Assistant message rendering: splits content into text / media / card
// segments and renders each; the steps the agent took (notes, tools,
// reasoning) leave the flow and show on the progress line while the reply
// runs, then behind the progress log in the footer once it settles.

import { Fragment, memo, useContext, useEffect, useId, useMemo, useRef, useState } from "react";
import { AlertTriangle, Clock } from "lucide-react";
import { Link, useNavigate } from "react-router-dom";
import { replyFooterModel } from "@/lib/reply-model";
import { cn } from "@/lib/utils";
import { chatDebug } from "@/lib/chat-debug";
import { MessagePrimitive, useMessage } from "@assistant-ui/react";
import {
  TeamChatMessageCard,
  extractTeammateReplyFromToolResult,
} from "@/components/chat/TeamChatMessageCard";
import type { MessageState } from "@assistant-ui/react";
import { useAuiState } from "@assistant-ui/store";
import { A2aCopyBoxCard } from "@/components/chat/A2aCopyBoxCard";
import { a2aCopyBoxesFromToolResult, type A2aToolCopyBox } from "@/lib/a2a-copy-box";
import { AudioMessagePart } from "@/components/chat/AudioMessagePart";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { SubagentInlineTranscript } from "@/components/chat/SubagentInline";
import { TodoCard } from "@/components/chat/TodoCard";
import { todoCallRenderKey } from "@/components/chat/todo-visibility";
import { useChatComposer, useChatIsCompacting } from "@/components/assistant-ui/AgentRuntimeProvider";
import { useGatewayStatus } from "@/gateway/hooks";
import { useSubagentInline } from "@/contexts/SubagentInlineContext";
import { useAgentList } from "@/monitors/hooks";
import { getAgentAvatarUrl, handleAvatarError } from "@/lib/agentAvatar";
import { avatarPopClass } from "@/lib/avatarPop";
import { RemoteAgentBadge } from "@/components/agents/RemoteAgentBadge";
import { isRemoteAgent } from "@/lib/agent-detail-policy";
import type { UiRemoteLiveVoice, UiTeamChatRecord } from "@/lib/message-converter";
import { importedReplyName, importSourceLogo, type UiImportedFrom } from "@/lib/imported-reply";
import type { UiScheduledTaskPost } from "@/lib/scheduled-task-post";
import { ProviderLogo } from "@/components/ProviderLogo";
import { resolveProviderFamily } from "@/components/modelProviders";
import {
  PROGRESS_IN_PROGRESS_ID,
  buildProgressEntries,
  isAnswerStreaming,
  isConsoleTool,
  progressLogEntries,
  splitProgressNotes,
  type ProgressEntry,
} from "@/lib/progress-entries";
import { PROGRESS_IN_PROGRESS_GRACE_MS } from "@/lib/progress-queue";
import {
  CompactLayoutContext,
  CurrentReplyContext,
  LatestTodoCallContext,
  OutboardAvatarsContext,
} from "./contexts";
import { CliConsole, UserPromptCardWrapper } from "./activity";
import { UiCardEntry, readUiId } from "@/components/ui-cards/chat/UiCardEntry";
import { useStableToggle } from "./disclosure";
import {
  extractAudioParts,
  extractFileParts,
  extractImageParts,
  extractMessageText,
  makeMediaKeyer,
  type UserContentPart,
} from "./message-helpers";
import { MessageCopyButton, MessageOverflowMenu, MessageTime, UserFilePart, UserImagePart } from "./message-parts";
import { SmartText } from "./smart-text";
import { isA2AControlMessage } from "./a2a-control";
import { PROGRESS_DISSOLVE_MS } from "@/lib/progress-line-motion";
import { ProgressLine } from "./ProgressLine";
import { ProgressLog, ProgressLogToggle } from "./ProgressLog";
import {
  AssistantMessageFooterMetadata,
  type AssistantMessageUsage,
  type AssistantMessageUsageAccounting,
} from "./AssistantMessageFooterMetadata";
import { Notice, NoticeText } from "@/components/ui/notice";
import { TeamChatSegment } from "@/components/team-view/TeamChatSegment";
import { readShownTeamId, TEAM_LIST_TOOL } from "@/components/team-view/team-show-result";

type Segment =
  | { kind: "text"; key: string; text: string }
  /** A light rule between two messages of the same reply (operator, 2026-09-05). */
  | { kind: "divider"; key: string }
  | { kind: "media"; key: string; parts: UserContentPart[] }
  | { kind: "todo"; key: string; renderKey: string; result: unknown; isRunning: boolean }
  /** An old `user_prompt` call from history, drawn read-only. */
  | { kind: "user-prompt"; key: string; args: Record<string, unknown>; result: unknown }
  /** An agent card (`ui_show`), drawn by the ui-cards mount (private-repo/1p/plans/ui-cards/details/build-seams.md S7). */
  | { kind: "ui-card"; key: string; toolCallId?: string; args: Record<string, unknown>; result: unknown; isRunning: boolean }
  /** A team `team_list` showed in the chat (`show: "chat"`), drawn live under the call. */
  | { kind: "team-view"; key: string; teamId: string }
  | { kind: "console"; key: string; command: string; result: unknown; isRunning: boolean }
  | { kind: "team-reply"; key: string; sessionKey: string; reply: string }
  /** A link, code or address the connections tool handed the person to copy. */
  | { kind: "a2a-copy"; key: string; box: A2aToolCopyBox }
  | { kind: "subagent"; key: string; sessionKey: string; agentId?: string; isRunning: boolean };

/**
 * The spawned helper's `sessionKey` + `agentId`, from the spawn call's args
 * (the canonical key passed in by the parent) or, failing that, from the
 * `childSessionKey` in its JSON result.
 */
function readSpawnedSubagent(
  args: Record<string, unknown>,
  result: unknown,
): { sessionKey: string; agentId?: string } | null {
  let sessionKey = typeof args.sessionKey === "string" ? args.sessionKey : undefined;
  const agentId = typeof args.agentId === "string" ? args.agentId : undefined;
  if (!sessionKey && result) {
    try {
      const parsed =
        typeof result === "string" ? JSON.parse(result) : (result as { childSessionKey?: string });
      if (parsed && typeof parsed.childSessionKey === "string") sessionKey = parsed.childSessionKey;
    } catch {
      /* ignore */
    }
  }
  return sessionKey ? { sessionKey, agentId } : null;
}

function useMessageSegments(message: MessageState) {
  const threadIsRunning = useAuiState((s) => s.thread.isRunning);
  const currentReplyId = useContext(CurrentReplyContext);
  // The reply the thread is producing is "running": the current reply as the
  // thread identifies it (the latest assistant message not superseded by a
  // human turn, which holds across the runtime's own injected rows), or,
  // where the thread does not say, the genuinely-last message with
  // assistant-ui's running status. Only while the thread itself is running:
  // its auto-status can lag a missed lifecycle edge, and without this guard
  // the last bubble could keep its progress line forever.
  const isCurrentReply =
    currentReplyId !== null
      ? message.id === currentReplyId
      : message.status?.type === "running" && message.isLast === true;
  const isRunning = threadIsRunning && isCurrentReply;
  const content = Array.isArray(message.content) ? message.content : [];

  const segments: Segment[] = [];
  let proseTextIndex = 0;
  let mediaIndex = 0;
  let todoIndex = 0;
  let promptIndex = 0;
  let cardIndex = 0;
  let dividerIndex = 0;
  const audioSourceOccurrences = new Map<string, number>();
  const mediaSegmentKey = makeMediaKeyer();
  // A further message of the same reply is separated from what is already
  // on screen by a light rule, drawn before its first visible content (a
  // message of steps alone puts nothing on screen and draws none). After a
  // card the words run on with no rule: the card is part of the reply
  // (private-repo/1p/plans/ui-cards/decisions/2026-oct/01-scope-and-standard.md 47).
  let dividerPending = false;
  const push = (segment: Segment) => {
    if (dividerPending) {
      const last = segments[segments.length - 1]?.kind;
      if (last !== "ui-card" && last !== "team-view") segments.push({ kind: "divider", key: `divider:${dividerIndex}` });
      dividerIndex += 1;
      dividerPending = false;
    }
    segments.push(segment);
  };

  for (const part of content) {
    if ((part as { messageStart?: true }).messageStart && segments.length > 0) dividerPending = true;
    if (part.type === "text" && part.text.length > 0) {
      // Progress notes ("[*] Checking your calendar") are steps, not prose:
      // they show on the progress line and in the log, never in the answer.
      const text = splitProgressNotes(part.text).text;
      if (!text) continue;
      const audioSource = audioSayResultSource(text);
      if (audioSource) {
        const occurrence = audioSourceOccurrences.get(audioSource) ?? 0;
        audioSourceOccurrences.set(audioSource, occurrence + 1);
        push({
          kind: "text",
          key: `audio-say:${audioSource}:${occurrence}`,
          text,
        });
      } else {
        // Key prose independently from generated player markup. The live
        // overlay can present text before a tool while the durable transcript
        // later presents tool, player, then the same text. A visual-position
        // key remounts that text on every hand-off; its prose ordinal does not.
        push({ kind: "text", key: `text:${proseTextIndex}`, text });
        proseTextIndex += 1;
      }
    } else if (
      (part.type === "image" && typeof part.image === "string") ||
      (part.type === "file" && typeof part.data === "string" && typeof part.mimeType === "string") ||
      (part.type === "audio" && typeof part.url === "string")
    ) {
      const last = segments[segments.length - 1];
      if (last?.kind === "media" && !dividerPending) {
        last.parts.push(part as UserContentPart);
      } else {
        // Keyed on what the media OWNS, never on its ordinal. A browser-driving
        // reply grows a row per step, and anything added, dropped or regrouped
        // ahead of a settled screenshot moves every ordinal after it; the
        // pictures then remounted and replayed their fade-in on every step
        // (operator, 2026-09-17). The ordinal survives only as the fallback for
        // media with no source of its own.
        push({
          kind: "media",
          key: `media:${mediaSegmentKey(part as UserContentPart, String(mediaIndex))}`,
          parts: [part as UserContentPart],
        });
        mediaIndex += 1;
      }
    } else if (part.type === "tool-call" && part.toolName === "user_prompt") {
      // A user_prompt call in history (the tool is retired): drawn as the form it asked, read-only.
      push({
        kind: "user-prompt",
        key: `user-prompt:${part.toolCallId ?? promptIndex}`,
        args: (part.args ?? {}) as Record<string, unknown>,
        result: part.result,
      });
      promptIndex += 1;
    } else if (part.type === "tool-call" && part.toolName === "ui_show") {
      // An agent card gets its own segment, drawn by the card mount, once the
      // call's result names the card. A call still running, a recipe fetched
      // to start from (`ui_show` with only `recipe` answers with the recipe
      // and shows nothing, DECISIONS 60) and a refused call show nothing, so
      // they are no segment: they hold no place in the reply and ask for no
      // rule. As segments they drew a 96 px placeholder while running that
      // vanished when the answer came back, and a rule apiece over nothing
      // once settled: three such calls were three empty bands in the reply
      // and the chat stepped up and back three times (2026-10-08).
      if (!readUiId(part.result)) continue;
      push({
        kind: "ui-card",
        key: `ui-card:${part.toolCallId ?? cardIndex}`,
        toolCallId: part.toolCallId,
        args: (part.args ?? {}) as Record<string, unknown>,
        result: part.result,
        isRunning: false,
      });
      cardIndex += 1;
    } else if (part.type === "tool-call" && part.toolName === "todo") {
      push({
        kind: "todo",
        key: `todo:${part.toolCallId ?? todoIndex}`,
        renderKey: todoCallRenderKey(message.id, part.toolCallId, todoIndex),
        result: part.result,
        isRunning: part.result === undefined && !part.isError && isRunning,
      });
      todoIndex += 1;
    } else if (part.type === "tool-call") {
      const args = (part.args ?? {}) as Record<string, unknown>;
      const toolRunning = part.result === undefined && !part.isError && isRunning;
      const key = part.toolCallId ?? `tool:${segments.length}`;
      // cli_mirror runs keep their always-open carbon console in the body,
      // where the operator can watch it, rather than behind the log.
      if (isConsoleTool(part.toolName)) {
        push({
          kind: "console",
          key: `console:${key}`,
          command:
            (typeof args.command === "string" ? args.command : "") ||
            (typeof args.tailFile === "string" ? args.tailFile : ""),
          result: part.result,
          isRunning: toolRunning,
        });
      }
      // A team the agent showed in the chat draws live under its call, once the result says so: a call still running,
      // a list, a team shown in a tab and a refused call draw nothing extra.
      if (part.toolName === TEAM_LIST_TOOL && args.show === "chat") {
        const teamId = readShownTeamId(part.result);
        if (teamId) push({ kind: "team-view", key: `team-view:${key}`, teamId });
      }
      // A coding harness's own subagent is a helper session of this chat (`harness_subagent`, its Arc session in
      // `sessionKey`): drawn as Arc's own spawned helpers are.
      if (part.toolName === "harness_subagent" && typeof args.sessionKey === "string") {
        push({
          kind: "subagent",
          key: `subagent:${key}`,
          sessionKey: args.sessionKey,
          agentId: args.sessionKey.split(":")[1],
          isRunning: toolRunning,
        });
      }
      if (part.toolName === "oc_sessions_spawn") {
        const spawned = readSpawnedSubagent(args, part.result);
        if (spawned) {
          push({
            kind: "subagent",
            key: `subagent:${key}`,
            sessionKey: spawned.sessionKey,
            agentId: spawned.agentId,
            isRunning: toolRunning,
          });
        }
      }
      // Teammate replies that came back inside sessions_send tool results
      // exist ONLY in that JSON -- surface each as a team-chat message so the
      // operator sees the reply even when the agent never quotes it (e.g. the
      // relay turn died in a runtime restart).
      const reply = extractTeammateReplyFromToolResult(part.toolName, part.result);
      if (reply) {
        push({
          kind: "team-reply",
          key: `team-reply:${key}`,
          sessionKey: reply.sessionKey,
          reply: reply.reply,
        });
      }
      // A share link, a pairing code or a public address goes in a copy box
      // beside the step that produced it, from the typed line in the tool's
      // answer and never from the prose around it.
      a2aCopyBoxesFromToolResult(part.toolName, part.result).forEach((box, index) => {
        push({ kind: "a2a-copy", key: `a2a-copy:${key}:${index}`, box });
      });
    }
  }

  return { segments, isRunning: !!isRunning, threadIsRunning, content };
}

const MODEL_DIRECTIVE_ACK_RE = /^Model (set to|reset to default)\s.+\.\s*$/;
const AUDIO_SAY_RESULT_TAG_RE = /<audio\b[^>]*\sdata-audio-say-result(?:\s*=|(?=[\s/>]))/i;
const AUDIO_SOURCE_ATTRIBUTE_RE = /\ssrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i;

function audioSayResultSource(text: string): string | null {
  if (!AUDIO_SAY_RESULT_TAG_RE.test(text)) return null;
  const match = AUDIO_SOURCE_ATTRIBUTE_RE.exec(text);
  return match?.[1] ?? match?.[2] ?? match?.[3] ?? "pending";
}

/** A rule only ever sits between two visible things: one left at the end, or
 *  before another rule, by a segment filtered out after it goes. */
function withoutDanglingDividers(segments: Segment[]): Segment[] {
  return segments.filter(
    (segment, index) =>
      segment.kind !== "divider" ||
      (index < segments.length - 1 && segments[index + 1].kind !== "divider"),
  );
}

/** True once `flag` has held true for `ms` without a break; false the moment it falls. */
function useHeld(flag: boolean, ms: number): boolean {
  const [held, setHeld] = useState(false);
  useEffect(() => {
    if (!flag) {
      setHeld(false);
      return;
    }
    const timer = setTimeout(() => setHeld(true), ms);
    return () => clearTimeout(timer);
  }, [flag, ms]);
  return flag && held;
}

/** True while `flag` is true and for `ms` after it falls, so an exit can play. */
function useLinger(flag: boolean, ms: number): boolean {
  const [lingering, setLingering] = useState(flag);
  if (flag && !lingering) setLingering(true);
  useEffect(() => {
    if (flag) return;
    const timer = setTimeout(() => setLingering(false), ms);
    return () => clearTimeout(timer);
  }, [flag, ms]);
  return flag || lingering;
}

export const AssistantMessage = memo(function AssistantMessage() {
  const message = useMessage();
  const squeezed = useContext(CompactLayoutContext);
  // Room for the avatar outside the reading column; without it the in-row
  // header (the phone layout) serves at every window size, so nothing sits
  // past the viewport's edge to grow a horizontal scrollbar.
  const outboard = useContext(OutboardAvatarsContext);
  const latestTodoCallKey = useContext(LatestTodoCallContext);
  const { showInline: showSubagentsInline } = useSubagentInline();
  const { segments, isRunning, threadIsRunning, content } = useMessageSegments(message);
  const [confirmedEmptyTodoCallKey, setConfirmedEmptyTodoCallKey] = useState<string | null>(null);
  const visibleSegments = withoutDanglingDividers(
    latestTodoCallKey
      ? segments.filter(
          (segment) =>
            segment.kind !== "todo" ||
            (segment.renderKey === latestTodoCallKey &&
              segment.renderKey !== confirmedEmptyTodoCallKey),
        )
      : segments.filter(
          (segment) =>
            segment.kind !== "todo" || segment.renderKey !== confirmedEmptyTodoCallKey,
        ),
  );

  // The steps behind this reply, in order: what the progress line shows while
  // it runs and what the progress log opens to afterwards. One derivation
  // from the same parts, so the two never disagree.
  // A gateway restart or a dropped socket mid-run: the line says "Gateway
  // interrupted" until the connection is back, and the chat's own reconnect
  // repair decides whether the run is still going (operator ruling).
  const { status: gatewayStatus } = useGatewayStatus();
  const interrupted = isRunning && gatewayStatus !== "connected";
  // The card's tail is the live overlay while the answer streams; once the
  // durable rows hold everything the answer is complete, and a run that goes
  // on past it reads "In progress".
  const liveTail = (message.metadata?.custom as { liveTail?: unknown } | undefined)?.liveTail === true;
  const progressEntries = useMemo<ProgressEntry[]>(
    () => buildProgressEntries(content, { isRunning, interrupted, answerComplete: !liveTail }),
    [content, isRunning, interrupted, liveTail],
  );
  const answerStreaming = isAnswerStreaming(progressEntries);
  const lastEntry = progressEntries[progressEntries.length - 1];
  // The live log's last row: what the run is doing beyond its steps.
  const liveTailEntry = isRunning && lastEntry?.transient ? lastEntry : undefined;
  const logEntries = useMemo(() => progressLogEntries(progressEntries), [progressEntries]);
  const logId = useId();
  const [logOpen, toggleLog] = useStableToggle(`progress-log:${message.id}`);
  // No more progress once the answer has started: the line blurs away the
  // moment the reply's own text is streaming, whatever it still had queued.
  // If the agent then resumes with more calls (a multi-step answer), the
  // line starts again from that point with a fresh queue. Operator rulings.
  // "In progress" waits a grace: the durable row of a reply's last message
  // lands a moment before the run's end frame, and that moment must not
  // flash the line. A line already on show goes straight to it.
  const inProgressTail = lastEntry?.id === PROGRESS_IN_PROGRESS_ID;
  const inProgressHeld = useHeld(isRunning && inProgressTail, PROGRESS_IN_PROGRESS_GRACE_MS);
  const lineWasActiveRef = useRef(false);
  // A compaction is the platform working on the conversation, not the agent
  // thinking, and the episode component is already saying so a few rows down.
  // Before 2026-09-16 the thinker ran right through a compaction -- the run
  // never ends, it pauses at a safe seam and resumes -- so the operator saw
  // "Working on it" beside a "Compacting the conversation" pill. Decided on the
  // runtime's own compaction flag, never on anything the model wrote.
  const isCompacting = useChatIsCompacting();
  const lineActive =
    isRunning &&
    !answerStreaming &&
    !isCompacting &&
    (!inProgressTail || inProgressHeld || lineWasActiveRef.current);
  useEffect(() => {
    lineWasActiveRef.current = lineActive;
  });
  // This card is being replaced while the run goes on (the streamed overlay
  // giving way to durable rows, a tools-load continuation): its line leaves
  // at once and the next card's line continues the same sequence.
  const handingOff = threadIsRunning && !isRunning;
  // Otherwise keep the line mounted long enough after it closes to blur away.
  const lineMounted = useLinger(lineActive, handingOff ? 0 : PROGRESS_DISSOLVE_MS);
  // Debug trail: which input decides whether this card carries the line.
  const lastEntryTrace = lastEntry ? `${lastEntry.id}/${lastEntry.status}` : "none";
  useEffect(() => {
    if (!chatDebug.enabled) return;
    chatDebug.log("state", "progress:card", undefined,
      `id=${message.id} last=${message.isLast === true} thread=${threadIsRunning} running=${isRunning} line=${lineActive} writing=${answerStreaming} live=${liveTail} tail=${lastEntryTrace} parts=${content.length} gateway=${gatewayStatus}`);
  }, [message.id, message.isLast, threadIsRunning, isRunning, lineActive, answerStreaming, liveTail, lastEntryTrace, content.length, gatewayStatus]);

  // Model-directive ack messages ("Model set to ...") render nothing. Detect it
  // here but DO NOT return yet -- every hook below must run on every render, or
  // the hook count changes between renders and React throws #310 ("rendered more
  // hooks than during the previous render"). Bail out after the hooks instead.
  let isModelDirectiveAck = false;
  if (Array.isArray(message.content) && message.content.length === 1) {
    const part = message.content[0];
    if (part.type === "text" && typeof part.text === "string" && MODEL_DIRECTIVE_ACK_RE.test(part.text.trim())) {
      isModelDirectiveAck = true;
    }
  }

  // A2A control-token replies ("NO_REPLY" / "REPLY_SKIP") are protocol
  // plumbing, not operator content -- suppress the whole message, thinking
  // block included. Same hooks-safe deferred bail as isModelDirectiveAck.
  const isA2AControl = isA2AControlMessage(message.content);

  const { agentName, sessionKey } = useChatComposer();
  const agents = useAgentList();
  const senderAgent = useMemo(() => {
    const aid = (message.metadata?.custom as Record<string, unknown> | undefined)?.agentId as string | undefined
      ?? agentName;
    return agents.find((a) => a.id === aid) ?? { id: aid ?? "main" };
  }, [agents, agentName, message.metadata]);
  const senderAvatarUrl = getAgentAvatarUrl(senderAgent);
  // A direct chat with an imported agent: every reply in it was produced on the
  // instance that shared the agent, so the name row says so with the same badge
  // the roster, the picker and the Connections page use. Read from the roster's
  // execution kind, never from the id -- the id is a naming convention and the
  // kind is a decision the runtime made and sent.
  // `senderAgent` falls back to a bare `{ id }` when the roster has no row for
  // it, and a bare id says nothing about where the agent runs. The `in` narrows
  // to the roster row; without one the answer is correctly no.
  const senderIsRemoteAgent = isRemoteAgent("executionKind" in senderAgent ? senderAgent : undefined);
  // A cohesive assistant card can receive later tool/result/continuation rows.
  // Decide its avatar entrance once when the card mounts; a later timestamp
  // update must not re-add the animation class and make the same avatar pop
  // again mid-run.
  const [senderAvatarPopClass] = useState(() => avatarPopClass(message.createdAt));
  const navigate = useNavigate();
  // A remote live voice line (Fast voice): the provider's voice model spoke
  // it, not the agent, so the card is that provider's, by its name and its
  // square logo. Chained calls' rows carry no record and stay the agent's.
  const remoteLiveVoice = (message.metadata?.custom as { remoteLiveVoice?: UiRemoteLiveVoice } | undefined)
    ?.remoteLiveVoice;
  const remoteVoiceProvider = remoteLiveVoice?.speaker === "voice-model" ? remoteLiveVoice.provider : undefined;
  // A reply brought in from another assistant: that product wrote it, so the
  // card is the product's, by its name and its logo, and opens no agent page.
  const importedFrom = remoteVoiceProvider
    ? undefined
    : (message.metadata?.custom as { importedFrom?: UiImportedFrom } | undefined)?.importedFrom;
  const importedLogo = importedFrom ? importSourceLogo(importedFrom.source) : undefined;
  // An answer a scheduled task posted into this chat: still the agent's, with
  // the task named beside the agent and linked to its page.
  const scheduledTask = (message.metadata?.custom as { scheduledTask?: UiScheduledTaskPost } | undefined)
    ?.scheduledTask;
  // Someone other than the agent spoke: no link to the agent's page, no badge.
  const senderIsNotAgent = !!remoteVoiceProvider || !!importedFrom;
  const senderDisplayName = remoteVoiceProvider
    ? resolveProviderFamily(remoteVoiceProvider).label
    : importedFrom
      ? importedReplyName(importedFrom)
      : (senderAgent as { name?: string }).name
        ?? (senderAgent as { id?: string }).id
        ?? "Assistant";
  const renderSenderAvatar = (className: string) => importedFrom ? (
    <span
      className={`shrink-0 ${className}`}
      title={`Imported from ${senderDisplayName}`}
      data-imported-reply={importedLogo ?? "other"}
    >
      <ProviderLogo
        providerId={importedLogo}
        name={senderDisplayName}
        className={`w-8 h-8 shadow-sm ${senderAvatarPopClass}`}
      />
    </span>
  ) : remoteVoiceProvider ? (
    <span
      className={`shrink-0 ${className}`}
      title={`${senderDisplayName} voice model`}
      data-remote-live-voice={remoteVoiceProvider}
    >
      <ProviderLogo
        providerId={remoteVoiceProvider}
        name={senderDisplayName}
        className={`w-8 h-8 shadow-sm ${senderAvatarPopClass}`}
      />
    </span>
  ) : (
    <button
      type="button"
      onClick={() => navigate(`/agents/${senderAgent.id}`)}
      className={`group shrink-0 rounded-full cursor-pointer ${className}`}
      title={`Open ${senderDisplayName}'s page`}
      aria-label={`Open ${senderDisplayName}'s page`}
    >
      <img
        src={senderAvatarUrl}
        alt={senderDisplayName}
        onError={handleAvatarError(senderAgent ?? { name: senderDisplayName })}
        className={`w-8 h-8 rounded-full object-cover ring-2 ring-card group-hover:ring-primary/40 shadow-sm transition ${senderAvatarPopClass}`}
        draggable={false}
      />
    </button>
  );
  // A reply made only of steps (a tools_load, say) still has a row: its
  // footer holds the log.
  const hasAnyContent = visibleSegments.length > 0 || logEntries.length > 0;

  const isLast = message.isLast;
  const customMeta = message.metadata?.custom as Record<string, unknown> | undefined;
  const teamChat = customMeta?.teamChat as UiTeamChatRecord | undefined;
  const teamChatText = teamChat
    ? visibleSegments
        .flatMap((segment) => (segment.kind === "text" ? [segment.text] : []))
        .join("\n")
        .trim()
    : "";
  const msgProvider = typeof customMeta?.provider === "string" ? customMeta.provider : undefined;
  // A placeholder the runtime wrote in a model's place names no model (lib/reply-model.ts).
  const msgModel = replyFooterModel(msgProvider, typeof customMeta?.model === "string" ? customMeta.model : undefined);
  const msgUsage = customMeta?.usage as AssistantMessageUsage | undefined;
  const msgUsageAccounting = customMeta?.usageAccounting as
    | AssistantMessageUsageAccounting
    | undefined;
  const failedAttempt = customMeta?.failedAttempt as { reason?: "error" | "aborted" } | undefined;

  // Safe to bail now -- all hooks above ran unconditionally.
  if (isModelDirectiveAck || isA2AControl) return null;
  if (teamChat && teamChatText) {
    return (
      <TeamChatMessageCard
        teamChat={teamChat}
        sourceSessionKey={teamChat.fromSessionKey}
        text={teamChatText}
        createdAt={message.createdAt}
      />
    );
  }
  if (!hasAnyContent && !isRunning) return null;

  // Builds the element for one segment. Kept as a plain helper so each segment
  // can be wrapped in its own ErrorBoundary below -- this only CREATES elements,
  // so a faulty card throws inside its own render, where the boundary sees it.
  const renderSegment = (seg: (typeof visibleSegments)[number]) => {
    if (seg.kind === "text") {
      return <SmartText text={seg.text} textPart="reply" />;
    }
    if (seg.kind === "divider") {
      return <hr className="my-3 border-0 border-t border-border/60" />;
    }
    if (seg.kind === "console") {
      return <CliConsole command={seg.command} result={seg.result} isRunning={seg.isRunning} />;
    }
    if (seg.kind === "team-reply") {
      return <TeamChatMessageCard embedded sourceSessionKey={seg.sessionKey} text={seg.reply} />;
    }
    if (seg.kind === "a2a-copy") {
      return <A2aCopyBoxCard box={seg.box} />;
    }
    if (seg.kind === "subagent") {
      if (!showSubagentsInline) return null;
      return (
        <SubagentInlineTranscript
          sessionKey={seg.sessionKey}
          agentId={seg.agentId}
          isRunning={seg.isRunning || isRunning}
        />
      );
    }
    if (seg.kind === "user-prompt") {
      return (
        <UserPromptCardWrapper args={seg.args} result={seg.result} />
      );
    }
    if (seg.kind === "ui-card") {
      return (
        <UiCardEntry
          args={seg.args}
          toolCallId={seg.toolCallId}
          result={seg.result}
          isRunning={seg.isRunning}
          createdAt={message.createdAt}
        />
      );
    }
    if (seg.kind === "team-view") {
      return <TeamChatSegment teamId={seg.teamId} />;
    }
    if (seg.kind === "todo") {
      return (
        <TodoCard
          result={seg.result}
          isRunning={seg.isRunning}
          live={threadIsRunning}
          onConfirmedEmpty={() => setConfirmedEmptyTodoCallKey(seg.renderKey)}
        />
      );
    }
    if (seg.kind === "media") {
      const fileParts = extractFileParts(seg.parts);
      const imageParts = extractImageParts(seg.parts);
      const audioUrls = extractAudioParts(seg.parts);
      // One keyer for the whole group: each card is keyed on its own workspace
      // reference or source, so a settled picture keeps its element when a
      // sibling joins or leaves the group.
      const keyOf = makeMediaKeyer();
      return (
        <div className="my-2 space-y-2">
          {fileParts.map((part, index) => (
            <UserFilePart
              key={`file-${keyOf(part, `${seg.key}-${index}`)}`}
              data={part.data}
              filename={part.filename}
              mimeType={part.mimeType}
              workspaceId={part.workspaceId}
              path={part.path}
            />
          ))}
          {imageParts.map((part, index) => (
            <UserImagePart
              key={`image-${keyOf(part, `${seg.key}-${index}`)}`}
              image={part.image}
              filename={part.filename}
              mimeType={part.mimeType}
              workspaceId={part.workspaceId}
              path={part.path}
            />
          ))}
          {audioUrls.map((url, index) => (
            <AudioMessagePart
              key={`audio-${keyOf({ type: "audio", url }, `${seg.key}-${index}`)}`}
              url={url}
            />
          ))}
        </div>
      );
    }
    return null;
  };

  // The log can be opened from the first "Thinking" on: while the reply runs
  // the panel exists even before its first step (operator, 2026-09-06).
  const showLog = logEntries.length > 0 || isRunning;
  // The footer settles the moment the line closes: when the answer starts
  // streaming, the time and the steps toggle are already known, and the
  // model and usage join them when the final row lands. The actions menu
  // waits for the run to end.
  // ... once the line has blurred away: the settled row waits for the
  // dissolve rather than fading in under it (operator, 2026-09-06: the
  // blur-away was never seen).
  const footerSettled = !lineMounted;

  // Before the first visible content a running reply is the avatar with the
  // line beside it, centred on it: no name, no empty body. The name and the
  // full layout come with the content (operator, 2026-09-06). The line keeps
  // its sequence across the move: it re-attaches by the chat's key.
  // As the first content lands the line moves house, from beside the avatar
  // to the footer, and goes at once rather than blurring away under the new
  // text (operator, 2026-09-06: "instant vanish" over that).
  const starting = isRunning && visibleSegments.length === 0;
  if (starting) {
    return (
      <div className="flex items-start gap-3" data-reply-starting="true">
        {!squeezed && outboard && renderSenderAvatar("hidden md:block -mt-px -ml-11")}
        <MessagePrimitive.Root className="group relative flex-1 min-w-0">
          {/* The log opens beside the avatar, in the line's place: the line's
              box folds away and the panel takes the column (operator,
              2026-09-06). */}
          <div className={cn("flex gap-2", logOpen ? "items-start" : "items-center")}>
            {!squeezed && renderSenderAvatar(outboard ? "md:hidden" : "")}
            <div className="min-w-0 flex-1">
              <div
                data-progress-slot={logOpen ? "folded" : "open"}
                className={cn("relative", logOpen ? "h-0 overflow-hidden" : "h-[30px]")}
              >
                {lineMounted && (
                  <ProgressLine
                    entries={progressEntries}
                    active={lineActive}
                    sequenceKey={sessionKey}
                    handoff={handingOff}
                    onOpenLog={showLog ? toggleLog : undefined}
                    hidden={logOpen}
                  />
                )}
              </div>
              {showLog && (
                <ProgressLog entries={logEntries} open={logOpen} id={logId} onClose={toggleLog} live={isRunning} tail={liveTailEntry} />
              )}
            </div>
          </div>
        </MessagePrimitive.Root>
      </div>
    );
  }

  // Settled, and nothing in the body: see the branch below.
  const stepsOnly = !isRunning && visibleSegments.length === 0 && !failedAttempt;

  // The footer: the progress line while the reply runs, then the settled
  // row (time, steps, model, usage, actions) and the log it opens.
  const footer = (
    <>
      {/* Footer slot -- a fixed-height box reserved from the moment the
          bubble mounts, holding everything that comes and goes at the end
          of a message: the progress line while this message is the running
          tail, the log toggle + time + model + usage row once it settles.
          The two are absolute layers that cross-fade INSIDE the box over
          150 ms (operator ruling); nothing here may add or remove height,
          because the thread is bottom-pinned and any footer resize bounces
          the whole chat above it. */}
      {/* With the live log open the line's slot folds away, so the log
          sits where the line was rather than under an empty band
          (operator, 2026-09-06); the slot is its 30 px again when the
          log closes or the reply settles. */}
      <div
        data-progress-slot={lineActive && logOpen ? "folded" : "open"}
        // Pulled up under a body's text; a line with no body above it keeps its place.
        className={cn("relative mb-1", !stepsOnly && "-mt-2", lineActive && logOpen ? "h-0 overflow-hidden" : "h-[30px]")}
      >
        <span
          className={`absolute inset-0 flex items-center gap-2 transition-opacity duration-150 ${
            footerSettled ? "opacity-100" : "opacity-0 pointer-events-none"
          }`}
        >
          {/* Children unmount while the line runs: hiding them with opacity
              alone would leave invisible but keyboard-focusable buttons in
              the tab order (the axe aria-hidden-focus violation). */}
          {footerSettled && (
            <Fragment>
              {/* Clipped across only: the actions trigger's press reaches over and under the row on a touch screen. */}
              <span className="inline-flex min-w-0 flex-1 items-center gap-1 overflow-x-clip whitespace-nowrap text-xs text-muted-foreground">
                <MessageTime date={message.createdAt} />
                {showLog && (
                  <ProgressLogToggle
                    count={logEntries.length}
                    open={logOpen}
                    onToggle={toggleLog}
                    controlsId={logId}
                  />
                )}
                <AssistantMessageFooterMetadata
                  // A scheduled task's post has no model of its own in this
                  // chat: the runtime wrote the row, the task's run made it.
                  model={scheduledTask ? undefined : msgModel}
                  provider={msgProvider}
                  usage={msgUsage}
                  usageAccounting={msgUsageAccounting}
                />
                {!isRunning && <MessageOverflowMenu />}
              </span>
            </Fragment>
          )}
        </span>
        <span
          aria-hidden={!lineActive}
          // The line sits 8 px lower in the slot than the settled row, a
          // little air between it and the text above (operator ruling,
          // 2026-09-06); the slot itself keeps its height.
          className={`absolute inset-x-0 top-2 -bottom-2 flex items-center pointer-events-none transition-opacity duration-150 ${
            // The line's own dissolve is its exit; the layer only goes when
            // the line has gone, so the blur-away is seen in full.
            lineMounted ? "opacity-100" : "opacity-0"
          }`}
        >
          {/* Mounted only while this message runs (plus the blur-away): the
              spinner is an infinite animation, and every settled message in
              the thread would otherwise pay for it forever. */}
          {lineMounted && (
            <ProgressLine
              entries={progressEntries}
              active={lineActive}
              sequenceKey={sessionKey}
              handoff={handingOff}
              onOpenLog={showLog ? toggleLog : undefined}
              hidden={logOpen}
            />
          )}
        </span>
      </div>
      {/* The log opens from the settled footer, or from a click on the
          running line, in which case it grows as the steps land. It stays
          mounted so opening and closing both slide. */}
      {showLog && (
        <ProgressLog entries={logEntries} open={logOpen} id={logId} onClose={toggleLog} live={isRunning} tail={liveTailEntry} />
      )}
    </>
  );

  // A reply, or a part of one, with nothing to read: the steps that sent a
  // teammate message before its card, the steps before a message the
  // operator sent mid-run, a reply that ended without words. As a card it
  // was the avatar and the name over an empty body, read as a blank
  // message between the rows around it (operator, 2026-10-02). It is
  // drawn as its footer line alone; the steps, the model and the tokens
  // stay one click away. Anything visible in the body keeps the card.
  if (stepsOnly) {
    return (
      <div className="flex items-start gap-3" data-reply-steps-only="true">
        <MessagePrimitive.Root className="group relative flex-1 min-w-0">
          <span className="sr-only">{senderDisplayName}</span>
          {footer}
        </MessagePrimitive.Root>
      </div>
    );
  }

  return (
    <div className="flex items-start gap-3">
      {/* Squeezed side-chat (next to a wide preview): drop the avatar, keep
          the name -- the narrow column has no room for it. */}
      {!squeezed && outboard && (
        // Keep the avatar outside the desktop reading column, mirroring the
        // operator avatar, so message text stays centred over the composer.
        renderSenderAvatar("hidden md:block mt-3 -ml-11")
      )}
      <MessagePrimitive.Root className="group group/message-copy relative flex-1 min-w-0">
        {!isRunning && (
          <MessageCopyButton
            text={splitProgressNotes(extractMessageText(message.content)).text}
            className="absolute right-0 top-[10px] z-10 bg-transparent shadow-none"
          />
        )}
        {/* pb-2 / mb-1.5: a little air between the name and the text under it
            (operator, 2026-09-06: "a little cramped"); the same in every card
            that puts a name over text. */}
        <div className={cn("flex items-center gap-2 pt-3 pb-2", outboard && "md:hidden")}>
          {!squeezed && renderSenderAvatar("")}
          {senderIsNotAgent ? (
            <span className="text-xs font-semibold text-foreground leading-tight tracking-tight">
              <bdi>{senderDisplayName}</bdi>
            </span>
          ) : (
            <button
              type="button"
              onClick={() => navigate(`/agents/${senderAgent.id}`)}
              className="text-xs font-semibold text-foreground leading-tight tracking-tight cursor-pointer hover:underline"
              title={`Open ${senderDisplayName}'s page`}
            >
              {senderDisplayName}
            </button>
          )}
          {senderIsRemoteAgent && !senderIsNotAgent ? <RemoteAgentBadge /> : null}
          {importedFrom ? <ImportedTag /> : null}
          {scheduledTask ? <ScheduledTaskTag task={scheduledTask} /> : null}
        </div>
        <div className={cn("hidden items-center gap-2 text-xs font-semibold text-foreground leading-tight pt-3 mb-1.5 tracking-tight", outboard && "md:flex")}>
          {senderIsNotAgent ? (
            <span><bdi>{senderDisplayName}</bdi></span>
          ) : (
            <button
              type="button"
              onClick={() => navigate(`/agents/${senderAgent.id}`)}
              className="cursor-pointer hover:underline"
              title={`Open ${senderDisplayName}'s page`}
            >
              {senderDisplayName}
            </button>
          )}
          {senderIsRemoteAgent && !senderIsNotAgent ? <RemoteAgentBadge /> : null}
          {importedFrom ? <ImportedTag /> : null}
          {scheduledTask ? <ScheduledTaskTag task={scheduledTask} /> : null}
        </div>
        {failedAttempt && (
          // Above the body, never in the footer: the footer is a fixed-height
          // box the thread's bottom-pinning depends on, and this line has to
          // be read BEFORE the text it qualifies, not after it.
          <FailedAttemptNotice stopped={failedAttempt.reason === "aborted"} />
        )}
        <div className={`text-foreground pb-3 text-base${failedAttempt ? " opacity-70" : ""}`}>
          {visibleSegments.map((seg) => (
            // One malformed card must not take the chat down with it. Card args
            // are unvalidated model output off a persisted tool call, so a render
            // fault is always possible; without a boundary here React unmounts
            // the whole tree and the chat area goes black on every open, with the
            // transcript perfectly intact (#372).
            <ErrorBoundary
              key={seg.key}
              label={`chat-segment:${seg.kind}`}
              fallback={<SegmentErrorNotice />}
            >
              {renderSegment(seg)}
            </ErrorBoundary>
          ))}
        </div>
        {footer}
      </MessagePrimitive.Root>
    </div>
  );
});

/** The note above a reply that is the fragment of a failed or stopped attempt, on the notice surface. */
export function FailedAttemptNotice({ stopped }: { stopped: boolean }) {
  return (
    <Notice role="note" tone="warning" accent className="mb-2">
      <AlertTriangle aria-hidden />
      <NoticeText className="text-muted-foreground">
        <span className="font-semibold text-foreground">{stopped ? "Stopped attempt" : "Failed attempt"}</span>{" "}
        {stopped
          ? "-- this generation was cut short, so what follows is the fragment it had produced rather than a finished answer."
          : "-- the model errored partway through, so what follows is the fragment it had produced rather than a finished answer."}
      </NoticeText>
    </Notice>
  );
}

/** What a part of a reply shows when it cannot be drawn (each segment's error boundary). */
export function SegmentErrorNotice() {
  return (
    <Notice role="status" thread>
      <NoticeText className="text-muted-foreground">This part of the message could not be displayed.</NoticeText>
    </Notice>
  );
}

/** Beside the agent's name on a scheduled task's post: the task, linked to its page. */
function ScheduledTaskTag({ task }: { task: UiScheduledTaskPost }) {
  return (
    <Link
      to={`/cron/${encodeURIComponent(task.jobId)}`}
      className={cn(
        "inline-flex min-w-0 max-w-[16rem] items-center gap-1 text-[11px] font-normal underline-offset-4 hover:underline",
        task.status === "error" ? "text-destructive" : "text-muted-foreground",
      )}
      title={task.status === "error" ? `Scheduled task "${task.jobName}" did not finish` : `Scheduled task "${task.jobName}"`}
      data-testid="scheduled-task-tag"
    >
      <Clock className="h-3 w-3 shrink-0" aria-hidden="true" />
      <span className="shrink-0">Scheduled task</span>
      <span aria-hidden="true">·</span>
      <bdi className="truncate">{task.jobName}</bdi>
    </Link>
  );
}

/** Beside an imported reply's name: the product wrote it elsewhere, before the chat came here. */
function ImportedTag() {
  return (
    <span className="text-[11px] font-normal text-muted-foreground" data-testid="imported-reply-tag">
      imported
    </span>
  );
}
