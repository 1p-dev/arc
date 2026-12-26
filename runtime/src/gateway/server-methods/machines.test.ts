import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NODE_SHELL_RUN_COMMAND } from "../../infra/node-commands.js";
import { setLockServiceDepsForTests } from "../../locks/service-state.js";
import { claimLock } from "../../locks/service.js";
import { stopLockService } from "../../locks/sweeper.js";
import { readLockClaim } from "../../locks/validate.js";
import { addMachine, setMachineSeatLimit } from "../../machines/service.js";
import { getPlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import type { NodeListNode } from "../../shared/node-list-types.js";
import { projectScopeOf } from "../method-project-scope.js";
import { ADMIN_SCOPE, authorizeOperatorScopesForMethod, isAdminOnlyMethod, isReadMethod } from "../method-scopes.js";
import { GATEWAY_CLIENT_IDS, GATEWAY_CLIENT_MODES } from "../protocol/client-info.js";
import {
  createMachinesHandlers,
  machinesHandlers,
  type MachinesGetResult,
  type MachinesListResult,
} from "./machines.js";
import type { GatewayClient } from "./types.js";

let scratch = "";
const NOW = 1_765_000_000_000;

const OPERATOR_CLIENT = {
  connect: {
    role: "operator",
    scopes: [ADMIN_SCOPE],
    client: { id: GATEWAY_CLIENT_IDS.CONTROL_UI, version: "1", platform: "web", mode: GATEWAY_CLIENT_MODES.UI },
  },
} as unknown as GatewayClient;

async function callHandler(
  handlers: ReturnType<typeof createMachinesHandlers>,
  method: string,
  params: Record<string, unknown>,
  client: GatewayClient | null = OPERATOR_CLIENT,
) {
  let result: { ok: boolean; payload?: unknown; error?: { code?: string; message?: string } } | undefined;
  const respond = (ok: boolean, payload?: unknown, error?: { code?: string; message?: string }) => {
    result = { ok, payload, error };
  };
  const handler = handlers[method];
  await handler({ params, respond, client, context: {} } as unknown as Parameters<typeof handler>[0]);
  if (!result) {
    throw new Error("handler did not respond");
  }
  return result;
}

const PAIRED_NODES: NodeListNode[] = [
  {
    nodeId: "node-wsl-1",
    displayName: "Workstation WSL",
    platform: "linux",
    hardware: "Custom PC, Ryzen 9, 64 GB",
    caps: ["sidekick:full-access"],
    commands: [NODE_SHELL_RUN_COMMAND],
    paired: true,
    connected: true,
  },
  {
    nodeId: "node-win-2",
    displayName: "Workstation Win",
    platform: "windows",
    hardware: "Custom PC, Ryzen 9, 64 GB",
    caps: [],
    commands: [],
    paired: true,
    connected: false,
  },
  {
    nodeId: "node-unlisted-3",
    displayName: "Laptop Mac",
    platform: "darwin",
    hardware: "MacBook Pro, Apple M4, 32 GB",
    caps: ["sidekick:full-access"],
    commands: [NODE_SHELL_RUN_COMMAND],
    paired: true,
    connected: true,
  },
];

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "machines-rpc-"));
  setPlayerOneDbPathForTests(path.join(scratch, "1p.db"));
  setLockServiceDepsForTests({
    now: () => NOW,
    deliver: async () => ({ deliveryId: "d", status: "queued" }),
  });
});

