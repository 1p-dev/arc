// User (and system-originated) message rendering: marker cards, attachments,
// text bubbles, and the action row.

import { memo, useContext, useMemo, useState, type ReactNode } from "react";
import { AudioLines, Plug, Reply, Workflow } from "lucide-react";
import { MessagePrimitive, useMessage } from "@assistant-ui/react";
import { ToolsLoadedCard, parseToolsLoadedMarker } from "@/components/chat/ToolsLoadedCard";
import {
  WorkerRuntimeNoticeCard,
  parseWorkerRuntimeNotice,
} from "@/components/chat/WorkerRuntimeNoticeCard";
import { WorkerTaskInitCard, parseWorkerTaskInitMarker } from "@/components/chat/WorkerTaskInitCard";
import { TaskEventCard, parseTaskEventMarker } from "@/components/chat/TaskEventCard";
import { JobCancelledCard, parseJobCancelledMarker } from "@/components/chat/JobCancelledCard";
import { GatewayRestartCard, parseGatewayRestartMarker } from "@/components/chat/GatewayRestartCard";
import { InboundEmailCard, InboundFlowMessageCard, parseInboundFlowMessageMarker } from "@/components/chat/InboundFlowMessageCard";
import { JobNeedsInputCard, parseJobNeedsInputMarker } from "@/components/chat/JobNeedsInputCard";
import { WebPageReplyCard, parseWebPageReplyMarker } from "@/components/chat/WebPageReplyCard";
import { TeamChatMessageCard } from "@/components/chat/TeamChatMessageCard";
import { InternalTaskCompletionCard } from "@/components/chat/InternalTaskCompletionCard";
import { AudioMessagePart } from "@/components/chat/AudioMessagePart";
import { CallerEntryBubble } from "@/components/chat/CallerEntryBubble";
import { isCompactionRequestText } from "@/components/chat/CompactionRunningIndicator";
import { useChatComposer } from "@/components/assistant-ui/AgentRuntimeProvider";
import { UiResponseCard } from "@/components/ui-cards/chat/UiResponseCard";
import { cardAnswerEntry } from "@/components/ui-cards/chat/uiResponseEntry";
import { OperatorAvatar } from "@/components/OperatorAvatar";
import { useOperatorIdentity } from "@/contexts/OperatorIdentityContext";
import { HARNESS_PEER_SOURCE_TOOL } from "@/lib/acp-harness";
import { avatarPopClass } from "@/lib/avatarPop";
import { parseInternalTaskCompletionRow } from "@/lib/internal-task-completion";
import type { UiTeamChatRecord } from "@/lib/message-converter";
import { localSourceLabel, type UiLocalSource } from "@/lib/localSources";
import { remoteAuthorPresentation, type UiTeamChatRemoteAuthor } from "@/lib/remoteAuthorPresentation";
import { useAgentList } from "@/monitors/hooks";
import { useThreadRowView } from "@/components/chat/TeamChatRuns";
import { TeamChatChip } from "@/components/chat/TeamChatChip";
import type { TeamTally } from "@/lib/thread-layout";
import { CompactLayoutContext, NoticeTimeContext, OutboardAvatarsContext } from "./contexts";
import { parseSystemEventCard } from "./cards";
import { cn } from "@/lib/utils";
import {
  extractAudioParts,
  extractFileParts,
  extractImageParts,
  extractMessageText,
  getFileCardShape,
  getUserContentParts,
} from "./message-helpers";
import { parseInterruptPrefix } from "./parsing";
import { isA2AAnnounceStepText } from "./a2a-control";
import { isModelCommandEcho, isVoiceWarmupDirective } from "./operator-bubble";
import { isClipboardPasteAttachment } from "./clipboard";
import {
  MessageCopyButton,
  MessageEditButton,
  MessageOverflowMenu,
  MessageReplayButton,
  MessageTime,
  UserClipboardPart,
  UserFilePart,
  UserImagePart,
} from "./message-parts";
import {
  OperatorText,
  isSystemOriginatedMessage,
  operatorTextComponents,
  ReplyText,
  smartTextComponents,
} from "./smart-text";
import { VoiceTranscriptionReveal } from "./VoiceTranscriptionReveal";
import { shouldSuppressTaskEvent, useJobAttentionState } from "@/hooks/useJobAttentionState";

