import "./isolated-agent.mocks.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { withTempHome as withTempHomeBase } from "../../test/helpers/temp-home.js";
import * as modelSelection from "../agents/model-selection.js";
import { runEmbeddedPiAgent } from "../agents/pi-embedded.js";
import { runSubagentAnnounceFlow } from "../agents/subagent-announce.js";
import type { CliDeps } from "../cli/deps.js";
import { runCronIsolatedAgentTurn } from "./isolated-agent.js";
import { makeCfg, makeJob, writeSessionStore } from "./isolated-agent.test-harness.js";
import { setupIsolatedAgentTurnMocks } from "./isolated-agent.test-setup.js";
import { buildCronJobLabel, buildQuietCronRunNotice } from "./isolated-agent/helpers.js";
import type { CronDelivery } from "./types.js";

// makeJob() is id "job-1" / name "job-1", so the notice names that schedule.
const QUIET_NOTICE = buildQuietCronRunNotice(buildCronJobLabel({ id: "job-1", name: "job-1" }));

async function withTempHome<T>(fn: (home: string) => Promise<T>): Promise<T> {
  return withTempHomeBase(fn, { prefix: "openclaw-cron-quiet-run-" });
}

async function createTelegramFixture(home: string): Promise<{
  storePath: string;
  deps: CliDeps;
}> {
  const storePath = await writeSessionStore(home, {
    lastProvider: "telegram",
    lastChannel: "telegram",
    lastTo: "123",
  });
  const deps: CliDeps = {
    sendMessageSlack: vi.fn(),
    sendMessageWhatsApp: vi.fn(),
    sendMessageTelegram: vi.fn().mockResolvedValue({ messageId: "t1", chatId: "123" }),
    sendMessageDiscord: vi.fn(),
    sendMessageSignal: vi.fn(),
    sendMessageIMessage: vi.fn(),
  };
  return { storePath, deps };
}

function mockPayloads(payloads: Array<Record<string, unknown>>, runLevelError?: string) {
  vi.mocked(runEmbeddedPiAgent).mockResolvedValue({
    payloads,
    meta: {
      durationMs: 5,
      agentMeta: { sessionId: "s", provider: "p", model: "m" },
      ...(runLevelError === undefined
        ? {}
        : { error: { kind: "retry_limit" as const, message: runLevelError } }),
    },
  });
}

async function runScheduledReport(params: {
  home: string;
  storePath: string;
  deps: CliDeps;
  delivery?: CronDelivery;
  deliveryContract?: "cron-owned" | "shared";
  cfg?: ReturnType<typeof makeCfg>;
}) {
  return runCronIsolatedAgentTurn({
    cfg: params.cfg ?? makeCfg(params.home, params.storePath),
    deps: params.deps,
    job: {
      ...makeJob({ kind: "agentTurn", message: "daily status report" }),
      delivery: params.delivery ?? { mode: "announce", channel: "telegram", to: "123" },
    },
    message: "daily status report",
    sessionKey: "cron:job-1",
    lane: "cron",
    deliveryContract: params.deliveryContract,
  });
}

function telegramTexts(deps: CliDeps): string[] {
  return vi
    .mocked(deps.sendMessageTelegram as (...args: unknown[]) => unknown)
    .mock.calls.map((call) => String(call[1]));
}

