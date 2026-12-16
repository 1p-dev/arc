import crypto from "node:crypto";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { GATEWAY_CLIENT_IDS, normalizeGatewayClientId } from "../../gateway/protocol/client-info.js";
import { readSidekickModeFromCaps } from "../../infra/sidekick-mode.js";
import { describeSidekickAccessFromCaps } from "../../infra/sidekick-node-prompt.js";
import { resolveShownDeviceName } from "../../shared/device-name.js";
import { maxStamp, pairedLastSeenMs } from "../../shared/node-last-seen.js";
import type { NodeListNode } from "../../shared/node-list-types.js";
import { jsonResult, readStringParam } from "./common.js";
import { callGatewayTool, type GatewayCallOptions } from "./gateway.js";
import { listNodes, resolveNode } from "./nodes-utils.js";

/**
 * The device-management actions of the `nodes` tool: `devices` lists the
 * user's paired computers, `forget` removes one pairing, `rename` names one.
 *
 * They live beside the tool rather than inside it because they are about the
 * PAIRING rather than about driving a computer, and because forgetting one is
 * the only nodes action that destroys state on the user's behalf: it carries
 * its own approval step and its own rule about when the agent may offer it.
 * Renaming is the Devices page's Rename (`device.pair.rename`) and needs no
 * approval: it changes what a device is called here, which the operator can
 * change back, and nothing it reaches.
 */
export const NODES_DEVICE_ACTIONS = ["devices", "forget", "rename"] as const;

export type NodesDeviceAction = (typeof NODES_DEVICE_ACTIONS)[number];

/** How long the user has to answer the confirmation for a connected computer. */
const FORGET_APPROVAL_TIMEOUT_MS = 120_000;

/**
 * A pairing record as `device.pair.list` returns it: the fields this module
 * reads, and nothing else. Tokens arrive as summaries, never as secrets.
 */
type PairedDeviceRow = {
  deviceId?: unknown;
  displayName?: unknown;
  label?: unknown;
  platform?: unknown;
  deviceFamily?: unknown;
  hardware?: unknown;
  machineId?: unknown;
  clientId?: unknown;
  role?: unknown;
  roles?: unknown;
  approvedAtMs?: unknown;
  createdAtMs?: unknown;
  reserved?: unknown;
  tokens?: unknown;
};

export type NodesDeviceActionContext = {
  gatewayOpts: GatewayCallOptions;
  params: Record<string, unknown>;
  agentId?: string;
  sessionKey?: string;
  turnSourceChannel?: string;
  turnSourceTo?: string;
  turnSourceAccountId?: string;
  turnSourceThreadId?: string | number;
};

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/**
 * Is this computer online right now?
 *
 * `node.list` returns a row for every PAIRED computer as well as every
 * connected one -- an offline companion is present with `connected: false` --
 * so a row proves the pairing and never a live session. The flag is the only
 * honest test, and the listing and `forget` both read it through here so they
 * cannot drift: a computer the listing calls offline is exactly the one
 * `forget` may remove without asking anybody first.
 */
function isConnectedNode(node: NodeListNode | undefined): boolean {
  return node?.connected === true;
}

function isNodeRoleRow(row: PairedDeviceRow): boolean {
  if (row.role === "node") {
    return true;
  }
  return asArray(row.roles).includes("node");
}

/**
 * Is this pairing one of the user's computers rather than a browser or a phone?
 *
 * Two signals, in the order they can be trusted. A live session advertising
 * `sidekick.mode:*` is a companion, full stop. Otherwise the stored client id is
 * all there is, and `node-host` covers both the companion and the headless node
 * host -- they declare the same id, so a DISCONNECTED companion cannot be told
 * apart from a headless host until it connects and declares a mode. That is why
 * the listing labels rather than filters: dropping the ones we cannot place
 * would hide exactly the stale rows this action exists to find.
 */
