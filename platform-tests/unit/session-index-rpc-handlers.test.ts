/**
 * Characterisation of the session_index.* and trash.* runtime methods at the
 * RPC boundary: parameter validation, the error codes and messages a client
 * sees, the wire shape of each payload and the domain events each method
 * publishes. Written against the plugin registration so the same suite can
 * run against the runtime handlers after the move (plugin-migration chunk 09).
 *
 * The main session-index suite drives the trash move / restore / purge / list
 * paths in depth; this file covers the eighteen methods it does not drive and
 * the validation branches of the ones it does.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
import {
  getChatCatalogDb,
  type CaptureChatTrashProofParams,
  type ChatTrashLineageStatus,
  type ChatTrashProofSnapshotV1,
} from "easy/plugin-sdk/chat-catalog";
// The rule moved beside `errorShape` on 2026-08-30 so BOTH readers of a
// refusal could share it without a new module costing seven seams a module
// each; it was exported from `gateway/client.js` when this pin was written.
import { resolveGatewayErrorShape } from "../../runtime/src/gateway/protocol/schema/error-codes.js";

const events = vi.hoisted(() => ({
  emitSessionIndexUpdated: vi.fn(),
  emitSessionIndexRead: vi.fn(),
  emitSessionIndexReadScope: vi.fn(),
}));

vi.mock(
  "../../runtime/src/infra/domain-events/publishers.js",
  async (importOriginal) => ({
    // importOriginal plus overrides: the seam carries the whole bus, the
    // publishers and the store, and a factory naming only what this file stubs
    // would blank the rest for every other importer in the graph.
    ...(await importOriginal<Record<string, unknown>>()),
    ...events,
  }),
);

vi.mock("easy/plugin-sdk/system-entry", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  appendSystemEntry: vi.fn(() => ({
    ok: true,
    messageId: "test-system-entry",
  })),
}));

const sessionStoreMocks = vi.hoisted(() => ({
  get: vi.fn(),
  list: vi.fn(() => []),
  mutate: vi.fn(async () => undefined),
  reconcileTitle: vi.fn(async () => ({ state: "unchanged", current: null })),
  refreshTitleCache: vi.fn(async () => true),
  setTitle: vi.fn(async () => ({ state: "changed", current: null })),
}));

vi.mock("../../runtime/src/config/io.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  loadConfig: () => ({}),
}));

vi.mock("../../runtime/src/config/sessions.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveStorePath: (
    _store: string | undefined,
    options: { agentId: string },
  ) => `C:/test-state/agents/${options.agentId}/sessions/sessions.json`,
  SessionStore: sessionStoreMocks,
}));

vi.mock("../../runtime/src/gateway/session-utils.js", () => ({
  // The hub reaches the subagent registry and, through it, the channel
  // extensions, which this lane cannot resolve. The trash handlers take their
  // authoritative session group from here; each case injects its own loader.
  loadSessionGroup: (sessionKey: string) => {
    if (typeof injectedGroupLoader !== "function") {
      throw new Error("authoritative_session_group_unavailable");
    }
    return injectedGroupLoader({ sessionKey });
  },
  // The team readers build every row through the hub's one builder, which
  // reads the live-run registry. A stand-in that passes the catalogue facts
  // through keeps these cases about the HANDLER (which key it resolves, the
  // order, the limit, the envelope); the real builder is proven where the
  // registry resolves, in runtime/src/chat-catalog/session-team.test.ts.
  // The two bounded entry readers (7c1ed1664): the team tree reads entries for
  // its lead chain and one page of helpers, the catalogue list reads the
  // descriptions of the page it answers with. Neither store exists in this
  // harness, so both read nothing, which is the real readers' answer for a
  // store they cannot open.
  loadSessionEntriesForKeys: () => ({}),
  readChatDescriptions: () => new Map<string, string>(),
  buildSessionGroupMember: (params: {
    key: string;
    depth: number;
    parentKey?: string;
    childKeys: string[];
  }) => ({
    key: params.key,
    agentId: params.key.split(":")[1] ?? "main",
    parentKey: params.parentKey,
    childKeys: params.childKeys,
    role: params.depth === 0 ? "root" : "child",
    depth: params.depth,
  }),
}));

const sessionFiles = vi.hoisted(() => ({
  loadSessionMeta: vi.fn(async () => null as Record<string, unknown> | null),
}));

vi.mock(
  "../../runtime/src/sessions/session-files.js",
  async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    ...sessionFiles,
  }),
);

import {
  closeOrchestrationDb as closeDb,
  setOrchestrationDbPathForTests as setDbPathForTests,
} from "../../runtime/src/easy-db/orchestration-store.js";
import { createProject, DEFAULT_PROJECT_ID } from "easy/plugin-sdk/projects";
import { sessionIndexHandlers } from "../../runtime/src/gateway/server-methods/session-index.js";
import { trashHandlers } from "../../runtime/src/gateway/server-methods/trash.js";

// The plugin used to register these through api.registerGatewayMethod; they are
// core handler maps now. This keeps every case's registration-shaped install,
// and routes the trash handlers' session-group loader through whatever the
// case injects as api.runtime.subagent.getSessionGroup (see the hub double).
let injectedGroupLoader:
  ((params: { sessionKey: string }) => unknown) | undefined;
function registerSessionIndexRpcs(api: {
  runtime?: {
    subagent?: {
      getSessionGroup?: (params: { sessionKey: string }) => unknown;
    };
  };
  registerGatewayMethod(name: string, handler: any): void;
}): void {
  injectedGroupLoader = api.runtime?.subagent?.getSessionGroup;
  for (const [name, handler] of Object.entries({
    ...sessionIndexHandlers,
    ...trashHandlers,
  })) {
    api.registerGatewayMethod(name, handler);
  }
}
import {
  sessionIndexGet,
  sessionIndexList,
} from "../../runtime/src/chat-catalog/session-index.js";
import {
  setTrashProofCaptureForTests,
  trashChatCount,
  trashChatMoveTree,
  type AuthoritativeChatTrashGroupMember,
} from "../../runtime/src/trash/chat-trash.js";

type Response = { ok: boolean; payload: any };
type Handler = (request: {
  params: unknown;
  respond: (ok: boolean, payload: unknown) => void;
}) => Promise<void>;

let tmpDir: string;
let authoritativeGroupMembers: AuthoritativeChatTrashGroupMember[] | null =
  null;

function loadTestTrashGroup(rootKey: string) {
  const members = authoritativeGroupMembers;
  if (members) return { rootKey, activeKey: rootKey, members };
  const row = getChatCatalogDb()
    .prepare(
      "SELECT sessionId, agentId FROM session_index WHERE sessionKey = ?",
    )
    .get(rootKey) as { sessionId: string; agentId: string } | undefined;
  return row
    ? {
        rootKey,
        activeKey: rootKey,
        members: [
          {
            key: rootKey,
            sessionId: row.sessionId,
            agentId: row.agentId,
            childKeys: [],
          },
        ],
      }
    : null;
}

function testTrashProof(
  params: CaptureChatTrashProofParams,
  lineageStatus: ChatTrashLineageStatus = "complete",
): ChatTrashProofSnapshotV1 {
  const transcriptPath = nodePath.join(
    tmpDir,
    `${params.currentSessionId}.jsonl`,
  );
  return {
    version: 1,
    capturedAt: "2026-07-18T00:00:00.000Z",
    sessionKey: params.sessionKey,
    agentId: params.agentId,
    currentSessionId: params.currentSessionId,
    parent:
      params.parentKey && params.parentRelation
        ? { key: params.parentKey, relation: params.parentRelation }
        : null,
    generationIds: [params.currentSessionId],
    generations: [
      {
        sessionId: params.currentSessionId,
        candidatePaths: [transcriptPath],
        headerTimestamp: "2026-07-18T00:00:00.000Z",
        headerTimestampMs: Date.parse("2026-07-18T00:00:00.000Z"),
        variants: [
          {
            path: transcriptPath,
            kind: "live",
            archiveTimestampMs: null,
            size: 1,
            mtimeMs: Date.parse("2026-07-18T00:00:00.000Z"),
            header: {
              id: params.currentSessionId,
              timestamp: "2026-07-18T00:00:00.000Z",
              timestampMs: Date.parse("2026-07-18T00:00:00.000Z"),
              parentSession: null,
            },
          },
        ],
      },
    ],
    lineageStatus,
    missing: [],
    probeErrors: [],
    issues: [],
  };
}

function insertRow(params: {
  sessionKey: string;
  sessionId?: string;
  agentId?: string;
  title?: string;
  firstText?: string;
  lastText?: string;
  messageCount?: number;
  projectId?: string;
  unread?: boolean;
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
  updatedAt?: string;
}) {
  const ts = params.updatedAt ?? "2026-05-01T00:00:00.000Z";
  getChatCatalogDb()
    .prepare(
      `INSERT INTO session_index
         (sessionKey, sessionId, agentId, projectId, title, firstText, lastText, messageCount,
          unread, unreadAgentCount, model, inputTokens, outputTokens, totalTokens,
          createdAt, updatedAt, lastTextAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      params.sessionKey,
      params.sessionId ??
        `sid-${params.sessionKey.replace(/[^a-z0-9]+/gi, "-")}`,
      params.agentId ?? "main",
      params.projectId ?? DEFAULT_PROJECT_ID,
      params.title ?? null,
      params.firstText ?? null,
      params.lastText ?? null,
      params.messageCount ?? 1,
      params.unread ? 1 : 0,
      params.unread ? 1 : 0,
      params.model ?? null,
      params.inputTokens ?? 0,
      params.outputTokens ?? 0,
      (params.inputTokens ?? 0) + (params.outputTokens ?? 0),
      ts,
      ts,
      ts,
    );
}

function install(): Map<string, Handler> {
  const methods = new Map<string, Handler>();
  registerSessionIndexRpcs({
    runtime: {
      subagent: {
        getSessionGroup: ({ sessionKey }: { sessionKey: string }) =>
          loadTestTrashGroup(sessionKey),
      },
    },
    registerGatewayMethod(name: string, handler: Handler) {
      methods.set(name, handler);
    },
  } as any);
  return methods;
}

async function call(
  methods: Map<string, Handler>,
  name: string,
  params: unknown,
): Promise<Response> {
  const handler = methods.get(name);
  if (!handler) throw new Error(`method not registered: ${name}`);
  let response: Response | undefined;
  await handler({
    params,
    respond: (ok, payload) => {
      response = { ok, payload };
    },
  });
  if (!response) throw new Error(`${name} did not respond`);
  return response;
}

beforeEach(() => {
  vi.clearAllMocks();
  sessionStoreMocks.get.mockReset();
  sessionStoreMocks.list.mockReset().mockReturnValue([]);
  sessionStoreMocks.refreshTitleCache.mockReset().mockResolvedValue(true);
  sessionStoreMocks.reconcileTitle
    .mockReset()
    .mockResolvedValue({ state: "unchanged", current: null });
  sessionFiles.loadSessionMeta.mockReset().mockResolvedValue(null);
  tmpDir = nodeFs.mkdtempSync(
    nodePath.join(nodeOs.tmpdir(), "session-index-rpc-"),
  );
  setDbPathForTests(nodePath.join(tmpDir, "test.db"));
  setTrashProofCaptureForTests((params) => testTrashProof(params));
  authoritativeGroupMembers = null;
});

afterEach(() => {
  setTrashProofCaptureForTests(null);
  closeDb();
  setDbPathForTests(null);
  try {
    nodeFs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    // best effort
  }
});

describe("registration", () => {
  it("registers every session_index.* and trash.* method name the UI calls", () => {
    const names = [...install().keys()].sort();
    expect(names).toEqual(
      [
        "session_index.archive",
        "session_index.archiveMany",
        "session_index.assignInitial",
        "session_index.context_usage",
        "session_index.counts",
        "session_index.delete",
        "session_index.get",
        "session_index.list",
        "session_index.markRead",
        "session_index.mark_all_read",
        "session_index.pin",
        "session_index.purge",
        "session_index.reconcile",
        "session_index.reindex",
        "session_index.restore",
        "session_index.search",
        "session_index.setCurrentPreview",
        "session_index.setProject",
        "session_index.setProjects",
        "session_index.stats",
        "session_index.unarchive",
        "session_index.unpin",
        "session_index.usage",
        "session_team.get",
        "session_team.tree",
        "trash.cleanupAbsent",
        "trash.count",
        "trash.list",
        "trash.move",
        "trash.purge",
        "trash.restore",
        "trash.subtree",
      ].sort(),
    );
  });
});

describe("session_team.tree", () => {
  const ROOT = "agent:main:aa:tree-root";
  const HELPER = "agent:main:subagent:tree-helper";
  const GRANDCHILD = "agent:main:subagent:tree-grandchild";

  function stampLineage(
    sessionKey: string,
    lineage: { leadKey: string | null; rootKey: string; depth: number },
  ) {
    getChatCatalogDb()
      .prepare(
        "UPDATE session_index SET leadKey = ?, rootKey = ?, depth = ? WHERE sessionKey = ?",
      )
      .run(lineage.leadKey, lineage.rootKey, lineage.depth, sessionKey);
  }

  it("answers every level under the root, depth first, from a session key or the root key", async () => {
    const methods = install();
    insertRow({ sessionKey: ROOT });
    insertRow({ sessionKey: HELPER });
    insertRow({ sessionKey: GRANDCHILD });
    stampLineage(ROOT, { leadKey: null, rootKey: ROOT, depth: 0 });
    stampLineage(HELPER, { leadKey: ROOT, rootKey: ROOT, depth: 1 });
    stampLineage(GRANDCHILD, { leadKey: HELPER, rootKey: ROOT, depth: 2 });

    const fromLeaf = await call(methods, "session_team.tree", {
      sessionKey: GRANDCHILD,
    });
    expect(fromLeaf).toMatchObject({ ok: true });
    expect(fromLeaf.payload.tree.rootKey).toBe(ROOT);
    expect(fromLeaf.payload.tree.truncated).toBe(false);
    expect(
      fromLeaf.payload.tree.rows.map(
        (row: { key: string; depth: number; parentKey?: string }) => [
          row.key,
          row.depth,
          row.parentKey,
        ],
      ),
    ).toEqual([
      [ROOT, 0, undefined],
      [HELPER, 1, ROOT],
      [GRANDCHILD, 2, HELPER],
    ]);

    const fromRoot = await call(methods, "session_team.tree", {
      rootKey: ROOT,
      limit: 2,
    });
    expect(fromRoot).toMatchObject({ ok: true });
    expect(
      fromRoot.payload.tree.rows.map((row: { key: string }) => row.key),
    ).toEqual([ROOT, HELPER]);
    expect(fromRoot.payload.tree.truncated).toBe(true);
  });

  it("refuses a call that names neither key, and a malformed root key", async () => {
    const methods = install();
    expect(await call(methods, "session_team.tree", {})).toEqual({
      ok: false,
      payload: {
        error: "missing rootKey or sessionKey",
        message: "sessionKey is required.",
      },
    });
    const malformed = await call(methods, "session_team.tree", {
      rootKey: "agent::aa:x",
    });
    expect(malformed.ok).toBe(false);
    expect(malformed.payload.error).toBe("invalid_request");
  });
});

describe("pin, unpin, archive", () => {
  it("pins with a label, publishes the change and rejects a missing key", async () => {
    const methods = install();
    const sessionKey = "agent:main:aa:pin-me";
    insertRow({ sessionKey });

    expect(await call(methods, "session_index.pin", {})).toEqual({
      ok: false,
      payload: {
        error: "missing sessionKey",
        message: "sessionKey is required.",
      },
    });
    expect(
      await call(methods, "session_index.pin", { sessionKey, label: "Keep" }),
    ).toEqual({
      ok: true,
      payload: { ok: true },
    });
    expect(sessionIndexGet(sessionKey)).toMatchObject({
      isPinned: true,
      pinLabel: "Keep",
    });
    expect(events.emitSessionIndexUpdated).toHaveBeenCalledWith(sessionKey, {
      action: "pin",
    });

    expect(await call(methods, "session_index.unpin", { sessionKey })).toEqual({
      ok: true,
      payload: { ok: true },
    });
    expect(sessionIndexGet(sessionKey)).toMatchObject({
      isPinned: false,
      pinLabel: null,
    });
    expect(events.emitSessionIndexUpdated).toHaveBeenLastCalledWith(
      sessionKey,
      { action: "unpin" },
    );
    expect(await call(methods, "session_index.unpin", {})).toEqual({
      ok: false,
      payload: {
        error: "missing sessionKey",
        message: "sessionKey is required.",
      },
    });
  });

  it("archives and unarchives one chat with the isArchived flag on the event", async () => {
    const methods = install();
    const sessionKey = "agent:main:aa:archive-me";
    insertRow({ sessionKey });

    expect(
      await call(methods, "session_index.archive", { sessionKey }),
    ).toEqual({
      ok: true,
      payload: { ok: true },
    });
    expect(sessionIndexGet(sessionKey)?.isArchived).toBe(true);
    expect(events.emitSessionIndexUpdated).toHaveBeenLastCalledWith(
      sessionKey,
      {
        action: "archive",
        isArchived: true,
      },
    );

    expect(
      await call(methods, "session_index.unarchive", { sessionKey }),
    ).toEqual({
      ok: true,
      payload: { ok: true },
    });
    expect(sessionIndexGet(sessionKey)?.isArchived).toBe(false);
    expect(events.emitSessionIndexUpdated).toHaveBeenLastCalledWith(
      sessionKey,
      {
        action: "unarchive",
        isArchived: false,
      },
    );
    for (const name of ["session_index.archive", "session_index.unarchive"]) {
      expect(await call(methods, name, {})).toEqual({
        ok: false,
        payload: {
          error: "missing sessionKey",
          message: "sessionKey is required.",
        },
      });
    }
  });

  it("archiveMany requires keys, caps the batch at 500 and dedupes the rest", async () => {
    const methods = install();
    expect(
      await call(methods, "session_index.archiveMany", { sessionKeys: [] }),
    ).toEqual({
      ok: false,
      payload: {
        error: "session_keys_required",
        message: "sessionKeys is required and must not be empty.",
      },
    });
    expect(
      await call(methods, "session_index.archiveMany", {
        sessionKeys: Array.from(
          { length: 501 },
          (_, i) => `agent:main:aa:bulk-${i}`,
        ),
      }),
    ).toEqual({
      ok: false,
      payload: {
        error: "too_many_session_keys",
        max: 500,
        message: "At most 500 session keys can be given at once.",
      },
    });

    // The `42` used to be filtered out before the check AND before the reader,
    // so this batch archived two chats and answered ok:true for a batch that
    // named something the verb never touched. It refuses and names it now.
    expect(
      await call(methods, "session_index.archiveMany", {
        sessionKeys: ["agent:main:aa:bulk-a", 42, "agent:main:aa:bulk-b"],
      }),
    ).toMatchObject({
      ok: false,
      payload: { error: "invalid_request", entries: [{ index: 1, value: 42 }] },
    });

    insertRow({ sessionKey: "agent:main:aa:bulk-a" });
    const response = await call(methods, "session_index.archiveMany", {
      sessionKeys: [
        "agent:main:aa:bulk-a",
        " agent:main:aa:bulk-a ",
        "agent:main:aa:bulk-b",
      ],
    });
    expect(response).toEqual({
      ok: true,
      payload: {
        ok: true,
        sessionKeys: ["agent:main:aa:bulk-a", "agent:main:aa:bulk-b"],
      },
    });
    expect(events.emitSessionIndexUpdated).toHaveBeenCalledWith("*", {
      action: "archive_bulk",
      isArchived: true,
      sessionKeys: ["agent:main:aa:bulk-a", "agent:main:aa:bulk-b"],
    });
    // A key with no row is upserted so the archive sticks when the chat lands.
    expect(sessionIndexGet("agent:main:aa:bulk-b")?.isArchived).toBe(true);
  });
});

describe("project assignment", () => {
  it("setProjects caps the batch and assignInitial refuses a started chat elsewhere", async () => {
    const methods = install();
    const project = createProject({ name: "Assign scope" });
    expect(
      await call(methods, "session_index.setProjects", {
        sessionKeys: Array.from(
          { length: 501 },
          (_, i) => `agent:main:aa:many-${i}`,
        ),
        projectId: project.id,
      }),
    ).toEqual({
      ok: false,
      payload: {
        error: "too_many_session_keys",
        max: 500,
        message: "At most 500 session keys can be given at once.",
      },
    });
    expect(
      await call(methods, "session_index.setProjects", {
        sessionKeys: ["agent:main:aa:x"],
      }),
    ).toEqual({
      ok: false,
      payload: {
        error: "project_id_required",
        message: "projectId is required.",
      },
    });

    const started = "agent:main:aa:started";
    insertRow({ sessionKey: started, messageCount: 3 });
    expect(
      await call(methods, "session_index.assignInitial", {
        sessionKey: started,
        projectId: project.id,
      }),
    ).toEqual({
      ok: false,
      payload: {
        error: "session_already_started_use_set_project",
        message: "session_already_started_use_set_project",
      },
    });
    expect(
      await call(methods, "session_index.assignInitial", {
        sessionKey: "",
        projectId: "x",
      }),
    ).toEqual({
      ok: false,
      payload: {
        error: "session_key_required",
        message: "sessionKey is required.",
      },
    });
    expect(
      await call(methods, "session_index.assignInitial", {
        sessionKey: "k",
        projectId: " ",
      }),
    ).toEqual({
      ok: false,
      payload: {
        error: "project_id_required",
        message: "projectId is required.",
      },
    });
  });
});

describe("legacy delete and purge verbs", () => {
  it("refuse with the verified-trash guidance and never touch the row", async () => {
    const methods = install();
    const sessionKey = "agent:main:aa:legacy-delete";
    insertRow({ sessionKey });
    const deleteRefusal = await call(methods, "session_index.delete", {
      sessionKey,
    });
    expect(deleteRefusal.ok).toBe(false);
    // A guard rail that redirects has to say what the redirect TAKES. The old
    // sentence stopped at the method name, and the 0.3.198 shakedown followed
    // it into `unsupported_trash_type` and then `trash_chat_session_id_missing`
    // and left the chat behind.
    expect((deleteRefusal.payload as { error: string }).error).toBe(
      "verified_trash_move_required",
    );
    const deleteMessage = (deleteRefusal.payload as { message: string })
      .message;
    // 0.3.206 gave the verb one case it can prove (a catalogue row with no
    // session and no linked chats); a row bound to a generation is still a
    // redirect, and the sentence names which proof failed.
    expect(deleteMessage).toContain(
      "session_index.delete removes only a catalogue row with no session and no linked chats (generation_bound); it cannot prove a chat tree.",
    );
    expect(deleteMessage).toContain(
      '{type:"chat", key: <sessionKey>, items: [{key, parentKey, parentRelation, sessionId}, ...]}',
    );
    expect(deleteMessage).toContain('{type:"chat", key, sessionId}');
    expect(deleteMessage).toContain("oc_sessions_delete");
    expect(await call(methods, "session_index.purge", { sessionKey })).toEqual({
      ok: false,
      payload: {
        error: "verified_trash_purge_required",
        message:
          "Permanent deletion must verify the gateway session, transcript files and linked chats before calling trash.purge.",
      },
    });
    expect(await call(methods, "session_index.delete", {})).toEqual({
      ok: false,
      payload: {
        error: "missing sessionKey",
        message: "sessionKey is required.",
      },
    });
    expect(sessionIndexGet(sessionKey)).not.toBeNull();
  });

  it("restore reports restored:false for an untrashed chat and publishes nothing", async () => {
    const methods = install();
    const sessionKey = "agent:main:aa:not-trashed";
    insertRow({ sessionKey });
    expect(
      await call(methods, "session_index.restore", { sessionKey }),
    ).toEqual({
      ok: true,
      payload: { ok: true, restored: false },
    });
    expect(events.emitSessionIndexUpdated).not.toHaveBeenCalled();
    expect(sessionStoreMocks.refreshTitleCache).not.toHaveBeenCalled();
    expect(await call(methods, "session_index.restore", {})).toEqual({
      ok: false,
      payload: {
        error: "missing sessionKey",
        message: "sessionKey is required.",
      },
    });
  });
});

/**
 * The 0.3.198 shakedown's N8: between them, `session_index.delete` and
 * `trash.move` could not remove one chat. `delete` refused and named
 * `trash.move`; `trash.move` answered `unsupported_trash_type` for every type
 * the driver guessed, and `trash_chat_session_id_missing:<key>` for the right
 * one -- naming the field the driver had just supplied at the top level, where
 * only `items[].sessionId` was ever read.
 *
 * The catalogue row with an empty session id is the state `oc_session_index_repair`
 * exists for, and it is reproduced here: the catalogue has no identity for the
 * chat and the authoritative session group does.
 */
