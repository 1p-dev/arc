import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type CliOwnerRunDoor, cliOwnerRunDoor, resetCliOwnerRunsForTest } from "../agents/cli-owner-runs.js";
import * as replyModule from "../auto-reply/reply.js";
import type { MsgContext } from "../auto-reply/templating.js";
import type { PlayerOneConfig } from "../config/config.js";
import { resolveMainSessionKey, resolveStorePath } from "../config/sessions.js";
import { resetOutsideWakeLimitForTests } from "./outside-wake-limit.js";
import { runSentryOnce } from "./sentry-runner.js";
import { resetSentryWakeStateForTests } from "./sentry-wake.js";
import { enqueueSystemEvent, resetSystemEventsForTest } from "./system-events.js";

/**
 * A heartbeat run in its own session (`isolatedSession`) is marked, for the check on a model that runs as a program
 * here, as the heartbeat of the session it is for, while its reply runs. A heartbeat in the session itself, and one
 * carrying outside events, is not marked.
 */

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

async function createConfig(opts: { isolatedSession?: boolean }): Promise<{
  cfg: PlayerOneConfig;
  sessionKey: string;
}> {
  const dir = path.join(fixtureRoot, `case-${fixtureCount++}`);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "SENTRY.md"), "- Check operator services\n", "utf-8");
  const storePath = path.join(dir, "sessions.json");
  const cfg = {
    agents: {
      defaults: {
        workspace: dir,
        sentry: {
          every: "30m",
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

/** What the reply saw of its run while it ran. */
type SeenReply = { sessionKey: string | undefined; runId: string | undefined; door: CliOwnerRunDoor | undefined };

function recordReplies(reply: () => Promise<Awaited<ReturnType<typeof replyModule.getReplyFromConfig>>>) {
  const seen: SeenReply[] = [];
  vi.spyOn(replyModule, "getReplyFromConfig").mockImplementation(async (ctx: MsgContext, opts) => {
    const runId = (opts as { runId?: string } | undefined)?.runId;
    seen.push({ sessionKey: ctx.SessionKey, runId, door: cliOwnerRunDoor(runId) });
    return await reply();
  });
  return seen;
}

beforeAll(async () => {
  fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), "p1-sentry-cli-owner-"));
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
  resetCliOwnerRunsForTest();
});

afterEach(() => {
  vi.restoreAllMocks();
  resetSystemEventsForTest();
  resetSentryWakeStateForTests();
  resetOutsideWakeLimitForTests();
  resetCliOwnerRunsForTest();
});

describe("runSentryOnce marks a heartbeat in its own session", () => {
  it("marks the isolated heartbeat as the main session's heartbeat while its reply runs", async () => {
    const { cfg, sessionKey } = await createConfig({ isolatedSession: true });
    expect(sessionKey).toBe("agent:main:main");
    const seen = recordReplies(async () => ({ text: "SENTRY_OK" }));

    const result = await runSentryOnce({ cfg, reason: "interval" });

    expect(result.status).toBe("ran");
    expect(seen).toHaveLength(1);
    expect(seen[0]?.sessionKey).toBe(`${sessionKey}:sentry`);
    expect(seen[0]?.runId?.trim()).toBeTruthy();
    expect(seen[0]?.door).toEqual({ kind: "isolated-heartbeat", forSessionKey: sessionKey });
    expect(cliOwnerRunDoor(seen[0]?.runId)).toBeUndefined();
  });

  it("gives each isolated heartbeat a new run id", async () => {
    const { cfg } = await createConfig({ isolatedSession: true });
    const seen = recordReplies(async () => ({ text: "SENTRY_OK" }));

    await runSentryOnce({ cfg, reason: "interval" });
    await runSentryOnce({ cfg, reason: "interval" });

    expect(seen).toHaveLength(2);
    expect(seen[0]?.runId).not.toBe(seen[1]?.runId);
    expect(seen.map((reply) => reply.door?.kind)).toEqual(["isolated-heartbeat", "isolated-heartbeat"]);
  });

  it("releases the mark when the isolated reply throws", async () => {
    const { cfg } = await createConfig({ isolatedSession: true });
    const seen = recordReplies(async () => {
      throw new Error("LLM unavailable");
    });

    const result = await runSentryOnce({ cfg, reason: "interval" });

    expect(result).toEqual({ status: "failed", reason: "LLM unavailable" });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.door?.kind).toBe("isolated-heartbeat");
    expect(cliOwnerRunDoor(seen[0]?.runId)).toBeUndefined();
  });

  it("marks the isolated heartbeat that drains the owner's own events", async () => {
    const { cfg, sessionKey } = await createConfig({ isolatedSession: true });
    enqueueSystemEvent("Operator note", { sessionKey, origin: "operator" });
    const seen = recordReplies(async () => ({ text: "SENTRY_OK" }));

    const result = await runSentryOnce({ cfg, reason: "interval" });

    expect(result.status).toBe("ran");
    expect(seen).toHaveLength(1);
    expect(seen[0]?.door).toEqual({ kind: "isolated-heartbeat", forSessionKey: sessionKey });
  });

  it("does not mark a heartbeat in the main session, which runs under its own run id", async () => {
    const { cfg, sessionKey } = await createConfig({ isolatedSession: false });
    const seen = recordReplies(async () => ({ text: "SENTRY_OK" }));

    const result = await runSentryOnce({ cfg, reason: "interval" });

    expect(result.status).toBe("ran");
    expect(seen).toHaveLength(1);
    expect(seen[0]?.sessionKey).toBe(sessionKey);
    expect(seen[0]?.runId?.trim()).toBeTruthy();
    expect(seen[0]?.door).toBeUndefined();
  });

  it("does not mark an isolated heartbeat that carries outside events", async () => {
    const { cfg, sessionKey } = await createConfig({ isolatedSession: true });
    enqueueSystemEvent("Webhook says hi", { sessionKey, origin: "hook" });
    const seen = recordReplies(async () => ({ text: "SENTRY_OK" }));

    const result = await runSentryOnce({ cfg, reason: "hook:wake" });

    expect(result.status).toBe("ran");
    expect(result).toMatchObject({ outsideEventsOnly: true });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.sessionKey).toBe(`${sessionKey}:sentry`);
    expect(seen[0]?.door).toBeUndefined();
  });

  it("does not mark an isolated run of outside events on an outside-events wake", async () => {
    const { cfg, sessionKey } = await createConfig({ isolatedSession: true });
    enqueueSystemEvent("Software wake", { sessionKey, origin: "api" });
    const seen = recordReplies(async () => ({ text: "SENTRY_OK" }));

    const result = await runSentryOnce({ cfg, reason: "outside-events" });

    expect(result).toMatchObject({ status: "ran", outsideEventsOnly: true });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.door).toBeUndefined();
  });

  it("marks the isolated heartbeat for the owner's events when outside events also wait, and leaves those queued", async () => {
    const { cfg, sessionKey } = await createConfig({ isolatedSession: true });
    enqueueSystemEvent("Operator note", { sessionKey, origin: "operator" });
    enqueueSystemEvent("Software wake", { sessionKey, origin: "api" });
    const seen = recordReplies(async () => ({ text: "SENTRY_OK" }));

    const result = await runSentryOnce({ cfg, reason: "interval" });

    expect(result.status).toBe("ran");
    expect(result).not.toMatchObject({ outsideEventsOnly: true });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.door).toEqual({ kind: "isolated-heartbeat", forSessionKey: sessionKey });
  });
});
