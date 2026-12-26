import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { complete, registerApiProvider, resetApiProviders } from "../../agents/pi-api-registry.js";
import {
  readInternalServedAccount,
  rememberInternalServedAccount,
  rememberInternalServedModel,
  withStreamAuthProfileId,
} from "../../agents/providers/served-model-capture.js";
import { writeAccountPool } from "../../agents/routing/pools-store.js";
import { setRoutingDbPathForTests } from "../../agents/routing/store.js";
import { guardSessionManager } from "../../agents/session-tool-result-guard-wrapper.js";
import { holdRunTurnOrigin, resetRunTurnOriginsForTest } from "../../agents/turn-origin.js";
import { runInTurnUseScope } from "../../agents/turn-use-scope.js";
import { PLAYER_ONE_AI_MODEL_ID, PLAYER_ONE_TRIAL_PROVIDER_ID } from "../../canon/player-one-plans.js";
import { redactIdentifier } from "../../logging/redact-identifier.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { getOrchestrationDb } from "../../player-one-db/orchestration-store.js";
import { createProject, linkEntity } from "../../projects/store.js";
import { harnessTurnUsageField, NO_HARNESS_ROW_USAGE } from "../../sessions/harness-turn-usage.js";
import { onSessionTranscriptUpdate, type SessionTranscriptUpdate } from "../../sessions/transcript-events.js";
import { closeUsageDb, getUsageDb, setUsageDbPathForTests } from "./database.js";
import { recordSessionTurn } from "./session-turns.js";
import { listUsageEvents, listUsageRollups } from "./store.js";

// Layer 2 of #430: agent turns land in the same store as proxy calls. The rules
// under test are the ones that keep the numbers honest -- only billable
// assistant turns count, spend attributes to the agent, and a turn counts once
// no matter how many paths deliver it.

const DAY_MS = 24 * 60 * 60 * 1000;

let directory = "";

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "usage-turns-"));
  setUsageDbPathForTests(join(directory, "usage.db"));
});

