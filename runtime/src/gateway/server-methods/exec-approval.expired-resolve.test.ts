/**
 * A late click on an approval card gets an answer, not a shrug.
 *
 * Item 30 of the 2026-09-07 incident report: the operator clicked Run on three
 * prompts that had timed out twenty-nine minutes earlier, the gateway answered
 * `INVALID_REQUEST "unknown or expired approval id"`, and the chat showed
 * "Failed to submit approval". Nothing in that said which of the two things had
 * happened, so the agent went on to blame a policy change that never occurred.
 *
 * The two cases are separate answers now: an id the gateway watched expire is
 * `approval_expired` carrying the instant the command was dropped, and an id
 * nobody ever raised keeps the protocol refusal it always had.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExecApprovalRequestPayload } from "../../infra/exec-approvals.js";
import { ExecApprovalManager } from "../exec-approval-manager.js";
import { createExecApprovalHandlers } from "./exec-approval.js";

/** The card timeout on a tenant, and the grace the manager keeps a resolved
 *  record for before it drops out of the pending map. */
const CARD_TIMEOUT_MS = 120_000;
const RESOLVED_GRACE_MS = 15_000;

type Refusal = {
  ok: boolean;
  payload?: { error?: string; message?: string; expiredAtMs?: number };
  error?: { code?: string; message?: string };
};

function request(command: string): ExecApprovalRequestPayload {
  return { command, cwd: "/work", host: null, agentId: "main", sessionKey: "agent:main:main" };
}

function harness() {
  const manager = new ExecApprovalManager();
  const handlers = createExecApprovalHandlers(manager, {
    appendSystemEntry: (async () => ({ ok: true })) as never,
  });
  const context = {
    broadcast: () => {},
    hasExecApprovalClients: () => true,
    logGateway: { warn: () => {}, error: () => {} },
  };
  const client = { connId: "c1", connect: { client: { id: "test-client" } } };

  const resolve = async (id: string): Promise<Refusal> => {
    let answer: Refusal = { ok: true };
    await (handlers["exec.approval.resolve"]({
      params: { id, decision: "allow-once" },
      respond: (ok: boolean, payload?: unknown, error?: unknown) => {
        answer = { ok, payload: payload as Refusal["payload"], error: error as Refusal["error"] };
      },
      context,
      client,
    } as never) as Promise<void>);
    return answer;
  };

  const list = (): Array<{
    id: string;
    request: { command: string };
    createdAtMs: number;
    expiresAtMs: number;
    expired?: boolean;
    expiredAtMs?: number;
  }> => {
    let rows: unknown = [];
    void handlers["exec.approval.list"]({
      params: {},
      respond: (_ok: boolean, payload?: unknown) => {
        rows = (payload as { approvals?: unknown })?.approvals ?? [];
      },
      context,
      client,
    } as never);
    return rows as ReturnType<typeof list>;
  };

  return { manager, resolve, list };
}

/** One card raised and never answered, exactly as a 120 s timeout leaves it. */
async function expireOne(manager: ExecApprovalManager, id?: string): Promise<string> {
  const record = manager.create(request("echo late"), CARD_TIMEOUT_MS, id ?? null);
  const decision = manager.register(record, CARD_TIMEOUT_MS);
  await vi.advanceTimersByTimeAsync(CARD_TIMEOUT_MS);
  await expect(decision).resolves.toBeNull();
  return record.id;
}

