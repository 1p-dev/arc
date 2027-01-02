import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { projectForPeer } from "../a2a/projection/public.js";
import { holdHarnessSessionSecret } from "../acp/harness-client/session-secrets.js";
import { curatedRowsForProvider } from "../catalog/curated-models.js";
import { SessionStore } from "../config/sessions.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { HarnessTurnUsage } from "../sessions/harness-turn-usage.js";
import { createAcpTurnTranscriptWriter } from "./acp-turn-writer.js";

/**
 * A harness turn's rows on disk are masked of every stored secret and the session's own credentials, read when the
 * turn starts (security review of lane J, H1): its steps, and a message another session sent it, such as a peer's in a
 * turn the harness started on its own. The operator's own words are written as they typed them.
 */

const STORED = "plainStoredSecretNoShape0123456789"; // secret-scan-ok: a fixture, stored nowhere
const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function writeTurn(userText: string, inter: boolean): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-turn-writer-"));
  dirs.push(dir);
  const writer = createAcpTurnTranscriptWriter({
    runId: "run-1",
    live: false,
    sessionId: "s1",
    sessionKey: "agent:claude:acp:w1",
    sessionEntry: { sessionId: "s1", updatedAt: 1 },
    storePath: path.join(dir, "sessions.json"),
    sessionAgentId: "claude",
    sessionCwd: dir,
    userText,
    ...(inter ? { inputProvenance: { kind: "inter_session" as const, sourceTool: "harness-peer" } } : {}),
    secretValues: async () => [STORED],
  });
  await writer.start();
  writer.onEvent({
    type: "tool_call",
    text: "Run (completed)",
    title: `cat "$P1_KEY_FILE_DB"; echo ${STORED}`,
    kind: "execute",
    status: "completed",
    toolCallId: "t1",
    input: `{"command":"echo ${STORED}"}`,
    output: STORED,
  });
  await writer.settle({ interrupted: false });
  const files = (await fs.readdir(dir, { recursive: true })).filter((name) => String(name).endsWith(".jsonl"));
  const texts = await Promise.all(files.map((name) => fs.readFile(path.join(dir, String(name)), "utf8")));
  return texts.join("\n");
}

describe("a harness turn's rows on disk", () => {
  it("mask a step's title, input and output, and a message from another session, of the stored values", async () => {
    const written = await writeTurn(`Use ${STORED} for the database.`, true);
    expect(written).toContain("[masked]");
    expect(written).toContain("for the database.");
    expect(written).not.toContain(STORED);
  });

  it("keep the operator's own words as they typed them", async () => {
    const written = await writeTurn(`Use ${STORED} for the database.`, false);
    expect(written).toContain(`Use ${STORED} for the database.`);
    expect(written.split(STORED)).toHaveLength(2);
  });
});

/**
 * A harness turn's usage is written on its last reply row, from the endpoint's calls since the turn took the session
 * (`acp-turn-endpoint-usage.ts`), or since the time a turn written after it ended names.
 */
