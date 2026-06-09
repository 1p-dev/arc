// Assistant message rendering: splits content into text / activity / media /
// tool-call segments and renders each, with thinking + artifact indicators.

import { memo, useContext, useEffect, useMemo, useRef, useState } from "react";
import { MessagePrimitive, useMessage } from "@assistant-ui/react";
import type { MessageState } from "@assistant-ui/react";
import { useAuiState } from "@assistant-ui/store";
import { HandoffCard } from "@/components/chat/HandoffCard";
import { AudioMessagePart } from "@/components/chat/AudioMessagePart";
import {
  CompactionRunningIndicator,
  OC_COMPACTING_SENTINEL,
} from "@/components/chat/CompactionRunningIndicator";
import { useChatComposer } from "@/components/assistant-ui/AgentRuntimeProvider";
import { useAgentList } from "@/monitors/hooks";
import { getAgentAvatarUrl, handleAvatarError } from "@/lib/agentAvatar";
import { ArtifactStreamingContext, CompactLayoutContext } from "./contexts";
import { ActivityGroup, UserPromptCardWrapper, type ActivityPart } from "./activity";
import {
  extractAudioParts,
  extractFileParts,
  extractImageParts,
  extractMessageText,
  type UserContentPart,
} from "./message-helpers";
import { MessageCopyButton, MessageOverflowMenu, MessageTime, UserFilePart, UserImagePart } from "./message-parts";
import { SmartText } from "./smart-text";
import { ArtifactStreamingIndicator, ThinkingIndicator } from "./disclosure";
import { formatModelLabel } from "./utils";

/** Minimum time (ms) to show the thinking indicator so it doesn't flash. */
const THINKING_MIN_MS = 400;

function useMessageSegments(message: MessageState) {
  const threadIsRunning = useAuiState((s) => s.thread.isRunning);
  // Only the genuinely-last message may be considered "running", and only
  // while the thread itself is running. assistant-ui's message auto-status can
  // occasionally lag behind the thread state after a missed/late lifecycle
  // edge; without this guard the ribbons stop but the last assistant bubble can
  // keep showing the thinking indicator forever.
  const isRunning = threadIsRunning && message.status?.type === "running" && message.isLast === true;
  const content = Array.isArray(message.content) ? message.content : [];

  type Segment =
    | { kind: "text"; texts: Array<{ text: string }> }
    | { kind: "activity"; parts: ActivityPart[] }
    | { kind: "media"; parts: UserContentPart[] }
    | { kind: "user-prompt"; toolCallId?: string; args: Record<string, unknown>; result: unknown; isRunning: boolean }
    | { kind: "handoff"; args: Record<string, unknown>; result: unknown; isRunning: boolean };

  const segments: Segment[] = [];

  for (const part of content) {
    if (part.type === "text" && part.text.length > 0) {
      const last = segments[segments.length - 1];
      if (last?.kind === "text") {
        last.texts.push({ text: part.text });
      } else {
        segments.push({ kind: "text", texts: [{ text: part.text }] });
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
        segments.push({ kind: "media", parts: [part as UserContentPart] });
      }
    } else if (part.type === "tool-call" && part.toolName === "user_prompt") {
      // user_prompt tool calls get their own segment for inline form rendering
      segments.push({
        kind: "user-prompt",
        toolCallId: part.toolCallId,
        args: (part.args ?? {}) as Record<string, unknown>,
        result: part.result,
        isRunning: !part.result && !part.isError && isRunning,
      });
    } else if (part.type === "tool-call" && part.toolName === "handoff") {
      segments.push({
        kind: "handoff",
        args: (part.args ?? {}) as Record<string, unknown>,
        result: part.result,
        isRunning: !part.result && !part.isError && isRunning,
      });
    } else if (part.type === "tool-call") {
      const actPart: ActivityPart = {
        type: "tool-call",
        toolName: part.toolName,
        toolCallId: part.toolCallId,
        args: part.args as Record<string, unknown> | undefined,
        result: part.result,
        isError: part.isError,
        isRunning: !part.result && !part.isError && isRunning,
      };
      const last = segments[segments.length - 1];
      if (last?.kind === "activity") {
        last.parts.push(actPart);
      } else {
        segments.push({ kind: "activity", parts: [actPart] });
      }
    } else if (part.type === "reasoning" && part.text) {
      const actPart: ActivityPart = {
        type: "reasoning",
        text: part.text,
        isRunning: part.status?.type === "running",
      };
      const last = segments[segments.length - 1];
      if (last?.kind === "activity") {
        last.parts.push(actPart);
      } else {
        segments.push({ kind: "activity", parts: [actPart] });
      }
    }
  }

  return { segments, isRunning: !!isRunning };
}

