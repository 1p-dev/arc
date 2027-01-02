import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ANTIGRAVITY_HARNESS,
  CLAUDE_HARNESS,
  CODEX_HARNESS,
  COPILOT_HARNESS,
  type HarnessDefinition,
  KIMI_HARNESS,
  OPENCODE_HARNESS,
} from "../../canon/harnesses/index.js";
import { CLAUDE_SIGN_IN_REFUSED, CLAUDE_SIGN_IN_REFUSED_MESSAGE } from "../../gateway/claude-sign-in-refusal.js";
import { ProtocolRequestError } from "../../gateway/protocol-proxy-errors.js";
import {
  readProxyEndpointRefusal,
  recordProxyCall as recordGatewayProxyCall,
} from "../../gateway/protocol-proxy-shared.js";
import { closeUsageDb, getUsageDb, setUsageDbPathForTests } from "../../gateway/usage-db/database.js";
import { recordUsageEvent, type UsageEventInput } from "../../gateway/usage-db/store.js";
import { holdHarnessSessionKey, resetHarnessSessionKeysForTests } from "../../seat-keys/harness-session-registry.js";
import type { AcpRuntimeEvent, AcpSteerOutcome } from "../runtime/types.js";
import type { HarnessLiveSession, TurnSink } from "./live-session.js";

vi.mock("../../agents/harnesses/sign-in.js", () => ({
  harnessSignIn: () => undefined,
}));

const { runHarnessTurn } = await import("./turn.js");

/**
 * When a harness's model calls go through Arc's endpoint and every call in the turn fails (or the last call fails
 * after the turn's last output or tool step), an adapter that resolves `session/prompt` with `stopReason: "end_turn"`
 * must still be promoted to `ACP_TURN_FAILED` carrying the last upstream status and reason, rather than ending "done".
 */

const SESSION_KEY = "agent:kimi:acp:proxy-failure";
const KEY_ID = "ak_kimi_proxy_failure";

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
};

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeFakeSession(definition: HarnessDefinition, sessionKey = SESSION_KEY) {
  let sink: TurnSink | undefined;
  const requests: Array<{
    method: string;
    params: Record<string, unknown>;
    deferred: Deferred<unknown>;
  }> = [];
  const turnEnded = vi.fn();

  const session = {
    plan: {
      sessionKey,
      definition,
      cwd: "/tmp/scratch",
      additionalDirectories: [],
      mode: "persistent" as const,
      readOnly: false,
      mcpServers: [],
    },
    setSink(next: TurnSink | undefined) {
      sink = next;
    },
    request<T>(method: string, params: Record<string, unknown>): Promise<T> {
      const d = deferred<unknown>();
      requests.push({ method, params, deferred: d });
      return d.promise as Promise<T>;
    },
    notify: () => Promise.resolve(),
    turnEnded,
    markGone: vi.fn(),
    endProcesses: vi.fn(() => Promise.resolve()),
  };

  return {
    session: session as unknown as HarnessLiveSession,
    requests,
    turnEnded,
    emitUpdate: (update: unknown) => sink?.update(update),
    steerTurn: (text: string, withdrawn?: () => boolean): Promise<AcpSteerOutcome> =>
      sink?.steerPrompt ? sink.steerPrompt(text, withdrawn) : Promise.resolve("no-turn"),
    markSteered: () => sink?.onSteered?.(),
  };
}

async function collect(iter: AsyncIterable<AcpRuntimeEvent>): Promise<AcpRuntimeEvent[]> {
  const out: AcpRuntimeEvent[] = [];
  for await (const event of iter) {
    out.push(event);
  }
  return out;
}

let directory = "";

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "turn-proxy-failure-"));
  setUsageDbPathForTests(join(directory, "usage.db"));
  holdHarnessSessionKey({ keyId: KEY_ID, sessionKey: SESSION_KEY, harness: "kimi" });
});

