/** One press per card, by the owner, for the card's own model and account. The transcript is a real file. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { onSessionTranscriptUpdate, type SessionTranscriptUpdate } from "../../sessions/transcript-events.js";
import type { GatewayClient, GatewayRequestContext } from "../server-methods/types.js";

const KEY = "agent:main:aa:chat";
const state = vi.hoisted(() => ({
  file: "",
  sandboxed: false,
  busy: false,
  row: {} as Record<string, unknown>,
  run: vi.fn(),
  patch: vi.fn(),
  check: vi.fn(),
}));

vi.mock("./run-waiting-message.js", () => ({ runWaitingMessage: state.run }));
vi.mock("./account-check.js", () => ({
  checkAccountAtPress: state.check,
  stepModelRef: (step: { provider: string; model: string; profileId: string }) =>
    `${step.provider}/${step.model}@${step.profileId}`,
}));
vi.mock("../operator-session-patch.js", () => ({ applyOperatorSessionPatch: state.patch }));
vi.mock("../server-methods/chat.js", () => ({ isSessionWorkInFlight: async () => state.busy }));
vi.mock("../session-utils.js", () => ({
  loadSessionEntry: (key: string) => ({
    cfg: {},
    storePath: "",
    canonicalKey: key,
    entry: { sessionId: "s1", updatedAt: 0, ...state.row },
  }),
}));
vi.mock("../session-utils.fs.js", () => ({ resolveExistingSessionTranscriptPath: () => state.file }));
vi.mock("../damaged-chat-refusal.js", () => ({ damagedChatOf: () => undefined }));
vi.mock("../../agents/sandbox/runtime-status.js", () => ({ sessionSandboxedOrUnknown: () => state.sandboxed }));
vi.mock("../../agents/session-agent-authority.js", () => ({ isAuthorizedSessionAgent: () => true }));
vi.mock("../../agents/auth-profiles/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/auth-profiles/store.js")>()),
  ensureAuthProfileStore: () => ({ version: 1, profiles: {} }),
}));
vi.mock("../../a2a/dispatch/remote-execution.js", () => ({ resolveA2aExecution: () => ({ kind: "local" }) }));
vi.mock("../../a2a/conversation/admission.js", () => ({ isA2aHostedChat: () => false }));
vi.mock("../../sessions/send-policy.js", () => ({ resolveSendPolicy: () => "allow" }));

import { answerFailedHandlers, pressFailedAnswerCard } from "./press.js";

const WAY = {
  ref: "openai-codex/gpt-6.2-astra",
  name: "GPT-6.2 Astra",
  account: "Work",
  profileId: "openai-codex:work",
  bill: "may_bill",
};
const SPARE_PLAN = { ...WAY, account: "Spare", profileId: "openai-codex:spare" };
const SPARE = { ...WAY, account: "Spare", profileId: "openai-codex:spare", bill: "bills" };

const OWNER = {
  connId: "c1",
  connect: {
    role: "operator",
    scopes: ["operator.admin", "operator.write"],
    device: { id: "dev-owner-1" },
    client: { id: "webchat-ui", mode: "webchat" },
  },
} as unknown as GatewayClient;

function line(id: string, parentId: string | null, message: Record<string, unknown>) {
  return { type: "message", id, parentId, timestamp: "2026-12-24T11:00:00.000Z", message };
}

const MESSAGE = line("u1", null, {
  role: "user",
  content: [{ type: "text", text: "What's the weather?" }],
  provenance: { kind: "external_user", sourceChannel: "webchat" },
});

function card(noAnswer: Record<string, unknown> = {}) {
  const data = { modelFailure: { noAnswer: { use: WAY, mayHaveActed: false, ownMessage: true, ...noAnswer } } };
  return line("c1", "u1", {
    role: "user",
    content: "[system] No account could answer",
    playerOneSystem: { type: "rate-limit", severity: "warn", data },
  });
}

function write(...entries: unknown[]): void {
  const header = { type: "session", version: 3, id: "s1" };
  fs.writeFileSync(state.file, `${[header, ...entries].map((entry) => JSON.stringify(entry)).join("\n")}\n`);
}

function press(over: Partial<Parameters<typeof pressFailedAnswerCard>[0]> = {}) {
  return pressFailedAnswerCard({
    sessionKey: KEY,
    entryId: "c1",
    choice: "use",
    client: OWNER,
    context: { loadGatewayModelCatalog: async () => [] } as unknown as GatewayRequestContext,
    ...over,
  });
}

function expectNothingDone(): void {
  expect(state.patch).not.toHaveBeenCalled();
  expect(state.run).not.toHaveBeenCalled();
  expect(fs.readFileSync(state.file, "utf-8")).not.toContain('"pressed"');
}

describe("pressing the card of a failed message", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "answer-failed-"));
    state.file = path.join(dir, "s1.jsonl");
    state.sandboxed = false;
    state.busy = false;
    state.row = {};
    state.run.mockReset();
    state.check.mockReset().mockReturnValue({ ok: true });
    state.patch.mockReset().mockImplementation(async ({ patch }: { patch: { model: string } }) => {
      const [ref, account] = [patch.model.slice(0, patch.model.indexOf("@")), patch.model.split("@")[1]];
      const [providerOverride, modelOverride] = ref.split("/");
      return {
        ok: true,
        entry: {
          sessionId: "s1",
          updatedAt: 0,
          providerOverride,
          modelOverride,
          authProfileOverride: account,
          authProfileOverrideSource: "user",
        },
      };
    });
    write(MESSAGE, card());
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("switches the chat to the card's model and account and runs the message there", async () => {
    const result = await press();
    expect(result).toMatchObject({ ok: true, status: "accepted", pressed: { choice: "use", account: "Work" } });
    expect(state.patch).toHaveBeenCalledWith(
      expect.objectContaining({ key: KEY, patch: { model: "openai-codex/gpt-6.2-astra@openai-codex:work" } }),
    );
    expect(state.run).toHaveBeenCalledTimes(1);
    expect(state.run.mock.calls[0]?.[0]).toMatchObject({
      choice: "use",
      entryId: "c1",
      text: "What's the weather?",
      step: { profileId: "openai-codex:work" },
    });
  });

  it("writes the press on the card before the message runs, and shows it under the card's id", async () => {
    const updates: SessionTranscriptUpdate[] = [];
    const stop = onSessionTranscriptUpdate((update) => updates.push(update));
    let storedAtRun = "";
    state.run.mockImplementation(() => {
      storedAtRun = fs.readFileSync(state.file, "utf-8");
    });
    await press().finally(stop);
    expect(storedAtRun).toContain('"pressed":{"choice":"use"');
    expect(updates).toMatchObject([{ sessionKey: KEY, messageId: "c1", messageSeq: 2 }]);
    const lines = fs.readFileSync(state.file, "utf-8").trim().split("\n");
    expect(lines).toHaveLength(3);
    expect(JSON.parse(lines[1] ?? "")).toEqual(MESSAGE);
    expect(JSON.parse(lines[2] ?? "")).toMatchObject({ id: "c1", parentId: "u1" });
  });

  it("sends once for a double click, another window, another button and a later call", async () => {
    write(MESSAGE, card({ paid: SPARE }));
    const [first, second] = await Promise.all([press(), press({ choice: "paid" })]);
    state.busy = true;
    const later = await press();
    expect(second).toEqual(first);
    expect(later).toEqual(first);
    expect(state.run).toHaveBeenCalledTimes(1);
    expect(state.patch).toHaveBeenCalledTimes(1);
  });

  it("takes a new press when the last one sent nothing, and puts it in the old one's place", async () => {
    const old = { choice: "use", name: "x", account: "x", at: 1, runId: "run-old", notSent: "open" };
    write(MESSAGE, card({ pressed: old }));
    const updates: SessionTranscriptUpdate[] = [];
    const stop = onSessionTranscriptUpdate((update) => updates.push(update));
    const result = await press().finally(stop);
    if (!result.ok) {
      throw new Error(result.reason);
    }
    expect(result.pressed.runId).toBeTruthy();
    expect(result.pressed.runId).not.toBe("run-old");
    expect(state.run).toHaveBeenCalledTimes(1);
    const stored = JSON.parse(fs.readFileSync(state.file, "utf-8").trim().split("\n")[2] ?? "");
    const { pressed } = stored.message.playerOneSystem.data.modelFailure.noAnswer;
    expect(pressed).toEqual(result.pressed);
    expect(pressed).not.toHaveProperty("notSent");
    expect(updates).toMatchObject([{ messageId: "c1", messageSeq: 2 }]);
    expect(await press()).toEqual(result);
    expect(state.run).toHaveBeenCalledTimes(1);
  });

  it("answers from a second card below the pressed first one", async () => {
    const pressed = { choice: "use", name: "x", account: "x", at: 1, runId: "run-old", notSent: "closed" };
    write(MESSAGE, card({ pressed, unsentRuns: ["run-old"] }), {
      ...card({ use: SPARE_PLAN }),
      id: "c2",
      parentId: "c1",
    });
    expect(await press()).toMatchObject({ ok: false, reason: "chat_went_on" });
    expect(await press({ entryId: "c2" })).toMatchObject({
      ok: true,
      status: "accepted",
      pressed: { account: "Spare" },
    });
    expect(state.run).toHaveBeenCalledTimes(1);
    expect(state.run.mock.calls[0]?.[0]).toMatchObject({ entryId: "c2", text: "What's the weather?" });
  });

  it("takes a new press with the failure of the last one standing below the card", async () => {
    const pressed = { choice: "use", name: "x", account: "x", at: 1, runId: "run-old", notSent: "open" };
    const failure = line("s1", "c1", {
      role: "user",
      content: "[system] x",
      playerOneSystem: { type: "api-error", severity: "error", data: { runId: "run-old" } },
    });
    write(MESSAGE, card({ pressed, unsentRuns: ["run-old"] }), failure);
    expect(await press()).toMatchObject({ ok: true, status: "accepted" });
    expect(state.run).toHaveBeenCalledTimes(1);
    // The next run's own check still has to see past that failure.
    expect(fs.readFileSync(state.file, "utf-8")).toContain('"unsentRuns":["run-old"]');
  });

  it("says that the chat has gone on for a press that sent nothing and can't be repeated", async () => {
    write(MESSAGE, card({ pressed: { choice: "use", name: "x", account: "x", at: 1, runId: "r", notSent: "closed" } }));
    expect(await press()).toMatchObject({ ok: false, reason: "chat_went_on" });
    expect(state.run).not.toHaveBeenCalled();
  });

  it("tries again without switching the chat", async () => {
    write(MESSAGE, card({ use: undefined, again: WAY }));
    expect(await press({ choice: "again" })).toMatchObject({ ok: true, status: "accepted" });
    expect(state.patch).not.toHaveBeenCalled();
    expect(state.run.mock.calls[0]?.[0]).toMatchObject({ choice: "again" });
  });

  it("only switches the chat when somebody else wrote the message", async () => {
    write(MESSAGE, card({ ownMessage: false, paid: SPARE }));
    expect(await press({ choice: "paid" })).toMatchObject({ ok: false, reason: "not_own_message" });
    const result = await press();
    expect(result).toMatchObject({ ok: true, status: "switched" });
    expect(state.check).toHaveBeenCalledWith(expect.objectContaining({ forOthers: true }));
    expect(state.patch).toHaveBeenCalledTimes(1);
    expect(state.run).not.toHaveBeenCalled();
  });

  it.each<[string, unknown]>([
    ["no connection", null],
    ["a connection without a paired device", { ...OWNER, connect: { ...OWNER.connect, device: undefined } }],
    ["a connection without the owner's scope", { connect: { ...OWNER.connect, scopes: ["operator.write"] } }],
    ["an agent's own tools", { ...OWNER, internal: { localRuntimeCapability: { capabilityId: "x" } } }],
    ["an API key", { ...OWNER, internal: { apiKeyCaller: {} } }],
    ["an Arc app", { ...OWNER, internal: { app: { id: "app-1" } } }],
    ["a software caller", { ...OWNER, internal: { platformCaller: { actor: "sw-1" } } }],
    ["the runtime's own client", { connect: { ...OWNER.connect, client: { id: "gateway-client", mode: "backend" } } }],
    ["a computer", { connect: { ...OWNER.connect, role: "node" } }],
  ])("refuses %s", async (_name, client) => {
    expect(await press({ client: client as GatewayClient | null })).toMatchObject({ ok: false, reason: "not_allowed" });
    expectNothingDone();
  });

  it("allows a paired owner chat page signed in with a platform token", async () => {
    const platformOwner = {
      ...OWNER,
      internal: { platformToken: { subject: "person-1" } },
    } as unknown as GatewayClient;
    expect(await press({ client: platformOwner })).toMatchObject({ ok: true, status: "accepted" });
  });

  it("refuses in a sandboxed agent's chat and in a coding harness's", async () => {
    expect(await press({ sessionKey: "agent:claude:acp:1" })).toMatchObject({ reason: "chat_not_supported" });
    state.row = { sessionTarget: { kind: "harness", harness: "codex" } };
    expect(await press()).toMatchObject({ reason: "chat_not_supported" });
    state.row = {};
    state.sandboxed = true;
    expect(await press()).toMatchObject({ reason: "chat_not_supported" });
    expectNothingDone();
  });

  it("refuses a card that isn't in this chat, and a step the card doesn't offer", async () => {
    expect(await press({ entryId: "from-another-chat" })).toMatchObject({ reason: "card_not_found" });
    expect(await press({ entryId: "u1" })).toMatchObject({ reason: "card_not_found" });
    expect(await press({ choice: "paid" })).toMatchObject({ reason: "step_not_offered" });
    expectNothingDone();
  });

  it("refuses when the chat has gone on or is at work", async () => {
    write(MESSAGE, card(), line("u2", "c1", { role: "user", content: "Never mind" }));
    expect(await press()).toMatchObject({ reason: "chat_went_on" });
    write(MESSAGE, card());
    state.busy = true;
    expect(await press()).toMatchObject({ reason: "busy" });
    expectNothingDone();
  });

  it("refuses when another turn starts while waiting for the session lane", async () => {
    let calls = 0;
    const origBusy = state.busy;
    try {
      const { enqueueCommandInLane } = await import("../../process/command-queue.js");
      const { resolveSessionLane } = await import("../../agents/pi-embedded-runner/lanes.js");
      let releaseLane!: () => void;
      const laneHeld = new Promise<void>((resolve) => {
        releaseLane = resolve;
      });
      const blocker = enqueueCommandInLane(resolveSessionLane(KEY), async () => {
        await laneHeld;
        state.busy = true;
        calls += 1;
      });
      const pending = press();
      // Let press() pass its pre-lane check and queue behind blocker.
      await new Promise((resolve) => setTimeout(resolve, 10));
      releaseLane();
      await blocker;
      expect(calls).toBe(1);
      expect(await pending).toMatchObject({ ok: false, reason: "busy" });
      expectNothingDone();
    } finally {
      state.busy = origBusy;
    }
  });

  it("refuses when the first try may have done something, by the card or by the transcript", async () => {
    write(MESSAGE, card({ mayHaveActed: true }));
    expect(await press()).toMatchObject({ reason: "may_have_acted" });
    const call = line("a1", "u1", {
      role: "assistant",
      content: [{ type: "toolCall", id: "t1" }],
      stopReason: "error",
    });
    write(MESSAGE, call, { ...card(), parentId: "a1" });
    expect(await press()).toMatchObject({ reason: "may_have_acted" });
    expectNothingDone();
  });

  it("changes nothing when the account can't answer now", async () => {
    state.check.mockReturnValue({ ok: false, reason: "account_unavailable", message: "Work can't answer." });
    expect(await press()).toEqual({ ok: false, reason: "account_unavailable", message: "Work can't answer." });
    expectNothingDone();
  });

  it("sends nothing when the chat's row doesn't take both the model and the account", async () => {
    state.patch.mockResolvedValue({
      ok: true,
      entry: { sessionId: "s1", updatedAt: 0, providerOverride: "openai-codex", modelOverride: "gpt-6.2-astra" },
    });
    expect(await press()).toMatchObject({ ok: false, reason: "switch_refused" });
    expect(state.run).not.toHaveBeenCalled();
    expect(fs.readFileSync(state.file, "utf-8")).not.toContain('"pressed"');
  });

  it.each([
    [
      "MODEL_NOT_IN_POOL",
      "This chat can't use GPT-6.2 Astra on Work right now. Nothing was sent. Choose another model.",
    ],
    ["MODEL_TOO_SMALL", "This conversation is too long for GPT-6.2 Astra. Nothing was sent. Choose another model."],
  ])("says plainly that the chat can't be switched (%s)", async (kind, message) => {
    const modelRefused = { kind, candidate: "openai-codex/gpt-6.2-astra", message: "Can't switch to `openai-codex/x`" };
    state.patch.mockResolvedValue({ ok: true, entry: { sessionId: "s1", updatedAt: 0 }, modelRefused });
    expect(await press()).toEqual({ ok: false, reason: "switch_refused", message });
    expect(state.run).not.toHaveBeenCalled();
  });

  it("takes no model or account from the request", async () => {
    const respond = vi.fn();
    await answerFailedHandlers["chat.answerFailed"]?.({
      params: { sessionKey: KEY, entryId: "c1", choice: "use", model: "openai/other" },
      respond,
      client: OWNER,
      context: {},
    } as never);
    expect(respond).toHaveBeenCalledWith(false, undefined, expect.objectContaining({ code: "INVALID_REQUEST" }));
    expectNothingDone();
  });
});