afterEach(() => {
  closeUsageDb();
  setUsageDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

function assistantMessage(overrides: Record<string, unknown> = {}) {
  return {
    role: "assistant",
    model: "anthropic/claude-opus-5",
    usage: {
      input: 100,
      output: 40,
      cacheRead: 10,
      cacheWrite: 5,
      cost: { total: 0.02 },
    },
    content: [
      { type: "text", text: "done" },
      { type: "toolCall", id: "t1", name: "read", arguments: {} },
      { type: "toolCall", id: "t2", name: "edit", arguments: {} },
    ],
    timestamp: Date.now(),
    ...overrides,
  };
}

function turnRollups() {
  return listUsageRollups({
    startMs: Date.now() - 90 * DAY_MS,
    endMs: Date.now() + DAY_MS,
    source: "session-turn",
  });
}

// A coding harness's last reply row of a turn carries what the turn's calls added up to in a field of its own, and its
// `usage` stays none (`sessions/harness-turn-usage.ts`). The endpoint metered those calls under the session's key, so
// the agent's turn accounting must record nothing for the row: counted again they would be billed twice.
describe("recordSessionTurn on a coding harness's reply", () => {
  it("records nothing, whatever turn usage the row carries for the footer", () => {
    const recorded = recordSessionTurn({
      sessionKey: "agent:claude:acp:h1",
      messageId: "harness-reply",
      message: assistantMessage({
        usage: { ...NO_HARNESS_ROW_USAGE },
        ...harnessTurnUsageField({
          calls: 4,
          input: 6_000,
          output: 900,
          cacheRead: 40_000,
          cacheWrite: 0,
          costUsd: 0.1,
        }),
      }),
    });

    expect(recorded).toBe(false);
    expect(listUsageEvents({ source: "session-turn" }).total).toBe(0);
  });
});

describe("recordSessionTurn", () => {
  it("records a billable assistant turn against its agent", () => {
    const recorded = recordSessionTurn({
      sessionKey: "agent:main:main",
      messageId: "msg-1",
      message: assistantMessage(),
    });

    expect(recorded).toBe(true);
    expect(listUsageEvents({ source: "session-turn" }).events).toMatchObject([
      {
        subjectId: "main",
        sessionKey: "agent:main:main",
        model: "anthropic/claude-opus-5",
        inputTokens: 100,
        outputTokens: 40,
        cacheReadTokens: 10,
        cacheWriteTokens: 5,
        costUsd: 0.02,
        toolCalls: 2,
        outcome: "ok",
        // No prompt fields: the prompt already lives in the transcript.
        preview: null,
        promptSha: null,
      },
    ]);
    expect(turnRollups()).toMatchObject([
      { subjectId: "main", calls: 1, inputTokens: 100, costUsd: 0.02, toolCalls: 2 },
    ]);
  });

  it("counts the same turn once, however many paths deliver it", () => {
    const message = assistantMessage();
    // The live path spells the session as its store key; the backfill respells
    // it from the file. The message id is the identity, so both are one turn.
    recordSessionTurn({ sessionKey: "agent:main:main", messageId: "msg-1", message });
    recordSessionTurn({
      sessionKey: "agent:main:0d5f7a2e-archive",
      messageId: "msg-1",
      message,
    });
    recordSessionTurn({ sessionKey: "agent:main:main", messageId: "msg-1", message });

    expect(listUsageEvents({ source: "session-turn" }).total).toBe(1);
    expect(turnRollups()).toMatchObject([{ calls: 1, inputTokens: 100 }]);
  });

  it("ignores everything that is not a billable assistant turn", () => {
    expect(
      recordSessionTurn({
        sessionKey: "agent:main:main",
        messageId: "u1",
        message: { role: "user", content: "hello" },
      }),
    ).toBe(false);
    expect(
      recordSessionTurn({
        sessionKey: "agent:main:main",
        messageId: "t1",
        message: { role: "toolResult", content: [] },
      }),
    ).toBe(false);
    // An assistant row the provider reported nothing for is not spend.
    expect(
      recordSessionTurn({
        sessionKey: "agent:main:main",
        messageId: "a1",
        message: assistantMessage({
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } },
        }),
      }),
    ).toBe(false);
    expect(
      recordSessionTurn({
        sessionKey: "agent:main:main",
        messageId: "a2",
        message: assistantMessage({ model: "" }),
      }),
    ).toBe(false);
    expect(recordSessionTurn({ sessionKey: "agent:main:main", messageId: "x", message: "not-an-object" })).toBe(false);

    expect(listUsageEvents().total).toBe(0);
    expect(turnRollups()).toEqual([]);
  });

  it("keeps a turn from a key without an agent segment rather than dropping it", () => {
    recordSessionTurn({
      sessionKey: "legacy-session",
      messageId: "msg-legacy",
      message: assistantMessage(),
    });

    expect(listUsageEvents().events[0]?.subjectId).toBe("legacy-session");
  });

  it("dates a turn by its message timestamp, so backfilled history lands on its own day", () => {
    const lastWeek = Date.now() - 6 * DAY_MS;
    recordSessionTurn({
      sessionKey: "agent:main:main",
      messageId: "msg-old",
      message: assistantMessage({ timestamp: new Date(lastWeek).toISOString() }),
    });

    const [event] = listUsageEvents().events;
    expect(Math.abs((event?.ts ?? 0) - lastWeek)).toBeLessThan(1000);
  });
});

