import { useEffect, useRef } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { OUTSIDE_LINK_COMPONENTS } from "@/components/markdown/outside-links";
import type { MailboxMessage } from "@/gateway/jobsApi";

function relativeTime(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime();
  const secs = Math.floor(diff / 1000);
  if (secs < 60) return "just now";
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

interface Props {
  messages: MailboxMessage[];
  /** External scroll container element (e.g. PageShell's scroll div). */
  scrollElement?: HTMLDivElement | null;
}

export default function MessageFeed({ messages, scrollElement }: Props) {
  const hasScrolledRef = useRef(false);
  const prevCount = useRef(0);

  // Scroll to bottom on initial data load
  useEffect(() => {
    if (messages.length === 0 || !scrollElement || hasScrolledRef.current) return;
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        scrollElement.scrollTop = scrollElement.scrollHeight;
        hasScrolledRef.current = true;
        prevCount.current = messages.length;
      });
    });
  }, [messages.length, scrollElement]);

  // When new messages arrive, auto-scroll if near the bottom
  useEffect(() => {
    if (!hasScrolledRef.current || messages.length === 0 || !scrollElement) return;
    if (messages.length <= prevCount.current) {
      prevCount.current = messages.length;
      return;
    }
    prevCount.current = messages.length;
    const nearBottom = scrollElement.scrollHeight - scrollElement.scrollTop - scrollElement.clientHeight < 120;
    if (nearBottom) {
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          scrollElement.scrollTop = scrollElement.scrollHeight;
        });
      });
    }
  }, [messages.length, scrollElement]);

  if (messages.length === 0) {
    return (
      <div className="flex items-center justify-center py-16 text-sm text-muted-foreground">
        No messages yet
      </div>
    );
  }

  /*
   * Figma `Messages` tab \u2014 2-column grid of message cards.
   * Each card has:
   *   - Title (subject) in bold
   *   - Sender \u2192 recipient chain with a small avatar
   *   - Run id (if visible in body)
   *   - Reason / body in muted text
   *   - Timestamp on the top-right
   * Cards stack 1-col on narrow viewports, 2-col on lg+.
   */
  return (
    <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
      {messages.map((msg) => (
        <div key={msg.id} className="bg-card rounded-lg border border-border p-4">
          <div className="flex items-baseline justify-between gap-2 min-w-0">
            <div className="text-sm font-semibold text-foreground truncate">
              {msg.subject || msg.body.slice(0, 60)}
            </div>
            <span className="text-[11px] text-muted-foreground shrink-0" title={msg.sentAt}>
              {relativeTime(msg.sentAt)}
            </span>
          </div>
          {msg.subject && (
            <div className="text-[11px] text-muted-foreground mt-0.5">{msg.subject}</div>
          )}
          <div className="flex items-center gap-2 mt-2">
            <div className="w-5 h-5 rounded-full bg-muted flex items-center justify-center text-[10px] font-bold text-muted-foreground">
              {msg.fromAgentId[0]?.toUpperCase() ?? "?"}
            </div>
            <span className="text-xs font-semibold text-foreground">{msg.fromAgentId}</span>
            {msg.toAgentId && (
              <>
                <span className="text-xs text-muted-foreground">\u203a</span>
                <span className="text-xs font-semibold text-foreground">{msg.toAgentId}</span>
              </>
            )}
          </div>
          <div className="prose prose-sm dark:prose-invert max-w-none text-card-foreground mt-2 text-[13px] prose-p:my-0.5 prose-ul:my-0.5 prose-ol:my-0.5 prose-li:my-0 prose-headings:text-card-foreground prose-headings:text-[14px] prose-headings:mt-1 prose-headings:mb-0.5 prose-code:text-xs prose-pre:my-1 prose-pre:text-xs">
            <ReactMarkdown remarkPlugins={[remarkGfm]} components={OUTSIDE_LINK_COMPONENTS}>{msg.body}</ReactMarkdown>
          </div>
        </div>
      ))}
    </div>
  );
}
