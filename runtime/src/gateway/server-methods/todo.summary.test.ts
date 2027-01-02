import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { clearLiveHarnessSteps, recordLiveHarnessSteps } from "../../acp/harness-client/harness-steps.js";
import { ANTIGRAVITY_HARNESS } from "../../canon/harnesses/index.js";
import { resolveStorePath, SessionStore } from "../../config/sessions.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../../config/sessions/sessions-db.js";
import { createTodoService, summariseSessionTodos } from "../../sessions/todos.js";
import { authorizeOperatorScopesForMethod, isWriteMethod } from "../method-scopes.js";
import { createTodoHandlers, MAX_TODO_SUMMARY_KEYS, type TodoSummaryResponse } from "./todo.js";
import type { GatewayClient, GatewayRequestHandlerOptions } from "./types.js";

function callHandler(
  handlers: ReturnType<typeof createTodoHandlers>,
  params: Record<string, unknown>,
  client: GatewayClient | null = null,
) {
  let result: { ok: boolean; payload?: unknown; error?: { code?: string; message?: string } } = { ok: false };
  const respond = (ok: boolean, payload?: unknown, error?: { code?: string; message?: string }) => {
    result = { ok, payload, error };
  };
  void handlers["todo.summary"]({
    params,
    respond,
    client,
  } as unknown as GatewayRequestHandlerOptions);
  return result;
}