afterEach(() => {
  readProxyEndpointRefusal(KEY_ID, 0, { clear: true });
  resetHarnessSessionKeysForTests();
  closeUsageDb();
  setUsageDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

function recordProxyCall(overrides: Partial<UsageEventInput> & { at: number }): void {
  const { at, ...rest } = overrides;
  recordUsageEvent({
    source: "proxy-call",
    subjectId: KEY_ID,
    model: "kimi/k3.1-pro",
    tokens: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, costUsd: 0.01 },
    now: at,
    ...rest,
  });
}

describe("runHarnessTurn endpoint proxy failure promotion", () => {
  it("promotes a turn where all proxy calls failed to ACP_TURN_FAILED with the last upstream status and reason", async () => {
    const fake = makeFakeSession(KIMI_HARNESS);
    const onFailure = vi.fn();
    let clock = 2_000_000;
    const eventsPromise = collect(
      runHarnessTurn({
        session: fake.session,
        prompt: [{ type: "text", text: "build the feature" }],
        onFailure,
        now: () => clock,
      }),
    );

    recordProxyCall({ at: clock + 100, outcome: "error", upstreamStatus: 502, errorReason: "upstream_5xx" });
    recordProxyCall({ at: clock + 200, outcome: "error", upstreamStatus: 429, errorReason: "rate_limit" });
    clock += 250;
    fake.requests[0]?.deferred.resolve({ stopReason: "end_turn" });

    const events = await eventsPromise;
    const last = events.at(-1);
    expect(last).toMatchObject({ type: "error", code: "ACP_TURN_FAILED" });
    if (last?.type === "error") {
      expect(last.message).toContain("429");
      expect(last.message).toContain("rate_limit");
      expect(last.message).toContain("kimi/k3.1-pro");
    }
    expect(events.some((event) => event.type === "done")).toBe(false);
    expect(onFailure).toHaveBeenCalledTimes(1);
    expect(fake.turnEnded).toHaveBeenCalledWith("failed");
  });

  it("promotes a turn where all proxy calls failed even when upstream status and reason are absent", async () => {
    const fake = makeFakeSession(KIMI_HARNESS);
    const clock = 2_100_000;
    const eventsPromise = collect(
      runHarnessTurn({
        session: fake.session,
        prompt: [{ type: "text", text: "continue" }],
        now: () => clock,
      }),
    );

    recordProxyCall({ at: clock + 50, outcome: "error" });
    fake.requests[0]?.deferred.resolve({ stopReason: "end_turn" });

    const events = await eventsPromise;
    expect(events.at(-1)).toMatchObject({ type: "error", code: "ACP_TURN_FAILED" });
    expect(fake.turnEnded).toHaveBeenCalledWith("failed");
  });

  it("promotes a turn that produced output and tool steps when the last proxy call failed afterward", async () => {
    const fake = makeFakeSession(KIMI_HARNESS);
    const onFailure = vi.fn();
    let clock = 2_200_000;
    const eventsPromise = collect(
      runHarnessTurn({
        session: fake.session,
        prompt: [{ type: "text", text: "implement and build" }],
        onFailure,
        now: () => clock,
      }),
    );

    recordProxyCall({ at: clock + 100, outcome: "ok" });
    clock += 120;
    fake.emitUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Proceeding to the build." },
    });
    clock += 30;
    fake.emitUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "tc-1",
      title: "Run build",
      kind: "execute",
      status: "completed",
    });
    recordProxyCall({ at: clock + 100, outcome: "error", upstreamStatus: 502, errorReason: "upstream_5xx" });
    clock += 150;
    fake.requests[0]?.deferred.resolve({ stopReason: "end_turn" });

    const events = await eventsPromise;
    const last = events.at(-1);
    expect(last).toMatchObject({ type: "error", code: "ACP_TURN_FAILED" });
    if (last?.type === "error") {
      expect(last.message).toContain("502");
      expect(last.message).toContain("upstream_5xx");
    }
    expect(events.some((event) => event.type === "done")).toBe(false);
    expect(onFailure).toHaveBeenCalledTimes(1);
    expect(fake.turnEnded).toHaveBeenCalledWith("failed");
  });

  it("keeps done when some proxy calls failed but the last call succeeded", async () => {
    const fake = makeFakeSession(KIMI_HARNESS);
    let clock = 2_300_000;
    const eventsPromise = collect(
      runHarnessTurn({
        session: fake.session,
        prompt: [{ type: "text", text: "retry until ok" }],
        now: () => clock,
      }),
    );

    recordProxyCall({ at: clock + 50, outcome: "error", upstreamStatus: 502, errorReason: "upstream_5xx" });
    recordProxyCall({ at: clock + 100, outcome: "ok" });
    clock += 120;
    fake.emitUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Recovered and finished." },
    });
    fake.requests[0]?.deferred.resolve({ stopReason: "end_turn" });

    const events = await eventsPromise;
    expect(events.at(-1)).toMatchObject({ type: "done", stopReason: "end_turn" });
    expect(fake.turnEnded).toHaveBeenCalledWith("done");
  });

  it("keeps done when an earlier failed call happened before the turn's last output and another call succeeded", async () => {
    const fake = makeFakeSession(KIMI_HARNESS);
    let clock = 2_350_000;
    const eventsPromise = collect(
      runHarnessTurn({
        session: fake.session,
        prompt: [{ type: "text", text: "work" }],
        now: () => clock,
      }),
    );

    recordProxyCall({ at: clock + 50, outcome: "ok" });
    recordProxyCall({ at: clock + 80, outcome: "error", upstreamStatus: 502, errorReason: "upstream_5xx" });
    clock += 200;
    fake.emitUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Finished from the completed response." },
    });
    fake.requests[0]?.deferred.resolve({ stopReason: "end_turn" });

    const events = await eventsPromise;
    expect(events.at(-1)).toMatchObject({ type: "done", stopReason: "end_turn" });
    expect(fake.turnEnded).toHaveBeenCalledWith("done");
  });

  it("keeps done when there are no proxy calls in the turn (ignoring failures before turn start)", async () => {
    const clock = 2_400_000;
    recordProxyCall({ at: clock - 500, outcome: "error", upstreamStatus: 502, errorReason: "upstream_5xx" });

    const fake = makeFakeSession(KIMI_HARNESS);
    const eventsPromise = collect(
      runHarnessTurn({
        session: fake.session,
        prompt: [{ type: "text", text: "no model call needed" }],
        now: () => clock,
      }),
    );
    fake.requests[0]?.deferred.resolve({ stopReason: "end_turn" });

    const events = await eventsPromise;
    expect(events.at(-1)).toMatchObject({ type: "done", stopReason: "end_turn" });
    expect(fake.turnEnded).toHaveBeenCalledWith("done");
  });

  it("keeps a cancelled turn cancelled even when every proxy call in the turn failed", async () => {
    const clock = 2_500_000;
    const fakeByReason = makeFakeSession(KIMI_HARNESS);
    const byReasonPromise = collect(
      runHarnessTurn({
        session: fakeByReason.session,
        prompt: [{ type: "text", text: "cancelled by adapter" }],
        now: () => clock,
      }),
    );
    recordProxyCall({ at: clock + 50, outcome: "error", upstreamStatus: 502, errorReason: "upstream_5xx" });
    fakeByReason.requests[0]?.deferred.resolve({ stopReason: "cancelled" });

    const byReasonEvents = await byReasonPromise;
    expect(byReasonEvents.at(-1)).toEqual({ type: "done", stopReason: "cancelled" });
    expect(fakeByReason.turnEnded).toHaveBeenCalledWith("done");

    const ac = new AbortController();
    const fakeByAbort = makeFakeSession(KIMI_HARNESS);
    const byAbortPromise = collect(
      runHarnessTurn({
        session: fakeByAbort.session,
        prompt: [{ type: "text", text: "aborted by signal" }],
        signal: ac.signal,
        now: () => clock + 1_000,
      }),
    );
    recordProxyCall({ at: clock + 1_050, outcome: "error", upstreamStatus: 502, errorReason: "upstream_5xx" });
    ac.abort();
    fakeByAbort.requests[0]?.deferred.resolve({ stopReason: "end_turn" });

    const byAbortEvents = await byAbortPromise;
    expect(byAbortEvents.at(-1)).toEqual({ type: "done", stopReason: "end_turn" });
    expect(byAbortEvents.some((event) => event.type === "error")).toBe(false);
    expect(fakeByAbort.turnEnded).toHaveBeenCalledWith("killed");
  });

  it("returns without events or sending session/prompt when the signal is already aborted", async () => {
    const ac = new AbortController();
    ac.abort();
    const fake = makeFakeSession(KIMI_HARNESS);
    const events = await collect(
      runHarnessTurn({
        session: fake.session,
        prompt: [{ type: "text", text: "already cancelled" }],
        signal: ac.signal,
      }),
    );
    expect(events).toEqual([]);
    expect(fake.requests).toHaveLength(0);
    expect(fake.turnEnded).not.toHaveBeenCalled();
  });
});

