/**
 * Downloaded third-party apps (where `appIsThisInstallations` returns false)
 * are outside callers: a flow run they start via `flow.runs.start` is stamped
 * `starterOrigin: "api"` and restricted on `askAgent` and `callAgent` even when
 * the build was made by the operator.
 */

import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./installation.js", () => ({
  appIsThisInstallations: () => false,
}));

const { flowRunStarterOrigin, gatewayRuntimeParams } =
  await import("../../gateway/player-one-registrations/flowRuntimeGateway.js");
const { closeOrchestrationDb, setOrchestrationDbPathForTests } =
  await import("../../player-one-db/orchestration-store.js");
const { DEFAULT_PROJECT_ID } = await import("../../projects/types.js");
const { createFlowRuntimeGrant, validateFlowRuntimeGrant } = await import("../../flowdown/runtime/grants.js");
const { createRun } = await import("../../flowdown/store/runs.js");
const { readFlowRunMakerOrigin } = await import("../../flowdown/builds/maker-origin.js");
const { createFlowBuild } = await import("../../flowdown/builds/registry.js");

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(realpathSync(tmpdir()), "player-one-downloaded-app-flow-"));
  setOrchestrationDbPathForTests(join(dir, "orchestration.db"));
});

afterEach(() => {
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  rmSync(dir, { recursive: true, force: true });
});

const DOWNLOADED_APP_CLIENT = {
  internal: {
    app: {
      source: "arc" as const,
      name: "third-party-app",
      credential: `appcred_${"2".repeat(32)}`, // secret-scan-ok -- a test mark, not a value
      mintedByOwner: true as const,
    },
  },
};

describe("downloaded third-party app starting an operator-built flow", () => {
  it("stamps starterOrigin api and restricts askAgent and callAgent to declared agents", () => {
    const build = createFlowBuild({
      workspaceId: "ws-downloaded",
      flowName: "owner-flow",
      flowPath: join(dir, "owner-flow", "FLOW.md"),
      artifact: { command: "node", args: ["flow.mjs"] },
      makerOrigin: "operator",
    });

    const params = gatewayRuntimeParams(
      { workspaceId: "ws-downloaded", flowName: "owner-flow" },
      DOWNLOADED_APP_CLIENT as never,
    );
    expect(params.__startedByApp).toBe(true);
    const starterOrigin = flowRunStarterOrigin(params);
    expect(starterOrigin).toBe("api");

    const run = createRun({
      flowName: "owner-flow",
      flowPath: join(dir, "owner-flow", "FLOW.md"),
      inputs: {},
      triggeredBy: { kind: "manual", ref: "flow.runs.start" },
      agentId: "main",
      sessionId: "flow-session-downloaded",
      workspaceId: "ws-downloaded",
      projectId: DEFAULT_PROJECT_ID,
      buildId: build.id,
      starterOrigin,
    });
    expect(readFlowRunMakerOrigin(run.id)).toBe("api");

    const grant = createFlowRuntimeGrant(run, { runtimeAgents: ["declared-agent"] });
    expect(grant.enforceAskAgentGrant).toBe(true);

    expect(
      validateFlowRuntimeGrant({
        grantId: grant.id,
        method: "flow.runtime.askAgent",
        payload: { runId: run.id, agent: "main", prompt: "hi" },
      }),
    ).toMatchObject({ ok: false, status: 403 });
    expect(
      validateFlowRuntimeGrant({
        grantId: grant.id,
        method: "flow.runtime.callAgent",
        payload: { runId: run.id, agentId: "main", prompt: "hi" },
      }),
    ).toMatchObject({ ok: false, status: 403 });

    expect(
      validateFlowRuntimeGrant({
        grantId: grant.id,
        method: "flow.runtime.askAgent",
        payload: { runId: run.id, agent: "declared-agent", prompt: "hi" },
      }).ok,
    ).toBe(true);
    expect(
      validateFlowRuntimeGrant({
        grantId: grant.id,
        method: "flow.runtime.callAgent",
        payload: { runId: run.id, agentId: "declared-agent", prompt: "hi" },
      }).ok,
    ).toBe(true);
    expect(
      validateFlowRuntimeGrant({
        grantId: grant.id,
        method: "flow.runtime.callAgent",
        payload: { runId: run.id, agentId: "passthrough", prompt: "hi" },
      }).ok,
    ).toBe(true);
  });
});
