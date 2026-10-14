import { describe, expect, it, vi } from "vitest";
import type { PlayerOnePluginApi } from "../../plugins/types.js";

/**
 * local-ai #3. A scheduled, read-only status flow declared `job_list` and
 * `job_status` and got `runtime tool not available: job_list` on its first
 * call: the Flowdown runtime exposed only the three operator and channel
 * tools. The read-only job tools now answer as the agent tools of the same
 * names do, and an unknown name says what is available.
 */
const tools = vi.hoisted(() => ({
  listCalls: [] as unknown[],
  statusCalls: [] as unknown[],
  workerCalls: [] as unknown[],
}));

vi.mock("../../flowdown/store/runs.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../flowdown/store/runs.js")>()),
  getRun: (id: string) => (id === "run-1" ? { id, flowName: "job-guard", triggeredBy: { kind: "schedule" } } : null),
  appendRuntimeEvent: vi.fn(),
}));
vi.mock("../../agents/tools/jobs/job-list.js", () => ({
  createJobListTool: () => ({
    name: "job_list",
    execute: async (_id: string, params: Record<string, unknown>) => {
      tools.listCalls.push(params);
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              jobs: [{ id: "job-1", title: "Nightly", status: "active" }],
              counts: { active: 1 },
            }),
          },
        ],
      };
    },
  }),
}));
vi.mock("../../agents/tools/jobs/workers.js", () => ({
  createWorkerListTool: () => ({
    name: "worker_list",
    execute: async (_id: string, params: Record<string, unknown>) => {
      tools.workerCalls.push(params);
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              status: "ok",
              counts: { total: 1, active: 1, staleSuspect: 0, terminal: 0 },
              workers: [{ key: "w-1" }],
            }),
          },
        ],
      };
    },
  }),
}));
vi.mock("../../agents/tools/jobs/job-status.js", () => ({
  createJobStatusTool: () => ({
    name: "job_status",
    execute: async (_id: string, params: Record<string, unknown>) => {
      tools.statusCalls.push(params);
      const jobId = params.jobId as string;
      return {
        content: [
          {
            type: "text",
            text:
              jobId === "job-1"
                ? JSON.stringify({ job: { id: "job-1", status: "active" }, attention: { flags: [] } })
                : JSON.stringify({ error: "not_found", message: `Job ${jobId} not found.` }),
          },
        ],
      };
    },
  }),
}));

const { createFlowRuntimeHandlers } = await import("./flowRuntimeGateway.js");

function handlers() {
  const api = { logger: { warn: vi.fn(), info: vi.fn() }, runtime: {} } as unknown as PlayerOnePluginApi;
  return createFlowRuntimeHandlers(api);
}

const RUN = { runId: "run-1", __grantValidated: true };

describe("the Flowdown runtime's read-only job tools", () => {
  it("lists job_list and job_status among the runtime tools", async () => {
    const listed = (await handlers().get("flow.runtime.tools.list")!({})) as { tools: Array<{ name: string }> };
    expect(listed.tools.map((tool) => tool.name)).toEqual(
      expect.arrayContaining([
        "channel_send",
        "operator_notify",
        "operator_ask",
        "job_list",
        "job_status",
        "worker_list",
      ]),
    );
    const doctor = (await handlers().get("flow.runtime.doctor")!({})) as { tools: string[] };
    expect(doctor.tools).toContain("job_list");
  });

  it("answers job_list with the agent tool's own board, as an object", async () => {
    const answer = await handlers().get("flow.runtime.tools.call")!({
      ...RUN,
      name: "job_list",
      input: { status: "active", limit: 5 },
    });
    expect(answer).toEqual({
      tool: "job_list",
      jobs: [{ id: "job-1", title: "Nightly", status: "active" }],
      counts: { active: 1 },
    });
    expect(tools.listCalls).toEqual([{ status: "active", limit: 5 }]);
  });

  it("answers job_status for a job, and passes the tool's own not_found through", async () => {
    const found = await handlers().get("flow.runtime.tools.call")!({
      ...RUN,
      name: "job_status",
      input: { jobId: "job-1" },
    });
    expect(found).toMatchObject({ tool: "job_status", job: { id: "job-1", status: "active" } });
    const missing = await handlers().get("flow.runtime.tools.call")!({
      ...RUN,
      name: "job_status",
      input: { jobId: "job-9" },
    });
    expect(missing).toMatchObject({ tool: "job_status", error: "not_found" });
  });

  it("answers worker_list from the ledger and drops onlyMine, which a flow cannot mean", async () => {
    const answer = await handlers().get("flow.runtime.tools.call")!({
      ...RUN,
      name: "worker_list",
      input: { jobId: "job-1", onlyMine: true, includeTerminal: false },
    });
    expect(answer).toMatchObject({ tool: "worker_list", status: "ok", counts: { active: 1 } });
    expect(tools.workerCalls).toEqual([{ jobId: "job-1", includeTerminal: false }]);
  });

  it("probes the contract without reading, and reads one job live", async () => {
    const dry = (await handlers().get("flow.runtime.tools.probe")!({ ...RUN, name: "job_list" })) as {
      status: string;
      requestShape: unknown;
    };
    expect(dry.status).toBe("dry_run");
    expect(dry.requestShape).toMatchObject({ type: "object" });
    const before = tools.listCalls.length;
    const live = (await handlers().get("flow.runtime.tools.probe")!({ ...RUN, name: "job_list", live: true })) as {
      status: string;
    };
    expect(live.status).toBe("live_probe_read");
    expect(tools.listCalls.slice(before)).toEqual([{ limit: 1 }]);
  });

  it("names the tools it has when asked for one it has not", async () => {
    await expect(handlers().get("flow.runtime.tools.call")!({ ...RUN, name: "task_claim", input: {} })).rejects.toThrow(
      /runtime tool not available: task_claim\. The Flowdown runtime exposes: .*job_status, worker_list/,
    );
    // A name that is on Object.prototype is not a tool either.
    await expect(handlers().get("flow.runtime.tools.describe")!({ name: "constructor" })).rejects.toThrow(
      /runtime tool not available: constructor/,
    );
  });
});