/** A local source's words, read as a reply: the chat's text size sizes them. Stable, so no inline arrows. */
const replyTextComponents = {
  Text: ReplyText,
  Image: UserImagePart,
  File: UserFilePart,
};

/**
 * A message a local source wrote that is not a person (`lib/localSources`):
 * left-aligned like the agent's side, under the source's own name, and never
 * in the operator's bubble. Decided from the row's provenance, not its text.
 */
function LocalSourceMessage({ source, createdAt }: { source: UiLocalSource; createdAt?: Date }) {
  const label = localSourceLabel(source);
  const Icon = source.kind === "flow" ? Workflow : Plug;
  return (
    <MessagePrimitive.Root data-local-source={source.kind}>
      <div className="flex items-center gap-1.5 pt-3 text-xs font-semibold text-muted-foreground">
        <Icon aria-hidden="true" className="h-3.5 w-3.5" />
        <span>{label}</span>
      </div>
      <div className="text-foreground py-1 text-base max-w-full">
        <MessagePrimitive.Content components={replyTextComponents} />
      </div>
      <span className="flex items-center gap-1.5 mt-1">
        <span className="text-[11px] text-muted-foreground">
          <MessageTime date={createdAt} />
        </span>
      </span>
    </MessagePrimitive.Root>
  );
}

/**
 * The operator's footer row: the time and the actions on the right, and the chip for the messages between agents that
 * came after this bubble at the left (`TeamChatChip`), out of the flow, in the avatar gutter or at the column's edge. The
 * row is the column's full width and its own box is the chip's, so the two share one centre line.
 */
function OperatorFooterRow({
  chip,
  gutter,
  className,
  children,
}: {
  chip: TeamTally | undefined;
  gutter: boolean;
  className: string;
  children: ReactNode;
}) {
  return (
    <span data-operator-footer className={cn("relative mt-1 flex items-center justify-end gap-2 self-stretch", className)}>
      {chip ? <TeamChatChip tally={chip} placement={gutter ? "gutter" : "edge"} /> : null}
      {children}
    </span>
  );
}

function ReplyIndicator() {
  return (
    <span
      role="img"
      aria-label="Reply"
      title="Reply"
      className="absolute -left-2 -top-2 z-10 flex h-5 w-5 items-center justify-center rounded-full border border-border bg-card text-muted-foreground shadow-sm"
    >
      <Reply aria-hidden="true" className="h-3 w-3" strokeWidth={2.25} />
    </span>
  );
}

