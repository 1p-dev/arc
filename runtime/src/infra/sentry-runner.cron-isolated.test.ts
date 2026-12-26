import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as replyModule from "../auto-reply/reply.js";
import { drainSystemEventsEntry } from "../auto-reply/reply/session-system-events.js";
import type { MsgContext } from "../auto-reply/templating.js";
import type { PlayerOneConfig } from "../config/config.js";
import { runSentryOnce } from "./sentry-runner.js";
import {
  seedMainSessionStore,
  setupTelegramHeartbeatPluginRuntimeForTests,
  withTempHeartbeatSandbox,
} from "./sentry-runner.test-utils.js";
import { resolveSystemEventOriginClass } from "./system-event-origin.js";
import { enqueueSystemEvent, peekSystemEventEntries, resetSystemEventsForTest } from "./system-events.js";

/**
 * A scheduled job's event, or a finished command's, is handled by one heartbeat, whether the heartbeat runs on the
 * main chat or on its isolated `<main>:sentry` chat. The run reads the events queued on the chat it runs on, so on the isolated chat
 * the events the prompt was built from move there first; left on main they were read again by every heartbeat.
 */

beforeEach(() => {
  setupTelegramHeartbeatPluginRuntimeForTests();
  resetSystemEventsForTest();
});

afterEach(() => {
  resetSystemEventsForTest();
  vi.restoreAllMocks();
});

const REMINDER = "Reminder: Check Base Scout results";
const EXEC_DONE = "exec finished: deploy succeeded";

async function inSandbox(
  isolatedSession: boolean,
  run: (ctx: { cfg: PlayerOneConfig; sessionKey: string; prompts: MsgContext[]; drained: string[] }) => Promise<void>,
  beforeDrain?: () => "refuse" | void,
) {
  await withTempHeartbeatSandbox(
    async ({ tmpDir, storePath }) => {
      const cfg: PlayerOneConfig = {
        agents: {
          defaults: {
            workspace: tmpDir,
            sentry: { every: "5m", target: "none", ...(isolatedSession ? { isolatedSession: true } : {}) },
          },
        },
        session: { store: storePath },
      };
      const sessionKey = await seedMainSessionStore(storePath, cfg, {
        lastChannel: "telegram",
        lastProvider: "telegram",
        lastTo: "-100155462274",
      });
      const prompts: MsgContext[] = [];
      const drained: string[] = [];
      // What the reply pipeline does with the queue of the chat the run is on.
      vi.spyOn(replyModule, "getReplyFromConfig").mockImplementation(async (ctx) => {
        prompts.push(ctx);
        // A reply that comes back refused (no model to run on) drains nothing.
        if (beforeDrain?.() === "refuse") {
          return { text: "No model to run on", isError: true };
        }
        const entry = await drainSystemEventsEntry({
          cfg,
          sessionKey: ctx.SessionKey!,
          isMainSession: false,
          isNewSession: false,
          runAuthority: ctx.TrustedRunAuthority,
          originClass: resolveSystemEventOriginClass(ctx.InputProvenance?.origin),
        });
        if (entry?.text) {
          drained.push(entry.text);
        }
        return { text: "Done" };
      });
      await run({ cfg, sessionKey, prompts, drained });
    },
    { prefix: "player-one-cron-isolated-" },
  );
}

describe.each([
  { isolatedSession: true, label: "on" },
  { isolatedSession: false, label: "off" },
])("a scheduled job's event with isolatedSession $label", ({ isolatedSession }) => {
  it("is drained by the run that handles it, and not sent again by the next heartbeat", async () => {
    await inSandbox(isolatedSession, async ({ cfg, sessionKey, prompts, drained }) => {
      enqueueSystemEvent(REMINDER, { sessionKey, contextKey: "cron:base-scout" });

      const first = await runSentryOnce({ cfg, agentId: "main", reason: "cron:base-scout" });
      expect(first.status).toBe("ran");
      expect(prompts).toHaveLength(1);
      expect(prompts[0]?.Provider).toBe("cron-event");
      expect(prompts[0]?.Body).toContain(REMINDER);
      expect(prompts[0]?.SessionKey?.endsWith(":sentry")).toBe(isolatedSession);
      expect(drained).toHaveLength(1);
      expect(drained[0]).toContain(REMINDER);
      expect(peekSystemEventEntries(sessionKey)).toEqual([]);

      await runSentryOnce({ cfg, agentId: "main", reason: "interval" });
      await runSentryOnce({ cfg, agentId: "main", reason: "interval" });
      expect(prompts.filter((ctx) => ctx.Provider === "cron-event")).toHaveLength(1);
      expect(drained).toHaveLength(1);
    });
  });

  it("takes the owner-authorised event of a trusted run, and drains it once", async () => {
    await inSandbox(isolatedSession, async ({ cfg, sessionKey, prompts, drained }) => {
      enqueueSystemEvent(REMINDER, { sessionKey, contextKey: "cron:base-scout", runAuthority: "owner" });

      await runSentryOnce({ cfg, agentId: "main", reason: "cron:base-scout" });
      await runSentryOnce({ cfg, agentId: "main", reason: "cron:base-scout" });
      expect(prompts.filter((ctx) => ctx.Provider === "cron-event")).toHaveLength(1);
      expect(prompts[0]?.TrustedRunAuthority).toBe("owner");
      expect(drained).toHaveLength(1);
      expect(peekSystemEventEntries(sessionKey)).toEqual([]);
    });
  });
});

