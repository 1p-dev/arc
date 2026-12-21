/**
 * How a session's own settings reach its harness, as its definition says (`canon/harnesses/`). Pure.
 *
 * A session carries its working folder, extra folders, hand-over, read-only flag, environment (its endpoint key,
 * model variables, key-file paths) and MCP servers. Where its adapter process is shared (Claude Code), every one of
 * them travels in `session/new` (or the load or resume that reopens it), so sibling sessions in that process never see
 * each other's: the environment in the `_meta` field the adapter hands each session's own CLI. Where the harness reads
 * them once per process (Codex, Kimi Code, OpenCode), the session gets an adapter process of its own and they go
 * into that process's environment, the hand-over through the config variable its adapter reads (Codex's
 * `CODEX_CONFIG`). A harness whose definition gives no per-session way for the environment always has its own process.
 *
 * On a paired computer (`reach` set) the agent's reach reaches the harness too, as its definition says (decisions 16
 * and 17: on this instance reach does not apply, since its container has no sandbox), and Claude Code reads only the
 * project's settings there: a person's own `~/.claude/settings.json` `env` outranks the session's environment, and
 * previously sent its requests elsewhere (`docs/technical/subsystems/coding-harness.md`).
 */

import { harnessFolderReachSettings, harnessReachModeApplies } from "../../agents/harness-permissions/index.js";
import {
  harnessUsesOwnProcess,
  type HarnessDefinition,
  type HarnessSettingDelivery,
} from "../../canon/harnesses/index.js";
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
  /** The agent's reach, for a session on a paired computer; absent on this instance, where reach does not apply. */
  reach?: "folder" | "computer";
  /**
   * Settings for this session alone from its endpoint route (Claude Code's model picker entries for the models it does
   * not describe), for a harness that takes settings per session. Never a secret.
   */
  settings?: Readonly<Record<string, unknown>>;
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
  /** The mode its reach puts it in on a paired computer (Claude Code's `bypassPermissions` for `computer`). */
  reachMode?: string;
  /**
   * Config overrides whose serialized JSON exceeded `MAX_CONFIG_ENV_BYTES` and therefore travel in a per-session
   * settings file inside the harness's `settings.homeEnv` folder (Codex's per-session `CODEX_HOME/config.toml`)
   * instead of `processEnv`.
   */
  configFileOverrides?: Record<string, string>;
};

/**
 * Maximum UTF-8 byte length of a JSON config override passed through an environment variable (such as Codex's
 * `CODEX_CONFIG`). Sidekick refuses any single env value longer than 32,768 bytes (`MAX_ENV_VALUE_BYTES`) and Windows
 * caps the entire environment block at 32,767 characters, so anything larger goes in a per-session settings file
 * instead of the environment.
 */
export const MAX_CONFIG_ENV_BYTES = 24 * 1024;

/**
 * Whether `{ [key]: text }` serialized as JSON exceeds `MAX_CONFIG_ENV_BYTES`, so it must travel in a per-session
 * settings file rather than a process environment variable.
 */
export function configEnvExceedsLimit(key: string, text: string): boolean {
  return Buffer.byteLength(JSON.stringify({ [key]: text }), "utf8") > MAX_CONFIG_ENV_BYTES;
}

export type HarnessSessionDeliveryResult =
  | { ok: true; delivery: HarnessSessionDelivery }
  | { ok: false; error: string };

/** Where claude-agent-acp reads the Claude Code options of one session in `_meta`. */
const CLAUDE_CODE_OPTIONS = "claudeCode.options";

/** Whether the harness's adapter is claude-agent-acp, which takes Claude Code options per session. */
function takesClaudeCodeOptions(definition: HarnessDefinition): boolean {
  return definition.acp.sessionEnv?.field === `${CLAUDE_CODE_OPTIONS}.env`;
}

