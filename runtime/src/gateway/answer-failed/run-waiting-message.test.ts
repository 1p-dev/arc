/** The run of a pressed message: what it is handed, and what its card says when nothing left. The transcript is a real file. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { scaleTestTimeout } from "../../../test/helpers/timeout-scale.js";
import { isCommandLaneCancelled } from "../../process/command-queue.js";
import { onSessionTranscriptUpdate, type SessionTranscriptUpdate } from "../../sessions/transcript-events.js";

const mocks = vi.hoisted(() => ({
  dispatch: vi.fn(),
  announce: vi.fn(),
  persist: vi.fn(async (_failure: Record<string, unknown>) => ({ ok: true })),
}));
vi.mock("../chat-request-failure.js", () => ({ persistChatRequestFailureInSessionLane: mocks.persist }));
vi.mock("../server-methods/agent.js", () => ({
  dispatchAgentRunFromGateway: mocks.dispatch,
  emitSessionsChanged: mocks.announce,
}));

import { guardWaitingMessage, runWaitingMessage } from "./run-waiting-message.js";

const STEP = {
  provider: "openai-codex",
  model: "gpt-6.2-astra",
  name: "GPT-6.2 Astra",
  account: "Work",
  profileId: "openai-codex:work",
  bill: "may_bill" as const,
};

type Entry = { id: string; type?: string; message?: Record<string, unknown> };

const MESSAGE: Entry = { id: "u1", message: { role: "user", content: "What's the weather?" } };
const NEWER: Entry = { id: "u2", message: { role: "user", content: "Never mind" } };
function notice(type: string, data: Record<string, unknown>): Entry {
  const message = { role: "user", content: "[system] x", playerOneSystem: { type, severity: "info", data } };
  return { id: "s1", message };
}
const NOTICE = notice("api-error", { runId: "run-1" });

function card(id = "c1", runId = "run-1"): Entry {
  const pressed = { choice: "use", name: STEP.name, account: STEP.account, at: 1, runId };
  const data = { modelFailure: { noAnswer: { mayHaveActed: false, ownMessage: true, pressed } } };
  return {
    id,
    message: { role: "user", content: "[system] x", playerOneSystem: { type: "rate-limit", severity: "warn", data } },
  };
}

const WAIT_MS = scaleTestTimeout(5_000);

let dir: string;
let file: string;
let sessionKey: string;
let testSeq = 0;

function write(...entries: Entry[]): void {
  const lines = entries.map((entry, index) => ({
    type: "message",
    parentId: entries[index - 1]?.id ?? null,
    timestamp: "2026-12-24T11:00:00.000Z",
    ...entry,
  }));
  fs.writeFileSync(file, `${lines.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
}

function storedPress(): Record<string, unknown> {
  const line = fs
    .readFileSync(file, "utf-8")
    .split("\n")
    .find((text) => text.includes('"id":"c1"'));
  return JSON.parse(line ?? "").message.playerOneSystem.data.modelFailure.noAnswer.pressed;
}

function run(choice: "use" | "again" = "use"): void {
  runWaitingMessage({
    chat: { sessionKey, agentId: "main", sessionId: "s1", cfg: {} },
    transcriptPath: file,
    entryId: "c1",
    choice,
    step: STEP,
    text: "What's the weather?",
    runId: "run-1",
    client: null,
    context: { chatAbortControllers: new Map(), addChatRun: vi.fn() } as never,
  });
}

/**
 * `writeCard` emits the transcript update only after the atomic rename, temp cleanup and session write lock release
 * have all finished. Waiting for that event keeps the test from unsubscribing or deleting `dir` during that gap.
 */
async function waitForTranscriptUpdate(
  action: () => void,
  expected: Record<string, unknown> = { messageId: "c1", messageSeq: 2 },
): Promise<SessionTranscriptUpdate[]> {
  const updates: SessionTranscriptUpdate[] = [];
  const stop = onSessionTranscriptUpdate((update) => {
    if (update.sessionFile === file) {
      updates.push(update);
    }
  });
  try {
    action();
    await vi.waitFor(() => expect(updates).toMatchObject([expected]), { timeout: WAIT_MS });
    return updates;
  } finally {
    stop();
  }
}

type Dispatched = {
  respond: () => void;
  ingressOpts: { storedTurn: { stillWaits: () => Promise<void>; onlyAccount: unknown } };
};

function dispatched(index = 0): Dispatched {
  return mocks.dispatch.mock.calls[index]?.[0] as Dispatched;
}

