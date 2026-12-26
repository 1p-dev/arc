/**
 * A share member's words and file notes as they are written into a real transcript, in the session's own lane. Only the
 * session's row is stated.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { shareMemberProvenance } from "../../sharing/labels.js";
import { makeAgentAssistantMessage } from "../test-helpers/agent-message-fixtures.js";

const CHAT = "agent:main:dashboard:share-chat";
const state = vi.hoisted(() => ({ storePath: "", row: {} as Record<string, unknown> }));

vi.mock("../../gateway/session-utils.lookup.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../gateway/session-utils.lookup.js")>()),
  loadSessionEntry: (sessionKey: string) => ({
    cfg: {},
    storePath: state.storePath,
    store: {},
    entry: state.row,
    canonicalKey: sessionKey,
    legacyKey: undefined,
  }),
}));
vi.mock("../../config/sessions/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/sessions/store.js")>()),
  mutateSessionStoreEntry: async (params: {
    mutate: (existing: Record<string, unknown>) => Record<string, unknown> | undefined;
  }) => {
    state.row = params.mutate(state.row) ?? state.row;
    return state.row;
  },
}));

const { enqueueCommandInLane, markGatewayDraining, resetAllLanes } = await import("../../process/command-queue.js");
const { resolveSessionLane } = await import("../pi-embedded-runner/lanes.js");
const { recordShareNoteTurnStart } = await import("../../sharing/files/running-turn.js");
const { deliverPassiveRemoteInput, resetPassiveRemoteInputForTests } = await import("./passive-remote-input.js");

let dir = "";
let transcript = "";

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "share-words-write-"));
  const manager = SessionManager.create(dir, dir);
  manager.appendMessage({ role: "user", content: "hello", timestamp: 1 });
  manager.appendMessage(makeAgentAssistantMessage({ content: [{ type: "text", text: "hi" }], timestamp: 2 }));
  transcript = manager.getSessionFile() ?? "";
  state.storePath = path.join(dir, "sessions.json");
  state.row = { sessionId: "session-1", sessionFile: transcript };
});

afterEach(() => {
  resetAllLanes();
  resetPassiveRemoteInputForTests();
  fs.rmSync(dir, { recursive: true, force: true });
});

const TEXT = "The new draft is ready.";
const written = () => fs.readFileSync(transcript, "utf8").split(TEXT).length - 1;

/** With `turnGoing` left out, the real check reads the chat's lane and its runs. */
function send(turnGoing?: boolean) {
  return deliverPassiveRemoteInput(
    {
      sessionKey: CHAT,
      text: TEXT,
      provenance: shareMemberProvenance("11111111-1111-4111-8111-111111111111", {
        participantId: "22222222-2222-4222-8222-222222222222",
        profile: { displayName: "Jake", installation: "Horizon" },
        agent: { name: "Counsel" },
      }),
      idempotencyKey: "share-message:write",
      principal: "share",
      mayInject: async () => false,
    },
    turnGoing === undefined ? {} : { isRunActive: () => turnGoing },
  );
}

describe("a member's words while the gateway drains for a restart", () => {
  it.each([
    ["in an idle chat", false],
    ["beside a turn with no room for them", true],
  ])("are written %s", async (_name, turnGoing) => {
    markGatewayDraining();
    expect(await send(turnGoing)).toBe("appended");
    await vi.waitFor(() => expect(written()).toBe(1));
  });
});

describe("a member's words while the chat's turn has no run to join", () => {
  it("are answered at once, and written when the turn is over", async () => {
    let endTurn: () => void = () => {};
    const turn = enqueueCommandInLane(
      resolveSessionLane(CHAT),
      () => new Promise<void>((resolve) => (endTurn = resolve)),
    );
    const answer = await Promise.race([
      send(),
      new Promise<string>((resolve) => setTimeout(() => resolve("still waiting"), 2_000)),
    ]);
    expect(answer).toBe("appended");
    expect(written()).toBe(0);
    endTurn();
    await turn;
    await vi.waitFor(() => expect(written()).toBe(1));
  });

  it("are written before the answer in an idle chat", async () => {
    expect(await send()).toBe("appended");
    expect(written()).toBe(1);
  });
});

describe("what the session's row keeps of a member's input", () => {
  it.each([
    ["an ordinary chat", {}, { sessionId: "session-1", origin: "remote" }],
    ["a chat on a coding harness", { acp: { backend: "acpx", agent: "codex" } }, undefined],
  ])("%s, after words and after a file note", async (_name, extra, expected) => {
    state.row = { ...state.row, ...extra };
    expect(await send(false)).toBe("appended");
    expect(written()).toBe(1);
    expect(state.row.lastTurnStart).toEqual(expected);

    delete state.row.lastTurnStart;
    await recordShareNoteTurnStart(CHAT);
    expect(state.row.lastTurnStart).toEqual(expected);
  });
});
