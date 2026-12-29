import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { requireNodeSqlite } from "../../infra/node-sqlite.js";
import { migratePlayerOneDb } from "../../player-one-db/schema.js";
import { beginPendingSessionTurn } from "../pi-embedded-runner/runs.js";
import type { SessionInputSteerCallbacks } from "./service.js";
import { createSessionInputQueueStore } from "./store.js";
import type { QueuedSessionInput } from "./types.js";

/**
 * A queued message for a coding harness that is working joins its running turn over ACP (`acp/harness-steer.ts`)
 * instead of waiting for the turn to end: the delivery service's steer for a harness session. It is held as an armed
 * steer while the harness answers; `injected` drains it, anything else falls back to the queued turn.
 */

const HARNESS = "agent:claude:acp:11111111-1111-1111-1111-111111111111";
const LEAD = "agent:main:subagent:lead";

type TrySteer = (item: QueuedSessionInput, callbacks: SessionInputSteerCallbacks) => boolean;

const hoisted = vi.hoisted(() => ({
  steerIntoHarnessTurn: vi.fn(),
  liftSessionHalt: vi.fn(async () => true),
  steerIntoActiveRun: vi.fn(() => false),
  trySteer: undefined as TrySteer | undefined,
  releaseArmedSteer: undefined as ((item: QueuedSessionInput) => void) | undefined,
  acceptsTurnFollowers: undefined as ((item: QueuedSessionInput) => boolean) | undefined,
  store: undefined as ReturnType<typeof createSessionInputQueueStore> | undefined,
  armDeps: undefined as { turnComing: (sessionKey: string) => boolean } | undefined,
}));

vi.mock("../../acp/harness-steer.js", async () => ({
  // No ACP manager here: a coming turn is the input queue's own pending mark.
  harnessTurnIsComing: (await import("../pi-embedded-runner/runs.js")).hasPendingSessionTurn,
  // The arming is `harness-steer.test.ts`'s; here, what the gateway does with the outcome.
  steerIntoHarnessTurnWhenItStarts: (input: unknown, deps: unknown) => {
    hoisted.armDeps = deps as { turnComing: (sessionKey: string) => boolean };
    return hoisted.steerIntoHarnessTurn(input);
  },
}));
vi.mock("../../gateway/session-utils.js", () => ({
  loadSessionEntry: (sessionKey: string) => ({
    cfg: { agents: { list: [{ id: "main", default: true }, { id: "claude" }] } },
    entry: {
      sessionId: `session-${sessionKey}`,
      ...(sessionKey === HARNESS ? { acp: { agent: "claude" }, spawnedBy: LEAD, label: "worker-1" } : {}),
    },
    canonicalKey: sessionKey,
    storePath: "missing-sessions.db",
  }),
}));
vi.mock("../session-agent-authority.js", () => ({
  isAuthorizedSessionAgent: () => true,
}));
vi.mock("../steering.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../steering.js")>()),
  steerIntoActiveRun: hoisted.steerIntoActiveRun,
  steerSystemEntryIntoActiveRun: hoisted.steerIntoActiveRun,
}));
vi.mock("../../gateway/session-lifecycle-state.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../gateway/session-lifecycle-state.js")>()),
  liftSessionHalt: hoisted.liftSessionHalt,
}));
// The gateway's own steer, as the delivery service is handed it.
vi.mock("./service.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./service.js")>();
  return {
    ...actual,
    createSessionInputDeliveryService: (params: Parameters<typeof actual.createSessionInputDeliveryService>[0]) => {
      hoisted.trySteer = params.trySteer as TrySteer;
      hoisted.releaseArmedSteer = params.releaseArmedSteer;
      hoisted.acceptsTurnFollowers = params.acceptsTurnFollowers;
      return actual.createSessionInputDeliveryService(params);
    },
  };
});

const { createGatewaySessionInputDeliveryService } = await import("./gateway.js");

const databases: Array<{ close(): void }> = [];

