import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { scaleTestTimeout } from "../../../../test/helpers/timeout-scale.js";

/**
 * Idle compaction end to end on a real Pi session, with the timer's clock
 * faked and everything else real
 * (private-repo/1p/plans/session-compaction-strategies/, tasks 4.1 and 4.2).
 *
 * Two real turns of a Telegram chat over its idle threshold go to the
 * test-harness provider through the embedded runner, and their end arms the
 * check from the session's row. The gateway "restarts": the timer, this
 * process's record of the last turn and the sessions database go, and a new
 * timer arms the check again from the store, for the same time. The session's
 * model is then changed, and the clock moved to the check: the session is
 * compacted by the cache-reusing call, on the model of its last reply, and
 * nothing reaches the channel. A check armed again for the same request finds
 * the compaction and skips. A web chat under its threshold gets no check.
 *
 * The harness provider publishes no cache lifetime, so here it keeps a request
 * for an hour, as Claude with `ttl: "1h"` does.
 */

vi.mock("../prompt-cache-lifetime.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../prompt-cache-lifetime.js")>();
  return {
    ...actual,
    resolvePromptCacheLifetime: (route: Parameters<typeof actual.resolvePromptCacheLifetime>[0]) =>
      route.provider === "player-one-test-harness" ? 60 * 60_000 : actual.resolvePromptCacheLifetime(route),
  };
});

const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "idle-compaction-"));
const previousEnv = {
  HOME: process.env.HOME,
  PLAYER_ONE_STATE_DIR: process.env.PLAYER_ONE_STATE_DIR,
  PLAYER_ONE_CONFIG_PATH: process.env.PLAYER_ONE_CONFIG_PATH,
  PLAYER_ONE_TEST_HARNESS_PROVIDER: process.env.PLAYER_ONE_TEST_HARNESS_PROVIDER,
  PLAYER_ONE_TEST_HARNESS_PROVIDER_PORT: process.env.PLAYER_ONE_TEST_HARNESS_PROVIDER_PORT,
};
const HARNESS_PORT = 21_000 + (process.pid % 900);
process.env.HOME = tempHome;
process.env.PLAYER_ONE_STATE_DIR = path.join(tempHome, ".1p");
delete process.env.PLAYER_ONE_CONFIG_PATH;
process.env.PLAYER_ONE_TEST_HARNESS_PROVIDER = "1";
process.env.PLAYER_ONE_TEST_HARNESS_PROVIDER_PORT = String(HARNESS_PORT);
fs.mkdirSync(process.env.PLAYER_ONE_STATE_DIR, { recursive: true });

const { TEST_HARNESS_PROVIDER_ID } = await import("../../test-harness/catalog.js");
const { ensureTestHarnessServerStarted, stopTestHarnessServer, testHarnessServerState } =
  await import("../../test-harness/registry.js");
const { runEmbeddedPiAgent } = await import("../run.js");
const { resetSessionLastTurnsForTests } = await import("./session-last-turn.js");
const { readStoredSessionLastTurn } = await import("./session-last-turn-store.js");
const { loadConfig } = await import("../../../config/config.js");
const { clearSessionStoreCacheForTest, getSessionEntry, mutateSessionStoreEntry, resolveStorePath } =
  await import("../../../config/sessions.js");
const { setSessionsDbPathForTests } = await import("../../../config/sessions/sessions-db.js");
const { getDefaultConfig, writePromptConfig } = await import("../../prompt-config/config.js");
const { LEAN_TOOL_KERNEL } = await import("../../tools/policy/lean-tool-kernel.js");
const { PLAYER_ONE_COMPACTION_CACHE_CALL_PURPOSE_MARKER } = await import("../../compaction-prompt.js");
const { readCompactionStatusEdgeData } = await import("../../compaction-status.js");
const { peekSystemEventEntries } = await import("../../../infra/system-events.js");
const { subscribeDomainEvents } = await import("../../../infra/domain-events/bus.js");
const { createIdleCompactionTimer } = await import("../../../gateway/idle-compaction.js");
const { installIdleCompactionTimer } = await import("../../../gateway/idle-compaction-running.js");
const { liveIdleCompactionDeps } = await import("../../../gateway/idle-compaction-live.js");
const { registerChannelChatOwnerCheck } = await import("../../tools/policy/operator-devices.js");