describe("trash.move on a chat the catalogue has no session id for", () => {
  const sessionKey = "agent:general:dashboard:940e6489-shakedown";
  const sessionId = "d2a2e390-ea6d-442f-b646-37bbb9fa0fad";

  function withStaleCatalogueRow(): Map<string, Handler> {
    const methods = install();
    insertRow({ sessionKey, sessionId: "", agentId: "general" });
    // The runtime store knows the generation even though the catalogue does not.
    authoritativeGroupMembers = [
      { key: sessionKey, sessionId, agentId: "general", childKeys: [] },
    ];
    return methods;
  }

  it("refuses with a message naming how to supply the session id", async () => {
    const methods = withStaleCatalogueRow();
    const response = await call(methods, "trash.move", {
      type: "chat",
      key: sessionKey,
    });
    expect(response.ok).toBe(false);
    expect((response.payload as { error: string }).error).toBe(
      "trash_chat_session_id_missing",
    );
    const message = (response.payload as { message: string }).message;
    expect(message).toContain('{type:"chat", key, sessionId}');
    expect(message).toContain("items[]");
    expect(message).toContain("oc_session_index_repair");
    expect(trashChatCount()).toBe(0);
  });

  // THE CASE: the shape the shakedown sent, which used to drop the sessionId.
  it("moves the chat when the sessionId is given beside the key", async () => {
    const methods = withStaleCatalogueRow();
    const response = await call(methods, "trash.move", {
      type: "chat",
      key: sessionKey,
      sessionId,
    });
    expect(response).toMatchObject({
      ok: true,
      payload: { ok: true, moved: true, sessionKeys: [sessionKey] },
    });
    expect(trashChatCount()).toBe(1);
    expect(events.emitSessionIndexUpdated).toHaveBeenCalledWith(
      "*",
      expect.objectContaining({
        action: "trash_bulk",
        trashType: "chat",
        sessionKeys: [sessionKey],
      }),
    );
  });

  // The seed is sugar for items:[{key, sessionId}] and carries no more
  // authority: a wrong generation is still refused by the same check.
  it("still refuses a sessionId that is not the live generation", async () => {
    const methods = withStaleCatalogueRow();
    const response = await call(methods, "trash.move", {
      type: "chat",
      key: sessionKey,
      sessionId: "0000ffff-0000-0000-0000-000000000000",
    });
    expect(response.ok).toBe(false);
    expect((response.payload as { error: string }).error).toBe(
      "trash_generation_conflict",
    );
    expect(trashChatCount()).toBe(0);
  });

  // An explicit items entry is the documented route and must win, so the seed
  // can never quietly overwrite what the caller spelled out.
  it("lets an explicit items entry for the root win over the seed", async () => {
    const methods = withStaleCatalogueRow();
    const response = await call(methods, "trash.move", {
      type: "chat",
      key: sessionKey,
      sessionId: "0000ffff-0000-0000-0000-000000000000",
      items: [{ key: sessionKey, sessionId }],
    });
    expect(response).toMatchObject({
      ok: true,
      payload: { ok: true, moved: true },
    });
    expect(trashChatCount()).toBe(1);
  });

  it("names the accepted type when the caller guesses another one", async () => {
    const methods = withStaleCatalogueRow();
    for (const type of ["session", "sessions", "gateway_session"]) {
      expect(
        await call(methods, "trash.move", { type, key: sessionKey }),
      ).toEqual({
        ok: false,
        payload: {
          error: "unsupported_trash_type",
          message: 'Trash supports one entity type. Pass type:"chat".',
        },
      });
    }
    expect(trashChatCount()).toBe(0);
  });
});

