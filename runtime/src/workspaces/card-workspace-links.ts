import { isWorkspaceHref } from "../canon/a2ui-chat-catalogue.mjs";
import { readDataPath } from "../ui-cards/spec-fields.js";
import type { A2UIComponent, CardSpec, LocatedError } from "../ui-cards/types.js";
import {
  requireWorkspaceAccess,
  requireWorkspaceFileAccess,
  splitWorkspaceRefusal,
  type WorkspaceCallerContext,
} from "./access.js";

/**
 * Write-time workspace access checks for `workspace://` links in cards
 * (`ui_show`, `ui_update`) and operator-request cards (`questions`,
 * `operator_ask`, `operator_notify`).
 *
 * The viewer (the operator on Now, the bell, Live arc or chat) may hold cards
 * from many projects, so the project boundary belongs on the writer's side: an
 * agent may only link a workspace (and file path) that it can itself reach
 * through `requireWorkspaceAccess` / `requireWorkspaceFileAccess`. A card or
 * question that links a workspace its writer cannot reach is refused before it
 * is stored.
 */

export type ParsedCardWorkspaceLink = {
  href: string;
  workspaceId: string;
  relativePath?: string;
};

export type LocatedCardWorkspaceLink = ParsedCardWorkspaceLink & {
  /** JSON pointer into the card spec (`/components/<i>/href`) or data model (`/data/...`). */
  path: string;
};

export type WorkspaceLinkAccessResult = { ok: true } | { ok: false; code: string; message: string };

export type WorkspaceLinkAccessChecker = (
  link: ParsedCardWorkspaceLink,
  caller: WorkspaceCallerContext,
) => Promise<WorkspaceLinkAccessResult>;