describe("a harness turn's usage on disk", () => {
  const spent: HarnessTurnUsage = { calls: 3, input: 500, output: 70, cacheRead: 9_000, cacheWrite: 0, costUsd: 0.02 };

  async function writeUsageTurn(opts: {
    usage: HarnessTurnUsage | undefined;
    startedAt?: number;
    asked?: Array<{ sessionKey: string; sinceMs: number }>;
    /** What the harness reported in its prompt's answer, on the turn's `done`. */
    reported?: HarnessTurnUsage;
  }): Promise<Array<Record<string, unknown>>> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-turn-writer-usage-"));
    dirs.push(dir);
    const writer = createAcpTurnTranscriptWriter({
      runId: "run-1",
      live: false,
      sessionId: "s1",
      sessionKey: "agent:claude:acp:w1",
      sessionEntry: { sessionId: "s1", updatedAt: 1 },
      storePath: path.join(dir, "sessions.json"),
      sessionAgentId: "claude",
      sessionCwd: dir,
      userText: "fix it",
      secretValues: async () => [],
      ...(opts.startedAt !== undefined ? { startedAt: opts.startedAt } : {}),
      turnUsage: (since) => {
        opts.asked?.push(since);
        return opts.usage;
      },
    });
    await writer.start();
    writer.onEvent({ type: "text_delta", text: "Looking.", stream: "output" });
    writer.onEvent({
      type: "tool_call",
      text: "Run (completed)",
      title: "Run tests",
      kind: "execute",
      status: "completed",
      toolCallId: "t1",
    });
    writer.onEvent({ type: "text_delta", text: "All green.", stream: "output" });
    writer.onEvent({ type: "done", stopReason: "end_turn", ...(opts.reported ? { usage: opts.reported } : {}) });
    await writer.settle({ interrupted: false });
    const files = (await fs.readdir(dir, { recursive: true })).filter((name) => String(name).endsWith(".jsonl"));
    const lines = (await Promise.all(files.map((name) => fs.readFile(path.join(dir, String(name)), "utf8"))))
      .join("\n")
      .split("\n")
      .filter(Boolean);
    return lines
      .map((line) => JSON.parse(line) as { type?: string; message?: Record<string, unknown> })
      .filter((entry) => entry.type === "message" && entry.message?.role === "assistant")
      .map((entry) => entry.message as Record<string, unknown>);
  }

  it("is on the turn's last reply row, in a field of its own", async () => {
    const rows = await writeUsageTurn({ usage: spent });
    expect(rows).toHaveLength(3);
    expect(rows[2]).toMatchObject({
      content: [{ type: "text", text: "All green." }],
      harnessTurnUsage: spent,
    });
    expect(rows[0]).not.toHaveProperty("harnessTurnUsage");
    expect(rows[1]).not.toHaveProperty("harnessTurnUsage");
    // What the gateway bills and reads as a prompt is each row's own usage, which stays none.
    for (const row of rows) {
      expect(row).toMatchObject({ usage: { input: 0, output: 0, totalTokens: 0, calls: 0 } });
    }
  });

  it("is on no row for a turn the endpoint recorded no call for", async () => {
    const rows = await writeUsageTurn({ usage: undefined });
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect(row).not.toHaveProperty("harnessTurnUsage");
    }
  });

  // Antigravity CLI's own report (`acp/harness-client/turn.ts`): its calls never reach the endpoint's log.
  const reported: HarnessTurnUsage = { calls: 1, input: 10_146, output: 33, cacheRead: 0, cacheWrite: 0, costUsd: 0 };

  it("is the harness's own report on its `done` when the endpoint recorded no call", async () => {
    const rows = await writeUsageTurn({ usage: undefined, reported });
    expect(rows[2]).toMatchObject({ harnessTurnUsage: reported });
    expect(rows.filter((row) => "harnessTurnUsage" in row)).toHaveLength(1);
    for (const row of rows) {
      expect(row).toMatchObject({ usage: { input: 0, output: 0, totalTokens: 0, calls: 0 } });
    }
  });

  it("is the endpoint's calls alone when both are there, never the two added", async () => {
    const rows = await writeUsageTurn({ usage: spent, reported });
    expect(rows[2]?.harnessTurnUsage).toEqual(spent);
    expect(rows.filter((row) => "harnessTurnUsage" in row)).toHaveLength(1);
  });

  it("reads the calls of this session since the turn took it, or since the time a late-written turn names", async () => {
    const before = Date.now();
    const prompted: Array<{ sessionKey: string; sinceMs: number }> = [];
    await writeUsageTurn({ usage: spent, asked: prompted });
    expect(prompted).toHaveLength(1);
    expect(prompted[0]?.sessionKey).toBe("agent:claude:acp:w1");
    expect(prompted[0]?.sinceMs).toBeGreaterThanOrEqual(before);

    const own: Array<{ sessionKey: string; sinceMs: number }> = [];
    await writeUsageTurn({ usage: spent, startedAt: 1_234, asked: own });
    expect(own).toEqual([{ sessionKey: "agent:claude:acp:w1", sinceMs: 1_234 }]);
  });
});