describe.each([
  { isolatedSession: true, label: "on" },
  { isolatedSession: false, label: "off" },
])("a finished command's event with isolatedSession $label", ({ isolatedSession }) => {
  it("is drained by the run that handles it, and not sent again by the next heartbeat", async () => {
    await inSandbox(isolatedSession, async ({ cfg, sessionKey, prompts, drained }) => {
      enqueueSystemEvent(EXEC_DONE, { sessionKey });

      const first = await runSentryOnce({ cfg, agentId: "main", reason: "exec-event" });
      expect(first.status).toBe("ran");
      expect(prompts).toHaveLength(1);
      expect(prompts[0]?.Provider).toBe("exec-event");
      expect(prompts[0]?.SessionKey?.endsWith(":sentry")).toBe(isolatedSession);
      // Same authority as before: none was asked for, and the event is not marked as a trusted one.
      expect(prompts[0]?.TrustedRunAuthority).toBeUndefined();
      expect(drained).toHaveLength(1);
      expect(drained[0]).toContain(EXEC_DONE);
      expect(drained[0]).not.toContain("untrusted");
      expect(peekSystemEventEntries(sessionKey)).toEqual([]);

      await runSentryOnce({ cfg, agentId: "main", reason: "exec-event" });
      await runSentryOnce({ cfg, agentId: "main", reason: "interval" });
      expect(prompts.filter((ctx) => ctx.Provider === "exec-event")).toHaveLength(1);
      expect(drained).toHaveLength(1);
    });
  });

  it("keeps the origin it was queued with", async () => {
    await inSandbox(isolatedSession, async ({ cfg, sessionKey, drained }) => {
      enqueueSystemEvent(EXEC_DONE, { sessionKey, origin: "operator" });

      await runSentryOnce({ cfg, agentId: "main", reason: "exec-event" });
      expect(drained).toHaveLength(1);
      expect(drained[0]).toContain(`System: `);
      expect(drained[0]).toContain(EXEC_DONE);
      expect(peekSystemEventEntries(sessionKey)).toEqual([]);
    });
  });
});

describe("a finished command's event on the isolated chat", () => {
  it("leaves main's other inside events on main, and goes back to main when the run fails before it drains", async () => {
    let failNext = true;
    await inSandbox(
      true,
      async ({ cfg, sessionKey, drained }) => {
        enqueueSystemEvent("Model changed to a-model", { sessionKey, contextKey: "model:a-model" });
        enqueueSystemEvent(EXEC_DONE, { sessionKey });

        const failed = await runSentryOnce({ cfg, agentId: "main", reason: "exec-event" });
        expect(failed.status).toBe("failed");
        expect(peekSystemEventEntries(sessionKey).map((event) => event.text)).toEqual([
          "Model changed to a-model",
          EXEC_DONE,
        ]);
        expect(peekSystemEventEntries(`${sessionKey}:sentry`)).toEqual([]);

        const second = await runSentryOnce({ cfg, agentId: "main", reason: "exec-event" });
        expect(second.status).toBe("ran");
        expect(drained.join("\n")).toContain(EXEC_DONE);
        expect(drained.join("\n")).not.toContain("Model changed");
        expect(peekSystemEventEntries(sessionKey).map((event) => event.text)).toEqual(["Model changed to a-model"]);
        expect(peekSystemEventEntries(`${sessionKey}:sentry`)).toEqual([]);
      },
      () => {
        if (failNext) {
          failNext = false;
          throw new Error("model unavailable");
        }
      },
    );
  });
});

