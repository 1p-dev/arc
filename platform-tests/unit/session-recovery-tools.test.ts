/**
 * Characterisation of the session-recovery tool family at the tool boundary
 * (plugin-migration chunk 09): argument validation, the exact runtime calls
 * each tool makes, the result shapes, and the filesystem side of the archive
 * restore and the reset-stub finder. The delete and trash-restore tools have
 * their own suite (session-delete-trash); this one covers the other eight.
 *
 * Real session store (PLAYER_ONE_STATE_DIR), real 1p.db catalogue and trash index;
 * the loopback runtime and the transcript readers are doubled because there is
 * no runtime in a unit test.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";

const gateway = vi.hoisted(() => ({ request: vi.fn() }));
const events = vi.hoisted(() => ({ emitSessionIndexUpdated: vi.fn() }));

vi.mock("../../runtime/src/gateway/loopback/client.js", async (importOriginal) => ({
  // importOriginal plus one override: repoint/reload/delete reach the runtime
  // through the loopback client, and there is no runtime in a unit test.
  ...(await importOriginal<Record<string, unknown>>()),
  withLoopbackGateway: async (run: (client: { request: typeof gateway.request }) => unknown) =>
    run({ request: gateway.request }),
}));

vi.mock("../../runtime/src/agents/tools/sessions/trash-turn-gate.js", () => ({
  // The turn gate has its own suite (trash-turn-gate.test.ts); here every call is the operator's own.
  trashTurnRefusal: () => null,
}));

vi.mock("../../runtime/src/infra/domain-events/publishers.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ...events,
}));

import { resolveSessionTranscriptPath } from "../../runtime/src/config/sessions.js";
import { sessionStorePathForAgent } from "../../runtime/src/sessions/session-restore.js";
import { SessionStore } from "player-one/plugin-sdk/config-runtime";
import { putTrashItem } from "player-one/plugin-sdk/chat-catalog";
import { closeOrchestrationDb as closeDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import { sessionIndexGet } from "../../runtime/src/chat-catalog/session-index.js";
import { buildSystemEntryMessage } from "../../runtime/src/sessions/system-entry.js";
import {
  createSessionsAdoptTool,
  createSessionsBatchTool,
  createSessionsCacheStatusTool,
  createSessionsFindResetStubsTool,
  createSessionsRecoverAllTool,
  createSessionsReloadTool,
  createSessionsRepointTool,
  createSessionsRestoreFromArchiveTool,
} from "../../runtime/src/agents/tools/sessions/session-recovery.js";

// One state dir for the whole file: the canon resolver answers PLAYER_ONE_STATE_DIR
// once per process and the session store keeps its sessions.db open there, so
// a per-test state dir would only look fresh. Tests keep apart by agent id
// and by session key instead; the catalogue db IS routed per test.
let stateDir: string;
let previousStateDir: string | undefined;
let testNo = 0;

beforeAll(() => {
  stateDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "session-recovery-tools-"));
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
});

afterAll(() => {
  if (previousStateDir === undefined) delete process.env.PLAYER_ONE_STATE_DIR;
  else process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  nodeFs.rmSync(stateDir, { recursive: true, force: true });
});

beforeEach(() => {
  vi.clearAllMocks();
  testNo += 1;
  setDbPathForTests(nodePath.join(stateDir, `orchestration-${testNo}.db`));
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
});

/** A runtime that answers each method from a table and refuses anything else. */
function answer(table: Record<string, unknown | ((params: any) => unknown)>) {
  gateway.request.mockImplementation(async (method: string, params: unknown) => {
    if (!(method in table)) throw new Error(`Unexpected RPC: ${method}`);
    const value = table[method];
    return typeof value === "function" ? value(params) : value;
  });
}

function calls(method?: string) {
  return gateway.request.mock.calls.filter(([m]) => !method || m === method);
}

function writeMainTranscript(
  sessionId: string,
  messages: Array<{ role: "user" | "assistant"; content: string }> = [
    { role: "user", content: "Derived" },
    { role: "assistant", content: "middle" },
    { role: "assistant", content: "last" },
  ],
): string {
  const filePath = resolveSessionTranscriptPath(sessionId, "main");
  nodeFs.mkdirSync(nodePath.dirname(filePath), { recursive: true });
  nodeFs.writeFileSync(
    filePath,
    [
      JSON.stringify({ type: "session", version: 3, id: sessionId, timestamp: "2026-07-15T10:00:00.000Z", cwd: "/w" }),
      ...messages.map((message) => JSON.stringify({ type: "message", message })),
    ].join("\n") + "\n",
    "utf8",
  );
  return filePath;
}


