import { describe, expect, it, vi } from "vitest";

const { setSessionProjectIdMock } = vi.hoisted(() => ({
  setSessionProjectIdMock: vi.fn(),
}));

// The module imports the projects store directly since THE FLIP (chunk 23);
// a seam-specifier mock would be inert against it.
vi.mock("../../projects/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../projects/store.js")>()),
  setSessionProjectId: setSessionProjectIdMock,
}));

import { openFlowRuntimeAgentSession } from "./flowRuntimeAgentSession.js";

/**
 * #530. A flow run is accepted for one execution Project, but each agent call
 * opens a brand new session. Until that session is bound, every resolver that
 * re-derives a Project from the session key reads the Default Project, because
 * the store answers Default for an unassigned session rather than saying it has
 * no assignment. The vault exec grant check and the Workspace connected-exec
 * caller both re-derive that way, so a run could not use items shared to its
 * own Project.
 *
 * These are structural: they pin that whatever key this function returns is the
 * key it bound, so a future mint site that forgot the binding fails here rather
 * than falling open in production.
 */
describe("openFlowRuntimeAgentSession", () => {
  const run = { id: "run_1", projectId: "proj_flow" };

  it("binds the session it returns to the run's execution Project", () => {
    const setSessionProjectId = vi.fn();

    const sessionKey = openFlowRuntimeAgentSession({
      run,
      agentId: "main",
      callId: "call_1",
      deps: { setSessionProjectId },
    });

    expect(setSessionProjectId).toHaveBeenCalledTimes(1);
    const [boundKey, boundProject] = setSessionProjectId.mock.calls[0]!;
    expect(boundKey).toBe(sessionKey);
    expect(boundProject).toBe(run.projectId);
  });

  it("mints a distinct session per call and binds each one", () => {
    const setSessionProjectId = vi.fn();
    const deps = { setSessionProjectId };

    const first = openFlowRuntimeAgentSession({ run, agentId: "main", callId: "call_1", deps });
    const second = openFlowRuntimeAgentSession({ run, agentId: "main", callId: "call_2", deps });

    expect(second).not.toBe(first);
    expect(setSessionProjectId.mock.calls.map(([key]) => key)).toEqual([first, second]);
  });

  it("still returns a usable session when the Project cannot be assigned", () => {
    // The regression this guards: a Project deleted after the flow was accepted
    // made the assignment throw project_not_found out of the first agent call,
    // turning a stale Project into a failed run. Binding is an improvement to
    // how the run is judged, never a precondition for running.
    const setSessionProjectId = vi.fn(() => {
      throw new Error("project_not_found");
    });
    const onUnbound = vi.fn();

    const sessionKey = openFlowRuntimeAgentSession({
      run,
      agentId: "main",
      callId: "call_1",
      deps: { setSessionProjectId, onUnbound },
    });

    expect(sessionKey).toContain("flow-runtime");
    expect(onUnbound).toHaveBeenCalledTimes(1);
    expect(onUnbound.mock.calls[0]![0]).toMatchObject({
      sessionKey,
      projectId: run.projectId,
      reason: "project_not_found",
    });
  });

  it("writes nothing when the run carries no execution Project", () => {
    // Legacy builds have no sealed Project. Writing one here would invent an
    // authority the run was never accepted for; leaving it unbound keeps the
    // old resolver behaviour those runs already had.
    const setSessionProjectId = vi.fn();

    openFlowRuntimeAgentSession({
      run: { id: "run_legacy" },
      agentId: "main",
      callId: "call_1",
      deps: { setSessionProjectId },
    });

    expect(setSessionProjectId).not.toHaveBeenCalled();
  });

  it("defaults to the real project store when no dependency is injected", () => {
    // The injected-dependency tests above would still pass if the production
    // path were wired to nothing at all.
    setSessionProjectIdMock.mockClear();

    const sessionKey = openFlowRuntimeAgentSession({ run, agentId: "main", callId: "call_real" });

    expect(setSessionProjectIdMock).toHaveBeenCalledWith(sessionKey, run.projectId);
  });
});