/**
 * A message steered into a running harness turn (`AcpRunTurnInput.onSteered`) is written in place: after what the turn
 * said before it, as its own row, and as its own message, never stamped with the turn's client id, provenance or
 * team-chat record.
 */
describe("a message steered into a running turn, on disk", () => {
  const turnTeamChat = {
    record: {
      threadId: "thread-turn",
      fromAgentId: "lead",
      fromSessionKey: "agent:lead:main",
      toAgentId: "claude",
      deliveryMode: "wake" as const,
      direction: "incoming" as const,
    },
    runId: "run-1",
  };
  const steeredTeamChat = {
    threadId: "thread-steered",
    fromAgentId: "peer",
    fromSessionKey: "agent:peer:main",
    toAgentId: "claude",
    deliveryMode: "wake",
    direction: "incoming",
  };

  async function writeSteeredTurn(): Promise<Array<Record<string, unknown>>> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-turn-writer-steer-"));
    dirs.push(dir);
    const writer = createAcpTurnTranscriptWriter({
      runId: "run-1",
      live: false,
      sessionId: "s1",
      sessionKey: "agent:claude:acp:w1",
      sessionEntry: { sessionId: "s1", updatedAt: 1 },
      storePath: path.join(dir, "sessions.json"),
      sessionAgentId: "claude",
      sessionCwd: dir,
      userText: "Do the work.",
      clientMessageId: "turn-cmid",
      inputProvenance: { kind: "inter_session", sourceTool: "teammate", sourceSessionKey: "agent:lead:main" },
      teamChat: turnTeamChat,
      secretValues: async () => [STORED],
      turnUsage: () => undefined,
    });
    await writer.start();
    writer.onEvent({ type: "text_delta", text: "Before.", stream: "output" });
    await writer.writeSteered({
      role: "user",
      content: `Also this, with ${STORED}.`,
      timestamp: Date.now(),
      clientMessageId: "steered-cmid",
      provenance: { kind: "inter_session", sourceTool: "teammate", sourceSessionKey: "agent:peer:main" },
      teamChat: steeredTeamChat,
    });
    writer.onEvent({ type: "text_delta", text: "Middle.", stream: "output" });
    await writer.writeSteered({ role: "user", content: "And plainly this.", timestamp: Date.now() });
    writer.onEvent({ type: "text_delta", text: "After.", stream: "output" });
    await writer.settle({ interrupted: false });
    const files = (await fs.readdir(dir, { recursive: true })).filter((name) => String(name).endsWith(".jsonl"));
    const lines = (await Promise.all(files.map((name) => fs.readFile(path.join(dir, String(name)), "utf8"))))
      .join("\n")
      .split("\n")
      .filter(Boolean);
    return lines
      .map((line) => JSON.parse(line) as { type?: string; message?: Record<string, unknown> })
      .filter((entry) => entry.type === "message")
      .map((entry) => entry.message as Record<string, unknown>);
  }

  function textOf(row: Record<string, unknown> | undefined): string {
    if (typeof row?.content === "string") {
      return row.content;
    }
    return ((row?.content ?? []) as Array<{ type?: string; text?: string }>)
      .filter((block) => block.type === "text")
      .map((block) => block.text ?? "")
      .join("");
  }

  it("is written after the turn's text so far, which is flushed as its own row first", async () => {
    const rows = await writeSteeredTurn();
    expect(rows.map((row) => `${String(row.role)}: ${textOf(row)}`)).toEqual([
      "user: Do the work.",
      "assistant: Before.",
      "user: Also this, with [masked].",
      "assistant: Middle.",
      "user: And plainly this.",
      "assistant: After.",
    ]);
  });

  it("keeps its own client id, provenance and team-chat record, and is never stamped with the turn's", async () => {
    const rows = await writeSteeredTurn();
    const [turnUser, , steered, , plain] = rows;
    // The turn's own message carries the turn's stamps, so the guard would have had them to give.
    expect(turnUser).toMatchObject({
      clientMessageId: "turn-cmid",
      provenance: { kind: "inter_session", sourceSessionKey: "agent:lead:main" },
      teamChat: { threadId: "thread-turn" },
    });
    expect(steered).toMatchObject({
      clientMessageId: "steered-cmid",
      provenance: { kind: "inter_session", sourceSessionKey: "agent:peer:main" },
      teamChat: { threadId: "thread-steered", fromAgentId: "peer" },
    });
    expect(plain).not.toHaveProperty("clientMessageId");
    expect(plain).not.toHaveProperty("provenance");
    expect(plain).not.toHaveProperty("teamChat");
  });

  it("carries the running turn's number, never the next one, as a message steered into an embedded run does", async () => {
    const rows = await writeSteeredTurn();
    const [turnUser, , steered, , plain] = rows;
    expect(turnUser?.playerOneTurn).toEqual(expect.any(Number));
    expect(steered?.playerOneTurn).toBe(turnUser?.playerOneTurn);
    expect(plain?.playerOneTurn).toBe(turnUser?.playerOneTurn);
  });

  it("synchronously scrubs a mid-turn run_notice callback URL from ACP tool output and subsequent shell input", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-turn-writer-rn-"));
    dirs.push(dir);
    const sessionKey = "agent:claude:acp:mid-turn-rn";
    const syntheticSlug = "rn_MidTurnSynth0123456789a"; // secret-scan-ok: synthetic fixture
    const syntheticUrl = `https://arc.example.com/webhooks/${syntheticSlug}`;
    const writer = createAcpTurnTranscriptWriter({
      runId: "run-rn-mid",
      live: false,
      sessionId: "s-rn",
      sessionKey,
      sessionEntry: { sessionId: "s-rn", updatedAt: 1 },
      storePath: path.join(dir, "sessions.json"),
      sessionAgentId: "claude",
      sessionCwd: dir,
      userText: "Run checks with run_notice.",
      secretValues: async () => [],
    });
    await writer.start();

    // Simulate run_notice minting a callback URL mid-turn via MCP before the ACP tool_call completes.
    const releaseUrl = holdHarnessSessionSecret(sessionKey, syntheticUrl, { expiresAt: Date.now() + 60_000 });
    const releaseSlug = holdHarnessSessionSecret(sessionKey, syntheticSlug, { expiresAt: Date.now() + 60_000 });
    try {
      writer.onEvent({
        type: "tool_call",
        text: "run_notice (completed)",
        title: "Call run_notice",
        kind: "other",
        status: "completed",
        toolCallId: "t-rn",
        output: JSON.stringify({ status: "ok", url: syntheticUrl, expiresAt: "2026-11-30T14:00:00.000Z" }),
      });
      writer.onEvent({
        type: "tool_call",
        text: "Run checks (completed)",
        title: "Run checks",
        kind: "execute",
        status: "completed",
        toolCallId: "t-exec",
        input: JSON.stringify({ command: `RUN_ON_NOTIFY_URL=${syntheticUrl} bash scripts/runners/run-on.sh` }),
        output: "ok",
      });
      await writer.settle({ interrupted: false });
    } finally {
      releaseUrl();
      releaseSlug();
    }

    const transcript = await fs.readFile(path.join(dir, "s-rn.jsonl"), "utf8");
    expect(transcript).not.toContain(syntheticSlug);
    expect(transcript).not.toContain(syntheticUrl);
    expect(transcript).toContain("2026-11-30T14:00:00.000Z");
  });
});

