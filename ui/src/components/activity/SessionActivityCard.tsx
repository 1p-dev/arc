import { useNavigate } from "react-router-dom";
import { useMemo } from "react";
import { MessageCircle } from "lucide-react";
import type { SessionIndexRow } from "@/gateway/jobsApi";
import type { AgentEntry } from "@/monitors/agents";
import { relativeTimeShort } from "@/lib/relativeTime";
import { chatPreviewText } from "@/lib/chat-preview-text";
import AgentAvatarStack from "./AgentAvatarStack";

interface Props {
  session: SessionIndexRow;
  agentMap: Map<string, AgentEntry>;
  isActive: boolean;
}

export default function SessionActivityCard({ session, agentMap, isActive }: Props) {
  const navigate = useNavigate();
  const agent = agentMap.get(session.agentId);
  const agentName = agent?.name || session.agentId;
  const title = session.title?.trim() || chatPreviewText(session.lastText, { cardAnswers: true }).replace(/\s+/g, " ") || "(untitled session)";
  const ts = session.lastTextAt || session.updatedAt;
  const agentIds = session.agentId ? [session.agentId] : [];
  const activeAgentIds = useMemo(
    () => (isActive && session.agentId ? new Set([session.agentId]) : undefined),
    [isActive, session.agentId],
  );

  return (
    <button
      onClick={() => navigate(`/chat/agent/${encodeURIComponent(session.agentId)}/aa/${encodeURIComponent(session.sessionId)}`)}
      className="w-full text-left rounded-lg border border-border bg-card p-4 hover:bg-accent transition-colors group"
    >
      <div className="flex items-center gap-2.5 min-w-0">
        <MessageCircle className="shrink-0 w-4 h-4 text-muted-foreground" />
        <span className="text-sm font-medium text-foreground truncate flex-1">{title}</span>
        {ts && <span className="text-xs text-muted-foreground shrink-0">{relativeTimeShort(ts)} ago</span>}
      </div>
      <div className="flex gap-4 mt-1.5 ml-6">
        <div className="flex-1 min-w-0 flex items-center gap-2 text-xs text-muted-foreground">
          <span className="font-medium">{agentName}</span>
          {session.messageCount > 0 && <span>· {session.messageCount} msg{session.messageCount !== 1 ? "s" : ""}</span>}
          {session.model && <span>· {session.model}</span>}
        </div>
        {agentIds.length > 0 && (
          <div className="flex items-end shrink-0">
            <AgentAvatarStack agentIds={agentIds} agentMap={agentMap} activeAgentIds={activeAgentIds} size="md" />
          </div>
        )}
      </div>
    </button>
  );
}