/** Whether an MCP server reaches this harness: stdio always, HTTP or SSE where it takes them, ACP where it serves one. */
function takesMcpServer(definition: HarnessDefinition, server: AcpRuntimeMcpServer): boolean {
  if (!("type" in server)) {
    return true;
  }
  return server.type === "acp" ? definition.mcp.overAcp : definition.mcp.transports.includes(server.type);
}

/** Whether a session of this harness needs an adapter process of its own. */
export function harnessNeedsOwnProcess(definition: HarnessDefinition): boolean {
  return harnessUsesOwnProcess(definition);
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
  out: {
    params: Record<string, unknown>;
    meta: Record<string, unknown>;
    processEnv: Record<string, string>;
    configFileOverrides?: Record<string, string>;
  };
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
    const serialized = JSON.stringify({ [via.key]: text });
    const bytes = Buffer.byteLength(serialized, "utf8");
    if (bytes > MAX_CONFIG_ENV_BYTES) {
      if (!definition.settings.homeEnv) {
        return `${definition.displayName}'s instructions are ${bytes} bytes in ${configEnv} (limit ${MAX_CONFIG_ENV_BYTES} bytes), and it has no settings home for a file route.`;
      }
      out.configFileOverrides = { ...out.configFileOverrides, [via.key]: text };
      return undefined;
    }
    out.processEnv[configEnv] = serialized;
    return undefined;
  }
  return undefined;
}

/** A reach's setting for the session, or its mode; undefined when the harness has no such setting. */
function deliverSetting(
  via: HarnessSettingDelivery | undefined,
  out: { meta: Record<string, unknown> },
): { mode?: string; delivered: boolean } {
  if (via?.via === "acp-mode") {
    return { mode: via.mode, delivered: true };
  }
  if (via?.via === "acp-meta" && via.value !== undefined) {
    setPath(out.meta, via.field, via.value);
    return { delivered: true };
  }
  if (via?.via === "claude-settings") {
    setPath(out.meta, `${CLAUDE_CODE_OPTIONS}.settings.${via.path}`, via.value);
    return { delivered: true };
  }
  return { delivered: false };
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
  const out: {
    params: Record<string, unknown>;
    meta: Record<string, unknown>;
    processEnv: Record<string, string>;
    configFileOverrides?: Record<string, string>;
  } = {
    params: {
      cwd: facts.cwd,
      mcpServers: facts.mcpServers.filter((server) => takesMcpServer(definition, server)),
    },
    meta: {},
    processEnv: {},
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
  let reachMode: string | undefined;
  if (facts.reach) {
    // The machine check let only a reach the harness can be given through (`agents/harness-permissions/computer.ts`).
    const reach = deliverSetting(definition.reach[facts.reach], out);
    // A read-only session never runs in its reach's mode (`harness-permissions/computer.ts`).
    reachMode = harnessReachModeApplies({ readOnly: facts.readOnly === true }) ? reach.mode : undefined;
    if (facts.reach === "folder") {
      deliverSetting(definition.reach.network, out);
      // What else holds a folder session to its folder, the harness permission rules' (`harness-permissions/computer.ts`).
      for (const [key, value] of harnessFolderReachSettings(definition)) {
        setPath(out.meta, `${CLAUDE_CODE_OPTIONS}.settings.${key}`, value);
      }
    }
    if (takesClaudeCodeOptions(definition)) {
      setPath(out.meta, `${CLAUDE_CODE_OPTIONS}.settingSources`, ["project"]);
    }
  }
  if (facts.settings && takesClaudeCodeOptions(definition)) {
    for (const [key, value] of Object.entries(facts.settings)) {
      setPath(out.meta, `${CLAUDE_CODE_OPTIONS}.settings.${key}`, value);
    }
  }
  if (Object.keys(out.meta).length > 0) {
    out.params._meta = out.meta;
  }
  return {
    ok: true,
    delivery: {
      processEnv: out.processEnv,
      params: out.params,
      ...(readOnlyMode ? { readOnlyMode } : {}),
      ...(reachMode ? { reachMode } : {}),
      ...(out.configFileOverrides ? { configFileOverrides: out.configFileOverrides } : {}),
    },
  };
}
