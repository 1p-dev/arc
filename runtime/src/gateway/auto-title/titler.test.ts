/**
 * The bounds on the server-side titler.
 *
 * The eligibility rules are pinned next door in conversation.test.ts. What is
 * pinned here is everything that stops a helpful feature becoming a bill: one
 * attempt in flight per chat, two across the gateway, a back-off after a
 * failure, a ceiling on attempts, a config switch, and the guarantee that none
 * of it can throw into the run end that scheduled it.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createProjectPoolFixture } from "../../../test/helpers/project-pools.js";

const loadConfig = vi.hoisted(() => vi.fn());
const completeSimpleText = vi.hoisted(() => vi.fn());
const setAuthoritativeSessionTitle = vi.hoisted(() => vi.fn());
const readAutoTitleSessionRow = vi.hoisted(() => vi.fn());
const readAutoTitleMessages = vi.hoisted(() => vi.fn());
const resolveAgentDir = vi.hoisted(() => vi.fn());
const readSessionLastTurnUseContext = vi.hoisted(() => vi.fn());

vi.mock("../../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/config.js")>()),
  loadConfig,
}));
vi.mock("../../agents/simple-completion.js", () => ({ completeSimpleText }));
vi.mock("../../agents/agent-scope.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/agent-scope.js")>()),
  resolveAgentDir,
}));
vi.mock("../../sessions/session-title-authority.js", () => ({ setAuthoritativeSessionTitle }));
vi.mock("./session-row.js", () => ({ readAutoTitleSessionRow }));
vi.mock("./transcript.js", () => ({ readAutoTitleMessages }));
vi.mock("../../agents/turn-use-context-of-run.js", () => ({ readSessionLastTurnUseContext }));

import { saveAuthProfileStore } from "../../agents/auth-profiles.js";
import { setProvidersDbPathForTests, upsertProvider } from "../../agents/providers/store.js";
import { writeAccountPool } from "../../agents/routing/pools-store.js";
import { flushRouterCaches } from "../../agents/routing/router.js";
import { setModelSwitch, setRoutingDbPathForTests, writeRoutingTable } from "../../agents/routing/store.js";
import { currentTurnUseScope } from "../../agents/turn-use-scope.js";
import { getPlayerOneDb } from "../../player-one-db/database.js";
import { setSessionProjectId } from "../../projects/store.js";
import { MIN_WORDS_BEFORE_TITLE } from "./conversation.js";
import { readAutoTitleStateForTest, resetAutoTitleStateForTest, scheduleAutoTitle } from "./titler.js";

const CHAT = "agent:main:aa:0d1f2e3a";

/** Enough real conversation to be titleable, with an exact word count. */
function titleableMessages() {
  const filler = Array.from({ length: MIN_WORDS_BEFORE_TITLE }, (_, i) => `word${i}`).join(" ");
  return [
    { role: "user" as const, text: "how do I export invoices" },
    { role: "assistant" as const, text: filler },
  ];
}