describe("trash.cleanupAbsent and trash.subtree", () => {
  it("validates the type, the key and the verified set before touching the catalogue", async () => {
    const methods = install();
    // The message used to be the bare code, so a caller learned neither the
    // accepted type nor that there is only one.
    expect(
      await call(methods, "trash.cleanupAbsent", {
        type: "bookmark",
        key: "x",
      }),
    ).toEqual({
      ok: false,
      payload: {
        error: "unsupported_trash_type",
        message: 'Trash supports one entity type. Pass type:"chat".',
      },
    });
    expect(
      await call(methods, "trash.cleanupAbsent", { type: "chat", key: "  " }),
    ).toEqual({
      ok: false,
      payload: { error: "missing key", message: "key is required." },
    });
    const sessionKey = "agent:main:aa:absent-mismatch";
    insertRow({ sessionKey });
    expect(
      await call(methods, "trash.cleanupAbsent", {
        type: "chat",
        key: sessionKey,
        items: [{ key: sessionKey }],
        verifiedSessionKeys: [],
      }),
    ).toEqual({
      ok: false,
      payload: {
        error: "trash_chat_absent_verified_keys_mismatch",
        message: "trash_chat_absent_verified_keys_mismatch",
      },
    });
    expect(sessionIndexGet(sessionKey)).not.toBeNull();
  });

  it("removes a verified absent tree from the catalogue and tells search to drop it", async () => {
    const methods = install();
    const sessionKey = "agent:main:aa:absent-gone";
    insertRow({ sessionKey, sessionId: "sid-absent-gone" });
    setTrashProofCaptureForTests((params) =>
      testTrashProof(params, "current_absent"),
    );
    sessionStoreMocks.get.mockReturnValue(undefined);

    const response = await call(methods, "trash.cleanupAbsent", {
      type: "chat",
      key: sessionKey,
      items: [{ key: sessionKey, sessionId: "sid-absent-gone" }],
      verifiedSessionKeys: [sessionKey],
    });
    expect(response).toEqual({
      ok: true,
      payload: { ok: true, cleaned: true, sessionKeys: [sessionKey] },
    });
    expect(events.emitSessionIndexUpdated).toHaveBeenCalledWith("*", {
      action: "trash_bulk",
      trashType: "chat",
      sessionKeys: [sessionKey],
      searchDeleteSessionKeys: [sessionKey],
    });
    expect(sessionIndexGet(sessionKey)).toBeNull();
    expect(trashChatCount()).toBe(0);
  });

  it("subtree returns the trashed tree in deletion order and requires a key", async () => {
    const methods = install();
    const rootKey = "agent:main:aa:subtree-root";
    const childKey = "agent:worker:subagent:subtree-child";
    insertRow({ sessionKey: rootKey, sessionId: "sid-subtree-root" });
    insertRow({
      sessionKey: childKey,
      sessionId: "sid-subtree-child",
      agentId: "worker",
    });
    authoritativeGroupMembers = [
      {
        key: rootKey,
        sessionId: "sid-subtree-root",
        agentId: "main",
        childKeys: [childKey],
      },
      {
        key: childKey,
        sessionId: "sid-subtree-child",
        agentId: "worker",
        parentKey: rootKey,
        parentRelation: "spawnedBy",
        childKeys: [],
      },
    ];
    trashChatMoveTree(
      rootKey,
      [
        { key: rootKey, sessionId: "sid-subtree-root" },
        {
          key: childKey,
          sessionId: "sid-subtree-child",
          agentId: "worker",
          parentKey: rootKey,
          parentRelation: "spawnedBy",
        },
      ],
      loadTestTrashGroup,
    );

    expect(await call(methods, "trash.subtree", { type: "chat" })).toEqual({
      ok: false,
      payload: { error: "missing key", message: "key is required." },
    });
    const response = await call(methods, "trash.subtree", {
      type: "chat",
      key: rootKey,
    });
    expect(response.ok).toBe(true);
    expect(
      response.payload.items.map((item: { key: string }) => item.key),
    ).toEqual([rootKey, childKey]);
    expect(response.payload.items[1]).toMatchObject({
      parentKey: rootKey,
      parentRelation: "spawnedBy",
      generationIds: ["sid-subtree-child"],
      lineageStatus: "complete",
    });
  });
});

