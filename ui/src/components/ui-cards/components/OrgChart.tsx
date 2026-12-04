/**
 * OrgChart (T-1204 / D-1204): a top-down hierarchy tree with crisp right-angled
 * CSS elbow connectors in Player One's `--uc-*` card design.
 *
 * The canon's `readOrgChart` is the one reading, shared with the channel
 * projection. Every node it is given is drawn; the canon validator holds the
 * caps (4 levels, 30 nodes, 12 children per parent), nothing cuts here.
 *
 * Responsive layout (measured via ResizeObserver + flushSync, matching Table):
 * - When the top-down tree fits the container width, it sits centred with no
 *   horizontal scroll (`data-layout="tree"`).
 * - When a wide tree overflows on desktop (`>= 460px`), it stays a top-down
 *   tree inside a quiet horizontal scroll frame with dynamic edge fades
 *   (`data-fade-left` / `data-fade-right`).
 * - When it overflows a narrow chat pane or phone (`< 460px`), it switches
 *   automatically to a full-width indented elbow outline (`data-layout="outline"`),
 *   so text stays readable with zero horizontal page scroll.
 *
 * The visual diagram is decorative to a screen reader (`aria-hidden="true"`):
 * a visually hidden `.uc-sr` ARIA tree carries the exact hierarchy with each
 * node's title, badge, subtitle and footer note, followed by the caption.
 */
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { readOrgChart, type OrgChartNode } from "../host/canon";
import { weightStyle, type ComponentProps } from "./types";

export interface OrgChartProps {
  /** The hierarchy root, resolved by the host when bound: `{ title, subtitle?, note?, badge?, tone?, children? }`. */
  root: unknown;
  /** Optional source or scope line drawn beneath the diagram. */
  caption?: string;
}

/** Width below which an overflowing tree switches to the vertical indented elbow outline. */
const OUTLINE_BREAKPOINT = 460;

/** One node's accessible text for the screen-reader tree outline. */
function srNodeText(node: OrgChartNode): string {
  const head = node.badge ? `${node.title} (${node.badge})` : node.title;
  const withSub = node.subtitle ? `${head} — ${node.subtitle}` : head;
  return node.note ? `${withSub} · ${node.note}` : withSub;
}

function VisualBranch({ node, isRoot }: { node: OrgChartNode; isRoot?: boolean }) {
  const tone = node.tone ?? (isRoot ? "brand" : undefined);
  const accent = tone && tone !== "neutral" ? tone : undefined;
  const children = node.children ?? [];
  return (
    <li className="uc-org-branch">
      <div className="uc-org-node" data-root={isRoot ? "" : undefined} data-tone={accent}>
        <div className="uc-org-head">
          <span className="uc-org-title">{node.title}</span>
          {node.badge ? (
            <span className="uc-org-badge" data-tone={accent}>
              {node.badge}
            </span>
          ) : null}
        </div>
        {node.subtitle ? <div className="uc-org-sub">{node.subtitle}</div> : null}
        {node.note ? <div className="uc-org-note">{node.note}</div> : null}
      </div>
      {children.length > 0 ? (
        <ul className="uc-org-children">
          {children.map((child, index) => (
            <VisualBranch key={`${index}:${child.title}`} node={child} />
          ))}
        </ul>
      ) : null}
    </li>
  );
}

function SrBranch({ node }: { node: OrgChartNode }) {
  const children = node.children ?? [];
  return (
    <li role="treeitem" aria-expanded={children.length > 0 ? true : undefined}>
      <span>{srNodeText(node)}</span>
      {children.length > 0 ? (
        <ul role="group">
          {children.map((child, index) => (
            <SrBranch key={`${index}:${child.title}`} node={child} />
          ))}
        </ul>
      ) : null}
    </li>
  );
}

export default function OrgChart({ root, caption, accessibility, weight }: ComponentProps<OrgChartProps>) {
  const tree = readOrgChart(root);
  const content = tree ? JSON.stringify(tree) : "";
  const wrap = useRef<HTMLElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const rootList = useRef<HTMLUListElement>(null);
  // The tree's natural width when it last overflowed: the room needed before returning to top-down mode on narrow panes.
  const need = useRef(0);
  // Outline for this content only: new tree data is measured as top-down first.
  const [outlineFor, setOutlineFor] = useState<string | null>(null);
  const [fade, setFade] = useState<{ left: boolean; right: boolean }>({ left: false, right: false });
  const outline = outlineFor === content;

  const updateFades = useCallback(() => {
    const el = scroller.current;
    if (!el) return;
    const max = el.scrollWidth - el.clientWidth;
    const left = max > 1 && el.scrollLeft > 2;
    const right = max > 1 && el.scrollLeft < max - 2;
    setFade((prev) => (prev.left === left && prev.right === right ? prev : { left, right }));
  }, []);

  useLayoutEffect(() => {
    const box = wrap.current;
    const el = rootList.current;
    if (!box || !el || !content) return;
    const measure = (sync: boolean) => {
      const room = box.clientWidth;
      if (room <= 0) return;
      const set = (next: string | null) => (sync ? flushSync(() => setOutlineFor(next)) : setOutlineFor(next));
      if (box.getAttribute("data-layout") !== "outline") {
        const natural = el.scrollWidth;
        if (natural > room + 0.5) {
          need.current = natural;
          if (room < OUTLINE_BREAKPOINT) {
            set(content);
            return;
          }
        }
        updateFades();
      } else if (room >= OUTLINE_BREAKPOINT || room >= need.current) {
        set(null);
      }
    };
    measure(false);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => measure(true));
    observer.observe(box);
    return () => observer.disconnect();
  }, [content, outline, updateFades]);

  if (!tree) return null;
  const text = typeof caption === "string" ? caption.trim() : "";

  return (
    <figure
      ref={wrap}
      className="uc-org"
      data-view="OrgChart"
      data-layout={outline ? "outline" : "tree"}
      data-fade-left={!outline && fade.left ? "" : undefined}
      data-fade-right={!outline && fade.right ? "" : undefined}
      aria-label={accessibility?.label}
      title={accessibility?.description}
      style={weightStyle(weight)}
    >
      <div ref={scroller} className="uc-org-scroll" aria-hidden="true" onScroll={updateFades}>
        <ul ref={rootList} className="uc-org-root">
          <VisualBranch node={tree} isRoot />
        </ul>
      </div>
      <ul className="uc-sr" role="tree" aria-label={accessibility?.label ?? tree.title}>
        <SrBranch node={tree} />
      </ul>
      {text ? <figcaption className="uc-org-caption">{text}</figcaption> : null}
    </figure>
  );
}
