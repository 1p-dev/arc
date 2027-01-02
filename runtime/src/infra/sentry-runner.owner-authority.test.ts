import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { applyOwnerOnlyToolPolicy } from "../agents/tool-policy.js";
import type { AnyAgentTool } from "../agents/tools/common.js";
import { resolveCommandAuthorization } from "../auto-reply/command-auth.js";
import * as replyModule from "../auto-reply/reply.js";
import { drainSystemEventsEntry } from "../auto-reply/reply/session-system-events.js";
import type { MsgContext } from "../auto-reply/templating.js";
import type { PlayerOneConfig } from "../config/config.js";
import { resolveMainSessionKey, resolveStorePath } from "../config/sessions.js";
import { sessionSettingsSlot } from "../sessions/settings-change.js";
import { runSentryOnce } from "./sentry-runner.js";
import { enqueueSystemEvent, peekSystemEventEntries, resetSystemEventsForTest } from "./system-events.js";

const jailedAgents = vi.hoisted(() => new Set<string>());
vi.mock("../agents/policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/policy/local-resource-principal.js")>()),
  isAgentJailed: (agentId: string | null | undefined) => Boolean(agentId && jailedAgents.has(agentId)),
  resolveAgentLocalResourcePrincipal: (agentId: string | null | undefined) =>
    agentId && jailedAgents.has(agentId) ? "sandboxed" : "local",
}));
vi.mock("../a2a/conversation/hosted-turn.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../a2a/conversation/hosted-turn.js")>()),
  resolveA2aHostedTurn: () => null,
}));

const OWNER_ONLY_SAMPLE_TOOLS: AnyAgentTool[] = [
  "cron",
  "nodes",
  "memory_accounts",
  "harness_pools",
  "trash",
  "channel_pairing",
].map(
  (name) =>
    ({
      name,
      label: name,
      description: name,
      parameters: { type: "object", properties: {} },
      ownerOnly: true,
      execute: async () => ({ content: [], details: {} }),
    }) as unknown as AnyAgentTool,
);

let fixtureRoot = "";
let fixtureCount = 0;

async function createSentryFixture(opts: {
  isolatedSession?: boolean;
  dmScope?: "main" | "per-channel-peer";
  sandboxMode?: "off" | "non-main" | "all";
  sessionEntry?: Record<string, unknown>;
}): Promise<{ cfg: PlayerOneConfig; sessionKey: string; storePath: string }> {
  const dir = path.join(fixtureRoot, `case-${fixtureCount++}`);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "SENTRY.md"), "- Check active items\n", "utf-8");
  const storePath = path.join(dir, "sessions.json");
  const cfg: PlayerOneConfig = {
    agents: {
      defaults: {
        workspace: dir,
        ...(opts.sandboxMode ? { sandbox: { mode: opts.sandboxMode } } : {}),
        sentry: {
          every: "5m",
          target: "none",
          ...(opts.isolatedSession ? { isolatedSession: true } : {}),
        },
      },
      list: [{ id: "main", default: true }],
    },
    session: {
      store: storePath,
      dmScope: opts.dmScope ?? "per-channel-peer",
    },
  };
  const sessionKey = resolveMainSessionKey(cfg);
  const resolvedStorePath = resolveStorePath(cfg.session?.store, { agentId: "main" });
  if (opts.sessionEntry) {
    await fs.writeFile(
      resolvedStorePath,
      JSON.stringify({
        [sessionKey]: {
          sessionId: "sid-main",
          updatedAt: Date.now(),
          ...opts.sessionEntry,
        },
      }),
    );
  }
  return { cfg, sessionKey, storePath: resolvedStorePath };
}

beforeAll(async () => {
  fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), "p1-sentry-owner-authority-"));
});

afterAll(async () => {
  await fs.rm(fixtureRoot, { recursive: true, force: true });
});

beforeEach(() => {
  jailedAgents.clear();
  resetSystemEventsForTest();
});

afterEach(() => {
  vi.restoreAllMocks();
  jailedAgents.clear();
  resetSystemEventsForTest();
});

