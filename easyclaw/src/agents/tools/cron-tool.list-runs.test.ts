import { beforeEach, describe, expect, it, vi } from "vitest";
import { createCronTool } from "./cron-tool.js";

// Uses the tool's dependency-injection seam (createCronTool(opts, { callGatewayTool }))
// rather than module-mocking gateway/call.js, so the list/runs filter pass-through
// is exercised directly and portably (the path-based gateway mock does not bind on
// every platform). See cron-tool.flat-params.test.ts for the same DI approach.

const callGatewayToolMock = vi.fn();

function readCall(index = 0): { method?: string; params?: Record<string, unknown> } {
  const call = callGatewayToolMock.mock.calls[index];
  return { method: call?.[0] as string | undefined, params: call?.[2] as Record<string, unknown> };
}

function runAction(args: Record<string, unknown>) {
  const tool = createCronTool(undefined, { callGatewayTool: callGatewayToolMock });
  return tool.execute("call", args);
}

describe("cron tool list/runs filtering", () => {
  beforeEach(() => {
    callGatewayToolMock.mockClear();
    callGatewayToolMock.mockResolvedValue({ ok: true });
  });

  it("forwards list filters and pagination to cron.list", async () => {
    await runAction({
      action: "list",
      includeDisabled: true,
      limit: 25,
      offset: 50,
      query: "briefing",
      enabled: "enabled",
      sortBy: "name",
      sortDir: "asc",
    });

    const call = readCall();
    expect(call.method).toBe("cron.list");
    expect(call.params).toEqual({
      includeDisabled: true,
      limit: 25,
      offset: 50,
      query: "briefing",
      enabled: "enabled",
      sortBy: "name",
      sortDir: "asc",
    });
  });

  it("omits unset list filters and defaults includeDisabled to false", async () => {
    await runAction({ action: "list" });

    const call = readCall();
    expect(call.method).toBe("cron.list");
    expect(call.params).toEqual({ includeDisabled: false });
  });

  it("drops invalid list enum values rather than forwarding them", async () => {
    await runAction({ action: "list", enabled: "bogus", sortBy: "nope", sortDir: "sideways" });

    expect(readCall().params).toEqual({ includeDisabled: false });
  });

  it("floors non-integer limit/offset before forwarding", async () => {
    await runAction({ action: "list", limit: 10.9, offset: 4.2 });

    expect(readCall().params).toEqual({ includeDisabled: false, limit: 10, offset: 4 });
  });

  it("reads all-jobs run history when no jobId is given", async () => {
    await runAction({ action: "runs" });

    const call = readCall();
    expect(call.method).toBe("cron.runs");
    expect(call.params).toEqual({});
  });

  it("keeps a single-job run history when jobId is given", async () => {
    await runAction({ action: "runs", jobId: "job-1" });

    expect(readCall().params).toEqual({ id: "job-1" });
  });

  it("forwards scope and run-history filters to cron.runs", async () => {
    await runAction({
      action: "runs",
      scope: "all",
      limit: 10,
      offset: 5,
      query: "failed",
      sortDir: "asc",
      status: "error",
      deliveryStatus: "not-delivered",
    });

    const call = readCall();
    expect(call.method).toBe("cron.runs");
    expect(call.params).toEqual({
      scope: "all",
      limit: 10,
      offset: 5,
      query: "failed",
      sortDir: "asc",
      status: "error",
      deliveryStatus: "not-delivered",
    });
  });

  it("forwards status/delivery-status arrays and drops invalid entries", async () => {
    await runAction({
      action: "runs",
      jobId: "job-9",
      statuses: ["ok", "bogus", "error"],
      deliveryStatuses: ["delivered", "nope"],
    });

    expect(readCall().params).toEqual({
      id: "job-9",
      statuses: ["ok", "error"],
      deliveryStatuses: ["delivered"],
    });
  });

  it('requires jobId when runs scope is "job"', async () => {
    await expect(runAction({ action: "runs", scope: "job" })).rejects.toThrow(
      'jobId required when scope is "job"',
    );
    expect(callGatewayToolMock).not.toHaveBeenCalled();
  });
});