describe("read state", () => {
  it("markRead publishes only when something changed", async () => {
    const methods = install();
    const sessionKey = "agent:main:aa:unread";
    insertRow({ sessionKey, unread: true });
    expect(
      await call(methods, "session_index.markRead", {
        sessionKey: ` ${sessionKey} `,
      }),
    ).toEqual({
      ok: true,
      payload: { ok: true, changed: true },
    });
    expect(events.emitSessionIndexRead).toHaveBeenCalledWith(sessionKey);
    expect(
      await call(methods, "session_index.markRead", { sessionKey }),
    ).toEqual({
      ok: true,
      payload: { ok: true, changed: false },
    });
    expect(events.emitSessionIndexRead).toHaveBeenCalledTimes(1);
    expect(
      await call(methods, "session_index.markRead", { sessionKey: "" }),
    ).toEqual({
      ok: false,
      payload: {
        error: "missing sessionKey",
        message: "sessionKey is required.",
      },
    });
  });

  it("mark_all_read counts without writing on dryRun and publishes the scope when it writes", async () => {
    const methods = install();
    const project = createProject({ name: "Read scope" });
    insertRow({
      sessionKey: "agent:main:aa:unread-1",
      unread: true,
      projectId: project.id,
    });
    insertRow({ sessionKey: "agent:main:aa:unread-2", unread: true });
    insertRow({
      sessionKey: "agent:other:aa:unread-3",
      agentId: "other",
      unread: true,
      projectId: project.id,
    });
    // The row's projectId column is the mirror the scope filters on.
    getChatCatalogDb()
      .prepare(
        "UPDATE session_index SET projectId = ? WHERE sessionKey IN (?, ?)",
      )
      .run(project.id, "agent:main:aa:unread-1", "agent:other:aa:unread-3");

    expect(
      await call(methods, "session_index.mark_all_read", {
        projectId: project.id,
        dryRun: true,
      }),
    ).toEqual({ ok: true, payload: { count: 2 } });
    expect(sessionIndexList({ unread: true })).toHaveLength(3);
    expect(events.emitSessionIndexReadScope).not.toHaveBeenCalled();

    expect(
      await call(methods, "session_index.mark_all_read", {
        projectId: project.id,
        agentId: "main",
      }),
    ).toEqual({ ok: true, payload: { count: 1 } });
    expect(events.emitSessionIndexReadScope).toHaveBeenCalledWith({
      projectId: project.id,
      agentId: "main",
      count: 1,
    });
    expect(
      sessionIndexList({ unread: true })
        .map((row) => row.sessionKey)
        .sort(),
    ).toEqual(["agent:main:aa:unread-2", "agent:other:aa:unread-3"]);
  });

  it("setCurrentPreview stores a targeted bag verbatim and clears anything else", async () => {
    const methods = install();
    const sessionKey = "agent:main:aa:preview";
    insertRow({ sessionKey });
    expect(
      await call(methods, "session_index.setCurrentPreview", { preview: {} }),
    ).toEqual({
      ok: false,
      payload: {
        error: "missing sessionKey",
        message: "sessionKey is required.",
      },
    });
    const preview = {
      kind: "url",
      url: "https://example.test/a",
      mode: "wide",
      workspaceId: "ws-1",
    };
    expect(
      await call(methods, "session_index.setCurrentPreview", {
        sessionKey,
        preview,
      }),
    ).toEqual({
      ok: true,
      payload: { ok: true },
    });
    expect(JSON.parse(sessionIndexGet(sessionKey)!.currentPreview!)).toEqual(
      preview,
    );
    await call(methods, "session_index.setCurrentPreview", {
      sessionKey,
      preview: { kind: "forge" },
    });
    expect(JSON.parse(sessionIndexGet(sessionKey)!.currentPreview!)).toEqual({
      kind: "forge",
    });
    await call(methods, "session_index.setCurrentPreview", {
      sessionKey,
      preview: { mode: "wide" },
    });
    expect(sessionIndexGet(sessionKey)!.currentPreview).toBeNull();
    // The preview is on-load state, not live state: no refresh hint.
    expect(events.emitSessionIndexUpdated).not.toHaveBeenCalled();
  });
});