describe("a reply that comes back refused, without throwing", () => {
  it.each([
    {
      label: "a scheduled job's",
      reason: "cron:base-scout",
      kind: "cron-event",
      event: REMINDER,
      contextKey: "cron:x",
    },
    {
      label: "a finished command's",
      reason: "exec-event",
      kind: "exec-event",
      event: EXEC_DONE,
      contextKey: undefined,
    },
  ])("gives $label event back to main, and the next wake handles it once", async (c) => {
    let refuseNext = true;
    await inSandbox(
      true,
      async ({ cfg, sessionKey, prompts, drained }) => {
        enqueueSystemEvent(c.event, { sessionKey, ...(c.contextKey ? { contextKey: c.contextKey } : {}) });
        // Something else already waiting on the isolated chat is not the moved events' to take back.
        enqueueSystemEvent("Other note", { sessionKey: `${sessionKey}:sentry` });

        const refused = await runSentryOnce({ cfg, agentId: "main", reason: c.reason });
        expect(refused.status).toBe("ran");
        expect(drained).toEqual([]);
        expect(peekSystemEventEntries(sessionKey).map((event) => event.text)).toEqual([c.event]);
        expect(peekSystemEventEntries(`${sessionKey}:sentry`).map((event) => event.text)).toEqual(["Other note"]);

        await runSentryOnce({ cfg, agentId: "main", reason: c.reason });
        expect(prompts.filter((ctx) => ctx.Provider === c.kind)).toHaveLength(2);
        expect(drained.filter((text) => text.includes(c.event))).toHaveLength(1);
        expect(peekSystemEventEntries(sessionKey)).toEqual([]);
        expect(peekSystemEventEntries(`${sessionKey}:sentry`)).toEqual([]);
      },
      () => {
        if (refuseNext) {
          refuseNext = false;
          return "refuse";
        }
      },
    );
  });
});

describe("a cron wake with no owner-authorised event on the isolated chat", () => {
  it("moves the job's event and leaves a setting's notice on main", async () => {
    await inSandbox(true, async ({ cfg, sessionKey, prompts, drained }) => {
      enqueueSystemEvent("Model changed to a-model", { sessionKey, contextKey: "model:a-model" });
      enqueueSystemEvent("Fast mode enabled.", { sessionKey, contextKey: "mode:fast" });
      // An unstamped job: its event carries no authority.
      enqueueSystemEvent(REMINDER, { sessionKey, contextKey: "cron:base-scout" });

      await runSentryOnce({ cfg, agentId: "main", reason: "cron:base-scout" });
      expect(prompts[0]?.TrustedRunAuthority).toBeUndefined();
      expect(drained).toHaveLength(1);
      expect(drained[0]).toContain(REMINDER);
      expect(drained[0]).not.toContain("Model changed");
      expect(drained[0]).not.toContain("Fast mode");
      expect(peekSystemEventEntries(sessionKey).map((event) => event.text)).toEqual([
        "Model changed to a-model",
        "Fast mode enabled.",
      ]);
      expect(peekSystemEventEntries(`${sessionKey}:sentry`)).toEqual([]);
    });
  });
});

describe("a scheduled job's event on the isolated chat", () => {
  it("leaves main's other inside events on main", async () => {
    await inSandbox(true, async ({ cfg, sessionKey, drained }) => {
      enqueueSystemEvent("Model changed to a-model", { sessionKey, contextKey: "model:a-model" });
      enqueueSystemEvent(REMINDER, { sessionKey, contextKey: "cron:base-scout", runAuthority: "owner" });

      await runSentryOnce({ cfg, agentId: "main", reason: "cron:base-scout" });
      expect(drained.join("\n")).toContain(REMINDER);
      expect(drained.join("\n")).not.toContain("Model changed");
      expect(peekSystemEventEntries(sessionKey).map((event) => event.text)).toEqual(["Model changed to a-model"]);
    });
  });

  it("goes back to main when the run fails before it drains, and is handled by the next wake once", async () => {
    let failNext = true;
    await inSandbox(
      true,
      async ({ cfg, sessionKey, prompts, drained }) => {
        enqueueSystemEvent(REMINDER, { sessionKey, contextKey: "cron:base-scout" });

        const failed = await runSentryOnce({ cfg, agentId: "main", reason: "cron:base-scout" });
        expect(failed.status).toBe("failed");
        expect(peekSystemEventEntries(sessionKey).map((event) => event.text)).toEqual([REMINDER]);
        expect(peekSystemEventEntries(`${sessionKey}:sentry`)).toEqual([]);

        const second = await runSentryOnce({ cfg, agentId: "main", reason: "cron:base-scout" });
        expect(second.status).toBe("ran");
        expect(prompts.filter((ctx) => ctx.Provider === "cron-event")).toHaveLength(2);
        expect(peekSystemEventEntries(sessionKey)).toEqual([]);
        expect(peekSystemEventEntries(`${sessionKey}:sentry`)).toEqual([]);
        expect(drained.filter((text) => text.includes(REMINDER))).toHaveLength(1);
      },
      () => {
        if (failNext) {
          failNext = false;
          throw new Error("model unavailable");
        }
      },
    );
  });
});