function isSidekickCandidate(row: PairedDeviceRow, live: NodeListNode | undefined): boolean {
  if (isConnectedNode(live) && readSidekickModeFromCaps(live?.caps)) {
    return true;
  }
  return normalizeGatewayClientId(asString(row.clientId)) === GATEWAY_CLIENT_IDS.NODE_HOST;
}

/**
 * When was this computer last seen?
 *
 * The pairing stamps are the floor, shared with the failure messages that name
 * an offline computer (`shared/node-last-seen.ts`) so the two cannot drift.
 * The gateway's own disconnect stamp is better where it has one, and rides on
 * the `node.list` row: a machine that connected this morning and dropped ten
 * minutes ago has no pairing stamp saying so.
 */
function lastSeenMs(row: PairedDeviceRow, live: NodeListNode | undefined): number | undefined {
  return maxStamp(pairedLastSeenMs(row, asFiniteNumber(live?.connectedAtMs)), live?.disconnectedAtMs, live?.lastSeenMs);
}

function isoOrUndefined(ms: number | undefined): string | undefined {
  return ms === undefined ? undefined : new Date(ms).toISOString();
}

export type SidekickDeviceSummary = {
  device: string;
  /**
   * What to call this computer: the operator's label where there is one, else
   * the machine's own name (`shared/device-name.ts`). One name per computer
   * across the listing, the standing prompt line and the Devices page, so an
   * agent that reads one and a person who reads another are talking about the
   * same row.
   */
  name?: string;
  platform?: string;
  /**
   * The machine itself: `MacBook Air (Mac15,12), Apple M3, 16 GB`.
   *
   * The name says which computer and the platform says which operating system;
   * neither says what the machine can take on, which is what decides whether
   * suggesting a build, an encode or a local model there is sensible at all
   * (operator ruling 2026-09-11). Present for an offline computer too: the
   * pairing stored the phrase, so the listing can answer without the computer.
   *
   * Absent for one that never reported it -- an older companion, or a headless
   * node host.
   */
  hardware?: string;
  /**
   * Which physical machine this is, hashed (64 lowercase hex characters).
   *
   * Two rows carrying the same value are ONE computer that paired twice --
   * usually a clean reinstall, which mints a fresh keypair and so a fresh row
   * (mai, 2026-09-11). That is all it is for. It is a hash of a hardware
   * identifier the runtime never sees, it names nothing, and nothing routes,
   * gates or authorizes on it.
   *
   * Absent for a computer that never reported it -- an older companion, a
   * browser, or a headless node host.
   */
  machineId?: string;
  kind: "sidekick" | "node-host";
  connected: boolean;
  /**
   * The access this computer is on, in the standing line's own words:
   * `Change things: screen, act, files (Documents rw, Projects r)`.
   *
   * Rendered by the describer the standing line uses (operator ruling
   * 2026-09-07), because the mode alone is only half the answer: the boxes
   * ticked under it decide what a computer will accept, and an agent that reads
   * this listing should learn the same thing the prompt already tells it. The
   * shell name stays out; it is a clause of its own in the line, and not part
   * of what the connection grants.
   *
   * Absent for a computer that is offline or reports no mode. The ticks are a
   * live property of a session, so a disconnected row has none to report.
   */
  mode?: string;
  connectedSince?: string;
  lastSeen?: string;
};

/**
 * Merge the pairing store with the live registry into one row per computer.
 *
 * `node.list` already merges the two for nodes, but it carries neither the
 * stored client id (which is how a disconnected computer is recognised at all)
 * nor a last-seen stamp, so both calls are needed.
 */