describe("queries", () => {
  it("list trims rows for the wire, projects micro rows and skips the count on request", async () => {
    const methods = install();
    const longText = "x".repeat(120);
    insertRow({
      sessionKey: "agent:main:aa:wire",
      title: "Wire",
      firstText: "first line",
      lastText: longText,
      model: "m1",
    });
    insertRow({ sessionKey: "agent:main:aa:quiet", messageCount: 0 });

    const full = await call(methods, "session_index.list", { agentId: "main" });
    expect(full.ok).toBe(true);
    expect(full.payload.total).toBe(2);
    const wire = full.payload.sessions.find(
      (row: { sessionKey: string }) => row.sessionKey === "agent:main:aa:wire",
    );
    expect(wire).not.toHaveProperty("firstText");
    expect(wire.lastText).toBe(`${"x".repeat(75)}…`);
    expect(wire.lastText.length).toBe(76);

    const micro = await call(methods, "session_index.list", {
      micro: true,
      includeTotal: false,
      minMessages: 1,
    });
    expect(micro.payload).not.toHaveProperty("total");
    expect(micro.payload.sessions).toHaveLength(1);
    expect(Object.keys(micro.payload.sessions[0]).sort()).toEqual(
      [
        "agentId",
        "chatKind",
        "depth",
        "isPinned",
        "lastTextAt",
        "projectId",
        "sessionKey",
        "title",
        "unread",
        "unreadAgentCount",
        "updatedAt",
      ].sort(),
    );
    expect(micro.payload.sessions[0]).not.toHaveProperty("kind");

    const exact = await call(methods, "session_index.list", {
      sessionKeys: ["agent:main:aa:quiet"],
    });
    expect(
      exact.payload.sessions.map(
        (row: { sessionKey: string }) => row.sessionKey,
      ),
    ).toEqual(["agent:main:aa:quiet"]);
    expect(exact.payload.total).toBe(1);
  });

  it("get and counts answer from the row and leave unknown keys out", async () => {
    const methods = install();
    insertRow({
      sessionKey: "agent:main:aa:known",
      messageCount: 7,
      title: "Known",
    });
    // verify-44: code unchanged, sentence added.
    expect(await call(methods, "session_index.get", {})).toEqual({
      ok: false,
      payload: {
        error: "missing sessionKey",
        message: "sessionKey is required.",
      },
    });
    const got = await call(methods, "session_index.get", {
      sessionKey: "agent:main:aa:known",
    });
    expect(got.ok).toBe(true);
    expect(got.payload.session).toMatchObject({
      sessionKey: "agent:main:aa:known",
      title: "Known",
      messageCount: 7,
    });
    expect(
      await call(methods, "session_index.get", {
        sessionKey: "agent:main:aa:nope",
      }),
    ).toEqual({
      ok: true,
      payload: { session: null },
    });
    expect(
      await call(methods, "session_index.counts", {
        sessionKeys: ["agent:main:aa:known", "agent:main:aa:nope", 5],
      }),
    ).toEqual({ ok: true, payload: { counts: { "agent:main:aa:known": 7 } } });
    expect(await call(methods, "session_index.counts", {})).toEqual({
      ok: true,
      payload: { counts: {} },
    });
  });

  it("search matches title and previews, drops firstText from the wire and needs a query", async () => {
    const methods = install();
    insertRow({
      sessionKey: "agent:main:aa:s1",
      title: "Quarterly numbers",
      firstText: "hidden",
    });
    insertRow({
      sessionKey: "agent:main:aa:s2",
      lastText: "the numbers look fine",
    });
    insertRow({ sessionKey: "agent:main:aa:s3", title: "Unrelated" });
    // verify-44: code unchanged, sentence added.
    expect(
      await call(methods, "session_index.search", { query: "  " }),
    ).toEqual({
      ok: false,
      payload: { error: "missing query", message: "query is required." },
    });
    const response = await call(methods, "session_index.search", {
      query: "numbers",
      order: "asc",
      orderBy: "createdAt",
    });
    expect(response.ok).toBe(true);
    expect(
      response.payload.sessions.map(
        (row: { sessionKey: string }) => row.sessionKey,
      ),
    ).toEqual(["agent:main:aa:s1", "agent:main:aa:s2"]);
    expect(response.payload.sessions[0]).not.toHaveProperty("firstText");
  });

  it("stats and usage report the active population", async () => {
    const methods = install();
    insertRow({
      sessionKey: "agent:main:aa:u1",
      model: "opus",
      inputTokens: 100,
      outputTokens: 10,
      updatedAt: new Date().toISOString(),
    });
    insertRow({
      sessionKey: "agent:bay:aa:u2",
      agentId: "bay",
      model: "haiku",
      inputTokens: 5,
      outputTokens: 1,
      updatedAt: new Date().toISOString(),
    });
    const stats = await call(methods, "session_index.stats", {});
    expect(stats).toEqual({
      ok: true,
      payload: expect.objectContaining({
        total: 2,
        active: 2,
        deleted: 0,
        pinned: 0,
        totalInputTokens: 105,
        totalOutputTokens: 11,
        totalTokens: 116,
        byAgent: { main: 1, bay: 1 },
      }),
    });
    const usage = await call(methods, "session_index.usage", {});
    expect(usage.ok).toBe(true);
    expect(usage.payload.windowHours).toBe(5);
    expect(usage.payload.total).toEqual({
      inputTokens: 105,
      outputTokens: 11,
      totalTokens: 116,
    });
    expect(
      usage.payload.byModel.map((row: { model: string }) => row.model),
    ).toEqual(["opus", "haiku"]);
    expect(
      (await call(methods, "session_index.usage", { windowHours: 24 })).payload
        .windowHours,
    ).toBe(24);
  });

  it("reindex requires sessions, copies only saved titles and publishes the rebuild", async () => {
    const methods = install();
    expect(
      await call(methods, "session_index.reindex", { sessions: [] }),
    ).toEqual({
      ok: false,
      payload: {
        error:
          "No sessions provided. The UI should pass sessions from sessions.list.",
      },
    });
    const response = await call(methods, "session_index.reindex", {
      sessions: [
        {
          key: "agent:main:aa:r1",
          sessionId: "sid-r1",
          title: "Kept",
          titleSource: "user",
          updatedAt: 1_700_000_000_000,
          messageCount: 4,
        },
        {
          key: "agent:main:aa:r2",
          sessionId: "sid-r2",
          title: "Derived",
          titleSource: "display",
          lastMessagePreview: "preview",
        },
        { key: "agent:main:aa:r3", sessionId: "" },
      ],
    });
    expect(response.ok).toBe(true);
    expect(response.payload).toMatchObject({
      ok: true,
      processed: 2,
      created: 2,
      updated: 0,
      stats: expect.objectContaining({ total: 2 }),
    });
    expect(events.emitSessionIndexUpdated).toHaveBeenCalledWith("*", {
      action: "reindex",
      processed: 2,
      created: 2,
      updated: 0,
    });
    expect(sessionIndexGet("agent:main:aa:r1")).toMatchObject({
      title: "Kept",
      titleSource: "user",
      messageCount: 4,
      updatedAt: new Date(1_700_000_000_000).toISOString(),
    });
    expect(sessionIndexGet("agent:main:aa:r2")).toMatchObject({
      title: "Derived",
      titleSource: null,
      lastText: "preview",
    });
    expect(sessionIndexGet("agent:main:aa:r3")).toBeNull();
  });

  it("context_usage needs a key, reports not_found for an unknown chat and answers for a known one", async () => {
    const methods = install();
    expect(await call(methods, "session_index.context_usage", {})).toEqual({
      ok: false,
      payload: { error: "sessionKey is required" },
    });
    expect(
      await call(methods, "session_index.context_usage", {
        sessionKey: "agent:main:aa:nope",
      }),
    ).toEqual({
      ok: false,
      payload: {
        error: "not_found",
        message: "no session_index row for this sessionKey",
      },
    });
    insertRow({ sessionKey: "agent:main:aa:usage", inputTokens: 120 });
    const response = await call(methods, "session_index.context_usage", {
      sessionKey: " agent:main:aa:usage ",
    });
    expect(response.ok).toBe(true);
    expect(response.payload).toMatchObject({
      sessionKey: "agent:main:aa:usage",
      inputTokens: 120,
      effective: 120,
      source: "cumulative",
      bucket: "unknown",
    });
  });

  it("reconcile requires the agent and the live key set and publishes only when it deleted", async () => {
    const methods = install();
    expect(
      await call(methods, "session_index.reconcile", { agentId: "main" }),
    ).toEqual({
      ok: false,
      payload: { error: "agentId and liveKeys[] are required" },
    });
    insertRow({ sessionKey: "agent:main:aa:live", sessionId: "sid-live" });
    insertRow({ sessionKey: "agent:main:aa:stale", sessionId: "sid-stale" });
    setTrashProofCaptureForTests((params) =>
      testTrashProof(params, "current_absent"),
    );
    sessionStoreMocks.get.mockReturnValue(undefined);

    expect(
      await call(methods, "session_index.reconcile", {
        agentId: "main",
        liveKeys: ["agent:main:aa:live", "agent:main:aa:stale"],
      }),
    ).toEqual({ ok: true, payload: { ok: true, deleted: 0 } });
    expect(events.emitSessionIndexUpdated).not.toHaveBeenCalled();

    expect(
      await call(methods, "session_index.reconcile", {
        agentId: "main",
        liveKeys: ["agent:main:aa:live"],
      }),
    ).toEqual({
      ok: true,
      payload: { ok: true, deleted: 1 },
    });
    expect(events.emitSessionIndexUpdated).toHaveBeenCalledWith("*", {
      action: "reconcile",
      agentId: "main",
      deleted: 1,
    });
    expect(sessionIndexGet("agent:main:aa:stale")).toBeNull();
    expect(sessionIndexGet("agent:main:aa:live")).not.toBeNull();
  });
});

