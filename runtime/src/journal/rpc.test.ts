import { describe, expect, it, vi } from "vitest";
import { ARC, arcServiceDeps, memoryJournal, PROJECTS } from "./journal.test-helpers.js";
import { JOURNAL_RPC_MAX_BYTES, JOURNAL_RPC_METHODS as M, createJournalHandlers } from "./rpc.js";

/** Each entry its own task: a read shows each task's latest entry only. */
const fixtureTask = (() => {
  let n = 0;
  return () => `t-fixture-${++n}`;
})();

type Call = {
  ok: boolean;
  result?: Record<string, unknown>;
  error?: { code?: string; message?: string; details?: { code?: string } };
};

const OWNER_CLIENT = {
  connect: {
    role: "operator",
    scopes: ["operator.admin", "operator.write"],
    client: { id: "player-one-control-ui", mode: "ui" },
  },
};

function harness() {
  const { store } = memoryJournal();
  let clock = 1_000;
  const handlers = createJournalHandlers(() => arcServiceDeps(store, () => clock++));
  return async (method: string, params: unknown, client: unknown = OWNER_CLIENT): Promise<Call> => {
    const respond = vi.fn();
    await handlers[method]?.({
      params,
      respond,
      client,
    } as never);
    const [ok, result, error] = respond.mock.calls[0] ?? [];
    return { ok: ok === true, result, error };
  };
}

