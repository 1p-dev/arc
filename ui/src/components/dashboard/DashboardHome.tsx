import { AgentRow } from "./AgentRow";
import { RecentMessagesList } from "./RecentMessagesList";
import { RecentJobsList } from "./RecentJobsList";

/**
 * DashboardHome — the Figma `DESKTOP - Dashboard` frame composed.
 *
 * Layout:
 *   ┌─────────────────────────────────────────────────────────┐
 *   │  AGENTS (horizontal scrollable strip of agent cards)    │
 *   ├──────────────────────────┬──────────────────────────────┤
 *   │  Recent Messages (n)     │  Recent Jobs (n)             │
 *   │  ─ stacked operator      │  ─ stacked job cards with    │
 *   │    inbox cards           │    Active/Done status pill   │
 *   └──────────────────────────┴──────────────────────────────┘
 *
 * Mounted by `Index.tsx` as the empty-home state so visiting `/`
 * shows operator-level overview rather than just an empty composer.
 *
 * Width — `max-w-[1400px]` so the dashboard fills the viewport
 * comfortably on wide screens. The earlier 1200px cap left a wide
 * empty band on the right; now the two-column messages/jobs grid
 * has room to breathe.
 */
export function DashboardHome() {
  return (
    <div className="w-full max-w-[1400px] mx-auto px-6 space-y-8 pb-8">
      <AgentRow />
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <RecentMessagesList limit={6} />
        <RecentJobsList limit={6} />
      </div>
    </div>
  );
}

export default DashboardHome;
