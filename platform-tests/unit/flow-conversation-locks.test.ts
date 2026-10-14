/**
 * Characterisation pins for the flow conversation locks (plugin-migration
 * chunk 16, section G of the chunk's TESTS.md).
 *
 * A lock says "this chat belongs to a running flow": `inbound_claim` swallows
 * the operator's reply on the flow's behalf so the channel agent stays silent.
 * The module had NO test of any kind, and every one of its guarantees is a
 * silent one -- a lock that fails to normalise its key simply never matches,
 * and the operator gets two answers to one question instead of an error.
 *
 * Written against the plugin implementation before the move. The binding
 * runtime (`player-one/plugin-sdk/conversation-runtime`) is doubled because it
 * reaches the runtime's live binding registry; the database is real.
 */

import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  createConversationBindingRecord: vi.fn(),
  unbindConversationBindingRecord: vi.fn(),
  resolvePluginSourceRoots: vi.fn(),
}));

// The double follows the code: the module under test now imports the binding
// records directly, so a `vi.mock` of the old `conversation-runtime` seam
// would be inert and the real binding registry would run.
vi.mock("../../runtime/src/bindings/records.js", () => ({
  createConversationBindingRecord: mocks.createConversationBindingRecord,
  unbindConversationBindingRecord: mocks.unbindConversationBindingRecord,
}));

// The loader's own answer for where plugins live. Doubled so the cases below
// can put the resolved root somewhere that is NOT under HOME, which is the
// shape the old hand-built `$HOME/.1p/...` value got wrong.
vi.mock("../../runtime/src/plugins/roots.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolvePluginSourceRoots: mocks.resolvePluginSourceRoots,
}));

import { closeOrchestrationDb as closeDb, getOrchestrationDb as getDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import {
  acquireConversationLock,
  claimConversationForRun,
  clearAllConversationLocks,
  isConversationLocked,
  listConversationLocks,
  releaseConversationLock,
  releaseConversationLocksByRunId,
  setConversationLockBindingId,
} from "../../runtime/src/channels/flow-conversation-locks.js";

const { createConversationBindingRecord, unbindConversationBindingRecord } = mocks;

let tmpDb: string;

beforeEach(() => {
  const dir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "flow-conv-locks-"));
  tmpDb = nodePath.join(dir, "test.db");
  setDbPathForTests(tmpDb);
  createConversationBindingRecord.mockReset();
  unbindConversationBindingRecord.mockReset();
  unbindConversationBindingRecord.mockResolvedValue(undefined);
  mocks.resolvePluginSourceRoots.mockReset();
  mocks.resolvePluginSourceRoots.mockReturnValue({ global: "/var/lib/player-one/state/extensions" });
  delete process.env.PLAYER_ONE_PLUGIN_ROOT;
});

