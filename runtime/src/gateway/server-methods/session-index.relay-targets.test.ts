import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const configMock = vi.hoisted(() => ({
  agents: [
    { id: "main", name: "Front Desk" },
    { id: "deliveries", name: "Deliveries" },
    { id: "customer-care", name: "Customer Care" },
    { id: "bookkeeping", name: "Bookkeeping" },
    { id: "orders", name: "Orders" },
    { id: "claude", name: "Claude Code" },
    { id: "codex", name: "Codex" },
  ] as Array<{ id: string; name: string }>,
}));

vi.mock("../../config/io.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  loadConfig: () => ({
    agents: {
      list: configMock.agents.map((agent) => ({ id: agent.id })),
    },
  }),
}));

vi.mock("../../flowdown/runtime/agent-card-names.js", async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>();
  return {
    ...original,
    readAgentCardNames: () =>
      new Map(configMock.agents.map((agent) => [agent.id, { name: agent.name, contactId: `c-${agent.id}` }])),
  };
});

vi.mock("../../infra/domain-events/publishers.js", () => ({
  emitSessionIndexRead: vi.fn(),
  emitSessionIndexReadScope: vi.fn(),
  emitSessionIndexUpdated: vi.fn(),
}));

import { getAppCredentialStore } from "../../apps/app-credential.js";
import { APP_CREDENTIAL_SCOPES, APP_OUTSIDE_PROJECT_CODE } from "../../apps/permissions/index.js";
import {
  closeChatCatalogDbForTests,
  getChatCatalogDb,
  setChatCatalogDbPathForTests,
} from "../../chat-catalog/store.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../../config/sessions/sessions-db.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../../player-one-db/orchestration-store.js";
import { DEFAULT_PROJECT_ID } from "../../projects/types.js";
import { CHAT_TRASH_TYPE } from "../../trash/types.js";
import { handleGatewayRequest } from "../server-methods.js";
import { loadSessionEntry } from "../session-utils.lookup.js";
import { sessionIndexHandlers } from "./session-index.js";
import type { GatewayClient } from "./types.js";

const PROJECT_A = DEFAULT_PROJECT_ID;
const PROJECT_B = "bbbbbbbb-0000-4000-8000-00000000000b";

let directory = "";
let prevStateDir: string | undefined;

type SessionWireRow = {
  sessionKey: string;
  agentId?: string;
  title?: string | null;
};

type ListPayload = {
  sessions: SessionWireRow[];
  total?: number;
  deletedKeys?: string[];
};

type Response = { ok: boolean; payload: ListPayload; error?: unknown };

async function list(params: Record<string, unknown>): Promise<Response> {
  let response: Response | undefined;
  const handler = (sessionIndexHandlers as Record<string, (request: unknown) => Promise<void>>)["session_index.list"];
  await handler({
    params,
    respond: (ok: boolean, payload: unknown, error?: unknown) => {
      response = { ok, payload: payload as ListPayload, error };
    },
  } as never);
  if (!response) {
    throw new Error("session_index.list did not respond");
  }
  return response;
}

