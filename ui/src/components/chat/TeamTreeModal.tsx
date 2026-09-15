import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { useAgentList } from "@/monitors/hooks";
import { getAgentAvatarUrl, handleAvatarError } from "@/lib/agentAvatar";
import { acpHarnessAgentLike } from "@/lib/acp-harness";
import { MemberDetail, type StripMember } from "./AgentSlider";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import type { AgentEntry } from "@/monitors/agents";
import { GatewayContext } from "@/gateway/store";
import { AVATAR_STACK_FACE_CLASS } from "@/lib/avatarStack";
import { cn } from "@/lib/utils";
import type { SessionTeam, SessionTeamRow } from "@/hooks/useSessionTeam";

/**
 * The whole team as a tree, every level, sized to the map.
 *
 * Opening the modal is the refresh: one `session_team.tree` request per open,
 * no subscription and no background refetch. Until it answers, and whenever it
 * is refused, the map is the three-level slice the strip already holds
 * (`team`), so the modal never opens empty. The same avatar design as the
 * strip, the same popup, and the open chat ringed and centred.
 *
 * The dialog is as big as the map plus its padding, capped at the viewport;
 * only a map larger than the cap scrolls, and then the view pans as the
 * pointer approaches an edge, so a wide team is reachable without a scrollbar
 * to aim at.
 */

const AVATAR_PX = 32;
export const LEVEL_GAP_PX = 96;
export const NODE_GAP_PX = 72;
/** The map's padding on every side, which the dialog's size includes. */
export const TREE_PAD_PX = 24;
/** The title row above the map, which the dialog's height includes. */
export const TREE_HEADER_PX = 40;
/** How close to an edge (px) the pointer starts panning the view. */
const EDGE_PX = 64;
/** Pan speed (px per frame) at the very edge. */
const PAN_MAX_PX = 14;

/** What `session_team.tree` answers with, inside the RPC envelope's payload. */
export type SessionTeamTree = {
  rootKey: string;
  /** Every row under the root, depth first then key. */
  rows: SessionTeamRow[];
  /** True when the limit stopped the read before the team ran out. */
  truncated: boolean;
};

function keyToPath(key: string): string {
  return `/chat/${key.replaceAll(":", "/")}`;
}

/**
 * A team row in the shape the strip's popup body already reads.
 *
 * The same component renders the hover detail on the strip, in the overflow
 * list and here, which is only possible because the team rows carry the
 * live-run fields (status, task, the two stamps) beside the catalogue columns.
 * Two row shapes would have meant two popups, and they would have drifted.
 */
function toStripMember(row: SessionTeamRow, agents: AgentEntry[], isParent: boolean): StripMember {
  const harness = acpHarnessAgentLike(row.key);
  const agent = agents.find((candidate) => candidate.id === row.agentId)
    ?? ({ id: row.agentId, isDefault: false } as AgentEntry);
  return {
    // The team row IS a group member row, so the popup body reads it directly.
    m: row,
    agent,
    name: harness ? harness.name : agent.identity?.name || agent.name || row.agentId,
    isParent,
    task: row.task,
  };
}

type Node = SessionTeamRow & { x: number; y: number };

export type TeamLayout = { nodes: Node[]; width: number; height: number };

/** The three-level slice `session_team.get` answers with, flattened root first. */
export function sliceRows(team: SessionTeam | null | undefined): SessionTeamRow[] {
  if (!team) return [];
  return [...team.leads, ...(team.current ? [team.current] : []), ...team.helpers.active];
}

/**
 * Lay rows out as a tree.
 *
 * A row's level is its own `depth`, so the levels are the team's real levels
 * whatever subset of rows arrived. Within a level, rows group under their
 * parent: each subtree owns a span as wide as its children's spans laid side
 * by side (a leaf owns `NODE_GAP_PX`), and a node sits at the middle of its
 * span, so children are centred under their parent, siblings are at least
 * `NODE_GAP_PX` apart and two subtrees never overlap. A row whose parent is
 * not on the map stands as a root of its own, beside the others; a row seen
 * twice is drawn once; a cycle is drawn as far as it is proven and no further.
 * Nodes come back in the order the rows arrived.
 */
