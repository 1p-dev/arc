import "./reply.directive.directive-behavior.e2e-mocks.js";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { formatTerminalModelFailureForUser, noConnectedProviderFailure } from "../agents/model-fallback-failure.js";
import { flushRouterCaches } from "../agents/routing/router.js";
import { closeRoutingStore } from "../agents/routing/store.js";
import type { PlayerOneConfig } from "../config/config.js";
import { DEFAULT_TEST_MODEL_CATALOG, loadModelCatalog } from "./reply.directive.directive-behavior.e2e-harness.js";
import { runEmbeddedPiAgentMock } from "./reply.directive.directive-behavior.e2e-mocks.js";
import { getReplyFromConfig } from "./reply.js";
import { createTempHomeHarness } from "./reply.test-harness.js";

const { withTempHome } = createTempHomeHarness({ prefix: "player-one-no-provider-reply-" });

/**
 * A channel message on an instance with no provider connected: nothing is
 * pinned or routed, so there is no model to run on. The reply refuses before
 * anything is dispatched, with the terminal failure every turn path gives
 * (the auth arm, naming no provider), and never picks a model written in code.
 */
describe("a reply with no provider connected", () => {
  beforeEach(() => {
    vi.stubEnv("PLAYER_ONE_TEST_FAST", "1");
    runEmbeddedPiAgentMock.mockReset();
    vi.mocked(loadModelCatalog).mockReset();
    vi.mocked(loadModelCatalog).mockResolvedValue(DEFAULT_TEST_MODEL_CATALOG);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("refuses before dispatch and names no provider", async () => {
    await withTempHome(async (home) => {
      // A fresh, empty routing store for this case (the harness points the
      // store at the case's home): nothing routes.
      closeRoutingStore();
      flushRouterCaches();
      const cfg = {
        agents: { defaults: { workspace: path.join(home, "player-one") } },
        channels: { whatsapp: { allowFrom: ["*"] } },
        // The owner reads the reason; anyone else gets a neutral sentence.
        commands: { ownerAllowFrom: ["+1222"] },
        session: { store: path.join(home, "sessions.json") },
      } as PlayerOneConfig;

      const res = await getReplyFromConfig(
        {
          Body: "hello",
          BodyForAgent: "hello",
          RawBody: "hello",
          From: "+1222",
          To: "+1999",
          ChatType: "direct",
          Provider: "whatsapp",
          Surface: "whatsapp",
          CommandAuthorized: true,
        },
        {},
        cfg,
      );

      const replies = Array.isArray(res) ? res : [res];
      expect(replies.map((reply) => reply?.text)).toEqual([
        formatTerminalModelFailureForUser(noConnectedProviderFailure()),
      ]);
      expect(runEmbeddedPiAgentMock).not.toHaveBeenCalled();
    });
  });
});
