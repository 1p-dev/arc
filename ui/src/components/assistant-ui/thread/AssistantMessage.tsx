// Assistant message rendering: splits content into text / media / card
// segments and renders each; the steps the agent took (notes, tools,
// reasoning) leave the flow and show on the progress line while the reply
// runs, then behind the progress log in the footer once it settles.

import { Fragment, memo, useContext, useEffect, useId, useMemo, useState } from "react";
import { AlertTriangle } from "lucide-react";
import { useNavigate } from "react-router-dom";
import { MessagePrimitive, useMessage } from "@assistant-ui/react";
import {
  TeamChatMessageCard,
  extractTeammateReplyFromToolResult,
} from "@/components/chat/TeamChatMessageCard";
import type { MessageState } from "@assistant-ui/react";
import { useAuiState } from "@assistant-ui/store";
import { AudioMessagePart } from "@/components/chat/AudioMessagePart";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { SubagentInlineTranscript } from "@/components/chat/SubagentInline";
import { TodoCard } from "@/components/chat/TodoCard";
import { todoCallRenderKey } from "@/components/chat/todo-visibility";
import { useChatComposer } from "@/components/assistant-ui/AgentRuntimeProvider";
import { useSubagentInline } from "@/contexts/SubagentInlineContext";
import { useAgentList } from "@/monitors/hooks";
import { getAgentAvatarUrl, handleAvatarError } from "@/lib/agentAvatar";
import { avatarPopClass } from "@/lib/avatarPop";
import type { UiTeamChatRecord } from "@/lib/message-converter";
import {
  buildProgressEntries,
  isAnswerStreaming,
  isConsoleTool,
  progressLogEntries,
  splitProgressNotes,
  type ProgressEntry,
} from "@/lib/progress-entries";
import { ArtifactStreamingContext, CompactLayoutContext, LatestTodoCallContext } from "./contexts";
import { ClawConsole, UserPromptCardWrapper } from "./activity";
import { useStableToggle } from "./disclosure";
import {
  extractAudioParts,
  extractFileParts,
  extractImageParts,
  extractMessageText,
  type UserContentPart,
} from "./message-helpers";
import { MessageCopyButton, MessageOverflowMenu, MessageTime, UserFilePart, UserImagePart } from "./message-parts";
import { SmartText } from "./smart-text";
import { isA2AControlMessage } from "./a2a-control";
import { ArtifactStreamingIndicator } from "./disclosure";
import { PROGRESS_DISSOLVE_MS } from "@/lib/progress-queue";
import { ProgressLine } from "./ProgressLine";
import { ProgressLog, ProgressLogToggle } from "./ProgressLog";
import {
  AssistantMessageFooterMetadata,
  type AssistantMessageUsage,
  type AssistantMessageUsageAccounting,
} from "./AssistantMessageFooterMetadata";

