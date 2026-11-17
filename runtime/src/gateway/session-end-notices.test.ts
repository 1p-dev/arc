import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The gateway's side of a manager hearing that a session below it ended: how
 * the line is written and the wake delivered, what happens when either is
 * refused, the delete's mark, and which sessions are a teammate's. The
 * decision is session-end-notice.test.ts's; what the session still has going
 * is stood in for here.
 */

const LEAD = "agent:main:subagent:lead";
const WORKER = "agent:writer:subagent:a2a-worker";
const SPAWNED = "agent:main:subagent:spawned";

const mocks = vi.hoisted(() => ({
  rows: {} as Record<string, Record<string, unknown>>,
  deliver: vi.fn(async (_params: Record<string, unknown>) => ({ deliveryId: "d1", status: "queued" })),
  append: vi.fn(async (_params: Record<string, unknown>) => ({ ok: true }) as { ok: boolean; error?: string }),
}));

vi.mock("./session-utils.js", () => ({
  loadSessionEntry: (key: string) => ({ storePath: "/s", canonicalKey: key, entry: mocks.rows[key] }),
}));
vi.mock("../agents/subagent-registry.js", () => ({
  getSubagentRunByChildSessionKey: (key: string) => (key === SPAWNED ? { childSessionKey: key } : null),
}));
vi.mock("../agents/session-input/system-delivery.runtime.js", () => ({ deliverSystemSessionInput: mocks.deliver }));
vi.mock("./system-entry.js", () => ({ appendSystemEntryInSessionLane: mocks.append }));

import {
  gatewaySessionEndDeps,
  isTeammateSession,
  noticeGatewaySessionEnd,
  noticeSessionsClosed,
} from "./session-end-notices.js";

const ROW = { parentSessionKey: LEAD, label: "w1", startedAt: 100 };

function deps() {
  return { ...gatewaySessionEndDeps(), pendingWork: async () => [] };
}

let run = 0;
const nextRun = () => `run-${(run += 1)}`;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.rows = { [LEAD]: {}, [WORKER]: ROW };
  mocks.append.mockResolvedValue({ ok: true });
});

describe("telling the manager", () => {
  it("wakes it through the session-input queue with a session-end input, one line per session in its context", async () => {
    await noticeGatewaySessionEnd(
      { sessionKey: WORKER, outcome: "ended", at: 200, runId: nextRun(), row: ROW },
      deps(),
    );

    expect(mocks.deliver).toHaveBeenCalledTimes(1);
    expect(mocks.deliver.mock.calls[0]?.[0]).toMatchObject({
      sessionKey: LEAD,
      input: { kind: "system", type: "session-end", rollupKey: `session-end:${WORKER}`, modelContextLimit: 1 },
    });
    expect(mocks.append).not.toHaveBeenCalled();
  });

  it("still writes the line when the queue refuses the wake", async () => {
    mocks.deliver.mockRejectedValueOnce(new Error("session system input type is invalid"));

    await noticeGatewaySessionEnd({ sessionKey: WORKER, outcome: "died", at: 200, runId: nextRun(), row: ROW }, deps());

    expect(mocks.append).toHaveBeenCalledWith(
      expect.objectContaining({ sessionKey: LEAD, type: "session-end", rollupKey: `session-end:${WORKER}` }),
    );
  });

  it("writes a stop as a line that starts no turn", async () => {
    await noticeGatewaySessionEnd(
      { sessionKey: WORKER, outcome: "stopped", stoppedBy: "operator", at: 200, runId: nextRun(), row: ROW },
      deps(),
    );

    expect(mocks.deliver).not.toHaveBeenCalled();
    expect(mocks.append).toHaveBeenCalledTimes(1);
  });

  it("never throws, and tells the same end again once a line that failed can be written", async () => {
    const facts = { sessionKey: WORKER, outcome: "stopped" as const, at: 200, runId: nextRun(), row: ROW };
    mocks.append.mockResolvedValueOnce({ ok: false, error: "transcript unavailable" });

    await expect(noticeGatewaySessionEnd(facts, deps())).resolves.toBeUndefined();
    await noticeGatewaySessionEnd(facts, deps());

    expect(mocks.append).toHaveBeenCalledTimes(2);
  });

  it("tells one end of a run once, however often it arrives", async () => {
    const facts = { sessionKey: WORKER, outcome: "ended" as const, at: 200, runId: nextRun(), row: ROW };

    await noticeGatewaySessionEnd(facts, deps());
    await noticeGatewaySessionEnd(facts, deps());

    expect(mocks.deliver).toHaveBeenCalledTimes(1);
  });
});

describe("chats moved to the Trash", () => {
  it("tell each moved session's manager that stays outside the Trash, and no manager moved with it", async () => {
    const BELOW = "agent:writer:subagent:a2a-below";
    mocks.rows = { [LEAD]: {}, [WORKER]: ROW, [BELOW]: { parentSessionKey: WORKER, label: "below" } };

    const told = noticeSessionsClosed([WORKER, BELOW]);
    // The move frees the label next; the line keeps the one its manager knew.
    mocks.rows[WORKER] = { ...ROW, label: "w1~9e20741a" };
    await told;

    expect(mocks.append.mock.calls.map(([params]) => params.sessionKey)).toEqual([LEAD]);
    expect(mocks.append.mock.calls[0]?.[0]?.text).toContain('"w1" (');
    expect(mocks.append.mock.calls[0]?.[0]).toMatchObject({ type: "session-end", data: { outcome: "closed" } });
    expect(mocks.deliver).not.toHaveBeenCalled();
  });
});

describe("a teammate's session", () => {
  it("is one below a lead with no announce or relay of its own, placed or not", () => {
    expect(isTeammateSession(WORKER, ROW)).toBe(true);
    expect(isTeammateSession(WORKER, { parentSessionKey: LEAD, arcTeam: "build", role: "worker" } as never)).toBe(true);
  });

  it("is not a sessions_spawn child, a harness, a scheduled run or a chat with no lead", () => {
    expect(isTeammateSession(SPAWNED, { spawnedBy: LEAD })).toBe(false);
    expect(isTeammateSession("agent:codex:acp:h1", { spawnedBy: LEAD })).toBe(false);
    expect(isTeammateSession(WORKER, { parentSessionKey: LEAD, acp: { agent: "codex" } as never })).toBe(false);
    expect(isTeammateSession("agent:main:cron:nightly", { spawnedBy: LEAD })).toBe(false);
    expect(isTeammateSession("agent:main:main", {})).toBe(false);
    expect(isTeammateSession(WORKER, undefined)).toBe(false);
  });
});
