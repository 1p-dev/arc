import { beforeEach, describe, expect, it, vi } from "vitest";

// The record that a harness session is waiting for an account to come back is the shared one (`acp.waiting`,
// `acp/harness-wait.ts`): the pool writes and ends it through the session manager, and keeps no record of its own.

const manager = vi.hoisted(() => ({ recordWait: vi.fn(), clearWait: vi.fn() }));
const cfg = vi.hoisted(() => ({ loaded: { loaded: true } }));

vi.mock("../../acp/control-plane/manager.js", () => ({ getAcpSessionManager: () => manager }));
vi.mock("../../config/config.js", () => ({ loadConfig: () => cfg.loaded }));
vi.mock("../../logging/subsystem.js", () => ({ createSubsystemLogger: () => ({ info: vi.fn(), warn: vi.fn() }) }));

const SESSION = "agent:main:acp:c";

beforeEach(() => {
  manager.recordWait.mockReset().mockResolvedValue(true);
  manager.clearWait.mockReset().mockResolvedValue(undefined);
});

describe("a session waiting for an account", () => {
  it("records the reset on the session's row through the session manager", async () => {
    const { recordSessionWaiting } = await import("./waiting.js");
    const given = { given: true } as never;
    await recordSessionWaiting({
      sessionKey: SESSION,
      limit: { provider: "anthropic", scope: "pool", until: 5_000, reason: "5h-limit" },
      now: 1_000,
      cfg: given,
    });
    expect(manager.recordWait).toHaveBeenCalledWith({ cfg: given, sessionKey: SESSION, until: 5_000, now: 1_000 });
  });

  it("ends the wait through the session manager when the session is served again", async () => {
    const { clearSessionWaiting } = await import("./waiting.js");
    await clearSessionWaiting({ sessionKey: SESSION, until: 5_000 });
    expect(manager.clearWait).toHaveBeenCalledWith({ cfg: cfg.loaded, sessionKey: SESSION, until: 5_000 });
  });

  it("never fails the answer: a write that throws is swallowed", async () => {
    manager.recordWait.mockRejectedValue(new Error("store locked"));
    manager.clearWait.mockRejectedValue(new Error("store locked"));
    const { recordSessionWaiting, clearSessionWaiting } = await import("./waiting.js");
    await expect(
      recordSessionWaiting({
        sessionKey: SESSION,
        limit: { provider: "anthropic", scope: "pool", until: 5_000 },
        now: 1_000,
      }),
    ).resolves.toBeUndefined();
    await expect(clearSessionWaiting({ sessionKey: SESSION, until: 5_000 })).resolves.toBeUndefined();
  });
});