/**
 * verify-12b's hand-in, answered. `session_index.assignInitial` on an already
 * started chat refuses correctly, but through `openclaw gateway call` the CLI
 * printed `GatewayClientRequestError: unknown error`: the client mapped only the
 * frame's `error`, and this handler puts its refusal in the PAYLOAD.
 *
 * Chunk 14 fixed the client (`resolveGatewayErrorShape`, merged 2026-08-30), so
 * the shape below is now the one the client maps and the handler is left alone:
 * a move is not the commit that changes an operator-visible string. This pin is
 * what says the two halves agree, against the exact payload the handler above
 * is pinned to produce.
 */
describe("the assignInitial refusal as a client sees it", () => {
  it("surfaces the refusal itself, not 'unknown error'", () => {
    const shape = resolveGatewayErrorShape(undefined, {
      error: "session_already_started_use_set_project",
      message: "session_already_started_use_set_project",
    });
    expect(shape.message).toBe("session_already_started_use_set_project");
    expect(shape.code).toBe("session_already_started_use_set_project");
    // The structured refusal survives for a JSON caller, because the frame
    // carried no message of its own.
    expect(shape.details).toEqual({
      error: "session_already_started_use_set_project",
      message: "session_already_started_use_set_project",
    });
  });

  it("CONTROL: a frame with no payload at all still reads 'unknown error'", () => {
    // Without this the case above passes for a client that ignores its input.
    expect(resolveGatewayErrorShape(undefined, undefined).message).toBe(
      "unknown error",
    );
  });

  it("keeps the bare-error refusals of the sibling verbs readable too", () => {
    // `session_key_required` and `project_id_required` answer with `error`
    // alone. An `error` with no `message` beside it is the sentence, so it must
    // never be promoted into the code field.
    // Deliberately the BARE shape: this is a unit test of the resolver, not of
    // the handler, and the handler now sends a message beside the code.
    const shape = resolveGatewayErrorShape(undefined, {
      error: "session_key_required",
    });
    expect(shape.message).toBe("session_key_required");
    expect(shape.code).toBeUndefined();
  });
});

