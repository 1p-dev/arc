// SmartText: inspect a text part and render it as a system-event / subagent /
// internal card when it matches a marker, otherwise fall back to markdown.

import { memo, useContext } from "react";
import { useMessage } from "@assistant-ui/react";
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
  return <MarkdownText text={masked} onArtifactOpen={onArtifactOpen} onWorkspaceOpen={onWorkspaceOpen} onPreviewUrlOpen={onPreviewUrlOpen} />;
};

// Frank's ce47a703 perf fix: memo on text-only equality skips ReactMarkdown's
// expensive re-parse when settled messages re-render during streaming.
export const SmartText = memo(SmartTextInner, (prev, next) => prev.text === next.text);

/** Check if message content is a system-originated message (subagent/internal/system-event). */
export function isSystemOriginatedMessage(content: ReturnType<typeof useMessage>["content"]): boolean {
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
