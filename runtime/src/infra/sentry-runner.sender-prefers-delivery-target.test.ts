import { describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import { runSentryOnce } from "./sentry-runner.js";
import { installHeartbeatRunnerTestRuntime } from "./sentry-runner.test-harness.js";
import { seedMainSessionStore, withTempHeartbeatSandbox } from "./sentry-runner.test-utils.js";

installHeartbeatRunnerTestRuntime({ includeSlack: true });

describe("runSentryOnce", () => {
  it("uses the delivery target as sender when lastTo differs", async () => {
    await withTempHeartbeatSandbox(
      async ({ tmpDir, storePath, replySpy }) => {
        const cfg: PlayerOneConfig = {
          agents: {
            defaults: {
              workspace: tmpDir,
              sentry: {
                every: "5m",
                target: "slack",
                to: "C0A9P2N8QHY",
              },
            },
          },
          session: { store: storePath },
        };

        await seedMainSessionStore(storePath, cfg, {
          lastChannel: "telegram",
          lastProvider: "telegram",
          lastTo: "1644620762",
        });

        replySpy.mockImplementation(async (ctx: { To?: string; From?: string }) => {
          expect(ctx.To).toBe("C0A9P2N8QHY");
          expect(ctx.From).toBe("C0A9P2N8QHY");
          return { text: "ok" };
        });

        const sendSlack = vi.fn().mockResolvedValue({
          messageId: "m1",
          channelId: "C0A9P2N8QHY",
        });

        await runSentryOnce({
          cfg,
          deps: {
            slack: sendSlack,
            getQueueSize: () => 0,
            nowMs: () => 0,
          },
        });

        expect(sendSlack).toHaveBeenCalled();
      },
      { prefix: "player-one-hb-" },
    );
  });
});
