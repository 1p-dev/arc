/**
 * Round 2 of PR #208 (T-inside-rule), items 11 and 12.
 *
 * - 11: a run is judged by its build's maker, capped by who started it. A run an Arc app starts is `api` whatever
 *   build it names, and so is a child run of it; the start refuses a build named together with a caller's own
 *   artifact, which would run the caller's code under the build's maker.
 * - 12: a build records the operator's maker only from a turn positively inside (`turnIsInside`): a system entry whose
 *   origin only its chat's door gave, and a turn whose records would not read, record none, on a build and on a patch.
 *
 * The real orchestration store over a temporary file.
 */

import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  flowRunStarterOrigin,
  gatewayRuntimeParams,
} from "../../gateway/player-one-registrations/flowRuntimeGateway.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../player-one-db/orchestration-store.js";
import { DEFAULT_PROJECT_ID } from "../../projects/types.js";
import type { MessageOrigin } from "../../sessions/message-origin.js";
import { createRun } from "../store/runs.js";
import {
  cappedRunMakerOrigin,
  flowBuildMakerOriginOfTurn,
  patchedFlowMakerOrigin,
  readFlowRunMakerOrigin,
} from "./maker-origin.js";
import { createFlowBuild } from "./registry.js";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(realpathSync(tmpdir()), "player-one-flow-starter-"));
  setOrchestrationDbPathForTests(join(dir, "orchestration.db"));
});

afterEach(() => {
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  rmSync(dir, { recursive: true, force: true });
});

function operatorBuild() {
  return createFlowBuild({
    workspaceId: "ws-starter",
    flowName: "deploy-notes",
    flowPath: join(dir, "deploy-notes", "FLOW.md"),
    artifact: { command: "node", args: ["flow.mjs"] },
    makerOrigin: "operator",
  } as Parameters<typeof createFlowBuild>[0]);
}

function runOf(buildId: string, starterOrigin?: MessageOrigin | null, parentRunId?: string) {
  return createRun({
    flowName: "deploy-notes",
    flowPath: join(dir, "deploy-notes", "FLOW.md"),
    inputs: {},
    triggeredBy: { kind: "manual", ref: "flow.runs.start" },
    agentId: "main",
    sessionId: `flow-session-${Math.random().toString(36).slice(2)}`,
    workspaceId: "ws-starter",
    projectId: DEFAULT_PROJECT_ID,
    buildId,
    ...(starterOrigin !== undefined ? { starterOrigin } : {}),
    ...(parentRunId ? { parentRunId } : {}),
  });
}

const APP_CLIENT = {
  internal: {
    app: {
      source: "arc" as const,
      name: "arc-live",
      credential: `appcred_${"0".repeat(32)}`,
      mintedByOwner: true as const,
    },
  },
};

const { createFlowRuntimeGrant, validateFlowRuntimeGrant } = await import("../runtime/grants.js");