/** A routing rule's model the chat did not start on is told once, before the chat's first reply. */
describe("the line about a routing rule's model that isn't used, on disk", () => {
  const KEY = "agent:claude:acp:w1";
  const [own, ruled] = curatedRowsForProvider("anthropic");
  const ignoredRuleModel = {
    harness: "claude" as const,
    model: `anthropic/${ruled.id}`,
    agentModel: `anthropic/${own.id}`,
  };

  async function startChat(row: Partial<SessionEntry> = {}) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-turn-writer-rule-"));
    dirs.push(dir);
    const storePath = path.join(dir, "sessions.json");
    await SessionStore.replace(storePath, KEY, { sessionId: "s1", updatedAt: 1, ignoredRuleModel, ...row });
    const turn = async (runId: string, model = own.id) => {
      const writer = createAcpTurnTranscriptWriter({
        runId,
        live: false,
        sessionId: "s1",
        sessionKey: KEY,
        sessionEntry: SessionStore.get(storePath, KEY),
        storePath,
        sessionAgentId: "claude",
        sessionCwd: dir,
        userText: "Hello.",
        clientMessageId: `${runId}-cmid`,
        secretValues: async () => [],
        turnUsage: () => undefined,
        turnModel: async () => ({ provider: "anthropic", model }),
      });
      await writer.start();
      writer.onEvent({ type: "text_delta", text: "Hi.", stream: "output" });
      await writer.settle({ interrupted: false });
      return writer.finalText();
    };
    const rows = async () => {
      const files = (await fs.readdir(dir, { recursive: true })).filter((name) => String(name).endsWith(".jsonl"));
      return (await Promise.all(files.map((name) => fs.readFile(path.join(dir, String(name)), "utf8"))))
        .join("\n")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { type?: string; message?: Record<string, unknown> })
        .filter((entry) => entry.type === "message")
        .map((entry) => entry.message as Record<string, unknown>);
    };
    const lines = async () =>
      (await rows()).filter((row) => (row.playerOneSystem as { type?: string } | undefined)?.type === "harness-model");
    return { storePath, turn, rows, lines };
  }

  it("stands between the first message and its reply, once, and leaves the row", async () => {
    const chat = await startChat();
    await chat.turn("run-1");
    await chat.turn("run-2");
    const rows = await chat.rows();
    expect(rows.map((row) => (row.playerOneSystem ? "line" : row.role))).toEqual([
      "user",
      "line",
      "assistant",
      "user",
      "assistant",
    ]);
    expect(rows[1]?.content).toContain(`Claude Code is answering with ${own.name}, this agent's own model.`);
    expect(rows[1]?.content).toContain(`A routing rule names ${ruled.name}`);
    // It is Arc's line, never the person's message.
    expect(rows[1]).not.toHaveProperty("clientMessageId");
    expect(SessionStore.get(chat.storePath, KEY)?.ignoredRuleModel).toBeUndefined();
  });

  it("is no part of the reply a channel is sent, and never crosses to a peer", async () => {
    const chat = await startChat();
    expect(await chat.turn("run-1")).toBe("Hi.");
    const [line] = await chat.lines();
    expect(line).toBeDefined();
    expect(projectForPeer({ kind: "transcript_message", message: line } as never)).toBeNull();
    expect(projectForPeer({ kind: "system_entry", entryType: "harness-model" } as never)).toBeNull();
  });

  it("is not written when the rule's model answers, or when a model was picked for the chat", async () => {
    const same = await startChat();
    await same.turn("run-1", ruled.id);
    expect(await same.lines()).toEqual([]);

    const picked = await startChat({ acp: { agent: "claude", modelPinned: true } as SessionEntry["acp"] });
    await picked.turn("run-1");
    expect(await picked.lines()).toEqual([]);
  });
});

