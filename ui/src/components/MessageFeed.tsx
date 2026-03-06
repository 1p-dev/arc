import { useEffect, useRef } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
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
}

export default function MessageFeed({ messages }: Props) {
  const bottomRef = useRef<HTMLDivElement>(null);
  const prevCount = useRef(messages.length);

  // Scroll to bottom on mount
  useEffect(() => {
    bottomRef.current?.scrollIntoView();
  }, []);

  // Scroll to bottom when new messages arrive
  useEffect(() => {
    if (messages.length > prevCount.current) {
      bottomRef.current?.scrollIntoView({ behavior: "smooth" });
    }
    prevCount.current = messages.length;
  }, [messages.length]);

  if (messages.length === 0) {
    return (
      <div className="flex items-center justify-center py-16 text-sm text-muted-foreground">
        No messages yet
      </div>
    );
  }

  return (
    <div className="space-y-3 max-h-[600px] overflow-y-auto pr-1">
      {messages.map((msg) => (
        <div key={msg.id} className="bg-card rounded-lg border border-border p-3">
          <div className="flex items-center gap-2">
            <div className="w-5 h-5 rounded-full bg-muted flex items-center justify-center text-[11px] font-medium text-muted-foreground">
              {msg.fromAgentId[0]?.toUpperCase() ?? "?"}
            </div>
            <span className="text-xs font-medium text-foreground">{msg.fromAgentId}</span>
            <span className="text-xs text-muted-foreground">
              {msg.toAgentId ? `\u2192 ${msg.toAgentId}` : "\u2192 broadcast"}
            </span>
            <span className="text-xs text-muted-foreground ml-auto" title={msg.sentAt}>
              {relativeTime(msg.sentAt)}
            </span>
          </div>
          {msg.subject && (
            <div className="text-xs font-medium text-foreground mt-1.5">{msg.subject}</div>
          )}
          <div className="prose prose-sm dark:prose-invert max-w-none text-card-foreground mt-1 text-[15px] prose-p:my-0.5 prose-ul:my-0.5 prose-ol:my-0.5 prose-li:my-0 prose-headings:text-card-foreground prose-headings:text-[15px] prose-headings:mt-1 prose-headings:mb-0.5 prose-code:text-xs prose-pre:my-1 prose-pre:text-xs">
            <ReactMarkdown remarkPlugins={[remarkGfm]}>{msg.body}</ReactMarkdown>
          </div>
        </div>
      ))}
      <div ref={bottomRef} />
    </div>
  );
}

