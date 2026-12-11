import { readFlow } from "../../canon/a2ui-chat-catalogue.mjs";
import type { FlowEdgeReading, FlowNodeReading, FlowNodeStatus } from "../../canon/a2ui-chat-catalogue.mjs";
import { readDataPath } from "../spec-fields.js";
import type { A2UIComponent } from "../types.js";

type Scope = Record<string, unknown> | undefined;

const MAX_LIST_ITEMS = 20;

/** Language-neutral status marks matching `projection.ts`'s `STEP_MARKS`, plus `–` for skipped. */
const FLOW_STATUS_MARKS: Record<FlowNodeStatus, string> = {
  done: "✓",
  active: "▸",
  todo: "○",
  error: "⚠",
  skipped: "–",
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function boundPath(value: unknown): string | undefined {
  if (!isPlainObject(value) || typeof value.componentId === "string") {
    return undefined;
  }
  return typeof value.path === "string" ? value.path : undefined;
}

function readBound(path: string, data: Record<string, unknown>, scope: Scope): unknown {
  if (path.startsWith("/")) {
    return readDataPath(data, path);
  }
  return scope ? readDataPath(scope, `/${path}`) : undefined;
}

function resolveValue(value: unknown, data: Record<string, unknown>, scope: Scope): unknown {
  const path = boundPath(value);
  return path === undefined ? value : readBound(path, data, scope);
}

function resolveText(value: unknown, data: Record<string, unknown>, scope: Scope): string | undefined {
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  const path = boundPath(value);
  if (path === undefined) {
    return undefined;
  }
  const read = readBound(path, data, scope);
  return typeof read === "string" ? read : typeof read === "number" ? String(read) : undefined;
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function nodeLine(node: FlowNodeReading): string {
  const mark = node.status ? `${FLOW_STATUS_MARKS[node.status]} ` : "";
  const head = `${mark}**${oneLine(node.label)}**`;
  return node.sublabel ? `${head} · ${oneLine(node.sublabel)}` : head;
}

/** Whether `order` forms one uninterrupted linear chain with no forks, merges, or back-edges. */
function isLinearChain(
  order: readonly string[],
  outByNode: ReadonlyMap<string, FlowEdgeReading[]>,
  inCount: ReadonlyMap<string, number>,
  edges: readonly FlowEdgeReading[],
): boolean {
  if (order.length <= 1) {
    return edges.length === 0;
  }
  if (edges.some((edge) => edge.backEdge)) {
    return false;
  }
  for (let i = 0; i < order.length; i += 1) {
    const id = order[i];
    const outs = outByNode.get(id) ?? [];
    const ins = inCount.get(id) ?? 0;
    if (i === 0 && ins !== 0) {
      return false;
    }
    if (i > 0 && ins !== 1) {
      return false;
    }
    if (i < order.length - 1) {
      if (outs.length !== 1 || outs[0].to !== order[i + 1]) {
        return false;
      }
    } else if (outs.length !== 0) {
      return false;
    }
  }
  return true;
}

/**
 * Project a `Flow` component into Telegram-safe Markdown lines using language-neutral symbols only (`✓`, `▸`, `○`,
 * `⚠`, `–`, `→`, `↩`, `·`) and canon's `readFlow` reader. Pure helper wired into `channels/projection.ts` by S6.
 */
export function flowLines(component: A2UIComponent, data: Record<string, unknown>, scope: Scope): string[] {
  const flow = readFlow({
    nodes: resolveValue(component.nodes, data, scope),
    edges: resolveValue(component.edges, data, scope),
    direction: component.direction,
  });
  if (flow.nodes.length === 0) {
    return [];
  }

  const byId = new Map(flow.nodes.map((node) => [node.id, node]));
  const outByNode = new Map<string, FlowEdgeReading[]>();
  const inCount = new Map<string, number>();
  for (const edge of flow.edges) {
    outByNode.set(edge.from, [...(outByNode.get(edge.from) ?? []), edge]);
    inCount.set(edge.to, (inCount.get(edge.to) ?? 0) + 1);
  }

  const shownOrder = flow.order.slice(0, MAX_LIST_ITEMS);
  const linear = isLinearChain(flow.order, outByNode, inCount, flow.edges);
  const lines: string[] = [];

  for (const id of shownOrder) {
    const node = byId.get(id);
    if (!node) {
      continue;
    }
    lines.push(nodeLine(node));
    const outs = outByNode.get(id) ?? [];
    if (linear) {
      const edge = outs[0];
      if (edge) {
        lines.push(edge.label ? `  → ${oneLine(edge.label)}` : "  ↓");
      }
    } else {
      for (const edge of outs) {
        const target = byId.get(edge.to);
        if (!target) {
          continue;
        }
        const arrow = edge.backEdge ? "↩" : "→";
        const targetLabel = oneLine(target.label);
        lines.push(edge.label ? `  ${arrow} ${oneLine(edge.label)}: ${targetLabel}` : `  ${arrow} ${targetLabel}`);
      }
    }
  }

  if (flow.order.length > MAX_LIST_ITEMS) {
    lines.push("…");
  }
  const caption = resolveText(component.caption, data, scope)?.trim();
  if (caption) {
    lines.push(oneLine(caption));
  }
  return lines;
}
