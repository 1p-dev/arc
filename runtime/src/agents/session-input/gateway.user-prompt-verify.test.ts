import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

// A legacy user_prompt answer joining a running turn from the session-input
// queue is verified by its door and provenance, warn-only (private-repo/1p/plans/ui-cards/,
// DECISIONS 37): the note follows the message in the same ordered steer batch.
// The real queue steer and the real steering module run; only the active run
// handle and the session store lookup are doubled.

const store = vi.hoisted(() => ({ dir: "" }));

vi.mock("../../gateway/session-utils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../gateway/session-utils.js")>()),
  loadSessionEntry: () => ({
    cfg: {},
    storePath: path.join(store.dir, "sessions.json"),
    entry: { sessionId: "steer-session", sessionFile: path.join(store.dir, "steer-session.jsonl") },
    canonicalKey: "agent:main:main",
  }),
}));

const { __testing: runTesting, setActiveEmbeddedRun } = await import("../pi-embedded-runner/runs.js");
const { __testingPendingSteers } = await import("../steering-pending.js");
const { holdRunTurnOrigin, resetRunTurnOriginsForTest } = await import("../turn-origin.js");
const { __testing: gatewayTesting } = await import("./gateway.js");
type QueuedSessionInput = import("./types.js").QueuedSessionInput;

const PROMPT_ID = "3f2b8c1e-5d4a-4c7b-9e21-0a6f5b3d2c19";

function formAnswer(): string {
  return `**Deploy now?:** Yes\n\n<!-- user_prompt_response:${PROMPT_ID} ${JSON.stringify({ skipped: false, answers: { deploy: "yes" } })} -->`;
}

function seedTranscript(): void {
  store.dir = fs.mkdtempSync(path.join(os.tmpdir(), "steer-user-prompt-"));
  const issued = JSON.stringify({
    type: "message",
    message: {
      role: "toolResult",
      toolCallId: "call_1",
      toolName: "user_prompt",
      content: [{ type: "text", text: JSON.stringify({ promptId: PROMPT_ID, status: "waiting", fieldCount: 1 }) }],
      isError: false,
    },
  });
  fs.writeFileSync(path.join(store.dir, "steer-session.jsonl"), `${issued}\n`);
}

type Steered = {
  role?: string;
  content?: string;
  idempotencyKey?: string;
  details?: Record<string, unknown>;
  playerOneSystem?: { type?: string; data?: unknown };
};

/** What the run was handed, in the shape the assertions read. */
function steered(mock: { mock: { calls: unknown[][] } }, index = 0): Steered | undefined {
  return mock.mock.calls[index]?.[0] as Steered | undefined;
}

function activeRun() {
  const steerCustom = vi.fn((message: object) => ({ role: "custom", ...message }));
  const steerMessage = vi.fn((message: object) => message);
  // The turn of a chat a connected instance opened holds that side's origin (`remote`), as its run's handle does: a
  // peer's or the hosted owner's message joins it (the steer check reads it at push, T-inside-rule).
  holdRunTurnOrigin("run-hosted", { origin: "remote", passedOn: true });
  setActiveEmbeddedRun("steer-session", {
    queueMessage: async () => {},
    steerCustom,
    steerMessage,
    isStreaming: () => true,
    isCompacting: () => false,
    abort: () => {},
    runId: "run-hosted",
  });
  return { steerCustom, steerMessage };
}

function queued(input: Record<string, unknown>, extra: Record<string, unknown> = {}): QueuedSessionInput {
  return {
    deliveryId: "delivery-1",
    sessionKey: "agent:main:main",
    idempotencyKey: "reply-1",
    inputKind: "user",
    payload: { version: 1, input: { kind: "user", ...input }, ...extra },
    attempts: 0,
    availableAt: 0,
    createdAt: 0,
    updatedAt: 0,
  } as unknown as QueuedSessionInput;
}

function steer(item: QueuedSessionInput): boolean {
  return gatewayTesting.steerQueuedSessionInputIntoActiveRun({
    sessionId: "steer-session",
    sessionKey: "agent:main:main",
    item,
    callbacks: { onDrained: vi.fn(), onLost: vi.fn() },
  });
}

afterEach(() => {
  if (store.dir) {
    fs.rmSync(store.dir, { recursive: true, force: true });
    store.dir = "";
  }
  runTesting.resetActiveEmbeddedRuns();
  __testingPendingSteers.reset();
  resetRunTurnOriginsForTest();
  vi.restoreAllMocks();
});

describe("a user_prompt answer steered in from the session-input queue", () => {
  it("follows a connected instance's marker with a note, and still steers the message as sent", () => {
    seedTranscript();
    const { steerCustom, steerMessage } = activeRun();

    expect(steer(queued({ text: formAnswer(), inputProvenance: { kind: "remote_peer", sourceChannel: "a2a" } }))).toBe(
      true,
    );

    expect(steerCustom).toHaveBeenCalledOnce();
    expect(steered(steerCustom)?.details).toMatchObject({ source: "remote_peer", displayText: formAnswer() });
    expect(steerMessage).toHaveBeenCalledOnce();
    expect(steered(steerMessage)).toMatchObject({
      role: "user",
      idempotencyKey: "reply-1:user-prompt-answer-unverified",
      provenance: { kind: "internal_system" },
      playerOneSystem: {
        type: "user-prompt-answer-unverified",
        data: { reason: "door_not_operator", door: "a2a", path: "queue-steer", promptId: PROMPT_ID },
      },
    });
    expect(steered(steerMessage)?.content).toContain("it came from a connected instance");
  });

  it("passes the hosted owner's proven answer to the chat's pending prompt with no note", () => {
    seedTranscript();
    const { steerCustom, steerMessage } = activeRun();
    const item = queued(
      { text: formAnswer(), inputProvenance: { kind: "external_user", localAuthor: { kind: "owner" } } },
      { ownerTurnAuthorized: true, runDispatchId: "dispatch-1", steerMode: "interrupt" },
    );

    expect(steer(item)).toBe(true);

    expect(steerCustom).toHaveBeenCalledOnce();
    expect(steerMessage).not.toHaveBeenCalled();
  });

  it("notes the hosted owner's message when the queue row carries no proof it was the owner's connection", () => {
    seedTranscript();
    const { steerMessage } = activeRun();

    steer(queued({ text: formAnswer(), inputProvenance: { kind: "external_user", localAuthor: { kind: "owner" } } }));

    expect(steered(steerMessage)?.playerOneSystem?.data).toEqual({
      reason: "sender_not_operator",
      door: "hosted-owner",
      path: "queue-steer",
      promptId: PROMPT_ID,
    });
  });

  it("changes nothing for a queued message without a marker", () => {
    seedTranscript();
    const { steerCustom, steerMessage } = activeRun();

    steer(queued({ text: "how is the deploy going?", inputProvenance: { kind: "remote_peer", sourceChannel: "a2a" } }));

    expect(steerCustom).toHaveBeenCalledOnce();
    expect(steerMessage).not.toHaveBeenCalled();
  });
});