export function layoutRows(rows: readonly SessionTeamRow[]): TeamLayout {
  const byKey = new Map<string, SessionTeamRow>();
  for (const row of rows) {
    if (!byKey.has(row.key)) byKey.set(row.key, row);
  }
  const unique = [...byKey.values()];
  if (unique.length === 0) return { nodes: [], width: 0, height: 0 };

  const children = new Map<string, SessionTeamRow[]>();
  const roots: SessionTeamRow[] = [];
  for (const row of unique) {
    const parent = row.parentKey && row.parentKey !== row.key && byKey.has(row.parentKey) ? row.parentKey : null;
    if (!parent) {
      roots.push(row);
      continue;
    }
    const siblings = children.get(parent);
    if (siblings) siblings.push(row);
    else children.set(parent, [row]);
  }

  const centre = new Map<string, number>();
  const placed = new Set<string>();
  const place = (row: SessionTeamRow, left: number): number => {
    // Already on the map means the parent chain loops back on itself.
    if (placed.has(row.key)) return 0;
    placed.add(row.key);
    let cursor = left;
    for (const child of children.get(row.key) ?? []) cursor += place(child, cursor);
    const width = Math.max(NODE_GAP_PX, cursor - left);
    centre.set(row.key, left + width / 2);
    return width;
  };
  let width = 0;
  for (const root of roots) width += place(root, width);
  // A row inside a cycle has no root above it to be placed from.
  for (const row of unique) {
    if (!placed.has(row.key)) width += place(row, width);
  }

  const depths = unique.map((row) => row.depth);
  const minDepth = Math.min(...depths);
  const maxDepth = Math.max(...depths);
  const nodes = unique.map((row) => ({
    ...row,
    x: centre.get(row.key) ?? NODE_GAP_PX / 2,
    y: (row.depth - minDepth) * LEVEL_GAP_PX + LEVEL_GAP_PX / 2,
  }));
  return { nodes, width, height: (maxDepth - minDepth + 1) * LEVEL_GAP_PX };
}

/** Lay out the three-level slice: the lead chain, the current chat, its helpers. */
export function layoutTeam(team: SessionTeam): TeamLayout {
  return layoutRows(sliceRows(team));
}