// Router plan B-5c: a turn served through a CLIProxyAPI router carries which
// account behind the router answered it (`routerTrace`, from X-CPA-TRACE-ID),
// and the turn's own row keeps it.
describe("recordSessionTurn with a router trace", () => {
  const trace = { authIndex: "3f9a0c4e5b7d1e2a", requestId: "019c2a7e-4b1d-7f3a-9e2c-5d8b6a4f1e0c" };

  function traceColumns(): Array<{
    event_key: string;
    router_auth_index: string | null;
    router_request_id: string | null;
  }> {
    return getUsageDb()
      .prepare("SELECT event_key, router_auth_index, router_request_id FROM usage_events ORDER BY id")
      .all() as Array<{ event_key: string; router_auth_index: string | null; router_request_id: string | null }>;
  }

  it("records the auth index and the request id on the turn's row", () => {
    expect(
      recordSessionTurn({
        sessionKey: "agent:main:main",
        messageId: "msg-routed",
        message: assistantMessage({ routerTrace: trace }),
      }),
    ).toBe(true);
    expect(traceColumns()).toEqual([
      { event_key: "turn:msg-routed", router_auth_index: trace.authIndex, router_request_id: trace.requestId },
    ]);
    // Tokens and spend are recorded exactly as without a trace.
    expect(turnRollups()).toMatchObject([{ calls: 1, inputTokens: 100, costUsd: 0.02 }]);
  });

  it("records which router the trace belongs to, from the message's provider (full-integration S6)", () => {
    recordSessionTurn({
      sessionKey: "agent:main:main",
      messageId: "msg-routed-2",
      message: assistantMessage({ routerTrace: trace, provider: "CLIProxy-2" }),
    });
    recordSessionTurn({
      sessionKey: "agent:main:main",
      messageId: "msg-plain-2",
      message: assistantMessage({ provider: "cliproxy" }),
    });
    const rows = getUsageDb()
      .prepare("SELECT event_key, router_provider FROM usage_events ORDER BY id")
      .all() as Array<{ event_key: string; router_provider: string | null }>;
    // Lower-cased; and a turn without a trace records no router.
    expect(rows).toEqual([
      { event_key: "turn:msg-routed-2", router_provider: "cliproxy-2" },
      { event_key: "turn:msg-plain-2", router_provider: null },
    ]);
  });

  it("leaves both null on a turn without one", () => {
    recordSessionTurn({ sessionKey: "agent:main:main", messageId: "msg-plain", message: assistantMessage() });
    expect(traceColumns()).toEqual([{ event_key: "turn:msg-plain", router_auth_index: null, router_request_id: null }]);
  });

  it("drops a trace of the wrong shape but still records the turn", () => {
    const bad = [
      "20261130215959-3f9a0c4e5b7d1e2a-019c2a7e",
      { authIndex: "NOT-HEX", requestId: trace.requestId },
      { authIndex: trace.authIndex, requestId: "has space" },
      { authIndex: trace.authIndex },
      { ...trace, extra: "kept?" },
      // Strings nullableText would keep, so only the shape check stops them.
      { authIndex: trace.authIndex.toUpperCase(), requestId: trace.requestId },
      { authIndex: trace.authIndex, requestId: "someone@example.invalid" }, // pii-ok: a made-up address
      { authIndex: "acct_1", requestId: trace.requestId },
    ];
    bad.forEach((routerTrace, index) => {
      expect(
        recordSessionTurn({
          sessionKey: "agent:main:main",
          messageId: `msg-bad-${index}`,
          message: assistantMessage({ routerTrace }),
        }),
      ).toBe(true);
    });
    const rows = traceColumns();
    expect(rows.slice(0, 4).every((row) => row.router_auth_index === null && row.router_request_id === null)).toBe(
      true,
    );
    expect(rows.slice(5).map((row) => [row.router_auth_index, row.router_request_id])).toEqual([
      [null, null],
      [null, null],
      [null, null],
    ]);
    // Extra fields never reach the row: only the two columns exist for it.
    expect(rows[4]).toEqual({
      event_key: "turn:msg-bad-4",
      router_auth_index: trace.authIndex,
      router_request_id: trace.requestId,
    });
  });
});