function decodeSegment(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

/** Parse a validated `workspace://` href into its decoded workspace id and optional relative path. */
export function parseCardWorkspaceLink(raw: string): ParsedCardWorkspaceLink | null {
  const href = raw.trim();
  if (!isWorkspaceHref(href)) {
    return null;
  }
  const rest = href.slice("workspace://".length);
  const queryAt = rest.indexOf("?");
  const pathPart = queryAt === -1 ? rest : rest.slice(0, queryAt);
  const slashAt = pathPart.indexOf("/");
  if (slashAt === -1) {
    const workspaceId = decodeSegment(pathPart);
    return workspaceId ? { href, workspaceId } : null;
  }
  const workspaceId = decodeSegment(pathPart.slice(0, slashAt));
  if (!workspaceId) {
    return null;
  }
  const tail = pathPart.slice(slashAt + 1).replace(/\/+$/, "");
  if (!tail) {
    return { href, workspaceId };
  }
  const decodedSegments: string[] = [];
  for (const segment of tail.split("/")) {
    const decoded = decodeSegment(segment);
    if (!decoded) {
      return null;
    }
    decodedSegments.push(decoded);
  }
  return { href, workspaceId, relativePath: decodedSegments.join("/") };
}

/** Trim trailing punctuation from a bare `workspace://` URL in prose, matching `question-text.ts`. */
function trimBareWorkspaceUrl(url: string): string {
  let end = url.length;
  while (end > 0 && /[.,;:!?]/.test(url[end - 1])) {
    end -= 1;
  }
  let trimmed = url.slice(0, end);
  while (trimmed.endsWith(")") && (trimmed.match(/\(/g) ?? []).length < (trimmed.match(/\)/g) ?? []).length) {
    trimmed = trimmed.slice(0, -1);
  }
  return trimmed;
}

const MARKDOWN_WORKSPACE_LINK = /\[[^\]\n]+\]\((workspace:\/\/(?:[^()\s]|\([^()\s]*\))+)\)/gi;
const BARE_WORKSPACE_LINK = /workspace:\/\/[^\s<>"'`[\]]+/gi;

/**
 * Extract every valid `workspace://` link that `question-text.ts` would render
 * as a link from operator-question prose (`question`, `context`, `message`).
 */
export function extractWorkspaceLinksFromText(text: string): ParsedCardWorkspaceLink[] {
  if (!text || !/workspace:\/\//i.test(text)) {
    return [];
  }
  const seen = new Set<string>();
  const out: ParsedCardWorkspaceLink[] = [];
  const add = (candidate: string) => {
    const parsed = parseCardWorkspaceLink(candidate);
    if (!parsed) {
      return;
    }
    const key = `${parsed.workspaceId}\0${parsed.relativePath ?? ""}`;
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    out.push(parsed);
  };
  for (const match of text.matchAll(MARKDOWN_WORKSPACE_LINK)) {
    add(match[1]);
  }
  for (const match of text.matchAll(BARE_WORKSPACE_LINK)) {
    add(trimBareWorkspaceUrl(match[0]));
  }
  return out;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function bindingPathOf(value: unknown): string | null {
  return isPlainObject(value) && typeof value.path === "string" && value.path.length > 0 ? value.path : null;
}

function childIdsOf(component: A2UIComponent): string[] {
  const ids: string[] = [];
  if (typeof component.child === "string") {
    ids.push(component.child);
  }
  if (Array.isArray(component.children)) {
    for (const id of component.children) {
      if (typeof id === "string") {
        ids.push(id);
      }
    }
  }
  if (Array.isArray(component.tabs)) {
    for (const tab of component.tabs) {
      if (isPlainObject(tab) && typeof tab.child === "string") {
        ids.push(tab.child);
      }
    }
  }
  return ids;
}

function repeatTemplateOf(component: A2UIComponent): { componentId: string; path: string } | null {
  const children = component.children;
  if (isPlainObject(children) && typeof children.componentId === "string" && typeof children.path === "string") {
    return { componentId: children.componentId, path: children.path };
  }
  const item = component.item;
  if (isPlainObject(item) && typeof item.componentId === "string" && typeof item.path === "string") {
    return { componentId: item.componentId, path: item.path };
  }
  return null;
}

function resolvePointer(binding: string, scope: string | undefined): string | null {
  if (binding.startsWith("/")) {
    return binding;
  }
  return scope ? `${scope}/${binding}` : null;
}

/**
 * Collect every `workspace://` href on `Link` and `Card` components in a card,
 * resolving both literal strings and `{ path }` bindings (including inside
 * repeated `List` / `Grid` / `ChoiceCards` templates).
 */
export function collectCardWorkspaceLinks(spec: CardSpec, data: Record<string, unknown>): LocatedCardWorkspaceLink[] {
  const components = Array.isArray(spec.components) ? spec.components : [];
  const byId = new Map<string, { component: A2UIComponent; index: number }>();
  components.forEach((component, index) => {
    if (component && typeof component.id === "string") {
      byId.set(component.id, { component, index });
    }
  });

  const out: LocatedCardWorkspaceLink[] = [];
  const visitedComponents = new Set<string>();

  const checkHref = (component: A2UIComponent, index: number, scope: string | undefined) => {
    if (component.component === "Link" || component.component === "Card") {
      const raw = component.href;
      if (typeof raw === "string") {
        const parsed = parseCardWorkspaceLink(raw);
        if (parsed) {
          out.push({ ...parsed, path: `/components/${index}/href` });
        }
        return;
      }
      const binding = bindingPathOf(raw);
      if (!binding) {
        return;
      }
      const resolvedPath = resolvePointer(binding, scope);
      if (!resolvedPath) {
        return;
      }
      const value = readDataPath(data, resolvedPath);
      if (typeof value === "string") {
        const parsed = parseCardWorkspaceLink(value);
        if (parsed) {
          out.push({ ...parsed, path: `/data${resolvedPath}` });
        }
      }
      return;
    }
    // Text and field descriptions render Markdown links through SafeAnchor.
    for (const prop of ["text", "description"] as const) {
      const raw = component[prop];
      if (typeof raw === "string") {
        for (const parsed of extractWorkspaceLinksFromText(raw)) {
          out.push({ ...parsed, path: `/components/${index}/${prop}` });
        }
        continue;
      }
      const binding = bindingPathOf(raw);
      if (!binding) {
        continue;
      }
      const resolvedPath = resolvePointer(binding, scope);
      if (!resolvedPath) {
        continue;
      }
      const value = readDataPath(data, resolvedPath);
      if (typeof value === "string") {
        for (const parsed of extractWorkspaceLinksFromText(value)) {
          out.push({ ...parsed, path: `/data${resolvedPath}` });
        }
      }
    }
  };

  const walk = (id: string, scope: string | undefined, trail: Set<string>) => {
    const entry = byId.get(id);
    if (!entry) {
      return;
    }
    const visitKey = `${id}\0${scope ?? ""}`;
    if (trail.has(visitKey)) {
      return;
    }
    trail.add(visitKey);
    visitedComponents.add(id);
    const { component, index } = entry;
    checkHref(component, index, scope);

    const repeat = repeatTemplateOf(component);
    if (repeat) {
      const listPath = resolvePointer(repeat.path, scope);
      const items = listPath ? readDataPath(data, listPath) : undefined;
      if (Array.isArray(items) && listPath) {
        for (let i = 0; i < items.length; i += 1) {
          walk(repeat.componentId, `${listPath}/${i}`, trail);
        }
      }
    }

    for (const childId of childIdsOf(component)) {
      walk(childId, scope, trail);
    }
    trail.delete(visitKey);
  };

  if (typeof spec.root === "string" && byId.has(spec.root)) {
    walk(spec.root, undefined, new Set());
  }
  // Also scan any top-level literal or absolute-bound component not reached from root.
  components.forEach((component, index) => {
    if (!visitedComponents.has(component.id)) {
      checkHref(component, index, undefined);
    }
  });
  return out;
}

/** Check whether `caller` may access the workspace (and relative path) named by `link`. */
export async function checkWorkspaceLinkAccess(
  link: ParsedCardWorkspaceLink,
  caller: WorkspaceCallerContext,
): Promise<WorkspaceLinkAccessResult> {
  // Strip any cross-project confirm token: a card link check must never open a confirm bypass.
  const context: WorkspaceCallerContext = {
    agentId: caller.agentId,
    sessionKey: caller.sessionKey,
    sessionId: caller.sessionId,
    sandboxed: caller.sandboxed,
    projectId: caller.projectId,
    runId: caller.runId,
  };
  try {
    if (link.relativePath) {
      await requireWorkspaceFileAccess(link.workspaceId, undefined, link.relativePath, context, "use");
    } else {
      await requireWorkspaceAccess(link.workspaceId, context, "use");
    }
    return { ok: true };
  } catch (error) {
    const refusal = splitWorkspaceRefusal(error);
    return { ok: false, code: refusal.code, message: refusal.message };
  }
}

/**
 * Validate every `workspace://` link in a card (`ui_show` or `ui_update`) against
 * the calling agent's workspace access. Returns located errors for any link the
 * caller cannot reach.
 */
export async function checkCardWorkspaceLinksAccess(
  card: { spec: CardSpec; data: Record<string, unknown> },
  caller: WorkspaceCallerContext,
  checker: WorkspaceLinkAccessChecker = checkWorkspaceLinkAccess,
): Promise<LocatedError[]> {
  const links = collectCardWorkspaceLinks(card.spec, card.data);
  if (links.length === 0) {
    return [];
  }
  const results = new Map<string, WorkspaceLinkAccessResult>();
  const errors: LocatedError[] = [];
  for (const link of links) {
    const key = `${link.workspaceId}\0${link.relativePath ?? ""}`;
    let verdict = results.get(key);
    if (!verdict) {
      verdict = await checker(link, caller);
      results.set(key, verdict);
    }
    if (!verdict.ok) {
      errors.push({
        path: link.path,
        message: `workspace link cannot be opened by this agent (${verdict.message})`,
        hint: "Only link files in workspaces this agent can reach.",
      });
    }
  }
  return errors;
}

/**
 * Validate every `workspace://` link in operator-question / notification prose
 * against the calling agent's workspace access.
 */
export async function checkOperatorTextWorkspaceLinksAccess(
  texts: ReadonlyArray<string | undefined | null>,
  caller: WorkspaceCallerContext,
  checker: WorkspaceLinkAccessChecker = checkWorkspaceLinkAccess,
): Promise<WorkspaceLinkAccessResult> {
  const links: ParsedCardWorkspaceLink[] = [];
  const seen = new Set<string>();
  for (const text of texts) {
    if (typeof text !== "string" || !text) {
      continue;
    }
    for (const link of extractWorkspaceLinksFromText(text)) {
      const key = `${link.workspaceId}\0${link.relativePath ?? ""}`;
      if (!seen.has(key)) {
        seen.add(key);
        links.push(link);
      }
    }
  }
  for (const link of links) {
    const verdict = await checker(link, caller);
    if (!verdict.ok) {
      return verdict;
    }
  }
  return { ok: true };
}