export function buildSidekickDeviceList(params: { paired: unknown; nodes: NodeListNode[] }): {
  devices: SidekickDeviceSummary[];
  note: string;
} {
  const liveById = new Map(params.nodes.map((node) => [node.nodeId, node]));
  const rows = asArray((params.paired as { paired?: unknown } | undefined)?.paired) as PairedDeviceRow[];
  const devices: SidekickDeviceSummary[] = [];
  for (const row of rows) {
    const device = asString(row.deviceId);
    if (!device || row.reserved === true || !isNodeRoleRow(row)) {
      continue;
    }
    const live = liveById.get(device);
    if (!isSidekickCandidate(row, live)) {
      continue;
    }
    const connected = isConnectedNode(live);
    const access = connected ? describeSidekickAccessFromCaps(live?.caps) : undefined;
    devices.push({
      device,
      name: resolveShownDeviceName({
        label: asString(live?.label) ?? asString(row.label),
        displayName: asString(live?.displayName) ?? asString(row.displayName),
      }),
      platform: asString(live?.platform) ?? asString(row.platform),
      hardware: asString(live?.hardware) ?? asString(row.hardware),
      machineId: asString(live?.machineId) ?? asString(row.machineId),
      kind: access ? "sidekick" : "node-host",
      connected,
      mode: access,
      connectedSince: connected ? isoOrUndefined(asFiniteNumber(live?.connectedAtMs)) : undefined,
      lastSeen: connected ? undefined : isoOrUndefined(lastSeenMs(row, live)),
    });
  }
  devices.sort((a, b) => {
    if (a.connected !== b.connected) {
      return a.connected ? -1 : 1;
    }
    return (a.name ?? a.device).localeCompare(b.name ?? b.device);
  });
  return {
    devices,
    note: 'kind "node-host" is a computer that is not advertising a Sidekick mode: either a headless node host, or a companion that is currently disconnected.',
  };
}

async function listSidekickDevices(gatewayOpts: GatewayCallOptions) {
  const [paired, nodes] = await Promise.all([
    callGatewayTool("device.pair.list", gatewayOpts, {}),
    listNodes(gatewayOpts),
  ]);
  return buildSidekickDeviceList({ paired, nodes });
}

/**
 * Ask the user before a connected computer loses its pairing.
 *
 * Forgetting a disconnected row is tidying; forgetting a connected one takes a
 * working computer off the instance mid-session, so it goes through the same
 * approval the `run` action uses rather than a rule in the prompt. The tool
 * cannot be talked out of an approval the way a skill can.
 */
async function confirmForget(params: { ctx: NodesDeviceActionContext; node: NodeListNode }): Promise<void> {
  const name = resolveShownDeviceName(params.node) ?? params.node.nodeId;
  const approvalId = crypto.randomUUID();
  const approvalResult = await callGatewayTool(
    "exec.approval.request",
    { ...params.ctx.gatewayOpts, timeoutMs: FORGET_APPROVAL_TIMEOUT_MS + 5_000 },
    {
      id: approvalId,
      command: `nodes forget ${name} (${params.node.nodeId}) -- unpair this connected computer`,
      agentId: params.ctx.agentId,
      sessionKey: params.ctx.sessionKey,
      turnSourceChannel: params.ctx.turnSourceChannel,
      turnSourceTo: params.ctx.turnSourceTo,
      turnSourceAccountId: params.ctx.turnSourceAccountId,
      turnSourceThreadId: params.ctx.turnSourceThreadId,
      timeoutMs: FORGET_APPROVAL_TIMEOUT_MS,
    },
  );
  const decisionRaw =
    approvalResult && typeof approvalResult === "object"
      ? (approvalResult as { decision?: unknown }).decision
      : undefined;
  if (decisionRaw === "allow-once" || decisionRaw === "allow-always") {
    return;
  }
  if (decisionRaw === "deny") {
    throw new Error(`forget denied: the user kept ${name} paired`);
  }
  if (decisionRaw === undefined || decisionRaw === null) {
    throw new Error(`forget denied: nobody confirmed unpairing ${name} in time`);
  }
  throw new Error("forget denied: invalid approval decision");
}

/** The parameters that may name the device, in the order an error lists them. */
const DEVICE_NAMING_PARAMS = ["deviceId", "node", "device"] as const;

