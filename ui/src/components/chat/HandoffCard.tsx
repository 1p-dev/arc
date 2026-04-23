import { ArrowRight, Bot, GitMerge } from "lucide-react";
import { useNavigate } from "react-router-dom";
import { useAgentList } from "@/monitors/hooks";

interface HandoffCardProps {
  targetAgentId: string;
  url: string;
  briefSummary: string | null;
  reason: string | null;
  isRunning: boolean;
}

export function HandoffCard({ targetAgentId, url, briefSummary, reason, isRunning }: HandoffCardProps) {
  const navigate = useNavigate();
  const agents = useAgentList();
  const agent = agents.find((a) => a.id === targetAgentId);

  const displayName =
    agent?.identity?.name || agent?.name || targetAgentId;
  const avatarUrl = agent?.identity?.avatarUrl;

  return (
    <button
      onClick={() => url && navigate(url)}
      disabled={isRunning || !url}
      className="w-full max-w-sm rounded-lg border border-border bg-card p-3 text-left
                 transition-all hover:border-primary/40 hover:shadow-sm
                 disabled:opacity-60 disabled:pointer-events-none
                 group cursor-pointer"
    >
      <div className="flex items-start gap-3">
        {/* Avatar */}
        <div className="flex-shrink-0 w-10 h-10 rounded-full bg-muted flex items-center justify-center overflow-hidden">
          {avatarUrl ? (
            <img
              src={avatarUrl}
              alt={displayName}
              className="w-full h-full object-cover"
            />
          ) : (
            <Bot className="w-5 h-5 text-muted-foreground" />
          )}
        </div>

        {/* Content */}
        <div className="flex-1 min-w-0 space-y-0.5">
          <div className="flex items-center gap-1.5">
            <span className="font-semibold text-sm text-foreground truncate">
              {displayName}
            </span>
            {reason && (
              <span className="text-xs text-muted-foreground truncate">
                -- {reason}
              </span>
            )}
          </div>
          {briefSummary && (
            <p className="text-xs text-muted-foreground line-clamp-2">
              {briefSummary}
            </p>
          )}
          <div className="flex items-center gap-1 text-xs text-primary/70 group-hover:text-primary transition-colors pt-0.5">
            {isRunning ? (
              <span className="text-muted-foreground">Creating session...</span>
            ) : (
              <>
                <span>Open conversation</span>
                <ArrowRight className="w-3 h-3" />
              </>
            )}
          </div>
        </div>
      </div>
    </button>
  );
}

interface HandoffArrivalCardProps {
  fromAgentId: string;
  briefText?: string | null;
}

export function HandoffArrivalCard({ fromAgentId, briefText }: HandoffArrivalCardProps) {
  const agents = useAgentList();
  const agent = agents.find((a) => a.id === fromAgentId);

  const displayName =
    agent?.identity?.name || agent?.name || fromAgentId;
  const avatarUrl = agent?.identity?.avatarUrl;

  return (
    <div className="w-full max-w-sm rounded-lg border border-border bg-card/50 p-3">
      <div className="flex items-center gap-3">
        <div className="flex-shrink-0 w-8 h-8 rounded-full bg-muted flex items-center justify-center overflow-hidden">
          {avatarUrl ? (
            <img src={avatarUrl} alt={displayName} className="w-full h-full object-cover" />
          ) : (
            <Bot className="w-4 h-4 text-muted-foreground" />
          )}
        </div>
        <div className="flex-1 min-w-0 space-y-0.5">
          <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <GitMerge className="w-3 h-3" />
            <span>Handed over from <strong className="text-foreground">{displayName}</strong></span>
          </div>
          {briefText && (
            <p className="text-xs text-muted-foreground line-clamp-3 ml-4.5">
              {briefText}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