/**
 * The 0.3.196 shakedown (finding N7) patched a session key with upper-case
 * characters and the runtime stored the lower-cased key. Case-folding is the
 * platform's canonical behaviour -- `sessions.patch`, `sessions.create` and
 * `chat.send` all fold before they touch the gateway session store -- but these
 * methods used the caller's spelling verbatim as the `session_index` SQLite
 * primary key. That does not miss the row; it INSERTs a second, empty one, and
 * a second row keyed to the same chat is precisely the "false lost capture"
 * shape the shakedown warned about.
 */
describe("session keys are case-folded at the RPC boundary", () => {
  const CANONICAL = "agent:general:subagent:a2a-shake196-receiver-01";
  const MIXED = "agent:general:subagent:a2a-SHAKE196-RECEIVER-01";

  function countRows(): number {
    return (
      getChatCatalogDb()
        .prepare("SELECT COUNT(*) AS n FROM session_index")
        .get() as { n: number }
    ).n;
  }

  it("pins the existing row for a mixed-case key instead of inserting a second one", async () => {
    const methods = install();
    insertRow({ sessionKey: CANONICAL, agentId: "general" });
    expect(countRows()).toBe(1);

    expect(
      await call(methods, "session_index.pin", {
        sessionKey: MIXED,
        label: "Keep",
      }),
    ).toEqual({
      ok: true,
      payload: { ok: true },
    });

    expect(countRows()).toBe(1);
    expect(sessionIndexGet(CANONICAL)).toMatchObject({
      isPinned: true,
      pinLabel: "Keep",
    });
    // The event names the canonical key, so every subscriber addresses the one
    // chat rather than a spelling the store has never held.
    expect(events.emitSessionIndexUpdated).toHaveBeenCalledWith(CANONICAL, {
      action: "pin",
    });
  });

  it("reads, archives and lists the same chat whichever case the caller sends", async () => {
    const methods = install();
    insertRow({ sessionKey: CANONICAL, agentId: "general" });

    const read = await call(methods, "session_index.get", {
      sessionKey: MIXED,
    });
    expect(read.ok).toBe(true);
    expect(read.payload.session).toMatchObject({ sessionKey: CANONICAL });

    expect(
      await call(methods, "session_index.archive", { sessionKey: MIXED }),
    ).toEqual({
      ok: true,
      payload: { ok: true },
    });
    expect(sessionIndexGet(CANONICAL)?.isArchived).toBe(true);

    const listed = await call(methods, "session_index.list", {
      sessionKeys: [MIXED],
      isArchived: true,
    });
    expect(listed.ok).toBe(true);
    expect(
      listed.payload.sessions.map(
        (row: { sessionKey: string }) => row.sessionKey,
      ),
    ).toEqual([CANONICAL]);
    expect(countRows()).toBe(1);
  });

  it("archiveMany and setProjects fold the whole key list", async () => {
    const methods = install();
    insertRow({ sessionKey: CANONICAL, agentId: "general" });
    insertRow({ sessionKey: "agent:general:aa:second", agentId: "general" });

    const archived = await call(methods, "session_index.archiveMany", {
      sessionKeys: [MIXED, "AGENT:general:aa:SECOND"],
    });
    expect(archived.ok).toBe(true);
    expect([...archived.payload.sessionKeys].sort()).toEqual(
      ["agent:general:aa:second", CANONICAL].sort(),
    );
    expect(countRows()).toBe(2);
  });

  it("CONTROL: a canonical key is unchanged, and an unknown key still finds nothing", async () => {
    // Without this the cases above would pass for a handler that folded every
    // key to one constant, or that had quietly stopped reading its parameter.
    const methods = install();
    insertRow({ sessionKey: CANONICAL, agentId: "general" });

    const read = await call(methods, "session_index.get", {
      sessionKey: CANONICAL,
    });
    expect(read.payload.session).toMatchObject({ sessionKey: CANONICAL });

    const missing = await call(methods, "session_index.get", {
      sessionKey: "agent:general:subagent:a2a-shake196-receiver-02",
    });
    expect(missing.ok).toBe(true);
    expect(missing.payload.session).toBeNull();
    expect(countRows()).toBe(1);
  });
});