/** Let every already-resolved promise in the titler settle. */
async function flush(): Promise<void> {
  for (let i = 0; i < 20; i++) {
    await Promise.resolve();
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/**
 * Connect the dev fake provider in this test's own providers.db (a fresh temp
 * path per test, so it cannot leak): the router keeps only connected providers' rows.
 */
function connectDevFake(): void {
  upsertProvider(
    { id: "player-one-dev-fake", type: "player-one-dev-fake", enabled: true, discovery: false },
    "operator",
  );
  // A fixture provider is never used by itself (canon/fixture-providers.ts): the operator allows each fake model.
  for (const id of ["echo-32k", "echo-64k", "echo-128k"]) {
    setModelSwitch("chat", `player-one-dev-fake/${id}`, "always");
  }
  flushRouterCaches();
}

describe("scheduleAutoTitle", () => {
  beforeEach(() => {
    // The Model Router is REAL here, not mocked, so its store must be this
    // test's own: left alone it reads the routing table of whoever runs the test.
    const routingDir = fs.mkdtempSync(path.join(os.tmpdir(), "auto-title-routing-"));
    setRoutingDbPathForTests(path.join(routingDir, "routing.db"));
    setProvidersDbPathForTests(path.join(routingDir, "providers.db"));
    flushRouterCaches();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-17T10:00:00Z"));
    resetAutoTitleStateForTest();
    loadConfig.mockReset().mockReturnValue({});
    resolveAgentDir.mockReset().mockReturnValue("/state/agents/main/agent");
    completeSimpleText.mockReset().mockResolvedValue("Exporting invoices");
    readSessionLastTurnUseContext.mockReset().mockReturnValue({ unattended: false, outside: false });
    setAuthoritativeSessionTitle.mockReset().mockResolvedValue({ state: "changed", current: null });
    readAutoTitleSessionRow
      .mockReset()
      .mockReturnValue({ agentId: "main", transcriptPath: "/state/x.jsonl", title: null, titleSource: null });
    readAutoTitleMessages.mockReset().mockResolvedValue(titleableMessages());
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    setRoutingDbPathForTests(null);
    setProvidersDbPathForTests(null);
    flushRouterCaches();
  });

  it("titles a chat in the turn it follows: an outsider's chat is titled as outside (T-1207)", async () => {
    readSessionLastTurnUseContext.mockReturnValue({ unattended: false, outside: true });
    let seen: unknown = "not called";
    completeSimpleText.mockImplementation(async () => {
      seen = currentTurnUseScope() ?? null;
      return "Exporting invoices";
    });
    scheduleAutoTitle({ sessionKey: CHAT });
    await flush();

    expect(readSessionLastTurnUseContext).toHaveBeenCalledWith(CHAT);
    expect(seen).toEqual({ unattended: false, outside: true });
  });

  it("titles an eligible chat and saves it through the authority as 'auto'", async () => {
    scheduleAutoTitle({ sessionKey: CHAT });
    await flush();

    expect(completeSimpleText).toHaveBeenCalledTimes(1);
    const call = completeSimpleText.mock.calls[0][0];
    expect(call.message).toContain("aim for 2 to 5 words, never more than 6");
    expect(call.message).toContain("how do I export invoices");
    expect(call.agentId).toBe("main");
    expect(setAuthoritativeSessionTitle).toHaveBeenCalledWith({
      sessionKey: CHAT,
      agentId: "main",
      title: "Exporting invoices",
      source: "auto",
    });
  });

  it("uses the model the operator's 'Chat titles' routing rule names", async () => {
    connectDevFake();
    // The rule the Model Router settings page offers: scope = auto-title.
    writeRoutingTable({
      rules: [
        {
          id: "chat-titles",
          when: [{ provider: "scope", value: "auto-title" }],
          use: { models: ["player-one-dev-fake/echo-32k"] },
        },
      ],
    });
    flushRouterCaches();

    scheduleAutoTitle({ sessionKey: CHAT });
    await flush();

    expect(completeSimpleText).toHaveBeenCalledTimes(1);
    expect(completeSimpleText.mock.calls[0][0].modelRef).toEqual({
      provider: "player-one-dev-fake",
      model: "echo-32k",
    });
  });

  it("stays on the account the chat uses, with its pinned credential", async () => {
    connectDevFake();
    // No rule: the need tier picks on the chat's own account, which has no row
    // for the need here, so the title runs on the chat's own model and profile.
    readAutoTitleSessionRow.mockReturnValue({
      agentId: "main",
      transcriptPath: "/state/x.jsonl",
      title: null,
      titleSource: null,
      modelProvider: "player-one-dev-fake",
      model: "echo-32k",
      authProfileOverride: "player-one-dev-fake:me",
    });

    scheduleAutoTitle({ sessionKey: CHAT });
    await flush();

    expect(completeSimpleText.mock.calls[0][0]).toMatchObject({
      modelRef: { provider: "player-one-dev-fake", model: "echo-32k" },
      profileId: "player-one-dev-fake:me",
    });
  });

  it("names no account when the chat's is another provider's, as after a fallback answered", async () => {
    connectDevFake();
    readAutoTitleSessionRow.mockReturnValue({
      agentId: "main",
      transcriptPath: "/state/x.jsonl",
      title: null,
      titleSource: null,
      modelProvider: "player-one-dev-fake",
      model: "echo-32k",
      authProfileOverride: "anthropic:work",
    });

    scheduleAutoTitle({ sessionKey: CHAT });
    await flush();

    expect(completeSimpleText.mock.calls[0][0]).toMatchObject({
      modelRef: { provider: "player-one-dev-fake", model: "echo-32k" },
    });
    expect(completeSimpleText.mock.calls[0][0]).not.toHaveProperty("profileId");
  });

  it("follows the chat to the account it moved to at a limit (A-1125-18)", async () => {
    connectDevFake();
    // The run wrote the move on the row when it left the limited account, so the title asks the new one.
    readAutoTitleSessionRow.mockReturnValue({
      agentId: "main",
      transcriptPath: "/state/x.jsonl",
      title: null,
      titleSource: null,
      modelProvider: "player-one-dev-fake",
      model: "echo-32k",
      authProfileOverride: "player-one-dev-fake:moved-to",
    });

    scheduleAutoTitle({ sessionKey: CHAT });
    await flush();

    expect(completeSimpleText.mock.calls[0][0]).toMatchObject({ profileId: "player-one-dev-fake:moved-to" });
  });

  it("hands each model the level its route entry carries", async () => {
    connectDevFake();
    writeRoutingTable({
      rules: [
        {
          id: "chat-titles",
          when: [{ provider: "scope", value: "auto-title" }],
          use: { models: ["player-one-dev-fake/echo-32k[low]"] },
        },
      ],
    });
    flushRouterCaches();

    scheduleAutoTitle({ sessionKey: CHAT });
    await flush();

    expect(completeSimpleText.mock.calls[0][0]).toMatchObject({
      modelRef: { provider: "player-one-dev-fake", model: "echo-32k" },
      thinking: "low",
    });
  });

  // tenant-1a2b3c4e at 0.3.248: the rule led with a model that produced no title,
  // its second would have served, and only the first was ever asked.
  describe("a rule with more than one model", () => {
    beforeEach(() => {
      connectDevFake();
      writeRoutingTable({
        rules: [
          {
            id: "chat-titles",
            when: [{ provider: "scope", value: "auto-title" }],
            use: { models: ["player-one-dev-fake/echo-32k", "player-one-dev-fake/echo-128k"] },
          },
        ],
      });
      flushRouterCaches();
    });

    it("asks the next model when the first refuses the request", async () => {
      completeSimpleText.mockRejectedValueOnce(new Error("Unsupported parameter"));
      scheduleAutoTitle({ sessionKey: CHAT });
      await flush();

      expect(completeSimpleText.mock.calls.map((call) => call[0].modelRef?.model)).toEqual(["echo-32k", "echo-128k"]);
      expect(setAuthoritativeSessionTitle).toHaveBeenCalledTimes(1);
      // Titled, so nothing is owed: no attempt left to back off from.
      expect(readAutoTitleStateForTest().sessions.get(CHAT)?.settled).toBe(true);
    });

    it("asks the next model when the first answers with nothing", async () => {
      completeSimpleText.mockResolvedValueOnce("  ");
      scheduleAutoTitle({ sessionKey: CHAT });
      await flush();

      expect(completeSimpleText).toHaveBeenCalledTimes(2);
      expect(setAuthoritativeSessionTitle).toHaveBeenCalledTimes(1);
    });

    it("stops at the first model that gives a title", async () => {
      scheduleAutoTitle({ sessionKey: CHAT });
      await flush();

      expect(completeSimpleText).toHaveBeenCalledTimes(1);
      expect(completeSimpleText.mock.calls[0][0].modelRef?.model).toBe("echo-32k");
    });

    it("spends one attempt, not one per model, when the whole chain fails", async () => {
      completeSimpleText.mockRejectedValue(new Error("down"));
      scheduleAutoTitle({ sessionKey: CHAT });
      await flush();

      expect(completeSimpleText).toHaveBeenCalledTimes(2);
      expect(setAuthoritativeSessionTitle).not.toHaveBeenCalled();
      expect(readAutoTitleStateForTest().sessions.get(CHAT)?.attempts).toBe(1);
    });
  });

  it("sends no temperature, which some models refuse the whole request over", async () => {
    scheduleAutoTitle({ sessionKey: CHAT });
    await flush();

    expect(completeSimpleText.mock.calls[0][0]).not.toHaveProperty("temperature");
  });

  it("is not captured by a rule written for another kind of run", async () => {
    writeRoutingTable({
      rules: [
        {
          id: "coding-only",
          when: [{ provider: "scope", value: "coding" }],
          use: { models: ["player-one-dev-fake/echo-128k"] },
        },
      ],
    });
    flushRouterCaches();

    scheduleAutoTitle({ sessionKey: CHAT });
    await flush();

    expect(completeSimpleText).toHaveBeenCalledTimes(1);
    expect(completeSimpleText.mock.calls[0][0].modelRef).not.toEqual({
      provider: "player-one-dev-fake",
      model: "echo-128k",
    });
  });

  it("does nothing when the config switch is off", async () => {
    loadConfig.mockReturnValue({ session: { autoTitle: { enabled: false } } });
    scheduleAutoTitle({ sessionKey: CHAT });
    await flush();

    expect(readAutoTitleSessionRow).not.toHaveBeenCalled();
    expect(completeSimpleText).not.toHaveBeenCalled();
  });

  it("does nothing for a chat outside the titled scopes", async () => {
    scheduleAutoTitle({ sessionKey: "agent:general:subagent:job-9f" });
    scheduleAutoTitle({ sessionKey: "agent:passthrough:openai:probe" });
    scheduleAutoTitle({ sessionKey: undefined });
    await flush();

    expect(readAutoTitleSessionRow).not.toHaveBeenCalled();
  });

  it("never spends a model call on a chat the operator named", async () => {
    readAutoTitleSessionRow.mockReturnValue({
      agentId: "main",
      transcriptPath: "/state/x.jsonl",
      title: "Tax 2026",
      titleSource: "user",
    });
    scheduleAutoTitle({ sessionKey: CHAT });
    await flush();

    expect(completeSimpleText).not.toHaveBeenCalled();
    // And it stops looking: a second run end re-reads nothing.
    scheduleAutoTitle({ sessionKey: CHAT });
    await flush();
    expect(readAutoTitleSessionRow).toHaveBeenCalledTimes(1);
  });

  it("never re-titles a chat a machine already named", async () => {
    readAutoTitleSessionRow.mockReturnValue({
      agentId: "main",
      transcriptPath: "/state/x.jsonl",
      title: "Invoice export",
      titleSource: "auto",
    });
    scheduleAutoTitle({ sessionKey: CHAT });
    await flush();

    expect(completeSimpleText).not.toHaveBeenCalled();
  });

  it("keeps waiting on a chat that is still too thin, without spending an attempt", async () => {
    readAutoTitleMessages.mockResolvedValue([
      { role: "user", text: "hi" },
      { role: "assistant", text: "hello" },
    ]);
    scheduleAutoTitle({ sessionKey: CHAT });
    await flush();
    expect(completeSimpleText).not.toHaveBeenCalled();
    // And it leaves no record: that record would say nothing a missing one
    // does not, and a gateway must not track every chat on the tenant.
    expect(readAutoTitleStateForTest().sessions.has(CHAT)).toBe(false);

    // The next run end asks again, with no back-off in the way.
    readAutoTitleMessages.mockResolvedValue(titleableMessages());
    scheduleAutoTitle({ sessionKey: CHAT });
    await flush();
    expect(completeSimpleText).toHaveBeenCalledTimes(1);
  });

  it("runs one attempt per chat at a time", async () => {
    const gate = deferred<string>();
    completeSimpleText.mockReturnValue(gate.promise);

    scheduleAutoTitle({ sessionKey: CHAT });
    await flush();
    scheduleAutoTitle({ sessionKey: CHAT });
    scheduleAutoTitle({ sessionKey: CHAT });
    await flush();

    expect(completeSimpleText).toHaveBeenCalledTimes(1);
    gate.resolve("Exporting invoices");
    await flush();
    expect(setAuthoritativeSessionTitle).toHaveBeenCalledTimes(1);
  });

  it("runs at most two across the gateway and queues the rest", async () => {
    const gates = [deferred<string>(), deferred<string>(), deferred<string>(), deferred<string>()];
    let next = 0;
    completeSimpleText.mockImplementation(() => gates[next++].promise);

    const keys = ["agent:main:aa:one", "agent:main:aa:two", "agent:main:aa:three", "agent:main:aa:four"];
    for (const sessionKey of keys) {
      scheduleAutoTitle({ sessionKey });
    }
    await flush();

    expect(completeSimpleText).toHaveBeenCalledTimes(2);
    expect(readAutoTitleStateForTest().queued).toEqual(["agent:main:aa:three", "agent:main:aa:four"]);

    gates[0].resolve("First title");
    await flush();
    expect(completeSimpleText).toHaveBeenCalledTimes(3);

    gates[1].resolve("Second title");
    await flush();
    expect(completeSimpleText).toHaveBeenCalledTimes(4);
    expect(readAutoTitleStateForTest().queued).toEqual([]);
  });

  it("backs off after a failure instead of retrying on the next run end", async () => {
    completeSimpleText.mockRejectedValueOnce(new Error("no api key"));
    scheduleAutoTitle({ sessionKey: CHAT });
    await flush();
    expect(completeSimpleText).toHaveBeenCalledTimes(1);

    // Straight away: refused.
    scheduleAutoTitle({ sessionKey: CHAT });
    await flush();
    expect(completeSimpleText).toHaveBeenCalledTimes(1);

    // A minute later: tried again.
    vi.setSystemTime(Date.now() + 61_000);
    scheduleAutoTitle({ sessionKey: CHAT });
    await flush();
    expect(completeSimpleText).toHaveBeenCalledTimes(2);
  });

  it("gives up on a chat after three spent attempts", async () => {
    completeSimpleText.mockRejectedValue(new Error("provider down"));
    for (let attempt = 0; attempt < 5; attempt++) {
      // Well past the growing back-off each time, so only the ceiling can stop it.
      vi.setSystemTime(Date.now() + 10 * 60_000);
      scheduleAutoTitle({ sessionKey: CHAT });
      await flush();
    }
    expect(completeSimpleText).toHaveBeenCalledTimes(3);
  });

  it("treats a model that answered with nothing as a failure, not a title", async () => {
    completeSimpleText.mockResolvedValueOnce("   ");
    scheduleAutoTitle({ sessionKey: CHAT });
    await flush();

    expect(setAuthoritativeSessionTitle).not.toHaveBeenCalled();
    expect(readAutoTitleStateForTest().sessions.get(CHAT)?.attempts).toBe(1);
  });

  it("forgets finished chats rather than growing a record per chat forever", async () => {
    for (let i = 0; i < 600; i++) {
      scheduleAutoTitle({ sessionKey: `agent:main:aa:chat-${i}` });
      await flush();
    }
    expect(setAuthoritativeSessionTitle).toHaveBeenCalledTimes(600);
    // Each of those settled, so the map holds a bounded tail rather than 600.
    expect(readAutoTitleStateForTest().sessions.size).toBeLessThanOrEqual(512);
  });

  it("never throws out of the run end that scheduled it", async () => {
    readAutoTitleSessionRow.mockImplementation(() => {
      throw new Error("sessions.db is locked");
    });
    expect(() => scheduleAutoTitle({ sessionKey: CHAT })).not.toThrow();
    await flush();
    expect(readAutoTitleStateForTest().inFlight).toBe(0);
  });

  it("parses @<viaProfileId> cleanly on pinned title fallbacks without garbling modelRef.model", async () => {
    connectDevFake();
    writeRoutingTable({
      rules: [
        {
          id: "chat-titles-pinned",
          when: [{ provider: "scope", value: "auto-title" }],
          use: {
            models: [
              "player-one-dev-fake/echo-32k@player-one-dev-fake:work",
              "player-one-dev-fake/echo-128k@player-one-dev-fake:backup",
            ],
          },
        },
      ],
    });
    flushRouterCaches();
    completeSimpleText.mockRejectedValueOnce(new Error("primary busy"));

    scheduleAutoTitle({ sessionKey: CHAT });
    await flush();

    expect(completeSimpleText.mock.calls[0]?.[0]).toMatchObject({
      modelRef: { provider: "player-one-dev-fake", model: "echo-32k" },
      profileId: "player-one-dev-fake:work",
      allowedProfileIds: ["player-one-dev-fake:work"],
    });
    expect(completeSimpleText.mock.calls[1]?.[0]).toMatchObject({
      modelRef: { provider: "player-one-dev-fake", model: "echo-128k" },
      profileId: "player-one-dev-fake:backup",
      allowedProfileIds: ["player-one-dev-fake:backup"],
    });
  });

  it("makes no title when the project's allowed pools cannot be read, and counts the attempt", async () => {
    const pools = createProjectPoolFixture();
    pools.setUp();
    try {
      setSessionProjectId(CHAT, pools.pooledProjectId);
      getPlayerOneDb()
        .prepare("UPDATE projects SET allowed_pools_json = ? WHERE id = ?")
        .run("[", pools.pooledProjectId);
      flushRouterCaches();

      scheduleAutoTitle({ sessionKey: CHAT });
      await flush();

      expect(completeSimpleText).not.toHaveBeenCalled();
      expect(setAuthoritativeSessionTitle).not.toHaveBeenCalled();
      expect(readAutoTitleStateForTest().sessions.get(CHAT)).toMatchObject({ attempts: 1, settled: false });
    } finally {
      pools.tearDown();
    }
  });

  it("makes no title when the chat's project cannot be read", async () => {
    const pools = createProjectPoolFixture();
    pools.setUp();
    try {
      setSessionProjectId(CHAT, pools.pooledProjectId);
      getPlayerOneDb().exec("DROP TABLE session_projects");
      flushRouterCaches();

      scheduleAutoTitle({ sessionKey: CHAT });
      await flush();

      expect(completeSimpleText).not.toHaveBeenCalled();
      expect(readAutoTitleStateForTest().sessions.get(CHAT)).toMatchObject({ attempts: 1, settled: false });
    } finally {
      pools.tearDown();
    }
  });

  it("threads the chat's poolId into auto-title completion and fails closed on a missing named pool", async () => {
    const prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "auto-title-pool-state-"));
    process.env.PLAYER_ONE_STATE_DIR = stateDir;
    try {
      upsertProvider({ id: "anthropic", type: "anthropic", enabled: true, discovery: false }, "operator");
      saveAuthProfileStore({
        version: 1,
        profiles: {
          "anthropic:work": { type: "api_key", provider: "anthropic", key: "test-work-key" },
        },
        accountPlace: {
          "anthropic:work": "routable",
        },
      });
      writeAccountPool({
        id: "pool-client-b",
        name: "Client B",
        isDefault: false,
        accountOrder: ["anthropic:work"],
        strategy: { kind: "inherit" },
      });
      writeRoutingTable({
        rules: [
          {
            id: "chat-titles-pooled",
            when: [{ provider: "scope", value: "auto-title" }],
            use: { models: ["anthropic/claude-haiku-4-5@anthropic:work"] },
          },
        ],
      });
      flushRouterCaches();
      readAutoTitleSessionRow.mockReturnValue({
        agentId: "main",
        transcriptPath: "/state/x.jsonl",
        title: null,
        titleSource: null,
        poolId: "pool-client-b",
        poolAssignedBy: "operator",
      });

      scheduleAutoTitle({ sessionKey: CHAT });
      await flush();

      expect(completeSimpleText).toHaveBeenCalledTimes(1);
      expect(completeSimpleText.mock.calls[0]?.[0]).toMatchObject({
        poolId: "pool-client-b",
        allowedProfileIds: ["anthropic:work"],
      });

      // The pool is resolved from the chat's row as stored, not from the reader's own copy of its pool fields.
      completeSimpleText.mockClear();
      resetAutoTitleStateForTest();
      readAutoTitleSessionRow.mockReturnValue({
        agentId: "main",
        transcriptPath: "/state/x.jsonl",
        title: null,
        titleSource: null,
        poolRow: { sessionId: "s-1", updatedAt: 1, poolId: "pool-client-b", poolAssignedBy: "operator" },
      });

      scheduleAutoTitle({ sessionKey: CHAT });
      await flush();

      expect(completeSimpleText).toHaveBeenCalledTimes(1);
      expect(completeSimpleText.mock.calls[0]?.[0]).toMatchObject({
        poolId: "pool-client-b",
        resolvedPool: { poolId: "pool-client-b" },
      });

      completeSimpleText.mockClear();
      resetAutoTitleStateForTest();
      readAutoTitleSessionRow.mockReturnValue({
        agentId: "main",
        transcriptPath: "/state/x.jsonl",
        title: null,
        titleSource: null,
        poolId: "pool-deleted",
        poolAssignedBy: "operator",
      });

      scheduleAutoTitle({ sessionKey: CHAT });
      await flush();

      expect(completeSimpleText).not.toHaveBeenCalled();
    } finally {
      if (prevStateDir === undefined) {
        delete process.env.PLAYER_ONE_STATE_DIR;
      } else {
        process.env.PLAYER_ONE_STATE_DIR = prevStateDir;
      }
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });
});
