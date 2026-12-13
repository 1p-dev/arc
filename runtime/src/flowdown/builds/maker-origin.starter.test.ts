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
import type { FlowRunTrigger } from "../lib/types.js";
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

function buildWithMaker(makerOrigin: MessageOrigin | null, flowName = "deploy-notes") {
  return createFlowBuild({
    workspaceId: "ws-starter",
    flowName,
    flowPath: join(dir, flowName, "FLOW.md"),
    artifact: { command: "node", args: ["flow.mjs"] },
    ...(makerOrigin !== null ? { makerOrigin } : {}),
  } as Parameters<typeof createFlowBuild>[0]);
}

function operatorBuild(flowName = "deploy-notes") {
  return buildWithMaker("operator", flowName);
}

function runOf(
  buildId: string,
  starterOrigin?: MessageOrigin | null,
  parentRunId?: string,
  overrides: {
    agentId?: string;
    triggeredBy?: { kind: "manual" | "webhook" | "trigger" | "poller" | "event" | "ask_flow"; ref: string };
    inputs?: Record<string, unknown>;
  } = {},
) {
  return createRun({
    flowName: "deploy-notes",
    flowPath: join(dir, "deploy-notes", "FLOW.md"),
    inputs: overrides.inputs ?? {},
    triggeredBy: (overrides.triggeredBy ?? { kind: "manual", ref: "flow.runs.start" }) as FlowRunTrigger,
    agentId: overrides.agentId ?? "main",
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

const PROJECT_APP_CLIENT = {
  internal: {
    app: {
      source: "project" as const,
      name: "project-dashboard",
      projectId: "proj-1",
      credential: `appcred_${"1".repeat(32)}`,
      mintedByOwner: true as const,
    },
  },
};

const OWNER_API_KEY_CLIENT = {
  internal: {
    apiKeyCaller: {
      keyId: "ak_owner",
      scopes: ["mcp.chat", "mcp.owner"],
    },
  },
};

const NON_OWNER_API_KEY_CLIENT = {
  internal: {
    apiKeyCaller: {
      keyId: "ak_outside",
      scopes: ["mcp.chat"],
    },
  },
};

const { createFlowRuntimeGrant, validateFlowRuntimeGrant } = await import("../runtime/grants.js");

describe("item 11: who started a run caps its build's maker", () => {
  // An app on this installation is the operator (Frank, 24 Nov 2026, 23:02): its run keeps the build's maker, as the
  // operator's own connection's does. Only an app whose turns are outside (`appTurnIsOutside`, none today) is capped.
  it("a run this installation's Arc or project app starts of an operator-built flow is not stamped api and stays unrestricted", () => {
    const build = operatorBuild();
    for (const [label, client] of [
      ["arc app", APP_CLIENT],
      ["project app", PROJECT_APP_CLIENT],
    ] as const) {
      const params = gatewayRuntimeParams({ workspaceId: "ws-starter", flowName: "deploy-notes" }, client as never);
      expect(params.__startedByApp, label).toBeUndefined();
      expect(params.__starterOrigin, label).toBeUndefined();
      expect(flowRunStarterOrigin(params), label).toBeNull();
      const run = runOf(build.id, flowRunStarterOrigin(params), undefined, { agentId: "main" });
      expect(readFlowRunMakerOrigin(run.id), label).toBe("operator");
      const grant = createFlowRuntimeGrant(run);
      expect(grant.enforceAskAgentGrant, label).toBe(false);
      expect(
        validateFlowRuntimeGrant({
          grantId: grant.id,
          method: "flow.runtime.askAgent",
          payload: { runId: run.id, agent: "main", prompt: "hi" },
        }).ok,
        label,
      ).toBe(true);
      expect(
        validateFlowRuntimeGrant({
          grantId: grant.id,
          method: "flow.runtime.callAgent",
          payload: { runId: run.id, agentId: "main", prompt: "hi" },
        }).ok,
        label,
      ).toBe(true);
    }
  });

  it("an API key carrying mcp.owner stays unrestricted while a key without it is stamped api and restricted", () => {
    const build = operatorBuild();

    const ownerKeyParams = gatewayRuntimeParams(
      { workspaceId: "ws-starter", flowName: "deploy-notes" },
      OWNER_API_KEY_CLIENT as never,
    );
    expect(ownerKeyParams.__starterOrigin).toBeUndefined();
    expect(flowRunStarterOrigin(ownerKeyParams)).toBeNull();
    const ownerKeyRun = runOf(build.id, flowRunStarterOrigin(ownerKeyParams), undefined, { agentId: "main" });
    expect(readFlowRunMakerOrigin(ownerKeyRun.id)).toBe("operator");
    const ownerKeyGrant = createFlowRuntimeGrant(ownerKeyRun);
    expect(ownerKeyGrant.enforceAskAgentGrant).toBe(false);
    expect(
      validateFlowRuntimeGrant({
        grantId: ownerKeyGrant.id,
        method: "flow.runtime.askAgent",
        payload: { runId: ownerKeyRun.id, agent: "main", prompt: "hi" },
      }).ok,
    ).toBe(true);
    expect(
      validateFlowRuntimeGrant({
        grantId: ownerKeyGrant.id,
        method: "flow.runtime.callAgent",
        payload: { runId: ownerKeyRun.id, agentId: "main", prompt: "hi" },
      }).ok,
    ).toBe(true);

    const nonOwnerKeyParams = gatewayRuntimeParams(
      { workspaceId: "ws-starter", flowName: "deploy-notes" },
      NON_OWNER_API_KEY_CLIENT as never,
    );
    expect(nonOwnerKeyParams.__starterOrigin).toBe("api");
    expect(flowRunStarterOrigin(nonOwnerKeyParams)).toBe("api");
    const nonOwnerKeyRun = runOf(build.id, flowRunStarterOrigin(nonOwnerKeyParams), undefined, { agentId: "main" });
    expect(readFlowRunMakerOrigin(nonOwnerKeyRun.id)).toBe("api");
    const nonOwnerKeyGrant = createFlowRuntimeGrant(nonOwnerKeyRun, { runtimeAgents: ["reviewer"] });
    expect(nonOwnerKeyGrant.enforceAskAgentGrant).toBe(true);
    expect(
      validateFlowRuntimeGrant({
        grantId: nonOwnerKeyGrant.id,
        method: "flow.runtime.askAgent",
        payload: { runId: nonOwnerKeyRun.id, agent: "main", prompt: "hi" },
      }),
    ).toMatchObject({ ok: false, status: 403 });
    expect(
      validateFlowRuntimeGrant({
        grantId: nonOwnerKeyGrant.id,
        method: "flow.runtime.callAgent",
        payload: { runId: nonOwnerKeyRun.id, agentId: "main", prompt: "hi" },
      }),
    ).toMatchObject({ ok: false, status: 403 });
    expect(
      validateFlowRuntimeGrant({
        grantId: nonOwnerKeyGrant.id,
        method: "flow.runtime.callAgent",
        payload: { runId: nonOwnerKeyRun.id, agentId: "reviewer", prompt: "hi" },
      }).ok,
    ).toBe(true);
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

  it("keeps owner-made flows unrestricted on flow.runtime.askAgent regardless of trigger (webhook, channel, poller, cron, API)", () => {
    const build = operatorBuild();
    for (const trigger of [
      { triggeredBy: { kind: "webhook" as const, ref: "wh_1" } },
      { triggeredBy: { kind: "trigger" as const, ref: "sub_chan" }, inputs: { trigger: { type: "channel.message" } } },
      { triggeredBy: { kind: "poller" as const, ref: "poll_1" } },
      { triggeredBy: { kind: "manual" as const, ref: "flow.runs.start" } },
    ]) {
      const ownerRun = runOf(build.id, null, undefined, { agentId: "support", ...trigger });
      const ownerGrant = createFlowRuntimeGrant(ownerRun, { limits: { maxAgentCalls: 1, maxPromptChars: 5 } });
      expect(ownerGrant.enforceAskAgentGrant, trigger.triggeredBy.kind).toBe(false);
      expect(
        validateFlowRuntimeGrant({
          grantId: ownerGrant.id,
          method: "flow.runtime.askAgent",
          payload: { runId: ownerRun.id, agent: "main", prompt: "longer prompt for owner" },
        }).ok,
        trigger.triggeredBy.kind,
      ).toBe(true);
    }
  });

  it("restricts outside-made and unknown-maker flows on flow.runtime.askAgent to declared runtimeAgents only (no default main, no implicit run agent)", () => {
    const outsideBuild = buildWithMaker("contact", "outside-flow");
    const outsideRun = runOf(outsideBuild.id, null, undefined, { agentId: "main" });
    const outsideGrant = createFlowRuntimeGrant(outsideRun, {
      runtimeAgents: ["reviewer"],
      limits: { maxAgentCalls: 1, maxPromptChars: 12 },
    });
    expect(outsideGrant.enforceAskAgentGrant).toBe(true);
    // No default "main" and no implicit run agent (even when run.agentId is "main"):
    expect(
      validateFlowRuntimeGrant({
        grantId: outsideGrant.id,
        method: "flow.runtime.askAgent",
        payload: { runId: outsideRun.id, agent: "main", prompt: "hi" },
      }),
    ).toMatchObject({
      ok: false,
      status: 403,
      refusal: { runId: outsideRun.id, method: "flow.runtime.askAgent", agentId: "main" },
    });
    // Declared agent passes and honours prompt size and call limits:
    expect(
      validateFlowRuntimeGrant({
        grantId: outsideGrant.id,
        method: "flow.runtime.askAgent",
        payload: { runId: outsideRun.id, agent: "reviewer", prompt: "x".repeat(13) },
      }),
    ).toMatchObject({ ok: false, status: 413 });
    expect(
      validateFlowRuntimeGrant({
        grantId: outsideGrant.id,
        method: "flow.runtime.askAgent",
        payload: { runId: outsideRun.id, agent: "reviewer", prompt: "x".repeat(12) },
      }).ok,
    ).toBe(true);
    expect(
      validateFlowRuntimeGrant({
        grantId: outsideGrant.id,
        method: "flow.runtime.askAgent",
        payload: { runId: outsideRun.id, agent: "reviewer", prompt: "second" },
      }),
    ).toMatchObject({ ok: false, status: 429 });

    // Implicit run agent ("support") is also refused when not declared under ## Requires:
    const outsideSupportRun = runOf(outsideBuild.id, null, undefined, { agentId: "support" });
    const outsideSupportGrant = createFlowRuntimeGrant(outsideSupportRun);
    expect(outsideSupportGrant.enforceAskAgentGrant).toBe(true);
    expect(
      validateFlowRuntimeGrant({
        grantId: outsideSupportGrant.id,
        method: "flow.runtime.askAgent",
        payload: { runId: outsideSupportRun.id, agent: "support", prompt: "hi" },
      }),
    ).toMatchObject({ ok: false, status: 403 });

    // Unknown maker (makerOrigin: null) fails closed as outside:
    const unknownBuild = buildWithMaker(null, "unknown-maker-flow");
    const unknownRun = runOf(unknownBuild.id, null, undefined, { agentId: "main" });
    const unknownGrant = createFlowRuntimeGrant(unknownRun);
    expect(unknownGrant.enforceAskAgentGrant).toBe(true);
    expect(
      validateFlowRuntimeGrant({
        grantId: unknownGrant.id,
        method: "flow.runtime.askAgent",
        payload: { runId: unknownRun.id, agent: "main", prompt: "hi" },
      }),
    ).toMatchObject({ ok: false, status: 403 });
    expect(
      validateFlowRuntimeGrant({
        grantId: unknownGrant.id,
        method: "flow.runtime.callAgent",
        payload: { runId: unknownRun.id, agentId: "main", prompt: "hi" },
      }),
    ).toMatchObject({ ok: false, status: 403 });
  });

  it("restricts flow.runtime.callAgent on outside-made runs to declared agents plus passthrough while keeping owner-made runs unchanged", () => {
    const outsideBuild = buildWithMaker("contact", "outside-call-agent");
    const outsideRun = runOf(outsideBuild.id, null, undefined, { agentId: "main" });
    const outsideGrant = createFlowRuntimeGrant(outsideRun, { runtimeAgents: ["reviewer"] });
    expect(outsideGrant.enforceAskAgentGrant).toBe(true);

    // Undeclared "main" is refused even though run.agentId is "main":
    expect(
      validateFlowRuntimeGrant({
        grantId: outsideGrant.id,
        method: "flow.runtime.callAgent",
        payload: { runId: outsideRun.id, agentId: "main", prompt: "hi" },
      }),
    ).toMatchObject({
      ok: false,
      status: 403,
      refusal: { runId: outsideRun.id, method: "flow.runtime.callAgent", agentId: "main" },
    });
    // Declared agent, explicit passthrough, and omitted agentId all pass:
    expect(
      validateFlowRuntimeGrant({
        grantId: outsideGrant.id,
        method: "flow.runtime.callAgent",
        payload: { runId: outsideRun.id, agentId: "reviewer", prompt: "hi" },
      }).ok,
    ).toBe(true);
    expect(
      validateFlowRuntimeGrant({
        grantId: outsideGrant.id,
        method: "flow.runtime.callAgent",
        payload: { runId: outsideRun.id, agentId: "passthrough", prompt: "hi" },
      }).ok,
    ).toBe(true);
    expect(
      validateFlowRuntimeGrant({
        grantId: outsideGrant.id,
        method: "flow.runtime.callAgent",
        payload: { runId: outsideRun.id, prompt: "hi" },
      }).ok,
    ).toBe(true);

    // Owner-made run is unchanged (run.agentId / default "main" remain allowed):
    const ownerBuild = operatorBuild("owner-call-agent");
    const ownerRun = runOf(ownerBuild.id, null, undefined, { agentId: "main" });
    const ownerGrant = createFlowRuntimeGrant(ownerRun);
    expect(ownerGrant.enforceAskAgentGrant).toBe(false);
    expect(
      validateFlowRuntimeGrant({
        grantId: ownerGrant.id,
        method: "flow.runtime.callAgent",
        payload: { runId: ownerRun.id, agentId: "main", prompt: "hi" },
      }).ok,
    ).toBe(true);
  });

  it("enforces flow.runtime.askAgent grant when starterOrigin is api or when a child is started by a restricted parent", () => {
    const ownerChildBuild = operatorBuild("owner-child");
    const outsideParentBuild = buildWithMaker("contact", "outside-parent");
    const unknownParentBuild = buildWithMaker(null, "unknown-parent");

    // Non-owner starterOrigin ("api") on an operator build:
    const apiRun = runOf(ownerChildBuild.id, "api", undefined, { agentId: "main" });
    const apiGrant = createFlowRuntimeGrant(apiRun);
    expect(apiGrant.enforceAskAgentGrant).toBe(true);
    expect(
      validateFlowRuntimeGrant({
        grantId: apiGrant.id,
        method: "flow.runtime.askAgent",
        payload: { runId: apiRun.id, agent: "main", prompt: "hi" },
      }),
    ).toMatchObject({ ok: false, status: 403 });

    // Child of an api-started parent (even if child build is operator-made):
    const apiChildRun = runOf(ownerChildBuild.id, flowRunStarterOrigin({ parentRunId: apiRun.id }), apiRun.id, {
      agentId: "main",
      triggeredBy: { kind: "ask_flow", ref: "cor_api_child" },
    });
    const apiChildGrant = createFlowRuntimeGrant(apiChildRun);
    expect(apiChildGrant.enforceAskAgentGrant).toBe(true);
    expect(
      validateFlowRuntimeGrant({
        grantId: apiChildGrant.id,
        method: "flow.runtime.askAgent",
        payload: { runId: apiChildRun.id, agent: "main", prompt: "hi" },
      }),
    ).toMatchObject({ ok: false, status: 403 });

    // Child of an outside-made parent running an operator-made child flow (even without starterOrigin):
    const outsideParent = runOf(outsideParentBuild.id, null, undefined, { agentId: "main" });
    const childOfOutsideParent = runOf(ownerChildBuild.id, null, outsideParent.id, {
      agentId: "main",
      triggeredBy: { kind: "ask_flow", ref: "cor_outside_child" },
    });
    const childOfOutsideGrant = createFlowRuntimeGrant(childOfOutsideParent, { runtimeAgents: ["declared-bot"] });
    expect(childOfOutsideGrant.enforceAskAgentGrant).toBe(true);
    expect(
      validateFlowRuntimeGrant({
        grantId: childOfOutsideGrant.id,
        method: "flow.runtime.askAgent",
        payload: { runId: childOfOutsideParent.id, agent: "main", prompt: "hi" },
      }),
    ).toMatchObject({ ok: false, status: 403 });
    expect(
      validateFlowRuntimeGrant({
        grantId: childOfOutsideGrant.id,
        method: "flow.runtime.askAgent",
        payload: { runId: childOfOutsideParent.id, agent: "declared-bot", prompt: "hi" },
      }).ok,
    ).toBe(true);

    // Child of an unknown-maker parent running an operator-made child flow:
    const unknownParent = runOf(unknownParentBuild.id, null, undefined, { agentId: "main" });
    const childOfUnknownParent = runOf(ownerChildBuild.id, null, unknownParent.id, {
      agentId: "main",
      triggeredBy: { kind: "ask_flow", ref: "cor_unknown_child" },
    });
    const childOfUnknownGrant = createFlowRuntimeGrant(childOfUnknownParent);
    expect(childOfUnknownGrant.enforceAskAgentGrant).toBe(true);
    expect(
      validateFlowRuntimeGrant({
        grantId: childOfUnknownGrant.id,
        method: "flow.runtime.askAgent",
        payload: { runId: childOfUnknownParent.id, agent: "main", prompt: "hi" },
      }),
    ).toMatchObject({ ok: false, status: 403 });

    // Control: operator-made child of an operator-made parent stays unrestricted:
    const ownerParent = runOf(ownerChildBuild.id, null, undefined, { agentId: "support" });
    const ownerChild = runOf(ownerChildBuild.id, null, ownerParent.id, {
      agentId: "support",
      triggeredBy: { kind: "ask_flow", ref: "cor_owner_child" },
    });
    const ownerChildGrant = createFlowRuntimeGrant(ownerChild);
    expect(ownerChildGrant.enforceAskAgentGrant).toBe(false);
    expect(
      validateFlowRuntimeGrant({
        grantId: ownerChildGrant.id,
        method: "flow.runtime.askAgent",
        payload: { runId: ownerChild.id, agent: "main", prompt: "hi" },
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
