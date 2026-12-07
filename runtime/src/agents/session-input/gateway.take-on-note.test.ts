import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionStore } from "../../config/sessions.js";
import { requireNodeSqlite } from "../../infra/node-sqlite.js";
import { migratePlayerOneDb } from "../../player-one-db/schema.js";
import type { SubagentRunParams } from "../../plugins/runtime/types.js";
import { createSessionInputQueueStore } from "./store.js";

/**
 * A take-on card's note wakes the chat that asked, and the turn it starts sends its reply to no channel (T-1207,
 * Plan Owner 7 Dec 2026 15:52, rule (b)): `delivery: { deliver: false }` holds through the wake, so in a relayed
 * inside session, or anywhere, the woken turn's final reply never goes out to a contact.
 */

vi.mock("../../gateway/session-utils.js", () => ({
  loadSessionEntry: (sessionKey: string) => ({
    cfg: { agents: { list: [{ id: "main", default: true }, { id: "arc-manager" }] } },
    // The row has a channel route, as a lead that answered a contact last does: the note's turn must not use it.
    entry: {
      sessionId: `session-${sessionKey}`,
      spawnedBy: "agent:main:main",
      lastChannel: "telegram",
      lastTo: "555",
      lastAccountId: "default",
      deliveryContext: { channel: "telegram", to: "555", accountId: "default" },
    },
    canonicalKey: sessionKey,
    storePath: "missing-sessions.db",
  }),
}));
vi.mock("../steering.js", () => ({
  steerSystemEntryIntoActiveRun: vi.fn(() => false),
  steerIntoActiveRun: vi.fn(() => false),
}));
vi.mock("../tools/policy/allowlist.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../tools/policy/allowlist.js")>()),
  readAgentToolPolicySync: vi.fn(() => null),
  readAgentToolAllowlistSync: vi.fn(() => new Set(["teammate"])),
}));

import { createGatewaySessionInputDeliveryService } from "./gateway.js";

/** A lead working a contact's ticket relayed to it: an inside session whose last turn came from outside. */
const LEAD = "agent:arc-manager:subagent:a2a-lead";

const databases: Array<{ close(): void }> = [];

beforeEach(() => {
  vi.spyOn(SessionStore, "get").mockImplementation((() => ({ spawnedBy: "agent:main:main" })) as never);
  vi.spyOn(SessionStore, "update").mockImplementation((async () => undefined) as never);
});
afterEach(() => {
  for (const db of databases.splice(0)) {
    db.close();
  }
  vi.restoreAllMocks();
});

describe("a take-on card's note", () => {
  it("starts a turn in the chat that asked, whose reply goes to no channel", async () => {
    const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
    databases.push(db);
    migratePlayerOneDb(db);
    const run = vi.fn(async (_params: SubagentRunParams) => ({ runId: "run-1" }));
    const service = createGatewaySessionInputDeliveryService({
      store: createSessionInputQueueStore(db),
      logger: { warn: vi.fn() },
      subagent: { waitForRun: vi.fn(async () => ({ status: "ok" as const })) },
      runFromStoredAuthority: (params) => run(params),
    });
    await service.deliver({
      sessionKey: LEAD,
      idempotencyKey: "take-on-card:card-1",
      steerMode: "defer",
      input: {
        kind: "system",
        type: "exec-approval",
        text: "The operator said yes on the card. Send the same call again.",
        severity: "info",
        rollupKey: "exec-approval:card-1",
        modelContextLimit: 1,
        data: { source: "take-on", event: "completed", approvalId: "card-1", command: "x", host: "gateway" },
      },
      delivery: { deliver: false },
    });
    service.start();
    await service.drainNow();
    await service.waitForIdle();
    service.stop();

    expect(run).toHaveBeenCalledOnce();
    const params = run.mock.calls[0]![0] as SubagentRunParams & Record<string, unknown>;
    expect(params.sessionKey).toBe(LEAD);
    expect(params.deliver).toBe(false);
    expect(params.channel).toBeUndefined();
    expect(params.to).toBeUndefined();
    expect((params as Record<string, unknown>).accountId).toBeUndefined();
  });
});