const AGENT_ID = "dev";
const MODEL = "chat-128k";
const MINUTE_MS = 60_000;
const CHANNEL_SESSION_ID = "00000000-0000-4000-8000-00000000d001";
const CHANNEL_KEY = `agent:${AGENT_ID}:telegram:direct:4242`;
const QUIET_SESSION_ID = "00000000-0000-4000-8000-00000000d002";
const QUIET_KEY = `agent:${AGENT_ID}:aa:idle-quiet`;
const workspaceDir = path.join(tempHome, "workspace");
// Where every dispatcher puts them (`resolveAgentDir`, the agent's sessions
// folder): the run that only compacts takes its place from the live row and
// the configuration, and refuses a turn that names another.
const agentHome = path.join(process.env.PLAYER_ONE_STATE_DIR, "agents", AGENT_ID);
const agentDir = path.join(agentHome, "agent");
const sessionsDir = path.join(agentHome, "sessions");
const channelFile = path.join(sessionsDir, "idle-channel.jsonl");
const quietFile = path.join(sessionsDir, "idle-quiet.jsonl");
const CASE_BUDGET_MS = scaleTestTimeout(300_000);
const rawConfig = {
  agents: { list: [{ id: AGENT_ID }], defaults: { workspace: workspaceDir } },
  // Both a disabled skill and an enabled skill holding unresolved SecretRefs:
  // idle compaction without a skillsSnapshot must skip both rather than failing.
  skills: {
    entries: {
      "disabled-secret-skill": {
        enabled: false,
        apiKey: { source: "file", provider: "default", id: "/skills/entries/disabled-secret-skill/apiKey" },
      },
      "broken-enabled-skill": {
        apiKey: { source: "vault", provider: "player-one", id: "broken-enabled-secret-ref" },
      },
    },
  },
};

type WireBody = { messages?: Array<{ role?: string; content?: unknown }>; model?: string };
type Line = { type?: string; message?: unknown };

function sentBodies(sessionKey: string): WireBody[] {
  return (testHarnessServerState()?.getCaptures(sessionKey) ?? []).map((capture) => capture.body as WireBody);
}

function isCompactionCall(body: WireBody | undefined): boolean {
  return JSON.stringify(body?.messages?.at(-1)?.content ?? "").includes(
    PLAYER_ONE_COMPACTION_CACHE_CALL_PURPOSE_MARKER,
  );
}

function lines(file: string): Line[] {
  return fs
    .readFileSync(file, "utf8")
    .split(/\r?\n/u)
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as Line);
}

/** The callbacks a channel's delivery hangs on a turn. */
function deliverySpies() {
  return {
    onPartialReply: vi.fn(),
    onAssistantMessageStart: vi.fn(),
    onBlockReply: vi.fn(),
    onBlockReplyFlush: vi.fn(),
    onReasoningStream: vi.fn(),
    onToolResult: vi.fn(),
    onAgentEvent: vi.fn(),
  };
}

/** A timer on the live effects, with a clock the test moves and timeouts it runs itself. */
function fakeClockTimer() {
  const clock = { offset: 0 };
  const scheduled: Array<{ run: () => void; at: number; cancelled: boolean }> = [];
  const now = () => Date.now() + clock.offset;
  const timer = createIdleCompactionTimer({
    ...liveIdleCompactionDeps(),
    now,
    schedule: (run, delayMs) => {
      const item = { run, at: now() + delayMs, cancelled: false };
      scheduled.push(item);
      return () => {
        item.cancelled = true;
      };
    },
  });
  /**
   * Runs every timeout due by the clock's time, and waits for the checks they
   * start. The clock is the real one moved, so a timeout scheduled and the
   * reading that runs it are a few milliseconds apart: a second's slack.
   */
  const runDue = async () => {
    const at = now() + 1_000;
    for (const item of scheduled.splice(0)) {
      if (!item.cancelled && item.at <= at) {
        item.run();
      } else if (!item.cancelled) {
        scheduled.push(item);
      }
    }
    await timer.settled();
  };
  const moveTo = async (at: number) => {
    clock.offset = at - Date.now();
    await runDue();
  };
  return { timer, moveTo, runDue };
}

