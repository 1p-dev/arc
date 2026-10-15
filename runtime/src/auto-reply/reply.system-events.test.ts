import "./reply.directive.directive-behavior.e2e-mocks.js";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { withTempHome as withTempHomeBase } from "../../test/helpers/temp-home.js";
import type { PlayerOneConfig } from "../config/config.js";
import { enqueueSystemEvent, peekSystemEvents, resetSystemEventsForTest } from "../infra/system-events.js";
import type { InboundSystemEntry } from "../sessions/system-entry.js";
import { DEFAULT_TEST_MODEL_CATALOG, loadModelCatalog } from "./reply.directive.directive-behavior.e2e-harness.js";
import { runEmbeddedPiAgentMock } from "./reply.directive.directive-behavior.e2e-mocks.js";
import { getReplyFromConfig } from "./reply.js";
import { seedReplyRouting } from "./reply.test-harness.js";

// A queued system event (a reaction, a settings change, a channel's notice) is
// the runtime's, never the sender's. Until 2026-10-02 the drained events were
// prefixed to the next message, so the transcript stored them as the sender's
// words and the web chat drew the message as a system card showing only the
// first event. The runner persists `prompt` as the sender's row, so the prompt
// is what must stay clean.

type SeenRun = { prompt?: string; inboundSystemEntries?: InboundSystemEntry[] };

const SESSION_KEY = "agent:main:whatsapp:direct:+1001";

async function captureRun(body: string, beforeRun: () => void): Promise<SeenRun> {
  return withTempHomeBase(
    async (home) => {
      runEmbeddedPiAgentMock.mockReset();
      resetSystemEventsForTest();
      vi.mocked(loadModelCatalog).mockResolvedValue(DEFAULT_TEST_MODEL_CATALOG);
      seedReplyRouting(home);
      const cfg = {
        agents: { defaults: { workspace: path.join(home, "player-one") } },
        channels: { whatsapp: { allowFrom: ["*"] } },
        session: { store: path.join(home, "sessions.json") },
      } as unknown as PlayerOneConfig;
      let seen: SeenRun = {};
      runEmbeddedPiAgentMock.mockImplementation(async (params: SeenRun) => {
        seen = { prompt: params.prompt, inboundSystemEntries: params.inboundSystemEntries };
        return {
          payloads: [{ text: "ok" }],
          meta: { durationMs: 5, agentMeta: { sessionId: "s", provider: "p", model: "m" } },
        };
      });
      beforeRun();
      const res = await getReplyFromConfig(
        { Body: body, From: "+1001", To: "+2000", SessionKey: SESSION_KEY, Provider: "whatsapp", ChatType: "direct" },
        {},
        cfg,
      );
      expect(Array.isArray(res) ? res[0]?.text : res?.text).toBe("ok");
      return seen;
    },
    {
      env: { PLAYER_ONE_BUNDLED_SKILLS_DIR: (home) => path.join(home, "bundled-skills") },
      prefix: "player-one-sysevents-",
    },
  );
}

describe("a queued system event, as the transcript stores the next message", () => {
  it("is written as a typed entry before the turn, and the sender's message keeps only their words", async () => {
    const seen = await captureRun("are you there?", () => {
      enqueueSystemEvent("Reaction added: :thumbsup: on message 42", { sessionKey: SESSION_KEY });
      expect(peekSystemEvents(SESSION_KEY)).toHaveLength(1);
    });

    // Property first: the row stored as the sender's carries no runtime event.
    expect(seen.prompt).not.toContain("Reaction added");
    expect(seen.prompt).not.toMatch(/^System:/m);
    expect(seen.prompt).toContain("are you there?");
    // The model still reads the event, in the entry written just before the turn.
    const entry = seen.inboundSystemEntries?.find((candidate) => candidate.type === "system-events");
    expect(entry?.text).toMatch(/^System: \[[^\]]+\] Reaction added: :thumbsup: on message 42$/m);
    expect(entry?.idempotencyKey).toBe("system-events");
    // The web chat shows it as a line of its own, from the entry's data.
    expect(entry?.data).toEqual({
      events: [{ at: expect.any(Number), text: "Reaction added: :thumbsup: on message 42" }],
    });
    // Drained once: the next turn does not see it again.
    expect(peekSystemEvents(SESSION_KEY)).toEqual([]);
  });

  it("tells the model about a model switch, and leaves showing it to the switch divider", async () => {
    const seen = await captureRun("carry on", () => {
      enqueueSystemEvent("Model switched to anthropic/claude-opus-4-1.", {
        sessionKey: SESSION_KEY,
        contextKey: "model:anthropic/claude-opus-4-1",
      });
      enqueueSystemEvent("Thinking level set to high.", { sessionKey: SESSION_KEY, contextKey: "mode:thinking" });
      enqueueSystemEvent("Fast mode enabled.", { sessionKey: SESSION_KEY, contextKey: "mode:fast" });
    });

    const entry = seen.inboundSystemEntries?.find((candidate) => candidate.type === "system-events");
    expect(entry?.text).toContain("Model switched to anthropic/claude-opus-4-1.");
    expect(entry?.text).toContain("Thinking level set to high.");
    // The divider is drawn from the transcript's model_change record; no second line for it.
    const shown = (entry?.data as { events?: Array<{ text: string }> } | undefined)?.events ?? [];
    expect(shown.map((event) => event.text)).toEqual(["Fast mode enabled."]);
    expect(seen.prompt).not.toContain("Model switched");
  });

  it("writes no entry when nothing was queued", async () => {
    const seen = await captureRun("hello", () => undefined);
    expect(seen.prompt).toContain("hello");
    expect(seen.inboundSystemEntries?.some((entry) => entry.type === "system-events") ?? false).toBe(false);
  });
});
