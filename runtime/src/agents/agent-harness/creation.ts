/**
 * Making a harness agent (plan `harness-agents`, part 2; round brief,
 * milestone 3): the `harness` block a creation takes (`agent_create`,
 * `agent_forge` and the `agents.create` RPC, all through `agent_create`),
 * checked here once. Everything after reads a `HarnessCreationPlan`.
 *
 * WHAT A CREATOR MAY MAKE stays within D-4a22cbaa105a: the harness profile's
 * tools are the worker group's less what the harness does itself
 * (`agent-profiles/table.ts`), and the block adds no tool, skill or profile.
 * Claude Code and Codex only, for now: the other harnesses are verified first
 * (decision 23), and Gemini CLI stays out until it can use Arc's endpoint.
 *
 * WHO MAY MAKE ONE carries today's start gates (`team-chat/start-harness.ts`),
 * since the agent made is a harness that runs on this machine: an agent
 * creator's turn is from inside this installation, its tools include coding
 * harnesses, and it is not sandboxed. The operator, through the page, makes
 * one as any agent. A machine of its own, and `computer` reach, are the
 * operator's to set: a harness agent on a computer paired through Sidekick
 * reaches that computer, and a whole computer without the sandbox is the
 * operator's call per machine (decision 16), so an agent asking for either is
 * told who sets it.
 */

import { harnessDefinition, type HarnessId, harnessIdOf } from "../../canon/harnesses/index.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { type ConfigMcpServers, normalizeConfiguredMcpServers } from "../../config/mcp-config.js";
import { resolveMcpServerSelection } from "../../config/mcp-selection.js";
import { LOCAL_MACHINE_NAME, type MachineRecord } from "../../machines/types.js";
import { planProfiledCreation, type ProfiledCreationPlan } from "../agent-profiles/creation.js";
import { CREATABLE_HARNESSES } from "./creatable.js";
import type { AgentHarnessRow } from "./store.js";

/** Who is making the agent: the operator on the page, or an agent in its turn. */
export type HarnessCreator =
  | { kind: "operator" }
  | { kind: "agent"; sessionKey?: string; runId?: string; sandboxed?: boolean };

export type HarnessCreationPlan = {
  row: Omit<AgentHarnessRow, "agentId">;
  profilePlan: ProfiledCreationPlan;
};

export type HarnessCreationRefusal = { ok: false; error: string; message: string };

export type HarnessCreationDeps = {
  isTurnFromInside: (runId: string | undefined) => boolean;
  mayStartHarness: (sessionKey: string, cfg: PlayerOneConfig) => Promise<boolean>;
  isSessionSandboxed: (sessionKey: string) => boolean;
  config: () => PlayerOneConfig;
  /** The machines list's record of that name (`machines/store.ts`). */
  readMachine: (name: string) => MachineRecord | undefined;
};

const MAX_MODELS = 32;
const MAX_SERVERS = 32;
const MODEL_REF = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}\/[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/u;
const SERVER_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;

const refuse = (error: string, message: string): HarnessCreationRefusal => ({ ok: false, error, message });

/** The block as given: a harness's name alone, or the block with its settings. */
type RawBlock = Record<string, unknown>;

function readBlock(raw: unknown): RawBlock | HarnessCreationRefusal {
  if (typeof raw === "string") {
    return { name: raw };
  }
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return raw as RawBlock;
  }
  return refuse(
    "invalid_harness",
    "harness is the harness's name, such as 'claude', or an object with name and its settings.",
  );
}

function isRefusal(value: unknown): value is HarnessCreationRefusal {
  return typeof value === "object" && value !== null && (value as { ok?: unknown }).ok === false;
}

const KNOWN_FIELDS = new Set(["name", "machine", "account", "reach", "readOnly", "model", "models", "mcpServers"]);

/** Whether a harness has a read-only flag: its definition says so (decision 18). */
export function harnessHasReadOnly(harness: HarnessId): boolean {
  return harnessDefinition(harness).reach?.readOnly !== undefined;
}

export type HarnessBlockContext = {
  creator: HarnessCreator;
  /** The one registry (`mcp.servers`), as `normalizeConfiguredMcpServers` reads it. */
  mcpServers: ConfigMcpServers;
  /** The agent's row before a change (`update.ts`): an agent keeps what the operator set, and only widening is refused. */
  current?: Omit<AgentHarnessRow, "agentId">;
  /** The definition's read-only flag, given for a test; the definitions' own by default. */
  readOnlySupported?: (harness: HarnessId) => boolean;
  /** The machines list, for a machine the block names; without it, every machine is unknown. */
  readMachine?: (name: string) => MachineRecord | undefined;
};

