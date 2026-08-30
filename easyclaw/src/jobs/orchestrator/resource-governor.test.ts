/**
 * The two questions the orchestration side asks the load governor.
 *
 * `governorHoldsRecovery` decides whether the stuck-task reaper and the resume
 * arming stand down this tick. #223 is why the turn queue is in it: a worker
 * whose turn is held writes no transcript, so the liveness gate cannot tell it
 * from a dead one, and a pause outlasting the 15-minute reaper resets live
 * claims and respawns duplicate workers -- the exact churn the gate exists to
 * stop. The low-disk latch short-circuits ahead of everything, because it is a
 * harder stop than any memory posture.
 *
 * `governorCheck` is the admission call the claim and spawn paths make. It had
 * no test of its own; its contract is that it passes the choke through
 * untouched and that a governor which cannot answer reads as an allow, never
 * as a refusal.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getDiskSafeguardStatus: vi.fn(),
  checkGovernor: vi.fn(),
  getResourceGovernorStatus: vi.fn(),
  getTurnBudgetSnapshot: vi.fn(),
}));

vi.mock("../../infra/resource-monitor.js", () => ({
  getDiskSafeguardStatus: mocks.getDiskSafeguardStatus,
}));
vi.mock("../../infra/resource-governor.js", () => ({
  checkGovernor: mocks.checkGovernor,
  getResourceGovernorStatus: mocks.getResourceGovernorStatus,
}));
vi.mock("../../process/turn-budget.js", () => ({
  getTurnBudgetSnapshot: mocks.getTurnBudgetSnapshot,
}));

const { governorCheck, governorHoldsRecovery } = await import("./resource-governor.js");

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getDiskSafeguardStatus.mockReturnValue({ active: false, episodeId: null });
  mocks.checkGovernor.mockReturnValue({ allow: true });
  mocks.getResourceGovernorStatus.mockReturnValue({
    enabled: true,
    mode: "enforce",
    posture: "normal",
  });
  mocks.getTurnBudgetSnapshot.mockReturnValue({ backgroundHeld: false });
});

describe("governorHoldsRecovery", () => {
  it("does not hold while everything is running normally", async () => {
    await expect(governorHoldsRecovery()).resolves.toBe(false);
  });

  it("holds while background turn dispatch is held (#223)", async () => {
    mocks.getTurnBudgetSnapshot.mockReturnValue({ backgroundHeld: true });
    await expect(governorHoldsRecovery()).resolves.toBe(true);
  });

  it("holds at shed even when the queue is running", async () => {
    mocks.getResourceGovernorStatus.mockReturnValue({
      enabled: true,
      mode: "enforce",
      posture: "shed",
    });
    await expect(governorHoldsRecovery()).resolves.toBe(true);
  });

  it("holds at halt", async () => {
    mocks.getResourceGovernorStatus.mockReturnValue({
      enabled: true,
      mode: "enforce",
      posture: "halt",
    });
    await expect(governorHoldsRecovery()).resolves.toBe(true);
  });

  it("does not hold at conserve: only shed and halt stand recovery down", async () => {
    mocks.getResourceGovernorStatus.mockReturnValue({
      enabled: true,
      mode: "enforce",
      posture: "conserve",
    });
    await expect(governorHoldsRecovery()).resolves.toBe(false);
  });

  it("never holds in dark mode, however bad the posture", async () => {
    mocks.getResourceGovernorStatus.mockReturnValue({
      enabled: true,
      mode: "dark",
      posture: "halt",
    });
    await expect(governorHoldsRecovery()).resolves.toBe(false);
  });

  it("never holds while the governor is disabled", async () => {
    mocks.getResourceGovernorStatus.mockReturnValue({
      enabled: false,
      mode: "enforce",
      posture: "halt",
    });
    await expect(governorHoldsRecovery()).resolves.toBe(false);
  });

  it("lets the low-disk safeguard short-circuit ahead of every other check", async () => {
    mocks.getDiskSafeguardStatus.mockReturnValue({ active: true, episodeId: "disk-1" });
    await expect(governorHoldsRecovery()).resolves.toBe(true);
    expect(mocks.getTurnBudgetSnapshot).not.toHaveBeenCalled();
    expect(mocks.getResourceGovernorStatus).not.toHaveBeenCalled();
  });

  it("fails open past a throwing turn-budget read, not out of the function", async () => {
    mocks.getTurnBudgetSnapshot.mockImplementation(() => {
      throw new Error("boom");
    });
    await expect(governorHoldsRecovery()).resolves.toBe(false);
    // The control: the governor was still consulted, so the throw was absorbed
    // where it happened rather than skipping the rest of the decision.
    expect(mocks.getResourceGovernorStatus).toHaveBeenCalledTimes(1);
  });

  it("fails open when the governor status read itself throws", async () => {
    mocks.getResourceGovernorStatus.mockImplementation(() => {
      throw new Error("governor not running");
    });
    await expect(governorHoldsRecovery()).resolves.toBe(false);
  });

  it("fails open when the safeguard read throws", async () => {
    mocks.getDiskSafeguardStatus.mockImplementation(() => {
      throw new Error("monitor not started");
    });
    await expect(governorHoldsRecovery()).resolves.toBe(false);
  });
});

describe("governorCheck", () => {
  it("passes the choke and its context through untouched", async () => {
    const decision = { allow: false, reason: "shed" };
    mocks.checkGovernor.mockReturnValue(decision);

    await expect(governorCheck("orchestrator.resume" as never, { agentId: "a" } as never)).resolves.toBe(
      decision,
    );
    expect(mocks.checkGovernor).toHaveBeenCalledWith("orchestrator.resume", { agentId: "a" });
  });

  it("passes an absent context through as absent", async () => {
    await governorCheck("orchestrator.claim" as never);
    expect(mocks.checkGovernor).toHaveBeenCalledWith("orchestrator.claim", undefined);
  });

  it("answers null when the governor throws, which callers read as an allow", async () => {
    mocks.checkGovernor.mockImplementation(() => {
      throw new Error("governor not running");
    });
    await expect(governorCheck("orchestrator.claim" as never)).resolves.toBeNull();
  });
});
