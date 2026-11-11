import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useOpenChat } from "@/hooks/useOpenChat";
import { preserveSidebarComposerFocusFrame } from "@/lib/sidebar-navigation";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { useAgentList } from "@/monitors/hooks";
import { getAgentAvatarUrl, handleAvatarError } from "@/lib/agentAvatar";
import { acpHarnessAgentLike } from "@/lib/acp-harness";
import { formatRelative } from "@/lib/automations";
import { ArrowDown } from "lucide-react";
import { OverlayScrollbar } from "@/components/OverlayScrollbar";
import { MemberDetail, summarise, type StripMember } from "./AgentSlider";
import { SessionRoleBadge, sessionRoleWord } from "./SessionPlace";
import { rememberSessions } from "@/hooks/useKnownSession";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import type { AgentEntry } from "@/monitors/agents";
import { GatewayContext } from "@/gateway/store";
import { AVATAR_STACK_ACTIVE_CLASS, AVATAR_STACK_BUTTON_CLASS, AVATAR_STACK_FACE_CLASS } from "@/lib/avatarStack";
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

/** A node's face: half again the strip's 32 px, so faces read on a wide map
 *  (operator, 2026-09-15). */
export const AVATAR_PX = 48;
/** The face's resting shadow on the map, deeper than the strip's so the faces
 *  sit off the board grid behind them (operator, 2026-09-15). */
const MAP_FACE_SHADOW_CLASS = "shadow-[0_8px_18px_-4px_rgba(13,13,18,0.45)]";
export const LEVEL_GAP_PX = 96;
export const NODE_GAP_PX = 72;
/** The map's padding on every side, which the dialog's size includes. */
export const TREE_PAD_PX = 24;
/** The title row above the map, which the dialog's height includes. */
export const TREE_HEADER_PX = 40;
/** Headroom above the top row for the "You are here" pill and its arrow,
 *  which the map's top padding and the dialog's height include (operator,
 *  2026-09-16: the pill sat on the title of a small team). */
export const TREE_MARKER_PX = 30;
/** The shared dialog draws a 1 px border on every side and its width and
 *  height are border-box, so the map's viewport was 2 px shorter each way
 *  than the tree it holds and every map scrolled by that much (operator,
 *  2026-09-16). The dialog's size counts the border. */
export const TREE_DIALOG_BORDER_PX = 2;
/** A scroll range smaller than this is not worth moving: the map barely
 *  overflows, and panning or centring it would only jitter the edges
 *  (operator, 2026-09-15). */
const MIN_SCROLL_RANGE_PX = 20;
/** The board grid's cell size. */
const BOARD_CELL_PX = 24;
const BOARD_GRID = `url("data:image/svg+xml,${encodeURIComponent(
  `<svg xmlns='http://www.w3.org/2000/svg' width='${24}' height='${24}'><path d='M24 0H0V24' fill='none' stroke='rgba(128,128,150,0.28)' stroke-width='1' stroke-dasharray='3 3'/></svg>`,
)}")`;

