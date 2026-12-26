import { readToolsLoadCall, TOOLS_LOAD_NAME } from "./tools-load-call.js";

/**
 * Tools that only read, whatever their arguments: running them again changes nothing outside the run (a search may
 * cost again, as any retried model call does).
 */
const ONLY_READ = new Set([
  "read",
  "web_search",
  "skills_search",
  "workspace_list",
  "sessions_list",
  "sessions_history",
]);

/** Workspace reads: a `confirm` token records the confirmed call in the chat, so a call carrying one has acted. */
const READ_UNLESS_CONFIRMED = new Set(["workspace_read_file", "workspace_search", "workspace_list_files"]);

/** `context_search` actions that only read; the rest change the project's search settings. */
const CONTEXT_SEARCH_READS = new Set(["search", "read", "sources", "named_sources"]);

/** A key as argument preparation folds it (`agents/tools/tool-arguments.ts`): case and separators dropped. */
function foldKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/gu, "");
}

/** Keys whose value decides whether a call only reads. */
const FOLDED_KEYS = new Set(["action", "confirm", "persistent"]);

/** What a `tools_load` with no call carries: the tools it attaches, and nothing that could run one. */
const TOOLS_LOAD_ATTACH_KEYS = new Set(["tools", "toolsets"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Pure. Whether one tool call only reads: a short fixed list, judged by its arguments where some of them write. Every
 * other tool, unknown ones included, may have changed something. A `tools_load` that carries a call is judged by the
 * call it runs; without one it only attaches tools to the run.
 */
export function toolCallOnlyReads(toolName: string, args: unknown, depth = 0): boolean {
  // The arguments are judged as sent, before they are prepared. The preparation also reads an object sent as text, and
  // folds another spelling of a key below into it: neither can be read here, so such a call counts as acting.
  if (args !== undefined && args !== null && !isRecord(args)) {
    return false;
  }
  const params = isRecord(args) ? args : {};
  if (Object.keys(params).some((key) => FOLDED_KEYS.has(foldKey(key)) && !FOLDED_KEYS.has(key))) {
    return false;
  }
  if (ONLY_READ.has(toolName)) {
    return true;
  }
  if (READ_UNLESS_CONFIRMED.has(toolName)) {
    return params.confirm === undefined;
  }
  if (toolName === "skills_load") {
    return params.persistent === undefined || params.persistent === false;
  }
  if (toolName === "context_search") {
    return (
      params.action === undefined || (typeof params.action === "string" && CONTEXT_SEARCH_READS.has(params.action))
    );
  }
  if (toolName === TOOLS_LOAD_NAME) {
    const inner = readToolsLoadCall(params);
    if (!inner) {
      // Only attaches tools; a call in a form not read here (text, another key) may still run one.
      return Object.keys(params).every((key) => TOOLS_LOAD_ATTACH_KEYS.has(key));
    }
    return depth < 2 && toolCallOnlyReads(inner.name, inner.args, depth + 1);
  }
  return false;
}