describe("summariseSessionTodos", () => {
  it("picks the single open list changed most recently across unnamed, shown, and hidden lists", () => {
    const summary = summariseSessionTodos({
      todos: {
        revision: 2,
        updatedAt: 1_000,
        items: [
          { id: "a", text: "Older unnamed step", status: "in_progress" },
          { id: "b", text: "Done step", status: "completed" },
        ],
      },
      todoLists: [
        {
          name: "secret-plan",
          hidden: true,
          revision: 3,
          updatedAt: 3_000,
          items: [
            { id: "h1", text: "Private step text", detail: "Secret detail", status: "completed" },
            { id: "h2", text: "Private active step", status: "in_progress" },
            { id: "h3", text: "Private failed step", reason: "Secret failure reason", status: "failed" },
          ],
        },
        {
          name: "all-done-newer",
          hidden: false,
          revision: 4,
          updatedAt: 9_000,
          items: [{ id: "d1", text: "Already finished", status: "completed" }],
        },
      ],
    });

    expect(summary).toEqual({
      done: 1,
      total: 3,
      failed: 1,
      hidden: true,
      updatedAt: 3_000,
    });
    const serialised = JSON.stringify(summary);
    expect(serialised).not.toContain("secret-plan");
    expect(serialised).not.toContain("Private");
    expect(serialised).not.toContain("Secret");
  });

  it("returns currentText and currentStatus for a shown list, preferring in_progress over pending", () => {
    const summary = summariseSessionTodos({
      todos: {
        revision: 1,
        updatedAt: 2_000,
        items: [
          { id: "1", text: "First pending", status: "pending" },
          { id: "2", text: "Active step", status: "in_progress" },
          { id: "3", text: "Finished step", status: "completed" },
        ],
      },
    });

    expect(summary).toEqual({
      done: 1,
      total: 3,
      failed: 0,
      currentText: "Active step",
      currentStatus: "in_progress",
      hidden: false,
      updatedAt: 2_000,
    });
  });

  it("falls back to first pending item when no shown item is in_progress", () => {
    const summary = summariseSessionTodos({
      todoLists: [
        {
          name: "public-checklist",
          hidden: false,
          revision: 2,
          updatedAt: 5_000,
          items: [
            { id: "1", text: "Completed step", status: "completed" },
            { id: "2", text: "Next pending step", status: "pending" },
          ],
        },
      ],
    });

    expect(summary).toEqual({
      done: 1,
      total: 2,
      failed: 0,
      currentText: "Next pending step",
      currentStatus: "pending",
      hidden: false,
      updatedAt: 5_000,
    });
  });

  it("breaks equal updatedAt ties in favour of shown over hidden", () => {
    const summary = summariseSessionTodos({
      todos: {
        revision: 1,
        updatedAt: 4_000,
        items: [{ id: "u1", text: "Shown step", status: "pending" }],
      },
      todoLists: [
        {
          name: "hidden-tie",
          hidden: true,
          revision: 1,
          updatedAt: 4_000,
          items: [{ id: "h1", text: "Hidden step", status: "in_progress" }],
        },
      ],
    });

    expect(summary?.hidden).toBe(false);
    expect(summary?.currentText).toBe("Shown step");
  });

  it("omits sessions where no list has an open step", () => {
    expect(
      summariseSessionTodos({
        todos: {
          revision: 3,
          updatedAt: 5_000,
          items: [
            { id: "1", text: "All done", status: "completed" },
            { id: "2", text: "Failed", status: "failed" },
          ],
        },
        todoLists: [
          {
            name: "cleared",
            hidden: true,
            revision: 4,
            updatedAt: 6_000,
            items: [],
          },
        ],
      }),
    ).toBeUndefined();
    expect(summariseSessionTodos(undefined)).toBeUndefined();
  });

  it("uses open harnessSteps when present and breaks updatedAt ties in favour of the chat's own to-do lists", () => {
    const steps = {
      updatedAt: 5_000,
      items: [
        { id: "h-0", text: "Done step", status: "completed" as const },
        { id: "h-1", text: "Live harness step", status: "in_progress" as const },
      ],
    };

    expect(summariseSessionTodos({}, steps)).toEqual({
      done: 1,
      total: 2,
      failed: 0,
      currentText: "Live harness step",
      currentStatus: "in_progress",
      hidden: false,
      updatedAt: 5_000,
    });
    expect(
      summariseSessionTodos({}, { updatedAt: 5_000, items: [{ id: "h-0", text: "All done", status: "completed" }] }),
    ).toBeUndefined();

    // Tie: unnamed todo beats harnessSteps.
    expect(
      summariseSessionTodos(
        {
          todos: { revision: 1, updatedAt: 5_000, items: [{ id: "u1", text: "Chat todo", status: "pending" }] },
        },
        steps,
      )?.currentText,
    ).toBe("Chat todo");

    // Tie: shown named todoList beats harnessSteps.
    expect(
      summariseSessionTodos(
        {
          todoLists: [
            {
              name: "shown",
              hidden: false,
              revision: 1,
              updatedAt: 5_000,
              items: [{ id: "n1", text: "Named todo", status: "pending" }],
            },
          ],
        },
        steps,
      )?.currentText,
    ).toBe("Named todo");

    // Tie: hidden named todoList still beats harnessSteps and keeps counts only.
    const hiddenTie = summariseSessionTodos(
      {
        todoLists: [
          {
            name: "private-list",
            hidden: true,
            revision: 1,
            updatedAt: 5_000,
            items: [{ id: "h1", text: "Hidden step", status: "in_progress" }],
          },
        ],
      },
      steps,
    );
    expect(hiddenTie).toEqual({ done: 0, total: 1, failed: 0, hidden: true, updatedAt: 5_000 });

    // Strictly newer updatedAt wins in either direction.
    expect(
      summariseSessionTodos(
        { todos: { revision: 1, updatedAt: 4_000, items: [{ id: "u1", text: "Older todo", status: "pending" }] } },
        steps,
      )?.currentText,
    ).toBe("Live harness step");
    expect(
      summariseSessionTodos(
        { todos: { revision: 1, updatedAt: 6_000, items: [{ id: "u1", text: "Newer todo", status: "pending" }] } },
        steps,
      )?.currentText,
    ).toBe("Newer todo");
  });
});

