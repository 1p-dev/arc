import { afterEach, describe, expect, it, vi } from "vitest";
import * as replyModule from "../auto-reply/reply.js";
import type { GetReplyOptions } from "../auto-reply/types.js";
import type { PlayerOneConfig } from "../config/config.js";
import { resolveMainSessionKey } from "../config/sessions.js";
import { runSentryOnce } from "./sentry-runner.js";
import { seedSessionStore, withTempHeartbeatSandbox } from "./sentry-runner.test-utils.js";

const delivery = vi.hoisted(() => ({ fails: false }));
vi.mock("./outbound/deliver.js", () => ({
  deliverOutboundPayloads: vi.fn(async () => {
    if (delivery.fails) {
      throw new Error("ECONNRESET while sending");
    }
    return undefined;
  }),
}));

afterEach(() => {
  vi.restoreAllMocks();
  delivery.fails = false;
});

// A wake whose turn fails says whether the turn had already used a tool that can change things, so a one-time task
// that woke the chat is not woken again (`cron/service/timer.ts`).
describe("runSentryOnce reports a failed run that had acted", () => {
  async function failingWake(toolStarts: Array<{ name: string; onlyReads?: boolean }>) {
    return withTempHeartbeatSandbox(
      async ({ tmpDir, storePath }) => {
        const cfg: PlayerOneConfig = {
          agents: { defaults: { workspace: tmpDir, sentry: { every: "5m", target: "whatsapp" } } },
          channels: { whatsapp: { allowFrom: ["*"] } },
          session: { store: storePath },
        };
        await seedSessionStore(storePath, resolveMainSessionKey(cfg), {
          lastChannel: "whatsapp",
          lastProvider: "whatsapp",
          lastTo: "+1555",
        });
        vi.spyOn(replyModule, "getReplyFromConfig").mockImplementation(async (_ctx, opts?: GetReplyOptions) => {
          for (const start of toolStarts) {
            await opts?.onToolStart?.({
              name: start.name,
              phase: "start",
              ...(start.onlyReads ? { onlyReads: true } : {}),
            });
          }
          throw new Error("429 rate limit exceeded");
        });
        return await runSentryOnce({ cfg, deps: { getQueueSize: () => 0, nowMs: () => 0 } });
      },
      { prefix: "player-one-hb-acted-" },
    );
  }

  it("says so after a tool that may change something", async () => {
    expect(await failingWake([{ name: "read", onlyReads: true }, { name: "message" }])).toMatchObject({
      status: "failed",
      acted: true,
    });
  });

  it("control: says nothing of the kind when every tool only read", async () => {
    const result = await failingWake([{ name: "read", onlyReads: true }]);
    expect(result).toMatchObject({ status: "failed" });
    expect(result).not.toHaveProperty("acted");
  });

  async function wake(reply: (opts?: GetReplyOptions) => Promise<unknown>, onActed = vi.fn()) {
    const result = await withTempHeartbeatSandbox(
      async ({ tmpDir, storePath }) => {
        const cfg: PlayerOneConfig = {
          agents: { defaults: { workspace: tmpDir, sentry: { every: "5m", target: "whatsapp" } } },
          channels: { whatsapp: { allowFrom: ["*"] } },
          session: { store: storePath },
        };
        await seedSessionStore(storePath, resolveMainSessionKey(cfg), {
          lastChannel: "whatsapp",
          lastProvider: "whatsapp",
          lastTo: "+1555",
        });
        vi.spyOn(replyModule, "getReplyFromConfig").mockImplementation(
          async (_ctx, opts?: GetReplyOptions) => (await reply(opts)) as never,
        );
        return await runSentryOnce({ cfg, deps: { getQueueSize: () => 0, nowMs: () => 0 }, onActed });
      },
      { prefix: "player-one-hb-acted-" },
    );
    return { result, onActed };
  }

  it("marks the task as the turn acts, and a reply that then cannot be sent fails as having acted", async () => {
    delivery.fails = true;
    const { result, onActed } = await wake(async (opts) => {
      await opts?.onToolStart?.({ name: "message", phase: "start" });
      await opts?.onToolStart?.({ name: "write", phase: "start" });
      return { text: "Sent the invoices." };
    });
    expect(onActed).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ status: "failed", acted: true });
  });

  it("counts a command-line model chosen for the turn as acting", async () => {
    const { onActed } = await wake(async (opts) => {
      opts?.onModelSelected?.({ provider: "claude-cli", model: "opus", thinkLevel: undefined } as never);
      return { text: "done" };
    });
    expect(onActed).toHaveBeenCalledTimes(1);
  });

  it("control: a turn that only read is not marked", async () => {
    const { onActed } = await wake(async (opts) => {
      await opts?.onToolStart?.({ name: "read", phase: "start", onlyReads: true });
      return { text: "done" };
    });
    expect(onActed).not.toHaveBeenCalled();
  });
});