describe("idle compaction on a real Pi session", () => {
  let storePath = "";
  let stopTimer: () => void = () => {};
  let armedAtFirst: { at: number; lastRequestStartedAt: number } | undefined;
  let armedAfterRestart: { at: number; lastRequestStartedAt: number } | undefined;
  let rearmed: { scanned: number; armed: number };
  let lastRequest: WireBody;
  let compactionRequests: WireBody[];
  let addedLines: Line[];
  let checkAfterCompaction: ReturnType<ReturnType<typeof fakeClockTimer>["timer"]["checks"]>;
  let checkAfterRepeat: ReturnType<ReturnType<typeof fakeClockTimer>["timer"]["checks"]>;
  let requestsOnRepeat = 0;
  let rowBefore: ReturnType<typeof getSessionEntry>;
  let rowAfter: ReturnType<typeof getSessionEntry>;
  let quietPlan: ReturnType<ReturnType<typeof fakeClockTimer>["timer"]["arm"]>;
  let quietChecks: ReturnType<ReturnType<typeof fakeClockTimer>["timer"]["checks"]>;
  let systemEventsBefore = 0;
  let systemEventsAfter = 0;
  /** The chat's compaction episodes as clients hear them: start and end. */
  const episodeEvents: Array<{ type: string; payload: unknown }> = [];
  let eventsOfCompaction: typeof episodeEvents = [];
  let eventsOfRepeat: typeof episodeEvents = [];
  let stopEvents: () => void = () => {};
  const delivery = deliverySpies();

  beforeAll(async () => {
    setSessionsDbPathForTests(path.join(tempHome, "sessions.db"));
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(path.join(workspaceDir, "skills", "disabled-secret-skill"), { recursive: true });
    fs.writeFileSync(
      path.join(workspaceDir, "skills", "disabled-secret-skill", "SKILL.md"),
      [
        "---",
        "name: disabled-secret-skill",
        "description: Disabled skill with unresolved SecretRef",
        `metadata: '{"player-one":{"primaryEnv":"DISABLED_SECRET_SKILL_KEY"}}'`,
        "---",
        "",
        "Disabled skill.",
        "",
      ].join("\n"),
    );
    fs.mkdirSync(path.join(workspaceDir, "skills", "broken-enabled-skill"), { recursive: true });
    fs.writeFileSync(
      path.join(workspaceDir, "skills", "broken-enabled-skill", "SKILL.md"),
      [
        "---",
        "name: broken-enabled-skill",
        "description: Enabled skill with unresolved SecretRef",
        `metadata: '{"player-one":{"primaryEnv":"BROKEN_ENABLED_SKILL_KEY"}}'`,
        "---",
        "",
        "Broken enabled skill.",
        "",
      ].join("\n"),
    );
    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.writeFileSync(path.join(process.env.PLAYER_ONE_STATE_DIR ?? "", "1p.json"), JSON.stringify(rawConfig));
    const workerConfig = getDefaultConfig("worker");
    await writePromptConfig(workspaceDir, {
      ...workerConfig,
      tools: { hinted: [], ...workerConfig.tools, forceLoaded: [...LEAN_TOOL_KERNEL, "read", "exec"] },
    });
    if (!ensureTestHarnessServerStarted()) {
      throw new Error("the test harness provider did not start");
    }
    const config = loadConfig();
    storePath = resolveStorePath(config.session?.store, { agentId: AGENT_ID });
    // The rows a dispatcher writes before the run starts. The Telegram chat
    // compacts while idle past 1% of its room, so two short turns are over
    // it; the web chat only past 100%, so it never is.
    await mutateSessionStoreEntry({
      storePath,
      sessionKey: CHANNEL_KEY,
      mutate: () => ({
        sessionId: CHANNEL_SESSION_ID,
        sessionFile: channelFile,
        updatedAt: Date.now(),
        compaction: { idle: { percent: 1 } },
      }),
    });
    await mutateSessionStoreEntry({
      storePath,
      sessionKey: QUIET_KEY,
      mutate: () => ({
        sessionId: QUIET_SESSION_ID,
        sessionFile: quietFile,
        updatedAt: Date.now(),
        compaction: { idle: { percent: 100 } },
      }),
    });

    // No owner check is registered (the gateway registers it at start, `gateway/server.impl.ts`), so the Telegram
    // direct chat counts as a contact's: the inside rule refuses it the devices and hides Sidekick entries from it.
    // It still compacts while idle, as on main, since its history holds no such entry to hide (Mai, 24 Nov 21:25:
    // compaction follows the settings rule, not the inside rule; `attemptHistoryHidesEntries`).
    registerChannelChatOwnerCheck(() => false);

    let current = fakeClockTimer();
    stopTimer = installIdleCompactionTimer(current.timer);

    const channelTurn: Omit<Parameters<typeof runEmbeddedPiAgent>[0], "prompt" | "runId"> = {
      agentId: AGENT_ID,
      trigger: "user",
      messageChannel: "telegram",
      origin: { provider: "telegram" },
      senderIsOwner: true,
      ownerAuthoritySource: "connection",
      inputProvenance: { kind: "external_user", sourceChannel: "telegram" },
      workspaceDir,
      agentDir,
      config,
      provider: TEST_HARNESS_PROVIDER_ID,
      model: MODEL,
      timeoutMs: scaleTestTimeout(120_000),
      sessionId: CHANNEL_SESSION_ID,
      sessionKey: CHANNEL_KEY,
      sessionFile: channelFile,
    };
    const first = await runEmbeddedPiAgent({ ...channelTurn, prompt: "first question", runId: "idle-turn-1" });
    expect(first.meta.error ?? null).toBeNull();
    const second = await runEmbeddedPiAgent({
      ...channelTurn,
      ...delivery,
      prompt: `second question: ${"the long part of it. ".repeat(1_000)}`,
      runId: "idle-turn-2",
    });
    expect(second.meta.error ?? null).toBeNull();
    lastRequest = sentBodies(CHANNEL_KEY).at(-1)!;
    armedAtFirst = current.timer.checks(CHANNEL_KEY).nextCheck;

    const quiet = await runEmbeddedPiAgent({
      ...channelTurn,
      messageChannel: "webchat",
      origin: { provider: "webchat" },
      inputProvenance: { kind: "external_user", sourceChannel: "webchat" },
      sessionId: QUIET_SESSION_ID,
      sessionKey: QUIET_KEY,
      sessionFile: quietFile,
      prompt: "a quiet question",
      runId: "idle-quiet-1",
    });
    expect(quiet.meta.error ?? null).toBeNull();
    quietChecks = current.timer.checks(QUIET_KEY);
    quietPlan = current.timer.arm({ sessionKey: QUIET_KEY, agentId: AGENT_ID });

    // The restart: the timer, this process's record and the database go.
    stopTimer();
    resetSessionLastTurnsForTests();
    clearSessionStoreCacheForTest();
    current = fakeClockTimer();
    stopTimer = installIdleCompactionTimer(current.timer);
    rearmed = await current.timer.rearmAll();
    armedAfterRestart = current.timer.checks(CHANNEL_KEY).nextCheck;

    // The operator picks another model while the chat is idle.
    await mutateSessionStoreEntry({
      storePath,
      sessionKey: CHANNEL_KEY,
      mutate: (existing) =>
        existing ? { ...existing, providerOverride: TEST_HARNESS_PROVIDER_ID, modelOverride: "chat-64k" } : undefined,
    });
    for (const spy of Object.values(delivery)) {
      spy.mockClear();
    }
    systemEventsBefore = peekSystemEventEntries(CHANNEL_KEY).length;
    rowBefore = getSessionEntry(storePath, CHANNEL_KEY);
    const linesBefore = lines(channelFile).length;
    const requestsBefore = sentBodies(CHANNEL_KEY).length;
    stopEvents = subscribeDomainEvents((event) => {
      if (event.type.startsWith("chat.compaction.")) {
        episodeEvents.push({ type: event.type, payload: event.payload });
      }
    });

    await current.moveTo(armedAfterRestart?.at ?? Number.POSITIVE_INFINITY);
    compactionRequests = sentBodies(CHANNEL_KEY).slice(requestsBefore);
    addedLines = lines(channelFile).slice(linesBefore);
    checkAfterCompaction = current.timer.checks(CHANNEL_KEY);
    systemEventsAfter = peekSystemEventEntries(CHANNEL_KEY).length;
    rowAfter = getSessionEntry(storePath, CHANNEL_KEY);
    eventsOfCompaction = episodeEvents.splice(0);

    // Armed again for the same request, as a turn's end with no new reply would.
    const requestsBeforeRepeat = sentBodies(CHANNEL_KEY).length;
    current.timer.arm({ sessionKey: CHANNEL_KEY, agentId: AGENT_ID });
    await current.runDue();
    requestsOnRepeat = sentBodies(CHANNEL_KEY).length - requestsBeforeRepeat;
    checkAfterRepeat = current.timer.checks(CHANNEL_KEY);
    eventsOfRepeat = episodeEvents.splice(0);
  }, CASE_BUDGET_MS);

  afterAll(async () => {
    stopEvents();
    registerChannelChatOwnerCheck(() => false);
    stopTimer();
    await stopTestHarnessServer();
    setSessionsDbPathForTests(null);
    fs.rmSync(tempHome, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
    for (const [name, value] of Object.entries(previousEnv)) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  }, CASE_BUDGET_MS);

  it("arms the check at the turn's end, 54 minutes after the last request started", () => {
    const stored = readStoredSessionLastTurn(rowBefore);
    expect(stored.ok).toBe(true);
    if (!stored.ok) {
      return;
    }
    expect(armedAtFirst).toEqual({
      at: stored.request.startedAt + 54 * MINUTE_MS,
      lastRequestStartedAt: stored.request.startedAt,
    });
  });

  it("arms it again from the store after a restart, for the same time", () => {
    expect(rearmed.armed).toBeGreaterThanOrEqual(1);
    expect(armedAfterRestart).toEqual(armedAtFirst);
  });

  it("gives a chat under its threshold no check", () => {
    expect(quietChecks).toEqual({});
    expect(quietPlan).toEqual({ arm: false, reason: "under_threshold" });
  });

  it("compacts by the cache-reusing call, on the model of the last reply, with the last turn's request before the instruction", () => {
    expect(compactionRequests).toHaveLength(1);
    const [call] = compactionRequests;
    expect(isCompactionCall(call)).toBe(true);
    expect(call?.model).toBe(lastRequest.model);
    expect(call?.messages?.slice(0, -1)).toEqual(lastRequest.messages);
    expect(checkAfterCompaction.nextCheck).toBeUndefined();
    expect(checkAfterCompaction.lastCheck).toEqual({ at: expect.any(Number), outcome: "compacted" });
    expect(checkAfterCompaction.lastCheck?.at).toBeGreaterThanOrEqual(armedAfterRestart?.at ?? Number.NaN);
  });

  it("records the compaction as made while idle, and counts it as every compaction is counted", () => {
    expect(addedLines.filter((line) => line.type === "compaction")).toHaveLength(1);
    const requested = addedLines
      .map((line) => readCompactionStatusEdgeData(line.message))
      .find((edge) => edge?.state === "requested");
    expect(requested?.data).toMatchObject({ requestSource: "auto", autoCause: "idle" });
    expect(rowAfter?.compactionCount).toBe((rowBefore?.compactionCount ?? 0) + 1);
  });

  it("sends nothing to the channel and wakes nothing", () => {
    for (const [name, spy] of Object.entries(delivery)) {
      expect(spy, name).not.toHaveBeenCalled();
    }
    expect(systemEventsAfter).toBe(systemEventsBefore);
  });

  it("announces one episode to the chat, started as idle's and ended completed", () => {
    expect(eventsOfCompaction.map((event) => event.type)).toEqual(["chat.compaction.start", "chat.compaction.end"]);
    const [start, end] = eventsOfCompaction;
    expect(start?.payload).toMatchObject({ requestSource: "auto", autoCause: "idle" });
    expect(end?.payload).toMatchObject({ completed: true });
  });

  it("skips a check armed again for the same request, since the transcript holds the compaction, and opens no episode", () => {
    expect(requestsOnRepeat).toBe(0);
    expect(checkAfterRepeat.lastCheck).toMatchObject({ outcome: "skipped", reason: "compacted_since" });
    expect(eventsOfRepeat).toEqual([]);
  });
});
