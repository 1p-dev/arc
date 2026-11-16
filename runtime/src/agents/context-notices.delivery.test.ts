import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Agent, type AgentMessage, type StreamFn } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enqueueCommandInLane, getQueuedCommandCount, setCommandLaneConcurrency } from "../process/command-queue.js";
import { buildSystemEntryMessage } from "../sessions/system-entry.js";
import { resolveSessionLane } from "./pi-embedded-runner/lanes.js";

// A context notice never starts a turn (coordinator, on the re-check of
// 2026-11-10). Driven on the real path: pi's `message_end` through the
// runner's own subscriber, the notice monitor, the emitter, the passive
// system-entry helper and the session lane's append onto a real transcript.

const sessionState = vi.hoisted(() => ({
  entries: new Map<string, { sessionId: string; transcriptPath: string; haltedAt?: number }>(),
}));
const turnStarts = vi.hoisted(() => ({ deliver: vi.fn() }));

vi.mock("../gateway/session-utils.lookup.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../gateway/session-utils.lookup.js")>();
  return {
    ...original,
    loadSessionEntry: (sessionKey: string) => {
      const fixture = sessionState.entries.get(sessionKey);
      return {
        cfg: {},
        storePath: fixture ? path.join(path.dirname(fixture.transcriptPath), "sessions.json") : undefined,
        entry: fixture
          ? {
              sessionId: fixture.sessionId,
              sessionFile: fixture.transcriptPath,
              ...(fixture.haltedAt ? { haltedAt: fixture.haltedAt } : {}),
            }
          : undefined,
        canonicalKey: sessionKey,
      };
    },
  };
});
// The helper that starts turns: a notice must never reach it.
vi.mock("./session-input/system-delivery.runtime.js", () => ({ deliverSystemSessionInput: turnStarts.deliver }));

const MODEL = "anthropic/claude-test";
const GENERATION = `none:${MODEL}`;
const tempDirs: string[] = [];

let modules: {
  notices: typeof import("./context-notices.js");
  generation: typeof import("./compaction-generation.js");
  boundaries: typeof import("./compaction-boundaries.js");
  status: typeof import("./compaction-status.js");
  subscribe: typeof import("./pi-embedded-subscribe.js");
  harness: typeof import("./pi-embedded-subscribe.e2e-harness.js");
};

beforeEach(async () => {
  vi.resetModules();
  turnStarts.deliver.mockReset();
  modules = {
    notices: await import("./context-notices.js"),
    generation: await import("./compaction-generation.js"),
    boundaries: await import("./compaction-boundaries.js"),
    status: await import("./compaction-status.js"),
    subscribe: await import("./pi-embedded-subscribe.js"),
    harness: await import("./pi-embedded-subscribe.e2e-harness.js"),
  };
  // As the attempt does when it starts measuring: the helper is loaded before
  // the first notice, so a steer is synchronous.
  await modules.notices.warmContextNoticeDelivery();
});

