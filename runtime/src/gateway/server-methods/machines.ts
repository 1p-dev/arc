import { getAcpSessionManager } from "../../acp/control-plane/manager.js";
import { listAcpSessionEntries } from "../../acp/runtime/session-meta.js";
import { listAgentHarnesses } from "../../agents/agent-harness/store.js";
import { loadConfig } from "../../config/config.js";
import { computerForModel, unlistedComputers } from "../../machines/paired.js";
import { platformOf } from "../../machines/platform.js";
import {
  getMachineView,
  listMachineViews,
  type MachineDeps,
  type MachineView,
  type Seat,
} from "../../machines/service.js";
import { listMachines } from "../../machines/store.js";
import {
  LOCAL_MACHINE_NAME,
  type MachineRecord,
  type Room,
  type SetupEntry,
  type SshAddress,
} from "../../machines/types.js";
import { isMachineRefusal, readMachineFilters, readMachineName } from "../../machines/validate.js";
import { parseAgentSessionKey } from "../../routing/session-key.js";
import type { NodeListNode } from "../../shared/node-list-types.js";
import { isChatGenerationTrashed } from "../../trash/store.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import { loadSessionEntry } from "../session-utils.lookup.js";
import { isInternalLoopbackToolCaller, isOwnerOperatorCaller } from "./agent-config-writer.js";
import { listMergedNodes } from "./nodes-merged.js";
import type { GatewayRequestContext, GatewayRequestHandlers } from "./types.js";

/**
 * `machines.*`: READ-scoped gateway views of the 1p.db `machines` registry
 * (`machines/store.ts` via `machines/service.ts`) joined with live paired
 * Sidekick node state, held/queued `machine:<name>` lock seats, and live ACP
 * harness sessions.
 */

export type MachineConnectionState = "online" | "offline" | "unprobed" | "damaged";

export type MachineSeatSummary = {
  claimId: string;
  sessionKey: string;
  sessionLabel?: string;
  agentId: string;
  division?: string;
  task?: string;
  reason: string;
  kind: "exclusive" | "shared";
  expiresAt: number;
};

export type MachineListItem = {
  name: string;
  kind: MachineRecord["kind"];
  nodeId?: string;
  displayName?: string;
  online: boolean;
  connectionState: MachineConnectionState;
  platform?: string;
  osLabel?: string;
  hardware?: string;
  memoryGb?: number;
  cpu?: string;
  runsCommands?: boolean;
  address?: SshAddress;
  damage?: string;
  setup: SetupEntry[];
  room?: Room;
  notes: string;
  runningCount: number;
  queuedCount: number;
  seatLimit: number | null;
  seats: MachineSeatSummary[];
};

export type UnlistedPairedComputer = {
  nodeId: string;
  displayName: string;
  connected: boolean;
  platform?: string;
  hardware?: string;
  memoryGb?: number;
  cpu?: string;
  access?: string;
  runsCommands?: boolean;
};

export type MachinesListResult = {
  now: number;
  machines: MachineListItem[];
  unlistedComputers: UnlistedPairedComputer[];
};

export type MachinesGetResult = {
  now: number;
  machine: MachineListItem;
};

export type MachinesGatewayDeps = {
  now?: () => number;
  sessionLabel?: (sessionKey: string) => string | undefined;
  listNodes?: (nodeRegistry: GatewayRequestContext["nodeRegistry"] | undefined) => Promise<NodeListNode[]>;
  liveSessionKeysByMachine?: () => Promise<Map<string, Set<string>>>;
  localPlatform?: () => string;
};

function defaultSessionLabel(sessionKey: string): string | undefined {
  try {
    const label = loadSessionEntry(sessionKey).entry?.label;
    return typeof label === "string" && label.trim() ? label.trim() : undefined;
  } catch {
    return undefined;
  }
}

function isTrashed(sessionKey: string, sessionId: string): boolean {
  try {
    return isChatGenerationTrashed(sessionKey, sessionId);
  } catch {
    return false;
  }
}

