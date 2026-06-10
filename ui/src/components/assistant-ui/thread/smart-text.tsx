// SmartText: inspect a text part and render it as a system-event / subagent /
// internal card when it matches a marker, otherwise fall back to markdown.

import { memo, useContext } from "react";
import type { MessageState } from "@assistant-ui/react";
import { PhoneOff } from "lucide-react";
import { MessageCallbacksContext } from "./contexts";
import { maskSecrets } from "./utils";
import {
  INTERNAL_EVENT_MARKER,
  SUBAGENT_CONTEXT_MARKER,
  parseInternalContext,
  parseSubagentContext,
} from "./parsing";
import { InternalEventCard, SubagentContextCard, parseSystemEventCard } from "./cards";
import { MarkdownText } from "./markdown";
import { UserFilePart, UserImagePart } from "./message-parts";
import { getUserContentParts } from "./message-helpers";

const SmartTextInner = ({ text }: { text: string }) => {
  const { onArtifactOpen, onWorkspaceOpen, onPreviewUrlOpen } = useContext(MessageCallbacksContext);
  const masked = maskSecrets(text);
  const eventCard = parseSystemEventCard(masked);
  if (eventCard) return eventCard;
  const subagent = parseSubagentContext(masked);
  if (subagent) {
    return <SubagentContextCard data={subagent} />;
  }
  const internal = parseInternalContext(masked);
  if (internal) {
    return <InternalEventCard data={internal} />;
  }
  // [hangup]: the voice hang-up control tag. The voice-bot strips it before
  // speaking; in the thread, render a red phone chip instead of the raw tag.
  const hasHangup = /\[hangup\]/i.test(masked);
  const display = hasHangup ? masked.replace(/\[hangup\]/gi, "").trim() : masked;
  return (
    <>
      <MarkdownText text={display} onArtifactOpen={onArtifactOpen} onWorkspaceOpen={onWorkspaceOpen} onPreviewUrlOpen={onPreviewUrlOpen} />
      {hasHangup && (
        <span className="mt-1.5 inline-flex w-fit items-center gap-1.5 rounded-full border border-destructive/30 bg-destructive/10 px-2.5 py-0.5 text-xs font-medium text-destructive">
          <PhoneOff className="h-3 w-3" strokeWidth={2.5} />
          Hung up
        </span>
      )}
    </>
  );
};

// Frank's ce47a703 perf fix: memo on text-only equality skips ReactMarkdown's
// expensive re-parse when settled messages re-render during streaming.
export const SmartText = memo(SmartTextInner, (prev, next) => prev.text === next.text);

/** Check if message content is a system-originated message (subagent/internal/system-event). */
export function isSystemOriginatedMessage(content: MessageState["content"]): boolean {
  const parts = getUserContentParts(content);
  if (parts.length === 0) return false;
  for (const part of parts) {
    if (part.type === "text" && typeof part.text === "string") {
      if (part.text.includes(SUBAGENT_CONTEXT_MARKER) || part.text.includes(INTERNAL_EVENT_MARKER)) {
        return true;
      }
      if (parseSystemEventCard(part.text) !== null) {
        return true;
      }
    }
  }
  return false;
}

/** Stable component refs for MessagePrimitive.Content -- no inline arrows. */
export const smartTextComponents = {
  Text: SmartText,
  Image: UserImagePart,
  File: UserFilePart,
};
