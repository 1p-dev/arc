/**
 * A flow's healing subagent is the flow's own message, as its steps are (`flowRunInputProvenance`), so nobody watches
 * its turn: it reads as unattended (Use in Arc step 7, T-1206), and an account switched off for unattended work does not
 * serve it.
 */
import { describe, expect, it, vi } from "vitest";
import { turnUseContext } from "../../sessions/turn-use-context.js";

const seen = vi.hoisted(() => ({ requests: [] as Array<Record<string, unknown>> }));

vi.mock("../store/runs.js", () => ({
  getRun: (id: string) => ({ id, flowName: "nightly-digest", status: "failed" }),
  listEvents: () => [],
  appendRuntimeEvent: () => ({ id: "event-1" }),
  newId: () => "id-1",
}));
vi.mock("../builds/registry.js", () => ({ getFlowBuild: () => null }));
vi.mock("./local-bridge.js", () => ({ takeCallerInputRefusal: () => undefined }));
vi.mock("../../player-one-db/orchestration-store.js", () => ({
  getOrchestrationDb: () => {
    throw new Error("no store in this test");
  },
}));
vi.mock("./healing-host.js", () => ({
  getFlowRuntimeHealingFallbackBackend: () => undefined,
  getFlowRuntimeHealingHost: () => ({
    createSubagentBackend: () => ({
      kind: "plugin-runtime",
      run: async (request: Record<string, unknown>) => {
        seen.requests.push(request);
        return { runId: "healing-run-1" };
      },
      waitForRun: () => new Promise(() => {}),
      getSessionMessages: async () => ({ messages: [] }),
      close: async () => {},
    }),
    notifyOperator: async () => {},
    warn: () => {},
  }),
}));

const { requestFlowRunHealing } = await import("./healing.js");

describe("a flow's healing subagent", () => {
  it("carries the flow's provenance, so its turn reads as unattended", async () => {
    await requestFlowRunHealing({ runId: "run-7", reason: "artifact_failed", error: "boom" });
    expect(seen.requests).toHaveLength(1);
    const provenance = seen.requests[0]?.inputProvenance as { kind?: string; flow?: { runId?: string } } | undefined;
    expect(provenance).toMatchObject({ kind: "internal_system", flow: { runId: "run-7" } });
    // No maker on record here: no operator origin is stated for it.
    expect(provenance).not.toHaveProperty("origin");
    expect(
      turnUseContext({ passedOn: true }, { inputProvenance: provenance as { kind: "internal_system" } }).unattended,
    ).toBe(true);
  });
});