// Player One AI (plan §8, PR A4): record served_model (`responseModel ?? model`)
// on the turn record, keeping it internal to usage_events so listUsageEvents
// (usage.log) and rollups never expose a plan account's underlying model.
describe("recordSessionTurn with servedModel", () => {
  function servedColumns(): Array<{ event_key: string; model: string; served_model: string | null }> {
    return getUsageDb().prepare("SELECT event_key, model, served_model FROM usage_events ORDER BY id").all() as Array<{
      event_key: string;
      model: string;
      served_model: string | null;
    }>;
  }

  it("records responseModel when present and falls back to model when absent", () => {
    expect(
      recordSessionTurn({
        sessionKey: "agent:main:main",
        messageId: "msg-resp-model",
        message: assistantMessage({
          provider: "cliproxy",
          model: "claude-sonnet-5-5",
          responseModel: "claude-sonnet-5-5-20260501",
        }),
      }),
    ).toBe(true);
    expect(
      recordSessionTurn({
        sessionKey: "agent:main:main",
        messageId: "msg-fallback-model",
        message: assistantMessage({
          provider: "anthropic",
          model: "claude-opus-5",
        }),
      }),
    ).toBe(true);

    expect(servedColumns()).toEqual([
      {
        event_key: "turn:msg-resp-model",
        model: "claude-sonnet-5-5",
        served_model: "claude-sonnet-5-5-20260501",
      },
      {
        event_key: "turn:msg-fallback-model",
        model: "claude-opus-5",
        served_model: "claude-opus-5",
      },
    ]);
  });

  it("records the internal served model for a plan turn while keeping listUsageEvents and rollups on player-one-ai", () => {
    const planMessage = assistantMessage({
      provider: PLAYER_ONE_TRIAL_PROVIDER_ID,
      model: PLAYER_ONE_AI_MODEL_ID,
    });
    rememberInternalServedModel(planMessage, "claude-haiku-5-5-served");

    expect(
      recordSessionTurn({
        sessionKey: "agent:main:main",
        messageId: "msg-plan-served",
        message: planMessage,
      }),
    ).toBe(true);

    expect(servedColumns()).toEqual([
      {
        event_key: "turn:msg-plan-served",
        model: PLAYER_ONE_AI_MODEL_ID,
        served_model: "claude-haiku-5-5-served",
      },
    ]);
    // Visible log and rollup rows never carry served_model or the real model name.
    const events = listUsageEvents({ source: "session-turn" }).events;
    expect(events).toHaveLength(1);
    expect(events[0]?.model).toBe(PLAYER_ONE_AI_MODEL_ID);
    expect(JSON.stringify(events)).not.toContain("claude-haiku-5-5-served");
    expect(JSON.stringify(turnRollups())).not.toContain("claude-haiku-5-5-served");
  });
});

