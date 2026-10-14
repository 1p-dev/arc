import "./reply.directive.directive-behavior.e2e-mocks.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import { DEFAULT_TEST_MODEL_CATALOG, loadModelCatalog } from "./reply.directive.directive-behavior.e2e-harness.js";
import { runEmbeddedPiAgentMock } from "./reply.directive.directive-behavior.e2e-mocks.js";
import { createTempHomeHarness, makeReplyConfig } from "./reply.test-harness.js";

const agentMocks = vi.hoisted(() => ({
  webAuthExists: vi.fn().mockResolvedValue(true),
  getWebAuthAgeMs: vi.fn().mockReturnValue(120_000),
  readWebSelfId: vi.fn().mockReturnValue({ e164: "+1999" }),
}));

vi.mock("../../extensions/whatsapp/src/session.js", () => ({
  webAuthExists: agentMocks.webAuthExists,
  getWebAuthAgeMs: agentMocks.getWebAuthAgeMs,
  readWebSelfId: agentMocks.readWebSelfId,
}));

import { getReplyFromConfig } from "./reply.js";

const { withTempHome } = createTempHomeHarness({ prefix: "player-one-no-reset-commands-" });

/**
 * There is no `/new` or `/reset` (operator ruling, 2026-09-24: "i dont want
 * /reset anymore, it's shouldn't be there, or /new either").
 *
 * Through the real reply pipeline, which is what `chat.send` (the operator's own
 * chat in the UI) and every messaging channel run: the operator types either,
 * and the model is handed exactly those words, in the SAME session, with no
 * reset, no greeting prompt and no "New session started" notice. A chat is
 * reset only through `sessions.reset`.
 */
describe("the operator's /new and /reset reach the model as text", () => {
  beforeEach(() => {
    vi.stubEnv("PLAYER_ONE_TEST_FAST", "1");
    runEmbeddedPiAgentMock.mockReset();
    runEmbeddedPiAgentMock.mockResolvedValue({
      payloads: [{ text: "ok" }],
      meta: { durationMs: 1, agentMeta: { sessionId: "s", provider: "p", model: "m" } },
    });
    vi.mocked(loadModelCatalog).mockReset();
    vi.mocked(loadModelCatalog).mockResolvedValue(DEFAULT_TEST_MODEL_CATALOG);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  function operatorTurn(text: string, surface: "webchat" | "whatsapp") {
    return surface === "webchat"
      ? {
          Body: text,
          BodyForAgent: text,
          RawBody: text,
          CommandBody: text,
          BodyForCommands: text,
          SessionKey: "agent:main:main",
          Provider: "webchat",
          Surface: "webchat",
          ChatType: "direct",
          CommandAuthorized: true,
        }
      : {
          Body: text,
          BodyForAgent: text,
          RawBody: text,
          From: "+1222",
          To: "+1999",
          ChatType: "direct",
          Provider: "whatsapp",
          Surface: "whatsapp",
          CommandAuthorized: true,
        };
  }

  function lastRun(): { prompt?: string; sessionId?: string } {
    return (runEmbeddedPiAgentMock.mock.calls.at(-1)?.[0] ?? {}) as { prompt?: string; sessionId?: string };
  }

  it.each([
    ["webchat", "/new"],
    ["webchat", "/reset"],
    ["webchat", "/reset take notes"],
    ["whatsapp", "/new"],
    ["whatsapp", "/NEW keep going"],
  ] as const)("%s: %j runs the model with those words, in the same session", async (surface, text) => {
    await withTempHome(async (home) => {
      const cfg = makeReplyConfig(home) as PlayerOneConfig;

      await getReplyFromConfig(operatorTurn("hello", surface), {}, cfg);
      expect(runEmbeddedPiAgentMock).toHaveBeenCalledTimes(1);
      const firstSessionId = lastRun().sessionId;
      expect(firstSessionId).toBeTruthy();

      const res = await getReplyFromConfig(operatorTurn(text, surface), {}, cfg);

      expect(runEmbeddedPiAgentMock).toHaveBeenCalledTimes(2);
      const run = lastRun();
      expect(run.prompt).toContain(text);
      expect(run.prompt).not.toContain("Session Startup");
      expect(run.sessionId).toBe(firstSessionId);
      const replies = (Array.isArray(res) ? res : [res]).map((reply) => reply?.text ?? "");
      expect(replies.join("\n")).not.toContain("New session started");
      expect(replies).toContain("ok");
    });
  });
});
