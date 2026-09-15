import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { useAgentList } from "@/monitors/hooks";
import { getAgentAvatarUrl, handleAvatarError } from "@/lib/agentAvatar";
import { acpHarnessAgentLike } from "@/lib/acp-harness";
import { MemberDetail, type StripMember } from "./AgentSlider";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import type { AgentEntry } from "@/monitors/agents";
import { AVATAR_STACK_ACTIVE_CLASS, AVATAR_STACK_FACE_CLASS } from "@/lib/avatarStack";
import { cn } from "@/lib/utils";
import type { SessionTeam, SessionTeamRow } from "@/hooks/useSessionTeam";

/**
 * The whole team as a tree of levels, wide and tall.
 *
 * Same data as the strip and the sidebar's slide-open (one hook), the same
 * avatar design, and the current chat highlighted and centred when it opens.
 * The view pans as the pointer approaches an edge, so a wide team is reachable
 * without a scrollbar to aim at.
 */

const AVATAR_PX = 32;
const LEVEL_GAP_PX = 96;
const NODE_GAP_PX = 72;
/** How close to an edge (px) the pointer starts panning the view. */
const EDGE_PX = 64;
/** Pan speed (px per frame) at the very edge. */
const PAN_MAX_PX = 14;

function keyToPath(key: string): string {
  return `/chat/${key.replaceAll(":", "/")}`;
}

/**
 * A team row in the shape the strip's popup body already reads.
 *
 * The same component renders the hover detail on the strip, in the overflow
 * list and here, which is only possible because session_team.get carries the
 * live-run fields (status, task, the two stamps) beside the catalogue columns.
 * Two row shapes would have meant two popups, and they would have drifted.
 */
function toStripMember(row: SessionTeamRow, agents: AgentEntry[], isParent: boolean): StripMember {
  const harness = acpHarnessAgentLike(row.key);
  const agent = agents.find((candidate) => candidate.id === row.agentId)
    ?? ({ id: row.agentId, isDefault: false } as AgentEntry);
  return {
    m: {
      key: row.key,
      agentId: row.agentId,
      count: row.messageCount,
      status: row.status,
      startedAt: row.startedAt,
      endedAt: row.endedAt,
    } as StripMember["m"],
    agent,
    name: harness ? harness.name : agent.identity?.name || agent.name || row.agentId,
    isParent,
    task: row.task,
  };
}

type Node = SessionTeamRow & { x: number; y: number };

/** Lay the team out by level: leads above, the current chat, helpers below. */
export function layoutTeam(team: SessionTeam): { nodes: Node[]; width: number; height: number } {
  const levels: SessionTeamRow[][] = [];
  for (const lead of team.leads) levels.push([lead]);
  if (team.current) levels.push([team.current]);
  if (team.helpers.active.length > 0) levels.push(team.helpers.active);

  const widest = Math.max(1, ...levels.map((level) => level.length));
  const width = widest * NODE_GAP_PX;
  const height = Math.max(1, levels.length) * LEVEL_GAP_PX;

  const nodes: Node[] = [];
  levels.forEach((level, levelIndex) => {
    const rowWidth = level.length * NODE_GAP_PX;
    const offset = (width - rowWidth) / 2;
    level.forEach((row, index) => {
      nodes.push({
        ...row,
        x: offset + index * NODE_GAP_PX + NODE_GAP_PX / 2,
        y: levelIndex * LEVEL_GAP_PX + LEVEL_GAP_PX / 2,
      });
    });
  });
  return { nodes, width, height };
}