async function defaultLiveSessionKeysByMachine(): Promise<Map<string, Set<string>>> {
  const byMachine = new Map<string, Set<string>>();
  try {
    const cfg = loadConfig();
    const harnesses = listAgentHarnesses();
    const machineByAgent = new Map<string, string>();
    for (const row of harnesses) {
      machineByAgent.set(row.agentId.trim().toLowerCase(), row.machine?.trim().toLowerCase() || LOCAL_MACHINE_NAME);
    }
    const manager = getAcpSessionManager();
    const entries = await listAcpSessionEntries({ cfg });
    for (const { sessionKey, entry } of entries) {
      if (!entry || isTrashed(sessionKey, entry.sessionId)) {
        continue;
      }
      if (!manager.hasLiveTurn(sessionKey)) {
        continue;
      }
      const agentId = parseAgentSessionKey(sessionKey)?.agentId?.trim().toLowerCase();
      const machineName = (agentId && machineByAgent.get(agentId)) || LOCAL_MACHINE_NAME;
      const set = byMachine.get(machineName) ?? new Set<string>();
      set.add(sessionKey.trim().toLowerCase());
      byMachine.set(machineName, set);
    }
  } catch {
    // Best-effort live session join: seats from the lock pool still show.
  }
  return byMachine;
}

function osLabelForPlatform(raw: string | undefined): string | undefined {
  const normalized = platformOf(raw);
  if (normalized === "windows") {
    return "Windows";
  }
  if (normalized === "macos") {
    return "macOS";
  }
  if (normalized === "linux") {
    return "Linux";
  }
  const trimmed = raw?.trim();
  return trimmed ? trimmed : undefined;
}

function seatSummaryOf(seat: Seat): MachineSeatSummary {
  return {
    claimId: seat.claimId,
    sessionKey: seat.session,
    ...(seat.sessionLabel ? { sessionLabel: seat.sessionLabel } : {}),
    agentId: seat.agent,
    ...(seat.division ? { division: seat.division } : {}),
    ...(seat.task ? { task: seat.task } : {}),
    reason: seat.reason,
    kind: seat.kind,
    expiresAt: seat.expiresAt,
  };
}

function runningCountFor(view: MachineView, liveKeys: ReadonlySet<string> | undefined): number {
  const seen = new Set<string>();
  for (const seat of view.seats) {
    seen.add(seat.session.trim().toLowerCase());
  }
  if (liveKeys) {
    for (const key of liveKeys) {
      seen.add(key.trim().toLowerCase());
    }
  }
  return seen.size;
}

function formatMachineItem(
  view: MachineView,
  nodesById: ReadonlyMap<string, NodeListNode>,
  liveKeysByMachine: ReadonlyMap<string, Set<string>>,
  localPlatform: string,
): MachineListItem {
  const { machine } = view;
  const seats = view.seats.map(seatSummaryOf);
  const runningCount = runningCountFor(view, liveKeysByMachine.get(machine.name));
  const base = {
    name: machine.name,
    kind: machine.kind,
    setup: machine.setup,
    ...(machine.room ? { room: machine.room } : {}),
    notes: machine.notes,
    runningCount,
    queuedCount: view.queued,
    seatLimit: machine.seatLimit ?? null,
    seats,
  };

  if (machine.kind === "local") {
    return {
      ...base,
      displayName: LOCAL_MACHINE_NAME,
      online: true,
      connectionState: "online",
      platform: localPlatform,
      osLabel: osLabelForPlatform(localPlatform),
    };
  }

  if (machine.kind === "sidekick") {
    const node = nodesById.get(machine.nodeId);
    const info = node ? computerForModel(node) : undefined;
    const online = info?.connected === true;
    return {
      ...base,
      nodeId: machine.nodeId,
      displayName: info?.computer ?? machine.name,
      online,
      connectionState: online ? "online" : "offline",
      ...(info?.platform ? { platform: info.platform } : {}),
      ...(info?.platform ? { osLabel: osLabelForPlatform(info.platform) } : {}),
      ...(info?.hardware ? { hardware: info.hardware } : {}),
      ...(info?.memoryGb !== undefined ? { memoryGb: info.memoryGb } : {}),
      ...(info?.cpu ? { cpu: info.cpu } : {}),
      ...(info?.runsCommands !== undefined ? { runsCommands: info.runsCommands } : {}),
    };
  }

  if (machine.kind === "ssh") {
    return {
      ...base,
      displayName: machine.name,
      online: false,
      connectionState: "unprobed",
      address: machine.address,
    };
  }

  return {
    ...base,
    displayName: machine.name,
    online: false,
    connectionState: "damaged",
    damage: machine.damage,
  };
}

