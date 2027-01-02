/**
 * The gateway's side of permission requests: who an agent is, what can be
 * asked for, how an approved change is applied, and the bell.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nameAgentsForTests, useAgentCardStoreForTests } from "../../test/helpers/agent-cards.js";
import type { MemoryCopyChange } from "../canon/permission-requests-memory.js";
import type { PoolAssignRequestChange } from "../canon/permission-requests-pool-assign.js";
import type { PermissionRequestChange } from "../canon/permission-requests.js";
import type { PermissionRequestRecord } from "./registry.js";

const mocks = vi.hoisted(() => ({
  entries: {} as Record<string, Record<string, unknown>>,
  defaultSandbox: undefined as unknown,
  owners: {} as Record<string, string>,
  applyTools: vi.fn(async () => ({})),
  applyType: vi.fn(async () => {}),
  applyShares: vi.fn(async () => {}),
  setAdmin: vi.fn(async () => {}),
  askOperator: vi.fn(async () => ({})),
  cancelByKey: vi.fn(async () => ({ ok: true })),
  workspaces: new Set<string>(["ws-docs"]),
  applyMemory: vi.fn(async () => {}),
  applyPoolAssign: vi.fn(async () => {}),
}));

vi.mock("../agents/tools/rpc.js", () => ({
  readAgentEntry: async (id: string) => mocks.entries[id] ?? null,
  readAgentEntryWithDefaults: async (id: string) => {
    const entry = mocks.entries[id];
    return entry ? { entry, defaultSandbox: mocks.defaultSandbox } : null;
  },
  applyAgentToolRequest: mocks.applyTools,
  applyAgentTypeRequest: mocks.applyType,
  agentTypeRequestRefusal: async (id: string) => (id === "website" ? "it is sandboxed" : null),
  isKnownToolName: (name: string) => ["web_fetch", "exec", "browser"].includes(name),
}));
vi.mock("../agents/sandbox/ownership.js", () => ({ getAgentOwner: (id: string) => mocks.owners[id] ?? null }));
vi.mock("../agents/sandbox/workspace-shares.js", () => ({ applyWorkspaceShares: mocks.applyShares }));
vi.mock("../agents/sandbox/admin-rights.js", () => ({ setSandboxAdminRights: mocks.setAdmin }));
vi.mock("../workspaces/manager.js", async (importOriginal) => ({
  // The rest of the module stays real: the share kind's apply path imports it (sharing/files).
  ...(await importOriginal<typeof import("../workspaces/manager.js")>()),
  workspaceGet: async (id: string) => (mocks.workspaces.has(id) ? { id, localPath: `/w/${id}` } : null),
}));
vi.mock("../memory-providers/accounts/requests.js", () => ({ applyMemoryRequest: mocks.applyMemory }));
vi.mock("../agents/routing/pool-assign-request.js", () => ({ applyPoolAssignRequest: mocks.applyPoolAssign }));
vi.mock("../channels/operator/registry.js", () => ({
  askOperator: mocks.askOperator,
  cancelOperatorRequestByDedupeKey: mocks.cancelByKey,
}));

const { createFilePermissionRequestPendingStore, createPermissionRequestHost } = await import("./host.js");
const { loadExecApprovals, saveExecApprovals } = await import("../infra/exec-approvals.js");

function record(overrides: Partial<PermissionRequestRecord>): PermissionRequestRecord {
  return {
    id: "req-1",
    requesterId: "main",
    requesterName: "Nova",
    targetId: "helper",
    targetName: "Helper",
    change: { kind: "mode", mode: "everything" },
    question: "Nova asks to let Helper use Everything",
    asked: "let Helper use Everything",
    reason: "it builds the site",
    sessionKey: "agent:main:main",
    status: "pending",
    createdAtMs: 0,
    expiresAtMs: 1,
    ...overrides,
  };
}

const host = createPermissionRequestHost({
  appendSystemEntry: vi.fn(async () => ({})),
  deliverSystemSessionInput: vi.fn(async () => ({})),
  log: { info: vi.fn(), warn: vi.fn() },
});

describe("who an agent is", () => {
  useAgentCardStoreForTests();

  beforeEach(() => {
    // Its name is its contact card's; the registration's copy is not read.
    nameAgentsForTests({ main: "Nova" });
    mocks.entries = {
      main: { id: "main", name: "Stale" },
      helper: { id: "helper", name: "Helper" },
      website: { id: "website", sandbox: { mode: "all" } },
    };
    mocks.defaultSandbox = undefined;
    mocks.owners = {};
  });

  it("is its name, whether it is sandboxed, and who owns it", async () => {
    expect(await host.describeAgent("main")).toEqual({ id: "main", name: "Nova", sandboxed: false, ownerId: "main" });
    expect(await host.describeAgent("website")).toEqual({
      id: "website",
      name: "website",
      sandboxed: true,
      ownerId: "main",
    });
    mocks.defaultSandbox = { mode: "all" };
    expect((await host.describeAgent("helper"))?.sandboxed).toBe(true);
    mocks.defaultSandbox = undefined;
    mocks.owners.website = "coordinator";
    expect((await host.describeAgent("website"))?.ownerId).toBe("coordinator");
    expect(await host.describeAgent("nobody")).toBeNull();
  });
});

describe("what can be asked for", () => {
  const helper = { id: "helper", name: "Helper", sandboxed: false };

  it("names only tools, groups and workspaces this instance has", async () => {
    expect(await host.checkChange?.(helper, { kind: "tools", allow: ["web_fetch"], deny: [] })).toBeNull();
    expect(await host.checkChange?.(helper, { kind: "tools", allow: ["web_fetchh"], deny: [] })).toContain(
      'no tool "web_fetchh"',
    );
    expect(await host.checkChange?.(helper, { kind: "tools", group: "wizards", allow: [], deny: [] })).toContain(
      'no tool group "wizards"',
    );
    // The former name of the worker group is still a group to ask for.
    expect(await host.checkChange?.(helper, { kind: "tools", group: "coder", allow: [], deny: [] })).toBeNull();
    expect(await host.checkChange?.(helper, { kind: "workspaces", share: ["ws-nope"], unshare: [] })).toContain(
      'no workspace "ws-nope"',
    );
    expect(await host.checkChange?.(helper, { kind: "workspaces", share: ["ws-docs"], unshare: [] })).toBeNull();
  });
});

describe("applying an approved change", () => {
  let previousHome: string | undefined;

  beforeEach(() => {
    previousHome = process.env.HOME;
    process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), "permission-request-host-"));
    mocks.applyTools.mockClear();
    mocks.applyShares.mockClear();
    mocks.setAdmin.mockClear();
    mocks.applyPoolAssign.mockClear();
  });

  afterEach(() => {
    process.env.HOME = previousHome;
  });

  it("sets the agent's own mode and keeps the rest of the approvals file", async () => {
    saveExecApprovals({
      version: 1,
      defaults: { mode: "most-things" },
      agents: { helper: { allowlist: [{ id: "a", pattern: "python3" }] } },
    });

    await host.apply(record({}));

    const file = loadExecApprovals();
    expect(file.defaults?.mode).toBe("most-things");
    expect(file.agents?.helper?.mode).toBe("everything");
    expect(file.agents?.helper?.allowlist?.map((entry) => entry.pattern)).toEqual(["python3"]);
  });

  it("hands tools, shares and admin rights to their owners", async () => {
    await host.apply(record({ change: { kind: "tools", allow: ["web_fetch"], deny: [] } }));
    await host.apply(record({ targetId: "website", change: { kind: "workspaces", share: ["ws-docs"], unshare: [] } }));
    await host.apply(record({ targetId: "website", change: { kind: "sandbox-admin", enabled: true } }));

    expect(mocks.applyTools).toHaveBeenCalledWith("helper", { allow: ["web_fetch"], deny: [] }, expect.anything());
    expect(mocks.applyShares).toHaveBeenCalledWith({
      agentId: "website",
      share: ["ws-docs"],
      unshare: [],
      sharedBy: "main",
    });
    expect(mocks.setAdmin).toHaveBeenCalledWith("website", true);
  });

  it("checks a change of type with the tools' owner, and hands it there once approved", async () => {
    const change: PermissionRequestChange = { kind: "tools", profile: "coding", allow: [], deny: [] };
    expect(await host.checkChange?.({ id: "helper", name: "Helper", sandboxed: false }, change)).toBeNull();
    expect(await host.checkChange?.({ id: "website", name: "Website", sandboxed: true }, change)).toBe(
      "it is sandboxed",
    );
    await host.apply(record({ change }));
    expect(mocks.applyType).toHaveBeenCalledWith("helper", "coding", expect.anything());
    expect(mocks.applyTools).not.toHaveBeenCalled();
  });

  it("hands an approved copy of a Memory Space to the memory providers with the chat that asked, which hears its end", async () => {
    const change: MemoryCopyChange = {
      kind: "memory",
      action: "copy",
      account: "fold-cloud:1",
      space: "launches",
      spaceLabel: "Launches",
      to: "Fold",
      files: 2,
      bytes: 30,
      sends: "The files leave this instance for Fold.",
      projects: [],
      everyProject: true,
    };
    await host.apply(record({ targetId: "main", change, sessionKey: "agent:main:chat-copy" }));
    expect(mocks.applyMemory).toHaveBeenCalledWith(change, { sessionKey: "agent:main:chat-copy" });
  });

  it("hands an approved pool-assign card to its owner with the asking chat and agent", async () => {
    const change: PoolAssignRequestChange = {
      kind: "pool-assign",
      poolId: "ops",
      poolName: "Ops",
      payerSummary: "Ops",
      targetKind: "pool-update",
      targetId: "ops",
      coversChildren: false,
      accountOrder: ["openai:api", "anthropic:sub"],
    };
    await host.apply(record({ targetId: "main", change, sessionKey: "agent:main:chat-pool", requesterId: "main" }));
    expect(mocks.applyPoolAssign).toHaveBeenCalledWith(change, {
      actor: { sessionKey: "agent:main:chat-pool", requesterId: "main" },
    });
  });
});

describe("the bell", () => {
  it("rings in the notifications panel for the asking chat, once per request, and clears silently with the settlement reason", async () => {
    mocks.cancelByKey.mockClear();
    await host.ringBell?.(record({}));
    await host.clearBell?.(record({}), "approved");
    await host.clearBell?.(record({}), "denied");
    await host.clearBell?.(record({}), "expired");
    await host.clearBell?.(record({}), "withdrawn");

    expect(mocks.askOperator).toHaveBeenCalledWith(
      expect.objectContaining({
        question: "Nova asks to let Helper use Everything",
        source: { kind: "agent", agentId: "main", sessionKey: "agent:main:main" },
        dedupeKey: "permission-request:req-1",
        expectReply: false,
      }),
    );
    expect(mocks.cancelByKey).toHaveBeenNthCalledWith(1, {
      dedupeKey: "permission-request:req-1",
      reason: "answered on the card",
      notifyReplyTarget: false,
    });
    expect(mocks.cancelByKey).toHaveBeenNthCalledWith(2, {
      dedupeKey: "permission-request:req-1",
      reason: "declined on the card",
      notifyReplyTarget: false,
    });
    expect(mocks.cancelByKey).toHaveBeenNthCalledWith(3, {
      dedupeKey: "permission-request:req-1",
      reason: "expired",
      notifyReplyTarget: false,
    });
    expect(mocks.cancelByKey).toHaveBeenNthCalledWith(4, {
      dedupeKey: "permission-request:req-1",
      reason: "withdrawn by the asking chat",
      notifyReplyTarget: false,
    });
  });
});

describe("file-backed pending store", () => {
  it("returns empty on missing or corrupt files and round-trips pending records with 0600 permissions", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "perm-req-store-"));
    try {
      const filePath = path.join(tmpDir, "permission-requests-pending.json");
      const warn = vi.fn();
      const store = createFilePermissionRequestPendingStore({ filePath, log: { warn } });

      expect(store.load()).toEqual([]);
      expect(warn).not.toHaveBeenCalled();

      const pending = [record({ id: "req-live", expiresAtMs: Date.now() + 60_000 })];
      store.save(pending);
      expect(store.load()).toEqual(pending);
      if (process.platform !== "win32") {
        expect(fs.statSync(filePath).mode & 0o777).toBe(0o600);
      }

      // Corrupt JSON fails closed to empty without throwing.
      fs.writeFileSync(filePath, "{not-json", "utf8");
      expect(store.load()).toEqual([]);
      expect(warn).toHaveBeenCalledTimes(1);

      // Wrong version fails closed to empty.
      fs.writeFileSync(filePath, JSON.stringify({ version: 99, pending }), "utf8");
      expect(store.load()).toEqual([]);
      expect(warn).toHaveBeenCalledTimes(2);

      // Fail-closed clear deletes the file and is a no-op when already absent.
      store.save(pending);
      expect(fs.existsSync(filePath)).toBe(true);
      store.clear?.();
      expect(fs.existsSync(filePath)).toBe(false);
      expect(() => store.clear?.()).not.toThrow();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