type TreeState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "ready"; rows: SessionTeamRow[]; truncated: boolean }
  /** The tree call was refused or failed; the slice stands in. */
  | { status: "fallback" };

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
  const gw = useContext(GatewayContext);
  const now = Date.now();
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const panRef = useRef({ x: 0, y: 0 });
  const [tree, setTree] = useState<TreeState>({ status: "idle" });
  // Which open the in-flight answer belongs to: an answer that arrives after
  // the modal closed, or reopened on another chat, is dropped.
  const ticketRef = useRef(0);

  // One request per open. `gw.request` resolves to the RPC envelope
  // `{ ok, payload, error }`, never to the payload (9a3894104), and rejects
  // when the socket is down or the call times out; every one of those falls
  // back to the slice rather than leaving the modal loading.
  useEffect(() => {
    ticketRef.current += 1;
    if (!open || !currentKey) {
      setTree({ status: "idle" });
      return;
    }
    const ticket = ticketRef.current;
    const settle = (next: TreeState) => {
      if (ticketRef.current === ticket) setTree(next);
    };
    setTree({ status: "loading" });
    gw.request("session_team.tree", { sessionKey: currentKey })
      .then((response) => {
        if (!response?.ok) {
          settle({ status: "fallback" });
          return;
        }
        const payload = response.payload as { tree?: Partial<SessionTeamTree> } | null | undefined;
        const rows = payload?.tree?.rows;
        if (!Array.isArray(rows) || rows.length === 0) {
          settle({ status: "fallback" });
          return;
        }
        settle({ status: "ready", rows, truncated: payload?.tree?.truncated === true });
      })
      .catch(() => settle({ status: "fallback" }));
  }, [open, currentKey, gw]);

  const slice = useMemo(() => sliceRows(team), [team]);
  const rows = tree.status === "ready" ? tree.rows : slice;
  const layout = useMemo(() => layoutRows(rows), [rows]);
  const truncated = tree.status === "ready" && tree.truncated;

  // Centre on the current chat when the map exceeds the cap, not on the
  // tree's middle: a team of forty helpers would otherwise open somewhere the
  // operator is not. Re-runs when the full tree replaces the slice.
  useLayoutEffect(() => {
    if (!open) return;
    const viewport = viewportRef.current;
    if (!viewport) return;
    const current = layout.nodes.find((node) => node.key === currentKey) ?? layout.nodes[0];
    if (!current) return;
    viewport.scrollLeft = Math.max(0, current.x + TREE_PAD_PX - viewport.clientWidth / 2);
    viewport.scrollTop = Math.max(0, current.y + TREE_PAD_PX - viewport.clientHeight / 2);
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

  // The content box is the map plus its padding and the title row; the
  // classes cap it at the viewport, and only then does the map scroll.
  const dialogWidth = layout.width + 2 * TREE_PAD_PX;
  const dialogHeight = TREE_HEADER_PX + layout.height + 2 * TREE_PAD_PX;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        data-testid="team-tree-dialog"
        className="flex max-h-[80vh] w-auto min-w-[15rem] max-w-[90vw] flex-col gap-0 p-0"
        style={{ width: dialogWidth, height: dialogHeight }}
      >
        <DialogTitle
          className="flex shrink-0 items-center gap-2 px-4 text-sm font-medium"
          style={{ height: TREE_HEADER_PX }}
        >
          Helpers
          {tree.status === "loading" ? (
            <span role="status" className="text-xs font-normal text-muted-foreground">
              Loading the team…
            </span>
          ) : null}
          {truncated ? (
            <span className="text-xs font-normal text-muted-foreground">First {rows.length} shown</span>
          ) : null}
        </DialogTitle>
        <div
          ref={viewportRef}
          data-testid="team-tree-viewport"
          onPointerMove={onPointerMove}
          onPointerLeave={() => {
            panRef.current = { x: 0, y: 0 };
          }}
          className="relative min-h-0 flex-1 overflow-auto"
          style={{ padding: TREE_PAD_PX }}
        >
          <div className="relative" style={{ width: layout.width, height: layout.height }}>
            <svg className="pointer-events-none absolute inset-0 h-full w-full" aria-hidden="true">
              {layout.nodes.map((node) => {
                const lead = layout.nodes.find((candidate) => candidate.key === node.parentKey);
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
            {layout.nodes.map((node) => {
              const isCurrent = node.key === currentKey;
              return (
                <Popover key={node.key}>
                  <PopoverTrigger asChild>
                    <button
                      type="button"
                      data-testid="team-tree-node"
                      data-current={isCurrent ? "true" : undefined}
                      aria-current={isCurrent ? "true" : undefined}
                      aria-label={node.displayName ?? node.label ?? node.key}
                      onDoubleClick={() => {
                        navigate(keyToPath(node.key));
                        onOpenChange(false);
                      }}
                      className="absolute -translate-x-1/2 -translate-y-1/2 rounded-full"
                      style={{ left: node.x, top: node.y, width: AVATAR_PX, height: AVATAR_PX }}
                    >
                      <img
                        src={getAgentAvatarUrl({ id: node.agentId })}
                        onError={handleAvatarError({ id: node.agentId })}
                        alt=""
                        className={cn(
                          AVATAR_STACK_FACE_CLASS,
                          "h-full w-full rounded-full object-cover",
                          // The open chat: a ring in the primary colour, on the
                          // face as every avatar colour override goes.
                          isCurrent && "ring-2 ring-primary ring-offset-2 ring-offset-background",
                        )}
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
              );
            })}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
