import { describe, expect, it, vi } from "vitest";
import type { SessionEntry } from "../config/sessions.js";
import { harnessSubagentSendRefusal, harnessSubagentSessionKey } from "../sessions/harness-subagent.js";
import { type HarnessSubagentSessionDeps, recordHarnessSubagentSession } from "./harness-subagent-session.js";

/**
 * A coding harness's own subagent as an Arc helper session of the harness chat (Frank, 21 Nov): the session it
 * makes, its link to the parent, its status where the helper list reads it, and its transcript, filled as its
 * updates come.
 */

const PARENT = "agent:claude:acp:4f1c";

function world(parentEntry: Partial<SessionEntry> = {}) {
  const store = new Map<string, SessionEntry>();
  const rows: Array<Record<string, unknown>> = [];
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  let now = 1_000;
  const deps: HarnessSubagentSessionDeps = {
    readParent: () =>
      ({ cfg: {}, storePath: "/store", sessionKey: PARENT, entry: { sessionId: "p1", updatedAt: 1, ...parentEntry } }) as never,
    gateway: vi.fn(async (request: { method: string; params?: Record<string, unknown> }) => {
      calls.push({ method: request.method, params: request.params ?? {} });
      const key = typeof request.params?.key === "string" ? request.params.key : "";
      if (request.method === "sessions.patch" && !store.has(key)) {
        store.set(key, { sessionId: `s-${store.size}`, updatedAt: now, ...(request.params as object) } as SessionEntry);
      }
      return { ok: true };
    }) as never,
    mutate: vi.fn(async ({ sessionKey, mutate }) => {
      const next = mutate(store.get(sessionKey));
      if (next) {
        store.set(sessionKey, next);
      }
      return next ?? null;
    }) as never,
    openTranscript: async () => ({ append: async (message) => void rows.push(message), sessionFile: "/child.jsonl" }),
    announce: vi.fn(),
    readLead: () => undefined,
    inheritProject: vi.fn(),
    projectLineage: vi.fn(),
    secretValues: async () => [],
    now: () => (now += 10),
  };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  return { store, rows, calls, deps, settle };
}