describe("journal.append and journal.query", () => {
  it("an entry written for a session is read back with that session's identity", async () => {
    const call = harness();
    const written = await call(M.append, {
      sessionKey: ARC.worker2.sessionKey,
      kind: "status",
      scale: "task",
      urgency: "routine",
      status: "waiting",
      note: "Waiting for the review",
      taskId: "t-7",
      files: ["runtime/src/journal/rpc.ts"],
      idempotencyKey: "k-1",
    });
    expect(written.result).toMatchObject({
      ok: true,
      duplicate: false,
      who: "worker-two",
      managerKey: ARC.manager.sessionKey,
      rootKey: ARC.main.sessionKey,
      project: PROJECTS.build.id,
    });
    // A replay is the same entry under the same key (the key alone is not enough).
    const again = await call(M.append, {
      sessionKey: ARC.worker2.sessionKey,
      kind: "status",
      scale: "task",
      urgency: "routine",
      status: "waiting",
      note: "Waiting for the review",
      taskId: "t-7",
      files: ["runtime/src/journal/rpc.ts"],
      idempotencyKey: "k-1",
    });
    expect(again.result).toMatchObject({ ok: true, duplicate: true, id: written.result?.id });
    const read = await call(M.query, { sessionKey: ARC.manager.sessionKey, file: "rpc.ts" });
    expect(read.result).toMatchObject({
      ok: true,
      scope: "branch",
      project: PROJECTS.build.id,
      next: null,
      entries: [{ who: "worker-two", status: "waiting", taskId: "t-7", files: ["runtime/src/journal/rpc.ts"] }],
    });
  });

  it("a division read with no session is refused unless it says it means every arc on the installation", async () => {
    // Review of arc teams, S3: team ids are kept apart within an arc only, so
    // two arcs that each found team-build would be read as one.
    const call = harness();
    await call(M.append, {
      sessionKey: ARC.worker1.sessionKey,
      kind: "status",
      scale: "task",
      urgency: "routine",
      taskId: fixtureTask(),
      status: "active",
      note: "x",
    });
    const refused = await call(M.query, { division: "team-build" });
    expect(refused).toMatchObject({ ok: false, error: { message: expect.stringContaining("scope all") } });
    expect((await call(M.query, { division: "team-build", scope: "all" })).result).toMatchObject({
      ok: true,
      entries: [{ who: "worker-one", role: "worker", divisions: ["team-build"] }],
    });
    expect((await call(M.query, { sessionKey: ARC.main.sessionKey, division: "team-build" })).result).toMatchObject({
      ok: true,
      scope: "tree",
    });
    // A null division is no division, so team still reads.
    const nullDivision = await call(M.query, { sessionKey: ARC.main.sessionKey, division: null, team: "team-build" });
    expect(nullDivision.result).toMatchObject({ ok: true, entries: [{ who: "worker-one" }] });
    // team, the old name of division, still reads, and still needs its arc.
    expect(await call(M.query, { team: "team-build" })).toMatchObject({ ok: false });
    expect((await call(M.query, { sessionKey: ARC.main.sessionKey, team: "team-build" })).result).toMatchObject({
      ok: true,
      entries: [{ who: "worker-one", divisions: ["team-build"] }],
    });
  });

  it.each<[string, Record<string, unknown>, RegExp]>([
    [
      "a missing status",
      { sessionKey: ARC.worker1.sessionKey, kind: "status", scale: "task", urgency: "routine", note: "x" },
      /^status is required/,
    ],
    [
      "a missing note",
      {
        sessionKey: ARC.worker1.sessionKey,
        kind: "status",
        scale: "task",
        urgency: "routine",
        taskId: fixtureTask(),
        status: "active",
      },
      /^note is required/,
    ],
    [
      "a missing kind",
      { sessionKey: ARC.worker1.sessionKey, scale: "task", urgency: "routine", status: "active", note: "x" },
      /^kind is required/,
    ],
    [
      "a missing scale",
      {
        sessionKey: ARC.worker1.sessionKey,
        kind: "status",
        urgency: "routine",
        taskId: fixtureTask(),
        status: "active",
        note: "x",
      },
      /^scale is required/,
    ],
    [
      "a missing urgency",
      {
        sessionKey: ARC.worker1.sessionKey,
        kind: "status",
        scale: "task",
        taskId: fixtureTask(),
        status: "active",
        note: "x",
      },
      /^urgency is required/,
    ],
    [
      "a missing session",
      { kind: "status", scale: "task", urgency: "routine", taskId: fixtureTask(), status: "active", note: "x" },
      /sessionKey is required/,
    ],
    [
      "a status outside the six",
      {
        sessionKey: ARC.worker1.sessionKey,
        kind: "status",
        scale: "task",
        urgency: "routine",
        status: "paused",
        note: "x",
      },
      /^status must be one of/,
    ],
    [
      "a forged manager",
      {
        sessionKey: ARC.worker1.sessionKey,
        kind: "status",
        scale: "task",
        urgency: "routine",
        taskId: fixtureTask(),
        status: "active",
        note: "x",
        managerKey: ARC.stranger.sessionKey,
      },
      /does not take one of the parameters/,
    ],
    [
      "a forged writer",
      {
        sessionKey: ARC.worker1.sessionKey,
        kind: "status",
        scale: "task",
        urgency: "routine",
        taskId: fixtureTask(),
        status: "active",
        note: "x",
        who: "main",
      },
      /does not take one of the parameters/,
    ],
    [
      "a malformed session",
      {
        sessionKey: "agent::x",
        kind: "status",
        scale: "task",
        urgency: "routine",
        taskId: fixtureTask(),
        status: "active",
        note: "x",
      },
      /sessionKey must name a session/,
    ],
    [
      "a control character in the idempotency key",
      {
        sessionKey: ARC.worker1.sessionKey,
        kind: "status",
        scale: "task",
        urgency: "routine",
        taskId: fixtureTask(),
        status: "active",
        note: "x",
        idempotencyKey: "a\nb",
      },
      /idempotencyKey/,
    ],
  ])("append refuses %s with an error frame naming the field", async (_name, params, message) => {
    const call = harness();
    const answer = await call(M.append, params);
    expect(answer.ok).toBe(false);
    expect(answer.error).toMatchObject({ code: "INVALID_REQUEST" });
    expect(answer.error?.message).toMatch(message);
  });

  it("append for a session nobody knows is answered, not written", async () => {
    const call = harness();
    const answer = await call(M.append, {
      sessionKey: "agent:main:subagent:ghost",
      kind: "status",
      scale: "task",
      urgency: "routine",
      taskId: fixtureTask(),
      status: "active",
      note: "x",
    });
    expect(answer.result).toMatchObject({ ok: false, code: "unknown_session" });
    expect((await call(M.query, {})).result).toMatchObject({ entries: [] });
  });

  it("an append whose note is past its limit is written cut to fit, and answers with a warning", async () => {
    const call = harness();
    const written = await call(M.append, {
      sessionKey: ARC.worker1.sessionKey,
      kind: "event",
      scale: "task",
      urgency: "notable",
      status: "active",
      note: "y".repeat(450),
    });
    expect(written.result).toMatchObject({ ok: true, warning: expect.stringMatching(/cut to fit/) });
    const read = await call(M.query, {});
    const entries = (read.result?.entries ?? []) as Array<{ note: string }>;
    expect(entries[0]?.note).toHaveLength(300);
  });

  it("query without a session reads everything; with one, its branch; and pages with a cursor", async () => {
    const call = harness();
    for (const who of [ARC.worker1, ARC.worker2, ARC.stranger, ARC.worker1]) {
      await call(M.append, {
        sessionKey: who.sessionKey,
        kind: "status",
        scale: "task",
        urgency: "routine",
        taskId: fixtureTask(),
        status: "active",
        note: `from ${who.who}`,
      });
    }
    expect((await call(M.query, {})).result?.entries).toHaveLength(4);
    const first = await call(M.query, { sessionKey: ARC.worker1.sessionKey, limit: 1 });
    expect(first.result).toMatchObject({ scope: "branch", entries: [{ who: "worker-one" }] });
    // `nextCursor`, as the other paged methods name it, and `next`, its first name.
    expect(typeof first.result?.nextCursor).toBe("string");
    expect(first.result?.next).toBe(first.result?.nextCursor);
    const second = await call(M.query, {
      sessionKey: ARC.worker1.sessionKey,
      limit: 1,
      cursor: first.result?.nextCursor,
    });
    expect(second.result).toMatchObject({ entries: [{ who: "worker-one" }], nextCursor: null, next: null });
  });

  it.each<[string, unknown, RegExp]>([
    ["an unknown param", { sessionKeys: ["a"] }, /does not take one of the parameters/],
    ["a byte budget past the ceiling", { maxBytes: JOURNAL_RPC_MAX_BYTES + 1 }, /maxBytes/],
    ["a forged cursor", { cursor: "../../etc" }, /^cursor is not one/],
    ["a branch with no session", { scope: "branch" }, /^scope branch needs/],
    ["params that are not an object", ["a"], /params must be an object/],
  ])("query refuses %s", async (_name, params, message) => {
    const call = harness();
    const answer = await call(M.query, params);
    expect(answer.error).toMatchObject({ code: "INVALID_REQUEST" });
    expect(answer.error?.message).toMatch(message);
  });

  it("append refuses non-owner callers and permits owner-minted installation apps", async () => {
    const call = harness();
    const entry = {
      sessionKey: ARC.worker1.sessionKey,
      kind: "status",
      scale: "task",
      urgency: "routine",
      status: "active",
      taskId: fixtureTask(),
      note: "caller check",
    };
    const writeOnlyDevice = {
      connect: {
        role: "operator",
        scopes: ["operator.read", "operator.write"],
        device: { id: "dev-write-only" },
        client: { id: "player-one-control-ui", mode: "ui" },
      },
    };
    const nonOwnerApp = {
      connect: {
        role: "operator",
        scopes: ["operator.read", "operator.write"],
        client: { id: "player-one-app", mode: "app" },
      },
      internal: {
        app: { source: "arc", name: "arc-live", title: "Live arc", mintedByOwner: false },
      },
    };
    const ownerApp = {
      connect: {
        role: "operator",
        scopes: ["operator.read", "operator.write"],
        client: { id: "player-one-app", mode: "app" },
      },
      internal: {
        app: { source: "arc", name: "arc-live", title: "Live arc", mintedByOwner: true },
      },
    };

    for (const caller of [writeOnlyDevice, nonOwnerApp]) {
      const refused = await call(M.append, entry, caller);
      expect(refused.ok).toBe(false);
      expect(refused.error).toMatchObject({
        code: "INVALID_REQUEST",
        details: { code: "owner_only" },
      });
    }
    expect((await call(M.query, {})).result).toMatchObject({ entries: [] });

    const allowed = await call(M.append, entry, ownerApp);
    expect(allowed.ok).toBe(true);
    expect(allowed.result).toMatchObject({ ok: true, who: "worker-one" });
  });
});