/** The harness block, parsed, with nothing about who asks beyond the widening an agent may not make. Pure. */
export function parseHarnessBlock(
  raw: unknown,
  ctx: HarnessBlockContext,
): { ok: true; row: Omit<AgentHarnessRow, "agentId"> } | HarnessCreationRefusal {
  const block = readBlock(raw);
  if (isRefusal(block)) {
    return block;
  }
  const unknown = Object.keys(block).find((key) => !KNOWN_FIELDS.has(key));
  if (unknown !== undefined) {
    return refuse("invalid_harness", `harness takes ${[...KNOWN_FIELDS].join(", ")}, not '${unknown.slice(0, 40)}'.`);
  }
  const harness = typeof block.name === "string" ? harnessIdOf(block.name) : undefined;
  if (!harness || !(CREATABLE_HARNESSES as readonly string[]).includes(harness)) {
    return refuse(
      "unknown_harness",
      `A harness agent runs on ${CREATABLE_HARNESSES.join(" or ")} for now: harness.name is one of them.`,
    );
  }
  const machine = readMachineField(block.machine, ctx);
  if (isRefusal(machine)) {
    return machine;
  }
  const account = block.account ?? "arc";
  if (account !== "arc" && account !== "own") {
    return refuse(
      "invalid_harness",
      "harness.account is 'arc', Arc's own provider, or 'own', the harness's own login.",
    );
  }
  const reach = block.reach ?? "folder";
  if (reach !== "folder" && reach !== "computer") {
    return refuse("invalid_harness", "harness.reach is 'folder' or 'computer'.");
  }
  if (reach === "computer" && ctx.creator.kind === "agent" && ctx.current?.reach !== "computer") {
    return refuse(
      "harness_reach_operator",
      "computer reach runs the harness with the sandbox off, and only the operator sets it, on the agent's page. Keep folder reach (the default) and ask the operator.",
    );
  }
  if (block.readOnly !== undefined && typeof block.readOnly !== "boolean") {
    return refuse("invalid_harness", "harness.readOnly is true or false.");
  }
  const readOnly = block.readOnly === true;
  if (readOnly && !(ctx.readOnlySupported ?? harnessHasReadOnly)(harness)) {
    return refuse(
      "harness_read_only_unsupported",
      `${harnessDefinition(harness).displayName} has no read-only setting, so harness.readOnly cannot be set for it.`,
    );
  }
  if (!readOnly && ctx.current?.readOnly === true && ctx.creator.kind === "agent") {
    return refuse(
      "harness_read_only_operator",
      "This agent was made read-only, and only the operator lets it write again, on the agent's page.",
    );
  }
  const models = readNames(block.models, MAX_MODELS, MODEL_REF, "harness.models", "models written as provider/model");
  if (isRefusal(models)) {
    return models;
  }
  const model = block.model === undefined || block.model === null ? null : block.model;
  if (model !== null && (typeof model !== "string" || !MODEL_REF.test(model))) {
    return refuse("invalid_harness", "harness.model is a model written as provider/model.");
  }
  if (model !== null && models.length > 0 && !models.includes(model)) {
    return refuse("invalid_harness", "harness.model is one of harness.models when you give both.");
  }
  const mcpServers = readNames(
    block.mcpServers,
    MAX_SERVERS,
    SERVER_NAME,
    "harness.mcpServers",
    "names of MCP servers",
  );
  if (isRefusal(mcpServers)) {
    return mcpServers;
  }
  // The registry's own check (lane D): a name that is no server, or a server
  // whose secret would reach a command line, is refused here as everywhere.
  const selection = resolveMcpServerSelection(ctx.mcpServers, mcpServers);
  if (!selection.ok) {
    return refuse(selection.unknown.length > 0 ? "unknown_mcp_server" : "refused_mcp_server", selection.error);
  }
  return {
    ok: true,
    row: { harness, machine, account, reach, readOnly, model, models, mcpServers },
  };
}

/** The longest machine name the block may give; the machines list's names are shorter. */
const MAX_MACHINE_NAME = 64;

/**
 * Where it runs: null for this installation (`local` is the same), or a
 * computer paired through Sidekick, by its name in the machines list. The
 * operator sets it; an agent keeps the one the operator set and changes it
 * never, since a computer is the operator's to give.
 */
