import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { SessionStore } from "../config/sessions.js";
import { appendAssistantMessageToSessionTranscript } from "../config/sessions/transcript.js";
import { registerLogTransport, resetLogger, setLoggerOverride } from "../logging/logger.js";
import { closePlayerOneDb, getPlayerOneDb } from "../player-one-db/database.js";
import { markPublicChat, resetPublicChatMarksForTests } from "../sessions/public-chat-marks.js";
import { emitSessionTranscriptUpdate } from "../sessions/transcript-events.js";
import { buildCallerTurn } from "../voice/telephony/caller-turn.js";
import { closePhoneLinesStore, insertCall, setPhoneLinesDbPathForTests } from "../voice/telephony/line-store.js";
import { createApiKey } from "./api-keys-store.js";
import { readHistoryPage } from "./chat-history-index.js";
import { testState } from "./test-helpers.mocks.js";
import { createGatewaySuiteHarness, installGatewayTestHooks, writeSessionStore } from "./test-helpers.server.js";

installGatewayTestHooks();

const AUTH_HEADER = { Authorization: "Bearer test-gateway-token-1234567890" };
const cleanupDirs: string[] = [];

afterEach(async () => {
  await Promise.all(cleanupDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function createSessionStoreFile(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-session-history-"));
  cleanupDirs.push(dir);
  const storePath = path.join(dir, "sessions.json");
  testState.sessionStorePath = storePath;
  return storePath;
}

async function seedSession(params?: { text?: string; sessionId?: string }) {
  const storePath = await createSessionStoreFile();
  const sessionId = params?.sessionId ?? "sess-main";
  await writeSessionStore({
    entries: {
      main: {
        sessionId,
        updatedAt: Date.now(),
      },
    },
    storePath,
  });
  let sessionFile: string | undefined;
  if (params?.text) {
    const appended = await appendAssistantMessageToSessionTranscript({
      sessionKey: "agent:main:main",
      text: params.text,
      storePath,
    });
    expect(appended.ok).toBe(true);
    if (appended.ok) {
      sessionFile = appended.sessionFile;
    }
  }
  return { storePath, sessionFile, sessionId };
}

function apiKeyHeader(scope: "completions" | "history.read") {
  const { token } = createApiKey({ name: `${scope}-${Date.now()}`, scopes: [scope] });
  return { Authorization: `Bearer ${token}` };
}

async function readSseEvent(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  state: { buffer: string },
): Promise<{ event: string; data: unknown }> {
  const decoder = new TextDecoder();
  while (true) {
    const boundary = state.buffer.indexOf("\n\n");
    if (boundary >= 0) {
      const rawEvent = state.buffer.slice(0, boundary);
      state.buffer = state.buffer.slice(boundary + 2);
      const lines = rawEvent.split("\n");
      const event =
        lines
          .find((line) => line.startsWith("event:"))
          ?.slice("event:".length)
          .trim() ?? "message";
      const data = lines
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice("data:".length).trim())
        .join("\n");
      if (!data) {
        continue;
      }
      return { event, data: JSON.parse(data) };
    }
    const chunk = await reader.read();
    if (chunk.done) {
      throw new Error("SSE stream ended before next event");
    }
    state.buffer += decoder.decode(chunk.value, { stream: true });
  }
}

describe("session history HTTP endpoints", () => {
  test("returns session history over direct REST", async () => {
    await seedSession({ text: "hello from history" });

    const harness = await createGatewaySuiteHarness();
    try {
      const res = await fetch(
        `http://127.0.0.1:${harness.port}/sessions/${encodeURIComponent("agent:main:main")}/history`,
        {
          headers: AUTH_HEADER,
        },
      );

      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        sessionKey?: string;
        messages?: Array<{ content?: Array<{ text?: string }> }>;
        rev?: string;
        lineage?: string | null;
        totalCount?: number;
        latestSeq?: number;
      };
      expect(body.sessionKey).toBe("agent:main:main");
      expect(body.messages).toHaveLength(1);
      expect(body.messages?.[0]?.content?.[0]?.text).toBe("hello from history");
      expect(body.rev).toEqual(expect.any(String));
      expect(body.lineage).toEqual(expect.any(String));
      expect(body.totalCount).toBe(1);
      expect(body.latestSeq).toBe(1);
      expect(
        (
          body.messages?.[0] as {
            __playerOne?: { id?: string; seq?: number };
          }
        )?.__playerOne,
      ).toMatchObject({
        seq: 1,
      });
    } finally {
      await harness.close();
    }
  });

  test("accepts a history.read service key on history while preserving operator-token access", async () => {
    await seedSession({ text: "scoped history" });
    const headers = apiKeyHeader("history.read");
    const harness = await createGatewaySuiteHarness();
    try {
      const scoped = await fetch(
        `http://127.0.0.1:${harness.port}/sessions/${encodeURIComponent("agent:main:main")}/history`,
        { headers },
      );
      expect(scoped.status).toBe(200);
      await expect(scoped.json()).resolves.toMatchObject({ totalCount: 1, latestSeq: 1 });

      const operator = await fetch(
        `http://127.0.0.1:${harness.port}/sessions/${encodeURIComponent("agent:main:main")}/history`,
        { headers: AUTH_HEADER },
      );
      expect(operator.status).toBe(200);
    } finally {
      await harness.close();
    }
  });

  test("refuses a completions-only key on every history reader surface", async () => {
    await seedSession({ text: "private history" });
    const headers = apiKeyHeader("completions");
    const harness = await createGatewaySuiteHarness();
    try {
      for (const pathname of [
        `/sessions/${encodeURIComponent("agent:main:main")}/history`,
        "/sessions/catalog",
        `/sessions/${encodeURIComponent("agent:main:main")}/reports`,
      ]) {
        const response = await fetch(`http://127.0.0.1:${harness.port}${pathname}`, { headers });
        expect(response.status).toBe(401);
      }
    } finally {
      await harness.close();
    }
  });

  test("keeps the new catalog and reports endpoints scoped-key only", async () => {
    await seedSession({ text: "private history" });
    const harness = await createGatewaySuiteHarness();
    try {
      for (const pathname of ["/sessions/catalog", `/sessions/${encodeURIComponent("agent:main:main")}/reports`]) {
        const response = await fetch(`http://127.0.0.1:${harness.port}${pathname}`, {
          headers: AUTH_HEADER,
        });
        expect(response.status).toBe(401);
      }
    } finally {
      await harness.close();
    }
  });

  test("returns 404 for unknown sessions", async () => {
    await createSessionStoreFile();

    const harness = await createGatewaySuiteHarness();
    try {
      const res = await fetch(
        `http://127.0.0.1:${harness.port}/sessions/${encodeURIComponent("agent:main:missing")}/history`,
        {
          headers: AUTH_HEADER,
        },
      );

      expect(res.status).toBe(404);
      await expect(res.json()).resolves.toMatchObject({
        ok: false,
        error: {
          type: "not_found",
          message: "Session not found: agent:main:missing",
        },
      });
    } finally {
      await harness.close();
    }
  });

  test("supports cursor pagination over direct REST while preserving the messages field", async () => {
    const { storePath } = await seedSession({ text: "first message" });
    const second = await appendAssistantMessageToSessionTranscript({
      sessionKey: "agent:main:main",
      text: "second message",
      storePath,
    });
    expect(second.ok).toBe(true);
    const third = await appendAssistantMessageToSessionTranscript({
      sessionKey: "agent:main:main",
      text: "third message",
      storePath,
    });
    expect(third.ok).toBe(true);

    const harness = await createGatewaySuiteHarness();
    try {
      const firstPage = await fetch(
        `http://127.0.0.1:${harness.port}/sessions/${encodeURIComponent("agent:main:main")}/history?limit=2`,
        {
          headers: AUTH_HEADER,
        },
      );
      expect(firstPage.status).toBe(200);
      const firstBody = (await firstPage.json()) as {
        sessionKey?: string;
        items?: Array<{ content?: Array<{ text?: string }>; __playerOne?: { seq?: number } }>;
        messages?: Array<{ content?: Array<{ text?: string }>; __playerOne?: { seq?: number } }>;
        nextCursor?: string;
        hasMore?: boolean;
      };
      expect(firstBody.sessionKey).toBe("agent:main:main");
      expect(firstBody.items?.map((message) => message.content?.[0]?.text)).toEqual([
        "second message",
        "third message",
      ]);
      expect(firstBody.messages?.map((message) => message.__playerOne?.seq)).toEqual([2, 3]);
      expect(firstBody.hasMore).toBe(true);
      expect(firstBody.nextCursor).toBe("2");

      const secondPage = await fetch(
        `http://127.0.0.1:${harness.port}/sessions/${encodeURIComponent("agent:main:main")}/history?limit=2&cursor=${encodeURIComponent(firstBody.nextCursor ?? "")}`,
        {
          headers: AUTH_HEADER,
        },
      );
      expect(secondPage.status).toBe(200);
      const secondBody = (await secondPage.json()) as {
        items?: Array<{ content?: Array<{ text?: string }>; __playerOne?: { seq?: number } }>;
        messages?: Array<{ __playerOne?: { seq?: number } }>;
        nextCursor?: string;
        hasMore?: boolean;
      };
      expect(secondBody.items?.map((message) => message.content?.[0]?.text)).toEqual(["first message"]);
      expect(secondBody.messages?.map((message) => message.__playerOne?.seq)).toEqual([1]);
      expect(secondBody.hasMore).toBe(false);
      expect(secondBody.nextCursor).toBeUndefined();
    } finally {
      await harness.close();
    }
  });

  test("supports bounded forward reads with after and full reader metadata", async () => {
    const { storePath } = await seedSession({ text: "first message" });
    for (const text of ["second message", "third message"]) {
      expect(
        await appendAssistantMessageToSessionTranscript({
          sessionKey: "agent:main:main",
          text,
          storePath,
        }),
      ).toMatchObject({ ok: true });
    }

    const harness = await createGatewaySuiteHarness();
    try {
      const response = await fetch(
        `http://127.0.0.1:${harness.port}/sessions/${encodeURIComponent("agent:main:main")}/history?after=1&limit=1`,
        { headers: apiKeyHeader("history.read") },
      );
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        items: Array<{ content?: Array<{ text?: string }>; __playerOne?: { seq?: number } }>;
        hasMore: boolean;
        nextCursor?: string;
        totalCount: number;
        latestSeq: number;
      };
      expect(body.items.map((item) => item.content?.[0]?.text)).toEqual(["second message"]);
      expect(body.items[0]?.__playerOne?.seq).toBe(2);
      expect(body.hasMore).toBe(true);
      expect(body.nextCursor).toBeUndefined();
      expect(body.totalCount).toBe(3);
      expect(body.latestSeq).toBe(3);

      const ambiguous = await fetch(
        `http://127.0.0.1:${harness.port}/sessions/${encodeURIComponent("agent:main:main")}/history?after=1&cursor=2`,
        { headers: apiKeyHeader("history.read") },
      );
      expect(ambiguous.status).toBe(400);
    } finally {
      await harness.close();
    }
  });

  test("tells the indexer who wrote each row and which chats are public (review of A3, S4 and S5)", async () => {
    const { storePath } = await seedSession({ text: "agent reply" });
    const publicKey = "agent:main:visitor-chat";
    await SessionStore.upsert(storePath, publicKey, { sessionId: "sess-visitor", updatedAt: 2 });
    closePlayerOneDb();
    resetPublicChatMarksForTests();
    const harness = await createGatewaySuiteHarness();
    // As if this chat's agent had been seen jailed: the mark outlives the jail.
    markPublicChat({ sessionKey: publicKey, agentId: "main", sessionId: "sess-visitor" });
    try {
      const headers = apiKeyHeader("history.read");
      const exact = async (key: string) =>
        (
          (await (
            await fetch(`http://127.0.0.1:${harness.port}/sessions/catalog?sessionKey=${encodeURIComponent(key)}`, {
              headers,
            })
          ).json()) as { sessions: Array<{ publicChat?: boolean }> }
        ).sessions[0];
      expect(await exact(publicKey)).toMatchObject({ publicChat: true });
      expect(await exact("agent:main:main")).toMatchObject({ publicChat: false });

      const history = (await (
        await fetch(
          `http://127.0.0.1:${harness.port}/sessions/${encodeURIComponent("agent:main:main")}/history?after=0`,
          {
            headers,
          },
        )
      ).json()) as { items: Array<{ __playerOne?: { speaker?: string } }> };
      expect(history.items[0]?.__playerOne?.speaker).toBe("agent");
    } finally {
      await harness.close();
      resetPublicChatMarksForTests();
    }
  });

  test("names a phone caller's row the caller's, in a chat the catalog marks as one with phone calls", async () => {
    const { sessionFile } = await seedSession({ text: "agent reply" });
    const phoneDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-session-history-calls-"));
    cleanupDirs.push(phoneDir);
    setPhoneLinesDbPathForTests(path.join(phoneDir, "phone-lines.db"));
    const row = (id: string, content: string) =>
      JSON.stringify({
        type: "message",
        id,
        timestamp: "2026-11-15T12:00:00.000Z",
        message: { role: "user", content, timestamp: 1_794_744_000_000 },
      });
    const callerWords = buildCallerTurn({ words: "Quarterly report, please", from: "+15550001111" }).body;
    await fs.appendFile(
      sessionFile!,
      `${row("caller01", callerWords)}\n${row("person01", "Quarterly report, please")}\n`,
      "utf8",
    );
    insertCall({
      id: "call_1",
      providerCallId: "vapi-1",
      lineId: "line_1",
      sessionKey: "agent:main:main",
      transport: "telephony",
      direction: "inbound",
      startedAt: 1_000,
      lastTurnAt: 1_000,
    });

    const harness = await createGatewaySuiteHarness();
    try {
      const read = async (pathname: string) =>
        await (
          await fetch(`http://127.0.0.1:${harness.port}${pathname}`, { headers: apiKeyHeader("history.read") })
        ).json();
      const key = encodeURIComponent("agent:main:main");
      expect(await read(`/sessions/catalog?sessionKey=${key}`)).toMatchObject({ sessions: [{ phoneCalls: true }] });
      const history = (await read(`/sessions/${key}/history?after=0`)) as {
        items: Array<{ __playerOne?: { id?: string; speaker?: string } }>;
      };
      const speakers = new Map(history.items.map((item) => [item.__playerOne?.id, item.__playerOne?.speaker]));
      expect(speakers.get("caller01")).toBe("phone_caller");
      expect(speakers.get("person01")).toBe("operator");
    } finally {
      await harness.close();
      closePhoneLinesStore();
      setPhoneLinesDbPathForTests(null);
    }
  });

  test("marks a system entry no memory keeps unsearchable, and leaves a kept one and the agent's words unmarked", async () => {
    // The per-turn context block filled the Search page with copies, and a hit
    // on it opened a chat that cannot show it ("Message not indexed").
    const { sessionFile } = await seedSession({ text: "agent reply" });
    expect(sessionFile).toBeTruthy();
    const systemRow = (id: string, type: string, text: string) =>
      JSON.stringify({
        type: "message",
        id,
        timestamp: "2026-11-15T12:00:00.000Z",
        message: {
          role: "user",
          content: text,
          timestamp: 1_794_744_000_000,
          provenance: { kind: "internal_system" },
          playerOneSystem: { type, severity: "info", forwardToModel: true },
        },
      });
    await fs.appendFile(
      sessionFile!,
      `${systemRow("ctx00001", "agent-turn-context", "## Component versions")}\n${systemRow(
        "task0001",
        "prepared-agent-task",
        "Compare Player One with Hermes Agent",
      )}\n`,
      "utf8",
    );

    const harness = await createGatewaySuiteHarness();
    try {
      const history = (await (
        await fetch(
          `http://127.0.0.1:${harness.port}/sessions/${encodeURIComponent("agent:main:main")}/history?after=0`,
          { headers: apiKeyHeader("history.read") },
        )
      ).json()) as { items: Array<{ __playerOne?: { id?: string; speaker?: string; searchable?: boolean } }> };
      const byId = new Map(history.items.map((item) => [item.__playerOne?.id, item.__playerOne]));
      expect(byId.get("ctx00001")).toMatchObject({ speaker: "system", searchable: false });
      expect(byId.get("task0001")).toMatchObject({ speaker: "system" });
      expect(byId.get("task0001")).not.toHaveProperty("searchable");
      const agentRow = history.items.find((item) => item.__playerOne?.speaker === "agent")?.__playerOne;
      expect(agentRow).toBeDefined();
      expect(agentRow).not.toHaveProperty("searchable");
    } finally {
      await harness.close();
    }
  });

  test("forward reads say how far they inspected, past rows that render nothing", async () => {
    // The search indexer pages forward with `after`. A window of rows the
    // gateway reads but does not render (here effort markers with no level; in
    // real sessions unchanged model and effort markers and hidden replies) came
    // back as an empty page with hasMore, and the indexer had no way to tell
    // how far to advance. throughSeq tells it.
    const { sessionFile } = await seedSession({ text: "first message" });
    expect(sessionFile).toBeTruthy();
    const marker = JSON.stringify({ type: "thinking_level_change", timestamp: "2026-10-15T12:00:00.000Z" });
    await fs.appendFile(sessionFile!, `${marker}\n${marker}\n`, "utf8");

    const harness = await createGatewaySuiteHarness();
    try {
      const read = async (query: string) => {
        const response = await fetch(
          `http://127.0.0.1:${harness.port}/sessions/${encodeURIComponent("agent:main:main")}/history?${query}`,
          { headers: apiKeyHeader("history.read") },
        );
        expect(response.status).toBe(200);
        return (await response.json()) as {
          items: unknown[];
          hasMore: boolean;
          latestSeq: number;
          throughSeq?: number;
        };
      };

      const empty = await read("after=1&limit=1");
      expect(empty.items).toEqual([]);
      expect(empty.hasMore).toBe(true);
      expect(empty.latestSeq).toBe(3);
      expect(empty.throughSeq).toBe(2);

      expect(await read("after=2&limit=1000")).toMatchObject({ items: [], hasMore: false, throughSeq: 3 });

      // A backward page has its own cursor and carries no forward one.
      expect(await read("limit=1")).not.toHaveProperty("throughSeq");
    } finally {
      await harness.close();
    }
  });

  test("serves a bounded catalog page with authority title and typed Trash projection", async () => {
    const { storePath, sessionFile } = await seedSession({ text: "catalogued" });
    expect(sessionFile).toBeTruthy();
    const indexed = readHistoryPage("sess-main", sessionFile!, { limit: 1 });
    // Seeded under its CANONICAL, agent-qualified store key, the same shape
    // `writeSessionStore` gives the main entry above. An unqualified key is
    // legacy shape, and the catalog resolves one against the agent whose store
    // it came from -- correct in production, where every agent owns its own
    // store, but this fixture points every agent at ONE file. The catalog page
    // walks the agent roster, so an unqualified key came back as
    // `agent:<whichever agent was scanning>:other`, and the roster moves under
    // the test while the runtime boot provisions its core agents (#671).
    const otherSessionKey = "agent:main:other";
    await SessionStore.upsert(storePath, otherSessionKey, {
      sessionId: "sess-other",
      updatedAt: 1,
    });
    await SessionStore.setTitle(storePath, otherSessionKey, "Other title", "user");

    const harness = await createGatewaySuiteHarness();
    try {
      const first = await fetch(`http://127.0.0.1:${harness.port}/sessions/catalog?limit=1`, {
        headers: apiKeyHeader("history.read"),
      });
      expect(first.status).toBe(200);
      const firstBody = (await first.json()) as {
        sessions: Array<Record<string, unknown>>;
        nextCursor?: string;
      };
      expect(firstBody.sessions).toHaveLength(1);
      expect(firstBody.sessions[0]).toMatchObject({
        sessionKey: "agent:main:main",
        sessionId: "sess-main",
        title: null,
        excluded: false,
        rev: indexed.rev,
        lineage: indexed.lineage,
      });
      expect(firstBody.nextCursor).toEqual(expect.any(String));

      const second = await fetch(
        `http://127.0.0.1:${harness.port}/sessions/catalog?limit=1&cursor=${encodeURIComponent(firstBody.nextCursor ?? "")}`,
        { headers: apiKeyHeader("history.read") },
      );
      expect(second.status).toBe(200);
      await expect(second.json()).resolves.toMatchObject({
        sessions: [
          {
            sessionKey: "agent:main:other",
            sessionId: "sess-other",
            title: "Other title",
            excluded: false,
          },
        ],
      });
    } finally {
      await harness.close();
    }
  });

  test("serves one exact catalog hit with authority title, Trash state, and stored header", async () => {
    const { storePath, sessionFile, sessionId } = await seedSession({
      text: "exact catalog hit",
      sessionId: "sess-exact-catalog",
    });
    expect(sessionFile).toBeTruthy();
    expect(await SessionStore.setTitle(storePath, "agent:main:main", "Exact title", "user")).toMatchObject({
      state: "changed",
    });
    const indexed = readHistoryPage(sessionId, sessionFile!, { limit: 1 });
    getPlayerOneDb()
      .prepare(
        `INSERT INTO trash_index
          (entityType, entityKey, parentKey, parentRelation, projectId, title,
           deletedAt, snapshotVersion, snapshotJson)
         VALUES (?, ?, NULL, NULL, ?, ?, ?, ?, ?)`,
      )
      .run(
        "chat",
        "agent:main:main",
        "default",
        "Exact title",
        "2026-08-02T12:00:00.000Z",
        1,
        JSON.stringify({ currentSessionId: sessionId }),
      );

    const harness = await createGatewaySuiteHarness();
    try {
      const response = await fetch(
        `http://127.0.0.1:${harness.port}/sessions/catalog?sessionKey=${encodeURIComponent("agent:main:main")}`,
        { headers: apiKeyHeader("history.read") },
      );
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        sessions: Array<Record<string, unknown>>;
        nextCursor?: string;
      };
      expect(body.sessions).toEqual([
        expect.objectContaining({
          sessionKey: "agent:main:main",
          sessionId,
          title: "Exact title",
          excluded: true,
          rev: indexed.rev,
          lineage: indexed.lineage,
        }),
      ]);
      expect(body.nextCursor).toBeUndefined();
    } finally {
      await harness.close();
    }
  });

  test("marks Player One's own passthrough chats excluded from search, and the operator's own not", async () => {
    const { storePath } = await seedSession({ text: "catalogued" });
    // Fold's "summarise this file" traffic, and a chat the operator started.
    const foldKey = "agent:passthrough:openai:9f2b6c1e-0000-4000-8000-000000000001";
    const operatorKey = "agent:passthrough:aa:614f32bc-40aa-48d3-8e45-c5082352b5d0";
    await SessionStore.upsert(storePath, foldKey, { sessionId: "sess-fold-summary", updatedAt: 1 });
    await SessionStore.upsert(storePath, operatorKey, { sessionId: "sess-operator-passthrough", updatedAt: 1 });

    const harness = await createGatewaySuiteHarness();
    try {
      const exact = async (sessionKey: string) => {
        const response = await fetch(
          `http://127.0.0.1:${harness.port}/sessions/catalog?sessionKey=${encodeURIComponent(sessionKey)}`,
          { headers: apiKeyHeader("history.read") },
        );
        expect(response.status).toBe(200);
        return ((await response.json()) as { sessions: Array<Record<string, unknown>> }).sessions;
      };
      expect(await exact(foldKey)).toEqual([expect.objectContaining({ sessionKey: foldKey, excluded: true })]);
      expect(await exact(operatorKey)).toEqual([expect.objectContaining({ sessionKey: operatorKey, excluded: false })]);
    } finally {
      await harness.close();
    }
  });

  test("returns an empty exact catalog envelope for a missing session", async () => {
    await createSessionStoreFile();
    const harness = await createGatewaySuiteHarness();
    try {
      const response = await fetch(
        `http://127.0.0.1:${harness.port}/sessions/catalog?sessionKey=${encodeURIComponent("agent:main:missing")}`,
        { headers: apiKeyHeader("history.read") },
      );
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ sessions: [], searchableMarks: true });
    } finally {
      await harness.close();
    }
  });

  test("uses transcript stat metadata when an exact catalog hit has no stored header", async () => {
    const { sessionFile, sessionId } = await seedSession({
      text: "stat fallback",
      sessionId: "sess-exact-stat",
    });
    expect(sessionFile).toBeTruthy();
    const harness = await createGatewaySuiteHarness();
    try {
      const response = await fetch(
        `http://127.0.0.1:${harness.port}/sessions/catalog?sessionKey=${encodeURIComponent("agent:main:main")}`,
        { headers: apiKeyHeader("history.read") },
      );
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        sessions: Array<{ rev: string; lineage: string | null }>;
        nextCursor?: string;
      };
      expect(body.sessions).toHaveLength(1);
      expect(body.sessions[0]?.lineage).toBeNull();
      expect(body.sessions[0]?.rev).toEqual(expect.any(String));
      expect(body.sessions[0]?.rev).not.toBe(`missing:${sessionId}`);
      expect(body.nextCursor).toBeUndefined();
    } finally {
      await harness.close();
    }
  });

  test("keeps exact catalog lookup on history.read auth parity", async () => {
    await seedSession({ text: "private exact catalog" });
    const pathname = `/sessions/catalog?sessionKey=${encodeURIComponent("agent:main:main")}`;
    const harness = await createGatewaySuiteHarness();
    try {
      const scoped = await fetch(`http://127.0.0.1:${harness.port}${pathname}`, {
        headers: apiKeyHeader("history.read"),
      });
      expect(scoped.status).toBe(200);

      const completions = await fetch(`http://127.0.0.1:${harness.port}${pathname}`, {
        headers: apiKeyHeader("completions"),
      });
      expect(completions.status).toBe(401);

      const operator = await fetch(`http://127.0.0.1:${harness.port}${pathname}`, {
        headers: AUTH_HEADER,
      });
      expect(operator.status).toBe(401);
    } finally {
      await harness.close();
    }
  });

  test("serves derived compaction reports without scanning the transcript", async () => {
    await seedSession({ text: "report source" });
    // The harness reset unlinks the state dir between tests, so a getPlayerOneDb()
    // handle cached by an earlier test still points at the deleted inode and
    // this row would be invisible to the server. Drop the cached handle, then
    // start the runtime so both sides open the same live database file.
    closePlayerOneDb();
    const harness = await createGatewaySuiteHarness();
    getPlayerOneDb()
      .prepare(
        `INSERT INTO compaction_reports
          (sessionKey, operationId, reportEntryId, compactionEntryId, firstEntryId,
           lastEntryId, firstTurnNo, lastTurnNo, fromTs, toTs, report, createdAt)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "agent:main:main",
        "operation-1",
        "report-entry-1",
        "compaction-entry-1",
        "entry-1",
        "entry-4",
        1,
        2,
        1000,
        4000,
        "The compacted report",
        "2026-08-02T10:00:00.000Z",
      );

    try {
      const response = await fetch(
        `http://127.0.0.1:${harness.port}/sessions/${encodeURIComponent("agent:main:main")}/reports`,
        { headers: apiKeyHeader("history.read") },
      );
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        sessionKey: "agent:main:main",
        eventuallyConsistent: true,
        reports: [
          {
            operationId: "operation-1",
            compactionEntryId: "compaction-entry-1",
            coveredRange: { firstTurnNo: 1, lastTurnNo: 2 },
            report: "The compacted report",
          },
        ],
      });
    } finally {
      await harness.close();
    }
  });

  test("caps an omitted limit at the 1000-message compatibility window", async () => {
    const { storePath } = await seedSession();
    const seeded = await appendAssistantMessageToSessionTranscript({
      sessionKey: "agent:main:main",
      text: "bootstrap",
      storePath,
    });
    expect(seeded.ok).toBe(true);
    if (!seeded.ok) {
      throw new Error(`append failed: ${seeded.reason}`);
    }

    const entries = Array.from({ length: 1001 }, (_, index) => {
      const seq = index + 1;
      return {
        type: "message",
        id: `message-${seq}`,
        parentId: index === 0 ? null : `message-${seq - 1}`,
        timestamp: "2026-07-13T10:00:00.000Z",
        message: {
          role: "assistant",
          content: [{ type: "text", text: `message ${seq}` }],
          timestamp: "2026-07-13T10:00:00.000Z",
        },
      };
    });
    await fs.writeFile(seeded.sessionFile, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`, "utf8");

    const harness = await createGatewaySuiteHarness();
    try {
      const res = await fetch(
        `http://127.0.0.1:${harness.port}/sessions/${encodeURIComponent("agent:main:main")}/history`,
        { headers: AUTH_HEADER },
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        items?: Array<{ content?: Array<{ text?: string }>; __playerOne?: { seq?: number } }>;
        messages?: Array<{ __playerOne?: { seq?: number } }>;
        nextCursor?: string;
        hasMore?: boolean;
        rev?: string;
        lineage?: string | null;
        totalCount?: number;
        latestSeq?: number;
      };
      expect(body.items).toHaveLength(1000);
      expect(body.messages).toHaveLength(1000);
      expect(body.items?.[0]?.content?.[0]?.text).toBe("message 2");
      expect(body.messages?.at(-1)?.__playerOne?.seq).toBe(1001);
      expect(body.hasMore).toBe(true);
      expect(body.nextCursor).toBe("2");
      expect(body.totalCount).toBe(1001);
      expect(body.latestSeq).toBe(1001);

      const finalPage = await fetch(
        `http://127.0.0.1:${harness.port}/sessions/${encodeURIComponent("agent:main:main")}/history?cursor=${body.nextCursor}`,
        { headers: apiKeyHeader("history.read") },
      );
      expect(finalPage.status).toBe(200);
      const finalBody = (await finalPage.json()) as {
        items: Array<{ __playerOne?: { seq?: number } }>;
        hasMore: boolean;
        rev: string;
        lineage: string | null;
        totalCount: number;
        latestSeq: number;
      };
      expect(finalBody.items.map((item) => item.__playerOne?.seq)).toEqual([1]);
      expect(finalBody.hasMore).toBe(false);
      expect(finalBody.rev).toBe(body.rev);
      expect(finalBody.lineage).toBe(body.lineage);
      expect(finalBody.totalCount).toBe(1001);
      expect(finalBody.latestSeq).toBe(1001);
    } finally {
      await harness.close();
    }
  });

  test("streams bounded history windows over SSE", async () => {
    const { storePath } = await seedSession({ text: "first message" });
    const second = await appendAssistantMessageToSessionTranscript({
      sessionKey: "agent:main:main",
      text: "second message",
      storePath,
    });
    expect(second.ok).toBe(true);

    const harness = await createGatewaySuiteHarness();
    try {
      const res = await fetch(
        `http://127.0.0.1:${harness.port}/sessions/${encodeURIComponent("agent:main:main")}/history?limit=1`,
        {
          headers: {
            ...AUTH_HEADER,
            Accept: "text/event-stream",
          },
        },
      );

      expect(res.status).toBe(200);
      const reader = res.body?.getReader();
      expect(reader).toBeTruthy();
      const streamState = { buffer: "" };
      const historyEvent = await readSseEvent(reader!, streamState);
      expect(historyEvent.event).toBe("history");
      expect(
        (historyEvent.data as { messages?: Array<{ content?: Array<{ text?: string }> }> }).messages?.[0]?.content?.[0]
          ?.text,
      ).toBe("second message");

      const appended = await appendAssistantMessageToSessionTranscript({
        sessionKey: "agent:main:main",
        text: "third message",
        storePath,
      });
      expect(appended.ok).toBe(true);

      const nextEvent = await readSseEvent(reader!, streamState);
      expect(nextEvent.event).toBe("history");
      expect(
        (nextEvent.data as { messages?: Array<{ content?: Array<{ text?: string }> }> }).messages?.[0]?.content?.[0]
          ?.text,
      ).toBe("third message");

      await reader?.cancel();
    } finally {
      await harness.close();
    }
  });

  test("rereads structural SSE updates through the indexed history window", async () => {
    const { sessionFile } = await seedSession({ text: "before rewrite" });
    expect(sessionFile).toBeTruthy();
    if (!sessionFile) {
      throw new Error("seeded session did not resolve a transcript");
    }

    const harness = await createGatewaySuiteHarness();
    try {
      const res = await fetch(
        `http://127.0.0.1:${harness.port}/sessions/${encodeURIComponent("agent:main:main")}/history?limit=1`,
        {
          headers: {
            ...AUTH_HEADER,
            Accept: "text/event-stream",
          },
        },
      );
      const reader = res.body?.getReader();
      expect(reader).toBeTruthy();
      const streamState = { buffer: "" };
      const initial = await readSseEvent(reader!, streamState);
      expect(initial.event).toBe("history");

      const transcript = await fs.readFile(sessionFile, "utf8");
      await fs.writeFile(sessionFile, transcript.replace("before rewrite", "after structural rewrite"), "utf8");
      emitSessionTranscriptUpdate({
        sessionFile,
        sessionKey: "agent:main:main",
      });

      const rewritten = await readSseEvent(reader!, streamState);
      expect(rewritten.event).toBe("history");
      expect(
        (rewritten.data as { messages?: Array<{ content?: Array<{ text?: string }> }> }).messages?.[0]?.content?.[0]
          ?.text,
      ).toBe("after structural rewrite");

      await reader?.cancel();
    } finally {
      await harness.close();
    }
  });

  test("streams session history updates over SSE", async () => {
    const { storePath } = await seedSession({ text: "first message" });

    const harness = await createGatewaySuiteHarness();
    try {
      const res = await fetch(
        `http://127.0.0.1:${harness.port}/sessions/${encodeURIComponent("agent:main:main")}/history`,
        {
          headers: {
            ...AUTH_HEADER,
            Accept: "text/event-stream",
          },
        },
      );

      expect(res.status).toBe(200);
      expect(res.headers.get("content-type") ?? "").toContain("text/event-stream");
      const reader = res.body?.getReader();
      expect(reader).toBeTruthy();
      const streamState = { buffer: "" };
      const historyEvent = await readSseEvent(reader!, streamState);
      expect(historyEvent.event).toBe("history");
      expect(
        (historyEvent.data as { messages?: Array<{ content?: Array<{ text?: string }> }> }).messages?.[0]?.content?.[0]
          ?.text,
      ).toBe("first message");

      const appended = await appendAssistantMessageToSessionTranscript({
        sessionKey: "agent:main:main",
        text: "second message",
        storePath,
      });
      expect(appended.ok).toBe(true);

      const messageEvent = await readSseEvent(reader!, streamState);
      expect(messageEvent.event).toBe("message");
      expect(
        (
          messageEvent.data as {
            sessionKey?: string;
            message?: { content?: Array<{ text?: string }> };
          }
        ).sessionKey,
      ).toBe("agent:main:main");
      expect(
        (messageEvent.data as { message?: { content?: Array<{ text?: string }> } }).message?.content?.[0]?.text,
      ).toBe("second message");
      expect((messageEvent.data as { messageSeq?: number }).messageSeq).toBe(2);
      if (!appended.ok) {
        throw new Error(`append failed: ${appended.reason}`);
      }
      expect(
        (
          messageEvent.data as {
            message?: { __playerOne?: { id?: string; seq?: number } };
          }
        ).message?.__playerOne,
      ).toMatchObject({
        id: appended.ok ? appended.messageId : undefined,
        seq: 2,
      });

      await reader?.cancel();
    } finally {
      await harness.close();
    }
  });

  test("treats an id-less message notification as an invalidation, not a message", async () => {
    const { sessionFile } = await seedSession({ text: "persisted row" });
    expect(sessionFile).toBeTruthy();
    if (!sessionFile) {
      throw new Error("seeded session did not resolve a transcript");
    }

    const harness = await createGatewaySuiteHarness();
    try {
      const res = await fetch(
        `http://127.0.0.1:${harness.port}/sessions/${encodeURIComponent("agent:main:main")}/history`,
        {
          headers: {
            ...AUTH_HEADER,
            Accept: "text/event-stream",
          },
        },
      );
      const reader = res.body?.getReader();
      expect(reader).toBeTruthy();
      const streamState = { buffer: "" };
      await readSseEvent(reader!, streamState);

      emitSessionTranscriptUpdate({
        sessionFile,
        sessionKey: "agent:main:main",
        message: { role: "user", content: "legacy synthetic notification" },
      });

      const update = await readSseEvent(reader!, streamState);
      expect(update.event).toBe("history");
      expect(
        (update.data as { messages?: Array<{ content?: Array<{ text?: string }> }> }).messages?.[0]?.content?.[0]?.text,
      ).toBe("persisted row");

      await reader?.cancel();
    } finally {
      await harness.close();
    }
  });

  test("omits an unproven sequence from SSE message updates", async () => {
    const storePath = await createSessionStoreFile();
    await writeSessionStore({
      entries: {
        main: {
          sessionId: "sess-main",
          updatedAt: Date.now(),
        },
      },
      storePath,
    });
    const seeded = await appendAssistantMessageToSessionTranscript({
      sessionKey: "agent:main:main",
      text: "first message",
      storePath,
    });
    expect(seeded.ok).toBe(true);
    if (!seeded.ok) {
      throw new Error(`append failed: ${seeded.reason}`);
    }

    const harness = await createGatewaySuiteHarness();
    try {
      const res = await fetch(
        `http://127.0.0.1:${harness.port}/sessions/${encodeURIComponent("agent:main:main")}/history`,
        {
          headers: {
            ...AUTH_HEADER,
            Accept: "text/event-stream",
          },
        },
      );
      const reader = res.body?.getReader();
      expect(reader).toBeTruthy();
      const streamState = { buffer: "" };
      await readSseEvent(reader!, streamState);

      emitSessionTranscriptUpdate({
        sessionFile: seeded.sessionFile,
        sessionKey: "agent:main:main",
        messageId: "unproven-message",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "unproven update" }],
        },
      });

      const messageEvent = await readSseEvent(reader!, streamState);
      expect(messageEvent.event).toBe("message");
      expect(messageEvent.data).not.toHaveProperty("messageSeq");
      const meta = (
        messageEvent.data as {
          message?: { __playerOne?: { id?: string; seq?: number } };
        }
      ).message?.__playerOne;
      expect(meta).toMatchObject({ id: "unproven-message" });
      expect(meta).not.toHaveProperty("seq");

      await reader?.cancel();
    } finally {
      await harness.close();
    }
  });

  test("redacts historical run_notice callback URLs over HTTP history while keeping legitimate webhooks intact", async () => {
    const { storePath, sessionId } = await seedSession({ text: "starting checks" });
    const transcriptPath = path.join(path.dirname(storePath), `${sessionId}.jsonl`);
    const syntheticLegacyToken = "HttpLegacySynth0123456789"; // secret-scan-ok: synthetic fixture
    const syntheticLegacyUrl = `https://arc.example.com/webhooks/${syntheticLegacyToken}`;
    const syntheticRnToken = "rn_HttpRnSynth0123456789ab"; // secret-scan-ok: synthetic fixture
    const syntheticRnUrl = `https://arc.example.com/webhooks/${syntheticRnToken}`;
    const telephonyUrl = "https://tenant.example.test/webhooks/line_aaaaaaaaaaaa";
    const expiresAt = "2026-11-30T14:00:00.000Z";

    await fs.appendFile(
      transcriptPath,
      [
        JSON.stringify({
          type: "message",
          id: "m-rn-http",
          message: {
            role: "toolResult",
            toolCallId: "c-rn-http",
            toolName: "run_notice",
            content: [{ type: "text", text: JSON.stringify({ status: "ok", url: syntheticLegacyUrl, expiresAt }) }],
          },
        }),
        JSON.stringify({
          type: "message",
          id: "m-echo-http",
          message: {
            role: "assistant",
            content: [{ type: "text", text: `Notifying ${syntheticRnUrl} beside ${telephonyUrl}` }],
          },
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    const harness = await createGatewaySuiteHarness();
    try {
      const res = await fetch(
        `http://127.0.0.1:${harness.port}/sessions/${encodeURIComponent("agent:main:main")}/history`,
        { headers: AUTH_HEADER },
      );
      expect(res.status).toBe(200);
      const raw = await res.text();
      expect(raw).not.toContain(syntheticLegacyToken);
      expect(raw).not.toContain(syntheticRnToken);
      expect(raw).toContain("[run_notice callback URL redacted]");
      expect(raw).toContain("https://arc.example.com/webhooks/***");
      expect(raw).toContain(telephonyUrl);
    } finally {
      await harness.close();
    }
  });

  test("logs a warning when an SSE history refresh fails while the client is still connected", async () => {
    const { sessionFile } = await seedSession({ text: "initial sse row" });
    expect(sessionFile).toBeTruthy();
    if (!sessionFile) {
      throw new Error("seeded session did not resolve a transcript");
    }

    const warnLines: string[] = [];
    const logDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-sse-refresh-warn-"));
    cleanupDirs.push(logDir);
    setLoggerOverride({ level: "warn", file: path.join(logDir, "gateway.log") });
    const removeTransport = registerLogTransport((record) => {
      const meta = record._meta as { logLevelName?: string } | undefined;
      if (meta?.logLevelName === "WARN") {
        warnLines.push(
          Object.entries(record)
            .filter(([k]) => /^\d+$/.test(k))
            .map(([, v]) => String(v))
            .join(" "),
        );
      }
    });

    const harness = await createGatewaySuiteHarness();
    try {
      const res = await fetch(
        `http://127.0.0.1:${harness.port}/sessions/${encodeURIComponent("agent:main:main")}/history`,
        {
          headers: {
            ...AUTH_HEADER,
            Accept: "text/event-stream",
          },
        },
      );
      const reader = res.body?.getReader();
      expect(reader).toBeTruthy();
      const streamState = { buffer: "" };
      const initial = await readSseEvent(reader!, streamState);
      expect(initial.event).toBe("history");

      // Replace the transcript file with a directory so readCurrentHistory() fails with EISDIR
      // while the SSE connection remains open.
      await fs.rm(sessionFile);
      await fs.mkdir(sessionFile);
      emitSessionTranscriptUpdate({
        sessionFile,
        sessionKey: "agent:main:main",
      });

      await vi.waitFor(() => {
        expect(
          warnLines.some(
            (line) => line.includes("evt=sessions_history_sse_refresh_failed") && line.includes("agent:main:main"),
          ),
        ).toBe(true);
      });

      await reader?.cancel();
    } finally {
      removeTransport();
      resetLogger();
      await harness.close();
    }
  });
});
