// Team chat: a message another agent sent into this session (sessions_send /
// A2A reply steps). Stored role is "user" so the model treats it as input,
// but it is NOT operator content -- render it left-aligned under the sending
// agent's identity so it can never be mistaken for something the operator
// typed. Routed here by UserMessage via `metadata.custom.interSession`
// (stamped from the gateway's `provenance.kind === "inter_session"`).
import { memo } from "react";
import { ExternalLink, Users } from "lucide-react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { useNavigate } from "react-router-dom";
import { getAgentAvatarUrl, handleAvatarError } from "@/lib/agentAvatar";
import { MessageTime } from "@/components/assistant-ui/thread/message-parts";

// Stable plugins array so ReactMarkdown's memoisation holds across renders.
const REACT_MARKDOWN_PLUGINS = [remarkGfm];

export interface TeamChatMessageCardProps {
  sourceSessionKey?: string;
  text: string;
  createdAt?: Date;
}

/** Parse `agent:<agentId>:<channel>:...` into the sender's display identity
 *  and the chat route for that session (chat URLs are the session key with
 *  ":" swapped for "/", e.g. /chat/agent/mika/subagent/<uuid>). */
function parseSourceSession(key?: string): { agentId: string | null; path: string | null } {
  if (!key) return { agentId: null, path: null };
  const parts = key.split(":").filter(Boolean);
  if (parts[0] !== "agent" || parts.length < 2 || !parts[1]) {
    return { agentId: null, path: null };
  }
  return {
    agentId: parts[1],
    path: parts.length >= 3 ? `/chat/${parts.map(encodeURIComponent).join("/")}` : null,
  };
}

export const TeamChatMessageCard = memo(function TeamChatMessageCard({
  sourceSessionKey,
  text,
  createdAt,
}: TeamChatMessageCardProps) {
  const navigate = useNavigate();
  const { agentId, path } = parseSourceSession(sourceSessionKey);
  const senderName = agentId ?? "agent";

  return (
    <div className="flex w-full justify-start">
      <div className="min-w-0 max-w-[95vw] sm:max-w-[80%]">
        <div className="flex items-center gap-2">
          <img
            src={getAgentAvatarUrl({ name: senderName })}
            alt={senderName}
            onError={handleAvatarError({ name: senderName })}
            className="h-5 w-5 shrink-0 rounded-full object-cover ring-1 ring-border"
            draggable={false}
          />
          <span className="text-xs font-semibold leading-tight tracking-tight text-foreground">
            {senderName}
          </span>
          <span className="inline-flex items-center gap-1 rounded-full border border-border bg-muted/60 px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
            <Users className="h-3 w-3" strokeWidth={2.5} />
            Team chat
          </span>
          {path && (
            <button
              onClick={() => navigate(path)}
              className="inline-flex shrink-0 items-center gap-1 text-[11px] text-muted-foreground underline hover:text-foreground"
              title="Open the sending agent's session"
            >
              <ExternalLink className="h-3 w-3" />
              View session
            </button>
          )}
        </div>
        <div className="mt-1 rounded-lg rounded-tl-sm border border-dashed border-border bg-muted/30 px-3.5 py-2 text-base leading-relaxed text-foreground [&_a]:underline [&_code]:text-sm [&_p+p]:mt-2">
          <ReactMarkdown remarkPlugins={REACT_MARKDOWN_PLUGINS}>{text}</ReactMarkdown>
        </div>
        {createdAt && (
          <span className="mt-1 flex items-center gap-1.5">
            <span className="text-[11px] text-muted-foreground">
              <MessageTime date={createdAt} />
            </span>
          </span>
        )}
      </div>
    </div>
  );
});