/** The operator's own chat on main, which the gate (mocked above) lets through. */
const INSIDE = { agentId: "main", sessionKey: "agent:main:main" };

describe("oc_sessions_repoint", () => {
  const tool = createSessionsRepointTool(INSIDE);

  it("validates both arguments before touching the gateway", async () => {
    expect(await tool.execute("1", {})).toEqual({
      status: "error",
      error: "missing_argument",
      message: "Pass `key` (the sessionKey to repoint).",
    });
    expect(await tool.execute("2", { key: " k " })).toEqual({
      status: "error",
      error: "missing_argument",
      message: "Pass `sessionId` (the target JSONL filename UUID).",
    });
    expect(gateway.request).not.toHaveBeenCalled();
  });

  it("trims, forwards skipExistenceCheck only when true and reports whether sessionFile was dropped", async () => {
    answer({
      "sessions.repoint": { key: "agent:main:aa:k", previousSessionId: "old", sessionId: "new", entry: { sessionId: "new" } },
    });
    expect(await tool.execute("3", { key: " agent:main:aa:k ", sessionId: " new ", skipExistenceCheck: "yes" })).toEqual({
      status: "ok",
      key: "agent:main:aa:k",
      previousSessionId: "old",
      sessionId: "new",
      sessionFileDropped: true,
    });
    expect(calls()).toEqual([["sessions.repoint", { key: "agent:main:aa:k", sessionId: "new" }]]);

    answer({ "sessions.repoint": { entry: { sessionFile: "/x.jsonl" } } });
    expect(await tool.execute("4", { key: "k", sessionId: "s", skipExistenceCheck: true })).toMatchObject({
      status: "ok",
      key: "k",
      sessionId: "s",
      sessionFileDropped: false,
    });
    expect(calls("sessions.repoint").at(-1)).toEqual(["sessions.repoint", { key: "k", sessionId: "s", skipExistenceCheck: true }]);

    answer({ "sessions.repoint": {} });
    expect(await tool.execute("5", { key: "k", sessionId: "s" })).toMatchObject({ sessionFileDropped: undefined });
  });

  it("wraps a gateway failure as gateway_error", async () => {
    answer({});
    expect(await tool.execute("6", { key: "k", sessionId: "s" })).toEqual({
      status: "error",
      error: "gateway_error",
      message: "Unexpected RPC: sessions.repoint",
    });
  });
});

describe("oc_sessions_reload and oc_sessions_cache_status", () => {
  it("relay the gateway payloads and wrap failures", async () => {
    const cache = { size: 0, maxSize: 512, hits: 1, misses: 2, evictions: 0, hitRate: 0.5 };
    answer({ "sessions.reload": { clearedAt: 42, cache }, "sessions.cache_status": { cache } });
    expect(await createSessionsReloadTool().execute("1", {})).toEqual({ status: "ok", clearedAt: 42, cache });
    expect(await createSessionsCacheStatusTool().execute("2", {})).toEqual({ status: "ok", cache });
    expect(calls()).toEqual([["sessions.reload", {}], ["sessions.cache_status", {}]]);

    answer({});
    expect(await createSessionsReloadTool().execute("3", {})).toMatchObject({ status: "error", error: "gateway_error" });
    expect(await createSessionsCacheStatusTool().execute("4", {})).toMatchObject({ status: "error", error: "gateway_error" });
  });
});

