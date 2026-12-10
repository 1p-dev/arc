import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearConfigCache } from "../config/io.js";
import type { GatewayClient } from "../gateway/server-methods/types.js";
import { createFilePermissionRequestPendingStore, createPermissionRequestHost } from "../permission-requests/host.js";
import {
  configurePermissionRequests,
  raisePermissionRequest,
  resetPermissionRequestsForTests,
  resolvePermissionRequest,
  restorePendingPermissionRequests,
} from "../permission-requests/registry.js";
import { captureEnv } from "../test-utils/env.js";
import {
  readAgentOutsideRelayTargets,
  readAgentTrustedRelayHooks,
  registerOutsideRelayTargetsRpcs,
  writeAgentOutsideRelayTargets,
  writeAgentTrustedRelayHooks,
} from "./outside-relay-targets.js";

const envKeys = [
  "HOME",
  "PLAYER_ONE_STATE_DIR",
  "PLAYER_ONE_CONFIG_PATH",
  "PLAYER_ONE_HOME",
  "PLAYER_ONE_CONFIG_DIR",
  "PLAYER_ONE_AGENT_FILES",
];

const LEAD_A = "agent:local-lead:subagent:a2a-platform-lead";
const LEAD_B = "agent:ops:subagent:a2a-ops-lead";