describe("a turn Anthropic refused on a Claude sign-in", () => {
  const START = 3_000_000;
  const refused = { outcome: "error", upstreamStatus: 400, errorReason: CLAUDE_SIGN_IN_REFUSED } as const;
  const answer = { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done." } };

  function begin(definition: HarnessDefinition) {
    const fake = makeFakeSession(definition);
    const clock = { now: START };
    const events = collect(
      runHarnessTurn({ session: fake.session, prompt: [{ type: "text", text: "hi" }], now: () => clock.now }),
    );
    return { fake, clock, events };
  }

  it.each([
    ["OpenCode", OPENCODE_HARNESS],
    ["Codex", CODEX_HARNESS],
    ["Kimi Code", KIMI_HARNESS],
    ["GitHub Copilot CLI", COPILOT_HARNESS],
  ])("says so once on %s, whether the harness reports an error or ends its turn", async (_name, definition) => {
    for (const reportsError of [true, false]) {
      const { fake, clock, events } = begin(definition);
      recordProxyCall({ at: START + 50, outcome: "ok" });
      recordProxyCall({ at: START + 100, ...refused });
      clock.now = START + 150;
      if (reportsError) {
        fake.requests[0]?.deferred.reject(new Error("Upstream inference failed."));
      } else {
        fake.requests[0]?.deferred.resolve({ stopReason: "end_turn" });
      }
      expect(await events).toEqual([
        { type: "error", code: "ACP_TURN_FAILED", message: CLAUDE_SIGN_IN_REFUSED_MESSAGE },
      ]);
    }
  });

  it("keeps the harness's own error when a call was served after the refused one", async () => {
    const { fake, clock, events } = begin(OPENCODE_HARNESS);
    recordProxyCall({ at: START + 50, ...refused });
    recordProxyCall({ at: START + 100, outcome: "ok" });
    clock.now = START + 150;
    fake.requests[0]?.deferred.reject(new Error("The working folder is gone."));
    expect((await events).at(-1)).toMatchObject({ type: "error", message: "The working folder is gone." });
  });

  it("says nothing when an earlier call was refused and the turn was answered", async () => {
    const { fake, clock, events } = begin(OPENCODE_HARNESS);
    recordProxyCall({ at: START + 50, ...refused });
    recordProxyCall({ at: START + 100, outcome: "ok" });
    clock.now = START + 150;
    fake.emitUpdate(answer);
    fake.requests[0]?.deferred.resolve({ stopReason: "end_turn" });
    const seen = await events;
    expect(seen.at(-1)).toMatchObject({ type: "done", stopReason: "end_turn" });
    expect(JSON.stringify(seen)).not.toContain("Anthropic refused");
  });

  it("says nothing when a side call is refused after the answer and the answer's call is recorded last", async () => {
    const { fake, clock, events } = begin(OPENCODE_HARNESS);
    clock.now = START + 50;
    fake.emitUpdate(answer);
    recordProxyCall({ at: START + 100, ...refused });
    recordProxyCall({ at: START + 150, outcome: "ok" });
    clock.now = START + 200;
    fake.requests[0]?.deferred.resolve({ stopReason: "end_turn" });
    expect((await events).at(-1)).toMatchObject({ type: "done", stopReason: "end_turn" });
  });

  it("keeps the harness's own error for any other failure, and for Claude Code", async () => {
    const other = begin(OPENCODE_HARNESS);
    recordProxyCall({ at: START + 50, outcome: "error", upstreamStatus: 400, errorReason: "bad_request" });
    other.fake.requests[0]?.deferred.reject(new Error("Upstream inference failed."));
    expect((await other.events).at(-1)).toMatchObject({ message: "Upstream inference failed." });

    const claude = begin(CLAUDE_HARNESS);
    recordProxyCall({ at: START + 100, ...refused });
    claude.fake.requests[0]?.deferred.reject(new Error("Upstream inference failed."));
    expect((await claude.events).at(-1)).toMatchObject({ message: "Upstream inference failed." });
  });
});

describe("endpoint refusal before a model is found", () => {
  const POOL_DELETED_SENTENCE = "This chat's account pool no longer exists, so nothing was sent. Start a new chat.";
  const RESOLVED_KIMI = {
    id: "kimi/k3.1-pro",
    model: { provider: "kimi", id: "k3.1-pro", baseUrl: "https://api.moonshot.ai" },
    apiKey: "fixture-key",
  } as unknown as Parameters<typeof recordGatewayProxyCall>[0]["resolved"];

  function recordPreModelRefusal(at: number, message = POOL_DELETED_SENTENCE): void {
    recordGatewayProxyCall({
      apiKey: { id: KEY_ID, name: "harness-seat" },
      resolved: undefined,
      outcome: "error",
      streaming: true,
      startedAt: at - 5,
      failure: { error: new ProtocolRequestError(404, message) },
      now: at,
    });
  }

  function recordGatewayOkCall(at: number): void {
    recordGatewayProxyCall({
      apiKey: { id: KEY_ID, name: "harness-seat" },
      resolved: RESOLVED_KIMI,
      outcome: "ok",
      streaming: true,
      startedAt: at - 5,
      now: at,
    });
  }

  function usageEventCount(): number {
    const row = getUsageDb().prepare("SELECT COUNT(*) AS n FROM usage_events").get() as { n: number };
    return row.n;
  }

  it("fails an empty Kimi Code turn with the endpoint refusal sentence, writes no usage_events row, and clears on turn end", async () => {
    const fake = makeFakeSession(KIMI_HARNESS);
    let clock = 4_000_000;
    const eventsPromise = collect(
      runHarnessTurn({
        session: fake.session,
        prompt: [{ type: "text", text: "hello" }],
        now: () => clock,
      }),
    );

    recordPreModelRefusal(clock + 50);
    expect(usageEventCount()).toBe(0);
    clock += 100;
    fake.requests[0]?.deferred.resolve({ stopReason: "end_turn" });

    const events = await eventsPromise;
    expect(events).toEqual([
      { type: "error", code: "ACP_TURN_FAILED", knownRefusal: true, message: POOL_DELETED_SENTENCE },
    ]);
    expect(fake.turnEnded).toHaveBeenCalledWith("failed");
    expect(readProxyEndpointRefusal(KEY_ID, 0)).toBeUndefined();
  });

  it("fails a Codex turn that echoes the refusal as answer text, writes no usage_events row, and clears on turn end", async () => {
    const fake = makeFakeSession(CODEX_HARNESS);
    let clock = 4_100_000;
    const eventsPromise = collect(
      runHarnessTurn({
        session: fake.session,
        prompt: [{ type: "text", text: "hello" }],
        now: () => clock,
      }),
    );

    recordPreModelRefusal(clock + 50);
    expect(usageEventCount()).toBe(0);
    clock += 100;
    fake.emitUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "unexpected status 404 Not Found: " },
    });
    clock += 10;
    fake.emitUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: POOL_DELETED_SENTENCE },
    });
    fake.requests[0]?.deferred.resolve({ stopReason: "end_turn" });

    const events = await eventsPromise;
    expect(events.at(-1)).toEqual({
      type: "error",
      code: "ACP_TURN_FAILED",
      knownRefusal: true,
      message: POOL_DELETED_SENTENCE,
    });
    expect(events.some((event) => event.type === "done")).toBe(false);
    expect(fake.turnEnded).toHaveBeenCalledWith("failed");
    expect(readProxyEndpointRefusal(KEY_ID, 0)).toBeUndefined();
  });

  it("fails Codex when the echoed refusal sentence arrives across chunks with standalone whitespace pieces", async () => {
    const fake = makeFakeSession(CODEX_HARNESS);
    let clock = 4_150_000;
    const eventsPromise = collect(
      runHarnessTurn({
        session: fake.session,
        prompt: [{ type: "text", text: "hello" }],
        now: () => clock,
      }),
    );

    recordPreModelRefusal(clock + 50);
    clock += 100;
    for (const chunk of [
      "unexpected status 404 Not Found: This chat's",
      " ",
      "account pool no longer exists, so nothing was sent.",
      " ",
      "Start a new chat.",
    ]) {
      fake.emitUpdate({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: chunk },
      });
    }
    fake.requests[0]?.deferred.resolve({ stopReason: "end_turn" });

    const events = await eventsPromise;
    expect(events.at(-1)).toEqual({
      type: "error",
      code: "ACP_TURN_FAILED",
      knownRefusal: true,
      message: POOL_DELETED_SENTENCE,
    });
    expect(events.some((event) => event.type === "done")).toBe(false);
    expect(fake.turnEnded).toHaveBeenCalledWith("failed");
  });

  it("fails Kimi Code when refused after a good call and a tool step while keeping earlier output visible", async () => {
    const fake = makeFakeSession(KIMI_HARNESS);
    let clock = 4_200_000;
    const eventsPromise = collect(
      runHarnessTurn({
        session: fake.session,
        prompt: [{ type: "text", text: "run two steps" }],
        now: () => clock,
      }),
    );

    recordProxyCall({ at: clock + 50, outcome: "ok" });
    clock += 100;
    fake.emitUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Step 1 complete." },
    });
    fake.emitUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "tc-step-1",
      title: "Read file",
      kind: "read",
      status: "completed",
    });
    recordPreModelRefusal(clock + 100);
    expect(usageEventCount()).toBe(1);
    clock += 150;
    fake.requests[0]?.deferred.resolve({ stopReason: "end_turn" });

    const events = await eventsPromise;
    expect(events.some((event) => event.type === "text_delta" && event.text === "Step 1 complete.")).toBe(true);
    expect(events.some((event) => event.type === "tool_call" && event.toolCallId === "tc-step-1")).toBe(true);
    expect(events.at(-1)).toEqual({
      type: "error",
      code: "ACP_TURN_FAILED",
      knownRefusal: true,
      message: POOL_DELETED_SENTENCE,
    });
    expect(fake.turnEnded).toHaveBeenCalledWith("failed");
  });

  it("fails Codex when refused after a good call while keeping earlier output visible", async () => {
    const fake = makeFakeSession(CODEX_HARNESS);
    let clock = 4_300_000;
    const eventsPromise = collect(
      runHarnessTurn({
        session: fake.session,
        prompt: [{ type: "text", text: "run two steps" }],
        now: () => clock,
      }),
    );

    recordProxyCall({ at: clock + 50, outcome: "ok" });
    clock += 100;
    fake.emitUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Step 1 complete." },
    });
    fake.emitUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "tc-step-1",
      title: "Read file",
      kind: "read",
      status: "completed",
    });
    recordPreModelRefusal(clock + 100);
    clock += 150;
    fake.emitUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: `unexpected status 404 Not Found: ${POOL_DELETED_SENTENCE}` },
    });
    fake.requests[0]?.deferred.resolve({ stopReason: "end_turn" });

    const events = await eventsPromise;
    expect(events.some((event) => event.type === "text_delta" && event.text === "Step 1 complete.")).toBe(true);
    expect(events.some((event) => event.type === "tool_call" && event.toolCallId === "tc-step-1")).toBe(true);
    expect(events.at(-1)).toEqual({
      type: "error",
      code: "ACP_TURN_FAILED",
      knownRefusal: true,
      message: POOL_DELETED_SENTENCE,
    });
    expect(fake.turnEnded).toHaveBeenCalledWith("failed");
  });

  it.each([
    ["Kimi Code", KIMI_HARNESS],
    ["Codex", CODEX_HARNESS],
  ])("keeps done on %s when a late refusal arrives after a finished answer", async (_name, definition) => {
    const fake = makeFakeSession(definition);
    let clock = 4_350_000;
    const eventsPromise = collect(
      runHarnessTurn({
        session: fake.session,
        prompt: [{ type: "text", text: "answer then side call" }],
        now: () => clock,
      }),
    );

    recordGatewayOkCall(clock + 50);
    clock += 100;
    fake.emitUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Finished answer." },
    });
    recordPreModelRefusal(clock + 100);
    clock += 150;
    fake.requests[0]?.deferred.resolve({ stopReason: "end_turn" });

    const events = await eventsPromise;
    expect(events.at(-1)).toEqual({ type: "done", stopReason: "end_turn" });
    expect(events.some((event) => event.type === "error")).toBe(false);
    expect(fake.turnEnded).toHaveBeenCalledWith("done");
    expect(readProxyEndpointRefusal(KEY_ID, 0)).toBeUndefined();
  });

  it.each([
    ["Kimi Code", KIMI_HARNESS],
    ["Codex", CODEX_HARNESS],
  ])("ends normally on %s when a call succeeds after an earlier refusal", async (_name, definition) => {
    const fake = makeFakeSession(definition);
    let clock = 4_400_000;
    const eventsPromise = collect(
      runHarnessTurn({
        session: fake.session,
        prompt: [{ type: "text", text: "retry after refusal" }],
        now: () => clock,
      }),
    );

    recordPreModelRefusal(clock + 50);
    recordGatewayOkCall(clock + 150);
    clock += 200;
    fake.emitUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Recovered answer." },
    });
    fake.requests[0]?.deferred.resolve({ stopReason: "end_turn" });

    const events = await eventsPromise;
    expect(events.at(-1)).toEqual({ type: "done", stopReason: "end_turn" });
    expect(events.some((event) => event.type === "error")).toBe(false);
    expect(fake.turnEnded).toHaveBeenCalledWith("done");
  });

  it("decides by call order when a refusal and a success happen in the same millisecond", async () => {
    // Success then refusal at the exact same millisecond: refusal was last, so the unanswered turn fails.
    const okThenRefusal = makeFakeSession(KIMI_HARNESS);
    const t1 = 4_450_000;
    const p1 = collect(
      runHarnessTurn({
        session: okThenRefusal.session,
        prompt: [{ type: "text", text: "same ms ok then refusal" }],
        now: () => t1,
      }),
    );
    recordGatewayOkCall(t1 + 50);
    recordPreModelRefusal(t1 + 50);
    okThenRefusal.requests[0]?.deferred.resolve({ stopReason: "end_turn" });

    const events1 = await p1;
    expect(events1.at(-1)).toEqual({
      type: "error",
      code: "ACP_TURN_FAILED",
      knownRefusal: true,
      message: POOL_DELETED_SENTENCE,
    });
    expect(okThenRefusal.turnEnded).toHaveBeenCalledWith("failed");

    // Refusal then success at the exact same millisecond: success cleared the refusal, so the turn stays done.
    const refusalThenOk = makeFakeSession(KIMI_HARNESS);
    const t2 = 4_460_000;
    const p2 = collect(
      runHarnessTurn({
        session: refusalThenOk.session,
        prompt: [{ type: "text", text: "same ms refusal then ok" }],
        now: () => t2,
      }),
    );
    recordPreModelRefusal(t2 + 50);
    recordGatewayOkCall(t2 + 50);
    refusalThenOk.requests[0]?.deferred.resolve({ stopReason: "end_turn" });

    const events2 = await p2;
    expect(events2.at(-1)).toEqual({ type: "done", stopReason: "end_turn" });
    expect(events2.some((event) => event.type === "error")).toBe(false);
    expect(refusalThenOk.turnEnded).toHaveBeenCalledWith("done");
  });

  it("redacts secrets and caps the length of a recorded endpoint refusal", async () => {
    const fake = makeFakeSession(KIMI_HARNESS);
    const clock = 4_480_000;
    const rawSecret = ["ek", "1234567890abcdef1234"].join("_");
    const longRefusal = `Refused with ${rawSecret} ${"x".repeat(600)}`;
    const eventsPromise = collect(
      runHarnessTurn({
        session: fake.session,
        prompt: [{ type: "text", text: "hello" }],
        now: () => clock,
      }),
    );

    recordPreModelRefusal(clock + 50, longRefusal);
    fake.requests[0]?.deferred.resolve({ stopReason: "end_turn" });

    const events = await eventsPromise;
    const last = events.at(-1);
    expect(last).toMatchObject({ type: "error", code: "ACP_TURN_FAILED", knownRefusal: true });
    if (last?.type === "error") {
      expect(last.message).not.toContain(rawSecret);
      expect(last.message.length).toBeLessThanOrEqual(500);
    }
  });

  it("fails Codex when the echoed refusal sentence changes under redaction and matches the first 200 redacted chars", async () => {
    const fake = makeFakeSession(CODEX_HARNESS);
    let clock = 4_485_000;
    const rawSecret = ["ek", "1234567890abcdef1234"].join("_");
    const rawRefusal = `Refused with ${rawSecret}: ${POOL_DELETED_SENTENCE} ${"z".repeat(250)}`;
    const eventsPromise = collect(
      runHarnessTurn({
        session: fake.session,
        prompt: [{ type: "text", text: "hello" }],
        now: () => clock,
      }),
    );

    recordPreModelRefusal(clock + 50, rawRefusal);
    clock += 100;
    fake.emitUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: `unexpected status 400 Bad Request: ${rawRefusal.slice(0, 240)}` },
    });
    fake.requests[0]?.deferred.resolve({ stopReason: "end_turn" });

    const events = await eventsPromise;
    const last = events.at(-1);
    expect(last).toMatchObject({ type: "error", code: "ACP_TURN_FAILED", knownRefusal: true });
    if (last?.type === "error") {
      expect(last.message).not.toContain(rawSecret);
      expect(last.message).toContain(POOL_DELETED_SENTENCE);
    }
    expect(fake.turnEnded).toHaveBeenCalledWith("failed");
  });

  it.each([
    ["Kimi Code", KIMI_HARNESS],
    ["Codex", CODEX_HARNESS],
  ])("keeps done on %s when a tool_call_update arrives after a finished answer", async (_name, definition) => {
    const fake = makeFakeSession(definition);
    let clock = 4_490_000;
    const eventsPromise = collect(
      runHarnessTurn({
        session: fake.session,
        prompt: [{ type: "text", text: "answer then late tool update" }],
        now: () => clock,
      }),
    );

    recordGatewayOkCall(clock + 50);
    clock += 100;
    fake.emitUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "tc-1",
      title: "Run check",
      kind: "execute",
      status: "in_progress",
    });
    fake.emitUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Finished answer." },
    });
    fake.emitUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-1",
      title: "Run check",
      kind: "execute",
      status: "completed",
    });
    recordPreModelRefusal(clock + 100);
    clock += 150;
    fake.requests[0]?.deferred.resolve({ stopReason: "end_turn" });

    const events = await eventsPromise;
    expect(events.at(-1)).toEqual({ type: "done", stopReason: "end_turn" });
    expect(events.some((event) => event.type === "error")).toBe(false);
    expect(fake.turnEnded).toHaveBeenCalledWith("done");
  });

  it("leaves a steered turn ending as today in both handoff orders and on _session/steering", async () => {
    // session-prompt steering, prompt 1 settles first, refusal arrives after steer.
    const fake1 = makeFakeSession(ANTIGRAVITY_HARNESS);
    const t1 = 4_492_000;
    const p1 = collect(
      runHarnessTurn({
        session: fake1.session,
        prompt: [{ type: "text", text: "first" }],
        now: () => t1,
      }),
    );
    const steer1 = fake1.steerTurn("follow up");
    fake1.requests[0]?.deferred.resolve({ stopReason: "end_turn" });
    expect(await steer1).toBe("injected");
    recordPreModelRefusal(t1 + 50);
    fake1.requests[1]?.deferred.resolve({ stopReason: "end_turn" });

    const events1 = await p1;
    expect(events1.at(-1)).toEqual({ type: "done", stopReason: "end_turn" });
    expect(events1.some((event) => event.type === "error")).toBe(false);
    expect(fake1.turnEnded).toHaveBeenCalledWith("done");

    // session-prompt steering, prompt 2 settles first, refusal arrived before steer.
    const fake2 = makeFakeSession(ANTIGRAVITY_HARNESS);
    const t2 = 4_494_000;
    const p2 = collect(
      runHarnessTurn({
        session: fake2.session,
        prompt: [{ type: "text", text: "first" }],
        now: () => t2,
      }),
    );
    recordPreModelRefusal(t2 + 50);
    const steer2 = fake2.steerTurn("follow up");
    fake2.requests[1]?.deferred.resolve({ stopReason: "end_turn" });
    expect(await steer2).toBe("injected");

    const events2 = await p2;
    expect(events2.at(-1)).toEqual({ type: "done", stopReason: "end_turn" });
    expect(events2.some((event) => event.type === "error")).toBe(false);
    expect(fake2.turnEnded).toHaveBeenCalledWith("done");

    // _session/steering (via markSteered): both refusal-before-steer and refusal-after-steer stay done.
    const fake3 = makeFakeSession(CODEX_HARNESS);
    const t3 = 4_496_000;
    const p3 = collect(
      runHarnessTurn({
        session: fake3.session,
        prompt: [{ type: "text", text: "steered codex" }],
        now: () => t3,
      }),
    );
    recordPreModelRefusal(t3 + 50);
    fake3.markSteered();
    fake3.requests[0]?.deferred.resolve({ stopReason: "end_turn" });
    const events3 = await p3;
    expect(events3.at(-1)).toEqual({ type: "done", stopReason: "end_turn" });
    expect(fake3.turnEnded).toHaveBeenCalledWith("done");

    const fake4 = makeFakeSession(KIMI_HARNESS);
    const t4 = 4_498_000;
    const p4 = collect(
      runHarnessTurn({
        session: fake4.session,
        prompt: [{ type: "text", text: "steered kimi" }],
        now: () => t4,
      }),
    );
    fake4.markSteered();
    recordPreModelRefusal(t4 + 50);
    fake4.requests[0]?.deferred.resolve({ stopReason: "end_turn" });
    const events4 = await p4;
    expect(events4.at(-1)).toEqual({ type: "done", stopReason: "end_turn" });
    expect(fake4.turnEnded).toHaveBeenCalledWith("done");
  });

  it.each([
    ["Kimi Code", KIMI_HARNESS],
    ["Codex", CODEX_HARNESS],
  ])(
    "ends normally on %s when the model only quotes a refusal sentence with no refusal recorded",
    async (_name, definition) => {
      const fake = makeFakeSession(definition);
      let clock = 4_500_000;
      const eventsPromise = collect(
        runHarnessTurn({
          session: fake.session,
          prompt: [{ type: "text", text: "explain the refusal message" }],
          now: () => clock,
        }),
      );

      recordProxyCall({ at: clock + 50, outcome: "ok" });
      clock += 100;
      fake.emitUpdate({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: `unexpected status 404 Not Found: ${POOL_DELETED_SENTENCE}` },
      });
      fake.requests[0]?.deferred.resolve({ stopReason: "end_turn" });

      const events = await eventsPromise;
      expect(events.at(-1)).toEqual({ type: "done", stopReason: "end_turn" });
      expect(events.some((event) => event.type === "error")).toBe(false);
      expect(fake.turnEnded).toHaveBeenCalledWith("done");
    },
  );
});