describe("oc_sessions_adopt", () => {
  const tool = createSessionsAdoptTool(INSIDE);

  it("validates both arguments", async () => {
    expect(await tool.execute("1", { sessionId: "s" })).toMatchObject({ error: "missing_argument", message: expect.stringContaining("`key`") });
    expect(await tool.execute("2", { key: "k" })).toMatchObject({ error: "missing_argument", message: expect.stringContaining("`sessionId`") });
    expect(gateway.request).not.toHaveBeenCalled();
  });

  it("adopts through the restore seam without loopback RPCs, preserves an existing label, and publishes adopt", async () => {
    const key = `agent:main:aa:adopted-${testNo}`;
    const sid = `sid-adopted-${testNo}`;
    writeMainTranscript(sid);
    await SessionStore.upsert(sessionStorePathForAgent("main"), key, {
      sessionId: sid,
      label: " Named by hand ",
      model: "m1",
      updatedAt: 1_750_000_000_000,
    });
    expect(await tool.execute("3", { key, sessionId: sid, skipExistenceCheck: true })).toEqual({
      status: "ok",
      key,
      sessionId: sid,
      created: false,
      previousSessionId: sid,
      indexed: true,
      messageCount: 3,
      title: "Named by hand",
      kind: "direct",
    });
    expect(gateway.request).not.toHaveBeenCalled();
    expect(sessionIndexGet(key)).toMatchObject({
      sessionKey: key,
      sessionId: sid,
      agentId: "main",
      title: "Named by hand",
      titleSource: "user",
      kind: "direct",
      model: "m1",
      messageCount: 3,
      firstText: "Derived",
      lastText: "last",
    });
    expect(events.emitSessionIndexUpdated).toHaveBeenCalledWith(key, { action: "adopt", agentId: "main", sessionId: sid, messageCount: 3 });
  });

  it("takes the derived title when there is no label, and refuses a generation conflict", async () => {
    const key = `agent:main:aa:derived-${testNo}`;
    const sid = `sid-derived-${testNo}`;
    writeMainTranscript(sid, [
      { role: "user", content: "From text" },
      { role: "assistant", content: "Reply" },
    ]);
    expect(await tool.execute("4", { key, sessionId: sid })).toMatchObject({
      status: "ok",
      created: true,
      title: "From text",
      messageCount: 2,
    });
    expect(sessionIndexGet(key)).toMatchObject({ titleSource: "derived" });

    const otherSid = `sid-other-${testNo}`;
    writeMainTranscript(otherSid);
    expect(await tool.execute("5", { key, sessionId: otherSid })).toMatchObject({
      status: "error",
      error: "gateway_error",
      message: expect.stringContaining("entry_exists_with_different_sessionId"),
    });
    expect(events.emitSessionIndexUpdated).toHaveBeenCalledTimes(1);
    expect(gateway.request).not.toHaveBeenCalled();
  });
});

describe("oc_sessions_batch", () => {
  const tool = createSessionsBatchTool(INSIDE);

  it("refuses an empty or oversized batch", async () => {
    expect(await tool.execute("1", {})).toMatchObject({ error: "missing_argument" });
    expect(await tool.execute("2", { ops: Array.from({ length: 101 }, () => ({ do: "repoint", key: "k" })) })).toEqual({
      status: "error",
      error: "too_many_ops",
      message: "Batch size cap is 100; split into chunks (got 101).",
    });
    expect(gateway.request).not.toHaveBeenCalled();
  });

  it("runs every op on one connection, adopts through the restore seam, keeps going past failures and totals the outcome", async () => {
    const adopted = `agent:main:aa:adopt-${testNo}`;
    const sidAdopted = `sid-batch-adopt-${testNo}`;
    writeMainTranscript(sidAdopted);
    answer({
      "sessions.repoint": (params: { key: string }) =>
        params.key === "agent:main:aa:boom"
          ? (() => { throw new Error("store locked"); })()
          : { key: params.key, sessionId: sidAdopted, previousSessionId: "prev", created: false },
      "chat.abort": { aborted: false },
      "session_group.get": (params: { key: string }) => ({
        activeKey: params.key,
        members: [{ key: params.key, sessionId: "sid-x", childKeys: [] }],
      }),
      "trash.move": (params: { key: string }) => (params.key === "agent:main:aa:gone" ? { moved: false, items: [] } : { moved: true, items: [] }),
    });
    const result = await tool.execute("3", {
      ops: [
        { do: "repoint", key: "  " },
        { do: "adopt", key: "agent:main:aa:no-sid" },
        { do: "repoint", key: "agent:main:aa:rp", sessionId: sidAdopted, skipExistenceCheck: true },
        { do: "adopt", key: adopted, sessionId: sidAdopted },
        { do: "delete", key: "agent:main:aa:gone" },
        { do: "delete", key: "agent:main:aa:trash" },
        { do: "rename", key: "agent:main:aa:odd" },
        { do: "repoint", key: "agent:main:aa:boom", sessionId: "s" },
      ],
    });
    expect(result).toEqual({
      status: "ok",
      totals: { ok: 3, failed: 5, total: 8 },
      results: [
        { key: "", do: "repoint", ok: false, error: "missing key" },
        { key: "agent:main:aa:no-sid", do: "adopt", ok: false, error: "missing sessionId" },
        { key: "agent:main:aa:rp", do: "repoint", ok: true, sessionId: sidAdopted, previousSessionId: "prev", created: false },
        { key: adopted, do: "adopt", ok: true, sessionId: sidAdopted, previousSessionId: undefined, created: true },
        { key: "agent:main:aa:gone", do: "delete", ok: false, deleted: false, alreadyAbsent: false, error: "not_found: no session matched this key (nothing deleted)" },
        { key: "agent:main:aa:trash", do: "delete", ok: true, deleted: true, alreadyAbsent: false },
        { key: "agent:main:aa:odd", do: "rename", ok: false, error: "unsupported op: rename" },
        { key: "agent:main:aa:boom", do: "repoint", ok: false, error: "store locked" },
      ],
    });
    expect(calls("sessions.repoint").map(([, p]) => p)).toEqual([
      { key: "agent:main:aa:rp", sessionId: sidAdopted, skipExistenceCheck: true },
      { key: "agent:main:aa:boom", sessionId: "s" },
    ]);
    expect(sessionIndexGet(adopted)).toMatchObject({ sessionId: sidAdopted, messageCount: 3 });
  });
});