function formatUnlistedComputer(node: NodeListNode): UnlistedPairedComputer {
  const info = computerForModel(node);
  return {
    nodeId: info.node,
    displayName: info.computer,
    connected: info.connected,
    ...(info.platform ? { platform: info.platform } : {}),
    ...(info.hardware ? { hardware: info.hardware } : {}),
    ...(info.memoryGb !== undefined ? { memoryGb: info.memoryGb } : {}),
    ...(info.cpu ? { cpu: info.cpu } : {}),
    ...(info.access ? { access: info.access } : {}),
    ...(info.runsCommands !== undefined ? { runsCommands: info.runsCommands } : {}),
  };
}

export function createMachinesHandlers(overrides: MachinesGatewayDeps = {}): GatewayRequestHandlers {
  const nowFn = overrides.now ?? Date.now;
  const machineDeps: MachineDeps = {
    now: nowFn,
    sessionLabel: overrides.sessionLabel ?? defaultSessionLabel,
  };
  const listNodesFn = overrides.listNodes ?? listMergedNodes;
  const liveSessionsFn = overrides.liveSessionKeysByMachine ?? defaultLiveSessionKeysByMachine;
  const localPlatformFn = overrides.localPlatform ?? (() => process.platform);

  return {
    "machines.list": async ({ params, respond, client, context }) => {
      if (!isOwnerOperatorCaller(client) && !isInternalLoopbackToolCaller(client)) {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.INVALID_REQUEST, "Reading machines requires an operator or internal tool connection.", {
            details: { code: "operator_only" },
          }),
        );
        return;
      }
      const filters = readMachineFilters(params);
      if (isMachineRefusal(filters)) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, filters.error));
        return;
      }
      try {
        const now = nowFn();
        const [nodes, liveKeysByMachine] = await Promise.all([listNodesFn(context?.nodeRegistry), liveSessionsFn()]);
        const nodesById = new Map(nodes.map((node) => [node.nodeId, node]));
        const views = listMachineViews(filters, machineDeps);
        const localPlatform = localPlatformFn();
        const machines = views.map((view) => formatMachineItem(view, nodesById, liveKeysByMachine, localPlatform));
        const unlisted = unlistedComputers(nodes, listMachines()).map(formatUnlistedComputer);
        const payload: MachinesListResult = { now, machines, unlistedComputers: unlisted };
        respond(true, payload, undefined);
      } catch (err) {
        respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
      }
    },

    "machines.get": async ({ params, respond, client, context }) => {
      if (!isOwnerOperatorCaller(client) && !isInternalLoopbackToolCaller(client)) {
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.INVALID_REQUEST,
            "Reading a machine requires an operator or internal tool connection.",
            {
              details: { code: "operator_only" },
            },
          ),
        );
        return;
      }
      const name = readMachineName(params.name);
      if (isMachineRefusal(name)) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, name.error));
        return;
      }
      try {
        const now = nowFn();
        const view = getMachineView(name, machineDeps);
        if (!view) {
          respond(
            false,
            undefined,
            errorShape(
              ErrorCodes.INVALID_REQUEST,
              `There is no machine called ${name}. machines.list shows the ones there are.`,
            ),
          );
          return;
        }
        const [nodes, liveKeysByMachine] = await Promise.all([
          view.machine.kind === "sidekick" ? listNodesFn(context?.nodeRegistry) : Promise.resolve([]),
          liveSessionsFn(),
        ]);
        const nodesById = new Map(nodes.map((node) => [node.nodeId, node]));
        const machine = formatMachineItem(view, nodesById, liveKeysByMachine, localPlatformFn());
        const payload: MachinesGetResult = { now, machine };
        respond(true, payload, undefined);
      } catch (err) {
        respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
      }
    },
  };
}

export const machinesHandlers: GatewayRequestHandlers = createMachinesHandlers();