describe("recordSessionTurn pool_id for Engram sleep sessions", () => {
  beforeEach(() => {
    closePlayerOneDb();
    setPlayerOneDbPathForTests(join(directory, "1p.db"));
    setRoutingDbPathForTests(join(directory, "routing.db"));
    writeAccountPool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      accountOrder: [],
      strategy: { kind: "inherit" },
    });
    writeAccountPool({
      id: "g1",
      name: "G1",
      isDefault: false,
      accountOrder: [],
      strategy: { kind: "inherit" },
    });
  });

  afterEach(() => {
    setRoutingDbPathForTests(null);
    closePlayerOneDb();
    setPlayerOneDbPathForTests(null);
  });

  function poolColumns(): Array<{ event_key: string; pool_id: string | null }> {
    return getUsageDb().prepare("SELECT event_key, pool_id FROM usage_events ORDER BY id").all() as Array<{
      event_key: string;
      pool_id: string | null;
    }>;
  }

  function insertSpace(params: {
    slug: string;
    memoryId: string;
    spaceKind: "shared" | "agent";
    ownerAgentId?: string | null;
  }) {
    const db = getOrchestrationDb();
    const now = Date.now();
    db.prepare(
      `INSERT INTO memory_systems (
        slug, memory_id, workspace_path, system_root, space_kind, owner_agent_id, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      params.slug,
      params.memoryId,
      join(directory, "ws"),
      join(directory, "ws", params.slug),
      params.spaceKind,
      params.ownerAgentId ?? null,
      now,
      now,
    );
  }

  it("records the memory space's project pool even when a transcript update lands after the turn scope has closed", () => {
    const g1Project = createProject({
      name: "Team North",
      defaultPoolId: "g1",
      allowedPools: ["g1"],
    });
    insertSpace({ slug: "north-arc-memory", memoryId: "mem-north-arc", spaceKind: "shared" });
    linkEntity("memory", "mem-north-arc", g1Project.id);

    insertSpace({
      slug: "north-agent-memory",
      memoryId: "mem-north-agent",
      spaceKind: "agent",
      ownerAgentId: "north-agent",
    });
    linkEntity("agent", "north-agent", g1Project.id);

    insertSpace({ slug: "default-space", memoryId: "mem-default", spaceKind: "shared" });

    // Transcript updates arriving outside runInTurnUseScope (after the turn scope closed):
    expect(
      recordSessionTurn({
        sessionKey: "agent:engram:sleep:north-arc-memory:run-1",
        messageId: "msg-sleep-shared",
        message: assistantMessage(),
      }),
    ).toBe(true);
    expect(
      recordSessionTurn({
        sessionKey: "agent:engram:sleep:north-agent-memory:run-2",
        messageId: "msg-sleep-agent",
        message: assistantMessage(),
      }),
    ).toBe(true);
    expect(
      recordSessionTurn({
        sessionKey: "agent:engram:sleep:default-space:run-3",
        messageId: "msg-sleep-default",
        message: assistantMessage(),
      }),
    ).toBe(true);

    // Inside a turn scope, the scope's pool still wins.
    runInTurnUseScope({ outside: false, unattended: true, poolId: "g1" }, () => {
      expect(
        recordSessionTurn({
          sessionKey: "agent:engram:sleep:north-arc-memory:run-4",
          messageId: "msg-sleep-scoped",
          message: assistantMessage(),
        }),
      ).toBe(true);
    });

    // Historical backfill (explicit `now`) still leaves pool_id unset.
    expect(
      recordSessionTurn({
        sessionKey: "agent:engram:sleep:north-arc-memory:run-5",
        messageId: "msg-sleep-backfill",
        message: assistantMessage(),
        now: Date.now() - DAY_MS,
      }),
    ).toBe(true);

    expect(poolColumns()).toEqual([
      { event_key: "turn:msg-sleep-shared", pool_id: "g1" },
      { event_key: "turn:msg-sleep-agent", pool_id: "g1" },
      { event_key: "turn:msg-sleep-default", pool_id: "default" },
      { event_key: "turn:msg-sleep-scoped", pool_id: "g1" },
      { event_key: "turn:msg-sleep-backfill", pool_id: null },
    ]);
  });

  // A run holds its own context and enters it as its scope (`pi-embedded-runner/run.ts`); entered inside another
  // turn's scope, the outer pool is the one the scope keeps.
  it.each([
    { launchedFrom: "default", paidFrom: "g1" },
    { launchedFrom: "g1", paidFrom: "default" },
  ])(
    "records the sleep's own pool ($paidFrom) when a turn on $launchedFrom launched it",
    async ({ launchedFrom, paidFrom }) => {
      const sessionKey = "agent:engram:sleep:north-arc-memory:run-6";
      const flags = { outside: false, unattended: true };
      const own = { ...flags, poolId: paidFrom };
      const record = (messageId: string) => recordSessionTurn({ sessionKey, messageId, message: assistantMessage() });
      try {
        await runInTurnUseScope({ ...flags, poolId: launchedFrom }, async () => {
          const release = holdRunTurnOrigin("sleep-run-6", { passedOn: false }, sessionKey, own);
          await runInTurnUseScope(own, async () => {
            await Promise.resolve();
            expect(record("msg-sleep-launched")).toBe(true);
          });
          release();
          // The launching session's own turn keeps its own label.
          expect(
            recordSessionTurn({
              sessionKey: "agent:main:main",
              messageId: "msg-launcher",
              message: assistantMessage(),
            }),
          ).toBe(true);
        });
      } finally {
        resetRunTurnOriginsForTest();
      }

      expect(poolColumns()).toEqual([
        { event_key: "turn:msg-sleep-launched", pool_id: paidFrom },
        { event_key: "turn:msg-launcher", pool_id: launchedFrom },
      ]);
    },
  );
});

// Which account served a turn: the hash the route log prints (`redactIdentifier(profileId)`), read from process memory
// beside the message, never from the message, so no profile id (ids can carry an email) reaches a transcript.
describe("recordSessionTurn records the account that served, hashed", () => {
  function accountRow(eventKey: string) {
    return getUsageDb()
      .prepare("SELECT account_ref, router_auth_index, router_provider FROM usage_events WHERE event_key = ?")
      .get(eventKey);
  }

  afterEach(() => {
    resetApiProviders();
  });

  it("a direct-provider turn sent as xai:default, through the transport seam and the transcript guard", async () => {
    const wire: AssistantMessage = {
      ...(assistantMessage({ model: "grok-5", provider: "xai", api: "test-xai" }) as unknown as AssistantMessage),
      stopReason: "stop",
    };
    const live = () => {
      const events = createAssistantMessageEventStream();
      events.push({ type: "done", reason: "stop", message: wire });
      events.end();
      return events;
    };
    registerApiProvider({ api: "test-xai", stream: live, streamSimple: live });
    const model = { api: "test-xai", provider: "xai", id: "grok-5" } as unknown as Model<"test-xai">;
    const final = await complete(model, { messages: [] }, withStreamAuthProfileId({}, "xai:default"));

    const updates: SessionTranscriptUpdate[] = [];
    const unsubscribe = onSessionTranscriptUpdate((update) => updates.push(update));
    try {
      const sm = SessionManager.inMemory();
      Object.assign(sm, { getSessionFile: () => join(directory, "session.jsonl") });
      const guarded = guardSessionManager(sm, { agentId: "main", sessionKey: "agent:main:main" });
      (guarded.appendMessage.bind(guarded) as unknown as (message: AgentMessage) => void)(final as AgentMessage);

      // The message the guard persisted and broadcast carries the link, and no transcript entry names the id.
      expect(updates).toHaveLength(1);
      const persisted = updates[0]?.message;
      expect(readInternalServedAccount(persisted)).toBe("xai:default");
      expect(JSON.stringify(sm.getEntries())).not.toContain("xai:default");
      expect(JSON.stringify(persisted)).not.toContain("xai:default");

      expect(recordSessionTurn({ sessionKey: "agent:main:main", messageId: "grok-1", message: persisted })).toBe(true);
    } finally {
      unsubscribe();
    }
    expect(accountRow("turn:grok-1")).toEqual({
      account_ref: redactIdentifier("xai:default"),
      router_auth_index: null,
      router_provider: null,
    });
  });

  it("a router turn records both the router's auth index and the account ref", () => {
    const message = assistantMessage({
      provider: "cliproxy",
      routerTrace: { authIndex: "3f9a0c4e5b7d1e2a", requestId: "019c2a7e-4b1d-7f3a-9e2c-5d8b6a4f1e0c" },
    });
    rememberInternalServedAccount(message, "anthropic:via:cliproxy:a5");
    expect(Object.keys(message)).not.toContain("account_ref");
    expect(JSON.stringify(message)).not.toContain("anthropic:via:cliproxy:a5");
    expect(recordSessionTurn({ sessionKey: "agent:main:main", messageId: "router-1", message })).toBe(true);
    expect(accountRow("turn:router-1")).toEqual({
      account_ref: redactIdentifier("anthropic:via:cliproxy:a5"),
      router_auth_index: "3f9a0c4e5b7d1e2a",
      router_provider: "cliproxy",
    });
  });

  it("a turn read back from disk (a backfill, a harness row) has no account", () => {
    const fromDisk = JSON.parse(JSON.stringify(assistantMessage())) as unknown;
    expect(recordSessionTurn({ sessionKey: "agent:main:main", messageId: "disk-1", message: fromDisk })).toBe(true);
    expect(accountRow("turn:disk-1")).toMatchObject({ account_ref: null });
  });
});