/** The harness kept its own default model: the chat keeps the line, whether the turn then answers or fails. */
describe("the line about a model the harness did not take, on disk", () => {
  const KEY = "agent:claude:acp:w1";
  const LINE = "Harness X doesn't offer Model A, this agent's default model; used its own default, Model B.";

  async function chat() {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-turn-writer-model-"));
    dirs.push(dir);
    const storePath = path.join(dir, "sessions.json");
    await SessionStore.replace(storePath, KEY, { sessionId: "s1", updatedAt: 1 });
    const turn = async (runId: string, opts: { line?: string; fails?: boolean } = {}) => {
      const writer = createAcpTurnTranscriptWriter({
        runId,
        live: false,
        sessionId: "s1",
        sessionKey: KEY,
        sessionEntry: SessionStore.get(storePath, KEY),
        storePath,
        sessionAgentId: "claude",
        sessionCwd: dir,
        userText: "Hello.",
        clientMessageId: `${runId}-cmid`,
        secretValues: async () => [],
        turnUsage: () => undefined,
      });
      await writer.start();
      writer.onEvent({ type: "status", text: opts.line ?? LINE, modelNotice: true });
      if (!opts.fails) {
        writer.onEvent({ type: "text_delta", text: "Hi.", stream: "output" });
      }
      await writer.settle({ interrupted: opts.fails === true, failed: opts.fails === true });
      return writer.finalText();
    };
    const rows = async () => {
      const files = (await fs.readdir(dir, { recursive: true })).filter((name) => String(name).endsWith(".jsonl"));
      const texts = await Promise.all(files.map((name) => fs.readFile(path.join(dir, String(name)), "utf8")));
      return texts
        .join("\n")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { type?: string; message?: Record<string, unknown> })
        .flatMap((entry) => (entry.type === "message" && entry.message ? [entry.message] : []));
    };
    const kinds = async () => (await rows()).map((row) => (row.playerOneSystem ? "line" : row.role));
    return { turn, rows, kinds };
  }

  it("stands before the reply, is Arc's own, and is not said again by a later turn", async () => {
    const { turn, rows, kinds } = await chat();
    expect(await turn("run-1")).toBe("Hi.");
    await turn("run-2");
    expect(await kinds()).toEqual(["user", "line", "assistant", "user", "assistant"]);
    const line = (await rows())[1];
    expect(line?.content).toContain(LINE);
    expect(line?.playerOneSystem).toMatchObject({ type: "harness-model", data: { source: "model-not-used" } });
    expect(line).not.toHaveProperty("clientMessageId");
  });

  it("is kept when the turn fails with no reply", async () => {
    const { turn, kinds } = await chat();
    await turn("run-1", { fails: true });
    expect(await kinds()).toEqual(["user", "line"]);
  });

  it("is written again when it says something else", async () => {
    const { turn, kinds } = await chat();
    await turn("run-1");
    await turn("run-2", { line: LINE.replace("Model B", "Model C") });
    expect(await kinds()).toEqual(["user", "line", "assistant", "user", "line", "assistant"]);
  });
});