export const UserMessage = memo(function UserMessage() {
  const message = useMessage();
  const squeezed = useContext(CompactLayoutContext);
  // What the thread's layout says this row draws (lib/thread-layout): the person's own name is left out where it is
  // plain who speaks (names.ts); a bubble that follows another of theirs drops its name and avatar and sits closer
  // (`continues`), the one it follows drops its footer (`footer: "none"`), and the footer row of the last holds the chip
  // for the messages between agents that came after it.
  const view = useThreadRowView(message.id);
  const showName = view.showName !== false;
  const continues = view.continues === true;
  // Room for the avatar outside the reading column (see OutboardAvatarsContext).
  const outboard = useContext(OutboardAvatarsContext);
  const { agentName } = useChatComposer();
  const agents = useAgentList();
  // Who the operator is: their contact card, never Branding (`OperatorIdentityContext`).
  const operator = useOperatorIdentity();
  const operatorName = operator.displayName;
  const interruptedAgentName = useMemo(() => {
    const agent = agents.find((candidate) => candidate.id === agentName);
    return agent?.name ?? "the assistant";
  }, [agentName, agents]);
  const rawText = typeof message.content === "string"
    ? message.content
    : extractMessageText(getUserContentParts(message.content));
  const voiceTranscriptionPending = (
    message.metadata?.custom as Record<string, unknown> | undefined
  )?.voiceTranscriptionPending === true;
  const replyToMessage = (
    message.metadata?.custom as Record<string, unknown> | undefined
  )?.replyToMessage === true;

  // Decide the avatar entrance ONCE, at mount. `createdAt` is not stable for a
  // user message: the optimistic row is written with a client timestamp and
  // then reconciled against the durable transcript row, which carries the
  // runtime's. Recomputing the class on every render re-added it when that
  // second timestamp landed, so writing a message popped the avatar, then
  // popped it again about a second later. Same latch, and same reason, as
  // AssistantMessage's senderAvatarPopClass.
  // Hoisted above the early-return cascade to keep the hook unconditional.
  const [operatorAvatarPopClass] = useState(() => avatarPopClass(message.createdAt));

  // Hoisted ABOVE the early-return cascade so the hook fires
  // unconditionally on every render (Rules of Hooks). The same parsed
  // value is reused in the task-event branch below; useJobAttentionState
  // no-ops when jobId is null. When a task_complete / task_fail / task_drop
  // card lands on a job that the coordinator has since escalated, the
  // attention state is "needs_input" / "attention" with an attentionSince
  // timestamp -- shouldSuppressTaskEvent hides cards that arrived
  // AT OR AFTER that point so the historical per-task trail is preserved.
  const taskEvent = parseTaskEventMarker(rawText);
  const workerInit = parseWorkerTaskInitMarker(rawText);
  const workerNotice = parseWorkerRuntimeNotice(rawText);
  // A card press's entry (private-repo/1p/plans/ui-cards/details/build-seams.md S5): only a row whose
  // metadata carries the press stamp the doors write (or this browser's own
  // press). A marker typed into a message, a visitor's included, stays words.
  const uiResponse = cardAnswerEntry(rawText, message.metadata?.custom as Record<string, unknown> | undefined);
  const taskEventJobAttention = useJobAttentionState(taskEvent?.jobId ?? null);

  // A telephone caller's turn (lib/message-converter.ts lifts the runtime's
  // senderLabel stamp as `caller`): the caller's words in the caller entry,
  // never the operator's bubble and never the assistant's. Ahead of every
  // marker parser below, because a caller's words are untrusted text off the
  // phone line and must never be read as one of the runtime's own markers.
  const caller = (message.metadata?.custom as Record<string, unknown> | undefined)
    ?.caller as { number?: string } | undefined;
  if (caller) {
    return (
      <MessagePrimitive.Root>
        <CallerEntryBubble number={caller.number} text={rawText} />
      </MessagePrimitive.Root>
    );
  }

  // A `/compact` row is a command echo, not something the person said, and the
  // request is already recorded as a durable compaction entry that the episode
  // component renders in this same position. Rendering a pill here as well put
  // a second, text-derived claim about the compaction on screen beside the real
  // one (operator, 2026-09-16).
  if (isCompactionRequestText(rawText)) {
    return null;
  }

  if (uiResponse) {
    return (
      <MessagePrimitive.Root className="group flex w-full flex-col items-end gap-2">
        <UiResponseCard entry={uiResponse} messageId={message.id} />
      </MessagePrimitive.Root>
    );
  }

  // A worker assignment is delivered as typed team chat, but its body is a
  // model-facing runtime contract. Give that known marker its task widget
  // before the generic team-chat renderer can expose the marker and boilerplate.
  if (workerInit) {
    return (
      <MessagePrimitive.Root>
        <WorkerTaskInitCard
          taskId={workerInit.taskId}
          brief={workerInit.brief}
        />
      </MessagePrimitive.Root>
    );
  }

  if (workerNotice) {
    return (
      <MessagePrimitive.Root>
        <WorkerRuntimeNoticeCard notice={workerNotice} />
      </MessagePrimitive.Root>
    );
  }

  // First-class team chat wins over the remaining legacy marker parsing. This
  // keeps ordinary typed job briefs and replies on one rendering path as older
  // marker-based records age out of transcripts.
  const teamChat = (message.metadata?.custom as Record<string, unknown> | undefined)
    ?.teamChat as UiTeamChatRecord | undefined;
  if (teamChat) {
    const displayText = taskEvent
      ? `Task "${taskEvent.taskTitle}" ${taskEvent.type}.${taskEvent.reason ? ` ${taskEvent.reason}` : ""}`
      : rawText;
    return (
      <TeamChatMessageCard
        teamChat={teamChat}
        sourceSessionKey={teamChat.fromSessionKey}
        text={displayText}
        createdAt={message.createdAt}
      />
    );
  }

  // A peer on another instance said this (runtime `provenance.kind ===
  // "remote_peer"`). It is a user-role row because the agent here must treat it
  // as input, and it is emphatically NOT the local human's: "you" is only ever
  // the person reading the chat, so it takes the teammate card on the LEFT and
  // never the operator's bubble. After the thread-record branch above, which is
  // the richer path when a record travelled with it.
  const remotePeer = (message.metadata?.custom as Record<string, unknown> | undefined)
    ?.remotePeer as { author?: UiTeamChatRemoteAuthor } | undefined;
  if (remotePeer) {
    // This instance's own notice about a connected instance, which rides the
    // peer's door so the agent it wakes has a peer turn's authority and no more.
    // Nobody on the other instance said it, so it is never a bubble, and it
    // draws nothing: it is the WAKE for news the typed `a2a-transfer` entry
    // beside it already tells the person, in the same sentence, with the folder
    // to open (`SystemNoticeCard`). Drawn twice it would read as two arrivals.
    if (remotePeer.author && remoteAuthorPresentation(remotePeer.author).quietNotice) {
      return null;
    }
    return (
      <TeamChatMessageCard
        remotePeer
        remoteAuthor={remotePeer.author}
        text={rawText}
        createdAt={message.createdAt}
      />
    );
  }

  if (isModelCommandEcho(rawText)) {
    return null;
  }

  // Voice warm-up directive injected when a call is being prepared: runtime
  // instruction, not operator content -- the call-started system card tells
  // the story (`isVoiceWarmupDirective`).
  if (isVoiceWarmupDirective(rawText)) {
    return null;
  }

  // Auto-continuation marker emitted by tools_load: render a standard activity
  // detail instead of the raw `[[oc:tools-loaded]] {...}` text. This is a
  // synthetic user message the runtime injected so the agent can resume with
  // the new tool schemas; the user did not type it.
  const toolsLoaded = parseToolsLoadedMarker(rawText);
  if (toolsLoaded) {
    return (
      <MessagePrimitive.Root>
        <ToolsLoadedCard
          toolsets={toolsLoaded.toolsets}
          tools={toolsLoaded.tools}
          bumpsRemaining={toolsLoaded.bumpsRemaining}
        />
      </MessagePrimitive.Root>
    );
  }

  // Coordinator wake-nudge emitted when a worker reaches a terminal
  // verb (task_complete / task_fail / task_drop). Render as a compact
  // status pill with a deep-link back to the task. The guidance text
  // that follows the JSON line is intentionally hidden -- that's the
  // coordinator's own recovery-ladder reminder, not operator content.
  //
  // Suppress (return null) when the job has already raised a louder
  // operator-attention card (JobNeedsInputCard / red banner) AND this
  // task-event arrived during the attention window. Earlier task-events
  // -- the historical "task A done, task B done" trail leading up to
  // the park -- stay visible. See useJobAttentionState for the policy.
  if (taskEvent) {
    if (shouldSuppressTaskEvent(taskEventJobAttention, message.createdAt)) {
      return null;
    }
    return (
      <MessagePrimitive.Root>
        <TaskEventCard
          type={taskEvent.type}
          taskId={taskEvent.taskId}
          jobId={taskEvent.jobId}
          taskTitle={taskEvent.taskTitle}
          reason={taskEvent.reason}
        />
      </MessagePrimitive.Root>
    );
  }

  // Job cancellation marker sent to known workers by job_cancel. The raw
  // message includes LLM-facing stop instructions; render only the operator
  // signal and a job link in the transcript.
  const jobCancelled = parseJobCancelledMarker(rawText);
  if (jobCancelled) {
    return (
      <MessagePrimitive.Root>
        <JobCancelledCard
          jobId={jobCancelled.jobId}
          actor={jobCancelled.actor}
          reason={jobCancelled.reason}
        />
      </MessagePrimitive.Root>
    );
  }

  // Gateway-restart resume nudge injected by the webchat client after a
  // mid-task runtime restart. Render a compact "Runtime restarted" pill
  // with a link back to the task; the human-readable instruction after
  // the marker is the LLM's copy, not operator content.
  const gatewayRestart = parseGatewayRestartMarker(rawText);
  if (gatewayRestart) {
    return (
      <MessagePrimitive.Root>
        <GatewayRestartCard
          taskId={gatewayRestart.taskId}
          jobId={gatewayRestart.jobId}
          taskTitle={gatewayRestart.taskTitle}
          jobTitle={gatewayRestart.jobTitle}
        />
      </MessagePrimitive.Root>
    );
  }

  // Concierge inbound: a partner reply caught by a flow and injected into
  // the operator's session. Render it like an inbound email/DM (sender
  // header + body) instead of the raw `[[e:inbound-flow-message ...]]`
  // marker. Email replies (channel=email) get the email-formatted card with
  // subject + auth badges; everything else uses the generic inbound card.
  // Note the `[[e:*]]` external-event marker family uses HTML-style key=value
  // attributes, not the `[[oc:*]]` JSON shape.
  const inboundFlow = parseInboundFlowMessageMarker(rawText);
  if (inboundFlow) {
    const Card = inboundFlow.channel === "email" ? InboundEmailCard : InboundFlowMessageCard;
    return (
      <MessagePrimitive.Root>
        <Card
          from={inboundFlow.from}
          contact={inboundFlow.contact}
          flow={inboundFlow.flow}
          id={inboundFlow.id}
          subject={inboundFlow.subject}
          auth={inboundFlow.auth}
          body={inboundFlow.body}
        />
      </MessagePrimitive.Root>
    );
  }

  // Coordinator asking the operator a question (job_request_input). Render
  // as an amber attention card with the body as markdown and a link to the
  // job page. The "call job_provide_input(...)" how-to-resume footer is
  // hidden -- it's the LLM's reminder, not operator content.
  const jobNeedsInput = parseJobNeedsInputMarker(rawText);
  if (jobNeedsInput) {
    return (
      <MessagePrimitive.Root>
        <JobNeedsInputCard jobId={jobNeedsInput.jobId} body={jobNeedsInput.body} />
      </MessagePrimitive.Root>
    );
  }

  // Reply from a hosted interactive page: an `PlayerOne.reply(text, data)` call
  // from a `host_site` mount lands as `[[e:web-page-reply mount=<id>]]
  // <text>\n\n```json\n<data>\n``` ` — swap the raw marker for a clean
  // card with the source labelled and the body rendered as markdown.
  const webPageReply = parseWebPageReplyMarker(rawText);
  if (webPageReply) {
    return (
      <MessagePrimitive.Root>
        <WebPageReplyCard
          mountId={webPageReply.mountId}
          text={webPageReply.text}
          dataJson={webPageReply.dataJson}
        />
      </MessagePrimitive.Root>
    );
  }

  // Internal task-completion prompt: the runtime tells the parent agent a
  // subagent/cron child finished and to announce the result. The raw prompt
  // (headers, UNTRUSTED_CHILD_RESULT sentinels, stats, reply instruction) is
  // internal plumbing -- render one compact outcome card per event instead.
  // Modern rows carry `subagent_announce` provenance; pre-provenance rows
  // (written before provenance existed, or restored from an old backup) keep
  // the card only when they match the full exact runtime shape at index 0,
  // while rows stamped `externalUser` or another sender's provenance never
  // match. Checked before the team-chat branch below: completion rows carry
  // inter_session provenance too, and the generic card would show the
  // boilerplate verbatim.
  const customMeta = message.metadata?.custom as Record<string, unknown> | undefined;
  const interSession = customMeta?.interSession as { sourceSessionKey?: string; sourceTool?: string } | undefined;
  const internalCompletions = parseInternalTaskCompletionRow(rawText, customMeta);
  if (internalCompletions) {
    // Renders agent-style cards that bring their own MessagePrimitive.Root.
    return (
      <InternalTaskCompletionCard
        events={internalCompletions.events}
        droppedCount={internalCompletions.droppedCount}
        createdAt={message.createdAt}
      />
    );
  }

  // A2A ping-pong plumbing: the reply-step nudge lands as a literal user-role
  // message with inter_session provenance. Suppress it entirely -- checked
  // BEFORE the team-chat branch below so it never renders as a teammate
  // message.
  if (isA2AAnnounceStepText(rawText)) {
    return null;
  }

  // Team chat: another agent sent this message into the session
  // (sessions_send / A2A reply steps). The converter carries the runtime's
  // `provenance.kind === "inter_session"` through metadata. Render it under
  // the sending agent's identity -- NEVER as an operator bubble (customers
  // reported the agent "posting messages as me"). Checked after the marker
  // cards above so specialised synthetic messages keep their richer cards.
  if (interSession) {
    // A message from another session of the chat's harness whose process is no
    // Arc chat names itself: an unverified peer, never the site.
    const harnessPeer = interSession.sourceTool === HARNESS_PEER_SOURCE_TOOL && !interSession.sourceSessionKey;
    // The card renders its own MessagePrimitive.Root (assistant-style layout
    // with the avatar outside the Root, mirroring AssistantMessage).
    return (
      <TeamChatMessageCard
        sourceSessionKey={interSession.sourceSessionKey}
        fromRuntime={!interSession.sourceSessionKey && !harnessPeer}
        harnessPeer={harnessPeer}
        text={rawText}
        createdAt={message.createdAt}
      />
    );
  }

  // A local source that is not a person wrote this (an app on the API, a
  // flow): its own name, never the operator's bubble.
  const localSource = (message.metadata?.custom as Record<string, unknown> | undefined)
    ?.localSource as UiLocalSource | undefined;
  if (localSource) {
    return <LocalSourceMessage source={localSource} createdAt={message.createdAt} />;
  }

  const isSystem = isSystemOriginatedMessage(message.content);
  const contentParts = getUserContentParts(message.content);
  const audioUrls = extractAudioParts(contentParts);
  const fileParts = extractFileParts(contentParts);
  const imageParts = extractImageParts(contentParts);
  const rawTextContent =
    typeof message.content === "string"
      ? message.content
      : extractMessageText(contentParts);
  const { interruptedAt, cleanText: textContent } = parseInterruptPrefix(rawTextContent);
  const hasText = textContent.trim().length > 0;
  const renderOperatorAvatar = (className: string) => (
    <OperatorAvatar
      alt={operatorName}
      className={cn("h-8 w-8 ring-2 ring-card shadow-sm", operatorAvatarPopClass, className)}
      initialsClassName="text-xs"
    />
  );
  const desktopOperatorAvatar = !squeezed && outboard && !continues
    ? renderOperatorAvatar(showName ? "hidden md:inline-flex mt-3 -mr-11" : "hidden md:inline-flex mt-0 -mr-11")
    : null;
  // No extra air under the operator's name: the bubble below carries its own
  // (operator, 2026-09-06: "not so much spacing when it's a bubbled entry").
  const operatorNameClass = cn(
    "hidden text-xs font-semibold text-foreground leading-tight pt-3 mr-1 tracking-tight",
    outboard && !squeezed && "md:block",
  );
  // The narrow chat beside the tabs drops the person's own name: it is always
  // the same person and only takes room. The agent's name stays, because with
  // teams it changes (operator, 2026-10-13).
  const mobileOperatorIdentity = squeezed || continues ? (
    <div className="pt-1" />
  ) : (
    <div className={cn("flex items-center justify-end gap-2 pt-3 pb-1 mr-1", outboard && "md:hidden")}>
      {showName ? (
        <span className="text-xs font-semibold text-foreground leading-tight tracking-tight">
          {operatorName}
        </span>
      ) : null}
      {renderOperatorAvatar("")}
    </div>
  );

  // System-event notices (scheduled tasks, reminders, system events, job
  // completions, compact badges) carry their timestamp on their own line so
  // consecutive notices sit 12 px apart without a repeated timestamp footer.
  const isSystemNoticeRow =
    isSystem &&
    contentParts.length > 0 &&
    contentParts.every(
      (part) =>
        part.type === "text" &&
        typeof part.text === "string" &&
        (part.text.trim().length === 0 || parseSystemEventCard(part.text) !== null),
    ) &&
    contentParts.some(
      (part) =>
        part.type === "text" &&
        typeof part.text === "string" &&
        parseSystemEventCard(part.text) !== null,
    );
  if (isSystemNoticeRow) {
    return (
      <NoticeTimeContext.Provider value={message.createdAt}>
        <MessagePrimitive.Root data-notice-row="">
          <MessagePrimitive.Content components={smartTextComponents} />
        </MessagePrimitive.Root>
      </NoticeTimeContext.Provider>
    );
  }

  // System-originated messages (subagent context, internal events) render
  // left-aligned without a bubble, like assistant messages.
  if (isSystem) {
    return (
      <MessagePrimitive.Root>
        <div className="text-foreground py-1 text-base max-w-full">
          <MessagePrimitive.Content components={smartTextComponents} />
        </div>
        <span className="flex items-center gap-1.5 mt-1">
          <span className="text-[11px] text-muted-foreground">
            <MessageTime date={message.createdAt} />
          </span>
        </span>
      </MessagePrimitive.Root>
    );
  }

  if (fileParts.length > 0) {
    return (
      <div className="flex items-start gap-3 flex-row-reverse">
        {desktopOperatorAvatar}
        <MessagePrimitive.Root className="group flex-1 min-w-0 flex flex-col items-end">
        {mobileOperatorIdentity}
        {showName ? (
          <div className={operatorNameClass}>
            {operatorName}
          </div>
        ) : null}
        <div className={cn("group/message-copy relative text-foreground text-[15px] [&_.prose]:text-[15px] max-w-full", continues ? "mt-0" : "mt-2")}>
          <MessageCopyButton
            text={textContent}
            className="absolute right-1.5 top-1.5 z-10"
          />
          {replyToMessage ? <ReplyIndicator /> : null}
          {hasText && (
            <div className="bg-card text-foreground rounded-t-xl px-3.5 py-2 leading-relaxed border border-b-0 border-border/70">
              <OperatorText text={textContent} />
            </div>
          )}
          {fileParts.map((part, index) => {
            const shape = getFileCardShape(index, fileParts.length, hasText);
            if (isClipboardPasteAttachment(part.filename, part.mimeType)) {
              return (
                <UserClipboardPart
                  key={`${part.filename ?? "paste"}-${index}`}
                  data={part.data}
                  filename={part.filename}
                  size={part.size}
                  shape={shape}
                />
              );
            }
            return (
              <UserFilePart
                key={`${part.filename ?? "attachment"}-${index}`}
                data={part.data}
                filename={part.filename}
                mimeType={part.mimeType}
                workspaceId={part.workspaceId}
                path={part.path}
                shape={shape}
              />
            );
          })}
          {(imageParts.length > 0 || audioUrls.length > 0) && (
            <div className={`${hasText || fileParts.length > 0 ? "mt-2" : ""} space-y-2`}>
              {imageParts.map((part, index) => (
                <UserImagePart
                  key={`image-${index}`}
                  image={part.image}
                  filename={part.filename}
                  mimeType={part.mimeType}
                  workspaceId={part.workspaceId}
                  path={part.path}
                />
              ))}
              {audioUrls.map((url, index) => (
                <AudioMessagePart
                  key={`audio-${index}`}
                  url={url || undefined}
                  pendingTranscription={voiceTranscriptionPending}
                />
              ))}
            </div>
          )}
        </div>
        {view.footer !== "none" ? (
          <OperatorFooterRow chip={view.chip} gutter={!squeezed && outboard} className="min-h-[30px]">
            <span className="text-xs text-muted-foreground">
              <MessageTime date={message.createdAt} />
            </span>
            <MessageEditButton text={textContent} />
            <MessageReplayButton text={textContent} />
            <MessageOverflowMenu />
          </OperatorFooterRow>
        ) : null}
      </MessagePrimitive.Root>
      </div>
    );
  }

  if (imageParts.length > 0) {
    return (
      <div className="flex items-start gap-3 flex-row-reverse">
        {desktopOperatorAvatar}
        <MessagePrimitive.Root className="group flex-1 min-w-0 flex flex-col items-end">
        {mobileOperatorIdentity}
        {showName ? (
          <div className={operatorNameClass}>
            {operatorName}
          </div>
        ) : null}
        {/* w-fit so the bubble hugs the images. Each image sizes to its own
            aspect ratio, so a full-width header would overhang the row and
            leave dead space on the right. */}
        <div className={cn("group/message-copy relative w-fit text-foreground text-[15px] [&_.prose]:text-[15px] max-w-full", continues ? "mt-0" : "mt-2")}>
          <MessageCopyButton
            text={textContent}
            className="absolute right-1.5 top-1.5 z-10"
          />
          {replyToMessage ? <ReplyIndicator /> : null}
          {hasText && (
            <div className="bg-card text-foreground rounded-t-xl px-3.5 py-2 leading-relaxed border border-b-0 border-border/70">
              <OperatorText text={textContent} />
            </div>
          )}
          {imageParts.map((part, index) => (
            <UserImagePart
              key={`${part.filename ?? "image"}-${index}`}
              image={part.image}
              filename={part.filename}
              mimeType={part.mimeType}
              workspaceId={part.workspaceId}
              path={part.path}
              shape={getFileCardShape(index, imageParts.length, hasText)}
            />
          ))}
          {audioUrls.length > 0 && (
            <div className={`${hasText ? "mt-2" : ""} space-y-2`}>
              {audioUrls.map((url, index) => (
                <AudioMessagePart
                  key={`audio-${index}`}
                  url={url || undefined}
                  pendingTranscription={voiceTranscriptionPending}
                />
              ))}
            </div>
          )}
        </div>
        {view.footer !== "none" ? (
          <OperatorFooterRow chip={view.chip} gutter={!squeezed && outboard} className="min-h-[30px]">
            <span className="text-xs text-muted-foreground">
              <MessageTime date={message.createdAt} />
            </span>
            <MessageEditButton text={textContent} />
            <MessageReplayButton text={textContent} />
            <MessageOverflowMenu />
          </OperatorFooterRow>
        ) : null}
      </MessagePrimitive.Root>
      </div>
    );
  }

  return (
    <div className="flex items-start gap-3 flex-row-reverse">
        {desktopOperatorAvatar}
        <MessagePrimitive.Root className="group flex-1 min-w-0 flex flex-col items-end">
        {mobileOperatorIdentity}
        {showName ? (
          <div className={operatorNameClass}>
            {operatorName}
          </div>
        ) : null}
      {interruptedAt && (
        <div className="mt-1 mb-0.5 flex items-center gap-1.5 rounded-full border border-amber-500/30 bg-amber-500/10 pl-2 pr-2.5 py-0.5 max-w-[95vw] sm:max-w-[80%] text-amber-700 dark:text-amber-400">
          <AudioLines className="h-3 w-3 shrink-0" strokeWidth={2.5} />
          <span className="text-[11px] font-medium shrink-0">
            Interrupted {interruptedAgentName} while saying
          </span>
          <span className="text-[11px] italic truncate min-w-0">&ldquo;{interruptedAt}&rdquo;</span>
        </div>
      )}
      <div
        className={cn(
          "group/message-copy relative bg-card text-foreground rounded-lg px-3.5 py-2 text-[15px] [&_.prose]:text-[15px] leading-relaxed max-w-[95vw] sm:max-w-[80%] shadow-[0_1px_2px_0_hsl(var(--gray-900)/0.04)] border border-border",
          continues ? "mt-0" : "mt-2",
        )}
      >
        <MessageCopyButton
          text={textContent}
          className="absolute right-1.5 top-1.5 z-10"
        />
        {replyToMessage ? <ReplyIndicator /> : null}
        <VoiceTranscriptionReveal pending={voiceTranscriptionPending}>
          {interruptedAt ? (
            <OperatorText text={textContent} />
          ) : (
            <MessagePrimitive.Content components={operatorTextComponents} />
          )}
        </VoiceTranscriptionReveal>
        {audioUrls.map((url, i) => (
          <AudioMessagePart
            key={i}
            url={url || undefined}
            pendingTranscription={voiceTranscriptionPending}
          />
        ))}
      </div>
      {view.footer !== "none" ? (
        <OperatorFooterRow chip={view.chip} gutter={!squeezed && outboard} className="h-[30px]">
          <span className="text-xs text-muted-foreground">
            <MessageTime date={message.createdAt} />
          </span>
          <MessageOverflowMenu />
        </OperatorFooterRow>
      ) : null}
    </MessagePrimitive.Root>
      </div>
  );
});
