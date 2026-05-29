// User (and system-originated) message rendering: marker cards, attachments,
// text bubbles, and the action row.

import { memo, useContext } from "react";
import { MessagePrimitive, useMessage } from "@assistant-ui/react";
import { HandoffArrivalCard } from "@/components/chat/HandoffCard";
import { ToolsLoadedCard, parseToolsLoadedMarker } from "@/components/chat/ToolsLoadedCard";
import { WorkerTaskInitCard, parseWorkerTaskInitMarker } from "@/components/chat/WorkerTaskInitCard";
import { TaskEventCard, parseTaskEventMarker } from "@/components/chat/TaskEventCard";
import { GatewayRestartCard, parseGatewayRestartMarker } from "@/components/chat/GatewayRestartCard";
import { InboundEmailCard, InboundFlowMessageCard, parseInboundFlowMessageMarker } from "@/components/chat/InboundFlowMessageCard";
import { JobNeedsInputCard, parseJobNeedsInputMarker } from "@/components/chat/JobNeedsInputCard";
import { WebPageReplyCard, parseWebPageReplyMarker } from "@/components/chat/WebPageReplyCard";
import { AudioMessagePart } from "@/components/chat/AudioMessagePart";
import { useSiteSettings } from "@/contexts/SiteSettingsContext";
import { getAgentAvatarUrl, handleAvatarError } from "@/lib/agentAvatar";
import { HandoffContext } from "./contexts";
import {
  extractAudioParts,
  extractFileParts,
  extractImageParts,
  extractMessageText,
  getFileCardShape,
  getUserContentParts,
} from "./message-helpers";
import { parseInterruptPrefix } from "./parsing";
import { isClipboardPasteAttachment } from "./clipboard";
import { formatMessageTime } from "./utils";
import {
  MessageCopyButton,
  MessageEditButton,
  MessageOverflowMenu,
  MessageReplayButton,
  UserClipboardPart,
  UserFilePart,
  UserImagePart,
} from "./message-parts";
import { SmartText, isSystemOriginatedMessage, smartTextComponents } from "./smart-text";

