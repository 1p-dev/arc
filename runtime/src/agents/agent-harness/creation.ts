/**
 * Making a harness agent (plan `harness-agents`, part 2; round brief,
 * milestone 3): the `harness` block a creation takes (`agent_create`,
 * `agent_forge` and the `agents.create` RPC, all through `agent_create`),
 * checked here once. Everything after reads a `HarnessCreationPlan`.
 *
 * WHAT A CREATOR MAY MAKE stays within D-4a22cbaa105a: the harness profile's
 * tools are the worker group's less what the harness does itself
 * (`agent-profiles/table.ts`), and the block adds no tool, skill or profile.
 * The harnesses `creatable.ts` names, each verified before it joined
 * (decision 23). Every harness runs through Arc's endpoint on the accounts of
 * its own list (Frank, 22 Nov 2026), so the block names no account; it may
 * name a routing profile.
 *
 * WHO MAY MAKE ONE, and what an agent may not set, are the harness rules'
 * (`agents/harness-permissions/start.ts`, `harnessCreatorRefusal`, and
 * `settings.ts`): an agent creator's turn is from inside this installation,
 * its tools include coding harnesses, and it is not sandboxed. The operator,
 * through the page, makes one as any agent. A machine of its own is the
 * operator's to set: a harness agent on a computer paired through Sidekick
 * reaches that computer, so an agent asking for one is told who sets it.
 *
 * WHAT IT MAY CHANGE (`mayChange`, `scope.ts`) starts at its folder unless the
 * creator chooses otherwise, never read-only by default. An agent creator may
 * choose anything, since the agent it makes runs on this installation, where
 * the container is the limit (`harnessScopeVerdict`).
 */

import {
  harnessDefinition,
  type HarnessId,
  harnessIdOf,
  harnessRunsOnOwnSignIn,
  isMachineSignedInHarness,
} from "../../canon/harnesses/index.js";
import { isMachineSignInHome } from "../../canon/machine-sign-in.js";
import { type ConfigMcpServers, normalizeConfiguredMcpServers } from "../../config/mcp-config.js";
import { resolveMcpServerSelection } from "../../config/mcp-selection.js";
import { isLockRefusal, LOCK_LIMITS, readLockResource } from "../../locks/validate.js";
import { LOCAL_MACHINE_NAME, type MachineRecord, type SidekickMachine } from "../../machines/types.js";
import { planProfiledCreation, type ProfiledCreationPlan } from "../agent-profiles/creation.js";
import { harnessDefaultEffortRefusal } from "../harness-chat-model/chat-efforts.js";
import { HARNESS_MODEL_REF } from "../harness-chat-model/model-ref.js";
import type { HarnessPinGate } from "../harness-chat-model/pin-gate.js";
import {
  type HarnessCreator,
  type HarnessCreatorDeps,
  harnessCreatorRefusal,
  type HarnessPermissionRefusal,
  harnessScopeVerdict,
  harnessSettingRefusal,
  harnessSettingsConfirmRefusal,
  mcpServerNeedsSecret,
} from "../harness-permissions/index.js";
import { isRoutingProfileId } from "../routing/profile-id.js";
import { CREATABLE_HARNESSES } from "./creatable.js";
import { harnessDefaultModelPinRefusal, harnessModelSetBy, spendHarnessDefaultModelPin } from "./default-model-gate.js";
import { harnessRoutingProfileSetBy, type ProfileChoiceDeps, routingProfileChoice } from "./profile-gate.js";
import { type HarnessChangeScope, scopeAsked, scopeOf, settingsOf } from "./scope.js";
import { type AgentHarnessRow, type AgentHarnessSeat, HARNESS_SEAT_ON_FULL, type HarnessSeatOnFull } from "./store.js";

/** Who is making the agent: the operator on the page, or an agent in its turn (`harness-permissions`). */
export type { HarnessCreator };

export type HarnessCreationPlan = {
  row: Omit<AgentHarnessRow, "agentId">;
  profilePlan: ProfiledCreationPlan;
};

export type HarnessCreationRefusal = HarnessPermissionRefusal;

/**
 * Recorded when moving a harness agent to another paired computer without naming a scope narrows `anything` back
 * to `folder` (a change to a trusted agent's power is never quiet).
 */
export type HarnessScopeNarrowed = {
  from: HarnessChangeScope;
  to: HarnessChangeScope;
  machine: string;
  reason: string;
  message: string;
};