describe("a harness subagent's session", () => {
  it("is made as a helper of the harness chat: spawned by it, in its children, marked and running", async () => {
    const { store, calls, deps, settle } = world();
    const sink = recordHarnessSubagentSession(
      {
        parentSessionKey: PARENT,
        harness: "claude",
        childSessionId: "task-1",
        title: "Review the parser",
        description: "general-purpose",
      },
      deps,
    );
    expect(sink).toBeDefined();
    await settle();

    const key = harnessSubagentSessionKey(PARENT, "task-1") as string;
    expect(key).toMatch(/^agent:claude:subagent:harness-[0-9a-f]{24}$/);
    // Written by the runtime itself: `sessions.patch` refuses a harness agent's non-ACP key to every caller.
    expect(calls.find((call) => call.method === "sessions.patch" && call.params.key === key)).toBeUndefined();
    // Exactly the fields a helper made through sessions.patch carries (its spawner, place and description), and the
    // subagent's own mark and status: nothing else is written on this path.
    expect(store.get(key)).toEqual({
      sessionId: expect.any(String),
      updatedAt: expect.any(Number),
      spawnedBy: PARENT,
      reportsTo: PARENT,
      rootSessionKey: PARENT,
      spawnDepth: 1,
      description: "general-purpose",
      harnessSubagent: { harness: "claude", parentSessionKey: PARENT },
      status: "running",
      startedAt: expect.any(Number),
    });
    expect(calls).toContainEqual({
      method: "sessions.title.set",
      params: expect.objectContaining({ sessionKey: key }),
    });
    expect(calls).toContainEqual({
      method: "sessions.patch",
      params: { key: PARENT, appendChildSessionKey: key },
    });
    expect(deps.inheritProject).toHaveBeenCalledWith(PARENT, key);
  });

  // A-1125-13 (25 Nov 2026): a harness chat in an arc has a lead, and its key is no helper's, so its subagents were
  // rooted at the harness chat itself, out of the arc's tree, and missing from the chat's own helper strip.
  it("is rooted where the harness chat is, when that chat has a lead, one level below it", async () => {
    const TOP = "agent:main:aa:top";
    const { store, deps, settle } = world({
      spawnedBy: TOP,
      reportsTo: "agent:arc-manager:subagent:lead",
      rootSessionKey: TOP,
      spawnDepth: 2,
    });
    recordHarnessSubagentSession({ parentSessionKey: PARENT, harness: "claude", childSessionId: "task-1" }, deps);
    await settle();
    const key = harnessSubagentSessionKey(PARENT, "task-1") as string;
    expect(store.get(key)).toMatchObject({ reportsTo: PARENT, rootSessionKey: TOP, spawnDepth: 3 });
    expect(deps.projectLineage).toHaveBeenCalledWith(key, expect.objectContaining({ leadKey: PARENT, rootKey: TOP, depth: 3 }));
  });

  it("climbs past a harness chat whose own row carries no root yet, to the top of its chain", async () => {
    const TOP = "agent:main:aa:top";
    const LEAD = "agent:arc-manager:subagent:lead";
    const { store, deps, settle } = world({ spawnedBy: LEAD, reportsTo: LEAD });
    deps.readLead = (key) => (key === LEAD ? { spawnedBy: TOP, reportsTo: TOP } : key === TOP ? {} : undefined);
    recordHarnessSubagentSession({ parentSessionKey: PARENT, harness: "claude", childSessionId: "task-1" }, deps);
    await settle();
    expect(store.get(harnessSubagentSessionKey(PARENT, "task-1") as string)).toMatchObject({
      rootSessionKey: TOP,
      spawnDepth: 3,
    });
  });

  it("fills its transcript from its brief, its text and its steps, and ends with its status and end time", async () => {
    const { store, rows, deps, settle } = world();
    const sink = recordHarnessSubagentSession(
      { parentSessionKey: PARENT, harness: "claude", childSessionId: "task-1" },
      deps,
    );
    sink?.message("Read src/parser.ts and list the bugs.");
    sink?.event({ type: "tool_call", text: "Read", title: "Read", status: "pending", kind: "read", toolCallId: "t1" });
    sink?.event({
      type: "tool_call",
      text: "Read",
      title: "Read",
      status: "completed",
      kind: "read",
      toolCallId: "t1",
      output: "…",
    });
    sink?.event({ type: "text_delta", text: "Two bugs.", stream: "output" });
    sink?.status("done");
    await settle();
    await settle();

    expect(rows[0]).toMatchObject({
      role: "user",
      content: "Read src/parser.ts and list the bugs.",
      provenance: { kind: "inter_session", sourceSessionKey: PARENT, sourceTool: "harness-subagent" },
    });
    expect(rows.map((row) => row.role)).toEqual(["user", "assistant", "toolResult", "assistant"]);
    expect(rows.at(-1)).toMatchObject({ content: [{ type: "text", text: "Two bugs." }] });
    const key = harnessSubagentSessionKey(PARENT, "task-1") as string;
    expect(store.get(key)).toMatchObject({ status: "done", endedAt: expect.any(Number) });
    expect(deps.announce).toHaveBeenCalledWith("/child.jsonl", key);
  });

  it("runs again when its parent sends it more after it went idle, and says a failure in its own words", async () => {
    const { store, rows, deps, settle } = world();
    const sink = recordHarnessSubagentSession(
      { parentSessionKey: PARENT, harness: "codex", childSessionId: "t-9" },
      deps,
    );
    sink?.event({ type: "text_delta", text: "First.", stream: "output" });
    sink?.status("done");
    sink?.status("running");
    sink?.event({ type: "text_delta", text: "Second.", stream: "output" });
    sink?.status("failed", "The model stream dropped.");
    await settle();
    await settle();

    const texts = rows.map((row) => JSON.stringify(row.content));
    expect(texts.some((text) => text.includes("First."))).toBe(true);
    expect(texts.some((text) => text.includes("Second.") && text.includes("The model stream dropped."))).toBe(true);
    expect(store.get(harnessSubagentSessionKey(PARENT, "t-9") as string)).toMatchObject({ status: "failed" });
  });

  it("masks its title, brief and steps of every stored secret and its parent session's own credentials", async () => {
    const STORED = "plainStoredSecretNoShape0123456789"; // secret-scan-ok: a fixture, stored nowhere
    const { store, rows, calls, deps, settle } = world();
    const sink = recordHarnessSubagentSession(
      { parentSessionKey: PARENT, harness: "claude", childSessionId: "task-1", title: `Use ${STORED}` },
      { ...deps, secretValues: async (parent) => (parent === PARENT ? [STORED] : []) },
    );
    sink?.message(`Log in with ${STORED} and list the tables.`);
    sink?.event({
      type: "tool_call",
      text: "Run (completed)",
      title: `psql -W ${STORED}`,
      status: "completed",
      kind: "execute",
      toolCallId: "t1",
      input: `{"command":"psql -W ${STORED}"}`,
      output: `password: ${STORED}`,
    });
    sink?.status("done");
    await settle();
    await settle();

    expect(JSON.stringify(rows)).not.toContain(STORED);
    expect(JSON.stringify(calls)).not.toContain(STORED);
    expect(JSON.stringify([...store.values()])).not.toContain(STORED);
    expect(rows[0]).toMatchObject({ role: "user", content: "Log in with [masked] and list the tables." });
  });

  it("is none when its parent chat has no row", () => {
    const { deps } = world();
    expect(
      recordHarnessSubagentSession(
        { parentSessionKey: PARENT, harness: "claude", childSessionId: "x" },
        { ...deps, readParent: () => null },
      ),
    ).toBeUndefined();
  });
});

describe("a send to a harness subagent's session", () => {
  it("is refused in words naming its harness and its main chat; any other session is not", () => {
    expect(harnessSubagentSendRefusal({ harnessSubagent: { harness: "claude", parentSessionKey: PARENT } })).toBe(
      `Claude Code doesn't let you chat with its subagents directly. To change what this one is doing, message the main chat (${PARENT}).`,
    );
    expect(harnessSubagentSendRefusal({})).toBeUndefined();
    expect(harnessSubagentSendRefusal(undefined)).toBeUndefined();
  });

  it("has one key for one child of one chat, and another for the same child id under another chat", () => {
    expect(harnessSubagentSessionKey(PARENT, "task-1")).toBe(harnessSubagentSessionKey(PARENT, "task-1"));
    expect(harnessSubagentSessionKey(PARENT, "task-1")).not.toBe(
      harnessSubagentSessionKey("agent:claude:acp:other", "task-1"),
    );
    expect(harnessSubagentSessionKey("not-a-key", "task-1")).toBeUndefined();
  });
});
