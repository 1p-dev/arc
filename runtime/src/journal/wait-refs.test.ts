import { describe, expect, it } from "vitest";
import type { JournalStatus, JournalWait } from "./fields.js";
import { checkWaitRef, resolveWaitRef, type WaitRefDeps } from "./wait-refs.js";

/**
 * A named wait's ref, read where it lives and held nowhere (review of #722,
 * P2: confirm, don't lock). Only what is the writer's own counts for a run, a
 * question or a lock.
 */

const WRITER = "agent:arc-coder:acp:w1";
const OTHER = "agent:arc-coder:acp:w2";
const NOW = Date.parse("2026-12-01T09:00:00Z");
const CONTEXT = { project: "proj-build", nowMs: NOW };
const TASKS: Record<string, JournalStatus> = { "roll-26b": "waiting", "roll-25": "completed" };

function deps(overrides: Partial<WaitRefDeps> = {}): WaitRefDeps {
  return {
    sessionRow: (key) => {
      const canonicalKey = key.toLowerCase();
      return canonicalKey === "agent:ops:main" || canonicalKey === WRITER
        ? { sessionId: "s1", canonicalKey }
        : undefined;
    },
    trashed: () => false,
    taskStatus: (taskId, project) => (project === "proj-build" ? (TASKS[taskId] ?? null) : null),
    otherTaskWriters: () => 1,
    endpoint: (id) =>
      id === "whk_open"
        ? ({
            kind: "session_notice",
            target: { sessionKey: WRITER },
            revokedAt: null,
            fireCount: 0,
            expiresAt: NOW + 1,
          } as unknown as ReturnType<WaitRefDeps["endpoint"]>)
        : null,
    request: (id) =>
      id === "q-1"
        ? ({
            status: "pending",
            source: { kind: "agent", agentId: "arc-coder", sessionKey: WRITER },
          } as unknown as ReturnType<WaitRefDeps["request"]>)
        : null,
    lockHolders: (resource) => (resource === "deploy-mai" ? [WRITER] : []),
    ...overrides,
  };
}

const at = (wait: JournalWait, writer = WRITER, d = deps()) => resolveWaitRef(writer, wait, CONTEXT, d);

describe("where a named wait stands", () => {
  it("reads a session: there, closed, or not there", () => {
    expect(at({ kind: "session", ref: "agent:ops:main" })).toBe("open");
    expect(at({ kind: "session", ref: "agent:typo:main" })).toBe("missing");
    expect(at({ kind: "session", ref: "agent:ops:main" }, WRITER, deps({ trashed: () => true }))).toBe("ended");
  });

  it("reads a task in the writer's project only", () => {
    expect(at({ kind: "task", ref: "roll-26b" })).toBe("open");
    expect(at({ kind: "task", ref: "roll-25" })).toBe("ended");
    expect(at({ kind: "task", ref: "nobody-wrote-this" })).toBe("missing");
    expect(
      resolveWaitRef(WRITER, { kind: "task", ref: "roll-26b" }, { ...CONTEXT, project: "proj-away" }, deps()),
    ).toBe("missing");
  });

  it("reads a run as the writer's own run_notice only", () => {
    expect(at({ kind: "run", ref: "whk_open" })).toBe("open");
    expect(at({ kind: "run", ref: "whk_open" }, OTHER)).toBe("missing");
    expect(at({ kind: "run", ref: "whk_gone" })).toBe("missing");
    const fired = deps({
      endpoint: () =>
        ({
          kind: "session_notice",
          target: { sessionKey: WRITER },
          revokedAt: null,
          fireCount: 1,
          expiresAt: null,
        }) as unknown as ReturnType<WaitRefDeps["endpoint"]>,
    });
    expect(at({ kind: "run", ref: "whk_open" }, WRITER, fired)).toBe("ended");
    const expired = deps({
      endpoint: () =>
        ({
          kind: "session_notice",
          target: { sessionKey: WRITER },
          revokedAt: null,
          fireCount: 0,
          expiresAt: NOW,
        }) as unknown as ReturnType<WaitRefDeps["endpoint"]>,
    });
    expect(at({ kind: "run", ref: "whk_open" }, WRITER, expired)).toBe("passed");
    const webhook = deps({
      endpoint: () =>
        ({
          kind: "webhook",
          target: { sessionKey: WRITER },
          revokedAt: null,
          fireCount: 0,
          expiresAt: null,
        }) as unknown as ReturnType<WaitRefDeps["endpoint"]>,
    });
    expect(at({ kind: "run", ref: "whk_open" }, WRITER, webhook)).toBe("missing");
  });

  it("reads a question as the writer's own only", () => {
    expect(at({ kind: "question", ref: "q-1" })).toBe("open");
    expect(at({ kind: "question", ref: "q-1" }, OTHER)).toBe("missing");
    const answered = deps({
      request: () =>
        ({ status: "answered", source: { kind: "agent", agentId: "a", sessionKey: WRITER } }) as unknown as ReturnType<
          WaitRefDeps["request"]
        >,
    });
    expect(at({ kind: "question", ref: "q-1" }, WRITER, answered)).toBe("ended");
  });

  it("reads a lock as held or waited for by the writer only", () => {
    expect(at({ kind: "lock", ref: "deploy-mai" })).toBe("open");
    expect(at({ kind: "lock", ref: "deploy-mai" }, OTHER)).toBe("missing");
    expect(at({ kind: "lock", ref: "runner-host-runner" })).toBe("missing");
  });

  it("reads no store for a time or a report", () => {
    const none = deps({
      sessionRow: () => {
        throw new Error("read");
      },
    });
    expect(at({ kind: "time", ref: "2026-12-01T18:00:00.000Z" }, WRITER, none)).toBe("open");
    expect(at({ kind: "report", ref: "steady-block" }, WRITER, none)).toBe("open");
  });
});

