import { describe, expect, it, vi } from "vitest";
import { createCronTool } from "./cron-tool.js";

type GatewayCall = { method: string; params: unknown };

function makeTool(params: { agentSessionKey?: string; compareWatchState?: ReturnType<typeof vi.fn> }) {
  const calls: GatewayCall[] = [];
  const tool = createCronTool(
    { agentSessionKey: params.agentSessionKey },
    {
      callGatewayTool: (async (method: string, _opts: unknown, p: unknown) => {
        calls.push({ method, params: p });
        return { ok: true };
      }) as never,
      compareWatchState: params.compareWatchState as never,
    },
  );
  return { tool, calls };
}

describe("cron tool self-reference actions (G1, G4)", () => {
  describe("disable-self", () => {
    it("disables the calling job resolved from the run session key", async () => {
      const { tool, calls } = makeTool({ agentSessionKey: "agent:main:cron:job-xyz" });
      await tool.execute("c1", { action: "disable-self" });
      expect(calls).toEqual([{ method: "cron.update", params: { id: "job-xyz", patch: { enabled: false } } }]);
    });

    it("resolves the job id even with a run suffix on the session key", async () => {
      const { tool, calls } = makeTool({ agentSessionKey: "agent:main:cron:job-xyz:run:r9" });
      await tool.execute("c1", { action: "disable-self" });
      expect(calls[0]?.params).toEqual({ id: "job-xyz", patch: { enabled: false } });
    });

    it("throws when not called from inside a cron run", async () => {
      const { tool, calls } = makeTool({ agentSessionKey: "agent:main:discord:direct:alice" });
      await expect(tool.execute("c1", { action: "disable-self" })).rejects.toThrow(
        /only valid from inside a cron job run/,
      );
      expect(calls).toHaveLength(0);
    });
  });

  describe("watch-state", () => {
    it("compares the value for the calling job and returns the result", async () => {
      const compareWatchState = vi.fn().mockResolvedValue({
        changed: true,
        firstObservation: false,
        previousHash: "old",
        currentHash: "new",
        updatedAtMs: 1,
      });
      const { tool } = makeTool({ agentSessionKey: "agent:main:cron:job-poll", compareWatchState });
      const result = await tool.execute("c1", { action: "watch-state", value: "current-value" });

      expect(compareWatchState).toHaveBeenCalledTimes(1);
      expect(compareWatchState.mock.calls[0]?.[0]).toMatchObject({
        jobId: "job-poll",
        value: "current-value",
        update: true,
      });
      expect((result.details as { changed?: boolean }).changed).toBe(true);
    });

    it("passes update:false and a key through for a peek", async () => {
      const compareWatchState = vi
        .fn()
        .mockResolvedValue({ changed: false, firstObservation: false, currentHash: "x" });
      const { tool } = makeTool({ agentSessionKey: "agent:main:cron:job-poll", compareWatchState });
      await tool.execute("c1", { action: "watch-state", value: "v", update: false, key: "price" });
      expect(compareWatchState.mock.calls[0]?.[0]).toMatchObject({
        jobId: "job-poll",
        key: "price",
        update: false,
      });
    });

    it("throws when value key is missing entirely", async () => {
      const compareWatchState = vi.fn();
      const { tool } = makeTool({ agentSessionKey: "agent:main:cron:job-poll", compareWatchState });
      await expect(tool.execute("c1", { action: "watch-state" })).rejects.toThrow();
      expect(compareWatchState).not.toHaveBeenCalled();
    });

    it("accepts an empty-string value (a real observation, not missing)", async () => {
      const compareWatchState = vi.fn().mockResolvedValue({ changed: true, firstObservation: true, currentHash: "h" });
      const { tool } = makeTool({ agentSessionKey: "agent:main:cron:job-poll", compareWatchState });
      await tool.execute("c1", { action: "watch-state", value: "" });
      expect(compareWatchState).toHaveBeenCalledTimes(1);
      expect(compareWatchState.mock.calls[0]?.[0]).toMatchObject({ jobId: "job-poll", value: "" });
    });

    it("throws when not called from inside a cron run", async () => {
      const compareWatchState = vi.fn();
      const { tool } = makeTool({ agentSessionKey: "agent:main:main", compareWatchState });
      await expect(tool.execute("c1", { action: "watch-state", value: "v" })).rejects.toThrow(
        /only valid from inside a cron job run/,
      );
      expect(compareWatchState).not.toHaveBeenCalled();
    });
  });

  describe("attempt / reset-attempts (bounded retries)", () => {
    it("increments the calling job's counter via cron.attempt", async () => {
      const { tool, calls } = makeTool({ agentSessionKey: "agent:main:cron:job-retry" });
      await tool.execute("c1", { action: "attempt" });
      expect(calls).toEqual([{ method: "cron.attempt", params: { id: "job-retry" } }]);
    });

    it("forwards max so the gateway can compute exhausted", async () => {
      const { tool, calls } = makeTool({ agentSessionKey: "agent:main:cron:job-retry" });
      await tool.execute("c1", { action: "attempt", max: 15 });
      expect(calls).toEqual([{ method: "cron.attempt", params: { id: "job-retry", max: 15 } }]);
    });

    it("resets the counter via cron.resetAttempts", async () => {
      const { tool, calls } = makeTool({ agentSessionKey: "agent:main:cron:job-retry" });
      await tool.execute("c1", { action: "reset-attempts" });
      expect(calls).toEqual([{ method: "cron.resetAttempts", params: { id: "job-retry" } }]);
    });

    it("throws outside a cron run and makes no gateway call", async () => {
      const { tool, calls } = makeTool({ agentSessionKey: "agent:main:main" });
      await expect(tool.execute("c1", { action: "attempt" })).rejects.toThrow(/only valid from inside a cron job run/);
      expect(calls).toHaveLength(0);
    });
  });

  describe("reschedule-self", () => {
    it("switches the calling job's cadence via cron.update (every as a duration)", async () => {
      const { tool, calls } = makeTool({ agentSessionKey: "agent:main:cron:job-retry" });
      await tool.execute("c1", { action: "reschedule-self", every: "1h" });
      expect(calls[0]?.method).toBe("cron.update");
      expect(calls[0]?.params).toMatchObject({
        id: "job-retry",
        patch: { schedule: { kind: "every", everyMs: 3_600_000 } },
      });
    });

    it("accepts a numeric ms every", async () => {
      const { tool, calls } = makeTool({ agentSessionKey: "agent:main:cron:job-retry" });
      await tool.execute("c1", { action: "reschedule-self", every: 30_000 });
      expect(calls[0]?.params).toMatchObject({
        id: "job-retry",
        patch: { schedule: { kind: "every", everyMs: 30_000 } },
      });
    });

    it("supports a cron expression", async () => {
      const { tool, calls } = makeTool({ agentSessionKey: "agent:main:cron:job-retry" });
      await tool.execute("c1", { action: "reschedule-self", cron: "0 * * * *" });
      expect(calls[0]?.method).toBe("cron.update");
      expect(calls[0]?.params).toMatchObject({
        id: "job-retry",
        patch: { schedule: { kind: "cron", expr: "0 * * * *" } },
      });
    });

    it("requires exactly one of every / at / cron / rules", async () => {
      const { tool, calls } = makeTool({ agentSessionKey: "agent:main:cron:job-retry" });
      await expect(tool.execute("c1", { action: "reschedule-self" })).rejects.toThrow(/exactly one of every/);
      await expect(tool.execute("c1", { action: "reschedule-self", every: "1h", cron: "0 * * * *" })).rejects.toThrow(
        /exactly one of every/,
      );
      await expect(
        tool.execute("c1", { action: "reschedule-self", every: "1h", rules: [{ times: ["08:00"] }] }),
      ).rejects.toThrow(/exactly one of every \/ at \/ cron \/ rules/);
      await expect(
        tool.execute("c1", { action: "reschedule-self", rules: [{ times: ["08:00"] }], times: ["09:00"] }),
      ).rejects.toThrow(/exactly one of every \/ at \/ cron \/ rules/);
      expect(calls).toHaveLength(0);
    });

    it("moves the calling job to rules of clock times, canonical, with a timezone", async () => {
      const { tool, calls } = makeTool({ agentSessionKey: "agent:main:cron:job-retry" });
      await tool.execute("c1", {
        action: "reschedule-self",
        rules: [
          { days: ["mon"], times: ["16:00", "14:00"] },
          { days: ["thu"], times: ["20:00", "13:00"] },
        ],
        tz: "Europe/London",
      });
      expect(calls).toEqual([
        {
          method: "cron.update",
          params: {
            id: "job-retry",
            patch: {
              schedule: {
                kind: "times",
                rules: [
                  { days: ["mon"], times: ["14:00", "16:00"] },
                  { days: ["thu"], times: ["13:00", "20:00"] },
                ],
                tz: "Europe/London",
              },
            },
          },
        },
      ]);
    });

    it("takes one rule inline as times and days", async () => {
      const { tool, calls } = makeTool({ agentSessionKey: "agent:main:cron:job-retry" });
      await tool.execute("c1", { action: "reschedule-self", times: "12:00, 06:30", days: ["fri", "mon"] });
      expect(calls[0]?.params).toEqual({
        id: "job-retry",
        patch: { schedule: { kind: "times", rules: [{ days: ["mon", "fri"], times: ["06:30", "12:00"] }] } },
      });
    });

    it("refuses days outside a rule when there are no inline times", async () => {
      const { tool, calls } = makeTool({ agentSessionKey: "agent:main:cron:job-retry" });
      await expect(tool.execute("c1", { action: "reschedule-self", every: "1h", days: ["mon"] })).rejects.toThrow(
        /days goes inside a rule/,
      );
      expect(calls).toHaveLength(0);
    });

    it("rejects an unparseable every", async () => {
      const { tool } = makeTool({ agentSessionKey: "agent:main:cron:job-retry" });
      await expect(tool.execute("c1", { action: "reschedule-self", every: "soon" })).rejects.toThrow(/invalid every/);
    });

    it("throws outside a cron run", async () => {
      const { tool, calls } = makeTool({ agentSessionKey: "agent:main:main" });
      await expect(tool.execute("c1", { action: "reschedule-self", every: "1h" })).rejects.toThrow(
        /only valid from inside a cron job run/,
      );
      expect(calls).toHaveLength(0);
    });
  });

  describe("delete-self", () => {
    it("removes the calling job via cron.remove", async () => {
      const { tool, calls } = makeTool({ agentSessionKey: "agent:main:cron:job-retry" });
      await tool.execute("c1", { action: "delete-self" });
      expect(calls).toEqual([{ method: "cron.remove", params: { id: "job-retry" } }]);
    });

    it("resolves the job id with a run suffix on the session key", async () => {
      const { tool, calls } = makeTool({ agentSessionKey: "agent:main:cron:job-retry:run:r1" });
      await tool.execute("c1", { action: "delete-self" });
      expect(calls[0]?.params).toEqual({ id: "job-retry" });
    });

    it("throws outside a cron run and makes no gateway call", async () => {
      const { tool, calls } = makeTool({ agentSessionKey: "agent:main:main" });
      await expect(tool.execute("c1", { action: "delete-self" })).rejects.toThrow(
        /only valid from inside a cron job run/,
      );
      expect(calls).toHaveLength(0);
    });
  });
});