beforeEach(() => {
  mocks.dispatch.mockReset();
  mocks.announce.mockReset();
  mocks.persist.mockClear();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "waiting-message-"));
  file = path.join(dir, "s1.jsonl");
  sessionKey = `agent:main:aa:chat-${++testSeq}`;
  write(MESSAGE, card());
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("runWaitingMessage", () => {
  it("hands the run the card's one account, and the pause it may ask past only for a second try", () => {
    run();
    run("again");
    expect([0, 1].map((index) => dispatched(index).ingressOpts.storedTurn.onlyAccount)).toEqual([
      { profileId: "openai-codex:work" },
      { profileId: "openai-codex:work", evenPausedByArc: true },
    ]);
    expect(dispatched().ingressOpts).toMatchObject({
      provider: "openai-codex",
      model: "gpt-6.2-astra@openai-codex:work",
      parseInlineDirectives: false,
    });
  });

  it("frees the card when the run can't start", async () => {
    mocks.dispatch.mockImplementation(() => {
      throw new Error("no");
    });
    const updates = await waitForTranscriptUpdate(() => run());
    expect(storedPress()).toMatchObject({ runId: "run-1", notSent: "open" });
    expect(updates).toMatchObject([{ messageId: "c1", messageSeq: 2 }]);
    expect(mocks.persist).not.toHaveBeenCalled();
  });

  it("frees the card when the run ended before anything left, its failure's notice behind it", async () => {
    run();
    write(MESSAGE, card(), NOTICE);
    await waitForTranscriptUpdate(() => dispatched().respond());
    expect(storedPress()).toMatchObject({ notSent: "open" });
    expect(fs.readFileSync(file, "utf-8")).toContain('"unsentRuns":["run-1"]');
  });

  it.each([
    ["a newer message", NEWER],
    ["a newer card", card("c2", "run-2")],
    ["another run's failure", notice("api-error", { runId: "run-9" })],
  ])("keeps the card closed behind %s", async (_name, entry) => {
    run();
    write(MESSAGE, card(), entry);
    await waitForTranscriptUpdate(() => dispatched().respond());
    expect(storedPress()).toMatchObject({ notSent: "closed" });
  });

  it("says nothing of the kind once the message may have left", async () => {
    run();
    await dispatched().ingressOpts.storedTurn.stillWaits();
    dispatched().respond();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(storedPress()).not.toHaveProperty("notSent");
  });

  it("leaves a notice when the card can't be written, and another run's press alone", async () => {
    write(MESSAGE, card("c1", "run-2"));
    run();
    dispatched().respond();
    await vi.waitFor(() => expect(mocks.persist).toHaveBeenCalledTimes(1), { timeout: WAIT_MS });
    expect(mocks.persist.mock.calls[0]?.[0]).toMatchObject({
      message: "",
      idempotencyKey: "run-1",
      rawError: expect.stringContaining("Nothing was sent"),
    });
    expect(storedPress()).toEqual(expect.not.objectContaining({ notSent: expect.anything() }));
  });
});

describe("guardWaitingMessage", () => {
  it("lets the message through once, and then the run's own later tries", async () => {
    const guard = guardWaitingMessage(file, "c1");
    expect(guard.nothingLeft()).toBe(true);
    await guard.stillWaits();
    expect(guard.nothingLeft()).toBe(false);
    write(MESSAGE, card(), NEWER);
    await expect(guard.stillWaits()).resolves.toBeUndefined();
  });

  it("ends the turn as replaced when a newer message came first, with nothing sent", async () => {
    write(MESSAGE, card(), NEWER);
    const guard = guardWaitingMessage(file, "c1");
    await expect(guard.stillWaits()).rejects.toSatisfy(isCommandLaneCancelled);
    await expect(guard.beforeSummary()).rejects.toSatisfy(isCommandLaneCancelled);
    expect(guard.nothingLeft()).toBe(true);
  });

  it.each([
    ["the memory reminder", notice("system-notice", { source: "memory-reminder" })],
    ["the start of its own summary", notice("compaction", { source: "compaction", state: "running", runId: "run-1" })],
  ])("goes on behind %s", async (_name, entry) => {
    write(MESSAGE, card(), entry);
    await expect(guardWaitingMessage(file, "c1").beforeSummary()).resolves.toBeUndefined();
    await expect(guardWaitingMessage(file, "c1").stillWaits()).resolves.toBeUndefined();
  });

  it("goes on once its own summary is written, status lines included", async () => {
    const guard = guardWaitingMessage(file, "c1");
    await guard.beforeSummary();
    write(
      MESSAGE,
      card(),
      { id: "k1", type: "compaction" },
      notice("compaction", { source: "compaction", state: "completed" }),
    );
    await expect(guard.stillWaits()).resolves.toBeUndefined();
  });

  it("takes its own summary for no answer, and still sees a message that came after it", async () => {
    const guard = guardWaitingMessage(file, "c1");
    await guard.beforeSummary();
    expect(guard.nothingLeft()).toBe(false);
    const summary: Entry = { id: "k1", type: "compaction" };
    write(MESSAGE, card(), summary, NEWER);
    await expect(guard.stillWaits()).rejects.toSatisfy(isCommandLaneCancelled);
    write(MESSAGE, card(), summary);
    await expect(guard.stillWaits()).resolves.toBeUndefined();
  });
});