describe("oc_sessions_recover_all", () => {
  const tool = createSessionsRecoverAllTool(INSIDE);
  const action = (doWhat: string, n: number, extra: Record<string, unknown> = {}) => ({ do: doWhat, key: `agent:main:aa:${doWhat}-${n}`, sessionId: "s", ...extra });

  it("refuses an empty list and a list over the hard cap", async () => {
    expect(await tool.execute("1", { actions: [] })).toMatchObject({ error: "missing_argument" });
    expect(await tool.execute("2", { actions: Array.from({ length: 5_001 }, (_, i) => action("repoint", i)) })).toEqual({
      status: "error",
      error: "too_many_actions",
      message: "Cap is 5000 actions per call; received 5001. Split by sessionKey prefix and call again.",
    });
    expect(gateway.request).not.toHaveBeenCalled();
  });

  it("selects by phase, always skips restore_from_archive, and answers without a gateway when nothing is selected", async () => {
    const adoptSid = `sid-recover-${testNo}`;
    writeMainTranscript(adoptSid);
    const actions = [
      action("repoint", 1),
      action("adopt", 1, { key: `agent:main:aa:adopt-${testNo}`, sessionId: adoptSid }),
      action("delete", 1),
      action("restore_from_archive", 1, { archive: "/a" }),
    ];
    answer({
      "sessions.repoint": (p: { key: string }) => ({ key: p.key, sessionId: adoptSid }),
      "chat.abort": {},
      "session_group.get": (p: { key: string }) => ({ activeKey: p.key, members: [{ key: p.key, sessionId: "sid-d", childKeys: [] }] }),
      "trash.move": { moved: true, items: [] },
    });

    const auto = await tool.execute("3", { actions, phase: "nonsense" });
    expect(auto).toMatchObject({ status: "ok", phase: "auto", totals: { ok: 2, failed: 0, total: 2, skipped: 2 }, chunks: 1 });
    expect((auto as any).results.map((r: any) => r.do)).toEqual(["repoint", "adopt"]);

    const del = await tool.execute("4", { actions, phase: "delete" });
    expect(del).toMatchObject({ phase: "delete", totals: { ok: 1, failed: 0, total: 1, skipped: 3 } });
    expect((del as any).results).toEqual([{ key: "agent:main:aa:delete-1", do: "delete", ok: true, deleted: true, alreadyAbsent: false }]);

    const all = await tool.execute("5", { actions, phase: "all" });
    expect(all).toMatchObject({ phase: "all", totals: { ok: 3, failed: 0, total: 3, skipped: 1 } });

    gateway.request.mockClear();
    expect(await tool.execute("6", { actions: [action("restore_from_archive", 2)], phase: "all" })).toEqual({
      status: "ok",
      phase: "all",
      totals: { ok: 0, failed: 0, total: 0, skipped: 1 },
      chunks: 0,
      results: [],
    });
    expect(gateway.request).not.toHaveBeenCalled();
  });

  it("counts chunks of 100 and reports per-op failures without stopping", async () => {
    answer({
      "sessions.repoint": (p: { key: string }) => {
        if (p.key.endsWith("-7")) throw new Error("no such transcript");
        return { key: p.key, sessionId: "s" };
      },
    });
    const result = await tool.execute("7", { actions: Array.from({ length: 101 }, (_, i) => action("repoint", i)) });
    expect(result).toMatchObject({ status: "ok", chunks: 2, totals: { ok: 100, failed: 1, total: 101, skipped: 0 } });
    expect((result as any).results[7]).toEqual({ key: "agent:main:aa:repoint-7", do: "repoint", ok: false, error: "no such transcript" });
    expect(calls("sessions.repoint")).toHaveLength(101);
  });
});