afterEach(() => {
  stopLockService();
  setLockServiceDepsForTests(null);
  setPlayerOneDbPathForTests(null);
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe("machines.* gateway methods", () => {
  it("classifies machines.list and machines.get as READ-scoped instance-wide handlers", () => {
    for (const method of ["machines.list", "machines.get"]) {
      expect(method in machinesHandlers, method).toBe(true);
      expect(isReadMethod(method), method).toBe(true);
      expect(isAdminOnlyMethod(method), method).toBe(false);
      expect(authorizeOperatorScopesForMethod(method, ["operator.read"]), method).toEqual({ allowed: true });
      expect(projectScopeOf(method), method).toEqual({ scope: "instance" });
    }
  });

  it("lists local, online/offline sidekick, ssh machines, unlisted computers, seats, and deduplicated runningCount", async () => {
    const deps = {
      now: () => NOW,
      sessionLabel: (key: string) => (key === "agent:agy-pc:acp:s1" ? "Build PR 1" : undefined),
    };
    await addMachine(
      {
        name: "dev-wsl",
        kind: "sidekick",
        nodeId: "node-wsl-1",
        setup: [{ name: "antigravity", kind: "harness", installed: true, signedIn: true, version: "1.5.30" }],
        notes: "Primary coding box",
      },
      "main",
      deps,
    );
    await addMachine(
      {
        name: "dev-win",
        kind: "sidekick",
        nodeId: "node-win-2",
        notes: "Windows box",
      },
      "main",
      deps,
    );
    await addMachine(
      {
        name: "build-srv",
        kind: "ssh",
        address: { host: "build.example.test", port: 22, user: "runner", keyRef: "vault:ssh-key-1" },
        notes: "SSH build host",
      },
      "main",
      deps,
    );

    // One held seat and one queued waiter on machine:dev-wsl (1-seat shared lock so the second queues).
    const firstClaim = readLockClaim({
      resource: "machine:dev-wsl",
      kind: "shared",
      seats: 1,
      reason: "coding turn",
      task: "T-1214",
    });
    if ("error" in firstClaim) {
      throw new Error(firstClaim.error);
    }
    await claimLock({ sessionKey: "agent:agy-pc:acp:s1", agentId: "agy-pc", arcTeam: "arc-runtime" }, firstClaim, {
      queue: true,
    });
    await claimLock(
      { sessionKey: "agent:agy-pc:acp:s-queued", agentId: "agy-pc", arcTeam: "arc-runtime" },
      firstClaim,
      { queue: true },
    );

    const handlers = createMachinesHandlers({
      now: () => NOW,
      sessionLabel: deps.sessionLabel,
      listNodes: async () => PAIRED_NODES,
      // s1 overlaps with the held seat (counted once); s2 is an unseated live turn (adds +1 -> total 2).
      liveSessionKeysByMachine: async () =>
        new Map([["dev-wsl", new Set(["agent:agy-pc:acp:s1", "agent:agy-pc:acp:s2"])]]),
      localPlatform: () => "linux",
    });

    const res = await callHandler(handlers, "machines.list", {});
    expect(res.ok).toBe(true);
    const payload = res.payload as MachinesListResult;
    expect(payload.now).toBe(NOW);
    expect(payload.machines.map((m) => m.name)).toEqual(["local", "build-srv", "dev-win", "dev-wsl"]);

    const local = payload.machines.find((m) => m.name === "local")!;
    expect(local).toMatchObject({
      kind: "local",
      online: true,
      connectionState: "online",
      platform: "linux",
      osLabel: "Linux",
      runningCount: 0,
      queuedCount: 0,
      seatLimit: null,
      seats: [],
    });

    const wsl = payload.machines.find((m) => m.name === "dev-wsl")!;
    expect(wsl).toMatchObject({
      kind: "sidekick",
      nodeId: "node-wsl-1",
      displayName: "Workstation WSL",
      online: true,
      connectionState: "online",
      platform: "linux",
      osLabel: "Linux",
      memoryGb: 64,
      cpu: "Ryzen 9",
      runningCount: 2,
      queuedCount: 1,
      seatLimit: null,
    });
    expect(wsl.seats).toEqual([
      expect.objectContaining({
        sessionKey: "agent:agy-pc:acp:s1",
        sessionLabel: "Build PR 1",
        agentId: "agy-pc",
        division: "arc-runtime",
        task: "T-1214",
      }),
    ]);

    const win = payload.machines.find((m) => m.name === "dev-win")!;
    expect(win).toMatchObject({
      kind: "sidekick",
      nodeId: "node-win-2",
      online: false,
      connectionState: "offline",
      osLabel: "Windows",
      runningCount: 0,
      seatLimit: null,
    });

    const ssh = payload.machines.find((m) => m.name === "build-srv")!;
    expect(ssh).toMatchObject({
      kind: "ssh",
      online: false,
      connectionState: "unprobed",
      address: { host: "build.example.test", port: 22, user: "runner", keyRef: "vault:ssh-key-1" },
      seatLimit: null,
    });

    expect(payload.unlistedComputers).toEqual([
      expect.objectContaining({
        nodeId: "node-unlisted-3",
        displayName: "Laptop Mac",
        connected: true,
        memoryGb: 32,
      }),
    ]);

    // Filter by harness keeps only dev-wsl.
    const filtered = await callHandler(handlers, "machines.list", { harness: "antigravity" });
    expect(filtered.ok).toBe(true);
    expect((filtered.payload as MachinesListResult).machines.map((m) => m.name)).toEqual(["dev-wsl"]);

    // Invalid filter fails cleanly.
    const badFilter = await callHandler(handlers, "machines.list", { agent: "bad agent!!" });
    expect(badFilter.ok).toBe(false);

    // Non-operator app and software callers are refused; internal loopback tool callers stay allowed.
    const nonOwnerApp = {
      connect: { client: { id: GATEWAY_CLIENT_IDS.CONTROL_UI } },
      internal: { app: { source: "workspace", name: "other-app", mintedByOwner: false } },
    } as unknown as GatewayClient;
    const loopbackTool = {
      connect: {
        role: "operator",
        scopes: [ADMIN_SCOPE],
        client: { id: GATEWAY_CLIENT_IDS.GATEWAY_CLIENT, displayName: "Player One Internal Network" },
      },
    } as unknown as GatewayClient;
    expect((await callHandler(handlers, "machines.list", {}, null)).ok).toBe(false);
    expect((await callHandler(handlers, "machines.list", {}, nonOwnerApp)).ok).toBe(false);
    expect((await callHandler(handlers, "machines.get", { name: "dev-wsl" }, nonOwnerApp)).ok).toBe(false);
    expect((await callHandler(handlers, "machines.list", {}, loopbackTool)).ok).toBe(true);
  });

  it("gets one machine by name, surfaces damaged rows via handle, and refuses unknown or invalid names", async () => {
    const deps = { now: () => NOW, sessionLabel: () => undefined };
    await addMachine({ name: "dev-wsl", kind: "sidekick", nodeId: "node-wsl-1", notes: "WSL" }, "main", deps);
    await setMachineSeatLimit("dev-wsl", 12, "operator", deps);

    // Plant a damaged row (bypasses normal validation with an invalid ssh host).
    const db = getPlayerOneDb();
    db.exec("PRAGMA ignore_check_constraints = ON");
    db.prepare(
      `INSERT INTO machines (name, kind, host, port, user, key_ref, setup_json, room_json, notes, created_by, created_at, updated_by, updated_at, node_id)
       VALUES (?, 'ssh', 'bad host!', 22, 'u', 'vault:k', '[]', NULL, '', 'main', ?, 'main', ?, NULL)`,
    ).run("broken-box", NOW, NOW);
    db.exec("PRAGMA ignore_check_constraints = OFF");

    const handlers = createMachinesHandlers({
      now: () => NOW,
      listNodes: async () => PAIRED_NODES,
      liveSessionKeysByMachine: async () => new Map(),
      localPlatform: () => "linux",
    });

    const got = await callHandler(handlers, "machines.get", { name: "dev-wsl" });
    expect(got.ok).toBe(true);
    expect((got.payload as MachinesGetResult).machine).toMatchObject({
      name: "dev-wsl",
      kind: "sidekick",
      online: true,
      connectionState: "online",
      seatLimit: 12,
    });

    const damaged = await callHandler(handlers, "machines.get", { name: "broken-box" });
    expect(damaged.ok).toBe(true);
    expect((damaged.payload as MachinesGetResult).machine).toMatchObject({
      name: "broken-box",
      kind: "damaged",
      online: false,
      connectionState: "damaged",
    });
    expect((damaged.payload as MachinesGetResult).machine.damage).toBeTruthy();

    expect((await callHandler(handlers, "machines.get", { name: "no-such-box" })).ok).toBe(false);
    expect((await callHandler(handlers, "machines.get", { name: "bad name!" })).ok).toBe(false);
  });
});
