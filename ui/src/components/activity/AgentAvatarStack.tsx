import { useNavigate } from "react-router-dom";
import type { AgentEntry } from "@/monitors/agents";
import { getAgentAvatarUrl, handleAvatarError } from "@/lib/agentAvatar";

interface Props {
  agentIds: string[];
  agentMap: Map<string, AgentEntry>;
  /** Agent ids that are currently doing work — render a pulsing green dot on these avatars. */
  activeAgentIds?: Set<string>;
  /** Avatar size variant. Job cards use "lg"; flow/session cards use "md". */
  size?: "md" | "lg";
}

export default function AgentAvatarStack({ agentIds, agentMap, activeAgentIds, size = "lg" }: Props) {
  const navigate = useNavigate();
  if (agentIds.length === 0) return null;

  const dim = size === "lg" ? "w-12 h-12" : "w-9 h-9";
  const radius = size === "lg" ? "rounded-xl" : "rounded-lg";
  const overlap = size === "lg" ? "-space-x-4" : "-space-x-3";
  const text = size === "lg" ? "text-base" : "text-sm";
  const initialText = size === "lg" ? "text-xs" : "text-[10px]";

  return (
    <div className={`flex items-end ${overlap} shrink-0`}>
      {agentIds.slice(0, 5).map((id) => {
        const agent = agentMap.get(id);
        const avatarUrl = getAgentAvatarUrl(agent ?? { id });
        const isActive = activeAgentIds?.has(id) ?? false;
        return (
          <div key={id} className="relative">
            <div
              role="button"
              tabIndex={0}
              className={`${dim} ${radius} border-2 border-card bg-muted flex items-center justify-center overflow-hidden hover:ring-2 hover:ring-primary/40 hover:z-10 transition-all cursor-pointer`}
              title={agent?.name ?? id}
              onClick={(e) => { e.stopPropagation(); navigate(`/agents/${id}`); }}
              onKeyDown={(e) => { if (e.key === "Enter") { e.stopPropagation(); navigate(`/agents/${id}`); } }}
            >
              {/* Always render an illustrated face via the helper — no more bare initial squares in the avatar stack. */}
              <img src={avatarUrl} onError={handleAvatarError(agent ?? { id })} alt={agent?.name ?? id} className="w-full h-full object-cover" />
            </div>
            {isActive && (
              <span
                aria-hidden
                className="absolute -top-0.5 -right-0.5 w-3 h-3 rounded-full bg-success border-2 border-card shadow-[0_0_4px_hsl(var(--success))] animate-pulse"
              />
            )}
          </div>
        );
      })}
      {agentIds.length > 5 && (
        <div className={`${dim} ${radius} border-2 border-card bg-muted flex items-center justify-center`}>
          <span className="text-[10px] font-semibold text-muted-foreground">+{agentIds.length - 5}</span>
        </div>
      )}
    </div>
  );
}
