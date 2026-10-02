import "./reply.directive.directive-behavior.e2e-mocks.js";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { withTempHome as withTempHomeBase } from "../../test/helpers/temp-home.js";
import type { EasyConfig } from "../config/config.js";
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
        agents: { defaults: { workspace: path.join(home, "openclaw") } },
        channels: { whatsapp: { allowFrom: ["*"] } },
        session: { store: path.join(home, "sessions.json") },
      } as unknown as EasyConfig;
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
    { env: { EASY_BUNDLED_SKILLS_DIR: (home) => path.join(home, "bundled-skills") }, prefix: "easy-sysevents-" },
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
    // Drained once: the next turn does not see it again.
    expect(peekSystemEvents(SESSION_KEY)).toEqual([]);
  });

  it("writes no entry when nothing was queued", async () => {
    const seen = await captureRun("hello", () => undefined);
    expect(seen.prompt).toContain("hello");
    expect(seen.inboundSystemEntries?.some((entry) => entry.type === "system-events") ?? false).toBe(false);
  });
});
