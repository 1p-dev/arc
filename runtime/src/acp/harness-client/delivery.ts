/**
 * How a session's own settings reach its harness, as its definition says (`canon/harnesses/`). Pure.
 *
 * A session carries its working folder, extra folders, hand-over, read-only flag, environment (its endpoint key,
 * model variables, key-file paths) and MCP servers. Where its adapter process is shared (Claude Code), every one of
 * them travels in `session/new` (or the load or resume that reopens it), so sibling sessions in that process never see
 * each other's: the environment in the `_meta` field the adapter hands each session's own CLI. Where the harness reads
 * them once per process (Codex, Kimi Code, OpenCode, Pi), the session gets an adapter process of its own and they go
 * into that process's environment, the hand-over through the config variable its adapter reads (Codex's
 * `CODEX_CONFIG`). A harness whose definition gives no per-session way for the environment always has its own process.
 */

import type { HarnessDefinition, HarnessSettingDelivery } from "../../canon/harnesses/index.js";
import type { AcpRuntimeMcpServer } from "../runtime/types.js";

/** An MCP server in ACP's shape (`McpServerStdio`), as `session/new` takes it. */
export type AcpStdioMcpServer = {
  name: string;
  command: string;
  args: string[];
  env: Array<{ name: string; value: string }>;
};

export type HarnessSessionFacts = {
  cwd: string;
  additionalDirectories: readonly string[];
  /** The hand-over, for a harness that takes one per session; absent when it goes in the first prompt. */
  systemPrompt?: string;
  readOnly: boolean;
  /** The session's own variables. They may hold its endpoint key: never logged, never on a command line. */
  env: Readonly<Record<string, string>>;
  /** Arc's own MCP and the servers the agent selected. A remote one goes only to a harness that takes HTTP servers. */
  mcpServers: readonly AcpRuntimeMcpServer[];
};

/** What the adapter advertised in `initialize` that the delivery depends on. */
export type AdapterSessionSupport = { additionalDirectories: boolean; systemPrompt: boolean };

export type HarnessSessionDelivery = {
  /** Variables of the session's own adapter process, which has to be its own when this is non-empty. */
  processEnv: Record<string, string>;
  /** The fields of `session/new`, `session/load` and `session/resume` beside `sessionId`. */
  params: Record<string, unknown>;
  /** The mode the session is put in once it opens, for a harness whose read-only is a mode. */
  readOnlyMode?: string;
};

export type HarnessSessionDeliveryResult =
  | { ok: true; delivery: HarnessSessionDelivery }
  | { ok: false; error: string };

/** Whether a session of this harness needs an adapter process of its own. */
export function harnessNeedsOwnProcess(definition: HarnessDefinition): boolean {
  return definition.acp.process === "per-session" || definition.acp.sessionEnv === undefined;
}

/** Sets a dotted path (`claudeCode.options.env`) in a plain object, making the objects on the way. */
function setPath(target: Record<string, unknown>, path: string, value: unknown): void {
  const keys = path.split(".");
  let cursor = target;
  for (const key of keys.slice(0, -1)) {
    const next = cursor[key];
    cursor[key] =
      typeof next === "object" && next !== null && !Array.isArray(next) ? next : ({} as Record<string, unknown>);
    cursor = cursor[key] as Record<string, unknown>;
  }
  cursor[keys[keys.length - 1]] = value;
}

function deliverSystemPrompt(params: {
  definition: HarnessDefinition;
  text: string;
  support: AdapterSessionSupport;
  ownProcess: boolean;
  out: { params: Record<string, unknown>; meta: Record<string, unknown>; processEnv: Record<string, string> };
}): string | undefined {
  const { definition, text, out } = params;
  const via: HarnessSettingDelivery = definition.systemPrompt;
  if (via.via === "acp") {
    if (params.support.systemPrompt) {
      out.params[via.field] = { mode: "append", content: [{ type: "text", text }] };
    } else {
      // An adapter that does not advertise the field still reads its older `_meta` form (claude-agent-acp, lane F).
      out.meta.systemPrompt = { append: text };
    }
    return undefined;
  }
  if (via.via === "acp-meta") {
    setPath(out.meta, via.field, text);
    return undefined;
  }
  if (via.via === "config") {
    const configEnv = definition.settings.configEnv;
    if (!configEnv || !params.ownProcess) {
      return `${definition.displayName} takes its instructions only for a whole process, and this session has none of its own.`;
    }
    out.processEnv[configEnv] = JSON.stringify({ [via.key]: text });
    return undefined;
  }
  return undefined;
}

function deliverReadOnly(
  definition: HarnessDefinition,
  out: { meta: Record<string, unknown> },
): { mode?: string; error?: string } {
  const via = definition.reach.readOnly;
  if (via?.via === "acp-meta" && via.value !== undefined) {
    setPath(out.meta, via.field, via.value);
    return {};
  }
  if (via?.via === "acp-mode") {
    return { mode: via.mode };
  }
  return {
    error: `${definition.displayName} has no read-only mode Arc can rely on, so a read-only session of it is not started. Turn read-only off for this agent, or give it a harness that has one.`,
  };
}

export function deliverHarnessSession(params: {
  definition: HarnessDefinition;
  facts: HarnessSessionFacts;
  support: AdapterSessionSupport;
}): HarnessSessionDeliveryResult {
  const { definition, facts, support } = params;
  const ownProcess = harnessNeedsOwnProcess(definition);
  const out = {
    params: {
      cwd: facts.cwd,
      mcpServers: facts.mcpServers.filter(
        (server) => !("type" in server) || definition.mcp.transports.includes(server.type),
      ),
    } as Record<string, unknown>,
    meta: {} as Record<string, unknown>,
    processEnv: {} as Record<string, string>,
  };
  const sessionEnv = definition.acp.sessionEnv;
  if (ownProcess || !sessionEnv) {
    Object.assign(out.processEnv, facts.env);
  } else {
    setPath(out.meta, sessionEnv.field, { ...facts.env });
  }
  if (facts.additionalDirectories.length > 0 && support.additionalDirectories) {
    out.params.additionalDirectories = [...facts.additionalDirectories];
  }
  if (facts.systemPrompt) {
    const refused = deliverSystemPrompt({ definition, text: facts.systemPrompt, support, ownProcess, out });
    if (refused) {
      return { ok: false, error: refused };
    }
  }
  let readOnlyMode: string | undefined;
  if (facts.readOnly) {
    const readOnly = deliverReadOnly(definition, out);
    if (readOnly.error) {
      return { ok: false, error: readOnly.error };
    }
    readOnlyMode = readOnly.mode;
  }
  if (Object.keys(out.meta).length > 0) {
    out.params._meta = out.meta;
  }
  return {
    ok: true,
    delivery: { processEnv: out.processEnv, params: out.params, ...(readOnlyMode ? { readOnlyMode } : {}) },
  };
}