type Segment =
  | { kind: "text"; key: string; text: string }
  | { kind: "media"; key: string; parts: UserContentPart[] }
  | { kind: "todo"; key: string; renderKey: string; result: unknown; isRunning: boolean }
  | { kind: "user-prompt"; key: string; toolCallId?: string; args: Record<string, unknown>; result: unknown; isRunning: boolean }
  | { kind: "console"; key: string; command: string; result: unknown; isRunning: boolean }
  | { kind: "team-reply"; key: string; sessionKey: string; reply: string }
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
  // Only the genuinely-last message may be considered "running", and only
  // while the thread itself is running. assistant-ui's message auto-status can
  // occasionally lag behind the thread state after a missed/late lifecycle
  // edge; without this guard the ribbons stop but the last assistant bubble can
  // keep showing the progress line forever.
  const isRunning = threadIsRunning && message.status?.type === "running" && message.isLast === true;
  const content = Array.isArray(message.content) ? message.content : [];

  const segments: Segment[] = [];
  let proseTextIndex = 0;
  let mediaIndex = 0;
  let todoIndex = 0;
  let promptIndex = 0;
  const audioSourceOccurrences = new Map<string, number>();

  for (const part of content) {
    if (part.type === "text" && part.text.length > 0) {
      // Progress notes ("[*] Checking your calendar") are steps, not prose:
      // they show on the progress line and in the log, never in the answer.
      const text = splitProgressNotes(part.text).text;
      if (!text) continue;
      const audioSource = audioSayResultSource(text);
      if (audioSource) {
        const occurrence = audioSourceOccurrences.get(audioSource) ?? 0;
        audioSourceOccurrences.set(audioSource, occurrence + 1);
        segments.push({
          kind: "text",
          key: `audio-say:${audioSource}:${occurrence}`,
          text,
        });
      } else {
        // Key prose independently from generated player markup. The live
        // overlay can present text before a tool while the durable transcript
        // later presents tool, player, then the same text. A visual-position
        // key remounts that text on every hand-off; its prose ordinal does not.
        segments.push({ kind: "text", key: `text:${proseTextIndex}`, text });
        proseTextIndex += 1;
      }
    } else if (
      (part.type === "image" && typeof part.image === "string") ||
      (part.type === "file" && typeof part.data === "string" && typeof part.mimeType === "string") ||
      (part.type === "audio" && typeof part.url === "string")
    ) {
      const last = segments[segments.length - 1];
      if (last?.kind === "media") {
        last.parts.push(part as UserContentPart);
      } else {
        segments.push({
          kind: "media",
          key: `media:${mediaIndex}`,
          parts: [part as UserContentPart],
        });
        mediaIndex += 1;
      }
    } else if (part.type === "tool-call" && part.toolName === "user_prompt") {
      // user_prompt tool calls get their own segment for inline form rendering
      segments.push({
        kind: "user-prompt",
        key: `user-prompt:${part.toolCallId ?? promptIndex}`,
        toolCallId: part.toolCallId,
        args: (part.args ?? {}) as Record<string, unknown>,
        result: part.result,
        isRunning: part.result === undefined && !part.isError && isRunning,
      });
      promptIndex += 1;
    } else if (part.type === "tool-call" && part.toolName === "todo") {
      segments.push({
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
      // claw / cli_mirror runs keep their always-open carbon console in the
      // body, where the operator can watch it, rather than behind the log.
      if (isConsoleTool(part.toolName, args)) {
        segments.push({
          kind: "console",
          key: `console:${key}`,
          command:
            (typeof args.command === "string" ? args.command : "") ||
            (typeof args.tailFile === "string" ? args.tailFile : ""),
          result: part.result,
          isRunning: toolRunning,
        });
      }
      if (part.toolName === "oc_sessions_spawn") {
        const spawned = readSpawnedSubagent(args, part.result);
        if (spawned) {
          segments.push({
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
        segments.push({
          kind: "team-reply",
          key: `team-reply:${key}`,
          sessionKey: reply.sessionKey,
          reply: reply.reply,
        });
      }
    }
  }

  return { segments, isRunning: !!isRunning, content };
}

const MODEL_DIRECTIVE_ACK_RE = /^Model (set to|reset to default)\s.+\.\s*$/;
const AUDIO_SAY_RESULT_TAG_RE = /<audio\b[^>]*\sdata-audio-say-result(?:\s*=|(?=[\s/>]))/i;
const AUDIO_SOURCE_ATTRIBUTE_RE = /\ssrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i;

function audioSayResultSource(text: string): string | null {
  if (!AUDIO_SAY_RESULT_TAG_RE.test(text)) return null;
  const match = AUDIO_SOURCE_ATTRIBUTE_RE.exec(text);
  return match?.[1] ?? match?.[2] ?? match?.[3] ?? "pending";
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
  const artifactStreaming = useContext(ArtifactStreamingContext);
  const squeezed = useContext(CompactLayoutContext);
  const latestTodoCallKey = useContext(LatestTodoCallContext);
  const { showInline: showSubagentsInline } = useSubagentInline();
  const { segments, isRunning, content } = useMessageSegments(message);
  const [confirmedEmptyTodoCallKey, setConfirmedEmptyTodoCallKey] = useState<string | null>(null);
  const visibleSegments = latestTodoCallKey
    ? segments.filter(
        (segment) =>
          segment.kind !== "todo" ||
          (segment.renderKey === latestTodoCallKey &&
            segment.renderKey !== confirmedEmptyTodoCallKey),
      )
    : segments.filter(
        (segment) =>
          segment.kind !== "todo" || segment.renderKey !== confirmedEmptyTodoCallKey,
      );

  // The steps behind this reply, in order: what the progress line shows while
  // it runs and what the progress log opens to afterwards. One derivation
  // from the same parts, so the two never disagree.
  const progressEntries = useMemo<ProgressEntry[]>(
    () => buildProgressEntries(content, { isRunning }),
    [content, isRunning],
  );
  const logEntries = useMemo(() => progressLogEntries(progressEntries), [progressEntries]);
  const logId = useId();
  const [logOpen, toggleLog] = useStableToggle(`progress-log:${message.id}`);
  // The line runs until the answer itself starts arriving, then closes at
  // once, whatever steps it still had queued; a later step brings it back.
  const lineActive = isRunning && !isAnswerStreaming(progressEntries);
  // Keep the line mounted long enough after it closes to blur away.
  const lineMounted = useLinger(lineActive, PROGRESS_DISSOLVE_MS);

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

  const { agentName } = useChatComposer();
  const agents = useAgentList();
  const senderAgent = useMemo(() => {
    const aid = (message.metadata?.custom as Record<string, unknown> | undefined)?.agentId as string | undefined
      ?? agentName;
    return agents.find((a) => a.id === aid) ?? { id: aid ?? "main" };
  }, [agents, agentName, message.metadata]);
  const senderAvatarUrl = getAgentAvatarUrl(senderAgent);
  // A cohesive assistant card can receive later tool/result/continuation rows.
  // Decide its avatar entrance once when the card mounts; a later timestamp
  // update must not re-add the animation class and make the same avatar pop
  // again mid-run.
  const [senderAvatarPopClass] = useState(() => avatarPopClass(message.createdAt));
  const navigate = useNavigate();
  const senderDisplayName = (senderAgent as { name?: string; identity?: { name?: string } }).identity?.name
    ?? (senderAgent as { name?: string }).name
    ?? (senderAgent as { id?: string }).id
    ?? "Assistant";
  const renderSenderAvatar = (className: string) => (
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
  // A reply made only of steps (a tools_load, say) still has a card: its
  // footer holds the log.
  const hasAnyContent = visibleSegments.length > 0 || logEntries.length > 0;

  const isLast = message.isLast;
  // Gate on hasAnyContent so a stale artifactStreaming=true from the previous
  // run doesn't flash the indicator on the next run's initial empty message.
  const showArtifactIndicator = isLast && isRunning && artifactStreaming && hasAnyContent;

  const customMeta = message.metadata?.custom as Record<string, unknown> | undefined;
  const teamChat = customMeta?.teamChat as UiTeamChatRecord | undefined;
  const teamChatText = teamChat
    ? visibleSegments
        .flatMap((segment) => (segment.kind === "text" ? [segment.text] : []))
        .join("\n")
        .trim()
    : "";
  const msgModel = typeof customMeta?.model === "string" ? customMeta.model : undefined;
  const msgProvider = typeof customMeta?.provider === "string" ? customMeta.provider : undefined;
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
  if (!hasAnyContent && !isRunning && !showArtifactIndicator) return null;

  // Builds the element for one segment. Kept as a plain helper so each segment
  // can be wrapped in its own ErrorBoundary below -- this only CREATES elements,
  // so a faulty card throws inside its own render, where the boundary sees it.
  const renderSegment = (seg: (typeof visibleSegments)[number]) => {
    if (seg.kind === "text") {
      return <SmartText text={seg.text} />;
    }
    if (seg.kind === "console") {
      return <ClawConsole command={seg.command} result={seg.result} isRunning={seg.isRunning} />;
    }
    if (seg.kind === "team-reply") {
      return <TeamChatMessageCard embedded sourceSessionKey={seg.sessionKey} text={seg.reply} />;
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
        <UserPromptCardWrapper
          args={seg.args}
          toolCallId={seg.toolCallId}
          result={seg.result}
          isRunning={seg.isRunning}
          agentId={agentName}
        />
      );
    }
    if (seg.kind === "todo") {
      return (
        <TodoCard
          result={seg.result}
          isRunning={seg.isRunning}
          onConfirmedEmpty={() => setConfirmedEmptyTodoCallKey(seg.renderKey)}
        />
      );
    }
    if (seg.kind === "media") {
      const fileParts = extractFileParts(seg.parts);
      const imageParts = extractImageParts(seg.parts);
      const audioUrls = extractAudioParts(seg.parts);
      return (
        <div className="my-2 space-y-2">
          {fileParts.map((part, index) => (
            <UserFilePart
              key={`file-${seg.key}-${index}-${part.filename ?? "attachment"}`}
              data={part.data}
              filename={part.filename}
              mimeType={part.mimeType}
              workspaceId={part.workspaceId}
              path={part.path}
            />
          ))}
          {imageParts.map((part, index) => (
            <UserImagePart
              key={`image-${seg.key}-${index}-${part.filename ?? "image"}`}
              image={part.image}
              filename={part.filename}
              mimeType={part.mimeType}
              workspaceId={part.workspaceId}
              path={part.path}
            />
          ))}
          {audioUrls.map((url, index) => (
            <AudioMessagePart key={`audio-${seg.key}-${index}`} url={url} />
          ))}
        </div>
      );
    }
    return null;
  };

  const showLog = logEntries.length > 0;

  return (
    <div className="flex items-start gap-3">
      {/* Squeezed side-chat (next to a wide preview): drop the avatar, keep
          the name -- the narrow column has no room for it. */}
      {!squeezed && (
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
        <div className="flex items-center gap-2 pt-3 pb-1 md:hidden">
          {!squeezed && renderSenderAvatar("")}
          <button
            type="button"
            onClick={() => navigate(`/agents/${senderAgent.id}`)}
            className="text-xs font-semibold text-foreground leading-tight tracking-tight cursor-pointer hover:underline"
            title={`Open ${senderDisplayName}'s page`}
          >
            {senderDisplayName}
          </button>
        </div>
        <div className="hidden text-xs font-semibold text-foreground leading-tight pt-3 tracking-tight md:block">
          <button
            type="button"
            onClick={() => navigate(`/agents/${senderAgent.id}`)}
            className="cursor-pointer hover:underline"
            title={`Open ${senderDisplayName}'s page`}
          >
            {senderDisplayName}
          </button>
        </div>
        {failedAttempt && (
          // Above the body, never in the footer: the footer is a fixed-height
          // box the thread's bottom-pinning depends on, and this line has to
          // be read BEFORE the text it qualifies, not after it.
          <div
            role="note"
            className="mb-2 flex items-start gap-2 rounded-lg border border-amber-500/40 bg-amber-500/5 px-3 py-2 text-xs text-muted-foreground"
          >
            <AlertTriangle className="mt-px size-3.5 shrink-0 text-amber-600 dark:text-amber-500" aria-hidden />
            <span>
              <span className="font-semibold text-foreground">
                {failedAttempt.reason === "aborted" ? "Stopped attempt" : "Failed attempt"}
              </span>{" "}
              {failedAttempt.reason === "aborted"
                ? "-- this generation was cut short, so what follows is the fragment it had produced rather than a finished answer."
                : "-- the model errored partway through, so what follows is the fragment it had produced rather than a finished answer."}
            </span>
          </div>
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
              fallback={
                <div
                  role="status"
                  className="my-2 rounded-lg border border-border bg-muted/20 px-4 py-3 text-xs text-muted-foreground"
                >
                  This part of the message could not be displayed.
                </div>
              }
            >
              {renderSegment(seg)}
            </ErrorBoundary>
          ))}
          {showArtifactIndicator && (
            <div className="mt-2">
              <ArtifactStreamingIndicator />
            </div>
          )}
        </div>
        {/* Footer slot -- a fixed-height box reserved from the moment the
            bubble mounts, holding everything that comes and goes at the end
            of a message: the progress line while this message is the running
            tail, the log toggle + time + model + usage row once it settles.
            The two are absolute layers that cross-fade INSIDE the box; nothing
            here may add or remove height, because the thread is bottom-pinned
            and any footer resize bounces the whole chat above it. */}
        <div className="relative h-[30px] -mt-2 mb-1">
          <span
            className={`absolute inset-0 flex items-center gap-2 transition-opacity duration-200 ${
              isRunning ? "opacity-0 pointer-events-none" : "opacity-100"
            }`}
          >
            {/* Children unmount while running: hiding them with opacity alone
                would leave invisible but keyboard-focusable buttons in the tab
                order (the axe aria-hidden-focus violation). */}
            {!isRunning && (
              <Fragment>
                <span className="inline-flex min-w-0 flex-1 items-center gap-1 overflow-hidden whitespace-nowrap text-xs text-muted-foreground">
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
                    model={msgModel}
                    provider={msgProvider}
                    usage={msgUsage}
                    usageAccounting={msgUsageAccounting}
                  />
                  <MessageOverflowMenu />
                </span>
              </Fragment>
            )}
          </span>
          <span
            aria-hidden={!isRunning}
            className={`absolute inset-0 flex items-center pointer-events-none transition-opacity duration-200 ${
              isRunning ? "opacity-100" : "opacity-0"
            }`}
          >
            {/* Mounted only while this message runs (plus the blur-away): the
                spinner is an infinite animation, and every settled message in
                the thread would otherwise pay for it forever. */}
            {lineMounted && <ProgressLine entries={progressEntries} active={lineActive} />}
          </span>
        </div>
        {showLog && !isRunning && (
          <ProgressLog entries={logEntries} open={logOpen} id={logId} onClose={toggleLog} />
        )}
      </MessagePrimitive.Root>
    </div>
  );
});
