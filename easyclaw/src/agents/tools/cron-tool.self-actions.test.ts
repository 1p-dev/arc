import { describe, expect, it, vi } from "vitest";
import { createCronTool } from "./cron-tool.js";

type GatewayCall = { method: string; params: unknown };

function makeTool(params: {
  agentSessionKey?: string;
  compareWatchState?: ReturnType<typeof vi.fn>;
}) {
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
      expect(calls).toEqual([
        { method: "cron.update", params: { id: "job-xyz", patch: { enabled: false } } },
      ]);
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
      const compareWatchState = vi
        .fn()
        .mockResolvedValue({ changed: true, firstObservation: true, currentHash: "h" });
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
});
