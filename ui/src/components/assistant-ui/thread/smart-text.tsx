// SmartText: inspect a text part and render it as a system-event / subagent /
// internal card when it matches a marker, otherwise fall back to markdown.

import { memo, useContext } from "react";
import type { MessageState } from "@assistant-ui/react";
import { PhoneOff, AudioLines } from "lucide-react";
import { MessageCallbacksContext } from "./contexts";
import { maskSecrets } from "./utils";
import {
  INTERNAL_EVENT_MARKER,
  SUBAGENT_CONTEXT_MARKER,
  parseInternalContext,
  parseSubagentContext,
  parseSayBlocks,
  stripVoiceControlTagsForDisplay,
} from "./parsing";
import { InternalEventCard, SubagentContextCard, parseSystemEventCard } from "./cards";
import { MarkdownText } from "./markdown";
import { UserFilePart, UserImagePart } from "./message-parts";
import { getUserContentParts } from "./message-helpers";

/** A spoken `[[e:say]]` block, rendered as a quoted line with a speaker icon
 *  so the reader can see what the assistant said aloud. */
function VoiceQuote({ text }: { text: string }) {
  const displayText = stripVoiceControlTagsForDisplay(text);
  if (!displayText) return null;

  return (
    <div className="my-1.5 flex gap-2 rounded-md border-l-2 border-brand-icon/50 bg-brand-icon/5 pl-2.5 pr-3 py-1.5">
      <AudioLines className="h-3.5 w-3.5 shrink-0 mt-1 text-brand-icon/80" strokeWidth={2.25} />
      <p className="text-[15px] leading-relaxed text-foreground/90 min-w-0">{displayText}</p>
    </div>
  );
}

interface SmartTextProps {
  text: string;
  allowHtml?: boolean;
}

const SmartTextInner = ({ text, allowHtml = true }: SmartTextProps) => {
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

  // [[e:say]] blocks: the spoken parts of a voice reply. Render each as a
  // voice-quote widget and the surrounding text as normal markdown, in order.
  const { parts, hasSay } = parseSayBlocks(display);
  const body = hasSay ? (
    <>
      {parts.map((p, i) =>
        p.type === "say" ? (
          <VoiceQuote key={i} text={p.content.trim()} />
        ) : (
          <MarkdownText
            key={i}
            text={p.content}
            allowHtml={allowHtml}
            onArtifactOpen={onArtifactOpen}
            onWorkspaceOpen={onWorkspaceOpen}
            onPreviewUrlOpen={onPreviewUrlOpen}
          />
        ),
      )}
    </>
  ) : (
    <MarkdownText
      text={display}
      allowHtml={allowHtml}
      onArtifactOpen={onArtifactOpen}
      onWorkspaceOpen={onWorkspaceOpen}
      onPreviewUrlOpen={onPreviewUrlOpen}
    />
  );

  return (
    <>
      {body}
      {hasHangup && (
        <span className="mt-1.5 inline-flex w-fit items-center gap-1.5 rounded-full border border-destructive/30 bg-destructive/10 px-2.5 py-0.5 text-xs font-medium text-destructive">
          <PhoneOff className="h-3 w-3" strokeWidth={2.5} />
          Hung up
        </span>
      )}
    </>
  );
};

// Frank's ce47a703 perf fix: memo skips ReactMarkdown's expensive re-parse
// when settled messages re-render during streaming.
export const SmartText = memo(
  SmartTextInner,
  (prev, next) => prev.text === next.text && prev.allowHtml === next.allowHtml,
);

/** Operator-authored markdown keeps formatting but displays raw HTML literally. */
export function OperatorText({ text }: { text: string }) {
  return <SmartText text={text} allowHtml={false} />;
}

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

export const operatorTextComponents = {
  Text: OperatorText,
  Image: UserImagePart,
  File: UserFilePart,
};