describe("per-agent outsideRelayTargets RPC, writer, and persisted card restore", () => {
  let envSnapshot: ReturnType<typeof captureEnv>;
  let root: string;
  let configPath: string;
  let pendingPath: string;

  function writeDiskConfig(cfg: Record<string, unknown>): void {
    fs.writeFileSync(configPath, `${JSON.stringify(cfg, null, 2)}\n`);
    clearConfigCache();
  }

  function persisted(): Record<string, any> {
    return JSON.parse(fs.readFileSync(configPath, "utf8")) as Record<string, any>;
  }

  beforeEach(() => {
    envSnapshot = captureEnv(envKeys);
    for (const key of envKeys) {
      delete process.env[key];
    }
    root = fs.mkdtempSync(path.join(os.tmpdir(), "outside-relay-targets-"));
    process.env.HOME = path.join(root, "home");
    process.env.PLAYER_ONE_STATE_DIR = path.join(root, "state");
    fs.mkdirSync(process.env.PLAYER_ONE_STATE_DIR, { recursive: true });
    configPath = path.join(process.env.PLAYER_ONE_STATE_DIR, "1p.json");
    pendingPath = path.join(process.env.PLAYER_ONE_STATE_DIR, "permission-requests-pending.json");
    process.env.PLAYER_ONE_CONFIG_PATH = configPath;
    writeDiskConfig({
      agents: {
        defaults: { outsideRelayTargets: [LEAD_B] },
        list: [
          { id: "main", default: true, workspace: path.join(root, "ws-main") },
          { id: "local-lead", workspace: path.join(root, "ws-local-lead") },
          { id: "engram", workspace: path.join(root, "ws-engram") },
        ],
      },
    });
    resetPermissionRequestsForTests();
  });

  afterEach(() => {
    resetPermissionRequestsForTests();
    clearConfigCache();
    envSnapshot.restore();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("reads, writes, blocks defaults with [], and clears with null through the Agents page RPCs", async () => {
    const handlers = new Map<
      string,
      (ctx: {
        params?: unknown;
        client?: GatewayClient | null;
        respond: (ok: boolean, payload?: unknown) => void;
      }) => unknown
    >();
    registerOutsideRelayTargetsRpcs({
      registerGatewayMethod: (name, handler) => handlers.set(name, handler),
    });

    const call = async (method: string, params: Record<string, unknown>, client?: GatewayClient | null) => {
      let result: { ok: boolean; payload?: any } | undefined;
      await handlers.get(method)!({
        params,
        client,
        respond: (ok, payload) => {
          result = { ok, payload };
        },
      });
      return result!;
    };

    // Unset agent returns targets: null and defaults from agents.defaults.
    const initial = await call("agent.outsideRelayTargets.get", { agentId: "local-lead" });
    expect(initial).toEqual({
      ok: true,
      payload: { agentId: "local-lead", targets: null, defaults: [LEAD_B] },
    });

    // Set normalized canonical list (case folded, deduplicated).
    const setRes = await call("agent.outsideRelayTargets.set", {
      agentId: "local-lead",
      targets: [LEAD_A.toUpperCase(), LEAD_A],
    });
    expect(setRes).toEqual({
      ok: true,
      payload: { agentId: "local-lead", targets: [LEAD_A], defaults: [LEAD_B], changed: true },
    });
    expect(persisted().agents.list.find((a: any) => a.id === "local-lead").outsideRelayTargets).toEqual([LEAD_A]);

    // Explicit empty array overrides defaults.
    const blockRes = await call("agent.outsideRelayTargets.set", { agentId: "local-lead", targets: [] });
    expect(blockRes.ok).toBe(true);
    expect(blockRes.payload.targets).toEqual([]);
    expect(persisted().agents.list.find((a: any) => a.id === "local-lead").outsideRelayTargets).toEqual([]);

    // Null clears per-agent override cleanly.
    const clearRes = await call("agent.outsideRelayTargets.set", { agentId: "local-lead", targets: null });
    expect(clearRes.ok).toBe(true);
    expect(clearRes.payload.targets).toBeNull();
    expect(persisted().agents.list.find((a: any) => a.id === "local-lead").outsideRelayTargets).toBeUndefined();

    // Invalid targets, engram, and unknown agents are refused without writing.
    const badTarget = await call("agent.outsideRelayTargets.set", {
      agentId: "local-lead",
      targets: ["agent:main:main"],
    });
    expect(badTarget.ok).toBe(false);
    expect(badTarget.payload.error).toBe("invalid_targets");

    const engram = await call("agent.outsideRelayTargets.set", { agentId: "engram", targets: [LEAD_A] });
    expect(engram.ok).toBe(false);
    expect(engram.payload.error).toBe("protected_system_agent");

    const missing = await call("agent.outsideRelayTargets.get", { agentId: "does-not-exist" });
    expect(missing.ok).toBe(false);
    expect(missing.payload.error).toBe("agent_not_found");

    // Defence in depth: an agent gateway-client connection is refused structurally.
    const fromAgent = await call("agent.outsideRelayTargets.set", { agentId: "local-lead", targets: [LEAD_A] }, {
      connect: { client: { id: "gateway-client", mode: "backend", displayName: "agent" } },
    } as unknown as GatewayClient);
    expect(fromAgent.ok).toBe(false);
    expect(fromAgent.payload.error).toBe("operator_only");
    expect(persisted().agents.list.find((a: any) => a.id === "local-lead").outsideRelayTargets).toBeUndefined();
  });

  it("rehydrates a valid pending outside-relay-targets card across restart and drops a tampered one", async () => {
    const installHost = () => {
      const store = createFilePermissionRequestPendingStore({ filePath: pendingPath });
      configurePermissionRequests(
        createPermissionRequestHost({
          appendSystemEntry: vi.fn(async () => ({ ok: true })),
          deliverSystemSessionInput: vi.fn(async () => ({ ok: true })),
          store,
          log: { info: () => {}, warn: () => {}, error: () => {} },
        }),
      );
    };

    installHost();
    const raised = await raisePermissionRequest({
      requesterId: "main",
      targetId: "local-lead",
      change: { kind: "outside-relay-targets", targets: [LEAD_A], expectedPrevious: null },
      sessionKey: "agent:main:dashboard:11111111-1111-4111-8111-111111111111",
    });
    expect(raised.ok).toBe(true);
    if (!raised.ok) {
      return;
    }

    // Tamper with the persisted target on disk -> restore must drop it fail-closed.
    const stored = JSON.parse(fs.readFileSync(pendingPath, "utf8"));
    const tampered = structuredClone(stored);
    tampered.pending[0].change.targets = [LEAD_B];
    fs.writeFileSync(pendingPath, JSON.stringify(tampered, null, 2));

    resetPermissionRequestsForTests();
    installHost();
    const tamperedRestore = await restorePendingPermissionRequests();
    expect(tamperedRestore).toEqual({ restored: 0, expired: 0 });
    const tamperedApprove = await resolvePermissionRequest({
      id: raised.record.id,
      decision: "approve",
      resolvedBy: "operator",
    });
    expect(tamperedApprove.ok).toBe(false);
    expect(readAgentOutsideRelayTargets("local-lead")).toMatchObject({ ok: true, targets: null });

    // Untampered persisted record restores cleanly and applies on Approve.
    fs.writeFileSync(pendingPath, JSON.stringify(stored, null, 2));
    resetPermissionRequestsForTests();
    installHost();
    const cleanRestore = await restorePendingPermissionRequests();
    expect(cleanRestore).toEqual({ restored: 1, expired: 0 });
    const okApprove = await resolvePermissionRequest({
      id: raised.record.id,
      decision: "approve",
      resolvedBy: "operator",
    });
    expect(okApprove.ok).toBe(true);
    expect(readAgentOutsideRelayTargets("local-lead")).toMatchObject({ ok: true, targets: [LEAD_A] });

    // Sanity check direct writer refuses stale expectedPrevious.
    const staleWrite = await writeAgentOutsideRelayTargets({
      agentId: "local-lead",
      targets: [LEAD_B],
      expectedPrevious: null,
      label: "test-stale",
    });
    expect(staleWrite.ok).toBe(false);
    if (!staleWrite.ok) {
      expect(staleWrite.error).toBe("stale_request");
    }
  });

  it("refuses raising an outside-relay-targets card with stale expectedPrevious and drops a restored card whose target list moved on disk", async () => {
    const installHost = () => {
      const store = createFilePermissionRequestPendingStore({ filePath: pendingPath });
      configurePermissionRequests(
        createPermissionRequestHost({
          appendSystemEntry: vi.fn(async () => ({ ok: true })),
          deliverSystemSessionInput: vi.fn(async () => ({ ok: true })),
          store,
          log: { info: () => {}, warn: () => {}, error: () => {} },
        }),
      );
    };

    installHost();

    // Raise-time checkChange rejects stale expectedPrevious before any card is created.
    const staleRaise = await raisePermissionRequest({
      requesterId: "main",
      targetId: "local-lead",
      change: { kind: "outside-relay-targets", targets: [LEAD_A], expectedPrevious: [LEAD_B] },
      sessionKey: "agent:main:dashboard:11111111-1111-4111-8111-111111111111",
    });
    expect(staleRaise.ok).toBe(false);

    // Raise a valid card, then change the agent's outsideRelayTargets on disk before restart restore.
    const raised = await raisePermissionRequest({
      requesterId: "main",
      targetId: "local-lead",
      change: { kind: "outside-relay-targets", targets: [LEAD_A], expectedPrevious: null },
      sessionKey: "agent:main:dashboard:11111111-1111-4111-8111-111111111111",
    });
    expect(raised.ok).toBe(true);
    if (!raised.ok) {
      return;
    }

    writeDiskConfig({
      agents: {
        defaults: { outsideRelayTargets: [LEAD_B] },
        list: [
          { id: "main", default: true, workspace: path.join(root, "ws-main") },
          { id: "local-lead", workspace: path.join(root, "ws-local-lead"), outsideRelayTargets: [LEAD_B] },
          { id: "engram", workspace: path.join(root, "ws-engram") },
        ],
      },
    });

    resetPermissionRequestsForTests();
    installHost();
    const restored = await restorePendingPermissionRequests();
    expect(restored).toEqual({ restored: 0, expired: 0 });
    const approveAfterMove = await resolvePermissionRequest({
      id: raised.record.id,
      decision: "approve",
      resolvedBy: "operator",
    });
    expect(approveAfterMove.ok).toBe(false);
    expect(readAgentOutsideRelayTargets("local-lead")).toMatchObject({ ok: true, targets: [LEAD_B] });
  });

  it("rehydrates a valid pending trusted-relay-hooks card across restart, drops a tampered or stale one, and applies on Approve", async () => {
    const HOOK_A = "webhook:whk_4ee1697683f520874409db9f";
    const HOOK_B = "mapping:grafana-alerts";
    const installHost = () => {
      const store = createFilePermissionRequestPendingStore({ filePath: pendingPath });
      configurePermissionRequests(
        createPermissionRequestHost({
          appendSystemEntry: vi.fn(async () => ({ ok: true })),
          deliverSystemSessionInput: vi.fn(async () => ({ ok: true })),
          store,
          log: { info: () => {}, warn: () => {}, error: () => {} },
        }),
      );
    };

    installHost();
    const staleRaise = await raisePermissionRequest({
      requesterId: "main",
      targetId: "local-lead",
      change: { kind: "trusted-relay-hooks", hooks: [HOOK_A], expectedPrevious: [HOOK_B] },
      sessionKey: "agent:main:dashboard:11111111-1111-4111-8111-111111111111",
    });
    expect(staleRaise.ok).toBe(false);

    const raised = await raisePermissionRequest({
      requesterId: "main",
      targetId: "local-lead",
      change: { kind: "trusted-relay-hooks", hooks: [HOOK_A], expectedPrevious: null },
      sessionKey: "agent:main:dashboard:11111111-1111-4111-8111-111111111111",
    });
    expect(raised.ok).toBe(true);
    if (!raised.ok) {
      return;
    }

    // Tamper with persisted hooks -> restore drops fail-closed.
    const stored = JSON.parse(fs.readFileSync(pendingPath, "utf8"));
    const tampered = structuredClone(stored);
    tampered.pending[0].change.hooks = [HOOK_B];
    fs.writeFileSync(pendingPath, JSON.stringify(tampered, null, 2));

    resetPermissionRequestsForTests();
    installHost();
    expect(await restorePendingPermissionRequests()).toEqual({ restored: 0, expired: 0 });
    expect(readAgentTrustedRelayHooks("local-lead")).toMatchObject({ ok: true, hooks: null });

    // Clean restore applies on Approve.
    fs.writeFileSync(pendingPath, JSON.stringify(stored, null, 2));
    resetPermissionRequestsForTests();
    installHost();
    expect(await restorePendingPermissionRequests()).toEqual({ restored: 1, expired: 0 });
    const approved = await resolvePermissionRequest({
      id: raised.record.id,
      decision: "approve",
      resolvedBy: "operator",
    });
    expect(approved.ok).toBe(true);
    expect(readAgentTrustedRelayHooks("local-lead")).toMatchObject({ ok: true, hooks: [HOOK_A] });

    // Direct writer refuses stale expectedPrevious and engram.
    const staleWrite = await writeAgentTrustedRelayHooks({
      agentId: "local-lead",
      hooks: [HOOK_B],
      expectedPrevious: null,
      label: "test-stale-hooks",
    });
    expect(staleWrite.ok).toBe(false);
    if (!staleWrite.ok) {
      expect(staleWrite.error).toBe("stale_request");
    }
    const engramWrite = await writeAgentTrustedRelayHooks({
      agentId: "engram",
      hooks: [HOOK_A],
      label: "test-engram-hooks",
    });
    expect(engramWrite.ok).toBe(false);
    if (!engramWrite.ok) {
      expect(engramWrite.error).toBe("protected_system_agent");
    }
  });
});
