// SmartText: inspect a text part and render it as a system-event / subagent /
// internal card when it matches a marker, otherwise fall back to markdown.

import { memo, useContext } from "react";
import type { MessageState } from "@assistant-ui/react";
import { PhoneOff, AudioLines, MessageSquare } from "lucide-react";
import { VoicePanel } from "@/components/chat/VoicePanel";
import { MessageCallbacksContext, NoticeTimeContext, TelephonyCallsContext } from "./contexts";
import { maskSecrets } from "./utils";
import {
  SUBAGENT_CONTEXT_MARKER,
  parseSubagentContext,
  parseSayBlocks,
  stripVoiceControlTagsForDisplay,
} from "./parsing";
import { SubagentContextCard, parseSystemEventCard } from "./cards";
import { MarkdownText } from "./markdown";
import { UserFilePart, UserImagePart } from "./message-parts";
import { getUserContentParts } from "./message-helpers";

/** A spoken `[[e:say]]` block, rendered as a quoted line with a speaker icon
 *  so the reader can see what the assistant said aloud. On a chat with a
 *  telephone call (`marked`) the quote also carries a small "Spoken" mark, the
 *  twin of the "To you, not spoken" mark on the text around it: the operator
 *  is watching a call with a third party and needs to know which words the
 *  caller heard. A browser call keeps the unmarked quote it has always had. */
function VoiceQuote({ text, marked = false }: { text: string; marked?: boolean }) {
  const displayText = stripVoiceControlTagsForDisplay(text);
  if (!displayText) return null;

  if (marked) {
    // The shared voice panel (components/chat/VoicePanel.tsx): the caller's
    // words wear the same construction in the other party's colour.
    return (
      <VoicePanel
        tone="spoken"
        icon={<AudioLines className="h-3.5 w-3.5" strokeWidth={2.25} />}
        label="Spoken"
        data-voice-quote="spoken"
      >
        {displayText}
      </VoicePanel>
    );
  }

  return (
    <div className="my-1.5 flex gap-2 rounded-md border-l-2 border-brand-icon/50 bg-brand-icon/5 pl-2.5 pr-3 py-1.5">
      <AudioLines className="h-3.5 w-3.5 shrink-0 mt-1 text-brand-icon/80" strokeWidth={2.25} />
      <p className="text-[15px] leading-relaxed text-foreground/90 min-w-0">{displayText}</p>
    </div>
  );
}

/** The text between say blocks on a telephone call: shown to the operator in
 *  the chat, never sent to the caller's ear. Said plainly on the block itself. */
function ChatOnlyText({ children }: { children: React.ReactNode }) {
  return (
    <div data-chat-only="true" className="my-1.5 rounded-md border border-dashed border-border px-2.5 py-1.5">
      <span className="flex items-center gap-1 text-[10px] font-semibold uppercase leading-none tracking-wide text-muted-foreground">
        <MessageSquare className="h-3 w-3" strokeWidth={2.25} aria-hidden="true" />
        To you, not spoken
      </span>
      <div className="mt-1">{children}</div>
    </div>
  );
}

interface SmartTextProps {
  text: string;
  allowHtml?: boolean;
  /** Words another instance wrote: no raw HTML and no picture fetched from
   *  elsewhere (`MarkdownText`'s `untrustedMedia`). */
  untrustedMedia?: boolean;
  /**
   * The message's own text, an agent's reply or the operator's, which the chat's text size sizes
   * (`lib/chat-text-size.ts`, the `[data-chat-text-part]` rules in index.css). Left out where the same words sit in
   * a card (a teammate's message), and never on the cards this renders in place of text, which keep their sizes.
   */
  textPart?: "reply" | "operator";
}