describe("exec.approval.resolve on an id the pending map no longer holds", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("answers approval_expired with the instant the command was dropped", async () => {
    const { manager, resolve } = harness();
    const id = await expireOne(manager);
    const expiredAt = Date.now();

    const answer = await resolve(id);

    expect(answer.ok).toBe(false);
    expect(answer.payload?.error).toBe("approval_expired");
    expect(answer.payload?.message).toContain("was not run");
    expect(answer.payload?.expiredAtMs).toBe(expiredAt);
    // The refusal rides the payload carrier, so the frame keeps no second copy.
    expect(answer.error).toBeUndefined();
  });

  it("still names the expiry once the record itself has been dropped", async () => {
    const { manager, resolve } = harness();
    const id = await expireOne(manager);
    const expiredAt = Date.now();

    // Past the grace window the record is gone from the pending map, which is
    // the state the operator's 29-minute-late click actually met.
    await vi.advanceTimersByTimeAsync(RESOLVED_GRACE_MS + 1_000);
    expect(manager.getSnapshot(id)).toBeNull();
    expect(manager.lookupPendingId(id).kind).toBe("none");

    const answer = await resolve(id);
    expect(answer.payload?.error).toBe("approval_expired");
    expect(answer.payload?.expiredAtMs).toBe(expiredAt);
  });

  it("answers an expired id given by its prefix, the way /approve names one", async () => {
    const { manager, resolve } = harness();
    const id = await expireOne(manager);
    const expiredAt = Date.now();

    const answer = await resolve(id.slice(0, 8));
    expect(answer.payload?.error).toBe("approval_expired");
    expect(answer.payload?.expiredAtMs).toBe(expiredAt);
  });

  it("keeps the old refusal for an id nobody ever raised", async () => {
    const { resolve } = harness();

    const answer = await resolve("11111111-2222-3333-4444-555555555555");

    expect(answer.ok).toBe(false);
    expect(answer.error?.code).toBe("INVALID_REQUEST");
    expect(answer.error?.message).toBe("unknown or expired approval id");
    expect(answer.payload).toBeUndefined();
  });

  it("keeps the old refusal for an id that was answered rather than dropped", async () => {
    const { manager, resolve } = harness();
    const record = manager.create(request("echo answered"), CARD_TIMEOUT_MS);
    void manager.register(record, CARD_TIMEOUT_MS);
    expect(manager.resolve(record.id, "allow-once", "operator")).toBe(true);

    // Answered is not expired: that command ran, and telling the operator it
    // expired would be a plain lie.
    const answer = await resolve(record.id);
    expect(answer.error?.code).toBe("INVALID_REQUEST");
    expect(answer.payload).toBeUndefined();
  });

  it("answers approval_expired with restart wording for a take-on card dropped on restart", async () => {
    const { manager, resolve, list } = harness();
    const restartedAt = Date.now();
    const id = "abcdef12-3456-7890-abcd-ef1234567890";
    manager.rememberDroppedOnRestart(id, restartedAt);

    // Dropped restart cards are never listed in exec.approval.list.
    expect(list()).toEqual([]);

    for (const query of [id, id.slice(0, 8)]) {
      const answer = await resolve(query);
      expect(answer.ok).toBe(false);
      expect(answer.payload?.error).toBe("approval_expired");
      expect(answer.payload?.message).toContain("Arc restarted");
      expect(answer.payload?.message).toContain("Nothing was changed");
      expect(answer.payload?.expiredAtMs).toBe(restartedAt);
      expect(answer.error).toBeUndefined();
    }

    // Pruned once the one-hour retention window passes.
    await vi.advanceTimersByTimeAsync(61 * 60 * 1000);
    const afterPrune = await resolve(id);
    expect(afterPrune.error?.code).toBe("INVALID_REQUEST");
    expect(afterPrune.payload).toBeUndefined();
  });

  it("treats a prefix matching both an expired approval and a restarted card as unknown", async () => {
    const manager = new ExecApprovalManager();
    const expiredId = await expireOne(manager, "samepref-1111-2222");
    manager.rememberDroppedOnRestart("samepref-3333-4444", Date.now());

    expect(manager.lookupExpiredId("samepref")).toBeNull();
    expect(manager.lookupExpiredId(expiredId)).toMatchObject({ id: expiredId });
    expect(manager.lookupExpiredId("samepref-3333-4444")).toMatchObject({
      id: "samepref-3333-4444",
      restarted: true,
    });
  });
});

describe("the expired ledger", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps an id for the hour the operator's list keeps the card", async () => {
    const manager = new ExecApprovalManager();
    const id = await expireOne(manager);

    await vi.advanceTimersByTimeAsync(59 * 60 * 1000);
    expect(manager.lookupExpiredId(id)).not.toBeNull();

    await vi.advanceTimersByTimeAsync(2 * 60 * 1000);
    expect(manager.lookupExpiredId(id)).toBeNull();
  });

  it("says nothing for a prefix that matches two expired ids", async () => {
    const manager = new ExecApprovalManager();
    const first = manager.create(request("echo a"), CARD_TIMEOUT_MS, "dupe-prefix-a");
    const second = manager.create(request("echo b"), CARD_TIMEOUT_MS, "dupe-prefix-b");
    void manager.register(first, CARD_TIMEOUT_MS);
    void manager.register(second, CARD_TIMEOUT_MS);
    await vi.advanceTimersByTimeAsync(CARD_TIMEOUT_MS);

    expect(manager.lookupExpiredId("dupe-prefix")).toBeNull();
    expect(manager.lookupExpiredId("dupe-prefix-a")?.id).toBe("dupe-prefix-a");
  });
});

/**
 * Finding 3 of the 0.3.206 integration probe. `exec.approval.list` mapped
 * `listPending()` alone, so two minutes after a card expired the snapshot was
 * `{"approvals":[]}` -- and a reload, a second browser, or an operator arriving
 * after the fact saw nothing at all. The one-hour visible window existed only
 * inside the browser that happened to watch the timeout.
 */
describe("exec.approval.list", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("shows an approval that expired inside the hour, marked with when", async () => {
    const { manager, list } = harness();
    const id = await expireOne(manager);
    const expiredAt = Date.now();

    // Past the grace window: the record is out of the pending map, which is the
    // state a reload actually meets.
    await vi.advanceTimersByTimeAsync(RESOLVED_GRACE_MS + 1_000);
    expect(manager.listPending()).toHaveLength(0);

    const rows = list();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.id).toBe(id);
    expect(rows[0]?.expired).toBe(true);
    expect(rows[0]?.expiredAtMs).toBe(expiredAt);
    // Enough to recognise the prompt that was missed.
    expect(rows[0]?.request.command).toBe("echo late");
  });

  it("drops it once the hour the gateway keeps its name is up", async () => {
    const { manager, list } = harness();
    await expireOne(manager);

    await vi.advanceTimersByTimeAsync(59 * 60 * 1000);
    expect(list()).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(2 * 60 * 1000);
    expect(list()).toHaveLength(0);
  });

  it("leaves a pending approval unmarked, so the count of things to answer is honest", () => {
    const { manager, list } = harness();
    const record = manager.create(request("echo waiting"), CARD_TIMEOUT_MS);
    void manager.register(record, CARD_TIMEOUT_MS);

    const rows = list();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.expired).toBeUndefined();
    expect(rows[0]?.expiredAtMs).toBeUndefined();
  });
});
