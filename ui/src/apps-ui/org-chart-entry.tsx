/**
 * The org chart for apps: `OrgChart` (`src/components/org-chart/`) with its `PanViewport`, built as one classic script
 * with React inside (`vite.apps-ui.config.ts`, `npm run build:apps-ui`) and served into an app's page as
 * `__ui/org-chart.js` beside `__ui/org-chart.css` (`runtime/src/apps/app-serve.ts`). It sets one global:
 *
 *   const chart = PlayerOneUI.orgChart(element, { nodes, focusId, onOpenNode, zoom: true });
 *   chart.update(nodes);   // a new tree; the chart holds it while the pointer is on it or a node has focus
 *   chart.update(nodes, { now: true });   // the same, shown at once: a change the person asked for (a group opened)
 *   chart.focus(id);       // bring that node into view, as the chart's own centring does; false for an id it does not hold
 *   chart.fit();           // fit the chart in the box, never below a legible zoom (the rest by panning); or `fit: true` on open
 *   chart.destroy();
 *
 * `element` needs a height: the chart fills it, as it fills any box. A node is plain data (`AppOrgNode`); `face` is an
 * image address (`data:` or the app's own file), where the web UI's node takes any element. The tokens are the app's
 * own `tokens.css` (the web UI's, copied), and the type is the app's: the bundle sets no colour and loads no font.
 *
 * The same global carries the readers of a question to the operator (`question-readers.ts`), `PlayerOneUI.questionText`
 * and `PlayerOneUI.questionChoices`, so Live arc's question cards format and order as the web UI's do.
 */
import { useState } from "react";
import { createRoot, type Root } from "react-dom/client";

import { OrgChart } from "@/components/org-chart/OrgChart";
import type { OrgChartNode } from "@/components/org-chart/types";
import { appQuestionChoices, appQuestionText } from "./question-readers";
import "./org-chart.css";

export type AppOrgNode = {
  id: string;
  label: string;
  sublabel?: string;
  detail?: string;
  warning?: boolean;
  /** An image address for the node's face; without one the node wears its name's first letter. */
  face?: string;
  /** "division": a division mark, not a face. "more": the group of the boxes left out, with `count` in its face. */
  kind?: "division" | "more";
  /** On a "more" node: how many boxes it stands for. */
  count?: number;
  /** A few letters on the face's corner, telling apart boxes that share one face. */
  badge?: string;
  children?: AppOrgNode[];
};

export type AppOrgChartOptions = {
  nodes: AppOrgNode[];
  /** The chart's name, for a screen reader and the full page's title. */
  title?: string;
  /** The node to open centred on; the first top-row node with anything under it when not given. */
  focusId?: string | null;
  /** A press on a node. Without it a press shows the node's popup. */
  onOpenNode?: (node: AppOrgNode) => void;
  /** Wheel zoom at the cursor, pinch, and the + and − and fit controls. Default true. */
  zoom?: boolean;
  /**
   * Fit the chart in the box when it opens, rather than life size: the whole of it, or, for a chart too big to read
   * whole, at the least legible zoom with its top in view and the rest reached by panning. Default false.
   */
  fit?: boolean;
};

export type AppOrgChart = {
  /**
   * Draws a new tree. The chart keeps the one it shows while the pointer is on it or focus is inside, then catches up;
   * with `now`, it shows it at once: for a change the person asked for, such as a press that opens a group of boxes.
   */
  update: (nodes: AppOrgNode[], options?: { now?: boolean }) => void;
  /**
   * Centres on the node, each time it is called, even for the one already centred and after the person has panned away:
   * a press on a search result in the app's own list. Returns false, and moves nothing, for an id the chart does not hold.
   */
  focus: (id: string) => boolean;
  /**
   * Fits the chart in the box as it opens (`fit`), each time it is called (an app calls it after it replaces the tree
   * with another arc's). True when there is a chart to fit; false, moving nothing, when it has
   * no nodes, does not zoom (there is no fit then) or is gone. The picture is fitted in the next frame.
   */
  fit: () => boolean;
  destroy: () => void;
};

/** A node's face from an address: the picture, and the name's first letter in its place when the picture will not load. */
function FaceImage({ src, letter }: { src: string; letter: string }) {
  const [failed, setFailed] = useState(false);
  return failed ? <>{letter}</> : <img alt="" src={src} draggable={false} onError={() => setFailed(true)} />;
}

/** The web UI's node from an app's: the face an address becomes an image, or the letter if it fails. */
function toNode(node: AppOrgNode): OrgChartNode {
  const { face, children, ...rest } = node;
  return {
    ...rest,
    ...(face ? { face: <FaceImage key={face} src={face} letter={node.label.trim().charAt(0).toUpperCase()} /> } : {}),
    ...(children ? { children: children.map(toNode) } : {}),
  };
}

/** Finds the app's own node for a press, so `onOpenNode` hands back what the app gave. */
function indexById(nodes: AppOrgNode[], into = new Map<string, AppOrgNode>()): Map<string, AppOrgNode> {
  for (const node of nodes) {
    into.set(node.id, node);
    indexById(node.children ?? [], into);
  }
  return into;
}

function orgChart(element: HTMLElement, options: AppOrgChartOptions): AppOrgChart {
  const root: Root = createRoot(element);
  let nodes = options.nodes;
  let byId = indexById(nodes);
  let live = true;
  let focusId = options.focusId;
  let focusNonce = 0;
  let fitNonce = options.fit ? 1 : 0;
  let applyNonce = 0;
  const draw = () => {
    if (!live) return;
    root.render(
      <div className="pou h-full">
        <OrgChart
          nodes={nodes.map(toNode)}
          title={options.title ?? "Organisation"}
          focusId={focusId}
          focusNonce={focusNonce}
          fitNonce={fitNonce || undefined}
          applyNonce={applyNonce || undefined}
          zoom={options.zoom ?? true}
          onOpenNode={options.onOpenNode ? (node) => {
            const own = byId.get(node.id);
            if (own) options.onOpenNode?.(own);
          } : undefined}
        />
      </div>,
    );
  };
  draw();
  return {
    update(next, updateOptions) {
      nodes = next;
      byId = indexById(next);
      if (updateOptions?.now) applyNonce += 1;
      draw();
    },
    focus(id) {
      if (!live || !byId.has(id)) return false;
      focusId = id;
      focusNonce += 1;
      draw();
      return true;
    },
    fit() {
      if (!live || byId.size === 0 || options.zoom === false) return false;
      fitNonce += 1;
      draw();
      return true;
    },
    destroy() {
      live = false;
      root.unmount();
    },
  };
}

const target = window as unknown as {
  PlayerOneUI?: { orgChart?: typeof orgChart; questionText?: typeof appQuestionText; questionChoices?: typeof appQuestionChoices };
};
target.PlayerOneUI = Object.freeze({ ...target.PlayerOneUI, orgChart, questionText: appQuestionText, questionChoices: appQuestionChoices });