afterEach(() => {
  sessionState.entries.clear();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createSession(sessionKey: string, opts: { haltedAt?: number } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-context-notice-"));
  tempDirs.push(dir);
  const sessionManager = SessionManager.create(dir, dir);
  sessionManager.appendMessage({ role: "user", content: "Work through the notes.", timestamp: 0 });
  // pi writes the file once the transcript holds a reply.
  sessionManager.appendMessage({ ...reply(false), usage: { ...reply(false).usage, input: 1_000 } });
  const transcriptPath = path.resolve(sessionManager.getSessionFile() ?? "");
  const sessionId = sessionManager.getSessionId();
  sessionState.entries.set(sessionKey, { sessionId, transcriptPath, ...opts });
  return { transcriptPath, sessionId };
}

const noticesIn = (transcriptPath: string) =>
  fs
    .readFileSync(transcriptPath, "utf-8")
    .split(/\r?\n/)
    .filter((line) => line.includes('"context-notice"'));

/** The reply that passes 60%, as the provider reports it at message_end. */
function reply(callFollows: boolean): AssistantMessage {
  return {
    role: "assistant",
    content: callFollows
      ? [{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "notes.md" } }]
      : [{ type: "text", text: "Here is the summary." }],
    api: "anthropic-messages",
    provider: "anthropic",
    model: "claude-test",
    usage: {
      input: 125_000,
      output: 10,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 125_010,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: callFollows ? "toolUse" : "stop",
    timestamp: 1,
  } as AssistantMessage;
}

/** Wire the runner's message_end subscriber to the notices as the attempt does, and end one reply. */
function endReply(params: { sessionKey: string; transcriptPath: string; callFollows: boolean; steer: () => boolean }) {
  const { notices, generation, boundaries, subscribe, harness } = modules;
  const window = boundaries.resolveCompactionBoundaries({
    cfg: undefined,
    provider: "anthropic",
    model: "claude-test",
    modelContextWindow: 200_000,
    effectiveContextWindowTokens: 200_000,
    compactionReserveTokens: 0,
    managedCompaction: true,
  });
  const monitor = notices.createContextNoticeMonitor({
    getBoundaries: () => window,
    generation: GENERATION,
    scan: generation.scanCompactionGeneration({ entries: [], model: MODEL, rearmBoundaryTokens: 0 }),
    warningGiven: false,
  });
  const { session, emit } = harness.createStubSessionHarness();
  subscribe.subscribeEmbeddedPiSession({
    session,
    runId: "run-notice",
    onAssistantPromptTokens: /* secret-scan-ok -- token count */ (promptTokens, measured) => {
      const notice = monitor.observe(promptTokens);
      if (notice) {
        notices.emitContextNotice({
          sessionKey: params.sessionKey,
          sessionFile: params.transcriptPath,
          generation: GENERATION,
          compactionMarker: "none",
          model: MODEL,
          notice,
          actions: { compact: true, save: true, pin: false, skill: true },
          callFollows: measured.callFollows,
          deps: { steer: params.steer },
        });
      }
    },
  });
  emit({ type: "message_end", message: reply(params.callFollows) });
}

describe("a context notice never starts a turn", () => {
  it("passed by a turn's last reply, it is recorded for the next run: nothing joins the visible turn, nothing starts", async () => {
    const sessionKey = `agent:main:notice-last-${Date.now()}`;
    const { transcriptPath } = createSession(sessionKey);
    const steer = vi.fn(() => true);
    endReply({ sessionKey, transcriptPath, callFollows: false, steer });

    await vi.waitFor(() => expect(noticesIn(transcriptPath)).toHaveLength(1));
    // Not steered into the closing run, so pi does not call the model again in
    // the user's turn: there is no reply to it for anyone to see.
    expect(steer).not.toHaveBeenCalled();
    expect(turnStarts.deliver).not.toHaveBeenCalled();
    expect(getQueuedCommandCount(resolveSessionLane(sessionKey))).toBe(0);
    expect(noticesIn(transcriptPath)[0]).toContain("Your context is 62% full");
  });

  it("passed by a reply a tool batch follows, it joins the running turn before the call it makes anyway", async () => {
    const sessionKey = `agent:main:notice-tools-${Date.now()}`;
    const { transcriptPath } = createSession(sessionKey);
    const steer = vi.fn(() => true);
    endReply({ sessionKey, transcriptPath, callFollows: true, steer });

    // Synchronously, within message_end: on pi's queue before the batch ends.
    expect(steer).toHaveBeenCalledOnce();
    const [, entry] = steer.mock.calls[0] as unknown as [string, { type: string }];
    expect(entry.type).toBe("context-notice");
    expect(noticesIn(transcriptPath)).toHaveLength(0);
    expect(turnStarts.deliver).not.toHaveBeenCalled();
  });

  it("on a halted session it starts nothing: a steer the stopped run refuses is recorded, never a turn", async () => {
    const sessionKey = `agent:main:notice-halted-${Date.now()}`;
    const { transcriptPath } = createSession(sessionKey, { haltedAt: 1 });
    const steer = vi.fn(() => false);
    endReply({ sessionKey, transcriptPath, callFollows: true, steer });

    await vi.waitFor(() => expect(noticesIn(transcriptPath)).toHaveLength(1));
    expect(turnStarts.deliver).not.toHaveBeenCalled();
    expect(getQueuedCommandCount(resolveSessionLane(sessionKey))).toBe(0);
  });

  it("measured before a compaction that completes first, it is dropped: no false figures in the next generation", async () => {
    const sessionKey = `agent:main:notice-compacted-${Date.now()}`;
    const { transcriptPath } = createSession(sessionKey);
    const lane = resolveSessionLane(sessionKey);
    setCommandLaneConcurrency(lane, 1);
    // The run still holds the lane: its own compaction completes before the
    // notice's record can be written.
    let release!: () => void;
    const running = enqueueCommandInLane(
      lane,
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    endReply({ sessionKey, transcriptPath, callFollows: false, steer: () => false });
    await vi.waitFor(() => expect(getQueuedCommandCount(lane)).toBe(1));
    modules.status.appendCompactionStatusToTranscript({ transcriptPath, operationId: "cmp-1", state: "completed" });
    release();
    await running;
    await vi.waitFor(() => expect(getQueuedCommandCount(lane)).toBe(0));
    expect(noticesIn(transcriptPath)).toHaveLength(0);
  });
});

describe("a notice passed by a turn's last reply, on pi's real loop", () => {
  const model: Model<"openai-completions"> = {
    id: "claude-test",
    name: "Test",
    api: "openai-completions",
    provider: "anthropic",
    baseUrl: "https://example.invalid",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200_000,
    maxTokens: 2_048,
  };

  /** An agent whose every call is a final reply that measured 125,000 tokens. */
  function closingAgent() {
    let calls = 0;
    const streamFn = vi.fn<StreamFn>(() => {
      calls += 1;
      const message = { ...reply(false), content: [{ type: "text", text: `Reply ${calls}.` }] } as AssistantMessage;
      const stream = createAssistantMessageEventStream();
      stream.push({ type: "done", reason: "stop", message });
      stream.end();
      return stream;
    });
    const agent = new Agent({ initialState: { model, tools: [], messages: [] }, streamFn });
    const replies = () => agent.state.messages.filter((message: AgentMessage) => message.role === "assistant").length;
    return { agent, streamFn, replies };
  }

  it("what the helper's steer would do there: pi calls the model again, and that answer is in the user's turn", async () => {
    // The steer half of the non-waking helper pushes onto pi's steering queue,
    // which pi reads after every reply; one there after a final reply makes
    // the loop call the model again, in the same visible run.
    const { agent, streamFn, replies } = closingAgent();
    let steered = false;
    agent.subscribe((event) => {
      if (event.type === "message_end" && event.message.role === "assistant" && !steered) {
        steered = true;
        agent.steer(buildSystemEntryMessage({ type: "context-notice", text: "[Context notice]" }));
      }
    });
    await agent.prompt("Summarise the notes.");
    expect(streamFn).toHaveBeenCalledTimes(2);
    expect(replies()).toBe(2);
  });

  it("so the notice uses the helper's append half there: one call, one reply, the notice recorded for the next run", async () => {
    const { agent, streamFn, replies } = closingAgent();
    const appended: unknown[] = [];
    const { notices } = modules;
    const window = modules.boundaries.resolveCompactionBoundaries({
      cfg: undefined,
      provider: "anthropic",
      model: "claude-test",
      modelContextWindow: 200_000,
      effectiveContextWindowTokens: 200_000,
      compactionReserveTokens: 0,
      managedCompaction: true,
    });
    const monitor = notices.createContextNoticeMonitor({
      getBoundaries: () => window,
      generation: GENERATION,
      scan: modules.generation.scanCompactionGeneration({ entries: [], model: MODEL, rearmBoundaryTokens: 0 }),
      warningGiven: false,
    });
    const { session, emit } = modules.harness.createStubSessionHarness();
    modules.subscribe.subscribeEmbeddedPiSession({
      session,
      runId: "run-closing",
      onAssistantPromptTokens: /* secret-scan-ok -- token count */ (promptTokens, measured) => {
        const notice = monitor.observe(promptTokens);
        if (notice) {
          notices.emitContextNotice({
            sessionKey: "agent:main:closing",
            sessionFile: "/unused",
            generation: GENERATION,
            compactionMarker: "none",
            model: MODEL,
            notice,
            actions: { compact: true, save: true, pin: false, skill: true },
            callFollows: measured.callFollows,
            deps: {
              resolveSessionId: () => ({ sessionId: "s-closing", canonicalKey: "agent:main:closing" }),
              steer: (_sessionId, entry) => {
                agent.steer(buildSystemEntryMessage(entry));
                return true;
              },
              append: async (entry) => {
                appended.push(entry);
                return { ok: true };
              },
            },
          });
        }
      },
    });
    // The runner's subscriber sees each message_end the real loop emits.
    agent.subscribe((event) => {
      if (event.type === "message_end") {
        emit({ type: "message_end", message: event.message });
      }
    });
    await agent.prompt("Summarise the notes.");
    await vi.waitFor(() => expect(appended).toHaveLength(1));
    expect(streamFn).toHaveBeenCalledOnce();
    expect(replies()).toBe(1);
  });
});