export function TeamTreeModal({
  team,
  currentKey,
  open,
  onOpenChange,
}: {
  team: SessionTeam | null;
  currentKey: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const navigate = useNavigate();
  const agents = useAgentList();
  const now = Date.now();
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const panRef = useRef({ x: 0, y: 0 });
  const [layout, setLayout] = useState<{ nodes: Node[]; width: number; height: number } | null>(null);

  useEffect(() => {
    setLayout(team ? layoutTeam(team) : null);
  }, [team]);

  // Centre on the current chat when the modal opens, not on the tree's middle:
  // a team of forty helpers would otherwise open somewhere the operator is not.
  useLayoutEffect(() => {
    if (!open || !layout) return;
    const viewport = viewportRef.current;
    if (!viewport) return;
    const current = layout.nodes.find((node) => node.key === currentKey) ?? layout.nodes[0];
    if (!current) return;
    viewport.scrollLeft = Math.max(0, current.x - viewport.clientWidth / 2);
    viewport.scrollTop = Math.max(0, current.y - viewport.clientHeight / 2);
  }, [open, layout, currentKey]);

  // Edge panning. Rate is proportional to how far into the edge band the
  // pointer is, so it eases in rather than lurching at the boundary.
  useEffect(() => {
    if (!open) return;
    let frame = 0;
    const step = () => {
      const viewport = viewportRef.current;
      if (viewport && (panRef.current.x !== 0 || panRef.current.y !== 0)) {
        viewport.scrollLeft += panRef.current.x;
        viewport.scrollTop += panRef.current.y;
      }
      frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [open]);

  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const box = viewport.getBoundingClientRect();
    const near = (distance: number) =>
      distance >= EDGE_PX ? 0 : ((EDGE_PX - distance) / EDGE_PX) * PAN_MAX_PX;
    panRef.current = {
      x: near(box.right - event.clientX) - near(event.clientX - box.left),
      y: near(box.bottom - event.clientY) - near(event.clientY - box.top),
    };
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="h-[80vh] w-[90vw] max-w-[1200px] p-0">
        <DialogTitle className="px-4 pt-4 text-sm font-medium">Helpers</DialogTitle>
        <div
          ref={viewportRef}
          data-testid="team-tree-viewport"
          onPointerMove={onPointerMove}
          onPointerLeave={() => {
            panRef.current = { x: 0, y: 0 };
          }}
          className="relative h-full w-full overflow-auto p-6"
        >
          <div
            className="relative"
            style={{ width: layout?.width ?? 0, height: layout?.height ?? 0 }}
          >
            <svg className="pointer-events-none absolute inset-0 h-full w-full" aria-hidden="true">
              {(layout?.nodes ?? []).map((node) => {
                const lead = layout?.nodes.find((candidate) => candidate.key === node.leadKey);
                if (!lead) return null;
                return (
                  <line
                    key={`${lead.key}->${node.key}`}
                    x1={lead.x}
                    y1={lead.y}
                    x2={node.x}
                    y2={node.y}
                    stroke="currentColor"
                    className="text-border"
                    strokeWidth={1}
                  />
                );
              })}
            </svg>
            {(layout?.nodes ?? []).map((node) => (
              <Popover key={node.key}>
                <PopoverTrigger asChild>
                  <button
                    type="button"
                    data-testid="team-tree-node"
                    data-current={node.key === currentKey ? "true" : undefined}
                    aria-label={node.title ?? node.key}
                    onDoubleClick={() => {
                      navigate(keyToPath(node.key));
                      onOpenChange(false);
                    }}
                    className={cn(
                      "absolute -translate-x-1/2 -translate-y-1/2 rounded-full",
                      node.key === currentKey && AVATAR_STACK_ACTIVE_CLASS,
                    )}
                    style={{ left: node.x, top: node.y, width: AVATAR_PX, height: AVATAR_PX }}
                  >
                    <img
                      src={getAgentAvatarUrl(node.agentId)}
                      onError={handleAvatarError(node.agentId)}
                      alt=""
                      className={cn(AVATAR_STACK_FACE_CLASS, "h-full w-full rounded-full object-cover")}
                      draggable={false}
                    />
                  </button>
                </PopoverTrigger>
                <PopoverContent side="top" align="start" arrow className="w-auto p-1.5">
                  <button
                    type="button"
                    onClick={() => {
                      navigate(keyToPath(node.key));
                      onOpenChange(false);
                    }}
                    className="w-full rounded-lg px-1.5 text-left hover:bg-accent focus-visible:bg-accent focus-visible:outline-none"
                  >
                    <MemberDetail
                      member={toStripMember(node, agents, node.depth < (team?.current?.depth ?? 0))}
                      now={now}
                    />
                  </button>
                </PopoverContent>
              </Popover>
            ))}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