function gatewayTrySteer(
  logger?: {
    info?: (msg: string) => void;
    debug?: (msg: string) => void;
    warn: (msg: string) => void;
  },
  extra?: { isLockClaimHeld?: (claimId: string, nowMs: number) => boolean; now?: () => number },
): TrySteer {
  const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
  databases.push(db);
  migratePlayerOneDb(db);
  hoisted.store = createSessionInputQueueStore(db);
  createGatewaySessionInputDeliveryService({
    store: hoisted.store,
    logger: logger ?? { warn: vi.fn() },
    subagent: { waitForRun: vi.fn(async () => ({ status: "ok" as const })) },
    runFromStoredAuthority: vi.fn(async () => ({ runId: "run-1" })),
    ...(extra?.isLockClaimHeld ? { isLockClaimHeld: extra.isLockClaimHeld } : {}),
    ...(extra?.now ? { now: extra.now } : {}),
  });
  if (!hoisted.trySteer) {
    throw new Error("the gateway built no delivery service");
  }
  return hoisted.trySteer;
}

function queued(
  input: QueuedSessionInput["payload"]["input"],
  extra: Partial<QueuedSessionInput["payload"]> = {},
): QueuedSessionInput {
  return {
    deliveryId: "delivery-1",
    sessionKey: HARNESS,
    idempotencyKey: "message-1",
    inputKind: input.kind,
    payload: { version: 1, input, ...extra },
    attempts: 0,
    availableAt: 0,
    createdAt: 0,
    updatedAt: 0,
  };
}

const fromLead = queued({
  kind: "user",
  text: "Carry on with the page.",
  inputProvenance: { kind: "inter_session", sourceSessionKey: LEAD, sourceTool: "teammate" },
  teamChat: {
    record: {
      threadId: "thread-1",
      fromAgentId: "main",
      fromSessionKey: LEAD,
      toAgentId: "claude",
      toSessionKey: HARNESS,
      deliveryMode: "wake",
      direction: "incoming",
    },
  },
});

function callbacks() {
  const order: string[] = [];
  const onArmed = vi.fn(() => order.push("armed"));
  const onDrained = vi.fn(() => order.push("drained"));
  const onDropped = vi.fn((reason: string) => order.push(`dropped:${reason}`));
  const onExpired = vi.fn(() => order.push("expired"));
  const onLost = vi.fn(() => order.push("lost"));
  return { order, onArmed, onDrained, onDropped, onExpired, onLost };
}

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

beforeEach(() => {
  hoisted.trySteer = undefined;
  hoisted.steerIntoHarnessTurn.mockReset();
  hoisted.liftSessionHalt.mockClear();
  hoisted.steerIntoActiveRun.mockClear();
});

afterEach(() => {
  for (const db of databases.splice(0)) {
    db.close();
  }
});