function readMachineField(raw: unknown, ctx: HarnessBlockContext): string | null | HarnessCreationRefusal {
  if (raw !== undefined && raw !== null && typeof raw !== "string") {
    return refuse(
      "invalid_harness",
      "harness.machine is the name of a computer paired through Sidekick, or null for this installation.",
    );
  }
  const name = typeof raw === "string" ? raw.trim() : "";
  const machine = name === "" || name === LOCAL_MACHINE_NAME ? null : name;
  if (machine === (ctx.current?.machine ?? null)) {
    return machine;
  }
  if (ctx.creator.kind === "agent") {
    return refuse(
      "harness_machine_operator",
      "Only the operator sets the computer a harness agent runs on, on the agent's page. Leave machine out and ask the operator.",
    );
  }
  if (machine === null) {
    return null;
  }
  const record = machine.length <= MAX_MACHINE_NAME ? ctx.readMachine?.(machine) : undefined;
  if (!record) {
    return refuse(
      "unknown_machine",
      `There is no machine called '${machine.slice(0, MAX_MACHINE_NAME)}' in the machines list. A harness agent runs on this installation or on a computer paired through Sidekick.`,
    );
  }
  if (record.kind !== "sidekick") {
    return refuse(
      "harness_machine_kind",
      `${record.name} is not a computer paired through Sidekick. A harness agent runs on this installation or on one of those.`,
    );
  }
  return record.name;
}

function readNames(
  raw: unknown,
  max: number,
  shape: RegExp,
  field: string,
  what: string,
): string[] | HarnessCreationRefusal {
  if (raw === undefined || raw === null) {
    return [];
  }
  if (!Array.isArray(raw) || raw.length > max || !raw.every((item) => typeof item === "string" && shape.test(item))) {
    return refuse("invalid_harness", `${field} is a list of at most ${max} ${what}.`);
  }
  return [...new Set(raw as string[])];
}

/**
 * The gates an agent passes to make or change a harness agent, as a harness
 * start's (`team-chat/start-harness.ts`): a session that is not sandboxed or
 * jailed, a turn from inside this installation, and coding harnesses among its
 * tools. The operator passes them as the operator. Null when it may.
 */
export async function harnessCreatorRefusal(
  creator: HarnessCreator,
  deps: HarnessCreationDeps,
  words: { what: "make" | "change"; done: string },
): Promise<HarnessCreationRefusal | null> {
  if (creator.kind !== "agent") {
    return null;
  }
  const sessionKey = creator.sessionKey?.trim() ?? "";
  if (!sessionKey || creator.sandboxed === true || deps.isSessionSandboxed(sessionKey)) {
    return refuse("harness_creator_forbidden", `A sandboxed agent cannot ${words.what} a harness agent. ${words.done}`);
  }
  if (!deps.isTurnFromInside(creator.runId)) {
    return refuse(
      "harness_creator_forbidden",
      `A harness agent runs on this machine with full access to its folder, so only a turn from inside this installation can ${words.what} one. ${words.done}`,
    );
  }
  if (!(await deps.mayStartHarness(sessionKey, deps.config()))) {
    return refuse(
      "harness_creator_forbidden",
      `Your tools do not include coding harnesses, so you cannot ${words.what} a harness agent. ${words.done}`,
    );
  }
  return null;
}

/**
 * The harness block and everything a creation gives beside it, checked, with
 * who asks. A harness agent brings its own tools, skills and profile, and
 * runs outside any jail, so those are refused beside the block.
 */
export async function planHarnessCreation(
  input: {
    harness: unknown;
    profile?: unknown;
    tools?: unknown;
    skills?: unknown;
    preloadSkills?: unknown;
    sandbox?: unknown;
  },
  creator: HarnessCreator,
  deps: HarnessCreationDeps,
): Promise<{ ok: true; plan: HarnessCreationPlan } | HarnessCreationRefusal> {
  for (const [field, why] of [
    ["profile", "a harness agent's profile is the harness profile"],
    ["tools", "a harness agent's tools are its profile's, and its harness brings its own"],
    ["skills", "a harness loads no Arc skills; write what it must know in its AGENTS.md"],
    ["preloadSkills", "a harness loads no Arc skills; write what it must know in its AGENTS.md"],
  ] as const) {
    if (input[field] !== undefined && input[field] !== null) {
      return refuse("not_for_a_harness_agent", `${field} does not go with harness: ${why}.`);
    }
  }
  if (input.sandbox === true) {
    return refuse("not_for_a_harness_agent", "A harness agent runs outside the sandbox's jail: leave sandbox out.");
  }
  const forbidden = await harnessCreatorRefusal(creator, deps, { what: "make", done: "Nothing was created." });
  if (forbidden) {
    return forbidden;
  }
  const cfg = deps.config();
  const parsed = parseHarnessBlock(input.harness, {
    creator,
    mcpServers: normalizeConfiguredMcpServers(cfg.mcp?.servers),
    readMachine: deps.readMachine,
  });
  if (!parsed.ok) {
    return parsed;
  }
  return { ok: true, plan: { row: parsed.row, profilePlan: planProfiledCreation({ profile: "harness", deny: [] }) } };
}