describe("the write's check", () => {
  it.each<[JournalWait, RegExp]>([
    [{ kind: "session", ref: "agent:typo:main" }, /no session here has that key/],
    [{ kind: "task", ref: "roll-25" }, /already ended/],
    [{ kind: "run", ref: "whk_gone" }, /no run_notice of yours/],
    [{ kind: "question", ref: "q-9" }, /no operator question of yours/],
    [{ kind: "lock", ref: "runner-host-runner" }, /neither hold nor wait/],
  ])("refuses %j, saying what to send", (wait, message) => {
    expect(checkWaitRef(WRITER, wait, CONTEXT, deps())).toEqual({ ok: false, message: expect.stringMatching(message) });
  });

  it("takes what is there and the writer's own", () => {
    for (const wait of [
      { kind: "session", ref: "agent:ops:main" },
      { kind: "task", ref: "roll-26b" },
      { kind: "run", ref: "whk_open" },
      { kind: "question", ref: "q-1" },
      { kind: "lock", ref: "deploy-mai" },
      { kind: "time", ref: "2026-12-01T18:00:00.000Z" },
      { kind: "report", ref: "steady-block" },
    ] as JournalWait[]) {
      expect(checkWaitRef(WRITER, wait, CONTEXT, deps())).toEqual({ ok: true });
    }
  });

  it("warns, and takes, a task nobody has journaled yet: the hand-off before a worker's first entry", () => {
    expect(checkWaitRef(WRITER, { kind: "task", ref: "nobody-wrote-this" }, CONTEXT, deps())).toEqual({
      ok: true,
      warning: expect.stringMatching(/no entry in your project has that taskId yet/),
    });
  });

  it("gives a session ref back as the store names it, to be stored so", () => {
    expect(checkWaitRef(WRITER, { kind: "session", ref: "AGENT:Ops:main" }, CONTEXT, deps())).toEqual({
      ok: true,
      ref: "agent:ops:main",
    });
    expect(checkWaitRef(WRITER, { kind: "session", ref: WRITER.toUpperCase() }, CONTEXT, deps())).toEqual({
      ok: true,
      warning: expect.stringMatching(/your own session/),
      ref: WRITER,
    });
  });

  it("warns, and takes, a wait on the writer's own session or a task only it has written", () => {
    expect(checkWaitRef(WRITER, { kind: "session", ref: WRITER }, CONTEXT, deps())).toEqual({
      ok: true,
      warning: expect.stringMatching(/your own session/),
    });
    expect(
      checkWaitRef(WRITER, { kind: "task", ref: "roll-26b" }, CONTEXT, deps({ otherTaskWriters: () => 0 })),
    ).toEqual({ ok: true, warning: expect.stringMatching(/only you have written/) });
  });
});