describe("todo.summary gateway method", () => {
  let tmpDir: string;
  let prevStateDir: string | undefined;

  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "todo-summary-test-"));
    prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
    process.env.PLAYER_ONE_STATE_DIR = tmpDir;
    closeSessionsDb();
    setSessionsDbPathForTests(path.join(tmpDir, "sessions.db"));
  });

  const harnessStepKeys: string[] = [];

  afterEach(() => {
    for (const key of harnessStepKeys.splice(0)) {
      clearLiveHarnessSteps(key);
    }
  });

  afterAll(() => {
    closeSessionsDb();
    setSessionsDbPathForTests(null);
    if (prevStateDir === undefined) {
      delete process.env.PLAYER_ONE_STATE_DIR;
    } else {
      process.env.PLAYER_ONE_STATE_DIR = prevStateDir;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("keeps WRITE_SCOPE identical to todo.get (read-only connections are refused)", () => {
    expect(isWriteMethod("todo.summary")).toBe(true);
    expect(isWriteMethod("todo.get")).toBe(true);
    expect(authorizeOperatorScopesForMethod("todo.summary", ["operator.read"]).allowed).toBe(false);
    expect(authorizeOperatorScopesForMethod("todo.get", ["operator.read"]).allowed).toBe(false);
    expect(authorizeOperatorScopesForMethod("todo.summary", ["operator.read", "operator.write"]).allowed).toBe(true);
  });

  it("rejects non-array input and requests exceeding 100 keys", () => {
    const handlers = createTodoHandlers({ mayReachForClient: () => undefined });
    expect(callHandler(handlers, { sessionKeys: "agent:main:a" }).ok).toBe(false);
    expect(callHandler(handlers, { sessionKeys: [123] }).ok).toBe(false);

    const tooMany = Array.from({ length: MAX_TODO_SUMMARY_KEYS + 1 }, (_, i) => `agent:main:s-${i}`);
    const over = callHandler(handlers, { sessionKeys: tooMany });
    expect(over.ok).toBe(false);
    expect(over.error?.message).toContain(String(MAX_TODO_SUMMARY_KEYS));

    const empty = callHandler(handlers, { sessionKeys: [] });
    expect(empty.ok).toBe(true);
    expect(empty.payload).toEqual({ summaries: {} });
  });

  it("reads 30 chats across multiple agents in ONE store call and enforces hidden-list counts only", async () => {
    const agents = ["alpha", "beta", "gamma", "delta", "epsilon"];
    const keys: string[] = [];
    const nowBase = 1_798_000_000_000;

    for (let i = 0; i < 30; i += 1) {
      const agentId = agents[i % agents.length];
      const sessionKey = `agent:${agentId}:web:chat-${i}`;
      keys.push(sessionKey);
      const storePath = resolveStorePath(undefined, { agentId });
      await SessionStore.upsert(storePath, sessionKey, {
        sessionId: `sid-${i}`,
        updatedAt: nowBase + i,
      } as never);
      const service = createTodoService({ now: () => nowBase + i * 100 });
      if (i % 3 === 0) {
        await service.edit(
          sessionKey,
          [
            { text: `Done ${i}`, status: "completed" },
            { text: `Step ${i}`, status: "in_progress" },
          ],
          { agentId },
        );
      } else if (i % 3 === 1) {
        await service.editList(
          sessionKey,
          `hidden-list-${i}`,
          [
            { text: `Secret done ${i}`, status: "completed" },
            { text: `Secret open ${i}`, status: "pending" },
          ],
          { agentId, hidden: true },
        );
      } else {
        await service.edit(sessionKey, [{ text: `All done ${i}`, status: "completed" }], { agentId });
      }
    }

    const spy = vi.spyOn(SessionStore, "getManyFields");
    const handlers = createTodoHandlers({ mayReachForClient: () => undefined });
    const res = callHandler(handlers, { sessionKeys: [...keys, keys[0]] });
    expect(res.ok).toBe(true);
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();

    const { summaries } = res.payload as TodoSummaryResponse;
    // 10 shown open + 10 hidden open = 20 summaries; 10 all-done omitted.
    expect(Object.keys(summaries)).toHaveLength(20);
    expect(summaries[keys[0]]).toMatchObject({
      done: 1,
      total: 2,
      failed: 0,
      currentText: "Step 0",
      currentStatus: "in_progress",
      hidden: false,
    });
    expect(summaries[keys[1]]).toEqual({
      done: 1,
      total: 2,
      failed: 0,
      hidden: true,
      updatedAt: nowBase + 100,
    });
    expect(summaries[keys[2]]).toBeUndefined();
    const wire = JSON.stringify(summaries);
    expect(wire).not.toContain("hidden-list-");
    expect(wire).not.toContain("Secret");
  });

  it("omits disallowed keys silently without querying them (no chat-existence oracle)", async () => {
    const allowedKey = "agent:alpha:web:proj-a";
    const forbiddenKey = "agent:alpha:web:proj-b";
    const missingKey = "agent:alpha:web:does-not-exist";

    const storePath = resolveStorePath(undefined, { agentId: "alpha" });
    for (const [key, sid] of [
      [allowedKey, "sid-a"],
      [forbiddenKey, "sid-b"],
    ] as const) {
      await SessionStore.upsert(storePath, key, { sessionId: sid, updatedAt: 1_798_100_000_000 } as never);
      await createTodoService({ now: () => 1_798_100_000_000 }).edit(
        key,
        [{ text: `Task for ${sid}`, status: "in_progress" }],
        { agentId: "alpha" },
      );
    }

    const spy = vi.spyOn(SessionStore, "getManyFields");
    const handlers = createTodoHandlers({
      mayReachForClient: () => (key) => key === allowedKey,
    });
    const res = callHandler(handlers, { sessionKeys: [allowedKey, forbiddenKey, missingKey] });
    expect(res.ok).toBe(true);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0]?.[0].map((target) => target.sessionKey)).toEqual([allowedKey]);
    spy.mockRestore();

    const payload = res.payload as TodoSummaryResponse;
    expect(Object.keys(payload.summaries)).toEqual([allowedKey]);
    expect(payload.summaries[forbiddenKey]).toBeUndefined();
    expect(payload.summaries[missingKey]).toBeUndefined();
    // Only `{ summaries }` is returned -- no skipped count, no forbidden marker.
    expect(Object.keys(payload)).toEqual(["summaries"]);
  });

  it("fails with UNAVAILABLE when the session store read throws instead of answering empty summaries", () => {
    const spy = vi.spyOn(SessionStore, "getManyFields").mockImplementation(() => {
      throw new Error("sessions database is unavailable");
    });
    try {
      const handlers = createTodoHandlers({ mayReachForClient: () => undefined });
      const res = callHandler(handlers, { sessionKeys: ["agent:alpha:web:proj-a"] });
      expect(res.ok).toBe(false);
      expect(res.error?.code).toBe("UNAVAILABLE");
      expect(res.error?.message).toContain("unavailable");
    } finally {
      spy.mockRestore();
    }
  });

  it("serves Antigravity live steps under todo.summary's existing access, missing-session, and masking rules", async () => {
    const allowedKey = "agent:agy:acp:board-live-1";
    const forbiddenKey = "agent:agy:acp:board-live-forbidden";
    const missingKey = "agent:agy:acp:board-live-missing";
    harnessStepKeys.push(allowedKey, forbiddenKey, missingKey);

    const storePath = resolveStorePath(undefined, { agentId: "agy" });
    await SessionStore.upsert(storePath, allowedKey, {
      sessionId: "sid-live-1",
      updatedAt: 1_798_200_000_000,
    } as never);
    await SessionStore.upsert(storePath, forbiddenKey, {
      sessionId: "sid-live-2",
      updatedAt: 1_798_200_000_000,
    } as never);

    const secret = "harnessSummarySecret0123456789"; // secret-scan-ok: test fixture
    for (const key of [allowedKey, forbiddenKey, missingKey]) {
      await recordLiveHarnessSteps(
        { sessionKey: key, definition: ANTIGRAVITY_HARNESS },
        {
          sessionUpdate: "tool_call",
          title: "Run update_steps",
          rawInput: {
            steps: [
              { title: "Read code", status: "done" },
              { title: `Check ${secret}`, status: "in_progress" },
            ],
          },
        },
        async () => [secret],
        () => 1_798_200_001_000,
      );
    }

    const handlers = createTodoHandlers({ mayReachForClient: () => (key) => key !== forbiddenKey });
    const res = callHandler(handlers, { sessionKeys: [allowedKey, forbiddenKey, missingKey] });
    expect(res.ok).toBe(true);
    const { summaries } = res.payload as TodoSummaryResponse;
    expect(Object.keys(summaries)).toEqual([allowedKey]);
    expect(summaries[allowedKey]).toEqual({
      done: 1,
      total: 2,
      failed: 0,
      currentText: "Check [masked]",
      currentStatus: "in_progress",
      hidden: false,
      updatedAt: 1_798_200_001_000,
    });
    expect(JSON.stringify(summaries)).not.toContain(secret);

    clearLiveHarnessSteps(allowedKey);
    const afterClear = callHandler(handlers, { sessionKeys: [allowedKey] });
    expect(afterClear.ok).toBe(true);
    expect((afterClear.payload as TodoSummaryResponse).summaries).toEqual({});
  });
});