/** What `session_team.tree` answers with, inside the RPC envelope's payload. */
export type SessionTeamTree = {
  rootKey: string;
  /** Every row under the root, depth first then key. */
  rows: SessionTeamRow[];
  /** True when the limit stopped the read before the team ran out. */
  truncated: boolean;
};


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
    // The team row IS a group member row, so the popup body reads it directly,
    // and its lines come from the SAME `summarise` the strip uses: the chat's
    // own title, then its description, then the task.
    m: row,
    agent,
    name: harness ? harness.name : agent.name || row.agentId,
    isParent,
    // The same lines as the strip's tooltip and its "+N" list.
    ...summarise(row, isParent),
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
  // The top row's faces start at the top edge and the bottom row's end at
  // the bottom edge: a level's gap sits between rows, not above the first or
  // below the last. Half a gap each end put 48 px of nothing above and below
  // the tree, and a six-level team then scrolled by a few pixels on a laptop
  // window that could have held it (operator, 2026-09-16).
  const nodes = unique.map((row) => ({
    ...row,
    x: centre.get(row.key) ?? NODE_GAP_PX / 2,
    y: (row.depth - minDepth) * LEVEL_GAP_PX + AVATAR_PX / 2,
  }));
  return { nodes, width, height: (maxDepth - minDepth) * LEVEL_GAP_PX + AVATAR_PX };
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
  const openChat = useOpenChat();
  const agents = useAgentList();
  const gw = useContext(GatewayContext);
  const now = Date.now();
  const viewportRef = useRef<HTMLDivElement | null>(null);
  // The viewport as state too: the dialog's content lives in a portal that
  // mounts a commit after the dialog opens, so an effect keyed on `visible`
  // alone ran before the viewport existed and never centred the map
  // (operator, 2026-09-15: "you are here" must be in view on open).
  const [viewport, setViewport] = useState<HTMLDivElement | null>(null);
  const setViewportRef = useCallback((node: HTMLDivElement | null) => {
    viewportRef.current = node;
    setViewport(node);
  }, []);
  const [tree, setTree] = useState<TreeState>({ status: "idle" });
  // How far the title bar has dragged the dialog from its centred place
  // (operator, 2026-09-15: the panel should be able to move). Applied as a
  // margin, not a transform: the dialog's own transform centres it and
  // animates it open, and an inline transform would replace both.
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  // True while the dialog is popping in: the map neither scrolls nor pans
  // until the pop has settled, so the appearance never moves the scroll
  // under the pointer (operator, 2026-09-15). Cleared by the dialog's own
  // animation end, with a timer as the fallback for a skipped animation.
  const [settling, setSettling] = useState(false);
  const dragRef = useRef<{ pointerId: number; startX: number; startY: number; fromX: number; fromY: number } | null>(null);
  // Which open the in-flight answer belongs to: an answer that arrives after
  // the modal closed, or reopened on another chat, is dropped.
  const ticketRef = useRef(0);

  // The drag offset resets per open, never on a refresh.
  useEffect(() => {
    setOffset({ x: 0, y: 0 });
  }, [open, currentKey]);

  // One request per open, and one more each time the strip's team changes
  // while the map is open (operator, 2026-09-16: the map must react to
  // events). `team` is the strip's query: already scoped to this chat's
  // team and throttled to 1.5 s, and referentially stable while nothing
  // changed, so this adds no subscription and no request the strip did not
  // already make. A refresh is silent: the rows swap in place, the dialog
  // neither closes nor pops again. `gw.request` resolves to the RPC
  // envelope `{ ok, payload, error }`, never to the payload (9a3894104), and
  // rejects when the socket is down; on the first open that falls back to
  // the slice, on a refresh the map keeps what it shows.
  const treeRef = useRef<TreeState>(tree);
  treeRef.current = tree;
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
    const showing = treeRef.current.status === "ready" || treeRef.current.status === "fallback";
    if (!showing) setTree({ status: "loading" });
    const keep = () => {
      if (!showing) settle({ status: "fallback" });
    };
    gw.request("session_team.tree", { sessionKey: currentKey })
      .then((response) => {
        if (!response?.ok) {
          keep();
          return;
        }
        const payload = response.payload as { tree?: Partial<SessionTeamTree> } | null | undefined;
        const rows = payload?.tree?.rows;
        if (!Array.isArray(rows) || rows.length === 0) {
          keep();
          return;
        }
        // The whole tree's rows also say who each session is to the team-chat cards.
        rememberSessions(gw, rows);
        settle({ status: "ready", rows, truncated: payload?.tree?.truncated === true });
      })
      .catch(keep);
  }, [open, currentKey, gw, team]);

  // The dialog shows once the tree has answered (or been refused), never at
  // the slice's size first: a dialog sized to three levels that grew to the
  // whole tree a moment later read as the panel changing size and its scroll
  // moving, not as a pop (operator, 2026-09-15). The tree is one indexed
  // query, so the wait is short.
  const visible = open && tree.status !== "idle" && tree.status !== "loading";
  useEffect(() => {
    if (!visible) {
      setSettling(false);
      return;
    }
    setSettling(true);
    const settled = setTimeout(() => setSettling(false), 400);
    return () => clearTimeout(settled);
  }, [visible]);

  const slice = useMemo(() => sliceRows(team), [team]);
  const rows = tree.status === "ready" ? tree.rows : slice;
  const layout = useMemo(() => layoutRows(rows), [rows]);
  // The open chat's lead chain, root-wards: the only rows that are its
  // "parent chat". Depth alone is not it -- a sibling's subtree is shallower
  // too, and every node on the map was badged a parent for that.
  const leadKeys = useMemo(() => {
    const byKey = new Map(rows.map((row) => [row.key, row] as const));
    const keys = new Set<string>();
    let key = byKey.get(currentKey)?.parentKey ?? null;
    while (key && !keys.has(key)) {
      keys.add(key);
      key = byKey.get(key)?.parentKey ?? null;
    }
    return keys;
  }, [rows, currentKey]);
  const currentNode = layout.nodes.find((node) => node.key === currentKey) ?? null;
  // Room for the "You are here" pill above the tree only when the open chat
  // sits on the top row; lower down the pill lives in the gap between rows.
  const markerTop = currentNode && currentNode.y === AVATAR_PX / 2 ? TREE_MARKER_PX : 0;
  // The title's basic facts (operator, 2026-09-16): how many agents, and the
  // earliest and latest to start, by the run's start stamp or, failing that,
  // the last activity.
  const facts = useMemo(() => {
    const stamped = rows
      .map((row) => ({
        row,
        at: typeof row.startedAt === "number" ? row.startedAt : row.lastActiveAt ? Date.parse(row.lastActiveAt) : Number.NaN,
      }))
      .filter((entry) => Number.isFinite(entry.at));
    if (stamped.length === 0) return { count: rows.length, earliest: null, latest: null };
    const earliest = stamped.reduce((a, b) => (b.at < a.at ? b : a));
    const latest = stamped.reduce((a, b) => (b.at > a.at ? b : a));
    const name = (row: SessionTeamRow) => toStripMember(row, agents, false).name;
    return {
      count: rows.length,
      earliest: { name: name(earliest.row), at: earliest.at },
      latest: { name: name(latest.row), at: latest.at },
    };
  }, [rows, agents]);
  const truncated = tree.status === "ready" && tree.truncated;

  // Centre on the current chat when the map exceeds the cap, not on the
  // tree's middle: a team of forty helpers would otherwise open somewhere the
  // operator is not. Re-runs when the full tree replaces the slice.
  // Centred on the open chat both ways, where the axis has room (operator,
  // 2026-09-15: centred horizontally and vertically, if the axis permits).
  // Once per open: a refresh must not move the view under the pointer.
  const centredRef = useRef(false);
  useLayoutEffect(() => {
    if (!visible) {
      centredRef.current = false;
      return;
    }
    if (!viewport || centredRef.current) return;
    centredRef.current = true;
    const current = layout.nodes.find((node) => node.key === currentKey) ?? layout.nodes[0];
    if (!current) return;
    if (viewport.scrollWidth - viewport.clientWidth >= MIN_SCROLL_RANGE_PX) {
      viewport.scrollLeft = Math.max(0, current.x + TREE_PAD_PX - viewport.clientWidth / 2);
    }
    if (viewport.scrollHeight - viewport.clientHeight >= MIN_SCROLL_RANGE_PX) {
      viewport.scrollTop = Math.max(0, current.y + TREE_PAD_PX + markerTop - viewport.clientHeight / 2);
    }
  }, [visible, viewport, layout, currentKey, markerTop]);


  // Grab to scroll (operator, 2026-09-16): a press on the board itself, not
  // on a face, drags the map under the pointer. The dialog's own drag lives
  // on the title bar.
  const grabRef = useRef<{ pointerId: number; startX: number; startY: number; left: number; top: number } | null>(null);
  const [grabbing, setGrabbing] = useState(false);
  const onViewportPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    if ((event.target as Element).closest("button, a")) return;
    const viewport = viewportRef.current;
    if (!viewport) return;
    grabRef.current = { pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, left: viewport.scrollLeft, top: viewport.scrollTop };
    viewport.setPointerCapture(event.pointerId);
    setGrabbing(true);
  };
  const endGrab = () => {
    grabRef.current = null;
    setGrabbing(false);
  };
  const onViewportPointerUp = (event: React.PointerEvent<HTMLDivElement>) => {
    const grab = grabRef.current;
    if (!grab || grab.pointerId !== event.pointerId) return;
    endGrab();
  };
  // A grab lets go on ANY pointer-up, a cancelled pointer, lost capture or
  // the window losing focus, not only on the one delivered to the captured
  // board: a release the board never saw (over a face's tooltip, over the
  // dialog's own title row, outside the window) left the map stuck to the
  // pointer until the next click (operator, 2026-09-16).
  useEffect(() => {
    if (!grabbing) return;
    const release = () => {
      grabRef.current = null;
      setGrabbing(false);
    };
    window.addEventListener("pointerup", release, true);
    window.addEventListener("pointercancel", release, true);
    window.addEventListener("blur", release);
    return () => {
      window.removeEventListener("pointerup", release, true);
      window.removeEventListener("pointercancel", release, true);
      window.removeEventListener("blur", release);
    };
  }, [grabbing]);

  // The board moves only under a grab (operator, 2026-09-16: the drag
  // supersedes the old edge panning) or the wheel.
  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const viewport = viewportRef.current;
    const grab = grabRef.current;
    if (!viewport || !grab || grab.pointerId !== event.pointerId) return;
    // A move with no button down is a release this window never saw: past
    // the browser edge, or out of the Sidekick panel into the extension's own
    // chrome, the pointer-up went to another window and no up, cancel or
    // blur reached us (operator, 2026-09-16: the drag stuck to the pointer).
    if (event.buttons === 0) {
      endGrab();
      return;
    }
    viewport.scrollLeft = grab.left - (event.clientX - grab.startX);
    viewport.scrollTop = grab.top - (event.clientY - grab.startY);
  };

  const onTitlePointerDown = (event: React.PointerEvent<HTMLElement>) => {
    if (event.button !== 0) return;
    dragRef.current = { pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, fromX: offset.x, fromY: offset.y };
    event.currentTarget.setPointerCapture(event.pointerId);
    // The same rule as the board's grab: the dialog lets go on any release.
    const end = () => {
      dragRef.current = null;
      endTitleDragRef.current = null;
      window.removeEventListener("pointerup", end, true);
      window.removeEventListener("pointercancel", end, true);
      window.removeEventListener("blur", end);
    };
    endTitleDragRef.current = end;
    window.addEventListener("pointerup", end, true);
    window.addEventListener("pointercancel", end, true);
    window.addEventListener("blur", end);
  };
  const endTitleDragRef = useRef<(() => void) | null>(null);
  const onTitlePointerMove = (event: React.PointerEvent<HTMLElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    // As on the board: no button down means the release happened elsewhere.
    if (event.buttons === 0) {
      endTitleDragRef.current?.();
      return;
    }
    setOffset({ x: drag.fromX + event.clientX - drag.startX, y: drag.fromY + event.clientY - drag.startY });
  };
  const onTitlePointerUp = (event: React.PointerEvent<HTMLElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    endTitleDragRef.current?.();
    dragRef.current = null;
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  // The content box is the map plus its padding and the title row; the
  // classes cap it at the viewport, and only then does the map scroll.
  const dialogWidth = layout.width + 2 * TREE_PAD_PX + TREE_DIALOG_BORDER_PX;
  const dialogHeight = TREE_HEADER_PX + markerTop + layout.height + 2 * TREE_PAD_PX + TREE_DIALOG_BORDER_PX;

  return (
    <Dialog open={visible} onOpenChange={onOpenChange}>
      <DialogContent
        data-testid="team-tree-dialog"
        // animate-none drops the shared dialog's slide; `team-tree-pop`
        // (index.css) pops it in from blurred, in place.
        // A floor wide enough for the title on one line and its facts beside
        // it: a three-node team got a 15 rem dialog whose title wrapped four
        // deep (operator, 2026-09-16: a minimum size for the modal).
        // The ceiling is the window less a margin, not four fifths of it: a
        // five-level tree wants 600 px and an 80vh cap on a 740 px window cut
        // it 8 px short, so a map that fit on screen scrolled by a few pixels
        // (operator, 2026-09-16).
        // The title row is the dialog's whole description; Radix warns
        // without an explicit opt-out (console noise on every open).
        aria-describedby={undefined}
        className="team-tree-pop flex max-h-[calc(100vh-2rem)] w-auto min-w-[32rem] max-w-[90vw] flex-col gap-0 p-0 data-[state=open]:animate-none data-[state=closed]:animate-none"
        style={{ width: dialogWidth, height: dialogHeight, marginLeft: offset.x, marginTop: offset.y }}
        onAnimationEnd={(event) => {
          if (event.target === event.currentTarget) setSettling(false);
        }}
      >
        <DialogTitle
          data-testid="team-tree-title"
          // The row is the drag handle and carries only the facts, centred
          // (operator, 2026-09-16: no heading, just the details). The
          // dialog's accessible name stays for screen readers.
          className="flex shrink-0 cursor-move touch-none select-none items-center justify-center gap-3 whitespace-nowrap px-12 text-sm font-medium"
          style={{ height: TREE_HEADER_PX }}
          onPointerDown={onTitlePointerDown}
          onPointerMove={onTitlePointerMove}
          onPointerUp={onTitlePointerUp}
          onPointerCancel={onTitlePointerUp}
          onLostPointerCapture={onTitlePointerUp}
        >
          <span className="sr-only">Helpers participating in this session</span>
          <span data-testid="team-tree-facts" className="min-w-0 truncate text-xs font-normal text-muted-foreground">
            {facts.count} agent{facts.count === 1 ? "" : "s"}
            {facts.earliest ? ` · first ${facts.earliest.name} ${formatRelative(facts.earliest.at, now)}` : ""}
            {facts.latest ? ` · latest ${facts.latest.name} ${formatRelative(facts.latest.at, now)}` : ""}
          </span>
          {tree.status === "loading" ? (
            <span role="status" className="text-xs font-normal text-muted-foreground">
              Loading the team…
            </span>
          ) : null}
          {truncated ? (
            <span className="text-xs font-normal text-muted-foreground">First {rows.length} shown</span>
          ) : null}
        </DialogTitle>
        {/* The map's scrollbars are overlays that fade in while it scrolls
            and out after, taking no space (operator, 2026-09-15), one per
            axis; the native ones are hidden (scrollbar-none). */}
        <div className="relative min-h-0 flex-1">
        <div
          ref={setViewportRef}
          data-testid="team-tree-viewport"
          onPointerDown={onViewportPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onViewportPointerUp}
          onPointerCancel={onViewportPointerUp}
          onLostPointerCapture={onViewportPointerUp}
          // A light dashed grid behind the map, a work board (operator,
          // 2026-09-15). One SVG tile, the top and left edge of each cell
          // dashed; the colour is fixed at low alpha so it reads on both
          // themes, since a data URI cannot take currentColor.
          // scrollbar-none: the map has no scrollbars to draw (operator,
          // 2026-09-15); the wheel, a trackpad and a grab move it.
          className={cn(
            "scrollbar-none relative h-full w-full touch-none select-none",
            settling ? "overflow-hidden" : "overflow-auto",
            grabbing ? "cursor-grabbing" : "cursor-grab",
          )}
          style={{
            padding: TREE_PAD_PX,
            paddingTop: TREE_PAD_PX + markerTop,
            backgroundImage: BOARD_GRID,
            backgroundSize: `${BOARD_CELL_PX}px ${BOARD_CELL_PX}px`,
          }}
        >
          {/* Centred when the map is wider than the tree (the dialog has a
              floor of 32 rem); a wider tree scrolls from its left edge. */}
          <div className="relative mx-auto" style={{ width: layout.width, height: layout.height }}>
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
            {currentNode ? (
              // "You are here": a pill and an arrow over the open chat's face
              // (operator, 2026-09-15), above the ring so the eye finds it in
              // a wide team.
              <div
                data-testid="team-tree-you-are-here"
                aria-hidden="true"
                className="pointer-events-none absolute z-10 flex -translate-x-1/2 -translate-y-full flex-col items-center"
                style={{ left: currentNode.x, top: currentNode.y - AVATAR_PX / 2 - 4 }}
              >
                <span className="whitespace-nowrap rounded-full bg-primary px-2 py-0.5 text-[10px] font-semibold uppercase leading-4 tracking-wide text-primary-foreground shadow">
                  {/* Non-breaking spaces: the pill is absolutely placed with no
                      width of its own, so plain spaces let it wrap into three
                      words stacked (operator, 2026-09-16). */}
                  {"You\u00a0are\u00a0here"}
                </span>
                <ArrowDown className="-mt-0.5 h-3.5 w-3.5 text-primary" strokeWidth={3} />
              </div>
            ) : null}
            {/* The popup shows on hover, as on the strip, and a click opens
                the chat (operator, 2026-09-15). disableHoverableContent for
                the same reason as the strip: the popup is read-only and the
                grace area would refuse the neighbours' hover. */}
            <TooltipProvider delayDuration={150} disableHoverableContent>
            {layout.nodes.map((node) => {
              const isCurrent = node.key === currentKey;
              // Resolved from the agent list, so an uploaded identity avatar
              // (main's, say) is the face here as it is on the strip; an id
              // alone only ever reached the fallback.
              const member = toStripMember(node, agents, leadKeys.has(node.key));
              // The strip's rotating ring for a running helper (operator,
              // 2026-09-16), as of the open: the map is one fetch per open.
              const running = node.status === "running";
              return (
                <Tooltip key={node.key}>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      data-testid="team-tree-node"
                      data-current={isCurrent ? "true" : undefined}
                      aria-current={isCurrent ? "true" : undefined}
                      aria-label={[node.displayName ?? node.label ?? node.key, sessionRoleWord(node)]
                        .filter(Boolean)
                        .join(", ")}
                      onPointerDown={(event) => preserveSidebarComposerFocusFrame(event.currentTarget.ownerDocument)}
                      onClick={() => {
                        // The open chat's own face closes the map and goes
                        // nowhere: a navigation onto the chat already shown
                        // hid the transcript and had no route change to
                        // bring it back (operator, 2026-09-16).
                        if (node.key !== currentKey) openChat(node.key);
                        onOpenChange(false);
                      }}
                      // The strip's face, exactly (operator, 2026-09-15: the
                      // icons we already have): the anchor, the framed face
                      // and the image inside it, only placed absolutely.
                      className={cn(AVATAR_STACK_BUTTON_CLASS, "absolute -translate-x-1/2 -translate-y-1/2")}
                      style={{ left: node.x, top: node.y, width: AVATAR_PX, height: AVATAR_PX }}
                    >
                      <span
                        className={cn(
                          AVATAR_STACK_FACE_CLASS,
                          MAP_FACE_SHADOW_CLASS,
                          running && AVATAR_STACK_ACTIVE_CLASS,
                          // The open chat: a ring in the primary colour.
                          isCurrent && "ring-2 ring-primary ring-offset-2 ring-offset-background",
                        )}
                      >
                        <img
                          src={getAgentAvatarUrl(member.agent)}
                          onError={handleAvatarError(member.agent)}
                          alt=""
                          className="h-full w-full rounded-full object-cover"
                          draggable={false}
                        />
                        {running && (
                          <>
                            <span aria-hidden className="avatar-activity-ring" />
                            <span className="sr-only">, working</span>
                          </>
                        )}
                      </span>
                      {/* The role on the face's bottom edge (operator, 2026-11-11:
                          every face is the same agent, so say main, manager or worker).
                          Centred by layout, never a transform, which blurs small text. */}
                      {sessionRoleWord(node) && (
                        <span className="pointer-events-none absolute inset-x-0 top-full z-10 -mt-2 flex justify-center">
                          <SessionRoleBadge session={node} className="bg-card" />
                        </span>
                      )}
                    </button>
                  </TooltipTrigger>
                  <TooltipContent side="top" arrow className="p-3">
                    <MemberDetail member={member} now={now} />
                  </TooltipContent>
                </Tooltip>
              );
            })}
            </TooltipProvider>
          </div>
        </div>
        <OverlayScrollbar scrollRef={viewportRef} axis="y" />
        <OverlayScrollbar scrollRef={viewportRef} axis="x" />
        </div>
      </DialogContent>
    </Dialog>
  );
}