/**
 * Which paired device a `forget` or `rename` names.
 *
 * `deviceId` is the id the `devices` listing gives and the schema offers,
 * `node` is what every other action calls a computer, and `device` is the
 * older spelling these actions documented. Any of them is accepted; when more
 * than one is given they must land on the same device, since acting on one
 * while the caller meant the other is the mistake to refuse.
 */
async function resolveNamedDevice(ctx: NodesDeviceActionContext, action: "forget" | "rename"): Promise<NodeListNode> {
  const given = DEVICE_NAMING_PARAMS.flatMap((key) => {
    const value = readStringParam(ctx.params, key);
    return value ? [{ key, value }] : [];
  });
  if (given.length === 0) {
    throw new Error(
      `deviceId or node required: the device to ${action}, as deviceId (the id devices lists) or node (its name or id)`,
    );
  }
  const resolved = [];
  for (const entry of given) {
    resolved.push({ ...entry, node: await resolveNode(ctx.gatewayOpts, entry.value) });
  }
  const first = resolved[0];
  const other = resolved.find((entry) => entry.node.nodeId !== first.node.nodeId);
  if (other) {
    throw new Error(
      `${first.key} "${first.value}" and ${other.key} "${other.value}" name different devices; give one of them`,
    );
  }
  return first.node;
}

async function forgetSidekickDevice(ctx: NodesDeviceActionContext): Promise<AgentToolResult<unknown>> {
  const node = await resolveNamedDevice(ctx, "forget");
  const connected = isConnectedNode(node);
  if (connected) {
    await confirmForget({ ctx, node });
  }
  // `forget`, not `remove`: forgetting a pairing must not burn the computer's
  // device identity, or signing in again tomorrow leaves a second row for the
  // same machine. The dedicated method cannot mean anything else, where remove
  // means revoke unless a flag says otherwise (see infra/device-pairing.ts).
  await callGatewayTool("device.pair.forget", ctx.gatewayOpts, {
    deviceId: node.nodeId,
  });
  return jsonResult({
    forgot: node.nodeId,
    name: resolveShownDeviceName(node),
    wasConnected: connected,
    confirmed: connected,
    revoked: false,
    detail: connected
      ? "Pairing removed and the computer disconnected. It can pair again after a fresh sign-in."
      : "Pairing removed. The computer can pair again after a fresh sign-in.",
  });
}

/**
 * Give a paired computer or browser a name, or take its name off again.
 *
 * The page's Rename, through the same method, so it answers the same: a name
 * another paired device already shows is refused with that device's name, and
 * an empty `name` clears the label, which may come back numbered when another
 * device shows the machine's own name ("Brave on Windows (2)"). The answer is
 * the name the device now has, which is the name its standing line and `node`
 * use from here on.
 */
async function renameSidekickDevice(ctx: NodesDeviceActionContext): Promise<AgentToolResult<unknown>> {
  // Read whole, not through readStringParam, which reads "" as absent: an
  // empty name is how the label comes off.
  if (typeof ctx.params.name !== "string") {
    throw new Error('name required: the new name, or "" to give the device its own name back');
  }
  const node = await resolveNamedDevice(ctx, "rename");
  const renamed = await callGatewayTool<{ label?: unknown }>("device.pair.rename", ctx.gatewayOpts, {
    deviceId: node.nodeId,
    label: ctx.params.name,
  });
  const label = asString(renamed?.label);
  return jsonResult({
    renamed: node.nodeId,
    name: resolveShownDeviceName({ label, displayName: node.displayName }) ?? node.nodeId,
    ...(label ? {} : { labelCleared: true }),
  });
}

export async function runNodesDeviceAction(
  action: NodesDeviceAction,
  ctx: NodesDeviceActionContext,
): Promise<AgentToolResult<unknown>> {
  if (action === "devices") {
    return jsonResult(await listSidekickDevices(ctx.gatewayOpts));
  }
  if (action === "rename") {
    return await renameSidekickDevice(ctx);
  }
  return await forgetSidekickDevice(ctx);
}