const SmartTextInner = ({ text, allowHtml = true, untrustedMedia = false, textPart }: SmartTextProps) => {
  const { onWorkspaceOpen, onPreviewUrlOpen } = useContext(MessageCallbacksContext);
  const noticeTime = useContext(NoticeTimeContext);
  // A chat that has carried a telephone call marks spoken against chat-only
  // text (see VoiceQuote). Read before any early return: hooks are unconditional.
  const telephonyCalls = useContext(TelephonyCallsContext).index.calls;
  const masked = maskSecrets(text);
  const eventCard = parseSystemEventCard(masked, noticeTime);
  if (eventCard) return eventCard;
  const subagent = parseSubagentContext(masked);
  if (subagent) {
    return <SubagentContextCard data={subagent} />;
  }
  // [hangup] and [pin]: voice control tags. Both are stripped before speech;
  // [hangup] renders as a red phone chip below, and [pin] stays hidden.
  const hasHangup = /\[hangup\]/i.test(masked);
  const withoutHangup = hasHangup ? masked.replace(/\[hangup\]/gi, "").trim() : masked;
  const display = /\[pin\]/i.test(withoutHangup) ? withoutHangup.replace(/\s*\[pin\]/gi, "").trim() : withoutHangup;

  // [[e:say]] blocks: the spoken parts of a voice reply. Render each as a
  // voice-quote widget and the surrounding text as normal markdown, in order.
  const { parts, hasSay } = parseSayBlocks(display);
  const markSpoken = hasSay && telephonyCalls.size > 0;
  const body = hasSay ? (
    <>
      {parts.map((p, i) => {
        if (p.type === "say") return <VoiceQuote key={i} text={p.content.trim()} marked={markSpoken} />;
        const markdown = (
          <MarkdownText
            key={i}
            text={p.content}
            allowHtml={allowHtml}
            untrustedMedia={untrustedMedia}
            onWorkspaceOpen={onWorkspaceOpen}
            onPreviewUrlOpen={onPreviewUrlOpen}
          />
        );
        return markSpoken ? <ChatOnlyText key={i}>{markdown}</ChatOnlyText> : markdown;
      })}
    </>
  ) : (
    <MarkdownText
      text={display}
      allowHtml={allowHtml}
      untrustedMedia={untrustedMedia}
      onWorkspaceOpen={onWorkspaceOpen}
      onPreviewUrlOpen={onPreviewUrlOpen}
    />
  );

  return (
    <>
      {textPart ? (
        // No box of its own (display: contents): only the mark the text size's rules read.
        <div data-chat-text-part={textPart} className="contents">
          {body}
        </div>
      ) : (
        body
      )}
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
  (prev, next) =>
    prev.text === next.text &&
    prev.allowHtml === next.allowHtml &&
    prev.untrustedMedia === next.untrustedMedia &&
    prev.textPart === next.textPart,
);

/** Operator-authored markdown keeps formatting but displays raw HTML literally. */
export function OperatorText({ text }: { text: string }) {
  return <SmartText text={text} allowHtml={false} textPart="operator" />;
}

/** Check if message content is a system-originated message (subagent/internal/system-event). */
export function isSystemOriginatedMessage(content: MessageState["content"]): boolean {
  const parts = getUserContentParts(content);
  if (parts.length === 0) return false;
  for (const part of parts) {
    if (part.type === "text" && typeof part.text === "string") {
      if (part.text.includes(SUBAGENT_CONTEXT_MARKER)) {
        return true;
      }
      if (parseSystemEventCard(part.text) !== null) {
        return true;
      }
    }
  }
  return false;
}

/** A message read as a reply though no agent of the chat wrote it (a flow's, a connector's): the text size sizes it. */
export function ReplyText({ text }: { text: string }) {
  return <SmartText text={text} textPart="reply" />;
}

/** Split notice text: plain markdown without system/subagent cards, voice tags, raw HTML, or remote pictures. */
export function NoticeBodyText({ text }: { text: string }) {
  const { onWorkspaceOpen, onPreviewUrlOpen } = useContext(MessageCallbacksContext);
  return (
    <div data-chat-text-part="reply" className="contents">
      <MarkdownText text={maskSecrets(text)} allowHtml={false} untrustedMedia onWorkspaceOpen={onWorkspaceOpen} onPreviewUrlOpen={onPreviewUrlOpen} />
    </div>
  );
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
