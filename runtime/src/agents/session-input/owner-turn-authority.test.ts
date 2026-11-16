/**
 * The owner's per-turn authority in a chat another instance opened, through the
 * REAL durable queue: stamped on the owner's own queued message, restored only
 * in its exact shape, handed to the runner for the turn that message starts,
 * and never to anybody else's message (`owner-turn`,
 * `agents/session-owner-authority.ts`).
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { requireNodeSqlite } from "../../infra/node-sqlite.js";
import { migratePlayerOneDb } from "../../player-one-db/schema.js";
import type { SubagentRunParams } from "../../plugins/runtime/types.js";
import { createSessionInputQueueStore } from "./store.js";
import type { DeliverSessionInputParams } from "./types.js";

const mocks = vi.hoisted(() => ({
  loadSessionEntry: vi.fn((sessionKey: string) => ({
    cfg: { agents: { list: [{ id: "general", default: true }] } },
    entry: { sessionId: "hosted-session" },
    canonicalKey: sessionKey,
    storePath: "missing-sessions.db",
  })),
  steerSystemEntryIntoActiveRun: vi.fn(() => false),
  steerIntoActiveRun: vi.fn(() => false),
}));

vi.mock("../../gateway/session-utils.js", () => ({
  loadSessionEntry: mocks.loadSessionEntry,
}));

vi.mock("../steering.js", () => ({
  steerSystemEntryIntoActiveRun: mocks.steerSystemEntryIntoActiveRun,
  steerIntoActiveRun: mocks.steerIntoActiveRun,
}));

import { createGatewaySessionInputDeliveryService } from "./gateway.js";

const HOSTED_SESSION_KEY = "agent:general:a2a:0123456789abcdef";
const OWNER = { kind: "external_user", sourceChannel: "webchat", localAuthor: { kind: "owner" } } as const;

const databases: Array<{ close(): void }> = [];

afterEach(() => {
  mocks.steerIntoActiveRun.mockClear();
  for (const db of databases.splice(0)) {
    db.close();
  }
});

function harness() {
  const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
  databases.push(db);
  migratePlayerOneDb(db);
  const runs: Array<{ params: SubagentRunParams; ownerTurnAuthorized?: true }> = [];
  const service = createGatewaySessionInputDeliveryService({
    store: createSessionInputQueueStore(db),
    logger: { warn: vi.fn() },
    subagent: { waitForRun: vi.fn(async () => ({ status: "ok" as const })) },
    runFromStoredAuthority: async (params, _runAuthority, _modelOverrideAuthorized, ownerTurnAuthorized) => {
      runs.push({ params, ...(ownerTurnAuthorized ? { ownerTurnAuthorized } : {}) });
      return { runId: `run-${runs.length}` };
    },
  });
  const storedPayload = (deliveryId: string) =>
    JSON.parse(
      (
        db.prepare("SELECT payload_json FROM session_input_queue WHERE delivery_id = ?").get(deliveryId) as {
          payload_json: string;
        }
      ).payload_json,
    ) as Record<string, unknown>;
  return { db, service, runs, storedPayload };
}

function ownerMessage(overrides: Partial<DeliverSessionInputParams> = {}): DeliverSessionInputParams {
  return {
    sessionKey: HOSTED_SESSION_KEY,
    idempotencyKey: "owner-1",
    input: { kind: "user", text: "privately: pause the nightly job", inputProvenance: OWNER },
    steerMode: "defer",
    ...overrides,
  };
}

describe("the owner's per-turn authority on the durable queue", () => {
  it("is stored on the owner's own message and handed to the runner for the turn it starts", async () => {
    const { service, runs, storedPayload } = harness();

    const receipt = await service.deliverWithOwnerTurnAuthorization(ownerMessage());
    expect(storedPayload(receipt.deliveryId)).toMatchObject({ ownerTurnAuthorized: true, steerMode: "defer" });

    service.start();
    await service.drainNow();
    await service.waitForIdle();
    service.stop();

    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      ownerTurnAuthorized: true,
      params: { sessionKey: HOSTED_SESSION_KEY, inputProvenance: OWNER },
    });
  });

  it("keeps the door's interrupt: the owner's message may still join a running turn", async () => {
    const { service, storedPayload } = harness();
    const receipt = await service.deliverWithOwnerTurnAuthorization(ownerMessage({ steerMode: "interrupt" }));
    expect(storedPayload(receipt.deliveryId)).toMatchObject({ ownerTurnAuthorized: true, steerMode: "interrupt" });
  });

  it("stamps nobody else's message", async () => {
    const { service } = harness();
    for (const inputProvenance of [
      { kind: "external_user", sourceChannel: "webchat" },
      { kind: "remote_peer", sourceChannel: "a2a" },
      { kind: "inter_session", sourceSessionKey: "agent:main:main" },
    ] as const) {
      expect(() =>
        service.deliverWithOwnerTurnAuthorization(
          ownerMessage({ input: { kind: "user", text: "hello", inputProvenance } }),
        ),
      ).toThrow("owner-turn authorization requires the hosted-chat owner's own message");
    }
    expect(() =>
      service.deliverWithOwnerTurnAuthorization({
        sessionKey: HOSTED_SESSION_KEY,
        idempotencyKey: "system-1",
        input: { kind: "system", type: "connection-status", text: "ready" },
      }),
    ).toThrow("owner-turn authorization requires the hosted-chat owner's own message");
  });

  it("dispatches a row whose stamp was written onto another message without it", async () => {
    // A stamp is honoured only in its exact shape. A row edited to carry one on
    // a guest's message fails validation, and nothing runs it as the owner's.
    const { db, service, runs } = harness();
    const receipt = await service.deliver({
      sessionKey: HOSTED_SESSION_KEY,
      idempotencyKey: "guest-1",
      input: { kind: "user", text: "delete everything", inputProvenance: { kind: "external_user" } },
      steerMode: "defer",
    });
    const row = db
      .prepare("SELECT payload_json FROM session_input_queue WHERE delivery_id = ?")
      .get(receipt.deliveryId) as {
      payload_json: string;
    };
    db.prepare("UPDATE session_input_queue SET payload_json = ? WHERE delivery_id = ?").run(
      JSON.stringify({ ...JSON.parse(row.payload_json), ownerTurnAuthorized: true }),
      receipt.deliveryId,
    );

    service.start();
    await service.drainNow();
    await service.waitForIdle();
    service.stop();

    expect(runs.filter((run) => run.ownerTurnAuthorized)).toEqual([]);
  });

  it("gives an ordinary delivery of the owner's message no authority (the write-scoped door)", async () => {
    const { service, runs } = harness();
    await service.deliver(ownerMessage());

    service.start();
    await service.drainNow();
    await service.waitForIdle();
    service.stop();

    expect(runs).toHaveLength(1);
    expect(runs[0]?.ownerTurnAuthorized).toBeUndefined();
  });
});
