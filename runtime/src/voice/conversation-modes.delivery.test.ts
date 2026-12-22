/**
 * Every Speak back on and off entry reaches the model, in transcript order,
 * at the point it was written, including while a run holds the transcript
 * and across a compaction.
 *
 * A toggle mostly lands while the agent is answering. A plain file append
 * under pi's live session manager went onto a side branch: pi parents its
 * next message on its own in-memory leaf, so only an "on" written between
 * runs reached the model, and the agent kept calling audio_say after Speak
 * back was off. Here the real passive helper, the real lane append and a real
 * pi `SessionManager` stand in for the run; only the run's steering queue is
 * doubled, as pi drains it: the steered message is appended through the live
 * manager.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildSystemEntryMessage } from "../sessions/system-entry.js";

const state = vi.hoisted(() => ({
  fixture: undefined as { sessionKey: string; sessionId: string; transcriptPath: string } | undefined,
  live: undefined as { sessionId: string; manager: { appendMessage: (message: never) => string } } | undefined,
  storeEntries: new Map<string, Record<string, unknown>>(),
}));

// The lookup leaf, which the hub re-exports: both the passive helper and the
// writer resolve the transcript through it.
vi.mock("../gateway/session-utils.lookup.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../gateway/session-utils.lookup.js")>()),
  loadSessionEntry: (sessionKey: string) => {
    const fixture = state.fixture?.sessionKey === sessionKey ? state.fixture : undefined;
    return {
      cfg: {},
      storePath: fixture ? path.join(path.dirname(fixture.transcriptPath), "sessions.json") : undefined,
      entry: fixture ? { sessionId: fixture.sessionId, sessionFile: fixture.transcriptPath } : undefined,
      canonicalKey: sessionKey,
    };
  },
}));

// The run's steering queue, drained the way pi drains it: through the run's
// own session manager. No run, no steer.
vi.mock("../agents/steering.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/steering.js")>()),
  steerSystemEntryIntoActiveRun: (sessionId: string, input: Parameters<typeof buildSystemEntryMessage>[0]) => {
    if (state.live?.sessionId !== sessionId) {
      return false;
    }
    state.live.manager.appendMessage(buildSystemEntryMessage(input) as never);
    return true;
  },
}));

vi.mock("../config/sessions.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/sessions.js")>()),
  SessionStore: {
    get: (_storePath: string, sessionKey: string) => state.storeEntries.get(sessionKey),
    update: async (
      _storePath: string,
      sessionKey: string,
      update: (entry: Record<string, unknown>) => Promise<Record<string, unknown> | null>,
    ) => {
      const existing = state.storeEntries.get(sessionKey);
      if (!existing) {
        return null;
      }
      const next = { ...existing, ...(await update(existing)) };
      state.storeEntries.set(sessionKey, next);
      return next;
    },
  },
}));

vi.mock("./sessions.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./sessions.js")>()),
  hasActiveVoiceCall: () => false,
}));

const { setSpeakBackMode } = await import("./conversation-modes.js");

function assistantMessage(text: string) {
  return {
    role: "assistant" as const,
    content: [{ type: "text" as const, text }],
    api: "openai-responses" as const,
    provider: "player-one",
    model: "test",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop" as const,
    timestamp: Date.now(),
  };
}

/** What the next run's model sees: the transcript reopened from disk, along its leaf. */
function modelContextTexts(transcriptPath: string): string[] {
  return SessionManager.open(transcriptPath)
    .buildSessionContext()
    .messages.map((message) => {
      const content = (message as { content?: unknown }).content;
      if (typeof content === "string") {
        return content;
      }
      return Array.isArray(content)
        ? content.map((part: { text?: string }) => (typeof part.text === "string" ? part.text : "")).join("")
        : "";
    });
}

/** The mode entries in a model context, as "on" and "off". */
function modeEntries(texts: string[]): string[] {
  return texts.flatMap((text) => /^\[system\] Speak back is (on|off):/.exec(text)?.[1] ?? []);
}

function modeRowsInFile(transcriptPath: string): number {
  return fs
    .readFileSync(transcriptPath, "utf-8")
    .split("\n")
    .filter((line) => line.includes('"source":"conversation-mode"')).length;
}

let tempDir: string | undefined;

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "speak-back-delivery-"));
  const seed = SessionManager.create(tempDir, tempDir);
  seed.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
  seed.appendMessage(assistantMessage("hi"));
  const transcriptPath = path.resolve(seed.getSessionFile() ?? "");
  const header = JSON.parse(fs.readFileSync(transcriptPath, "utf-8").split(/\r?\n/, 1)[0]) as { id: string };
  const sessionKey = `agent:main:aa:speak-back-${header.id}`;
  state.fixture = { sessionKey, sessionId: header.id, transcriptPath };
  state.storeEntries.set(sessionKey, { sessionId: header.id, updatedAt: 1 });
});

afterEach(() => {
  state.live = undefined;
  state.fixture = undefined;
  state.storeEntries.clear();
  if (tempDir) {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

describe("Speak back mode entries reach the model", () => {
  it("carries every on and off in order, written mid-run and across a compaction", async () => {
    const { sessionKey, sessionId, transcriptPath } = state.fixture!;
    const toggle = async (enabled: boolean) => {
      const before = modeRowsInFile(transcriptPath);
      await setSpeakBackMode({ agentId: "main", sessionKey, enabled });
      // A lane append runs on its own; let it land before the next step.
      await vi.waitFor(() => expect(modeRowsInFile(transcriptPath)).toBe(before + 1), { timeout: 5000 });
    };
    const startRun = (prompt: string) => {
      const manager = SessionManager.open(transcriptPath);
      const promptId = manager.appendMessage({ role: "user", content: prompt, timestamp: Date.now() });
      state.live = { sessionId, manager };
      return { manager, promptId };
    };

    // Between runs: the one case that already worked.
    await toggle(true);
    expect(modeEntries(modelContextTexts(transcriptPath))).toEqual(["on"]);

    // Run 1: off lands while the agent is answering, then the run compacts,
    // keeping this turn: the first on goes into the summary, the off stays.
    const run1 = startRun("say something");
    await toggle(false);
    run1.manager.appendMessage(assistantMessage("done"));
    run1.manager.appendCompaction("summary of earlier turns", run1.promptId, 1000);
    state.live = undefined;
    expect(modeEntries(modelContextTexts(transcriptPath))).toEqual(["off"]);

    // Run 2, after the compaction: on, then off a second later, both mid-run.
    const run2 = startRun("next question");
    await toggle(true);
    await toggle(false);
    run2.manager.appendMessage(assistantMessage("answer"));
    state.live = undefined;
    expect(modeEntries(modelContextTexts(transcriptPath))).toEqual(["off", "on", "off"]);

    // Run 3: on mid-run; run 4: off mid-run. Each next turn ends on the latest.
    const run3 = startRun("third");
    await toggle(true);
    run3.manager.appendMessage(assistantMessage("spoken"));
    state.live = undefined;
    expect(modeEntries(modelContextTexts(transcriptPath)).at(-1)).toBe("on");

    const run4 = startRun("fourth");
    await toggle(false);
    run4.manager.appendMessage(assistantMessage("written"));
    state.live = undefined;
    const final = modeEntries(modelContextTexts(transcriptPath));
    expect(final).toEqual(["off", "on", "off", "on", "off"]);

    // One transcript row per toggle: nothing written twice.
    expect(modeRowsInFile(transcriptPath)).toBe(6);
  });
});
