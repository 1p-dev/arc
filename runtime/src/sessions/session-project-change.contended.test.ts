import { beforeEach, describe, expect, it, vi } from "vitest";

// N6 of the 0.3.194 partial shakedown: "`session_index.setProject` failed
// silently during the burst and succeeded afterwards on identical parameters."
//
// The capture says the call never reached the gateway -- there is no
// `session_index.setProject` line anywhere in the window, and at the moment the
// 10628 ms block released the log carries a `[ws] handshake timeout` plus three
// `closed before connect`, which is exactly the count of shakedown calls that
// returned nothing. So it was not the handler swallowing an error.
//
// This file pins that it stays that way, and adds the one thing the 193 lane's
// async path did change: a write that loses the lock race now REFUSES after its
// budget instead of blocking. A refusal must reach the caller as an error --
// never a silent success, never nothing -- and, because the assignment is
// idempotent, it is worth one retry off the event loop first.

const mocks = vi.hoisted(() => ({
  setProjectIdsAsync: vi.fn(),
  appendWarm: vi.fn(async () => ({ ok: true, messageId: "notice" })),
  clearSkillState: vi.fn(async () => ({ loadedSkills: [], hadSkillsSnapshot: false })),
  emitUpdated: vi.fn(),
}));

vi.mock("../chat-catalog/session-index.js", () => ({
  sessionIndexGet: vi.fn(() => ({ agentId: "main" })),
  sessionIndexSetProjectIds: vi.fn(() => []),
  sessionIndexSetProjectIdsAsync: mocks.setProjectIdsAsync,
}));

vi.mock("../gateway/system-entry.js", () => ({
  appendSystemEntry: vi.fn(() => ({ ok: true })),
  appendSystemEntryWarm: mocks.appendWarm,
}));

vi.mock("../projects/store.js", () => ({
  getProject: vi.fn(() => ({ id: "p", name: "Project" })),
  getSessionProjectId: vi.fn(() => "p0"),
}));

vi.mock("./session-skill-state.js", () => ({
  clearSessionSkillStateForProjectChange: mocks.clearSkillState,
}));

vi.mock("../infra/domain-events/publishers.js", () => ({
  emitSessionIndexUpdated: mocks.emitUpdated,
}));

const { changeSessionProject, changeSessionProjects } = await import("./session-project-change.js");

const SESSION_KEY = "agent:main:contended";
const PROJECT_ID = "p1";

function busy(): Error & { errcode: number } {
  return Object.assign(new Error("database is locked"), { errcode: 5 });
}

function assignment() {
  return [
    {
      sessionKey: SESSION_KEY,
      projectId: PROJECT_ID,
      previousProjectId: "p0",
      changed: true,
    },
  ];
}

/**
 * A `setInterval` cannot fire while the loop is blocked, so the gap between its
 * ticks beyond the interval IS the block.
 */
function startLoopLagProbe(checkMs = 10): { worst: () => number; ticks: () => number; stop: () => void } {
  let worst = 0;
  let ticks = 0;
  let last = Date.now();
  const handle = setInterval(() => {
    const now = Date.now();
    const lag = now - last - checkMs;
    last = now;
    ticks += 1;
    if (lag > worst) {
      worst = lag;
    }
  }, checkMs);
  return { worst: () => worst, ticks: () => ticks, stop: () => clearInterval(handle) };
}

describe("changeSessionProjects under write contention", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.appendWarm.mockImplementation(async () => ({ ok: true, messageId: "notice" }));
    mocks.clearSkillState.mockImplementation(async () => ({ loadedSkills: [], hadSkillsSnapshot: false }));
  });

  it("retries a lost lock race exactly once, off the event loop, and returns the second answer", async () => {
    mocks.setProjectIdsAsync.mockRejectedValueOnce(busy()).mockResolvedValueOnce(assignment());
    const probe = startLoopLagProbe();

    const changed = await changeSessionProjects([SESSION_KEY], PROJECT_ID);
    probe.stop();

    expect(mocks.setProjectIdsAsync).toHaveBeenCalledTimes(2);
    expect(changed.map((change) => change.sessionKey)).toEqual([SESSION_KEY]);
    // The pause between the attempts was a timer, not a spin: the loop ran
    // through it, which is the whole point of retrying here rather than inside
    // SQLite's blocking `busy_timeout`.
    expect(probe.ticks()).toBeGreaterThan(5);
    expect(probe.worst()).toBeLessThan(150);
  });

  it("gives the caller the busy error when the retry loses the race too -- never a silent success", async () => {
    mocks.setProjectIdsAsync.mockRejectedValue(busy());

    await expect(changeSessionProjects([SESSION_KEY], PROJECT_ID)).rejects.toThrow(/database is locked/);
    expect(mocks.setProjectIdsAsync).toHaveBeenCalledTimes(2);
    // Nothing was reported as moved, and no notice was written for a move that
    // did not happen.
    expect(mocks.appendWarm).not.toHaveBeenCalled();
    expect(mocks.emitUpdated).not.toHaveBeenCalled();
  });

  it("does not retry an error that is not a lost lock race", async () => {
    mocks.setProjectIdsAsync.mockRejectedValue(new Error("project_not_found"));

    await expect(changeSessionProjects([SESSION_KEY], PROJECT_ID)).rejects.toThrow(/project_not_found/);
    expect(mocks.setProjectIdsAsync).toHaveBeenCalledTimes(1);
  });

  it("makes no retry at all when the first attempt lands", async () => {
    mocks.setProjectIdsAsync.mockResolvedValue(assignment());

    await changeSessionProject(SESSION_KEY, PROJECT_ID);

    expect(mocks.setProjectIdsAsync).toHaveBeenCalledTimes(1);
    expect(mocks.appendWarm).toHaveBeenCalledTimes(1);
  });

  it("writes the moved-chat notice through the warmed writer, not the blocking one", async () => {
    mocks.setProjectIdsAsync.mockResolvedValue(assignment());

    await changeSessionProject(SESSION_KEY, PROJECT_ID);

    // The synchronous writer loads and parses the whole transcript; the warmed
    // sibling pays its cold read asynchronously first. `setProjects` does this
    // once per moved chat, which is why the 0.3.193 log attributed 4607 ms and
    // 7454 ms of RPC time to this one handler.
    expect(mocks.appendWarm).toHaveBeenCalledWith(
      expect.objectContaining({ sessionKey: SESSION_KEY, rollupKey: "project-assignment" }),
    );
  });
});