afterEach(() => {
  delete process.env.PLAYER_ONE_PLUGIN_ROOT;
  closeDb();
  setDbPathForTests(null);
  try {
    nodeFs.rmSync(nodePath.dirname(tmpDb), { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

/** Wait for the fire-and-forget unbind the read paths schedule. */
async function settleFireAndForget(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function rawRow(channel: string, accountId: string, conversationId: string) {
  return getDb()
    .prepare(
      `SELECT * FROM flow_conversation_locks
       WHERE channel = ? AND accountId = ? AND conversationId = ?`,
    )
    .get(channel, accountId, conversationId) as Record<string, unknown> | undefined;
}

describe("flow conversation locks: key normalisation (G1)", () => {
  it("lowercases and trims the channel, defaults a null account to the empty string", () => {
    acquireConversationLock({
      channel: "  TeleGram ",
      accountId: null,
      conversationId: "12345",
      flowName: "greeter",
    });

    expect(rawRow("telegram", "", "12345")).toBeDefined();
    expect(isConversationLocked({ channel: "TELEGRAM", conversationId: "12345" })).toMatchObject({
      channel: "telegram",
      accountId: "",
      conversationId: "12345",
      flowName: "greeter",
    });
  });

  it("strips a leading `<channel>:` from the conversation id, case-insensitively", () => {
    acquireConversationLock({
      channel: "telegram",
      conversationId: "Telegram:98765",
      flowName: "greeter",
    });

    // The prefix comparison lowercases the whole id before the startsWith test,
    // so the stored id is the lowercased remainder.
    expect(rawRow("telegram", "", "98765")).toBeDefined();
    expect(isConversationLocked({ channel: "telegram", conversationId: "98765" })).not.toBeNull();
  });

  it("keeps a conversation id that merely contains a colon, CASE INTACT", () => {
    acquireConversationLock({
      channel: "slack",
      conversationId: "team:C123",
      flowName: "greeter",
    });

    // The prefix test lowercases a COPY; the value stored is the original.
    // So the conversation id is matched case-SENSITIVELY, and only the
    // `<channel>:` prefix comparison is case-insensitive.
    expect(rawRow("slack", "", "team:C123")).toBeDefined();
    expect(rawRow("slack", "", "team:c123")).toBeUndefined();
    expect(isConversationLocked({ channel: "slack", conversationId: "team:C123" })).not.toBeNull();
    expect(isConversationLocked({ channel: "slack", conversationId: "team:c123" })).toBeNull();
  });
});

describe("flow conversation locks: acquire (G2)", () => {
  it("upserts on (channel, accountId, conversationId) and keeps one row", () => {
    acquireConversationLock({
      channel: "telegram",
      conversationId: "1",
      flowName: "first",
      runId: "run-1",
      reason: "outbound",
    });
    const second = acquireConversationLock({
      channel: "telegram",
      conversationId: "1",
      flowName: "second",
      runId: "run-2",
      reason: "inbound",
    });

    const rows = getDb().prepare("SELECT * FROM flow_conversation_locks").all() as unknown[];
    expect(rows).toHaveLength(1);
    expect(second).toMatchObject({ flowName: "second", runId: "run-2", reason: "inbound" });
    expect(isConversationLocked({ channel: "telegram", conversationId: "1" })).toMatchObject({
      flowName: "second",
      runId: "run-2",
    });
  });

  it("preserves a bindingId already attached to the row", () => {
    acquireConversationLock({ channel: "telegram", conversationId: "1", flowName: "first" });
    setConversationLockBindingId({ channel: "telegram", conversationId: "1" }, "bind-1");

    acquireConversationLock({ channel: "telegram", conversationId: "1", flowName: "second" });

    expect(rawRow("telegram", "", "1")?.bindingId).toBe("bind-1");
  });

  it("floors the TTL at sixty seconds and returns the acquired lock", () => {
    const before = Date.now();
    const lock = acquireConversationLock({
      channel: "telegram",
      conversationId: "1",
      flowName: "greeter",
      ttlMs: 5,
    });

    expect(lock.expiresAt - lock.acquiredAt).toBe(60_000);
    expect(lock.acquiredAt).toBeGreaterThanOrEqual(before);
    expect(lock.bindingId).toBeNull();
  });

  it("logs the acquire line with the resolved key", () => {
    const info = vi.fn();
    acquireConversationLock({
      channel: "Telegram",
      accountId: null,
      conversationId: "1",
      flowName: "greeter",
      runId: "run-1",
      reason: "flow_claim",
      ttlMs: 120_000,
      logger: { info },
    });

    expect(info).toHaveBeenCalledWith(
      "[flow-conversation-lock] acquired channel=telegram accountId=* conversationId=1 flow=greeter run=run-1 reason=flow_claim ttlMs=120000",
    );
  });
});

describe("flow conversation locks: read and expiry (G3)", () => {
  it("returns null once the lock is past its expiry", () => {
    acquireConversationLock({ channel: "telegram", conversationId: "1", flowName: "greeter" });
    getDb()
      .prepare("UPDATE flow_conversation_locks SET expiresAt = ? WHERE conversationId = ?")
      .run(Date.now() - 1, "1");

    expect(isConversationLocked({ channel: "telegram", conversationId: "1" })).toBeNull();
  });

  it("garbage-collects expired rows on read and unbinds the ones that carry a binding", async () => {
    acquireConversationLock({ channel: "telegram", conversationId: "1", flowName: "greeter" });
    setConversationLockBindingId({ channel: "telegram", conversationId: "1" }, "bind-1");
    acquireConversationLock({ channel: "telegram", conversationId: "2", flowName: "greeter" });
    getDb().prepare("UPDATE flow_conversation_locks SET expiresAt = ?").run(Date.now() - 1);
    unbindConversationBindingRecord.mockClear();

    expect(isConversationLocked({ channel: "telegram", conversationId: "1" })).toBeNull();
    await settleFireAndForget();

    expect(getDb().prepare("SELECT * FROM flow_conversation_locks").all()).toHaveLength(0);
    expect(unbindConversationBindingRecord).toHaveBeenCalledTimes(1);
    expect(unbindConversationBindingRecord).toHaveBeenCalledWith({
      bindingId: "bind-1",
      reason: "lock_expired:greeter",
    });
  });

  it("swallows a failing expiry unbind rather than surfacing it to the reader", async () => {
    acquireConversationLock({ channel: "telegram", conversationId: "1", flowName: "greeter" });
    setConversationLockBindingId({ channel: "telegram", conversationId: "1" }, "bind-1");
    getDb().prepare("UPDATE flow_conversation_locks SET expiresAt = ?").run(Date.now() - 1);
    unbindConversationBindingRecord.mockRejectedValue(new Error("gateway down"));

    expect(() => isConversationLocked({ channel: "telegram", conversationId: "1" })).not.toThrow();
    await settleFireAndForget();
    expect(getDb().prepare("SELECT * FROM flow_conversation_locks").all()).toHaveLength(0);
  });
});

describe("flow conversation locks: binding id pairing (G4)", () => {
  it("stores the binding id on the lock", () => {
    acquireConversationLock({ channel: "telegram", conversationId: "1", flowName: "greeter" });
    setConversationLockBindingId({ channel: "TELEGRAM", conversationId: "telegram:1" }, "bind-1");

    expect(rawRow("telegram", "", "1")?.bindingId).toBe("bind-1");
  });

  it("unbinds a DIFFERENT prior binding when the lock is rebound", async () => {
    acquireConversationLock({ channel: "telegram", conversationId: "1", flowName: "greeter" });
    setConversationLockBindingId({ channel: "telegram", conversationId: "1" }, "bind-1");
    unbindConversationBindingRecord.mockClear();

    setConversationLockBindingId({ channel: "telegram", conversationId: "1" }, "bind-2");
    await settleFireAndForget();

    expect(unbindConversationBindingRecord).toHaveBeenCalledWith({
      bindingId: "bind-1",
      reason: "lock_rebound",
    });
    expect(rawRow("telegram", "", "1")?.bindingId).toBe("bind-2");
  });

  it("does not unbind when the same binding id is written again", async () => {
    acquireConversationLock({ channel: "telegram", conversationId: "1", flowName: "greeter" });
    setConversationLockBindingId({ channel: "telegram", conversationId: "1" }, "bind-1");
    unbindConversationBindingRecord.mockClear();

    setConversationLockBindingId({ channel: "telegram", conversationId: "1" }, "bind-1");
    await settleFireAndForget();

    expect(unbindConversationBindingRecord).not.toHaveBeenCalled();
  });
});

describe("flow conversation locks: release (G5, G6)", () => {
  it("unbinds then deletes, and reports the deletion", async () => {
    acquireConversationLock({ channel: "telegram", conversationId: "1", flowName: "greeter" });
    setConversationLockBindingId({ channel: "telegram", conversationId: "1" }, "bind-1");
    unbindConversationBindingRecord.mockClear();

    await expect(
      releaseConversationLock({ channel: "telegram", conversationId: "1" }),
    ).resolves.toBe(true);

    expect(unbindConversationBindingRecord).toHaveBeenCalledWith({
      bindingId: "bind-1",
      reason: "lock_released",
    });
    expect(rawRow("telegram", "", "1")).toBeUndefined();
  });

  it("returns false when no row is held", async () => {
    await expect(
      releaseConversationLock({ channel: "telegram", conversationId: "absent" }),
    ).resolves.toBe(false);
    expect(unbindConversationBindingRecord).not.toHaveBeenCalled();
  });

  it("deletes the row even when the unbind throws", async () => {
    acquireConversationLock({ channel: "telegram", conversationId: "1", flowName: "greeter" });
    setConversationLockBindingId({ channel: "telegram", conversationId: "1" }, "bind-1");
    unbindConversationBindingRecord.mockRejectedValue(new Error("gateway down"));

    await expect(
      releaseConversationLock({ channel: "telegram", conversationId: "1" }, "run_ended"),
    ).resolves.toBe(true);
    expect(rawRow("telegram", "", "1")).toBeUndefined();
  });

  it("releases every lock a run holds and counts them", async () => {
    acquireConversationLock({
      channel: "telegram",
      conversationId: "1",
      flowName: "greeter",
      runId: "run-1",
    });
    setConversationLockBindingId({ channel: "telegram", conversationId: "1" }, "bind-1");
    acquireConversationLock({
      channel: "slack",
      conversationId: "2",
      flowName: "greeter",
      runId: "run-1",
    });
    acquireConversationLock({
      channel: "slack",
      conversationId: "3",
      flowName: "other",
      runId: "run-2",
    });
    unbindConversationBindingRecord.mockClear();

    await expect(releaseConversationLocksByRunId("run-1")).resolves.toBe(2);
    expect(unbindConversationBindingRecord).toHaveBeenCalledTimes(1);
    expect(unbindConversationBindingRecord).toHaveBeenCalledWith({
      bindingId: "bind-1",
      reason: "run_ended",
    });
    expect(rawRow("slack", "", "3")).toBeDefined();
  });

  it("returns zero for a run holding nothing, without touching the bindings", async () => {
    await expect(releaseConversationLocksByRunId("run-absent")).resolves.toBe(0);
    expect(unbindConversationBindingRecord).not.toHaveBeenCalled();
  });

  it("clearAllConversationLocks drops every row including expired ones", async () => {
    acquireConversationLock({ channel: "telegram", conversationId: "1", flowName: "greeter" });
    setConversationLockBindingId({ channel: "telegram", conversationId: "1" }, "bind-1");
    acquireConversationLock({ channel: "slack", conversationId: "2", flowName: "greeter" });
    getDb()
      .prepare("UPDATE flow_conversation_locks SET expiresAt = ? WHERE conversationId = ?")
      .run(Date.now() - 1, "2");
    unbindConversationBindingRecord.mockClear();

    await expect(clearAllConversationLocks()).resolves.toBe(2);
    expect(unbindConversationBindingRecord).toHaveBeenCalledWith({
      bindingId: "bind-1",
      reason: "cleared_by_operator",
    });
    expect(getDb().prepare("SELECT * FROM flow_conversation_locks").all()).toHaveLength(0);
  });
});

describe("flow conversation locks: listing (G7)", () => {
  it("returns live locks ordered by expiry and hides expired ones", () => {
    acquireConversationLock({
      channel: "telegram",
      conversationId: "late",
      flowName: "greeter",
      ttlMs: 4 * 60 * 60 * 1000,
    });
    acquireConversationLock({
      channel: "telegram",
      conversationId: "soon",
      flowName: "greeter",
      ttlMs: 60_000,
    });
    acquireConversationLock({ channel: "telegram", conversationId: "gone", flowName: "greeter" });
    getDb()
      .prepare("UPDATE flow_conversation_locks SET expiresAt = ? WHERE conversationId = ?")
      .run(Date.now() - 1, "gone");

    expect(listConversationLocks().map((lock) => lock.conversationId)).toEqual(["soon", "late"]);
  });
});

describe("flow conversation locks: claimConversationForRun (G8)", () => {
  it("acquires the lock and creates the plugin-owned binding with the bare conversation id", async () => {
    createConversationBindingRecord.mockResolvedValue({
      bindingId: "bind-9",
      status: "active",
      expiresAt: "2026-01-01T00:00:00.000Z",
    });
    const info = vi.fn();
    const warn = vi.fn();

    await claimConversationForRun({
      channel: "telegram",
      accountId: null,
      conversationId: "telegram:4321",
      flowName: "greeter",
      runId: "run-1",
      workspaceId: "ws-1",
      logger: { info, warn },
    });

    expect(createConversationBindingRecord).toHaveBeenCalledTimes(1);
    const [args] = createConversationBindingRecord.mock.calls[0] as [Record<string, any>];
    expect(args.targetSessionKey).toBe("flow:ws-1:greeter");
    expect(args.targetKind).toBe("session");
    expect(args.placement).toBe("current");
    expect(args.ttlMs).toBe(4 * 60 * 60 * 1000);
    expect(args.conversation).toEqual({
      channel: "telegram",
      accountId: "main",
      conversationId: "4321",
    });
    expect(args.metadata).toMatchObject({
      pluginBindingOwner: "plugin",
      pluginId: "team-orchestration",
      pluginName: "Job Orchestration",
      summary: "flow-conversation-lock for greeter",
      source: "flow-conversation-lock",
      flowName: "greeter",
      runId: "run-1",
    });
    expect(warn).not.toHaveBeenCalled();

    // The lock exists, and the fresh binding id was persisted onto it.
    expect(rawRow("telegram", "", "4321")).toMatchObject({
      flowName: "greeter",
      runId: "run-1",
      reason: "flow_claim",
      bindingId: "bind-9",
    });
  });

  it("records the RESOLVED plugin root, not one assembled from HOME (split layout)", async () => {
    // The shape the old literal got wrong: a tenant whose config directory is
    // nowhere near $HOME. The binding metadata must describe where the plugin
    // actually is, which is what the loader's own root resolver answers.
    const previousHome = process.env.HOME;
    process.env.HOME = "/home/somebody-else";
    mocks.resolvePluginSourceRoots.mockReturnValue({ global: "/mnt/tenant-7/state/extensions" });
    createConversationBindingRecord.mockResolvedValue({ bindingId: "b", status: "active" });

    try {
      await claimConversationForRun({
        channel: "telegram",
        conversationId: "1",
        flowName: "greeter",
        runId: "run-1",
        workspaceId: "ws-1",
      });

      const [args] = createConversationBindingRecord.mock.calls[0] as [Record<string, any>];
      expect(args.metadata.pluginRoot).toBe(
        "/mnt/tenant-7/state/extensions/team-orchestration",
      );
      expect(args.metadata.pluginRoot.startsWith("/home/somebody-else")).toBe(false);
      expect(args.metadata.pluginRoot).not.toContain(".1p");
      expect(args.metadata.pluginId).toBe("team-orchestration");
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
    }
  });

  it("lets PLAYER_ONE_PLUGIN_ROOT override the resolver, and asks it first", async () => {
    process.env.PLAYER_ONE_PLUGIN_ROOT = "/opt/plugins/team-orchestration";
    createConversationBindingRecord.mockResolvedValue({ bindingId: "b", status: "active" });

    await claimConversationForRun({
      channel: "telegram",
      conversationId: "1",
      flowName: "greeter",
      runId: "run-1",
      workspaceId: "ws-1",
    });

    const [args] = createConversationBindingRecord.mock.calls[0] as [Record<string, any>];
    expect(args.metadata.pluginRoot).toBe("/opt/plugins/team-orchestration");
    // An explicit override is not second-guessed: the resolver is not consulted.
    expect(mocks.resolvePluginSourceRoots).not.toHaveBeenCalled();

    // Control: without the override the SAME fixture does consult it, so the
    // zero above measures the override and not a resolver that never runs.
    delete process.env.PLAYER_ONE_PLUGIN_ROOT;
    createConversationBindingRecord.mockClear();
    await claimConversationForRun({
      channel: "telegram",
      conversationId: "2",
      flowName: "greeter",
      runId: "run-1",
      workspaceId: "ws-1",
    });
    expect(mocks.resolvePluginSourceRoots).toHaveBeenCalledTimes(1);
  });

  it("prefers an installed root that EXISTS over the bundled one", async () => {
    // Both roots offered; the installed copy is the one an operator reading a
    // binding row would recognise, and it is the one the old value named.
    const installed = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "flow-lock-ext-"));
    nodeFs.mkdirSync(nodePath.join(installed, "team-orchestration"), { recursive: true });
    mocks.resolvePluginSourceRoots.mockReturnValue({
      global: installed,
      stock: "/app/dist/extensions",
    });
    createConversationBindingRecord.mockResolvedValue({ bindingId: "b", status: "active" });

    try {
      await claimConversationForRun({
        channel: "telegram",
        conversationId: "1",
        flowName: "greeter",
        runId: "run-1",
        workspaceId: "ws-1",
      });
      const [args] = createConversationBindingRecord.mock.calls[0] as [Record<string, any>];
      expect(args.metadata.pluginRoot).toBe(nodePath.join(installed, "team-orchestration"));

      // Control: with neither directory present it still answers the global
      // join -- resolver-derived, never hand-built.
      mocks.resolvePluginSourceRoots.mockReturnValue({
        global: "/nowhere/extensions",
        stock: "/also-nowhere/extensions",
      });
      createConversationBindingRecord.mockClear();
      await claimConversationForRun({
        channel: "telegram",
        conversationId: "2",
        flowName: "greeter",
        runId: "run-1",
        workspaceId: "ws-1",
      });
      const [second] = createConversationBindingRecord.mock.calls[0] as [Record<string, any>];
      expect(second.metadata.pluginRoot).toBe("/nowhere/extensions/team-orchestration");
    } finally {
      nodeFs.rmSync(installed, { recursive: true, force: true });
    }
  });

  it("uses the supplied account id for the binding and the lock key", async () => {
    createConversationBindingRecord.mockResolvedValue({ bindingId: "bind-9", status: "active" });

    await claimConversationForRun({
      channel: "telegram",
      accountId: "acct-2",
      conversationId: "4321",
      flowName: "greeter",
      runId: "run-1",
      workspaceId: "ws-1",
    });

    const [args] = createConversationBindingRecord.mock.calls[0] as [Record<string, any>];
    expect(args.conversation.accountId).toBe("acct-2");
    expect(rawRow("telegram", "acct-2", "4321")).toBeDefined();
  });

  it("warns rather than throws when the bind fails, and still holds the lock", async () => {
    createConversationBindingRecord.mockRejectedValue(new Error("no adapter"));
    const warn = vi.fn();

    await expect(
      claimConversationForRun({
        channel: "telegram",
        conversationId: "4321",
        flowName: "greeter",
        runId: "run-1",
        workspaceId: "ws-1",
        logger: { warn },
      }),
    ).resolves.toBeUndefined();

    expect(warn).toHaveBeenCalledWith("[flow-conversation-lock] bind failed: no adapter");
    expect(rawRow("telegram", "", "4321")).toBeDefined();
  });

  it("leaves the bindingId null when the bind answers without one", async () => {
    createConversationBindingRecord.mockResolvedValue({ status: "pending" });

    await claimConversationForRun({
      channel: "telegram",
      conversationId: "4321",
      flowName: "greeter",
      runId: "run-1",
      workspaceId: "ws-1",
    });

    expect(rawRow("telegram", "", "4321")?.bindingId).toBeNull();
  });
});
