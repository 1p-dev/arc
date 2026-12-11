/**
 * Telegram / channel projection helper for `OrgChart` (T-1204 / D-1204, Slice S1).
 *
 * Pure: resolves `component.root` and `component.caption` against `data` and
 * `scope` (matching `projection.ts`'s helper signature), delegates tree reading
 * to the canon's `readOrgChart`, and emits language-neutral Markdown lines with
 * Unicode box-drawing branches (`├─ `, `└─ `, `│  `), bold root title, inline
 * badge/subtitle/note, and optional caption. Returns `[]` when empty or invalid.
 */
import { readOrgChart, type OrgChartNode } from "../../canon/a2ui-chat-catalogue.mjs";
import { readDataPath } from "../spec-fields.js";
import type { A2UIComponent } from "../types.js";

export type OrgChartScope = Record<string, unknown> | undefined;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function boundPath(value: unknown): string | undefined {
  if (!isPlainObject(value) || typeof value.componentId === "string") {
    return undefined;
  }
  return typeof value.path === "string" ? value.path : undefined;
}

function readBound(path: string, data: Record<string, unknown>, scope: OrgChartScope): unknown {
  if (path.startsWith("/")) {
    return readDataPath(data, path);
  }
  return scope ? readDataPath(scope, `/${path}`) : undefined;
}

function resolveValue(value: unknown, data: Record<string, unknown>, scope: OrgChartScope): unknown {
  const path = boundPath(value);
  return path === undefined ? value : readBound(path, data, scope);
}

function resolveText(value: unknown, data: Record<string, unknown>, scope: OrgChartScope): string | undefined {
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

/** One node formatted for Telegram's safe Markdown subset, with zero invented words. */
function formatNode(node: OrgChartNode, boldTitle: boolean): string {
  const title = boldTitle ? `**${node.title}**` : node.title;
  const head = node.badge ? `${title} (${node.badge})` : title;
  const withSub = node.subtitle ? `${head} — ${node.subtitle}` : head;
  return node.note ? `${withSub} · ${node.note}` : withSub;
}

/**
 * Project an `OrgChart` component to channel-safe Markdown lines.
 *
 * S6 integration: import `{ orgChartLines }` in `channels/projection.ts` and
 * call `if (kind === "OrgChart") return orgChartLines(component, data, scope);`
 * inside `renderComponent`.
 */
export function orgChartLines(
  component: A2UIComponent,
  data: Record<string, unknown>,
  scope?: OrgChartScope,
): string[] {
  const tree = readOrgChart(resolveValue(component.root, data, scope));
  if (!tree) {
    return [];
  }
  const lines: string[] = [formatNode(tree, true)];
  const walkChildren = (children: readonly OrgChartNode[], indent: string): void => {
    children.forEach((child, index) => {
      const last = index === children.length - 1;
      lines.push(`${indent}${last ? "└─ " : "├─ "}${formatNode(child, false)}`);
      if (child.children && child.children.length > 0) {
        walkChildren(child.children, `${indent}${last ? "   " : "│  "}`);
      }
    });
  };
  if (tree.children && tree.children.length > 0) {
    walkChildren(tree.children, "");
  }
  const caption = resolveText(component.caption, data, scope)?.trim();
  if (caption) {
    lines.push(oneLine(caption));
  }
  return lines;
}
