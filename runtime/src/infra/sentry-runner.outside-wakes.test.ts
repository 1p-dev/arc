import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { runBeforeToolCallHook } from "../agents/pi-tools.before-tool-call.js";
import { withSessionPassOnMark } from "../agents/tools/policy/inside-session.js";
import { OUTSIDE_TURN_ERROR_CODE, OUTSIDE_TURN_REFUSAL_MESSAGE } from "../agents/tools/policy/outside-turn-gate.js";
import { holdRunTurnOrigin, readTurnOrigin, resetRunTurnOriginsForTest } from "../agents/turn-origin.js";
import * as replyModule from "../auto-reply/reply.js";
import { drainSystemEventsEntry } from "../auto-reply/reply/session-system-events.js";
import type { MsgContext } from "../auto-reply/templating.js";
import type { PlayerOneConfig } from "../config/config.js";
import { resolveMainSessionKey, resolveStorePath } from "../config/sessions.js";
import type { InputProvenance } from "../sessions/input-provenance.js";
import { OUTSIDE_WAKE_NOW_WINDOW_MS, resetOutsideWakeLimitForTests } from "./outside-wake-limit.js";
import { runSentryOnce } from "./sentry-runner.js";
import { hasPendingSentryWake, resetSentryWakeStateForTests, setSentryWakeHandler } from "./sentry-wake.js";
import { resolveSystemEventOriginClass } from "./system-event-origin.js";
import { enqueueSystemEvent, peekSystemEventEntries, resetSystemEventsForTest } from "./system-events.js";

const jailedAgents = vi.hoisted(() => new Set<string>());
vi.mock("../agents/policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/policy/local-resource-principal.js")>()),
  isAgentJailed: (agentId: string | null | undefined) => Boolean(agentId && jailedAgents.has(agentId)),
}));
vi.mock("../a2a/conversation/hosted-turn.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../a2a/conversation/hosted-turn.js")>()),
  resolveA2aHostedTurn: () => null,
}));
vi.mock("../sessions/session-origin.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../sessions/session-origin.js")>()),
  readSessionOrigin: () => "operator",
}));
vi.mock("../jobs/store/job-origin.js", () => ({
  readJobOriginForSession: () => undefined,
  readJobScheduledJobsForSession: () => undefined,
}));

let fixtureRoot = "";
let fixtureCount = 0;

async function createConfig(opts: {
  withSentryChecklist: boolean;
  isolatedSession?: boolean;
  every?: string;
}): Promise<{
  cfg: PlayerOneConfig;
  sessionKey: string;
}> {
  const dir = path.join(fixtureRoot, `case-${fixtureCount++}`);
  await fs.mkdir(dir, { recursive: true });
  if (opts.withSentryChecklist) {
    await fs.writeFile(path.join(dir, "SENTRY.md"), "- Check operator services\n", "utf-8");
  }
  const storePath = path.join(dir, "sessions.json");
  const cfg = {
    agents: {
      defaults: {
        workspace: dir,
        sentry: {
          every: opts.every ?? "5m",
          target: "none",
          ...(opts.isolatedSession ? { isolatedSession: true } : {}),
        },
      },
    },
    session: {
      store: storePath,
    },
  } as PlayerOneConfig;
  const sessionKey = resolveMainSessionKey(cfg);
  resolveStorePath(cfg.session?.store, { agentId: "main" });
  return { cfg, sessionKey };
}

async function checkOwnerToolDispatch(params: {
  sessionKey: string;
  provider?: string;
  inputProvenance?: InputProvenance;
}) {
  const runId = `run-${Math.random().toString(36).slice(2)}`;
  const rawOrigin = readTurnOrigin({
    sessionKey: params.sessionKey,
    trigger: params.provider === "heartbeat" ? "heartbeat" : undefined,
    messageProvider: params.provider,
    inputProvenance: params.inputProvenance,
  });
  const origin = withSessionPassOnMark(rawOrigin, params.sessionKey);
  const release = holdRunTurnOrigin(runId, origin, params.sessionKey);
  try {
    const verdict = await runBeforeToolCallHook({
      toolName: "providers",
      params: {},
      ctx: {
        agentId: "main",
        sessionKey: params.sessionKey,
        runId,
        enforceOutsideTurnGate: true,
      },
    });
    return { origin, verdict };
  } finally {
    release();
  }
}

