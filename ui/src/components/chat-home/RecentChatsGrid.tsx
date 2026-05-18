import { useNavigate } from "react-router-dom";
import { MessageSquare, ChevronRight } from "lucide-react";
import { Card } from "@/components/ui/card";
import { useRecentSessions } from "@/monitors/hooks";
import { cleanTitle, sessionTitle } from "@/components/SessionRow";
import { formatAge } from "@/components/SessionRow";

export function RecentChatsGrid({
  agents,
  max = 3,
}: {
  agents: { id: string }[];
  max?: number;
}) {
  const navigate = useNavigate();
  const { sessions, loading } = useRecentSessions(agents, "", /* allAgents */ true);
  const visible = sessions.slice(0, max);

  if (loading && visible.length === 0) return null;
  if (!loading && visible.length === 0) return null;

  return (
    <div className="w-full max-w-[795px] mx-auto px-3 space-y-3">
      <div className="flex items-center justify-between">
        <h3 className="text-[15px] font-bold text-foreground">Chat history</h3>
        <button
          onClick={() => navigate("/search?scope=sessions")}
          className="inline-flex items-center gap-1 text-xs font-semibold text-brand-icon hover:text-brand-icon/80 transition-colors"
        >
          view all <ChevronRight className="w-3.5 h-3.5" />
        </button>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        {visible.map((s) => {
          const title = cleanTitle(sessionTitle(s) || "Untitled chat");
          const age = s.updatedAt ? formatAge(Date.now() - s.updatedAt) : "";
          return (
            <button
              key={s.key}
              type="button"
              onClick={() => navigate(`/chat/${s.key.replaceAll(":", "/")}`)}
              className="text-left group"
            >
              <Card className="h-[160px] p-4 flex flex-col items-start justify-between hover:border-brand-icon/40 transition-all cursor-pointer w-full">
                {/*
                 * Top: brand-icon halo with chat bubble glyph — same
                 * visual rhythm as the section headers across the app
                 * (Dashboard, Recent Jobs, etc.).
                 */}
                <span className="inline-flex w-7 h-7 rounded-full bg-brand-icon/12 items-center justify-center">
                  <MessageSquare className="w-3.5 h-3.5 text-brand-icon" strokeWidth={2.25} />
                </span>
                <div className="text-[14px] font-bold text-foreground line-clamp-2 leading-snug">
                  {title}
                </div>
                <div className="text-[11px] text-muted-foreground">
                  {age || "—"}
                </div>
              </Card>
            </button>
          );
        })}
      </div>
    </div>
  );
}

export default RecentChatsGrid;