describe("item 11: who started a run caps its build's maker", () => {
  // An app on this installation is the operator (Frank, 24 Nov 2026, 23:02): its run keeps the build's maker, as the
  // operator's own connection's does. Only an app whose turns are outside (`appTurnIsOutside`, none today) is capped.
  it("a run this installation's app starts of an operator-built flow keeps the operator's maker", () => {
    const params = gatewayRuntimeParams({ workspaceId: "ws-starter", flowName: "deploy-notes" }, APP_CLIENT as never);
    expect(params.__startedByApp).toBeUndefined();
    expect(flowRunStarterOrigin(params)).toBeNull();
    const run = runOf(operatorBuild().id, flowRunStarterOrigin(params));
    expect(readFlowRunMakerOrigin(run.id)).toBe("operator");
  });

  it("a run the runtime marks as an outside app's is api, never the operator's", () => {
    expect(flowRunStarterOrigin({ __startedByApp: true })).toBe("api");
    expect(readFlowRunMakerOrigin(runOf(operatorBuild().id, "api").id)).toBe("api");
  });

  it("a child run of an app's run keeps the cap", () => {
    const build = operatorBuild();
    const parent = runOf(build.id, "api");
    const child = runOf(build.id, flowRunStarterOrigin({ parentRunId: parent.id }), parent.id);
    expect(readFlowRunMakerOrigin(child.id)).toBe("api");
  });

  it("a caller cannot state the app marker away, nor state one it is not", () => {
    expect(gatewayRuntimeParams({ __startedByApp: true }, null).__startedByApp).toBeUndefined();
    expect(gatewayRuntimeParams({ __startedByApp: true }, APP_CLIENT as never).__startedByApp).toBeUndefined();
  });

  it("control: a run the operator's own connection starts keeps the build's maker", () => {
    const params = gatewayRuntimeParams({ workspaceId: "ws-starter" }, { connect: {} } as never);
    expect(flowRunStarterOrigin(params)).toBeNull();
    expect(readFlowRunMakerOrigin(runOf(operatorBuild().id, flowRunStarterOrigin(params)).id)).toBe("operator");
  });

  it("enforces flow.runtime.askAgent grant when starterOrigin is api (or inherited by a child) while keeping operator runs open", () => {
    const build = operatorBuild();
    const apiRun = runOf(build.id, "api");
    const apiGrant = createFlowRuntimeGrant({ ...apiRun, agentId: "support" });
    expect(apiGrant.enforceAskAgentGrant).toBe(true);
    expect(
      validateFlowRuntimeGrant({
        grantId: apiGrant.id,
        method: "flow.runtime.askAgent",
        payload: { runId: apiRun.id, agent: "main", prompt: "hi" },
      }),
    ).toMatchObject({ ok: false, status: 403 });

    const childRun = runOf(build.id, flowRunStarterOrigin({ parentRunId: apiRun.id }), apiRun.id);
    const childGrant = createFlowRuntimeGrant({ ...childRun, agentId: "support" });
    expect(childGrant.enforceAskAgentGrant).toBe(true);
    expect(
      validateFlowRuntimeGrant({
        grantId: childGrant.id,
        method: "flow.runtime.askAgent",
        payload: { runId: childRun.id, agent: "main", prompt: "hi" },
      }),
    ).toMatchObject({ ok: false, status: 403 });

    const ownerRun = runOf(build.id, null);
    const ownerGrant = createFlowRuntimeGrant({ ...ownerRun, agentId: "support" });
    expect(ownerGrant.enforceAskAgentGrant).toBe(false);
    expect(
      validateFlowRuntimeGrant({
        grantId: ownerGrant.id,
        method: "flow.runtime.askAgent",
        payload: { runId: ownerRun.id, agent: "main", prompt: "hi" },
      }).ok,
    ).toBe(true);
  });

  it("the cap is the more outside of the two, and never widens a build with no maker", () => {
    expect(cappedRunMakerOrigin("operator", "api")).toBe("api");
    expect(cappedRunMakerOrigin("contact", "api")).toBe("contact");
    expect(cappedRunMakerOrigin(undefined, "api")).toBeUndefined();
    expect(cappedRunMakerOrigin("operator", undefined)).toBe("operator");
  });
});

describe("item 12: only a turn positively inside records the operator as a flow's maker", () => {
  it("a door-only or unreadable operator turn records none", () => {
    expect(flowBuildMakerOriginOfTurn({ origin: "operator", passedOn: false, doorDefault: true })).toBeNull();
    expect(flowBuildMakerOriginOfTurn({ origin: "operator", passedOn: false, unreadable: true })).toBeNull();
    expect(flowBuildMakerOriginOfTurn({ origin: "operator", passedOn: false })).toBe("operator");
    expect(flowBuildMakerOriginOfTurn({ origin: "contact", passedOn: true })).toBe("contact");
  });

  it("a patch from a door-only operator turn does not keep an operator build inside", () => {
    expect(
      patchedFlowMakerOrigin(
        "operator",
        flowBuildMakerOriginOfTurn({ origin: "operator", passedOn: false, doorDefault: true }),
      ),
    ).toBeNull();
    expect(
      patchedFlowMakerOrigin("operator", flowBuildMakerOriginOfTurn({ origin: "operator", passedOn: false })),
    ).toBe("operator");
  });
});