describe("the rows of a system turn that waits for its machine seat, on disk", () => {
  const KEY = "agent:claude:acp:w1";
  const GRANT = "You now hold the lock.";

  async function waitingTurn(ends: { failed: boolean }, waiting: boolean) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-turn-writer-seat-"));
    dirs.push(dir);
    const storePath = path.join(dir, "sessions.json");
    await SessionStore.replace(storePath, KEY, { sessionId: "s1", updatedAt: 1 });
    const writer = createAcpTurnTranscriptWriter({
      runId: "run-1",
      live: false,
      sessionId: "s1",
      sessionKey: KEY,
      sessionEntry: SessionStore.get(storePath, KEY),
      storePath,
      sessionAgentId: "claude",
      sessionCwd: dir,
      userText: "",
      systemEntries: [
        { type: "lock", text: GRANT, data: { source: "lock", event: "granted" }, idempotencyKey: "lock:c1" },
      ],
      secretValues: async () => [],
      turnUsage: () => undefined,
    });
    await writer.start();
    writer.onEvent({
      type: "status",
      text: "waiting for a seat",
      ...(waiting ? { waitingForPlace: true as const } : {}),
    });
    await writer.settle({ interrupted: ends.failed, failed: ends.failed });
    const files = (await fs.readdir(dir, { recursive: true })).filter((name) => String(name).endsWith(".jsonl"));
    const texts = await Promise.all(files.map((name) => fs.readFile(path.join(dir, String(name)), "utf8")));
    return texts.join("\n");
  }

  it("is not written by the line that says the turn waits, and is not written at all once the turn is given up", async () => {
    expect(await waitingTurn({ failed: true }, true)).not.toContain(GRANT);
  });

  it("is written by any other status line, as it was before (the twin: only the wait flag differs)", async () => {
    expect(await waitingTurn({ failed: true }, false)).toContain(GRANT);
  });

  it("is written when the turn ends having run", async () => {
    expect(await waitingTurn({ failed: false }, true)).toContain(GRANT);
  });
});