describe("a queued message for a working harness", () => {
  it("is armed at once, then drained when the running turn took it, with the halt lifted for its sender", async () => {
    hoisted.steerIntoHarnessTurn.mockResolvedValue("injected");
    const cb = callbacks();

    expect(gatewayTrySteer()(fromLead, cb)).toBe(true);
    expect(cb.order).toEqual(["armed"]);

    await settle();
    expect(cb.order).toEqual(["armed", "drained"]);
    expect(cb.onExpired).not.toHaveBeenCalled();
    expect(hoisted.steerIntoActiveRun).not.toHaveBeenCalled();
    expect(hoisted.steerIntoHarnessTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: HARNESS,
        text: "Carry on with the page.",
        clientMessageId: "message-1",
        inputProvenance: expect.objectContaining({ sourceSessionKey: LEAD }),
        teamChat: expect.objectContaining({
          record: expect.objectContaining({ threadId: "thread-1" }),
        }),
      }),
    );
    expect(hoisted.liftSessionHalt).toHaveBeenCalledWith({
      sessionKey: HARNESS,
      from: { sessionKey: LEAD },
      queuedAt: 0,
    });
  });

  it.each(["no-turn", "unsupported", "failed", "origin-differs"])(
    "falls back to its queued turn when the steer comes back %s",
    async (outcome) => {
      hoisted.steerIntoHarnessTurn.mockResolvedValue(outcome);
      const cb = callbacks();

      expect(gatewayTrySteer()(fromLead, cb)).toBe(true);
      await settle();

      expect(cb.order).toEqual(["armed", "expired"]);
      expect(cb.onDrained).not.toHaveBeenCalled();
      expect(hoisted.liftSessionHalt).not.toHaveBeenCalled();
    },
  );

  it("tells an armed steer that it was let go, so a message taken back joins no turn", async () => {
    hoisted.steerIntoHarnessTurn.mockReturnValue(new Promise(() => {}));
    expect(gatewayTrySteer()(fromLead, callbacks())).toBe(true);
    const input = hoisted.steerIntoHarnessTurn.mock.calls[0]?.[0] as { withdrawn: () => boolean };
    expect(input.withdrawn()).toBe(false);

    hoisted.releaseArmedSteer?.(fromLead);
    expect(input.withdrawn()).toBe(true);
  });

  it("falls back to its queued turn when the steer throws", async () => {
    hoisted.steerIntoHarnessTurn.mockRejectedValue(new Error("gone"));
    const cb = callbacks();

    expect(gatewayTrySteer()(fromLead, cb)).toBe(true);
    await settle();

    expect(cb.order).toEqual(["armed", "expired"]);
  });

  it("logs harness steer refusals at info once per delivery per reason, skipping no-turn", async () => {
    const info = vi.fn();
    const debug = vi.fn();
    const trySteer = gatewayTrySteer({ info, debug, warn: vi.fn() });

    hoisted.steerIntoHarnessTurn.mockResolvedValueOnce("no-turn");
    expect(trySteer(fromLead, callbacks())).toBe(true);
    await settle();
    expect(info).not.toHaveBeenCalled();

    hoisted.steerIntoHarnessTurn.mockResolvedValueOnce("origin-differs");
    expect(trySteer(fromLead, callbacks())).toBe(true);
    await settle();
    expect(info).toHaveBeenCalledTimes(1);
    expect(info.mock.calls[0]?.[0]).toContain("evt=harness-steer-refused");
    expect(info.mock.calls[0]?.[0]).toContain("reason=origin-differs");

    // Repeated same reason for same delivery downgrades to debug.
    hoisted.steerIntoHarnessTurn.mockResolvedValueOnce("origin-differs");
    expect(trySteer(fromLead, callbacks())).toBe(true);
    await settle();
    expect(info).toHaveBeenCalledTimes(1);
    expect(debug).toHaveBeenCalledTimes(1);
  });

  it("is not steered when it is a passive typed system input (such as api-error)", () => {
    const cb = callbacks();
    const notice = queued({ kind: "system", type: "api-error", text: "the provider failed" });

    expect(gatewayTrySteer()(notice, cb)).toBe(false);
    expect(hoisted.steerIntoHarnessTurn).not.toHaveBeenCalled();
    expect(cb.onArmed).not.toHaveBeenCalled();
  });

  it("steers a run-result system notice into a running harness turn without lifting a halt (T-1201)", async () => {
    hoisted.steerIntoHarnessTurn.mockResolvedValue("injected");
    const cb = callbacks();
    const notice = queued(
      {
        kind: "system",
        type: "run-result",
        origin: "operator",
        text: "A run you started on another machine has reported back: it passed (tsgo, on runner-a).",
        data: { source: "run-notice", endpointId: "whk_1", status: "pass" },
      },
      { steerMode: "interrupt" },
    );

    expect(gatewayTrySteer()(notice, cb)).toBe(true);
    expect(cb.order).toEqual(["armed"]);

    await settle();
    expect(cb.order).toEqual(["armed", "drained"]);
    expect(hoisted.steerIntoHarnessTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: HARNESS,
        text: "A run you started on another machine has reported back: it passed (tsgo, on runner-a).",
        clientMessageId: "message-1",
        inputProvenance: expect.objectContaining({
          kind: "internal_system",
          sourceTool: "run-result",
          origin: "operator",
        }),
        systemEntry: expect.objectContaining({
          type: "run-result",
          data: { source: "run-notice", endpointId: "whk_1", status: "pass" },
        }),
      }),
    );
    expect(hoisted.liftSessionHalt).not.toHaveBeenCalled();
  });

  it("falls back to a queued turn when steering a run-result finds no running turn (T-1201)", async () => {
    hoisted.steerIntoHarnessTurn.mockResolvedValue("no-turn");
    const cb = callbacks();
    const notice = queued(
      {
        kind: "system",
        type: "run-result",
        origin: "operator",
        text: "Run passed.",
        data: { source: "run-notice", endpointId: "whk_2", status: "pass" },
      },
      { steerMode: "interrupt" },
    );

    expect(gatewayTrySteer()(notice, cb)).toBe(true);
    await settle();
    expect(cb.order).toEqual(["armed", "expired"]);
  });

  it("steers a granted lock notice into a running harness turn with a staleness check and without lifting a halt", async () => {
    hoisted.steerIntoHarnessTurn.mockResolvedValue("injected");
    const isLockClaimHeld = vi.fn(() => true);
    const cb = callbacks();
    const notice = queued(
      {
        kind: "system",
        type: "lock",
        text: 'You now hold the exclusive lock "machine:runner-1".',
        data: {
          source: "lock",
          event: "granted",
          resource: "machine:runner-1",
          claimId: "claim-9",
          kind: "exclusive",
        },
      },
      { steerMode: "interrupt" },
    );

    expect(gatewayTrySteer(undefined, { isLockClaimHeld, now: () => 5_000 })(notice, cb)).toBe(true);
    expect(cb.order).toEqual(["armed"]);

    await settle();
    expect(cb.order).toEqual(["armed", "drained"]);
    expect(hoisted.liftSessionHalt).not.toHaveBeenCalled();
    const call = hoisted.steerIntoHarnessTurn.mock.calls[0]?.[0] as {
      systemEntry?: { type: string; data?: Record<string, unknown> };
      shouldDrop?: () => "keep" | "drop" | "defer";
    };
    expect(call.systemEntry).toMatchObject({
      type: "lock",
      data: { source: "lock", event: "granted", resource: "machine:runner-1", claimId: "claim-9" },
    });
    expect(call.shouldDrop?.()).toBe("keep");
    expect(isLockClaimHeld).toHaveBeenCalledWith("claim-9", 5_000);
  });

  it("drops a granted lock notice when harness steering reports it stale and defers when the claim check throws", async () => {
    hoisted.steerIntoHarnessTurn.mockResolvedValue("dropped");
    const warn = vi.fn();
    let checkThrows = false;
    const isLockClaimHeld = vi.fn(() => {
      if (checkThrows) {
        throw new Error("sqlite busy");
      }
      return false;
    });
    const cb = callbacks();
    const notice = queued(
      {
        kind: "system",
        type: "lock",
        text: 'You now hold the exclusive lock "machine:runner-1".',
        data: {
          source: "lock",
          event: "granted",
          resource: "machine:runner-1",
          claimId: "claim-10",
          kind: "exclusive",
        },
      },
      { steerMode: "interrupt" },
    );

    expect(gatewayTrySteer({ warn }, { isLockClaimHeld })(notice, cb)).toBe(true);
    await settle();
    expect(cb.order).toEqual(["armed", "dropped:stale-lock-grant"]);
    expect(cb.onExpired).not.toHaveBeenCalled();
    expect(cb.onDrained).not.toHaveBeenCalled();

    const call = hoisted.steerIntoHarnessTurn.mock.calls[0]?.[0] as {
      shouldDrop?: () => "keep" | "drop" | "defer";
    };
    expect(call.shouldDrop?.()).toBe("drop");
    checkThrows = true;
    expect(call.shouldDrop?.()).toBe("defer");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("session input armed lock-grant check failed"));
  });

  it.each(["expired", "broken", "wait-expired"] as const)(
    "leaves a %s lock notice in the queue instead of steering it into a running harness turn",
    (event) => {
      const cb = callbacks();
      const notice = queued({
        kind: "system",
        type: "lock",
        text: `Lock ${event}.`,
        data: {
          source: "lock",
          event,
          resource: "machine:runner-1",
          claimId: "claim-11",
          kind: "exclusive",
        },
      });

      expect(gatewayTrySteer()(notice, cb)).toBe(false);
      expect(hoisted.steerIntoHarnessTurn).not.toHaveBeenCalled();
      expect(cb.onArmed).not.toHaveBeenCalled();
    },
  );

  it("is not steered when it carries attachments", () => {
    const cb = callbacks();
    const withFile = queued({
      kind: "user",
      text: "see attached",
      attachments: [{ workspaceId: "w", path: "a.png", fileName: "a.png", mimeType: "image/png", size: 1 }],
    });

    expect(gatewayTrySteer()(withFile, cb)).toBe(false);
    expect(hoisted.steerIntoHarnessTurn).not.toHaveBeenCalled();
    expect(cb.onArmed).not.toHaveBeenCalled();
  });

  it("is not steered when it is bound to a channel origin", () => {
    const cb = callbacks();
    const bound = queued({ kind: "user", text: "from the channel" }, { origin: { provider: "telegram", to: "42" } });

    expect(gatewayTrySteer()(bound, cb)).toBe(false);
    expect(hoisted.steerIntoHarnessTurn).not.toHaveBeenCalled();
    expect(cb.onArmed).not.toHaveBeenCalled();
  });
});