beforeAll(async () => {
  fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), "p1-sentry-outside-wakes-"));
});

afterAll(async () => {
  if (fixtureRoot) {
    await fs.rm(fixtureRoot, { recursive: true, force: true });
  }
});

beforeEach(() => {
  resetSystemEventsForTest();
  resetSentryWakeStateForTests();
  resetOutsideWakeLimitForTests();
  resetRunTurnOriginsForTest();
});

afterEach(() => {
  vi.restoreAllMocks();
  resetSystemEventsForTest();
  resetSentryWakeStateForTests();
  resetOutsideWakeLimitForTests();
  resetRunTurnOriginsForTest();
});

describe("sentry-runner outside-events isolation", () => {
  it("keeps operator heartbeats on operator origin with owner tools under a software wake stream, and drains outside wakes in a separate outside-events run", async () => {
    const { cfg, sessionKey } = await createConfig({ withSentryChecklist: true });

    const seenRuns: Array<{
      ctx: MsgContext;
      drainedText?: string;
      ownerToolBlocked: boolean;
      origin?: string;
    }> = [];

    const replySpy = vi.spyOn(replyModule, "getReplyFromConfig").mockImplementation(async (ctx) => {
      const originClass = resolveSystemEventOriginClass(ctx.InputProvenance?.origin);
      const drained = await drainSystemEventsEntry({
        cfg,
        sessionKey,
        isMainSession: true,
        isNewSession: false,
        runAuthority: ctx.TrustedRunAuthority,
        originClass,
      });
      const dispatch = await checkOwnerToolDispatch({
        sessionKey,
        provider: ctx.Provider,
        inputProvenance: ctx.InputProvenance,
      });
      seenRuns.push({
        ctx,
        drainedText: drained?.text,
        ownerToolBlocked: dispatch.verdict.blocked,
        origin: dispatch.origin.origin,
      });
      return { text: "SENTRY_OK" };
    });

    let nowMs = 1_700_000_000_000;
    const wakeReasons: string[] = [];
    const disposeWake = setSentryWakeHandler(async (opts) => {
      wakeReasons.push(opts.reason ?? "");
      return await runSentryOnce({
        cfg,
        agentId: opts.agentId,
        sessionKey: opts.sessionKey,
        reason: opts.reason,
        deps: { nowMs: () => nowMs },
      });
    });

    try {
      for (let beat = 1; beat <= 2; beat += 1) {
        if (beat > 1) {
          nowMs += 30 * 60_000;
        }
        enqueueSystemEvent(`Operator note ${beat}`, { sessionKey, origin: "operator" });
        enqueueSystemEvent(`Software wake ${beat}`, { sessionKey, origin: "api" });

        const insideResult = await runSentryOnce({ cfg, reason: "interval", deps: { nowMs: () => nowMs } });
        expect(insideResult.status).toBe("ran");

        // The inside heartbeat drained only the operator note, kept owner tools, and left the software wake queued.
        const insideRun = seenRuns.at(-1)!;
        expect(insideRun.ctx.Body).toContain("SENTRY.md");
        expect(insideRun.ctx.InputProvenance?.origin).toBeUndefined();
        expect(insideRun.origin).toBe("operator");
        expect(insideRun.ownerToolBlocked).toBe(false);
        expect(insideRun.drainedText).toContain(`Operator note ${beat}`);
        expect(insideRun.drainedText).not.toContain(`Software wake ${beat}`);
        expect(peekSystemEventEntries(sessionKey, { originClass: "outside" })).toHaveLength(1);
        expect(hasPendingSentryWake()).toBe(true);

        // Wait for the requested follow-up outside-events run.
        await vi.waitFor(() => expect(seenRuns).toHaveLength(beat * 2));
        const outsideRun = seenRuns.at(-1)!;
        expect(wakeReasons.at(-1)).toBe("outside-events");
        expect(outsideRun.ctx.Body).not.toContain("SENTRY.md");
        expect(outsideRun.ctx.InputProvenance).toMatchObject({
          kind: "internal_system",
          sourceChannel: "outside-events",
          sourceTool: "sentry.outside_events",
          origin: "api",
        });
        expect(outsideRun.origin).toBe("api");
        expect(outsideRun.ownerToolBlocked).toBe(true);
        expect(outsideRun.drainedText).toContain(`System (untrusted):`);
        expect(outsideRun.drainedText).toContain(`Software wake ${beat}`);
        expect(peekSystemEventEntries(sessionKey)).toEqual([]);
      }
      expect(replySpy).toHaveBeenCalledTimes(4);
    } finally {
      disposeWake();
    }
  });

  it("routes webhook-origin events into the outside-events run with origin=hook and folds most-outside over outside events only", async () => {
    const { cfg, sessionKey } = await createConfig({ withSentryChecklist: true });

    enqueueSystemEvent("Webhook deploy payload", { sessionKey, origin: "hook" });
    enqueueSystemEvent("Contact relay note", { sessionKey, origin: "contact" });

    let capturedCtx: MsgContext | undefined;
    let drainedText: string | undefined;
    vi.spyOn(replyModule, "getReplyFromConfig").mockImplementation(async (ctx) => {
      capturedCtx = ctx;
      const drained = await drainSystemEventsEntry({
        cfg,
        sessionKey,
        isMainSession: true,
        isNewSession: false,
        originClass: resolveSystemEventOriginClass(ctx.InputProvenance?.origin),
      });
      drainedText = drained?.text;
      return { text: "SENTRY_OK" };
    });

    const result = await runSentryOnce({ cfg, reason: "hook:wake" });
    expect(result.status).toBe("ran");
    expect(capturedCtx?.Body).not.toContain("SENTRY.md");
    expect(capturedCtx?.InputProvenance?.origin).toBe("contact");
    expect(drainedText).toContain("System (untrusted):");
    expect(drainedText).toContain("Webhook deploy payload");
    expect(drainedText).toContain("Contact relay note");

    const dispatch = await checkOwnerToolDispatch({
      sessionKey,
      provider: capturedCtx?.Provider,
      inputProvenance: capturedCtx?.InputProvenance,
    });
    expect(dispatch.verdict).toEqual({
      blocked: true,
      code: OUTSIDE_TURN_ERROR_CODE,
      reason: OUTSIDE_TURN_REFUSAL_MESSAGE,
    });
  });

  it("keeps the operator's own exec completion inside with owner tools even when a software wake is pending", async () => {
    const { cfg, sessionKey } = await createConfig({ withSentryChecklist: false });

    enqueueSystemEvent("Exec finished (op-1, code 0) :: tests green", { sessionKey, origin: "operator" });
    enqueueSystemEvent("Software wake during exec", { sessionKey, origin: "api" });

    let capturedCtx: MsgContext | undefined;
    let drainedText: string | undefined;
    vi.spyOn(replyModule, "getReplyFromConfig").mockImplementation(async (ctx) => {
      capturedCtx = ctx;
      const drained = await drainSystemEventsEntry({
        cfg,
        sessionKey,
        isMainSession: true,
        isNewSession: false,
        originClass: resolveSystemEventOriginClass(ctx.InputProvenance?.origin),
      });
      drainedText = drained?.text;
      return { text: "Tests passed." };
    });

    const result = await runSentryOnce({ cfg, reason: "exec-event" });
    expect(result.status).toBe("ran");
    expect(capturedCtx?.Provider).toBe("exec-event");
    expect(capturedCtx?.InputProvenance?.origin).toBeUndefined();
    expect(drainedText).toContain("System: ");
    expect(drainedText).toContain("Exec finished (op-1, code 0)");
    expect(drainedText).not.toContain("Software wake during exec");

    const dispatch = await checkOwnerToolDispatch({
      sessionKey,
      provider: capturedCtx?.Provider,
      inputProvenance: capturedCtx?.InputProvenance,
    });
    expect(dispatch.origin.origin).toBe("operator");
    expect(dispatch.verdict.blocked).toBe(false);

    // Software wake remained queued and triggered an outside-events follow-up request.
    expect(peekSystemEventEntries(sessionKey, { originClass: "outside" })).toHaveLength(1);
    expect(hasPendingSentryWake()).toBe(true);
  });

  it("routes an outside turn's exec completion into the outside-events run and never into an operator turn", async () => {
    const { cfg, sessionKey } = await createConfig({ withSentryChecklist: false });

    enqueueSystemEvent("Exec finished (ext-1, code 0) :: external output", { sessionKey, origin: "api" });

    // An operator's own turn drain (originClass: "inside") must not see the outside exec completion.
    const operatorDrain = await drainSystemEventsEntry({
      cfg,
      sessionKey,
      isMainSession: true,
      isNewSession: false,
      originClass: "inside",
    });
    expect(operatorDrain).toBeUndefined();

    let capturedCtx: MsgContext | undefined;
    let drainedText: string | undefined;
    vi.spyOn(replyModule, "getReplyFromConfig").mockImplementation(async (ctx) => {
      capturedCtx = ctx;
      const drained = await drainSystemEventsEntry({
        cfg,
        sessionKey,
        isMainSession: true,
        isNewSession: false,
        originClass: resolveSystemEventOriginClass(ctx.InputProvenance?.origin),
      });
      drainedText = drained?.text;
      return { text: "SENTRY_OK" };
    });

    const result = await runSentryOnce({ cfg, reason: "exec-event" });
    expect(result.status).toBe("ran");
    expect(capturedCtx?.Body).not.toContain("SENTRY.md");
    expect(capturedCtx?.InputProvenance).toMatchObject({
      kind: "internal_system",
      sourceChannel: "outside-events",
      sourceTool: "sentry.outside_events",
      origin: "api",
    });
    expect(drainedText).toContain("System (untrusted): ");
    expect(drainedText).toContain("Exec finished (ext-1, code 0)");

    const dispatch = await checkOwnerToolDispatch({
      sessionKey,
      provider: capturedCtx?.Provider,
      inputProvenance: capturedCtx?.InputProvenance,
    });
    expect(dispatch.origin.origin).toBe("api");
    expect(dispatch.verdict).toEqual({
      blocked: true,
      code: OUTSIDE_TURN_ERROR_CODE,
      reason: OUTSIDE_TURN_REFUSAL_MESSAGE,
    });
  });

  it("drains a rate-limited next-sentry outside wake on interval even when SENTRY.md is missing", async () => {
    const { cfg, sessionKey } = await createConfig({ withSentryChecklist: false });

    enqueueSystemEvent("Deferred software wake", { sessionKey, origin: "api" });

    let capturedCtx: MsgContext | undefined;
    vi.spyOn(replyModule, "getReplyFromConfig").mockImplementation(async (ctx) => {
      capturedCtx = ctx;
      await drainSystemEventsEntry({
        cfg,
        sessionKey,
        isMainSession: true,
        isNewSession: false,
        originClass: resolveSystemEventOriginClass(ctx.InputProvenance?.origin),
      });
      return { text: "SENTRY_OK" };
    });

    const result = await runSentryOnce({ cfg, reason: "interval" });
    expect(result.status).toBe("ran");
    expect(capturedCtx?.Body).not.toContain("SENTRY.md");
    expect(capturedCtx?.InputProvenance?.origin).toBe("api");
    expect(peekSystemEventEntries(sessionKey)).toEqual([]);
  });

  it("never puts a pending webhook's text into buildCronEventPrompt under a cron wake with no owner events (#1113 P3)", async () => {
    const { cfg, sessionKey } = await createConfig({ withSentryChecklist: true });

    enqueueSystemEvent("Untrusted webhook body from external sender", {
      sessionKey,
      origin: "hook",
    });

    let capturedCtx: MsgContext | undefined;
    let drainedText: string | undefined;
    vi.spyOn(replyModule, "getReplyFromConfig").mockImplementation(async (ctx) => {
      capturedCtx = ctx;
      const drained = await drainSystemEventsEntry({
        cfg,
        sessionKey,
        isMainSession: true,
        isNewSession: false,
        runAuthority: ctx.TrustedRunAuthority,
        originClass: resolveSystemEventOriginClass(ctx.InputProvenance?.origin),
      });
      drainedText = drained?.text;
      return { text: "SENTRY_OK" };
    });

    const result = await runSentryOnce({ cfg, reason: "cron:job-1" });
    expect(result.status).toBe("ran");
    // Prompt is the outside-events prompt, never buildCronEventPrompt with raw untrusted webhook text.
    expect(capturedCtx?.Body).not.toContain("Untrusted webhook body from external sender");
    expect(capturedCtx?.Body).not.toContain("scheduled reminder");
    expect(capturedCtx?.Body).not.toContain("SENTRY.md");
    expect(capturedCtx?.InputProvenance).toMatchObject({
      kind: "internal_system",
      sourceChannel: "outside-events",
      sourceTool: "sentry.outside_events",
      origin: "hook",
    });
    expect(drainedText).toBeDefined();
    for (const line of drainedText!.split("\n")) {
      expect(line.startsWith("System (untrusted): ")).toBe(true);
    }
    expect(drainedText).toContain("Untrusted webhook body from external sender");
  });

  it("caps outside-events follow-up re-requests to one per 5 min so mid-run next-sentry wakes cannot chain back-to-back runs", async () => {
    const { cfg, sessionKey } = await createConfig({ withSentryChecklist: true });
    let nowMs = 1_700_000_000_000;

    enqueueSystemEvent("Initial software wake", { sessionKey, origin: "api" });

    let runCount = 0;
    vi.spyOn(replyModule, "getReplyFromConfig").mockImplementation(async (ctx) => {
      runCount += 1;
      await drainSystemEventsEntry({
        cfg,
        sessionKey,
        isMainSession: true,
        isNewSession: false,
        originClass: resolveSystemEventOriginClass(ctx.InputProvenance?.origin),
      });
      if (runCount === 1) {
        // Simulate software enqueueing another next-sentry wake mid-run (2 seconds later).
        nowMs += 2_000;
        enqueueSystemEvent("Mid-run next-sentry software wake", { sessionKey, origin: "api" });
      }
      return { text: "SENTRY_OK" };
    });

    const first = await runSentryOnce({ cfg, reason: "outside-events", deps: { nowMs: () => nowMs } });
    expect(first.status).toBe("ran");
    if (first.status === "ran") {
      expect(first.outsideEventsOnly).toBe(true);
    }
    // Within the 5-minute window, the mid-run next-sentry wake stays queued and does NOT re-request immediately.
    expect(hasPendingSentryWake()).toBe(false);
    expect(peekSystemEventEntries(sessionKey, { originClass: "outside" })).toHaveLength(1);

    // Once the 5-minute window elapses, the next interval heartbeat runs inside first and schedules the outside follow-up.
    nowMs += OUTSIDE_WAKE_NOW_WINDOW_MS;
    const second = await runSentryOnce({ cfg, reason: "interval", deps: { nowMs: () => nowMs } });
    expect(second.status).toBe("ran");
    if (second.status === "ran") {
      expect(second.outsideEventsOnly).toBeUndefined();
    }
    expect(hasPendingSentryWake()).toBe(true);
  });

  it("drains main's outside events into the isolated :sentry session when isolatedSession is true", async () => {
    const { cfg, sessionKey } = await createConfig({
      withSentryChecklist: true,
      every: "30m",
      isolatedSession: true,
    });
    expect(sessionKey).toBe("agent:main:main");

    enqueueSystemEvent("Webhook says hi", { sessionKey: "agent:main:main", origin: "hook" });

    let capturedCtx: MsgContext | undefined;
    let drainedText: string | undefined;
    vi.spyOn(replyModule, "getReplyFromConfig").mockImplementation(async (ctx) => {
      capturedCtx = ctx;
      const drained = await drainSystemEventsEntry({
        cfg,
        sessionKey: ctx.SessionKey!,
        isMainSession: false,
        isNewSession: false,
        runAuthority: ctx.TrustedRunAuthority,
        originClass: resolveSystemEventOriginClass(ctx.InputProvenance?.origin),
      });
      drainedText = drained?.text;
      return { text: "SENTRY_OK" };
    });

    const result = await runSentryOnce({ cfg, reason: "hook:wake" });
    expect(result.status).toBe("ran");
    expect(capturedCtx?.SessionKey?.endsWith(":sentry")).toBe(true);
    expect(drainedText).toContain("System (untrusted): ");
    expect(drainedText).toContain("Webhook says hi");
    expect(peekSystemEventEntries("agent:main:main")).toEqual([]);
    expect(hasPendingSentryWake()).toBe(false);
  });

  it("leaves main's inside events on main when transferring outside events to an isolated :sentry run", async () => {
    const { cfg, sessionKey } = await createConfig({
      withSentryChecklist: true,
      every: "30m",
      isolatedSession: true,
    });
    expect(sessionKey).toBe("agent:main:main");

    enqueueSystemEvent("Operator reminder on main", { sessionKey: "agent:main:main", origin: "operator" });
    enqueueSystemEvent("Webhook says hi", { sessionKey: "agent:main:main", origin: "hook" });

    let capturedCtx: MsgContext | undefined;
    let drainedText: string | undefined;
    vi.spyOn(replyModule, "getReplyFromConfig").mockImplementation(async (ctx) => {
      capturedCtx = ctx;
      const drained = await drainSystemEventsEntry({
        cfg,
        sessionKey: ctx.SessionKey!,
        isMainSession: false,
        isNewSession: false,
        runAuthority: ctx.TrustedRunAuthority,
        originClass: resolveSystemEventOriginClass(ctx.InputProvenance?.origin),
      });
      drainedText = drained?.text;
      return { text: "SENTRY_OK" };
    });

    const result = await runSentryOnce({ cfg, reason: "hook:wake" });
    expect(result.status).toBe("ran");
    expect(capturedCtx?.SessionKey?.endsWith(":sentry")).toBe(true);
    expect(drainedText).toContain("System (untrusted): ");
    expect(drainedText).toContain("Webhook says hi");
    expect(drainedText).not.toContain("Operator reminder on main");
    expect(peekSystemEventEntries("agent:main:main", { originClass: "outside" })).toEqual([]);
    expect(peekSystemEventEntries("agent:main:main", { originClass: "inside" }).map((event) => event.text)).toEqual([
      "Operator reminder on main",
    ]);
  });

  it("restores moved outside events to main when an isolated reply throws before draining, so the next outside-events run drains them", async () => {
    const { cfg, sessionKey } = await createConfig({
      withSentryChecklist: true,
      every: "30m",
      isolatedSession: true,
    });
    expect(sessionKey).toBe("agent:main:main");
    const isolatedKey = `${sessionKey}:sentry`;

    enqueueSystemEvent("Failed run webhook", { sessionKey, origin: "hook" });
    const originalTs = peekSystemEventEntries(sessionKey, { originClass: "outside" })[0]?.ts;
    expect(typeof originalTs).toBe("number");

    let attempt = 0;
    let drainedText: string | undefined;
    let drainedAt: number | undefined;
    vi.spyOn(replyModule, "getReplyFromConfig").mockImplementation(async (ctx) => {
      attempt += 1;
      if (attempt === 1) {
        throw new Error("LLM unavailable");
      }
      const drained = await drainSystemEventsEntry({
        cfg,
        sessionKey: ctx.SessionKey!,
        isMainSession: false,
        isNewSession: false,
        runAuthority: ctx.TrustedRunAuthority,
        originClass: resolveSystemEventOriginClass(ctx.InputProvenance?.origin),
      });
      drainedText = drained?.text;
      drainedAt = (drained?.data as { events?: Array<{ at: number; text: string }> } | undefined)?.events?.[0]?.at;
      return { text: "SENTRY_OK" };
    });

    const first = await runSentryOnce({ cfg, reason: "outside-events" });
    expect(first).toEqual({ status: "failed", reason: "LLM unavailable" });
    expect(peekSystemEventEntries(isolatedKey)).toEqual([]);
    expect(peekSystemEventEntries(sessionKey, { originClass: "outside" }).map((event) => event.text)).toEqual([
      "Failed run webhook",
    ]);
    expect(hasPendingSentryWake()).toBe(false);

    // Next outside-events run sees and drains the restored event without any new event arriving.
    const second = await runSentryOnce({ cfg, reason: "outside-events" });
    expect(second.status).toBe("ran");
    expect(drainedText).toContain("System (untrusted): ");
    expect(drainedText).toContain("Failed run webhook");
    expect(drainedAt).toBe(originalTs);
    expect(peekSystemEventEntries(sessionKey)).toEqual([]);
    expect(peekSystemEventEntries(isolatedKey)).toEqual([]);
  });

  it("restores moved outside events ahead of newer outside events on failure so an interval run drains them in order without touching inside events", async () => {
    const { cfg, sessionKey } = await createConfig({
      withSentryChecklist: false,
      every: "30m",
      isolatedSession: true,
    });
    const isolatedKey = `${sessionKey}:sentry`;

    enqueueSystemEvent("Operator note stays on main", { sessionKey, origin: "operator" });
    enqueueSystemEvent("First webhook", { sessionKey, origin: "hook" });

    let attempt = 0;
    let drainedText: string | undefined;
    vi.spyOn(replyModule, "getReplyFromConfig").mockImplementation(async (ctx) => {
      attempt += 1;
      if (attempt === 1) {
        enqueueSystemEvent("Second webhook", { sessionKey, origin: "api" });
        throw new Error("Transient reply error");
      }
      const drained = await drainSystemEventsEntry({
        cfg,
        sessionKey: ctx.SessionKey!,
        isMainSession: false,
        isNewSession: false,
        runAuthority: ctx.TrustedRunAuthority,
        originClass: resolveSystemEventOriginClass(ctx.InputProvenance?.origin),
      });
      drainedText = drained?.text;
      return { text: "SENTRY_OK" };
    });

    const first = await runSentryOnce({ cfg, reason: "outside-events" });
    expect(first).toEqual({ status: "failed", reason: "Transient reply error" });
    expect(peekSystemEventEntries(isolatedKey)).toEqual([]);
    expect(peekSystemEventEntries(sessionKey, { originClass: "outside" }).map((event) => event.text)).toEqual([
      "First webhook",
      "Second webhook",
    ]);
    expect(peekSystemEventEntries(sessionKey, { originClass: "inside" }).map((event) => event.text)).toEqual([
      "Operator note stays on main",
    ]);

    const second = await runSentryOnce({ cfg, reason: "interval" });
    expect(second.status).toBe("ran");
    expect(drainedText).toBeDefined();
    expect(drainedText!.indexOf("First webhook")).toBeGreaterThanOrEqual(0);
    expect(drainedText!.indexOf("Second webhook")).toBeGreaterThan(drainedText!.indexOf("First webhook"));
    expect(peekSystemEventEntries(sessionKey, { originClass: "outside" })).toEqual([]);
    expect(peekSystemEventEntries(sessionKey, { originClass: "inside" }).map((event) => event.text)).toEqual([
      "Operator note stays on main",
    ]);
  });

  it("does not duplicate outside events when an isolated reply throws after draining :sentry", async () => {
    const { cfg, sessionKey } = await createConfig({
      withSentryChecklist: false,
      every: "30m",
      isolatedSession: true,
    });
    const isolatedKey = `${sessionKey}:sentry`;

    enqueueSystemEvent("Already drained webhook", { sessionKey, origin: "hook" });

    vi.spyOn(replyModule, "getReplyFromConfig").mockImplementation(async (ctx) => {
      await drainSystemEventsEntry({
        cfg,
        sessionKey: ctx.SessionKey!,
        isMainSession: false,
        isNewSession: false,
        runAuthority: ctx.TrustedRunAuthority,
        originClass: resolveSystemEventOriginClass(ctx.InputProvenance?.origin),
      });
      throw new Error("Post-drain failure");
    });

    const result = await runSentryOnce({ cfg, reason: "outside-events" });
    expect(result).toEqual({ status: "failed", reason: "Post-drain failure" });
    expect(peekSystemEventEntries(sessionKey, { originClass: "outside" })).toEqual([]);
    expect(peekSystemEventEntries(isolatedKey, { originClass: "outside" })).toEqual([]);
  });

  it("does not drop a moved outside event whose text, context and authority match a leftover on :sentry", async () => {
    const { cfg, sessionKey } = await createConfig({
      withSentryChecklist: true,
      every: "30m",
      isolatedSession: true,
    });
    const isolatedKey = `${sessionKey}:sentry`;

    enqueueSystemEvent("Duplicate webhook ping", {
      sessionKey: isolatedKey,
      contextKey: "hook:dup",
      origin: "hook",
    });
    enqueueSystemEvent("Duplicate webhook ping", {
      sessionKey,
      contextKey: "hook:dup",
      origin: "hook",
    });

    let drainedText: string | undefined;
    let drainedEvents: Array<{ at: number; text: string }> | undefined;
    vi.spyOn(replyModule, "getReplyFromConfig").mockImplementation(async (ctx) => {
      const drained = await drainSystemEventsEntry({
        cfg,
        sessionKey: ctx.SessionKey!,
        isMainSession: false,
        isNewSession: false,
        runAuthority: ctx.TrustedRunAuthority,
        originClass: resolveSystemEventOriginClass(ctx.InputProvenance?.origin),
      });
      drainedText = drained?.text;
      drainedEvents = (drained?.data as { events?: Array<{ at: number; text: string }> } | undefined)?.events;
      return { text: "SENTRY_OK" };
    });

    const result = await runSentryOnce({ cfg, reason: "outside-events" });
    expect(result.status).toBe("ran");
    expect(drainedEvents).toHaveLength(2);
    expect(drainedEvents?.map((event) => event.text)).toEqual(["Duplicate webhook ping", "Duplicate webhook ping"]);
    const matchingLines = (drainedText ?? "").split("\n").filter((line) => line.includes("Duplicate webhook ping"));
    expect(matchingLines).toHaveLength(2);
    for (const line of matchingLines) {
      expect(line.startsWith("System (untrusted): ")).toBe(true);
    }
    expect(peekSystemEventEntries(sessionKey)).toEqual([]);
    expect(peekSystemEventEntries(isolatedKey)).toEqual([]);
  });
});