describe("oc_sessions_restore_from_archive", () => {
  const tool = createSessionsRestoreFromArchiveTool();
  let sid: string;
  let dir: string;

  beforeEach(() => {
    sid = `0b1e6c2a-1111-2222-3333-${String(testNo).padStart(12, "0")}`;
    dir = nodePath.join(stateDir, "agents", "main", "sessions");
    nodeFs.mkdirSync(dir, { recursive: true });
  });

  function writeArchive(name: string, headerId = sid): string {
    const file = nodePath.join(dir, name);
    nodeFs.writeFileSync(file, `${JSON.stringify({ type: "session", id: headerId })}\n{"message":{"role":"user","content":"hi"}}\n`);
    return file;
  }

  it("validates the three arguments and refuses a chat that has a Trash proof", async () => {
    expect(await tool.execute("1", { archive: "/a", sessionId: sid })).toMatchObject({ error: "missing_argument", message: expect.stringContaining("`key`") });
    expect(await tool.execute("2", { key: "k", sessionId: sid })).toMatchObject({ error: "missing_argument", message: expect.stringContaining("`archive`") });
    expect(await tool.execute("3", { key: "k", archive: "/a" })).toMatchObject({ error: "missing_argument", message: expect.stringContaining("`sessionId`") });

    putTrashItem({
      entityType: "chat",
      entityKey: "agent:main:aa:trashed",
      parentKey: null,
      parentRelation: null,
      projectId: "default",
      title: null,
      deletedAt: "2026-07-18T00:00:00.000Z",
      snapshot: {
        version: 1,
        capturedAt: "2026-07-18T00:00:00.000Z",
        sessionKey: "agent:main:aa:trashed",
        agentId: "main",
        currentSessionId: sid,
        parent: null,
        generationIds: [sid],
        generations: [
          {
            sessionId: sid,
            candidatePaths: [nodePath.join(dir, `${sid}.jsonl`)],
            headerTimestamp: "2026-07-18T00:00:00.000Z",
            headerTimestampMs: Date.parse("2026-07-18T00:00:00.000Z"),
            variants: [
              {
                path: nodePath.join(dir, `${sid}.jsonl`),
                kind: "live",
                archiveTimestampMs: null,
                size: 1,
                mtimeMs: Date.parse("2026-07-18T00:00:00.000Z"),
                header: { id: sid, timestamp: "2026-07-18T00:00:00.000Z", timestampMs: Date.parse("2026-07-18T00:00:00.000Z"), parentSession: null },
              },
            ],
          },
        ],
        lineageStatus: "complete",
        missing: [],
        probeErrors: [],
        issues: [],
      } as never,
    });
    expect(await tool.execute("4", { key: "agent:main:aa:trashed", archive: "/a", sessionId: sid })).toMatchObject({
      status: "error",
      error: "trash_restore_required",
      message: expect.stringContaining("oc_sessions_restore_from_trash"),
    });
    expect(gateway.request).not.toHaveBeenCalled();
  });

  it("proves the archive before touching anything: absent, not a file, header mismatch, occupied target", async () => {
    const missing = nodePath.join(dir, "none.jsonl.reset.1");
    expect(await tool.execute("5", { key: "k", archive: missing, sessionId: sid })).toEqual({
      status: "error",
      error: "archive_not_found",
      message: `archive does not exist: ${missing}`,
    });
    expect(await tool.execute("6", { key: "k", archive: dir, sessionId: sid })).toEqual({
      status: "error",
      error: "archive_probe_failed",
      message: `Archive path is not a regular file: ${dir}`,
    });
    const wrong = writeArchive(`${sid}.jsonl.reset.1`, "someone-else");
    expect(await tool.execute("7", { key: "k", archive: wrong, sessionId: sid })).toEqual({
      status: "error",
      error: "header_mismatch",
      message: `archive header.id (someone-else) does not match requested sessionId (${sid})`,
    });
    const good = writeArchive(`${sid}.jsonl.deleted.2`);
    nodeFs.writeFileSync(nodePath.join(dir, `${sid}.jsonl`), "occupied");
    expect(await tool.execute("8", { key: "k", archive: good, sessionId: sid })).toEqual({
      status: "error",
      error: "derived_already_exists",
      message: `${nodePath.join(dir, `${sid}.jsonl`)} already exists; refusing to clobber. Move it aside first.`,
    });
    expect(nodeFs.existsSync(good)).toBe(true);
    expect(gateway.request).not.toHaveBeenCalled();
  });

  it("renames the generation into place and adopts it through the restore seam without loopback RPCs", async () => {
    const key = `agent:main:aa:restored-${testNo}`;
    const archive = writeArchive(`${sid}.jsonl.reset.2026-06-08T12-20-53.328Z`);
    expect(await tool.execute("9", { key, archive, sessionId: sid })).toEqual({
      status: "ok",
      key,
      sessionId: sid,
      created: true,
      previousSessionId: undefined,
      renamedFrom: archive,
      renamedTo: nodePath.join(dir, `${sid}.jsonl`),
      indexed: true,
      messageCount: 1,
      title: "hi",
      kind: "direct",
    });
    expect(gateway.request).not.toHaveBeenCalled();
    expect(nodeFs.existsSync(archive)).toBe(false);
    expect(nodeFs.existsSync(nodePath.join(dir, `${sid}.jsonl`))).toBe(true);
    expect(sessionIndexGet(key)).toMatchObject({ sessionId: sid, title: "hi", titleSource: "derived" });
  });

  it("rolls the rename back when adoption refuses a generation conflict", async () => {
    const key = `agent:main:aa:rollback-${testNo}`;
    const archive = writeArchive(`${sid}.jsonl.reset.3`);
    await SessionStore.upsert(sessionStorePathForAgent("main"), key, {
      sessionId: "different-live-session",
      updatedAt: Date.now(),
    });
    expect(await tool.execute("10", { key, archive, sessionId: sid })).toMatchObject({
      status: "error",
      error: "adopt_failed",
      message: expect.stringContaining("entry_exists_with_different_sessionId"),
    });
    expect(nodeFs.existsSync(archive)).toBe(true);
    expect(nodeFs.existsSync(nodePath.join(dir, `${sid}.jsonl`))).toBe(false);
    expect(gateway.request).not.toHaveBeenCalled();
  });

  it("refuses a sessionId that is a path, before anything is renamed", async () => {
    const key = "agent:main:aa:escape";
    const escaped = "../escaped-restore";
    const archive = writeArchive(`${sid}.jsonl.reset.4`, escaped);
    answer({
      "sessions.repoint": { key, sessionId: escaped, created: true },
      "sessions.list": { sessions: [{ key, sessionId: escaped, kind: "direct" }] },
    });

    expect(await tool.execute("12", { key, archive, sessionId: escaped })).toEqual({
      status: "error",
      error: "invalid_session_id",
      message: `sessionId must be a session id (the JSONL filename), not '${escaped}'.`,
    });
    expect(nodeFs.existsSync(archive)).toBe(true);
    expect(nodeFs.existsSync(nodePath.join(nodePath.dirname(dir), "escaped-restore.jsonl"))).toBe(false);
    expect(gateway.request).not.toHaveBeenCalled();
  });

  it("refuses an archive outside the canonical sessions dir with target JSONL not found and rolls back the rename", async () => {
    const key = `agent:main:aa:outside-${testNo}`;
    const outsideDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "outside-archive-"));
    const archive = nodePath.join(outsideDir, `${sid}.jsonl.reset.5`);
    const derived = nodePath.join(outsideDir, `${sid}.jsonl`);
    nodeFs.writeFileSync(
      archive,
      `${JSON.stringify({ type: "session", id: sid })}\n{"message":{"role":"user","content":"outside"}}\n`,
    );

    try {
      expect(await tool.execute("13", { key, archive, sessionId: sid })).toMatchObject({
        status: "error",
        error: "adopt_failed",
        message: expect.stringContaining(`target JSONL not found for sessionId=${sid}`),
      });
      expect(nodeFs.existsSync(archive)).toBe(true);
      expect(nodeFs.existsSync(derived)).toBe(false);
      expect(SessionStore.get(sessionStorePathForAgent("main"), key)).toBeUndefined();
      expect(sessionIndexGet(key)).toBeNull();
      expect(gateway.request).not.toHaveBeenCalled();
    } finally {
      nodeFs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });
});