const MODEL_DIRECTIVE_ACK_RE = /^Model (set to|reset to default)\s.+\.\s*$/;

export const AssistantMessage = memo(function AssistantMessage() {
  const message = useMessage();
  const artifactStreaming = useContext(ArtifactStreamingContext);
  const squeezed = useContext(CompactLayoutContext);
  const { segments, isRunning } = useMessageSegments(message);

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

  const { agentName } = useChatComposer();
  const agents = useAgentList();
  const senderAgent = useMemo(() => {
    const aid = (message.metadata?.custom as Record<string, unknown> | undefined)?.agentId as string | undefined
      ?? agentName;
    return agents.find((a) => a.id === aid) ?? { id: aid ?? "main" };
  }, [agents, agentName, message.metadata]);
  const senderAvatarUrl = getAgentAvatarUrl(senderAgent);
  const senderDisplayName = (senderAgent as { name?: string; identity?: { name?: string } }).identity?.name
    ?? (senderAgent as { name?: string }).name
    ?? (senderAgent as { id?: string }).id
    ?? "Assistant";
  const hasAnyContent = segments.length > 0;

  // While `/compact` runs the streaming overlay carries a single sentinel text
  // block. Swap it for the animated widget, which stops the instant the overlay
  // clears and the real "Compacted" reply lands.
  const isCompacting =
    segments.length === 1 &&
    segments[0].kind === "text" &&
    segments[0].texts.length === 1 &&
    segments[0].texts[0].text.trim() === OC_COMPACTING_SENTINEL;

  const rawThinking = isRunning && !hasAnyContent;

  // Hold the thinking indicator visible for at least THINKING_MIN_MS so it
  // doesn't flash for a single frame when content arrives immediately.
  const [holdThinking, setHoldThinking] = useState(false);
  const holdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (!rawThinking) {
      if (!holdTimerRef.current) setHoldThinking(false);
      return;
    }

    setHoldThinking(true);
    if (holdTimerRef.current) clearTimeout(holdTimerRef.current);
    holdTimerRef.current = setTimeout(() => {
      holdTimerRef.current = null;
      setHoldThinking(false);
    }, THINKING_MIN_MS);
  }, [rawThinking]);

  useEffect(() => {
    return () => {
      if (holdTimerRef.current) {
        clearTimeout(holdTimerRef.current);
        holdTimerRef.current = null;
      }
    };
  }, []);

  const thinking = rawThinking || holdThinking;

  const isLast = message.isLast;
  // Gate on hasAnyContent so a stale artifactStreaming=true from the previous
  // run doesn't flash the indicator on the next run's initial empty message.
  const showArtifactIndicator = isLast && isRunning && artifactStreaming && hasAnyContent;

  const customMeta = message.metadata?.custom as Record<string, unknown> | undefined;
  const msgModel = typeof customMeta?.model === "string" ? customMeta.model : undefined;
  const msgUsage = customMeta?.usage as { input?: number; output?: number; cacheRead?: number; cacheWrite?: number } | undefined;

  // Safe to bail now -- all hooks above ran unconditionally.
  if (isModelDirectiveAck) return null;
  if (!hasAnyContent && !thinking && !showArtifactIndicator && !isCompacting) return null;

  return (
    <div className={`flex items-start gap-3 transition-[height] duration-300 ease-in-out ${thinking && !showArtifactIndicator ? "h-[40px]" : ""}`}>
      {/* Squeezed side-chat (next to a wide preview): drop the avatar, keep
          the name -- the narrow column has no room for it. */}
      {!squeezed && (
        <img
          src={senderAvatarUrl}
          alt={senderDisplayName}
          onError={handleAvatarError(senderAgent ?? { name: senderDisplayName })}
          className="w-8 h-8 rounded-full object-cover shrink-0 mt-3 ring-2 ring-card shadow-sm"
          draggable={false}
        />
      )}
      <MessagePrimitive.Root className="group flex-1 min-w-0">
        <div className="text-xs font-semibold text-foreground leading-tight pt-3 tracking-tight">
          {senderDisplayName}
        </div>
        <div className="text-foreground pb-3 text-base">
          {isCompacting ? (
            <CompactionRunningIndicator />
          ) : thinking && !showArtifactIndicator ? (
            <ThinkingIndicator />
          ) : (
            <>
              {segments.map((seg, i) => {
                if (seg.kind === "text") {
                  return seg.texts.map((t, j) => (
                    <SmartText
                      key={`t-${i}-${j}`}
                      text={t.text}
                    />
                  ));
                }
                if (seg.kind === "activity") {
                  const anyRunning = seg.parts.some((p) => p.isRunning);
                  // For the last activity segment in a running message,
                  // treat it as active if the message is still running.
                  const isLastSeg = i === segments.length - 1;
                  const isActive = anyRunning || (isLastSeg && isRunning && !showArtifactIndicator);
                  return (
                    <ActivityGroup
                      key={`a-${i}`}
                      parts={seg.parts}
                      isActive={isActive}
                      model={msgModel}
                      usage={msgUsage}
                    />
                  );
                }
                if (seg.kind === "user-prompt") {
                  return (
                    <UserPromptCardWrapper
                      key={`up-${i}`}
                      args={seg.args}
                      toolCallId={seg.toolCallId}
                      result={seg.result}
                      isRunning={seg.isRunning}
                      agentId={agentName}
                    />
                  );
                }
                if (seg.kind === "handoff") {
                  let parsed: {
                    ok?: boolean;
                    url?: string;
                    targetAgentId?: string;
                    briefSummary?: string;
                    reason?: string;
                  } | null = null;
                  try {
                    parsed = typeof seg.result === "string"
                      ? JSON.parse(seg.result)
                      : (seg.result as typeof parsed);
                  } catch { /* ignore */ }
                  if (parsed?.ok) {
                    // Convert `/chat/agent/<id>/aa/<uuid>` → `agent:<id>:aa:<uuid>`
                    // so the inline expander can request the subagent's transcript.
                    const subagentSessionKey = typeof parsed.url === "string"
                      ? parsed.url.replace(/^\/chat\//, "").replaceAll("/", ":")
                      : undefined;
                    return (
                      <HandoffCard
                        key={`ho-${i}`}
                        targetAgentId={parsed.targetAgentId}
                        url={parsed.url}
                        briefSummary={parsed.briefSummary}
                        reason={parsed.reason}
                        isRunning={seg.isRunning}
                        subagentSessionKey={subagentSessionKey}
                      />
                    );
                  }
                  return null;
                }
                if (seg.kind === "media") {
                  const fileParts = extractFileParts(seg.parts);
                  const imageParts = extractImageParts(seg.parts);
                  const audioUrls = extractAudioParts(seg.parts);
                  return (
                    <div key={`m-${i}`} className="my-2 space-y-2">
                      {fileParts.map((part, index) => (
                        <UserFilePart
                          key={`file-${i}-${index}-${part.filename ?? "attachment"}`}
                          data={part.data}
                          filename={part.filename}
                          mimeType={part.mimeType}
                          workspaceId={part.workspaceId}
                          path={part.path}
                        />
                      ))}
                      {imageParts.map((part, index) => (
                        <UserImagePart
                          key={`image-${i}-${index}-${part.filename ?? "image"}`}
                          image={part.image}
                          filename={part.filename}
                          mimeType={part.mimeType}
                          workspaceId={part.workspaceId}
                          path={part.path}
                        />
                      ))}
                      {audioUrls.map((url, index) => (
                        <AudioMessagePart key={`audio-${i}-${index}`} url={url} />
                      ))}
                    </div>
                  );
                }
                return null;
              })}
              {showArtifactIndicator && (
                <div className="mt-2">
                  <ArtifactStreamingIndicator />
                </div>
              )}
            </>
          )}
        </div>
        {!thinking && !showArtifactIndicator && !isCompacting && (
          <span className="flex h-[30px] items-center gap-2 -mt-2 mb-1">
            <span className="text-xs text-muted-foreground">
              <MessageTime date={message.createdAt} />
              {msgModel ? ` · ${formatModelLabel(msgModel)}` : null}
            </span>
            <MessageCopyButton text={extractMessageText(message.content)} />
            <MessageOverflowMenu />
          </span>
        )}
        {isRunning && !thinking && !showArtifactIndicator && !isCompacting &&
          segments[segments.length - 1]?.kind !== "activity" && (
          <ThinkingIndicator />
        )}
      </MessagePrimitive.Root>
    </div>
  );
});