describe("rows queued behind a turn", () => {
  it("join a harness session's turn never: each keeps a turn of its own; an embedded run's turn takes them", () => {
    gatewayTrySteer();
    const accepts = hoisted.acceptsTurnFollowers;
    expect(accepts).toBeTypeOf("function");
    expect(accepts?.(fromLead)).toBe(false);
    expect(accepts?.({ ...fromLead, sessionKey: LEAD })).toBe(true);
  });
});

describe("a harness steer armed for the next turn", () => {
  it("counts a dispatched turn not yet started, or another row of the session still queued, as coming", async () => {
    const trySteer = gatewayTrySteer();
    hoisted.steerIntoHarnessTurn.mockResolvedValue("injected");
    expect(trySteer(fromLead, callbacks())).toBe(true);
    await settle();
    const turnComing = hoisted.armDeps?.turnComing;
    expect(turnComing?.(HARNESS)).toBe(false);
    const release = beginPendingSessionTurn(HARNESS);
    try {
      expect(turnComing?.(HARNESS)).toBe(true);
    } finally {
      release();
    }
    expect(turnComing?.(HARNESS)).toBe(false);
    for (const key of ["row-1", "row-2"]) {
      hoisted.store?.enqueue({ sessionKey: HARNESS, idempotencyKey: key, input: fromLead.payload.input }, { now: 0 });
    }
    expect(turnComing?.(HARNESS)).toBe(true);
  });
});

