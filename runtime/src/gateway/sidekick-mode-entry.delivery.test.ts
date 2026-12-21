/**
 * A Sidekick mode change or a computer coming and going reaches a chat that is
 * mid-turn, in transcript order, as Speak back's mode entries do
 * (`voice/conversation-modes.delivery.test.ts`).
 *
 * A plain file append under pi's live session manager went onto a side branch
 * the model never reads. Here the real passive helper, the real lane append
 * and a real pi `SessionManager` stand in for the run; only the run's steering
 * queue is doubled, drained as pi drains it, through the live manager.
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
}));

vi.mock("./session-utils.lookup.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./session-utils.lookup.js")>()),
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

// The chat drove this computer a moment ago and is one that is told.
vi.mock("../infra/node-usage.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/node-usage.js")>()),
  listRecentNodeSessions: () => (state.fixture ? [state.fixture.sessionKey] : []),
}));
vi.mock("../agents/prompt/sidekick-lines.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/prompt/sidekick-lines.js")>()),
  sidekickLinesWithheld: () => false,
}));

const { announceSidekickConnectionChange, announceSidekickModeChange } = await import("./sidekick-mode-entry.js");

const NODE_ID = "node-delivery-1";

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

/** The Sidekick entries the next run's model sees, the transcript reopened from disk along its leaf. */
function sidekickEntriesInContext(transcriptPath: string): string[] {
  return SessionManager.open(transcriptPath)
    .buildSessionContext()
    .messages.flatMap((message) => {
      const content = (message as { content?: unknown }).content;
      return typeof content === "string" && content.startsWith("[system] Sidekick ") ? [content.slice(9)] : [];
    });
}

function sidekickRowsInFile(transcriptPath: string): number {
  return fs
    .readFileSync(transcriptPath, "utf-8")
    .split("\n")
    .filter((line) => line.includes('"type":"sidekick-mode-changed"')).length;
}

let tempDir: string | undefined;

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "sidekick-delivery-"));
  const seed = SessionManager.create(tempDir, tempDir);
  seed.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
  seed.appendMessage(assistantMessage("hi"));
  const transcriptPath = path.resolve(seed.getSessionFile() ?? "");
  const header = JSON.parse(fs.readFileSync(transcriptPath, "utf-8").split(/\r?\n/, 1)[0]) as { id: string };
  state.fixture = { sessionKey: `agent:main:aa:sidekick-${header.id}`, sessionId: header.id, transcriptPath };
});

afterEach(() => {
  state.live = undefined;
  state.fixture = undefined;
  if (tempDir) {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

describe("Sidekick entries reach a chat that is mid-turn", () => {
  it("carries a mode change and a disconnect written while a run holds the transcript", async () => {
    const { sessionId, transcriptPath } = state.fixture!;
    const manager = SessionManager.open(transcriptPath);
    manager.appendMessage({ role: "user", content: "check my screen", timestamp: Date.now() });
    state.live = { sessionId, manager };

    const before = sidekickRowsInFile(transcriptPath);
    expect(
      announceSidekickModeChange({ nodeId: NODE_ID, computer: "Desk", mode: "observe", previousMode: "control" }),
    ).toBeDefined();
    expect(
      announceSidekickConnectionChange({
        nodeId: NODE_ID,
        computer: "Desk",
        connected: false,
        mode: "observe",
        now: Date.now() + 2_000,
      }),
    ).toBeDefined();
    await vi.waitFor(() => expect(sidekickRowsInFile(transcriptPath)).toBe(before + 2));

    manager.appendMessage(assistantMessage("looking"));
    state.live = undefined;

    const seen = sidekickEntriesInContext(transcriptPath);
    expect(seen).toHaveLength(2);
    expect(seen[0]).toMatch(/^Sidekick on Desk switched to /);
    expect(seen[1]).toMatch(/^Sidekick on Desk disconnected/);
  });

  it("records the entry at the leaf when nothing runs", async () => {
    const { transcriptPath } = state.fixture!;
    announceSidekickModeChange({ nodeId: NODE_ID, computer: "Desk", mode: "observe", previousMode: "control" });
    await vi.waitFor(() => expect(sidekickRowsInFile(transcriptPath)).toBe(1));
    expect(sidekickEntriesInContext(transcriptPath)).toHaveLength(1);
  });
});