export const UserMessage = memo(function UserMessage() {
  const message = useMessage();
  const handoff = useContext(HandoffContext);
  const { settings: siteSettings, initials: operatorInitials } = useSiteSettings();
  const operatorName = siteSettings.userName || "You";
  const operatorAvatarUrl = siteSettings.userAvatarDataUrl
    ?? getAgentAvatarUrl({ name: operatorName });
  const rawText = typeof message.content === "string"
    ? message.content
    : extractMessageText(getUserContentParts(message.content));

  // Model picker fires `/model <id>` as a chat message so the gateway's
  // directive handler runs ([openclaw/src/auto-reply/reply/directive-handling.impl.ts]).
  // Without this guard, every model switch leaves a visible user bubble
  // ("/model claude-opus-4-8") on top of the gateway's "Model set to ..."
  // ack — two new rows per switch, pushing the conversation down. The
  // active model is already surfaced on the picker button and on each
  // assistant reply's metadata badge, so the slash command itself is
  // pure plumbing the operator never needs to see. Suppress.
  //
  // Conservative match: only a bare `/model <id>` line (optional leading
  // whitespace, no trailing text), so an operator typing `/model foo
  // please also ...` still renders normally.
  if (/^\s*\/model(\s+\S+)?\s*$/.test(rawText)) {
    return null;
  }

  if (handoff.fromAgentId && rawText.startsWith("[handoff]")) {
    const briefText = rawText.replace(/^\[handoff\]\s*/, "");
    return (
      <MessagePrimitive.Root>
        <HandoffArrivalCard fromAgentId={handoff.fromAgentId} briefText={briefText || null} />
      </MessagePrimitive.Root>
    );
  }

  // Auto-continuation marker emitted by tools_load: render a "Tools Loaded"
  // card instead of the raw `[[oc:tools-loaded]] {...}` text. This is a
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

  // Worker boot marker emitted by task_spawn_worker: render the brief in
  // a clean card with a link back to the task, hiding the
  // "IMPORTANT FIRST STEP: call task_link_session" boilerplate that's
  // meant for the LLM, not the operator reading the session.
  const workerInit = parseWorkerTaskInitMarker(rawText);
  if (workerInit) {
    return (
      <MessagePrimitive.Root>
        <WorkerTaskInitCard
          taskId={workerInit.taskId}
          jobId={workerInit.jobId}
          brief={workerInit.brief}
        />
      </MessagePrimitive.Root>
    );
  }

  // Coordinator wake-nudge emitted when a worker reaches a terminal
  // verb (task_complete / task_fail / task_drop). Render as a compact
  // status pill with a deep-link back to the task. The guidance text
  // that follows the JSON line is intentionally hidden -- that's the
  // coordinator's own recovery-ladder reminder, not operator content.
  const taskEvent = parseTaskEventMarker(rawText);
  if (taskEvent) {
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

  // Gateway-restart resume nudge injected by the webchat client after a
  // mid-task gateway restart. Render a compact "Gateway restarted" pill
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

  // Reply from a hosted interactive page: an `Easy.reply(text, data)` call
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
            {formatMessageTime(message.createdAt)}
          </span>
        </span>
      </MessagePrimitive.Root>
    );
  }

  if (fileParts.length > 0) {
    return (
      <div className="flex items-start gap-3 flex-row-reverse">
        <img src={operatorAvatarUrl} alt={operatorName} onError={handleAvatarError({ name: operatorName })} className="w-8 h-8 rounded-full object-cover shrink-0 mt-3 ring-2 ring-card shadow-sm" draggable={false} />
        <MessagePrimitive.Root className="group flex-1 min-w-0 flex flex-col items-end">
        <div className="text-xs font-semibold text-foreground leading-tight pt-3 mr-1 tracking-tight">
          {operatorName}
        </div>
        <div className="text-foreground text-base max-w-full">
          {hasText && (
            <div className="bg-[hsl(var(--brand-icon)/0.08)] text-foreground rounded-t-2xl px-4 py-2.5 leading-relaxed border border-b-0 border-[hsl(var(--brand-icon)/0.12)]">
              <SmartText text={textContent} />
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
                <AudioMessagePart key={`audio-${index}`} url={url} />
              ))}
            </div>
          )}
        </div>
        <span className="flex items-center gap-2 mt-1 mr-1">
          <span className="text-xs text-muted-foreground">
            {formatMessageTime(message.createdAt)}
          </span>
          <MessageCopyButton text={textContent} />
          <MessageEditButton text={textContent} />
          <MessageReplayButton text={textContent} />
          <MessageOverflowMenu />
        </span>
      </MessagePrimitive.Root>
      </div>
    );
  }

  if (imageParts.length > 0) {
    return (
      <div className="flex items-start gap-3 flex-row-reverse">
        <img src={operatorAvatarUrl} alt={operatorName} onError={handleAvatarError({ name: operatorName })} className="w-8 h-8 rounded-full object-cover shrink-0 mt-3 ring-2 ring-card shadow-sm" draggable={false} />
        <MessagePrimitive.Root className="group flex-1 min-w-0 flex flex-col items-end">
        <div className="text-xs font-semibold text-foreground leading-tight pt-3 mr-1 tracking-tight">
          {operatorName}
        </div>
        <div className="text-foreground text-base max-w-full">
          {hasText && (
            <div className="bg-[hsl(var(--brand-icon)/0.08)] text-foreground rounded-t-2xl px-4 py-2.5 leading-relaxed border border-b-0 border-[hsl(var(--brand-icon)/0.12)]">
              <SmartText text={textContent} />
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
                <AudioMessagePart key={`audio-${index}`} url={url} />
              ))}
            </div>
          )}
        </div>
        <span className="flex items-center gap-2 mt-1 mr-1">
          <span className="text-xs text-muted-foreground">
            {formatMessageTime(message.createdAt)}
          </span>
          <MessageCopyButton text={textContent} />
          <MessageEditButton text={textContent} />
          <MessageReplayButton text={textContent} />
          <MessageOverflowMenu />
        </span>
      </MessagePrimitive.Root>
      </div>
    );
  }

  return (
    <div className="flex items-start gap-3 flex-row-reverse">
        <img src={operatorAvatarUrl} alt={operatorName} onError={handleAvatarError({ name: operatorName })} className="w-8 h-8 rounded-full object-cover shrink-0 mt-3 ring-2 ring-card shadow-sm" draggable={false} />
        <MessagePrimitive.Root className="group flex-1 min-w-0 flex flex-col items-end">
        <div className="text-xs font-semibold text-foreground leading-tight pt-3 mr-1 tracking-tight">
          {operatorName}
        </div>
      {interruptedAt && (
        <span className="text-[11px] text-muted-foreground/70 italic mr-2 mb-0.5 max-w-[95vw] sm:max-w-[80%] truncate">
          Interrupted at &ldquo;{interruptedAt}&rdquo;
        </span>
      )}
      <div
        className="mt-2 bg-card text-foreground rounded-lg px-4 py-2.5 text-base leading-relaxed max-w-[95vw] sm:max-w-[80%] shadow-[0_1px_2px_0_hsl(var(--gray-900)/0.04)] border border-border"
      >
        {interruptedAt ? (
          <SmartText text={textContent} />
        ) : (
          <MessagePrimitive.Content components={smartTextComponents} />
        )}
        {audioUrls.map((url, i) => (
          <AudioMessagePart key={i} url={url} />
        ))}
      </div>
      <span className="flex items-center gap-2 mt-1 mr-1">
        <span className="text-xs text-muted-foreground">
          {formatMessageTime(message.createdAt)}
        </span>
        <MessageCopyButton text={textContent} />
        <MessageOverflowMenu />
      </span>
    </MessagePrimitive.Root>
      </div>
  );
});