function seedRow(opts: {
  sessionKey: string;
  agentId: string;
  title?: string | null;
  firstText?: string | null;
  lastText?: string | null;
  projectId?: string;
  depth?: number;
  chatKind?: string;
  updatedAt: string;
  deletedAt?: string | null;
  trashed?: boolean;
}): void {
  const db = getChatCatalogDb();
  const sessionId = `sid-${opts.sessionKey}`;
  const projectId = opts.projectId ?? PROJECT_A;
  if (projectId !== PROJECT_A) {
    db.prepare(
      `INSERT OR IGNORE INTO projects (id, name, created_at, updated_at)
       VALUES (?, ?, ?, ?)`,
    ).run(projectId, `Project ${projectId}`, opts.updatedAt, opts.updatedAt);
    db.prepare(
      `INSERT OR REPLACE INTO session_projects (session_key, project_id, updated_at)
       VALUES (?, ?, ?)`,
    ).run(opts.sessionKey, projectId, opts.updatedAt);
  }
  db.prepare(
    `INSERT INTO session_index
       (sessionKey, sessionId, agentId, projectId, title, firstText, lastText, depth, chatKind, messageCount, createdAt, updatedAt, lastTextAt, deletedAt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    opts.sessionKey,
    sessionId,
    opts.agentId,
    projectId,
    opts.title ?? null,
    opts.firstText ?? null,
    opts.lastText ?? null,
    opts.depth ?? 1,
    opts.chatKind ?? "helper",
    3,
    opts.updatedAt,
    opts.updatedAt,
    opts.updatedAt,
    opts.deletedAt ?? null,
  );
  if (opts.trashed) {
    const snapshot = {
      version: 1,
      capturedAt: opts.updatedAt,
      sessionKey: opts.sessionKey,
      agentId: opts.agentId,
      currentSessionId: sessionId,
      parent: null,
      generationIds: [sessionId],
      generations: [
        {
          sessionId,
          candidatePaths: [`/test-state/agents/${opts.agentId}/sessions/${sessionId}.jsonl`],
          headerTimestamp: opts.updatedAt,
          headerTimestampMs: Date.parse(opts.updatedAt),
          variants: [],
        },
      ],
      lineageStatus: "complete",
      missing: [],
      probeErrors: [],
      issues: [],
    };
    db.prepare(
      `INSERT INTO trash_index (entityType, entityKey, projectId, title, deletedAt, snapshotVersion, snapshotJson)
       VALUES (?, ?, ?, ?, ?, 1, ?)`,
    ).run(CHAT_TRASH_TYPE, opts.sessionKey, projectId, opts.title ?? null, opts.updatedAt, JSON.stringify(snapshot));
  }
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "player-one-session-index-relay-"));
  prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = directory;
  setChatCatalogDbPathForTests(join(directory, "1p.db"));
  setOrchestrationDbPathForTests(join(directory, "orchestration.db"));
  closeSessionsDb();
  setSessionsDbPathForTests(join(directory, "sessions.db"));
  getChatCatalogDb();
  getOrchestrationDb();
});

afterEach(() => {
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  closeChatCatalogDbForTests();
  closeOrchestrationDb();
  setChatCatalogDbPathForTests(null);
  setOrchestrationDbPathForTests(null);
  if (prevStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = prevStateDir;
  }
  rmSync(directory, { recursive: true, force: true });
});

describe("session_index.list relay target picker mode", () => {
  function seedCatalog(): void {
    // Valid canonical helper chats
    seedRow({
      sessionKey: "agent:deliveries:subagent:del-1",
      agentId: "deliveries",
      title: "Delivery times this week",
      firstText: "Checking courier slots",
      lastText: "Updated ETA",
      updatedAt: "2026-12-21T12:00:00.000Z",
    });
    seedRow({
      sessionKey: "agent:customer-care:subagent:care-1",
      agentId: "customer-care",
      title: "Refund for a damaged parcel",
      firstText: "Customer sent a sales report photo",
      lastText: "Refund approved for report #99",
      updatedAt: "2026-12-21T11:00:00.000Z",
    });
    seedRow({
      sessionKey: "agent:bookkeeping:subagent:bk-1",
      agentId: "bookkeeping",
      title: "Weekly sales report",
      updatedAt: "2026-12-21T10:30:00.000Z",
    });
    seedRow({
      sessionKey: "agent:orders:subagent:ord-1",
      agentId: "orders",
      title: "Weekly sales report",
      updatedAt: "2026-12-20T10:00:00.000Z",
    });
    seedRow({
      sessionKey: "agent:orders:subagent:ord-2",
      agentId: "orders",
      title: "Stock report for the shop",
      updatedAt: "2026-12-19T10:00:00.000Z",
    });
    seedRow({
      sessionKey: "agent:orders:subagent:untitled-1",
      agentId: "orders",
      title: null,
      updatedAt: "2026-12-18T10:00:00.000Z",
    });
    seedRow({
      sessionKey: "agent:orders:subagent:proj-b",
      agentId: "orders",
      title: "Other project report",
      projectId: PROJECT_B,
      updatedAt: "2026-12-21T11:30:00.000Z",
    });

    // Operator's own chats (must NEVER be returned)
    seedRow({
      sessionKey: "agent:main:main",
      agentId: "main",
      title: "Main report chat",
      depth: 0,
      chatKind: "chat",
      updatedAt: "2026-12-21T12:50:00.000Z",
    });
    seedRow({
      sessionKey: "agent:main:aa:web-1",
      agentId: "main",
      title: "Personal report chat",
      depth: 0,
      chatKind: "chat",
      updatedAt: "2026-12-21T12:49:00.000Z",
    });
    seedRow({
      sessionKey: "agent:orders:dashboard:dash-1",
      agentId: "orders",
      title: "Dashboard report chat",
      depth: 0,
      chatKind: "chat",
      updatedAt: "2026-12-21T12:48:00.000Z",
    });
    seedRow({
      sessionKey: "agent:orders:direct:dm-1",
      agentId: "orders",
      title: "Direct report chat",
      depth: 0,
      chatKind: "chat",
      updatedAt: "2026-12-21T12:47:00.000Z",
    });
    seedRow({
      sessionKey: "agent:orders:telegram:direct:12345",
      agentId: "orders",
      title: "Telegram report chat",
      depth: 0,
      chatKind: "chat",
      updatedAt: "2026-12-21T12:46:00.000Z",
    });

    // Refused non-canonical / harness / system / deleted / trashed chats
    seedRow({
      sessionKey: "agent:claude:acp:oneshot-1",
      agentId: "claude",
      title: "One-off coding report",
      depth: 1,
      chatKind: "helper",
      updatedAt: "2026-12-21T12:45:00.000Z",
    });
    seedRow({
      sessionKey: "agent:codex:acp:persist-1",
      agentId: "codex",
      title: "Persistent coding report",
      depth: 0,
      chatKind: "chat",
      updatedAt: "2026-12-21T12:44:00.000Z",
    });
    seedRow({
      sessionKey: "agent:main:cron:nightly-report",
      agentId: "main",
      title: "Nightly report",
      depth: 0,
      chatKind: "scheduled",
      updatedAt: "2026-12-21T12:43:00.000Z",
    });
    seedRow({
      sessionKey: "agent:main:flowdown:run-report",
      agentId: "main",
      title: "Flow report",
      depth: 0,
      chatKind: "flow",
      updatedAt: "2026-12-21T12:42:00.000Z",
    });
    seedRow({
      sessionKey: "agent:main:aa:123:subagent:nested-bad",
      agentId: "main",
      title: "Nested aa subagent report",
      depth: 1,
      chatKind: "helper",
      updatedAt: "2026-12-21T12:41:00.000Z",
    });
    seedRow({
      sessionKey: "subagent:bare-report",
      agentId: "orders",
      title: "Bare subagent report",
      depth: 1,
      chatKind: "helper",
      updatedAt: "2026-12-21T12:40:00.000Z",
    });
    seedRow({
      sessionKey: "agent:orders:subagent:",
      agentId: "orders",
      title: "Trailing colon report",
      depth: 1,
      chatKind: "helper",
      updatedAt: "2026-12-21T12:39:00.000Z",
    });
    seedRow({
      sessionKey: "agent:orders:subagent:wild*card",
      agentId: "orders",
      title: "Wildcard report",
      depth: 1,
      chatKind: "helper",
      updatedAt: "2026-12-21T12:38:00.000Z",
    });
    seedRow({
      sessionKey: "agent:orders:subagent:with space",
      agentId: "orders",
      title: "Space report",
      depth: 1,
      chatKind: "helper",
      updatedAt: "2026-12-21T12:37:00.000Z",
    });
    seedRow({
      sessionKey: "agent:engram:subagent:mem-1",
      agentId: "engram",
      title: "Engram report",
      depth: 1,
      chatKind: "helper",
      updatedAt: "2026-12-21T12:36:00.000Z",
    });
    seedRow({
      sessionKey: "agent:passthrough:subagent:pt-1",
      agentId: "passthrough",
      title: "Passthrough report",
      depth: 1,
      chatKind: "helper",
      updatedAt: "2026-12-21T12:35:00.000Z",
    });
    seedRow({
      sessionKey: "agent:orders:subagent:deleted-1",
      agentId: "orders",
      title: "Deleted report",
      updatedAt: "2026-12-21T12:34:00.000Z",
      deletedAt: "2026-12-21T12:35:00.000Z",
    });
    seedRow({
      sessionKey: "agent:orders:subagent:trashed-1",
      agentId: "orders",
      title: "Trashed report",
      updatedAt: "2026-12-21T12:33:00.000Z",
      trashed: true,
    });
  }

  it("returns only live canonical helper chats, latest first, leaving out own chats and refused keys", async () => {
    seedCatalog();

    const res = await list({
      relayTargetsOnly: true,
      includeDeleted: true,
      limit: 50,
      micro: true,
      includeTotal: false,
    });

    expect(res.ok).toBe(true);
    expect(res.payload.sessions.map((row: { sessionKey: string }) => row.sessionKey)).toEqual([
      "agent:deliveries:subagent:del-1",
      "agent:orders:subagent:proj-b",
      "agent:customer-care:subagent:care-1",
      "agent:bookkeeping:subagent:bk-1",
      "agent:orders:subagent:ord-1",
      "agent:orders:subagent:ord-2",
      "agent:orders:subagent:untitled-1",
    ]);
    expect(res.payload).not.toHaveProperty("total");
  });

  it("searches by chat title (not message body) and keeps duplicate titles in latest-first order", async () => {
    seedCatalog();

    const res = await list({
      relayTargetsOnly: true,
      query: "REPORT",
      limit: 20,
      micro: true,
      includeTotal: false,
    });

    expect(res.ok).toBe(true);
    const keys = res.payload.sessions.map((row: { sessionKey: string }) => row.sessionKey);
    // Matches titles only; customer-care's chat has "report" in firstText/lastText and must NOT match.
    expect(keys).toEqual([
      "agent:orders:subagent:proj-b",
      "agent:bookkeeping:subagent:bk-1",
      "agent:orders:subagent:ord-1",
      "agent:orders:subagent:ord-2",
    ]);
    // Both "Weekly sales report" rows are present, newest first.
    expect(
      res.payload.sessions.filter((r: { title?: string | null }) => r.title === "Weekly sales report"),
    ).toHaveLength(2);
  });

  it("searches by agent display name as well as title, and escapes LIKE wildcards", async () => {
    seedCatalog();

    const byDisplayName = await list({
      relayTargetsOnly: true,
      query: "Customer Care",
      limit: 20,
      micro: true,
      includeTotal: false,
    });
    expect(byDisplayName.ok).toBe(true);
    expect(byDisplayName.payload.sessions.map((row: { sessionKey: string }) => row.sessionKey)).toEqual([
      "agent:customer-care:subagent:care-1",
    ]);

    const byAgentNamePart = await list({
      relayTargetsOnly: true,
      query: "bookkeep",
      limit: 20,
      micro: true,
      includeTotal: false,
    });
    expect(byAgentNamePart.ok).toBe(true);
    expect(byAgentNamePart.payload.sessions.map((row: { sessionKey: string }) => row.sessionKey)).toEqual([
      "agent:bookkeeping:subagent:bk-1",
    ]);

    // Typing "%" must not act as a SQL wildcard matching every row.
    const percentSearch = await list({
      relayTargetsOnly: true,
      query: "%",
      limit: 20,
      micro: true,
      includeTotal: false,
    });
    expect(percentSearch.ok).toBe(true);
    expect(percentSearch.payload.sessions).toEqual([]);
  });

  it("supports limit and offset paging cleanly over filtered helper chats", async () => {
    seedCatalog();

    const page1 = await list({
      relayTargetsOnly: true,
      query: "report",
      limit: 2,
      offset: 0,
      micro: true,
      includeTotal: false,
    });
    const page2 = await list({
      relayTargetsOnly: true,
      query: "report",
      limit: 2,
      offset: 2,
      micro: true,
      includeTotal: false,
    });

    expect(page1.payload.sessions.map((r: { sessionKey: string }) => r.sessionKey)).toEqual([
      "agent:orders:subagent:proj-b",
      "agent:bookkeeping:subagent:bk-1",
    ]);
    expect(page2.payload.sessions.map((r: { sessionKey: string }) => r.sessionKey)).toEqual([
      "agent:orders:subagent:ord-1",
      "agent:orders:subagent:ord-2",
    ]);
  });

  it("preserves exact existing behaviour for callers that do not pass relayTargetsOnly or query", async () => {
    seedCatalog();

    const res = await list({ projectId: PROJECT_A, limit: 100 });
    expect(res.ok).toBe(true);
    const keys = res.payload.sessions.map((row: { sessionKey: string }) => row.sessionKey);
    // Existing caller still sees operator chats, ACP chats, cron chats, etc.
    expect(keys).toContain("agent:main:main");
    expect(keys).toContain("agent:main:aa:web-1");
    expect(keys).toContain("agent:claude:acp:oneshot-1");
    expect(keys).toContain("agent:main:cron:nightly-report");
    expect(keys).not.toContain("agent:orders:subagent:proj-b");
    expect(keys).not.toContain("agent:orders:subagent:deleted-1");
    expect(keys).not.toContain("agent:orders:subagent:trashed-1");
    expect(res.payload.total).toBe(keys.length);
    expect(res.payload).not.toHaveProperty("deletedKeys");
  });

  it("finds helper chats across projects when no projectId is passed, and distinguishes truly deleted keys from omitted ones", async () => {
    seedCatalog();

    // Unscoped search finds the helper chat in Project B alongside Project A's.
    const crossProjectSearch = await list({
      relayTargetsOnly: true,
      query: "Other project",
      limit: 20,
      micro: true,
      includeTotal: false,
    });
    expect(crossProjectSearch.ok).toBe(true);
    expect(crossProjectSearch.payload.sessions.map((r: { sessionKey: string }) => r.sessionKey)).toEqual([
      "agent:orders:subagent:proj-b",
    ]);

    // Unscoped checkDeletedKeys resolves live chats in both projects and marks trashed/deleted/purged keys as deleted.
    const lookup = await list({
      sessionKeys: [
        "agent:deliveries:subagent:del-1",
        "agent:orders:subagent:proj-b",
        "agent:orders:subagent:deleted-1",
        "agent:orders:subagent:trashed-1",
        "agent:orders:subagent:purged-never-existed",
      ],
      micro: true,
      includeTotal: false,
      checkDeletedKeys: true,
    });
    expect(lookup.ok).toBe(true);
    expect(lookup.payload.sessions.map((r: { sessionKey: string }) => r.sessionKey).toSorted()).toEqual([
      "agent:deliveries:subagent:del-1",
      "agent:orders:subagent:proj-b",
    ]);
    expect((lookup.payload.deletedKeys as string[]).toSorted()).toEqual([
      "agent:orders:subagent:deleted-1",
      "agent:orders:subagent:purged-never-existed",
      "agent:orders:subagent:trashed-1",
    ]);

    // Scoped to Project A, Project B's live chat is omitted from sessions AND NOT flagged as deleted.
    const scopedLookup = await list({
      projectId: PROJECT_A,
      sessionKeys: [
        "agent:deliveries:subagent:del-1",
        "agent:orders:subagent:proj-b",
        "agent:orders:subagent:trashed-1",
      ],
      micro: true,
      includeTotal: false,
      checkDeletedKeys: true,
    });
    expect(scopedLookup.ok).toBe(true);
    expect(scopedLookup.payload.sessions.map((r: { sessionKey: string }) => r.sessionKey)).toEqual([
      "agent:deliveries:subagent:del-1",
    ]);
    expect(scopedLookup.payload.deletedKeys).toEqual(["agent:orders:subagent:trashed-1"]);
  });

  it("enforces operator scope and app project fence through the real gateway gate", async () => {
    seedCatalog();

    // 1. Read-only caller without operator.write is refused.
    const readOnlyClient: GatewayClient = {
      connect: {
        minProtocol: 1,
        maxProtocol: 1,
        role: "operator",
        scopes: ["operator.read"],
        client: { id: "cli", mode: "cli", displayName: "CLI", version: "1", platform: "linux" },
      },
      connId: "read-only-conn",
    };
    const readOnlyRespond = vi.fn();
    await handleGatewayRequest({
      req: { type: "req", id: "1", method: "session_index.list", params: { relayTargetsOnly: true } },
      respond: readOnlyRespond,
      client: readOnlyClient,
      isWebchatConnect: () => false,
      context: { logGateway: { warn: vi.fn() } } as never,
      extraHandlers: sessionIndexHandlers,
    });
    expect(readOnlyRespond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ code: "INVALID_REQUEST" }),
    );

    // 2. Project-scoped project app in Project A sees ONLY Project A's helper chats (never Project B's or own chats).
    const record = getAppCredentialStore().mint({
      ref: { source: "project", projectId: PROJECT_A, name: "shop-helper" },
      title: "Shop helper",
    });
    const appClient: GatewayClient = {
      connect: {
        minProtocol: 1,
        maxProtocol: 1,
        role: "operator",
        scopes: [...APP_CREDENTIAL_SCOPES],
        client: { id: "player-one-app", mode: "app", displayName: "Shop helper", version: "1", platform: "web" },
      },
      connId: "app-conn",
      internal: {
        app: {
          source: "project",
          name: "shop-helper",
          projectId: PROJECT_A,
          scopeProjectId: record.scopeProjectId,
          credential: record.credential, // secret-scan-ok -- test fixture credential field
        },
      },
    };

    const appListRespond = vi.fn();
    await handleGatewayRequest({
      req: {
        type: "req",
        id: "2",
        method: "session_index.list",
        params: { relayTargetsOnly: true, query: "report", micro: true, includeTotal: false },
      },
      respond: appListRespond,
      client: appClient,
      isWebchatConnect: () => false,
      context: { logGateway: { warn: vi.fn() } } as never,
      extraHandlers: sessionIndexHandlers,
    });
    expect(appListRespond.mock.calls[0]?.[0]).toBe(true);
    const appRows = (appListRespond.mock.calls[0]?.[1] as ListPayload | undefined)?.sessions ?? [];
    expect(appRows.map((r) => r.sessionKey)).toEqual([
      "agent:bookkeeping:subagent:bk-1",
      "agent:orders:subagent:ord-1",
      "agent:orders:subagent:ord-2",
    ]);
    expect(appRows.map((r) => r.sessionKey)).not.toContain("agent:orders:subagent:proj-b");

    // 3. Project-scoped app in Project A asking for Project B's helper chat by key is refused by the fence.
    const crossProjectRespond = vi.fn();
    await handleGatewayRequest({
      req: {
        type: "req",
        id: "3",
        method: "session_index.list",
        params: {
          relayTargetsOnly: true,
          sessionKeys: ["agent:orders:subagent:proj-b"],
        },
      },
      respond: crossProjectRespond,
      client: appClient,
      isWebchatConnect: () => false,
      context: { logGateway: { warn: vi.fn() } } as never,
      extraHandlers: sessionIndexHandlers,
    });
    expect(crossProjectRespond.mock.calls[0]?.[0]).toBe(false);
    expect(crossProjectRespond.mock.calls[0]?.[2]).toMatchObject({
      code: "INVALID_REQUEST",
      details: { code: APP_OUTSIDE_PROJECT_CODE },
    });
  });

  it("stays fast on 5,000 helper chats (plus 1,000 non-helper chats) without temp-sort blocking", async () => {
    const db = getChatCatalogDb();
    const agents = ["deliveries", "customer-care", "bookkeeping", "orders"];
    const baseMs = Date.parse("2026-12-01T00:00:00.000Z");
    const insert = db.prepare(
      `INSERT INTO session_index
         (sessionKey, sessionId, agentId, projectId, title, firstText, lastText, depth, chatKind, messageCount, createdAt, updatedAt, lastTextAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    db.exec("BEGIN IMMEDIATE");
    try {
      for (let i = 0; i < 5000; i++) {
        const agentId = agents[i % agents.length];
        const ts = new Date(baseMs + i * 1000).toISOString();
        const title = i % 25 === 0 ? `Weekly sales report #${i}` : `Parcel dispatch check #${i}`;
        insert.run(
          `agent:${agentId}:subagent:helper-${i}`,
          `sid-helper-${i}`,
          agentId,
          PROJECT_A,
          title,
          "Routine helper message",
          "Done",
          1,
          "helper",
          4,
          ts,
          ts,
          ts,
        );
      }
      for (let i = 0; i < 1000; i++) {
        const ts = new Date(baseMs + (5000 + i) * 1000).toISOString();
        insert.run(
          i % 2 === 0 ? `agent:main:aa:own-${i}` : `agent:claude:acp:oneshot-${i}`,
          `sid-other-${i}`,
          i % 2 === 0 ? "main" : "claude",
          PROJECT_A,
          `Personal report #${i}`,
          "Own chat",
          "Own reply",
          i % 2 === 0 ? 0 : 1,
          i % 2 === 0 ? "chat" : "helper",
          4,
          ts,
          ts,
          ts,
        );
      }
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }

    const measure = async (label: string, params: Record<string, unknown>) => {
      const start = performance.now();
      const res = await list({ relayTargetsOnly: true, limit: 30, micro: true, includeTotal: false, ...params });
      const elapsedMs = performance.now() - start;
      expect(res.ok).toBe(true);
      return { label, elapsedMs, count: res.payload.sessions.length };
    };

    const browse = await measure("browse-empty", {});
    const titleHit = await measure("title-hit", { query: "sales report" });
    const agentHit = await measure("agent-name-hit", { query: "Bookkeeping" });
    const miss = await measure("worst-case-miss", { query: "holiday-no-match" });
    const deepPage = await measure("deep-offset-120", { offset: 120 });

    const plan = db
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT sessionKey, agentId, projectId, title, updatedAt FROM session_index
         WHERE deletedAt IS NULL AND lower(trim(sessionKey)) LIKE 'agent:%'
         ORDER BY updatedAt DESC LIMIT 30 OFFSET 0`,
      )
      .all() as Array<{ detail?: string }>;
    const planDetails = plan.map((row) => String(row.detail ?? "")).join(" | ");
    expect(planDetails).toContain("idx_session_index_updated_recency");
    expect(planDetails).not.toContain("TEMP B-TREE");

    process.stdout.write(
      `[relay-targets-bench 5000 helpers + 1000 non-helpers] ${JSON.stringify([browse, titleHit, agentHit, miss, deepPage])} plan=${planDetails}\n`,
    );

    expect(browse.count).toBe(30);
    expect(titleHit.count).toBe(30);
    expect(agentHit.count).toBe(30);
    expect(miss.count).toBe(0);
    expect(deepPage.count).toBe(30);

    // Every case must stay well below event-loop stall thresholds.
    for (const run of [browse, titleHit, agentHit, miss, deepPage]) {
      expect(run.elapsedMs, `${run.label} took ${run.elapsedMs.toFixed(1)}ms`).toBeLessThan(200);
    }
  });

  it("does not report an unindexed key as deleted when its session row is corrupt or the session store is unavailable", async () => {
    const corruptKey = "agent:orders:subagent:corrupt-live";
    const missingKey = "agent:orders:subagent:truly-purged";

    // Trigger sessions.db initialization, then inject a corrupt row directly into sessions (no session_index row).
    loadSessionEntry(missingKey);
    const sessionsDb = new DatabaseSync(join(directory, "sessions.db"));
    try {
      sessionsDb
        .prepare(`INSERT INTO sessions (agent_id, session_key, updated_at, data_json) VALUES (?, ?, ?, ?)`)
        .run("orders", corruptKey, Date.now(), "[]");
    } finally {
      sessionsDb.close();
    }

    const withCorrupt = await list({
      sessionKeys: [corruptKey, missingKey],
      micro: true,
      includeTotal: false,
      checkDeletedKeys: true,
    });
    expect(withCorrupt.ok).toBe(true);
    expect(withCorrupt.payload.deletedKeys).toEqual([missingKey]);
    expect(withCorrupt.payload.deletedKeys).not.toContain(corruptKey);

    // Point the session store at an unopenable path (file used as directory) so the store is unavailable.
    const blockerFile = join(directory, "not-a-directory");
    writeFileSync(blockerFile, "x");
    closeSessionsDb();
    setSessionsDbPathForTests(join(blockerFile, "sessions.db"));

    const whenUnavailable = await list({
      sessionKeys: [missingKey],
      micro: true,
      includeTotal: false,
      checkDeletedKeys: true,
    });
    expect(whenUnavailable.ok).toBe(true);
    expect(whenUnavailable.payload.deletedKeys).toEqual([]);
  });

  it("isolates an unreadable Trash record instead of failing the whole checkDeletedKeys lookup", async () => {
    seedCatalog();
    const corruptTrashKey = "agent:orders:subagent:corrupt-trash-1";
    seedRow({
      sessionKey: corruptTrashKey,
      agentId: "orders",
      title: "Corrupt trash chat",
      updatedAt: "2026-12-21T12:32:00.000Z",
    });
    // Insert a valid-JSON Trash row whose currentSessionId matches the seeded chat so it is treated as trashed,
    // but omit sessionKey so getTrashItem throws when decoding the snapshot.
    getChatCatalogDb()
      .prepare(
        `INSERT INTO trash_index (entityType, entityKey, projectId, title, deletedAt, snapshotVersion, snapshotJson)
         VALUES (?, ?, ?, ?, ?, 1, ?)`,
      )
      .run(
        CHAT_TRASH_TYPE,
        corruptTrashKey,
        PROJECT_A,
        "Corrupt trash chat",
        "2026-12-21T12:32:00.000Z",
        JSON.stringify({ version: 1, currentSessionId: `sid-${corruptTrashKey}` }),
      );

    const res = await list({
      sessionKeys: ["agent:deliveries:subagent:del-1", "agent:orders:subagent:trashed-1", corruptTrashKey],
      micro: true,
      includeTotal: false,
      checkDeletedKeys: true,
    });
    expect(res.ok).toBe(true);
    expect(res.payload.sessions.map((r) => r.sessionKey)).toEqual(["agent:deliveries:subagent:del-1"]);
    expect(res.payload.deletedKeys).toEqual(["agent:orders:subagent:trashed-1"]);
  });

  it("caps search text to 200 characters so very long pastes succeed without a SQLite LIKE error", async () => {
    const longPrefix = `Weekly sales report ${"x".repeat(180)}`;
    expect(longPrefix).toHaveLength(200);
    seedRow({
      sessionKey: "agent:orders:subagent:long-title",
      agentId: "orders",
      title: longPrefix,
      updatedAt: "2026-12-21T12:00:00.000Z",
    });

    // Tail past 200 chars is trimmed away, so the 200-char prefix still matches cleanly.
    const matched = await list({
      relayTargetsOnly: true,
      query: `${longPrefix} extra characters beyond the 200 char limit`,
      limit: 20,
      micro: true,
      includeTotal: false,
    });
    expect(matched.ok).toBe(true);
    expect(matched.payload.sessions.map((r) => r.sessionKey)).toEqual(["agent:orders:subagent:long-title"]);

    // A very long paste full of LIKE wildcards would otherwise hit SQLite's 50,000-byte LIKE pattern limit.
    const longWildcards = await list({
      relayTargetsOnly: true,
      query: "%".repeat(30_000),
      limit: 20,
      micro: true,
      includeTotal: false,
    });
    expect(longWildcards.ok).toBe(true);
    expect(longWildcards.payload.sessions).toEqual([]);
  });
});
