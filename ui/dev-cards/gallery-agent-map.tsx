/**
 * The agent map gallery: the chat's helpers map (`TeamTreeModal`, opened from the map icon on the face row above the
 * composer) over a fake gateway, open on load, so a real browser can lay out and measure what jsdom cannot.
 * `ui/e2e/agent-map-viewport.spec.ts` drives it. Nothing here ships; it sits outside the app's entry graph and is
 * served by `vite` from `ui/` at `/dev-cards/gallery-agent-map.html`.
 *
 * Query parameters:
 * - `size=small`: a root and three helpers, which the dialog holds without scrolling.
 * - without it, a team of 27 sessions eight levels deep and wider than the window: the root, three managers, six
 *   workers under each, and a chain of five helpers under the middle manager's fourth worker. The open chat is the
 *   chain's second, near the middle both ways, so the map opens scrolled to it.
 *
 * The gateway answers `session_team.tree` alone; the agents are unknown to it, so each face is its agent's fallback
 * and each name its session's label.
 */
/* eslint-disable react-refresh/only-export-components -- a page entry: it renders and exports nothing */
import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import "../src/index.css";
import { TeamTreeModal } from "../src/components/chat/TeamTreeModal";
import type { GatewayClient } from "../src/gateway/client";
import { GatewayContext } from "../src/gateway/store";
import type { SessionTeamRow } from "../src/hooks/useSessionTeam";

const SMALL = new URLSearchParams(window.location.search).get("size") === "small";
const ROOT = "agent:main:chat:root";
const NOW = Date.now();

function row(key: string, agentId: string, depth: number, parentKey: string | undefined, sessionRole: string, minutes: number): SessionTeamRow {
  return {
    key,
    agentId,
    displayName: key.split(":").pop(),
    depth,
    parentKey,
    childKeys: [],
    role: depth === 0 ? "root" : "child",
    rootKey: ROOT,
    sessionRole: sessionRole || undefined,
    startedAt: NOW - minutes * 60_000,
    lastActiveAt: new Date(NOW - minutes * 60_000).toISOString(),
    messageCount: 4,
  };
}

function wideTeam(): { rows: SessionTeamRow[]; current: string } {
  const rows = [row(ROOT, "main", 0, undefined, "", 90)];
  ["research", "writing", "review"].forEach((team, m) => {
    const lead = `agent:main:subagent:${team}`;
    rows.push(row(lead, "main", 1, ROOT, "manager", 80 - m));
    for (let w = 0; w < 6; w += 1) rows.push(row(`agent:main:subagent:${team}-${w + 1}`, "main", 2, lead, "worker", 70 - m * 6 - w));
  });
  let parent = "agent:main:subagent:writing-4";
  for (let c = 1; c <= 5; c += 1) {
    const key = `agent:main:subagent:check-${c}`;
    rows.push(row(key, "main", 2 + c, parent, "worker", 40 - c));
    parent = key;
  }
  return { rows, current: "agent:main:subagent:check-2" };
}

function smallTeam(): { rows: SessionTeamRow[]; current: string } {
  const rows = [row(ROOT, "main", 0, undefined, "", 30)];
  for (let h = 1; h <= 3; h += 1) rows.push(row(`agent:main:subagent:helper-${h}`, "main", 1, ROOT, "worker", 30 - h));
  return { rows, current: "agent:main:subagent:helper-2" };
}

const TEAM = SMALL ? smallTeam() : wideTeam();

const gateway = {
  status: "connected",
  request: async (method: string) =>
    method === "session_team.tree"
      ? { type: "res", id: method, ok: true, payload: { tree: { rootKey: ROOT, rows: TEAM.rows, truncated: false } } }
      : { type: "res", id: method, ok: false, error: { code: "unavailable", message: `The gallery does not answer ${method}.` } },
} as unknown as GatewayClient;

function Page() {
  const [open, setOpen] = useState(true);
  return (
    <div className="min-h-screen bg-background p-6 text-foreground">
      <button type="button" className="rounded-md border px-3 py-1 text-sm" onClick={() => setOpen(true)}>
        Open the map
      </button>
      <TeamTreeModal team={null} currentKey={TEAM.current} open={open} onOpenChange={setOpen} />
    </div>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <GatewayContext.Provider value={gateway}>
      <MemoryRouter>
        <Page />
      </MemoryRouter>
    </GatewayContext.Provider>
  </StrictMode>,
);