/** The harness brings a model of its own (its family's or its rule's), or the one it should be made with, or none. */
export type HarnessArcDefaultModel = { own: true } | { own: false; model?: string };

export type HarnessCreationDeps = HarnessCreatorDeps &
  ProfileChoiceDeps & {
    /** The machines list's record of that name (`machines/store.ts`). */
    readMachine: (name: string) => MachineRecord | undefined;
    /** The machines list, for naming paired computers when a machine-signed-in harness has none chosen. */
    listMachines?: () => readonly MachineRecord[];
    /**
     * For a harness agent made with no model and no routing profile: whether its harness brings one, else the first model its
     * account list can serve, from `among` when it names some (`gateway/harness-pool/default-model.ts`). Absent: no
     * model is found, and such an agent whose harness brings none is refused.
     */
    arcDefaultModel?: (params: { harness: HarnessId; among: readonly string[] }) => Promise<HarnessArcDefaultModel>;
    /** The operator's rules on models kept out of automatic use; the routing store's when left out (`pin-gate.ts`). */
    pinGate?: HarnessPinGate;
    /** Whether a routing profile of that id exists (`agents/routing/profiles.ts`). Absent: every well-formed id does. */
    routingProfileExists?: (id: string) => boolean;
    /**
     * The platform a paired computer's Sidekick last named, by its node id, connected or not (the pairing's record).
     * Absent or unknown: a sign-in home is not refused for its platform here, and its start refuses it on Windows.
     */
    computerPlatform?: (nodeId: string) => Promise<string | undefined>;
  };

const MAX_MODELS = 32;
const MAX_SERVERS = 32;
const MODEL_REF = HARNESS_MODEL_REF;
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

const KNOWN_FIELDS = new Set([
  "name",
  "machine",
  "mayChange",
  "reach",
  "readOnly",
  "model",
  "models",
  "effort",
  "mcpServers",
  "routingProfile",
  "seat",
  "signInHome",
]);

/** The block's fields that say what the agent may change: `mayChange`, or the two columns it is stored as. */
const SCOPE_FIELDS = ["mayChange", "reach", "readOnly"] as const;

/** Whether a harness has a read-only flag: its definition says so (decision 18). */
export function harnessHasReadOnly(harness: HarnessId): boolean {
  return harnessDefinition(harness).reach?.readOnly !== undefined;
}

export type HarnessBlockContext = {
  creator: HarnessCreator;
  /** The one registry (`mcp.servers`), as `normalizeConfiguredMcpServers` reads it. */
  mcpServers: ConfigMcpServers;
  /**
   * The agent's row before a change (`update.ts`): an agent keeps what the operator set, and only widening is refused.
   * The block then carries the row's other settings under the change, but never its `reach` and `readOnly`: what it
   * may change is read from this row unless the change names it.
   */
  current?: Omit<AgentHarnessRow, "agentId">;
  /** The definition's read-only flag, given for a test; the definitions' own by default. */
  readOnlySupported?: (harness: HarnessId) => boolean;
  /** The machines list, for a machine the block names; without it, every machine is unknown. */
  readMachine?: (name: string) => MachineRecord | undefined;
  /** The machines list, for naming paired computers when a machine-signed-in harness has none chosen. */
  listMachines?: () => readonly MachineRecord[];
  /** Whether a routing profile of that id exists; without it, every well-formed id does. */
  routingProfileExists?: (id: string) => boolean;
};

/**
 * The harness block, parsed, with nothing about who asks beyond the widening an agent may not make. Pure, but for
 * what an agent's call confirms, which the settings rules note on its confirm (`harness-permissions/settings.ts`).
 */