describe("runSentryOnce owner authority for plain inside heartbeats", () => {
  it("grants session-level owner authority to a plain inside heartbeat on a verified operator main session", async () => {
    const { cfg } = await createSentryFixture({ sessionEntry: {} });
    const captured: MsgContext[] = [];
    vi.spyOn(replyModule, "getReplyFromConfig").mockImplementation(async (ctx) => {
      captured.push(ctx);
      return { text: "SENTRY_OK" };
    });

    const res = await runSentryOnce({ cfg, reason: "interval" });

    expect(res.status).toBe("ran");
    expect(captured).toHaveLength(1);
    expect(captured[0]?.Provider).toBe("heartbeat");
    expect(captured[0]?.TrustedRunAuthority).toBeUndefined();
    expect(captured[0]?.SessionOwnerAuthority).toBe(true);
    expect(captured[0]?.SystemEventDrainFilter).toBe("session-settings-only");

    const auth = resolveCommandAuthorization({
      ctx: captured[0],
      cfg,
      commandAuthorized: false,
    });
    expect(auth.senderIsOwner).toBe(true);
    expect(auth.ownerAuthoritySource).toBe("session-stamp");
    expect(auth.isAuthorizedSender).toBe(false);
    expect(applyOwnerOnlyToolPolicy(OWNER_ONLY_SAMPLE_TOOLS, auth.senderIsOwner).map((tool) => tool.name)).toEqual(
      OWNER_ONLY_SAMPLE_TOOLS.map((tool) => tool.name),
    );
  });

  it("grants session-level owner authority to an isolated inside heartbeat and a heartbeat with a runtime settings notice", async () => {
    const isolated = await createSentryFixture({ isolatedSession: true, sessionEntry: {} });
    const isolatedCaptured: MsgContext[] = [];
    vi.spyOn(replyModule, "getReplyFromConfig").mockImplementation(async (ctx) => {
      isolatedCaptured.push(ctx);
      return { text: "SENTRY_OK" };
    });

    const isolatedRes = await runSentryOnce({ cfg: isolated.cfg, reason: "interval" });
    expect(isolatedRes.status).toBe("ran");
    expect(isolatedCaptured[0]?.Provider).toBe("heartbeat");
    expect(isolatedCaptured[0]?.SessionOwnerAuthority).toBe(true);
    expect(isolatedCaptured[0]?.SystemEventDrainFilter).toBe("session-settings-only");

    vi.restoreAllMocks();
    resetSystemEventsForTest();

    const settingsFixture = await createSentryFixture({ sessionEntry: {} });
    enqueueSystemEvent("Model switched to anthropic/claude-opus-4-6.", {
      sessionKey: settingsFixture.sessionKey,
      contextKey: "model:anthropic/claude-opus-4-6",
    });
    const settingsCaptured: MsgContext[] = [];
    vi.spyOn(replyModule, "getReplyFromConfig").mockImplementation(async (ctx) => {
      settingsCaptured.push(ctx);
      return { text: "SENTRY_OK" };
    });

    const settingsRes = await runSentryOnce({ cfg: settingsFixture.cfg, reason: "interval" });
    expect(settingsRes.status).toBe("ran");
    expect(settingsCaptured[0]?.Provider).toBe("heartbeat");
    expect(settingsCaptured[0]?.SessionOwnerAuthority).toBe(true);
    expect(settingsCaptured[0]?.SystemEventDrainFilter).toBe("session-settings-only");
  });

  it("re-peeks live inside events after SENTRY.md read and restricts the turn drain to session-settings notices", async () => {
    // 1. An inside event arriving during SENTRY.md read (after preflight peek) disqualifies owner authority.
    const latePreflight = await createSentryFixture({ sessionEntry: {} });
    const realReadFile = fs.readFile.bind(fs);
    vi.spyOn(fs, "readFile").mockImplementation(async (pathname) => {
      if (typeof pathname === "string" && pathname.endsWith("SENTRY.md")) {
        enqueueSystemEvent("Cron: late reminder arriving after preflight peek", {
          sessionKey: latePreflight.sessionKey,
          contextKey: "cron:late",
        });
        return "- Check active items\n";
      }
      return await realReadFile(pathname);
    });
    const lateCaptured: MsgContext[] = [];
    vi.spyOn(replyModule, "getReplyFromConfig").mockImplementation(async (ctx) => {
      lateCaptured.push(ctx);
      return { text: "SENTRY_OK" };
    });

    const lateRes = await runSentryOnce({ cfg: latePreflight.cfg, reason: "interval" });
    expect(lateRes.status).toBe("ran");
    expect(lateCaptured[0]?.SessionOwnerAuthority).toBeUndefined();
    expect(lateCaptured[0]?.SystemEventDrainFilter).toBeUndefined();

    vi.restoreAllMocks();
    resetSystemEventsForTest();

    // 2. Any non-settings inside event arriving after ctx is built stays queued when get-reply-run drains.
    const raceFixture = await createSentryFixture({ sessionEntry: {} });
    let drainedText: string | undefined;
    vi.spyOn(replyModule, "getReplyFromConfig").mockImplementation(async (ctx) => {
      expect(ctx.SessionOwnerAuthority).toBe(true);
      expect(ctx.SystemEventDrainFilter).toBe("session-settings-only");
      enqueueSystemEvent("Model switched to anthropic/claude-opus-4-6.", {
        sessionKey: raceFixture.sessionKey,
        contextKey: "model:anthropic/claude-opus-4-6",
      });
      enqueueSystemEvent("Cron: unstamped late reminder", {
        sessionKey: raceFixture.sessionKey,
        contextKey: "cron:late-race",
      });
      enqueueSystemEvent("Exec finished (id=9, code 0)", {
        sessionKey: raceFixture.sessionKey,
      });
      enqueueSystemEvent("Originless wake note", {
        sessionKey: raceFixture.sessionKey,
      });
      const entry = await drainSystemEventsEntry({
        cfg: raceFixture.cfg,
        sessionKey: raceFixture.sessionKey,
        isMainSession: true,
        isNewSession: false,
        runAuthority: ctx.TrustedRunAuthority,
        originClass: "inside",
        ...(ctx.SystemEventDrainFilter === "session-settings-only"
          ? { where: (event) => sessionSettingsSlot(event.contextKey) !== undefined }
          : {}),
      });
      drainedText = entry?.text;
      return { text: "SENTRY_OK" };
    });

    const raceRes = await runSentryOnce({ cfg: raceFixture.cfg, reason: "interval" });
    expect(raceRes.status).toBe("ran");
    expect(drainedText).toContain("Model switched to anthropic/claude-opus-4-6.");
    expect(drainedText).not.toContain("Cron: unstamped late reminder");
    expect(drainedText).not.toContain("Exec finished (id=9, code 0)");
    expect(drainedText).not.toContain("Originless wake note");

    const remaining = peekSystemEventEntries(raceFixture.sessionKey, { originClass: "inside" }).map((e) => e.text);
    expect(remaining).toEqual([
      "Cron: unstamped late reminder",
      "Exec finished (id=9, code 0)",
      "Originless wake note",
    ]);
  });

  it("keeps outside-events wakes and untrusted cron wakes without owner authority", async () => {
    const outsideFixture = await createSentryFixture({ sessionEntry: { ownerAuthority: true } });
    enqueueSystemEvent("Webhook alert", { sessionKey: outsideFixture.sessionKey, origin: "hook" });
    const outsideCaptured: MsgContext[] = [];
    vi.spyOn(replyModule, "getReplyFromConfig").mockImplementation(async (ctx) => {
      outsideCaptured.push(ctx);
      return { text: "Noted" };
    });

    const outsideRes = await runSentryOnce({ cfg: outsideFixture.cfg, reason: "outside-events" });
    expect(outsideRes.status).toBe("ran");
    expect(outsideCaptured[0]?.SessionOwnerAuthority).toBeUndefined();
    expect(outsideCaptured[0]?.TrustedRunAuthority).toBeUndefined();
    const outsideAuth = resolveCommandAuthorization({
      ctx: outsideCaptured[0],
      cfg: outsideFixture.cfg,
      commandAuthorized: false,
    });
    expect(outsideAuth.senderIsOwner).toBe(false);
    expect(applyOwnerOnlyToolPolicy(OWNER_ONLY_SAMPLE_TOOLS, outsideAuth.senderIsOwner)).toEqual([]);

    vi.restoreAllMocks();
    resetSystemEventsForTest();

    const untrustedCronFixture = await createSentryFixture({ sessionEntry: { ownerAuthority: true } });
    enqueueSystemEvent("Cron: untrusted reminder", {
      sessionKey: untrustedCronFixture.sessionKey,
      contextKey: "cron:untrusted",
    });
    const cronCaptured: MsgContext[] = [];
    vi.spyOn(replyModule, "getReplyFromConfig").mockImplementation(async (ctx) => {
      cronCaptured.push(ctx);
      return { text: "Noted" };
    });

    const cronRes = await runSentryOnce({ cfg: untrustedCronFixture.cfg, reason: "cron:untrusted" });
    expect(cronRes.status).toBe("ran");
    expect(cronCaptured[0]?.Provider).toBe("cron-event");
    expect(cronCaptured[0]?.SessionOwnerAuthority).toBeUndefined();
    expect(cronCaptured[0]?.TrustedRunAuthority).toBeUndefined();
  });

  it("fails closed when arbitrary queued inside events, exec-event text, or non-allowlisted reasons are present", async () => {
    const queuedWakeFixture = await createSentryFixture({ sessionEntry: { ownerAuthority: true } });
    enqueueSystemEvent("Queued wake note from write caller", { sessionKey: queuedWakeFixture.sessionKey });
    const queuedWakeCaptured: MsgContext[] = [];
    vi.spyOn(replyModule, "getReplyFromConfig").mockImplementation(async (ctx) => {
      queuedWakeCaptured.push(ctx);
      return { text: "Handled" };
    });

    const queuedWakeRes = await runSentryOnce({ cfg: queuedWakeFixture.cfg, reason: "interval" });
    expect(queuedWakeRes.status).toBe("ran");
    expect(queuedWakeCaptured[0]?.SessionOwnerAuthority).toBeUndefined();

    vi.restoreAllMocks();
    resetSystemEventsForTest();

    const execFixture = await createSentryFixture({ sessionEntry: { ownerAuthority: true } });
    enqueueSystemEvent("Exec finished (id=1, code 0)", { sessionKey: execFixture.sessionKey });
    const execCaptured: MsgContext[] = [];
    vi.spyOn(replyModule, "getReplyFromConfig").mockImplementation(async (ctx) => {
      execCaptured.push(ctx);
      return { text: "Handled" };
    });

    const execRes = await runSentryOnce({ cfg: execFixture.cfg, reason: "exec-event" });
    expect(execRes.status).toBe("ran");
    expect(execCaptured[0]?.Provider).toBe("exec-event");
    expect(execCaptured[0]?.SessionOwnerAuthority).toBeUndefined();

    vi.restoreAllMocks();
    resetSystemEventsForTest();

    const isolatedQueuedFixture = await createSentryFixture({
      isolatedSession: true,
      sessionEntry: { ownerAuthority: true },
    });
    enqueueSystemEvent("Queued note directly on isolated key", {
      sessionKey: `${isolatedQueuedFixture.sessionKey}:sentry`,
    });
    const isolatedQueuedCaptured: MsgContext[] = [];
    vi.spyOn(replyModule, "getReplyFromConfig").mockImplementation(async (ctx) => {
      isolatedQueuedCaptured.push(ctx);
      return { text: "Handled" };
    });

    const isolatedQueuedRes = await runSentryOnce({ cfg: isolatedQueuedFixture.cfg, reason: "interval" });
    expect(isolatedQueuedRes.status).toBe("ran");
    expect(isolatedQueuedCaptured[0]?.SessionOwnerAuthority).toBeUndefined();
  });

  it("keeps hook, wake, and unrecognized reasons without plain-heartbeat owner authority even with no outside events queued", async () => {
    const hookFixture = await createSentryFixture({ sessionEntry: { ownerAuthority: true } });
    const hookCaptured: MsgContext[] = [];
    vi.spyOn(replyModule, "getReplyFromConfig").mockImplementation(async (ctx) => {
      hookCaptured.push(ctx);
      return { text: "SENTRY_OK" };
    });

    const hookRes = await runSentryOnce({ cfg: hookFixture.cfg, reason: "hook:wake" });
    expect(hookRes.status).toBe("ran");
    expect(hookCaptured[0]?.SessionOwnerAuthority).toBeUndefined();

    vi.restoreAllMocks();
    const wakeFixture = await createSentryFixture({ sessionEntry: { ownerAuthority: true } });
    const wakeCaptured: MsgContext[] = [];
    vi.spyOn(replyModule, "getReplyFromConfig").mockImplementation(async (ctx) => {
      wakeCaptured.push(ctx);
      return { text: "SENTRY_OK" };
    });

    const wakeRes = await runSentryOnce({ cfg: wakeFixture.cfg, reason: "wake" });
    expect(wakeRes.status).toBe("ran");
    expect(wakeCaptured[0]?.SessionOwnerAuthority).toBeUndefined();

    vi.restoreAllMocks();
    const otherFixture = await createSentryFixture({ sessionEntry: { ownerAuthority: true } });
    const otherCaptured: MsgContext[] = [];
    vi.spyOn(replyModule, "getReplyFromConfig").mockImplementation(async (ctx) => {
      otherCaptured.push(ctx);
      return { text: "SENTRY_OK" };
    });

    const otherRes = await runSentryOnce({ cfg: otherFixture.cfg, reason: "custom-external" });
    expect(otherRes.status).toBe("ran");
    expect(otherCaptured[0]?.SessionOwnerAuthority).toBeUndefined();
  });

  it("fails closed for dmScope=main, jailed or non-main-sandboxed isolated sessions, and outside-origin main rows", async () => {
    const sharedMain = await createSentryFixture({ dmScope: "main", sessionEntry: { ownerAuthority: true } });
    const sharedCaptured: MsgContext[] = [];
    vi.spyOn(replyModule, "getReplyFromConfig").mockImplementation(async (ctx) => {
      sharedCaptured.push(ctx);
      return { text: "SENTRY_OK" };
    });
    await runSentryOnce({ cfg: sharedMain.cfg, reason: "interval" });
    expect(sharedCaptured[0]?.SessionOwnerAuthority).toBeUndefined();

    vi.restoreAllMocks();
    const jailedFixture = await createSentryFixture({ sessionEntry: { ownerAuthority: true } });
    jailedAgents.add("main");
    const jailedCaptured: MsgContext[] = [];
    vi.spyOn(replyModule, "getReplyFromConfig").mockImplementation(async (ctx) => {
      jailedCaptured.push(ctx);
      return { text: "SENTRY_OK" };
    });
    await runSentryOnce({ cfg: jailedFixture.cfg, reason: "interval" });
    expect(jailedCaptured[0]?.SessionOwnerAuthority).toBeUndefined();
    jailedAgents.clear();

    vi.restoreAllMocks();
    const nonMainIsolated = await createSentryFixture({
      isolatedSession: true,
      sandboxMode: "non-main",
      sessionEntry: { ownerAuthority: true },
    });
    const nonMainCaptured: MsgContext[] = [];
    vi.spyOn(replyModule, "getReplyFromConfig").mockImplementation(async (ctx) => {
      nonMainCaptured.push(ctx);
      return { text: "SENTRY_OK" };
    });
    await runSentryOnce({ cfg: nonMainIsolated.cfg, reason: "interval" });
    expect(nonMainCaptured[0]?.SessionOwnerAuthority).toBeUndefined();

    vi.restoreAllMocks();
    const apiOriginMain = await createSentryFixture({ sessionEntry: { messageOrigin: "api" } });
    const apiOriginCaptured: MsgContext[] = [];
    vi.spyOn(replyModule, "getReplyFromConfig").mockImplementation(async (ctx) => {
      apiOriginCaptured.push(ctx);
      return { text: "SENTRY_OK" };
    });
    await runSentryOnce({ cfg: apiOriginMain.cfg, reason: "interval" });
    expect(apiOriginCaptured[0]?.SessionOwnerAuthority).toBeUndefined();
  });
});