describe("oc_sessions_find_reset_stubs", () => {
  const tool = createSessionsFindResetStubsTool();
  let agent: string;
  let sessionsDir: string;

  beforeEach(() => {
    agent = `finder-${testNo}`;
    sessionsDir = nodePath.join(stateDir, "agents", agent, "sessions");
  });

  async function seed(key: string, sessionId: string) {
    await SessionStore.upsert(nodePath.join(sessionsDir, "sessions.json"), key, { sessionId, updatedAt: Date.now() } as never);
  }

  function write(name: string, lines: unknown[]): string {
    nodeFs.mkdirSync(sessionsDir, { recursive: true });
    const file = nodePath.join(sessionsDir, name);
    nodeFs.writeFileSync(file, lines.map((line) => (typeof line === "string" ? line : JSON.stringify(line))).join("\n") + "\n");
    return file;
  }

  const header = (id: string, timestamp: string) => ({ type: "session", id, timestamp, cwd: "/app" });

  it("reports an unreadable sessions directory rather than treating it as empty", async () => {
    expect(await tool.execute("1", { agentId: "ghost" })).toMatchObject({
      status: "error",
      error: "sessions_dir_unreadable",
      message: expect.stringContaining("ENOENT"),
    });
  });

  it("pairs a blank reset stub with the archive made at the same instant, and an absent JSONL with its own archive", async () => {
    // Stub swap: a directive-only stub created 500ms after the archive.
    const k = (suffix: string) => `agent:${agent}:${suffix}`;
    await seed(k("aa:swapped"), "stub-1");
    write("stub-1.jsonl", [
      header("stub-1", "2026-06-08T12:20:53.828Z"),
      { message: { role: "user", content: "/model claude" } },
      { message: { role: "assistant", model: "gateway-injected", content: "Model set to claude" } },
    ]);
    const archive = write("real-1.jsonl.reset.2026-06-08T12-20-53.328Z", [
      header("real-1", "2026-06-01T00:00:00.000Z"),
      { message: { role: "user", content: "a real question with enough bytes to outweigh the stub" } },
      { message: { role: "assistant", model: "claude", content: "a real answer with enough bytes to outweigh the stub" } },
    ]);
    // A smaller archive at the same instant must lose to the larger one.
    write("tiny.jsonl.deleted.2026-06-08T12-20-53.500Z", [header("tiny", "2026-06-01T00:00:00.000Z")]);
    // Missing JSONL with an archive for the same session id.
    await seed(k("aa:absent"), "gone-2");
    const goneArchive = write("gone-2.jsonl.deleted.2026-06-09T08-00-00.000Z", [header("gone-2", "2026-06-09T07:59:00.000Z"), "x".repeat(100)]);
    // A real conversation under the stub size: no proposal.
    await seed(k("aa:real"), "live-3");
    write("live-3.jsonl", [
      header("live-3", "2026-06-08T12:20:53.900Z"),
      { message: { role: "user", content: "hello" } },
      { message: { role: "assistant", model: "claude", content: "hi" } },
    ]);
    // Out of the requested prefix: never scanned.
    await seed(k("cron:job"), "cron-4");

    const result = await tool.execute("2", { agentId: agent, sessionKeyPrefix: k("aa:") });
    expect(result).toMatchObject({
      status: "ok",
      agentId: agent,
      sessionsDir,
      scanned: 3,
      archivesOnDisk: 3,
      stubsSeen: 1,
      proposalsCount: 2,
      capHit: false,
      note: expect.stringContaining("Apply each proposal with oc_sessions_restore_from_archive"),
    });
    const proposals = (result as any).proposals as any[];
    expect(proposals.find((p) => p.key === k("aa:absent"))).toEqual({
      do: "restore_from_archive",
      key: k("aa:absent"),
      archive: goneArchive,
      sessionId: "gone-2",
      kind: "missing-jsonl",
      reason: "sessions.db points at an absent current JSONL; a matching archive exists on disk",
      archiveInfo: { bytes: nodeFs.statSync(goneArchive).size, archivedAt: "2026-06-09T08:00:00.000Z" },
    });
    expect(proposals.find((p) => p.key === k("aa:swapped"))).toEqual({
      do: "restore_from_archive",
      key: k("aa:swapped"),
      archive,
      sessionId: "real-1",
      kind: "stub-swap",
      reason: "live transcript is a blank reset stub (directives only); a larger archive was created at the same instant",
      stub: {
        sessionId: "stub-1",
        bytes: nodeFs.statSync(nodePath.join(sessionsDir, "stub-1.jsonl")).size,
        cwd: "/app",
        createdAt: "2026-06-08T12:20:53.828Z",
      },
      archiveInfo: { bytes: nodeFs.statSync(archive).size, archivedAt: "2026-06-08T12:20:53.328Z" },
    });
  });

  // A fresh chat gets typed system entries without anybody speaking: a Player One
  // Sidekick line, a mode change, the trailing context. Each is stored as a user
  // row, and each used to count as a real turn, so the stub was never found.
  it("does not count typed system entries as turns, so a stub that holds only them is still a stub", async () => {
    const key = `agent:${agent}:aa:entries`;
    await seed(key, "stub-6");
    write("stub-6.jsonl", [
      header("stub-6", "2026-06-08T12:20:53.828Z"),
      { message: { role: "user", content: "/model claude" } },
      { message: { role: "assistant", model: "gateway-injected", content: "Model set to claude" } },
      { message: buildSystemEntryMessage({ type: "sidekick-mode-changed", text: "Sidekick on Studio PC switched to Full access." }) },
      { message: buildSystemEntryMessage({ type: "mode-change", text: "Speak back is on." }) },
      { message: buildSystemEntryMessage({ type: "agent-turn-context", text: "[Active surfaces: web chat]" }) },
      { message: buildSystemEntryMessage({ type: "system-notice", text: "The voice call ended." }) },
    ]);
    const archive = write("real-6.jsonl.reset.2026-06-08T12-20-53.328Z", [
      header("real-6", "2026-06-01T00:00:00.000Z"),
      { message: { role: "user", content: "a real question with enough bytes to outweigh the stub, and then some more" } },
      { message: { role: "assistant", model: "claude", content: "a real answer with enough bytes to outweigh the stub, and then some more" } },
      { message: { role: "user", content: "x".repeat(1_000) } },
    ]);

    const result = await tool.execute("4", { agentId: agent });
    expect(result).toMatchObject({ stubsSeen: 1, proposalsCount: 1 });
    expect((result as any).proposals).toEqual([
      expect.objectContaining({ key, archive, sessionId: "real-6", kind: "stub-swap" }),
    ]);
  });

  it("leaves a stub alone when no larger archive sits inside the reset window, and answers plainly when nothing is found", async () => {
    await seed(`agent:${agent}:aa:lonely`, "stub-5");
    write("stub-5.jsonl", [header("stub-5", "2026-06-08T12:21:30.000Z"), { message: { role: "user", content: "/model x" } }]);
    write("old.jsonl.reset.2026-06-08T12-20-53.328Z", [header("old", "2026-06-01T00:00:00.000Z"), "y".repeat(200)]);
    const result = await tool.execute("3", { agentId: agent });
    expect(result).toMatchObject({
      scanned: 1,
      stubsSeen: 1,
      proposalsCount: 0,
      proposals: [],
      note: expect.stringContaining("No reset-swapped chats found"),
    });
  });
});