export function parseHarnessBlock(
  raw: unknown,
  ctx: HarnessBlockContext,
): { ok: true; row: Omit<AgentHarnessRow, "agentId">; scopeNarrowed?: HarnessScopeNarrowed } | HarnessCreationRefusal {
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
  const machine = readMachineField(block.machine, harness, ctx);
  if (isRefusal(machine)) {
    return machine;
  }
  const scoped = readScope(block, harness, machine, ctx);
  if (isRefusal(scoped)) {
    return scoped;
  }
  const { reach, readOnly } = settingsOf(scoped.scope);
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
  const effort = block.effort === undefined || block.effort === null ? null : block.effort;
  if (effort !== null) {
    const why =
      typeof effort === "string"
        ? harnessDefaultEffortRefusal(harnessDefinition(harness), effort)
        : "harness.effort is one level, written as one word, such as high.";
    if (why) {
      return refuse("invalid_harness", why);
    }
  }
  const routingProfile = readRoutingProfileField(block.routingProfile, harness, ctx);
  if (isRefusal(routingProfile)) {
    return routingProfile;
  }
  const seat = readSeatField(block.seat);
  if (isRefusal(seat)) {
    return seat;
  }
  const signInHome = readSignInHomeField(block.signInHome, harness, machine, ctx);
  if (isRefusal(signInHome)) {
    return signInHome;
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
  const routingProfileSetBy = harnessRoutingProfileSetBy(ctx.creator, routingProfile, ctx.current);
  return {
    ok: true,
    row: {
      harness,
      machine,
      reach,
      readOnly,
      model,
      models,
      mcpServers,
      effort: effort as string | null,
      // Who set the default, from who makes the change, never from the block (the ruling of 22 Nov 2026).
      modelSetBy: harnessModelSetBy(ctx.creator, model, ctx.current),
      routingProfile,
      ...(routingProfileSetBy ? { routingProfileSetBy } : {}),
      seat,
      signInHome,
    },
    ...(scoped.scopeNarrowed ? { scopeNarrowed: scoped.scopeNarrowed } : {}),
  };
}

/**
 * What the agent may change, as the block asks it (`scope.ts`), and whether its editor may set it
 * (`harnessScopeVerdict`). A move to another paired computer that names no scope takes anything back to its folder:
 * the operator's yes to anything was for the machine it ran on.
 */
function readScope(
  block: RawBlock,
  harness: HarnessId,
  machine: string | null,
  ctx: HarnessBlockContext,
): { scope: HarnessChangeScope; scopeNarrowed?: HarnessScopeNarrowed } | HarnessCreationRefusal {
  const current = ctx.current ?? { reach: "folder" as const, readOnly: false };
  const asked = scopeAsked(block, current);
  if (!asked.ok) {
    return refuse("invalid_harness", asked.message);
  }
  const names = SCOPE_FIELDS.some((field) => block[field] !== undefined);
  const moved = ctx.current !== undefined && machine !== null && machine !== ctx.current.machine;
  const narrowed = moved && !names && asked.scope === "anything";
  const scope: HarnessChangeScope = narrowed ? "folder" : asked.scope;
  if (scope === "nothing" && !(ctx.readOnlySupported ?? harnessHasReadOnly)(harness)) {
    return refuse(
      "harness_read_only_unsupported",
      `${harnessDefinition(harness).displayName} has no read-only setting, so it cannot be set to change nothing.`,
    );
  }
  const verdict = harnessScopeVerdict(ctx.creator, { machine, before: scopeOf(current), after: scope });
  if (verdict.verdict === "refuse") {
    return refuse(verdict.error, verdict.message);
  }
  if (!narrowed) {
    return { scope };
  }
  const reason = `moved to ${machine}; set anything again to keep it there`;
  return {
    scope,
    scopeNarrowed: {
      from: "anything",
      to: "folder",
      machine,
      reason,
      message: `may change: folder (${reason})`,
    },
  };
}

/**
 * The routing profile its sessions take their models from: null (or its harness's own built-in profile, stored as
 * null so there is one way to say it) for its harness's, or a profile that exists. A profile names models and an
 * option at a limit, never an account, so choosing one widens nothing an agent could not already reach: the accounts
 * stay its harness's own list.
 */
function readRoutingProfileField(
  raw: unknown,
  harness: HarnessId,
  ctx: HarnessBlockContext,
): string | null | HarnessCreationRefusal {
  if (raw === undefined || raw === null || raw === "") {
    return null;
  }
  if (!isRoutingProfileId(raw)) {
    return refuse(
      "invalid_harness",
      "harness.routingProfile is a routing profile's id (lower case letters, digits and dashes), or null for its harness's own.",
    );
  }
  if (raw === harnessDefinition(harness).routingProfile) {
    return null;
  }
  if (ctx.routingProfileExists && !ctx.routingProfileExists(raw)) {
    return refuse(
      "unknown_routing_profile",
      `There is no routing profile '${raw}'. The routing tool's profiles action lists them.`,
    );
  }
  return raw;
}

const SEAT_FIELDS = new Set(["resource", "seats", "onFull", "waitMinutes"]);

/**
 * Shared machine-seat lock held by each live session process of this agent: null clears it, or an object naming
 * `resource` (validated as a lock resource), `seats` (1..1000), optional `onFull` ("queue" default, or "refuse") and
 * optional `waitMinutes`.
 */
function readSeatField(raw: unknown): AgentHarnessSeat | null | HarnessCreationRefusal {
  if (raw === undefined || raw === null) {
    return null;
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return refuse(
      "invalid_harness",
      "harness.seat is { resource, seats, onFull?, waitMinutes? } or null to clear the machine seat.",
    );
  }
  const fields = raw as Record<string, unknown>;
  const unknown = Object.keys(fields).find((key) => !SEAT_FIELDS.has(key));
  if (unknown !== undefined) {
    return refuse(
      "invalid_harness",
      `harness.seat takes ${[...SEAT_FIELDS].join(", ")}, not '${unknown.slice(0, 40)}'.`,
    );
  }
  const resource = readLockResource(fields.resource);
  if (isLockRefusal(resource)) {
    return refuse("invalid_harness", `harness.seat.${resource.error}.`);
  }
  const seats = fields.seats;
  if (typeof seats !== "number" || !Number.isInteger(seats) || seats < 1 || seats > LOCK_LIMITS.maxSeats) {
    return refuse("invalid_harness", `harness.seat.seats must be a whole number from 1 to ${LOCK_LIMITS.maxSeats}.`);
  }
  const onFullRaw = fields.onFull === undefined || fields.onFull === null ? "queue" : fields.onFull;
  if (typeof onFullRaw !== "string" || !(HARNESS_SEAT_ON_FULL as readonly string[]).includes(onFullRaw)) {
    return refuse("invalid_harness", `harness.seat.onFull must be ${HARNESS_SEAT_ON_FULL.join(" or ")}.`);
  }
  let waitMinutes: number | undefined;
  if (fields.waitMinutes !== undefined && fields.waitMinutes !== null) {
    if (
      typeof fields.waitMinutes !== "number" ||
      !Number.isFinite(fields.waitMinutes) ||
      fields.waitMinutes <= 0 ||
      fields.waitMinutes > LOCK_LIMITS.maxWaitMinutes
    ) {
      return refuse(
        "invalid_harness",
        `harness.seat.waitMinutes must be a number of minutes above 0 and at most ${LOCK_LIMITS.maxWaitMinutes}.`,
      );
    }
    waitMinutes = fields.waitMinutes;
  }
  return {
    resource,
    seats,
    onFull: onFullRaw as HarnessSeatOnFull,
    ...(waitMinutes !== undefined ? { waitMinutes } : {}),
  };
}

/**
 * The home its own sign-in's CLI runs in on its paired computer: null for the account's own home, or one folder
 * name under it (`isMachineSignInHome`), so several sign-ins can live on one computer. Only for a harness on the
 * person's own sign-in, only on a paired computer, checked on every change that leaves the row with a home (its machine's
 * too); whose it is to set is the settings rules' (`settings.ts`). Windows is refused by `signInHomePlatformRefusal`,
 * which needs the computer's platform.
 */
function readSignInHomeField(
  raw: unknown,
  harness: HarnessId,
  machine: string | null,
  ctx: HarnessBlockContext,
): string | null | HarnessCreationRefusal {
  const home = raw === undefined || raw === null || raw === "" ? null : raw;
  if (home !== null && !isMachineSignInHome(home)) {
    return refuse(
      "invalid_harness",
      "harness.signInHome is one folder name under the home of the account Sidekick runs as on the computer, such as agy2-home (letters, digits, dot, underscore and hyphen, starting with a letter or digit), or null for that account's own home.",
    );
  }
  const before = ctx.current?.signInHome ?? null;
  if (home !== before) {
    const refused = harnessSettingRefusal(ctx.creator, { field: "signInHome", before, after: home });
    if (refused) {
      return refused;
    }
  }
  if (home === null) {
    return null;
  }
  // Whether the home stays or changes, the row it ends on must be able to hold it: a move to another machine, or off
  // every machine, that keeps a home is checked like a new one (review of #1462, P2-1).
  if (!harnessRunsOnOwnSignIn(harness)) {
    return refuse(
      "harness_sign_in_home_unsupported",
      `${harnessDefinition(harness).displayName} runs on Arc's accounts, not a sign-in of its own on a computer, so it takes no signInHome.`,
    );
  }
  if (machine === null) {
    return refuse(
      "harness_sign_in_home_no_machine",
      "harness.signInHome is a folder on the computer paired through Sidekick that the agent runs on, and this agent would have no such computer. Set its machine first, or clear signInHome (null) with the move.",
    );
  }
  return home;
}

/**
 * The refusal for a sign-in home on a Windows computer (sign-in homes keep Windows to the one isolated store it has), or
 * undefined. Read from the computer's platform as its pairing last named it; unknown is not refused here.
 */
export async function signInHomePlatformRefusal(
  row: Pick<AgentHarnessRow, "machine" | "signInHome">,
  deps: Pick<HarnessCreationDeps, "readMachine" | "computerPlatform">,
): Promise<HarnessCreationRefusal | undefined> {
  if (!row.signInHome || !row.machine || !deps.computerPlatform) {
    return undefined;
  }
  const record = deps.readMachine(row.machine);
  if (record?.kind !== "sidekick") {
    return undefined;
  }
  const platform = await deps.computerPlatform(record.nodeId).catch(() => undefined);
  return /^(win32|windows)/iu.test(platform?.trim() ?? "")
    ? refuse(
        "harness_sign_in_home_windows",
        `${record.name} is a Windows computer, where a sign-in home is not supported yet: its sign-in stays in the account's own store. Leave signInHome out, or use a Linux, WSL or macOS computer.`,
      )
    : undefined;
}

/** The longest machine name the block may give; the machines list's names are shorter. */
const MAX_MACHINE_NAME = 64;
/** At most this many paired computers are listed by name in a missing-computer refusal. */
const MAX_LISTED_COMPUTERS = 5;

function formatPairedComputerChoices(names: readonly string[]): string {
  if (names.length === 1) {
    return `${names[0]} is the only one paired`;
  }
  if (names.length <= MAX_LISTED_COMPUTERS) {
    return `${names.slice(0, -1).join(", ")} or ${names.at(-1)}`;
  }
  return `${names.slice(0, MAX_LISTED_COMPUTERS).join(", ")} and ${names.length - MAX_LISTED_COMPUTERS} more`;
}

function readPairedComputerNames(listMachines?: () => readonly MachineRecord[]): string[] | undefined {
  if (!listMachines) {
    return undefined;
  }
  try {
    return listMachines()
      .filter((machine): machine is SidekickMachine => machine.kind === "sidekick")
      .map((machine) => machine.name)
      .toSorted((a, b) => a.localeCompare(b));
  } catch {
    return undefined;
  }
}

/**
 * Shared refusal when creating an agent on a machine-signed-in harness without a paired computer,
 * or updating one in a way that would clear its computer. Never guesses a computer and never reads
 * any installation-wide default computer setting.
 */
export function machineSignedInComputerRefusal(
  harness: HarnessId,
  params: { action: "create" | "update"; listMachines?: () => readonly MachineRecord[] },
): HarnessCreationRefusal {
  const displayName = harnessDefinition(harness).displayName;
  const done = params.action === "create" ? "Nothing was created." : "Nothing was changed.";
  const prefix = `${displayName} runs only on a paired computer where its own sign-in was made`;
  const paired = readPairedComputerNames(params.listMachines);
  if (paired === undefined) {
    return refuse("harness_machine_required", `${prefix}, so choose the computer for this agent. ${done}`);
  }
  if (paired.length === 0) {
    return refuse(
      "harness_machine_required",
      `${prefix}, and no computer is paired yet. Pair one through Sidekick and add it to the machines list, then choose it. ${done}`,
    );
  }
  return refuse(
    "harness_machine_required",
    `${prefix}, so choose the computer for this agent: ${formatPairedComputerChoices(paired)}. ${done}`,
  );
}

/**
 * Where it runs: null for this installation (`local` is the same), or a
 * computer paired through Sidekick, by its name in the machines list. The
 * operator sets it on the agent's page, or an agent sets it by confirming its
 * own call (`harnessSettingRefusal`); a call that cannot confirm is refused.
 */
function readMachineField(
  raw: unknown,
  harness: HarnessId,
  ctx: HarnessBlockContext,
): string | null | HarnessCreationRefusal {
  if (raw !== undefined && raw !== null && typeof raw !== "string") {
    return refuse(
      "invalid_harness",
      "harness.machine is the name of a computer paired through Sidekick, or null for this installation.",
    );
  }
  const name = typeof raw === "string" ? raw.trim() : "";
  const machine = name === "" || name === LOCAL_MACHINE_NAME ? null : name;
  const currentMachine = ctx.current?.machine ?? null;
  if (machine === null && isMachineSignedInHarness(harness) && (ctx.current === undefined || currentMachine !== null)) {
    return machineSignedInComputerRefusal(harness, {
      action: ctx.current === undefined ? "create" : "update",
      listMachines: ctx.listMachines,
    });
  }
  if (machine === currentMachine) {
    return machine;
  }
  const machineRefusal = harnessSettingRefusal(ctx.creator, {
    field: "machine",
    before: currentMachine,
    after: machine,
  });
  if (machineRefusal) {
    return machineRefusal;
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
  const mcpServers = normalizeConfiguredMcpServers(cfg.mcp?.servers);
  const parsed = parseHarnessBlock(input.harness, {
    creator,
    mcpServers,
    readMachine: deps.readMachine,
    ...(deps.listMachines ? { listMachines: deps.listMachines } : {}),
    ...(deps.routingProfileExists ? { routingProfileExists: deps.routingProfileExists } : {}),
  });
  if (!parsed.ok) {
    return parsed;
  }
  const windowsHome = await signInHomePlatformRefusal(parsed.row, deps);
  if (windowsHome) {
    return windowsHome;
  }
  // A server that needs a secret is the operator's to give, at creation as on a change (review of arc/ha-int, M9).
  for (const name of parsed.row.mcpServers) {
    const refused = harnessSettingRefusal(creator, {
      field: "mcpServer",
      name,
      operatorOnly: mcpServerNeedsSecret(mcpServers[name]),
    });
    if (refused) {
      return refused;
    }
  }
  const pin = { editor: creator, model: parsed.row.model, before: null, gate: deps.pinGate, done: "created" } as const;
  const pinRefusal = harnessDefaultModelPinRefusal(pin);
  if (pinRefusal) {
    return pinRefusal;
  }
  // A routing profile an agent chooses meets the same rules, for its models (`profile-gate.ts`).
  const profileChoice = await routingProfileChoice({
    editor: creator,
    harness: parsed.row.harness,
    before: null,
    after: parsed.row.routingProfile,
    done: "created",
    deps,
  });
  if ("refusal" in profileChoice) {
    return profileChoice.refusal;
  }
  const found = await withArcDefaultModel(parsed.row, deps);
  if ("ok" in found) {
    return found;
  }
  // What an agent's call confirms, once every other check has passed and before any yes is spent.
  const unconfirmed = harnessSettingsConfirmRefusal(creator, "the new harness agent");
  if (unconfirmed) {
    return unconfirmed;
  }
  // The yes is spent only once nothing else can refuse the making.
  const spent = spendHarnessDefaultModelPin(pin) ?? profileChoice.spend?.();
  if (spent) {
    return spent;
  }
  // A default Arc found for it is its maker's, as one it named would be.
  const row = { ...found, modelSetBy: harnessModelSetBy(creator, found.model, undefined) };
  return { ok: true, plan: { row, profilePlan: planProfiledCreation({ profile: "harness", deny: [] }) } };
}

/**
 * A harness agent given no model and no routing profile of its own, whose harness brings none of its own (OpenCode:
 * no family, no rule), is made with the first model its account list can serve, or refused: a session of it could not
 * go through Arc, and no harness has a login of its own to fall back to (live check, 21 Nov: such an agent was started on
 * its harness's own login and told to sign it in).
 */
async function withArcDefaultModel(
  row: Omit<AgentHarnessRow, "agentId">,
  deps: HarnessCreationDeps,
): Promise<Omit<AgentHarnessRow, "agentId"> | HarnessCreationRefusal> {
  // A profile of its own supplies its models (`agents/routing/profiles.ts`). A harness on the person's own sign-in
  // (Antigravity CLI) takes its models from its own session (`session/new`), never from Arc's endpoint, so it needs no
  // Arc model to be made.
  if (row.model !== null || row.routingProfile !== null || harnessRunsOnOwnSignIn(row.harness)) {
    return row;
  }
  let found: HarnessArcDefaultModel = { own: false };
  try {
    found = (await deps.arcDefaultModel?.({ harness: row.harness, among: row.models })) ?? { own: false };
  } catch {
    // Unreadable now: no model is found, and the refusal says what to do.
  }
  if (found.own) {
    return row;
  }
  if (found.model) {
    return { ...row, model: found.model };
  }
  const name = harnessDefinition(row.harness).displayName;
  return refuse(
    "harness_model_needed",
    `${name} needs a model, since ${name} brings none of its own, and no account it can use can serve one now. Give it one with harness.model or the Model in the agent's settings, or first give ${name} an account that can: in its account pool on Admin, Accounts & Pools, or, with no pool set, in its own list with the harness_pools tool. Nothing was created.`,
  );
}
