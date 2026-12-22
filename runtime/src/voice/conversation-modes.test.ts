/**
 * Characterisation pins for the speak-back conversation mode.
 *
 * Written against `plugin/src/conversation-modes.ts` before chunk 12 moved it
 * here. The tests-lane `conversation-modes` suite pins the enable/disable round
 * trip, the live-voice precedence and the new-chat bridge; this file pins what
 * nothing covered and what a move could silently change: the three
 * prompt-visible texts byte for byte, the tool and skill names the mode
 * forces, the activation id the UI round-trips, the idempotency key grammar,
 * the "already in that state" path that must NOT write a second entry, and the
 * per-agent store path the mode reads and writes.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const { deliverModeEntry, entries, hasActiveVoiceCall, SessionStore } = vi.hoisted(() => {
  const entries = new Map<string, Record<string, unknown>>();
  return {
    deliverModeEntry: vi.fn(async () => "appended" as const),
    entries,
    hasActiveVoiceCall: vi.fn(() => false),
    SessionStore: {
      get: vi.fn((_storePath: string, sessionKey: string) => entries.get(sessionKey)),
      update: vi.fn(
        async (
          _storePath: string,
          sessionKey: string,
          update: (entry: Record<string, unknown>) => Promise<Record<string, unknown> | null>,
        ) => {
          const existing = entries.get(sessionKey);
          if (!existing) {
            return null;
          }
          const patch = await update(existing);
          if (!patch) {
            return existing;
          }
          const next = { ...existing, ...patch };
          entries.set(sessionKey, next);
          return next;
        },
      ),
    },
  };
});

// Doubled at the modules this one imports, not at a seam: a double aimed one
// level off is inert, and the suite then passes for the wrong reason.
vi.mock("../config/sessions.js", async (importOriginal) => ({
  // Partial, not wholesale: the unit-fast lane runs --isolate=false, so a
  // factory that REPLACES this high-traffic barrel blanks every export a
  // fork-sharing sibling needs (the wholesale-module-mocks ratchet).
  ...(await importOriginal<typeof import("../config/sessions.js")>()),
  SessionStore,
}));
// The mode entry goes through the passive helper (steered into a running turn,
// else appended in the session lane); `conversation-modes.delivery.test.ts`
// runs the real one against a live transcript.
vi.mock("../agents/session-input/passive-entry.runtime.js", () => ({ deliverPassiveSystemEntry: deliverModeEntry }));
vi.mock("./sessions.js", () => ({ hasActiveVoiceCall }));

// The store path is resolved through the canon, which reads the environment.
// Overriding it here keeps the path assertion deterministic AND proves the
// canon is on the path: a hardcoded state directory would ignore this.
const STATE_DIR = "/state-under-test";
let previousStateDir: string | undefined;
beforeAll(() => {
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = STATE_DIR;
});
afterAll(() => {
  if (previousStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  }
});

import {
  buildConversationModeContext,
  getSpeakBackMode,
  isSpeakBackModeActive,
  setSpeakBackMode,
  shouldUseSpeakBackMode,
  SPEAK_BACK_MODE,
  SPEAK_BACK_SKILL,
  SPEAK_BACK_STANDING_CONTEXT,
  SPEAK_BACK_TOOL,
  withoutSpeakBackStandingContext,
} from "./conversation-modes.js";

let seq = 0;
function uniqueKey(label: string): string {
  seq += 1;
  return `agent:main:pin-${label}-${seq}-${Math.random().toString(36).slice(2, 8)}`;
}

describe("speak-back mode contract", () => {
  beforeEach(() => {
    deliverModeEntry.mockClear();
    entries.clear();
    SessionStore.get.mockClear();
    SessionStore.update.mockClear();
    hasActiveVoiceCall.mockReset();
    hasActiveVoiceCall.mockReturnValue(false);
  });

  it("names the mode, its skill and the tool it forces", () => {
    // The mode string is persisted in `conversationModes` and sent by the UI;
    // the tool name is what tools-visibility forces into the turn allow-list
    // and the skill is what skills-visibility loads. All three are contracts.
    expect(SPEAK_BACK_MODE).toBe("speak-back");
    expect(SPEAK_BACK_SKILL).toBe("audio-respond");
    expect(SPEAK_BACK_TOOL).toBe("audio_say");
  });

  it("reads and writes the mode in the agent's own session store", () => {
    const sessionKey = uniqueKey("path");
    entries.set(sessionKey, { sessionId: "s" });
    isSpeakBackModeActive("support", sessionKey);
    expect(SessionStore.get).toHaveBeenCalledWith(`${STATE_DIR}/agents/support/sessions/sessions.json`, sessionKey);
  });

  it("survives a store that throws instead of reporting the mode on", () => {
    const sessionKey = uniqueKey("throws");
    SessionStore.get.mockImplementationOnce(() => {
      throw new Error("store unavailable");
    });
    expect(isSpeakBackModeActive("main", sessionKey)).toBe(false);
    // Control: the same key reads true when the store answers.
    entries.set(sessionKey, { sessionId: "s", conversationModes: ["speak-back"] });
    expect(isSpeakBackModeActive("main", sessionKey)).toBe(true);
  });

  it("pins the mode-on entry the model sees", async () => {
    const sessionKey = uniqueKey("ontext");
    entries.set(sessionKey, { sessionId: "s" });
    await setSpeakBackMode({ agentId: "main", sessionKey, enabled: true, activationId: "act-on" });

    expect(deliverModeEntry).toHaveBeenCalledWith({
      sessionKey,
      type: "mode-change",
      severity: "info",
      text:
        "Speak back is on: replies in this chat will include audio. " +
        "[e:INSTRUCTIONS] Speak-back mode is active. For every webchat reply, decide the exact " +
        "wording, call audio_say first with that text and wait for the tool result. The chat shows " +
        "those words in a voice quote under the player; reply text is only for anything you add, " +
        "such as detail, a list or a link. Continue until a later mode-change entry says " +
        "speak-back is off. Live voice mode takes precedence: while a live voice call is active, " +
        "do not call audio_say; follow channel-voice instead. Speak back resumes after the call " +
        "ends if it remains enabled. [/e:INSTRUCTIONS]",
      rollupKey: "mode:speak-back",
      modelContextLimit: 1,
      data: {
        source: "conversation-mode",
        mode: "speak-back",
        enabled: true,
        activationId: "act-on",
      },
      idempotencyKey: "mode:speak-back:on:act-on",
    });
  });

  it("pins the mode-off entry the model sees", async () => {
    const sessionKey = uniqueKey("offtext");
    entries.set(sessionKey, { sessionId: "s", conversationModes: ["speak-back"] });
    await setSpeakBackMode({ agentId: "main", sessionKey, enabled: false, activationId: "act-off" });

    expect(deliverModeEntry).toHaveBeenCalledWith(
      expect.objectContaining({
        text:
          "Speak back is off: replies in this chat will use text unless audio is requested. " +
          "[e:INSTRUCTIONS] Speak-back mode is inactive. Do not call audio_say automatically; use " +
          "inline audio only when the operator explicitly asks for it or the answer is genuinely " +
          "better heard. [/e:INSTRUCTIONS]",
        idempotencyKey: "mode:speak-back:off:act-off",
      }),
    );
  });

  it("drops exactly the Speak back block from a trailing context once the reply is spoken (#748)", () => {
    const sessionKey = uniqueKey("drop");
    entries.set(sessionKey, { sessionId: "s", conversationModes: ["speak-back"] });
    const block = buildConversationModeContext("main", sessionKey)!;
    expect(block).toBe(SPEAK_BACK_STANDING_CONTEXT);

    const surfaces = "[Active surfaces: webchat]\nA line of its own.";
    const jobs = '[Job "x" status: 1 pending]';
    expect(withoutSpeakBackStandingContext([surfaces, block, jobs].join("\n\n"))).toBe([surfaces, jobs].join("\n\n"));
    expect(withoutSpeakBackStandingContext(block)).toBe("");

    // Live voice's precedence line is not the Speak back block: it stays.
    hasActiveVoiceCall.mockReturnValue(true);
    const paused = buildConversationModeContext("main", sessionKey)!;
    expect(withoutSpeakBackStandingContext([surfaces, paused].join("\n\n"))).toBe([surfaces, paused].join("\n\n"));
    hasActiveVoiceCall.mockReturnValue(false);
  });

  it("pins the two standing prompt lines", () => {
    const sessionKey = uniqueKey("context");
    entries.set(sessionKey, { sessionId: "s", conversationModes: ["speak-back"] });

    expect(buildConversationModeContext("main", sessionKey)).toBe(
      [
        "[Active conversation mode: Speak back]",
        "Call audio_say once, first, with the exact reply wording and wait for it to finish. The chat shows those words in a voice quote under the player; reply text is only for anything you add. Once audio_say has returned for this reply, do not call it again.",
        "The audio-respond skill and audio_say tool are loaded for this mode.",
      ].join("\n"),
    );

    hasActiveVoiceCall.mockReturnValue(true);
    expect(buildConversationModeContext("main", sessionKey)).toBe(
      [
        "[Conversation mode precedence: Live voice is active; Speak back is paused]",
        "Do not call audio_say or create an inline player during the call. Follow channel-voice.",
        "Speak back resumes after live voice ends if it remains enabled for this chat.",
      ].join("\n"),
    );

    // Off for this chat: no standing line at all, live call or not.
    const quiet = uniqueKey("context-off");
    entries.set(quiet, { sessionId: "s" });
    expect(buildConversationModeContext("main", quiet)).toBeUndefined();
  });

  it("writes no second entry when the store already holds the mode", async () => {
    const sessionKey = uniqueKey("present");
    entries.set(sessionKey, { sessionId: "s", conversationModes: ["speak-back"] });
    const result = await setSpeakBackMode({
      agentId: "main",
      sessionKey,
      enabled: true,
      activationId: "act-present",
    });
    expect(result).toEqual({ enabled: true, changed: false, activationId: "act-present" });
    expect(deliverModeEntry).not.toHaveBeenCalled();
    // Control: the same call on a chat that is OFF does write one.
    const fresh = uniqueKey("present-control");
    entries.set(fresh, { sessionId: "s" });
    await setSpeakBackMode({ agentId: "main", sessionKey: fresh, enabled: true });
    expect(deliverModeEntry).toHaveBeenCalledTimes(1);
  });

  it("reports off with no entry and no write when the chat was already off", async () => {
    const sessionKey = uniqueKey("alreadyoff");
    entries.set(sessionKey, { sessionId: "s" });
    const result = await setSpeakBackMode({ agentId: "main", sessionKey, enabled: false });
    expect(result).toEqual({ enabled: false, changed: false });
    expect(deliverModeEntry).not.toHaveBeenCalled();
    expect(SessionStore.update).not.toHaveBeenCalled();
  });

  it("returns the activation id only to the agent that owns the pending record", async () => {
    vi.useFakeTimers();
    const sessionKey = uniqueKey("activation");
    // No session row yet: the record stays pending on the process-global slot,
    // and the enable retries are armed. Fake timers keep them out of teardown.
    await setSpeakBackMode({
      agentId: "main",
      sessionKey,
      enabled: true,
      activationId: "act-owner",
    });
    try {
      expect(getSpeakBackMode("main", sessionKey)).toEqual({
        enabled: true,
        activationId: "act-owner",
      });
      // Another agent on the same chat key sees neither the mode nor the id.
      expect(getSpeakBackMode("support", sessionKey)).toEqual({ enabled: false });
    } finally {
      await setSpeakBackMode({ agentId: "main", sessionKey, enabled: false });
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("rejects a call without both locators", async () => {
    await expect(setSpeakBackMode({ agentId: "", sessionKey: uniqueKey("nolocator"), enabled: true })).rejects.toThrow(
      "Provide agentId and sessionKey.",
    );
    await expect(setSpeakBackMode({ agentId: "main", sessionKey: "  ", enabled: true })).rejects.toThrow(
      "Provide agentId and sessionKey.",
    );
  });

  it("keeps the mode enabled but unused while a live call owns the chat", () => {
    const sessionKey = uniqueKey("precedence");
    entries.set(sessionKey, { sessionId: "s", conversationModes: ["speak-back"] });
    hasActiveVoiceCall.mockReturnValue(true);
    expect(isSpeakBackModeActive("main", sessionKey)).toBe(true);
    expect(shouldUseSpeakBackMode("main", sessionKey)).toBe(false);
    hasActiveVoiceCall.mockReturnValue(false);
    expect(shouldUseSpeakBackMode("main", sessionKey)).toBe(true);
  });
});
