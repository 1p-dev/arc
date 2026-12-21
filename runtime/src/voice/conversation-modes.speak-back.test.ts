import { beforeEach, describe, expect, it, vi } from "vitest";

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

// Doubled at the modules `conversation-modes.ts` imports, not at a seam: chunk
// 12 moved this code into the runtime, so a double aimed at
// `player-one/plugin-sdk/*` would be inert and the suite would pass regardless.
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

import {
  buildConversationModeContext,
  getSpeakBackMode,
  setSpeakBackMode,
  shouldUseSpeakBackMode,
} from "./conversation-modes.js";

describe("conversation Speak back mode", () => {
  beforeEach(() => {
    deliverModeEntry.mockClear();
    entries.clear();
    SessionStore.get.mockClear();
    SessionStore.update.mockClear();
    hasActiveVoiceCall.mockReset();
    hasActiveVoiceCall.mockReturnValue(false);
  });

  it("persists the mode and records a typed transition", async () => {
    const sessionKey = `agent:main:test-speak-back-${crypto.randomUUID()}`;
    entries.set(sessionKey, { sessionId: "session-1", updatedAt: 1 });
    const result = await setSpeakBackMode({
      agentId: "main",
      sessionKey,
      enabled: true,
      activationId: "activation-1",
    });

    expect(result).toEqual({ enabled: true, changed: true, activationId: "activation-1" });
    expect(entries.get(sessionKey)?.conversationModes).toEqual(["speak-back"]);
    expect(deliverModeEntry).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey,
        type: "mode-change",
        rollupKey: "mode:speak-back",
        modelContextLimit: 1,
        data: expect.objectContaining({
          source: "conversation-mode",
          mode: "speak-back",
          enabled: true,
        }),
      }),
    );
    expect(buildConversationModeContext("main", sessionKey)).toContain("Active conversation mode: Speak back");
    expect(getSpeakBackMode("main", sessionKey).enabled).toBe(true);
  });

  it("clears the mode and records the matching off transition", async () => {
    const sessionKey = `agent:main:test-speak-back-${crypto.randomUUID()}`;
    entries.set(sessionKey, { sessionId: "session-2", updatedAt: 1 });
    await setSpeakBackMode({
      agentId: "main",
      sessionKey,
      enabled: true,
      activationId: "activation-2",
    });
    deliverModeEntry.mockClear();

    const result = await setSpeakBackMode({
      agentId: "main",
      sessionKey,
      enabled: false,
      activationId: "activation-2",
    });

    expect(result).toEqual({ enabled: false, changed: true });
    expect(entries.get(sessionKey)?.conversationModes).toEqual([]);
    expect(deliverModeEntry).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "mode-change",
        rollupKey: "mode:speak-back",
        modelContextLimit: 1,
        data: expect.objectContaining({ mode: "speak-back", enabled: false }),
      }),
    );
    expect(buildConversationModeContext("main", sessionKey)).toBeUndefined();
  });

  it("pauses Speak back while live voice owns the conversation", async () => {
    const sessionKey = `agent:main:test-speak-back-${crypto.randomUUID()}`;
    entries.set(sessionKey, {
      sessionId: "session-live-voice",
      updatedAt: 1,
      conversationModes: ["speak-back"],
    });
    hasActiveVoiceCall.mockReturnValue(true);

    expect(getSpeakBackMode("main", sessionKey).enabled).toBe(true);
    expect(shouldUseSpeakBackMode("main", sessionKey)).toBe(false);
    expect(buildConversationModeContext("main", sessionKey)).toContain("Live voice is active; Speak back is paused");
    expect(buildConversationModeContext("main", sessionKey)).toContain("Do not call audio_say");

    hasActiveVoiceCall.mockReturnValue(false);
    expect(shouldUseSpeakBackMode("main", sessionKey)).toBe(true);
    expect(buildConversationModeContext("main", sessionKey)).toContain("Active conversation mode: Speak back");
  });

  it("bridges a new chat until its session row can store the mode", async () => {
    vi.useFakeTimers();
    const sessionKey = `agent:main:test-speak-back-${crypto.randomUUID()}`;

    try {
      const result = await setSpeakBackMode({
        agentId: "main",
        sessionKey,
        enabled: true,
        activationId: "activation-new-chat",
      });

      expect(result).toEqual({
        enabled: true,
        changed: true,
        activationId: "activation-new-chat",
      });
      expect(buildConversationModeContext("main", sessionKey)).toContain("Active conversation mode: Speak back");
      expect(deliverModeEntry).not.toHaveBeenCalled();

      entries.set(sessionKey, { sessionId: "session-new-chat", updatedAt: 1 });
      await vi.advanceTimersByTimeAsync(10_000);

      expect(entries.get(sessionKey)?.conversationModes).toEqual(["speak-back"]);
      expect(deliverModeEntry).toHaveBeenCalledTimes(1);
    } finally {
      await setSpeakBackMode({
        agentId: "main",
        sessionKey,
        enabled: false,
        activationId: "activation-new-chat",
      });
      vi.useRealTimers();
    }
  });
});