describe("operator-scheduled cron report on a quiet run (#385)", () => {
  beforeEach(() => {
    vi.spyOn(modelSelection, "resolveThinkingDefault").mockReturnValue("off");
    setupIsolatedAgentTurnMocks({ fast: true });
  });

  it("delivers a nothing-to-report notice when the agent answers with the ack token only", async () => {
    await withTempHome(async (home) => {
      const { storePath, deps } = await createTelegramFixture(home);
      mockPayloads([{ text: "SENTRY_OK" }]);

      const res = await runScheduledReport({ home, storePath, deps });

      expect(res.status).toBe("ok");
      expect(res.delivered).toBe(true);
      expect(res.deliveryAttempted).toBe(true);
      expect(telegramTexts(deps)).toEqual([QUIET_NOTICE]);
    });
  });

  it("accepts the legacy HEARTBEAT_OK token the same way", async () => {
    await withTempHome(async (home) => {
      const { storePath, deps } = await createTelegramFixture(home);
      mockPayloads([{ text: "HEARTBEAT_OK" }]);

      const res = await runScheduledReport({ home, storePath, deps });

      expect(res.delivered).toBe(true);
      expect(telegramTexts(deps)).toEqual([QUIET_NOTICE]);
    });
  });

  it("delivers the agent's own quiet narration instead of the raw ack token", async () => {
    await withTempHome(async (home) => {
      const { storePath, deps } = await createTelegramFixture(home);
      mockPayloads([
        { text: "Checked inbox and calendar. Nothing actionable yet." },
        { text: "HEARTBEAT_OK" },
      ]);

      const res = await runScheduledReport({ home, storePath, deps });

      expect(res.status).toBe("ok");
      expect(res.delivered).toBe(true);
      expect(telegramTexts(deps)).toEqual(["Checked inbox and calendar. Nothing actionable yet."]);
      expect(runSubagentAnnounceFlow).not.toHaveBeenCalled();
    });
  });

  it("never leaks the internal ack token into the delivered message", async () => {
    await withTempHome(async (home) => {
      const { storePath, deps } = await createTelegramFixture(home);
      mockPayloads([{ text: "SENTRY_OK — queue is empty." }]);

      await runScheduledReport({ home, storePath, deps });

      const [text] = telegramTexts(deps);
      expect(text).toBe("— queue is empty.");
      expect(text).not.toContain("SENTRY_OK");
    });
  });

  it("delivers a notice when the run produced no payload at all", async () => {
    await withTempHome(async (home) => {
      const { storePath, deps } = await createTelegramFixture(home);
      mockPayloads([]);

      const res = await runScheduledReport({ home, storePath, deps });

      expect(res.status).toBe("ok");
      expect(res.delivered).toBe(true);
      expect(telegramTexts(deps)).toEqual([QUIET_NOTICE]);
    });
  });

  it("stays silent when the schedule opts out with deliverWhenQuiet: false", async () => {
    await withTempHome(async (home) => {
      const { storePath, deps } = await createTelegramFixture(home);
      mockPayloads([{ text: "SENTRY_OK" }]);

      const res = await runScheduledReport({
        home,
        storePath,
        deps,
        delivery: {
          mode: "announce",
          channel: "telegram",
          to: "123",
          deliverWhenQuiet: false,
        },
      });

      expect(res.status).toBe("ok");
      expect(res.delivered).toBe(false);
      expect(deps.sendMessageTelegram).not.toHaveBeenCalled();
    });
  });

  it("keeps quiet suppression for shared (hook-triggered) runs by default", async () => {
    await withTempHome(async (home) => {
      const { storePath, deps } = await createTelegramFixture(home);
      mockPayloads([{ text: "SENTRY_OK" }]);

      const res = await runScheduledReport({
        home,
        storePath,
        deps,
        deliveryContract: "shared",
      });

      expect(res.status).toBe("ok");
      expect(res.delivered).toBe(false);
      expect(deps.sendMessageTelegram).not.toHaveBeenCalled();
    });
  });

  it("lets a shared run opt in to quiet delivery", async () => {
    await withTempHome(async (home) => {
      const { storePath, deps } = await createTelegramFixture(home);
      mockPayloads([{ text: "SENTRY_OK" }]);

      const res = await runScheduledReport({
        home,
        storePath,
        deps,
        deliveryContract: "shared",
        delivery: {
          mode: "announce",
          channel: "telegram",
          to: "123",
          deliverWhenQuiet: true,
        },
      });

      expect(res.delivered).toBe(true);
      expect(telegramTexts(deps)).toEqual([QUIET_NOTICE]);
    });
  });

  it("does not invent a quiet notice for a run that errored without output", async () => {
    await withTempHome(async (home) => {
      const { storePath, deps } = await createTelegramFixture(home);
      mockPayloads([], "provider exploded");

      const res = await runScheduledReport({ home, storePath, deps });

      expect(res.status).toBe("error");
      expect(deps.sendMessageTelegram).not.toHaveBeenCalled();
    });
  });

  it("does not invent a quiet notice when the agent declared a task failure", async () => {
    await withTempHome(async (home) => {
      const { storePath, deps } = await createTelegramFixture(home);
      mockPayloads([{ text: "TASK FAILED: could not reach the API. SENTRY_OK" }]);

      const res = await runScheduledReport({ home, storePath, deps });

      expect(res.status).toBe("error");
      expect(telegramTexts(deps)).not.toContain(QUIET_NOTICE);
    });
  });

  it("leaves delivery untouched when the job never requested one", async () => {
    await withTempHome(async (home) => {
      const { storePath, deps } = await createTelegramFixture(home);
      mockPayloads([{ text: "SENTRY_OK" }]);

      const res = await runScheduledReport({
        home,
        storePath,
        deps,
        delivery: { mode: "none" },
      });

      expect(res.status).toBe("ok");
      expect(res.delivered).toBeUndefined();
      expect(deps.sendMessageTelegram).not.toHaveBeenCalled();
    });
  });
});