describe("dead-lettered run notice failure reporting (T-1201)", () => {
  it("logs evt=run-notice-delivery-failed and notifies the session's lead when a run-result dead-letters", async () => {
    hoisted.steerIntoHarnessTurn.mockResolvedValue("no-turn");
    const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
    databases.push(db);
    migratePlayerOneDb(db);
    const store = createSessionInputQueueStore(db);
    const warn = vi.fn();
    const nowMs = Date.now();
    const service = createGatewaySessionInputDeliveryService({
      store,
      logger: { warn },
      subagent: { waitForRun: vi.fn(() => Promise.resolve({ status: "ok" as const })) },
      runFromStoredAuthority: vi.fn((params: { sessionKey: string }) => {
        if (params.sessionKey === HARNESS) {
          return Promise.reject(new Error("ACP session respawn failed: computer offline"));
        }
        return Promise.resolve({ runId: "lead-run-1" });
      }),
      now: () => nowMs,
      processStartedAt: nowMs,
      maxAttempts: 1,
      retryDelayMs: () => 0,
      pollIntervalMs: 10,
    });
    service.start();
    try {
      const delivered = await service.deliver({
        sessionKey: HARNESS,
        idempotencyKey: "run-result:whk_fail",
        steerMode: "interrupt",
        input: {
          kind: "system",
          type: "run-result",
          origin: "operator",
          text: "A run you started on another machine has reported back: it failed (tsgo, on runner-b).",
          data: {
            source: "run-notice",
            endpointId: "whk_fail",
            status: "fail",
            check: "tsgo",
            runner: "runner-b",
            rc: 1,
            log: "/logs/runner-b.log",
          },
        },
      });
      const readOutcome = (sessionKey: string, idempotencyKey: string) =>
        (
          db
            .prepare("SELECT outcome FROM session_input_receipts WHERE session_key = ? AND idempotency_key = ?")
            .get(sessionKey, idempotencyKey) as { outcome?: string } | undefined
        )?.outcome;
      await vi.waitFor(() => {
        expect(readOutcome(HARNESS, "run-result:whk_fail")).toBe("dropped");
      });
      await vi.waitFor(() => {
        expect(readOutcome(LEAD, `${delivered.deliveryId}:run-notice-lead-failed`)).toBe("processed");
      });
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining(
          `evt=run-notice-delivery-failed deliveryId=${delivered.deliveryId} sessionKey=${HARNESS} endpointId=whk_fail attempts=1 lead=${LEAD}`,
        ),
      );
    } finally {
      service.stop();
    }
  });
});
