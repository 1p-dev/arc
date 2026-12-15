import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createFlowBuild } from "../../runtime/src/flowdown/builds/registry.js";
import { setFlowArtifactRuntimeDependenciesForTests } from "../../runtime/src/flowdown/runtime/artifact-runner.js";
import { createFlowRuntimeGrant, revokeFlowRuntimeGrant } from "../../runtime/src/flowdown/runtime/grants.js";
import { startFlowRuntimeLocalBridge } from "../../runtime/src/flowdown/runtime/local-bridge.js";
import { getRun, listEvents } from "../../runtime/src/flowdown/store/runs.js";
import {
  createFlowRuntimeHandlers,
  gatewayRuntimeParams,
  registerFlowRuntimeGateway,
} from "../../runtime/src/gateway/player-one-registrations/flowRuntimeGateway.js";
import {
  resolveStartInvocation,
  sourceDeclaresEntryPoint,
} from "../../runtime/src/gateway/player-one-registrations/runtime/flowRunsTool.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../runtime/src/player-one-db/database.js";
import {
  setOrchestrationDbPathForTests as setDbPathForTests,
  closeOrchestrationDb as closeDb,
  getOrchestrationDb,
} from "../../runtime/src/player-one-db/orchestration-store.js";
import { createProject, ensureEntityLinked, flowProjectEntityId } from "../../runtime/src/projects/store.js";
import { DEFAULT_PROJECT_ID } from "../../runtime/src/projects/types.js";
import { localLinuxFlowRuntimeOverrides } from "../helpers/flow-runtime-linux.js";

// #582. The runtime documents `PLAYER_ONE_INVOCATION_REASON=direct` for a start of
// a flow's declared `## Entry Point`, the compiler generates an artifact that
// branches on it, and the `flow_runs_start` TOOL passed it -- but the
// `flow.runs.start` RPC passed nothing, so every Entry Point flow started from
// the UI or a script ran as "trigger". The artifact refused with
// UNSUPPORTED_REASON in a warn-level log and the run read `completed`.
//
// Found by the shakedown end-to-end flow on its first run: the run was green
// and nothing had happened. These pin the one rule both starters now share.

let tmpDir: string;
let previousAppDataRoot: string | undefined;

beforeEach(() => {
  tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "flow-start-reason-"));
  previousAppDataRoot = process.env.FLOWDOWN_APP_DATA_ROOT;
  process.env.FLOWDOWN_APP_DATA_ROOT = nodePath.join(tmpDir, "app-data");
  setDbPathForTests(nodePath.join(tmpDir, "test.db"));
  setPlayerOneDbPathForTests(nodePath.join(tmpDir, "player-one.db"));
  setFlowArtifactRuntimeDependenciesForTests(localLinuxFlowRuntimeOverrides());
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  setFlowArtifactRuntimeDependenciesForTests(null);
  if (previousAppDataRoot == null) delete process.env.FLOWDOWN_APP_DATA_ROOT;
  else process.env.FLOWDOWN_APP_DATA_ROOT = previousAppDataRoot;
  try {
    nodeFs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

/** The operator's own connection (their CLI or page): the owner, who may start a run from their own artifact. */
const OWNER_CLIENT = { connect: { client: { id: "cli" }, scopes: ["operator.admin"] } };

function makeApi() {
  const handlers = new Map<string, any>();
  const api = {
    registerGatewayMethod(name: string, handler: any) {
      handlers.set(name, handler);
    },
    runtime: {
      subagent: {
        run: async () => ({ runId: "agent_run" }),
        waitForRun: async () => ({ status: "ok" }),
        getSessionMessages: async () => ({ messages: [] }),
      },
    },
  };
  registerFlowRuntimeGateway(api as any);
  return async (method: string, params: Record<string, unknown>, client: Record<string, unknown> = OWNER_CLIENT) => {
    const handler = handlers.get(method);
    if (!handler) throw new Error(`missing handler: ${method}`);
    let response: { ok: boolean; payload?: any } | null = null;
    await handler({
      params,
      client,
      respond(ok: boolean, payload?: unknown) {
        response = { ok, payload };
      },
    });
    if (!response) throw new Error("handler did not respond");
    return response as { ok: boolean; payload?: any };
  };
}

/** An artifact that prints the reason it was invoked with and exits 0. */
function writeReasonArtifact(): string {
  const dir = nodePath.join(tmpDir, "flow");
  nodeFs.mkdirSync(dir, { recursive: true });
  const script = nodePath.join(dir, "artifact.mjs");
  nodeFs.writeFileSync(
    script,
    "console.log(JSON.stringify({ reason: process.env.PLAYER_ONE_INVOCATION_REASON ?? null }));\nprocess.exit(0);\n",
  );
  return dir;
}

async function waitFor(pred: () => boolean, ms = 15_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 50));
  }
}

function stdoutOf(runId: string): string {
  // A guard rather than a cast: `payload` is genuinely `unknown` on the event
  // type, and a cast would assert a shape this helper cannot know it has.
  const textOf = (payload: unknown): string =>
    payload !== null && typeof payload === "object" && "text" in payload
      ? String((payload as { text?: unknown }).text ?? "")
      : "";
  return listEvents({ runId })
    .filter((e) => e.kind === "artifact_stdout")
    .map((e) => textOf(e.payload))
    .join("");
}

const ENTRY_SCHEMA = {
  type: "object",
  properties: { nonce: { type: "string" } },
  required: ["nonce"],
  additionalProperties: false,
};

describe("flow.runs.start derives the invocation reason (#582)", () => {
  it("starts an Entry Point build as 'direct', the reason the artifact was compiled for", async () => {
    // The defect's exact input: a build whose source declared an Entry Point,
    // started over the RPC with input. Before the fix the artifact saw
    // "trigger" here.
    const dir = writeReasonArtifact();
    const build = createFlowBuild({
      workspaceId: "ws",
      flowName: "entry",
      flowPath: "flows/entry/FLOW.md",
      artifact: { command: process.execPath, args: ["artifact.mjs"], cwd: dir },
      status: "built",
      entryPointInputSchema: ENTRY_SCHEMA,
    });
    const call = makeApi();
    const started = await call("flow.runs.start", {
      workspaceId: "ws",
      flowName: "entry",
      buildId: build.id,
      input: { nonce: "n1" },
    });
    expect(started.ok).toBe(true);
    const runId = started.payload.run.id;
    await waitFor(() => getRun(runId)?.status === "completed");
    expect(JSON.parse(stdoutOf(runId).trim())).toEqual({ reason: "direct" });
  });

  it("refuses an Entry Point start whose input does not fit the schema, instead of running it", async () => {
    // The UI's Run button sends `input: {}` for every flow. For an Entry Point
    // flow that used to produce a green run whose artifact answered
    // INVALID_INPUT; now the RPC refuses at the door, which is at least visible.
    const dir = writeReasonArtifact();
    const build = createFlowBuild({
      workspaceId: "ws",
      flowName: "entry",
      flowPath: "flows/entry/FLOW.md",
      artifact: { command: process.execPath, args: ["artifact.mjs"], cwd: dir },
      status: "built",
      entryPointInputSchema: ENTRY_SCHEMA,
    });
    const call = makeApi();
    const started = await call("flow.runs.start", {
      workspaceId: "ws",
      flowName: "entry",
      buildId: build.id,
      input: {},
    });
    expect(started.ok).toBe(false);
    // Handler errors arrive as { error: "flow_runtime_error", message }; the
    // code is in the message.
    expect(String(started.payload?.message)).toMatch(/^invalid_input:/);
  });

  it("still starts a trigger-only build as 'trigger', and refuses it if input was supplied", async () => {
    // A build with no Entry Point has only a trigger branch. A manual "run
    // now" with no input is the existing behaviour and keeps working; input
    // that would be silently dropped is refused, as the tool already did.
    const dir = writeReasonArtifact();
    const build = createFlowBuild({
      workspaceId: "ws",
      flowName: "trig",
      flowPath: "flows/trig/FLOW.md",
      artifact: { command: process.execPath, args: ["artifact.mjs"], cwd: dir },
      status: "built",
      entryPointInputSchema: null,
    });
    const call = makeApi();
    const started = await call("flow.runs.start", {
      workspaceId: "ws",
      flowName: "trig",
      buildId: build.id,
      input: {},
    });
    expect(started.ok).toBe(true);
    const runId = started.payload.run.id;
    await waitFor(() => getRun(runId)?.status === "completed");
    expect(JSON.parse(stdoutOf(runId).trim())).toEqual({ reason: "trigger" });

    const refused = await call("flow.runs.start", {
      workspaceId: "ws",
      flowName: "trig",
      buildId: build.id,
      input: { nonce: "dropped" },
    });
    expect(refused.ok).toBe(false);
    expect(String(refused.payload?.message)).toMatch(/^not_direct_callable:/);
  });

  it("leaves an ad-hoc artifact on 'trigger' unless the caller names a reason", async () => {
    // The #479 probe and the smoke tapes pass an explicit artifact with no
    // build. They are trigger-shaped today and must stay so; a caller that
    // knows better may say "direct".
    const dir = writeReasonArtifact();
    const call = makeApi();
    const a = await call("flow.runs.start", {
      workspaceId: "ws",
      flowName: "adhoc",
      artifact: { command: process.execPath, args: ["artifact.mjs"], cwd: dir },
    });
    expect(a.ok).toBe(true);
    await waitFor(() => getRun(a.payload.run.id)?.status === "completed");
    expect(JSON.parse(stdoutOf(a.payload.run.id).trim())).toEqual({ reason: "trigger" });

    const b = await call("flow.runs.start", {
      workspaceId: "ws",
      flowName: "adhoc",
      artifact: { command: process.execPath, args: ["artifact.mjs"], cwd: dir },
      invocationReason: "direct",
    });
    expect(b.ok).toBe(true);
    await waitFor(() => getRun(b.payload.run.id)?.status === "completed");
    expect(JSON.parse(stdoutOf(b.payload.run.id).trim())).toEqual({ reason: "direct" });
  });
});

describe("one rule for both starters (#582)", () => {
  // The tool and the RPC drifted because each carried its own copy of the
  // decision. They now call this. Pinned directly so the rule's shape cannot
  // move without a test noticing, whichever caller someone edits next.
  it("answers direct for a build with an Entry Point and valid input", () => {
    expect(resolveStartInvocation({ build: { entryPointInputSchema: ENTRY_SCHEMA }, input: { nonce: "x" } })).toEqual({
      ok: true,
      reason: "direct",
    });
  });
  it("answers trigger for a build without one and no input, whatever the caller claimed", () => {
    expect(resolveStartInvocation({ build: { entryPointInputSchema: null }, input: {} })).toEqual({
      ok: true,
      reason: "trigger",
    });
    // A caller cannot talk a trigger-only artifact into a direct branch it
    // does not have.
    expect(
      resolveStartInvocation({ build: { entryPointInputSchema: null }, input: {}, explicitReason: "direct" }),
    ).toEqual({ ok: true, reason: "trigger" });
  });
  // #590. Builds compiled before 2026-05-22 carry neither `entryPointInputSchema`
  // nor `compileReport.entryPoint`, so the row looks exactly like a trigger-only
  // flow -- and the start ran the TRIGGER branch and reported success having
  // done nothing. The authoritative signal is the source's `## Entry Point`
  // section, which is on disk and was never consulted here.
  //
  // These write a real FLOW.md rather than passing a flag, because the whole
  // defect was a claim about a file nobody read.
  it("refuses a pre-migration Entry Point build instead of running its trigger branch", () => {
    const flowPath = nodePath.join(tmpDir, "entry-point.FLOW.md");
    nodeFs.writeFileSync(
      flowPath,
      "# Old flow\n\n## Entry Point\n\n- nonce (string, required)\n\n## Steps\n\n1. do a thing\n",
    );

    const r = resolveStartInvocation({ build: { entryPointInputSchema: null, flowPath }, input: {} });

    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.code).toBe("not_direct_callable");
      expect(r.message).toMatch(/recompile/iu);
      expect(r.message).toMatch(/before/iu);
    }
  });

  it("still fires a pre-migration Entry Point build from its TRIGGER, which has been working for months", () => {
    // The legacy half. 59 of 100 builds on mai carry no schema, and they have
    // been running off their triggers all along. Refusing a direct start of
    // them is the fix; refusing their trigger would take a live fleet offline
    // to correct a UI affordance.
    const flowPath = nodePath.join(tmpDir, "legacy-trigger.FLOW.md");
    nodeFs.writeFileSync(
      flowPath,
      "# Old flow\n\n## Entry Point\n\n- nonce (string, required)\n\n## Steps\n\n1. do a thing\n",
    );

    expect(
      resolveStartInvocation({
        build: { entryPointInputSchema: null, flowPath },
        input: {},
        explicitReason: "trigger",
      }),
    ).toEqual({ ok: true, reason: "trigger" });
  });

  it("leaves a trigger-only source on trigger, which is the inversion that must not move", () => {
    const flowPath = nodePath.join(tmpDir, "trigger-only.FLOW.md");
    nodeFs.writeFileSync(flowPath, "# Trigger flow\n\n## Triggers\n\n- on: message\n\n## Steps\n\n1. do a thing\n");

    expect(resolveStartInvocation({ build: { entryPointInputSchema: null, flowPath }, input: {} })).toEqual({
      ok: true,
      reason: "trigger",
    });
  });

  it("says the source declares an Entry Point, reading the file rather than the row", () => {
    const withEntry = nodePath.join(tmpDir, "declares.FLOW.md");
    const withoutEntry = nodePath.join(tmpDir, "declares-not.FLOW.md");
    nodeFs.writeFileSync(withEntry, "# f\n\n## Entry Point\n\n- a (string)\n");
    nodeFs.writeFileSync(withoutEntry, "# f\n\n## Steps\n\n1. x\n");

    expect(sourceDeclaresEntryPoint(withEntry)).toBe(true);
    expect(sourceDeclaresEntryPoint(withoutEntry)).toBe(false);
    // A build whose source is gone must not be guessed either way.
    expect(sourceDeclaresEntryPoint(nodePath.join(tmpDir, "missing.FLOW.md"))).toBe(false);
    expect(sourceDeclaresEntryPoint(null)).toBe(false);
  });

  it("refuses rather than drops input on a build without an Entry Point", () => {
    const r = resolveStartInvocation({ build: { entryPointInputSchema: null }, input: { a: 1 } });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("not_direct_callable");
  });
});

describe("a caller's own artifact is for the owner only (T-1208)", () => {
  const WRITE_ONLY = ["operator.write"];
  const ownApp = {
    source: "arc",
    name: "arc-live",
    scopeProjectId: "p",
    credential: `appcred_${"0".repeat(32)}`,
    mintedByOwner: true,
  }; // secret-scan-ok -- a test mark
  const outsideApp = {
    source: "arc",
    name: "downloaded",
    scopeProjectId: "p",
    credential: `appcred_${"1".repeat(32)}`,
  }; // secret-scan-ok -- a test mark
  const clients: Record<string, Record<string, unknown>> = {
    "a WRITE-scope device that is no owner's app": {
      connect: { client: { id: "arc-app" }, scopes: WRITE_ONLY },
      internal: { app: outsideApp },
    },
    "a non-owner API key": {
      connect: { client: { id: "gateway-client" }, scopes: WRITE_ONLY },
      internal: { apiKeyCaller: { scopes: ["mcp.chat"] } },
    },
    "a software platform caller": {
      connect: { client: { id: "other" }, scopes: WRITE_ONLY },
      internal: { platformCaller: {} },
    },
    "an agent's loopback tool client": {
      connect: { client: { id: "gateway-client", displayName: "agent-tool" }, scopes: WRITE_ONLY },
    },
    "a call with no client": null as any,
  };

  for (const [who, client] of Object.entries(clients)) {
    it(`refuses an artifact from ${who} and starts no run`, async () => {
      const dir = writeReasonArtifact();
      const call = makeApi();
      const res = await call(
        "flow.runs.start",
        {
          workspaceId: "ws",
          flowName: "adhoc",
          artifact: { command: process.execPath, args: ["artifact.mjs"], cwd: dir },
        },
        client,
      );
      expect(res.ok).toBe(false);
      expect(String(res.payload?.message)).toMatch(/^artifact_requires_owner:/);
    });
  }

  it("cannot be talked past by the caller stamping the allowance itself", async () => {
    const dir = writeReasonArtifact();
    const call = makeApi();
    const res = await call(
      "flow.runs.start",
      {
        workspaceId: "ws",
        flowName: "adhoc",
        __artifactAllowed: true,
        artifact: { command: process.execPath, args: ["artifact.mjs"], cwd: dir },
      },
      clients["a non-owner API key"],
    );
    expect(res.ok).toBe(false);
    expect(String(res.payload?.message)).toMatch(/^artifact_requires_owner:/);
  });

  it("keeps the artifact for the operator's own connection", async () => {
    const dir = writeReasonArtifact();
    const call = makeApi();
    const res = await call("flow.runs.start", {
      workspaceId: "ws",
      flowName: "adhoc",
      artifact: { command: process.execPath, args: ["artifact.mjs"], cwd: dir },
    });
    expect(res.ok).toBe(true);
    await waitFor(() => getRun(res.payload.run.id)?.status === "completed");
  });

  it("keeps the artifact for this installation's own app on the operator's turn", async () => {
    const dir = writeReasonArtifact();
    const call = makeApi();
    const client = { connect: { client: { id: "arc-app" }, scopes: WRITE_ONLY }, internal: { app: ownApp } };
    const res = await call(
      "flow.runs.start",
      {
        workspaceId: "ws",
        flowName: "adhoc",
        artifact: { command: process.execPath, args: ["artifact.mjs"], cwd: dir },
      },
      client,
    );
    expect(res.ok).toBe(true);
    await waitFor(() => getRun(res.payload.run.id)?.status === "completed");
  });

  it("still runs a sealed build for a caller that may not bring an artifact", async () => {
    const dir = writeReasonArtifact();
    const call = makeApi();
    const sealedProj = createProject({ name: "Sealed Caller Project" });
    const build = createFlowBuild({
      workspaceId: "ws",
      flowName: "entry",
      flowPath: "flows/x/FLOW.md",
      executionProjectId: sealedProj.id,
      artifact: { command: process.execPath, args: ["artifact.mjs"], cwd: dir },
      status: "built",
    } as any);
    const appInSealedProj = {
      connect: { client: { id: "arc-app" }, scopes: WRITE_ONLY },
      internal: { app: { ...outsideApp, scopeProjectId: sealedProj.id } },
    };
    for (const client of [clients["a non-owner API key"], appInSealedProj]) {
      const res = await call(
        "flow.runs.start",
        { workspaceId: "ws", flowName: "entry", buildId: build.id, input: {} },
        client,
      );
      expect(res.ok).toBe(true);
      await waitFor(() => getRun(res.payload.run.id)?.status === "completed");
    }
    const latest = await call(
      "flow.runs.start",
      { workspaceId: "ws", flowName: "entry", input: {} },
      clients["a non-owner API key"],
    );
    expect(latest.ok).toBe(true);
  });

  it("refuses a failed build named by id", async () => {
    const dir = writeReasonArtifact();
    const call = makeApi();
    const build = createFlowBuild({
      workspaceId: "ws",
      flowName: "bad",
      flowPath: "flows/x/FLOW.md",
      status: "failed",
      artifact: { command: process.execPath, args: ["artifact.mjs"], cwd: dir },
    } as any);
    const res = await call("flow.runs.start", { workspaceId: "ws", flowName: "bad", buildId: build.id, input: {} });
    expect(res.ok).toBe(false);
    expect(String(res.payload?.message)).toMatch(/not an accepted build/);
  });

  it("drops __artifactAllowed on the local bridge even when a grant allows flow.runs.start (T-1208 P3 gap 1)", async () => {
    const dir = writeReasonArtifact();
    const handlers = createFlowRuntimeHandlers({ runtime: {} } as any);
    const endpoint = await startFlowRuntimeLocalBridge(handlers);
    const grant = createFlowRuntimeGrant({ id: "run-bridge-p3", flowName: "caller-flow", agentId: "main" } as any, {
      allowedMethods: ["flow.runs.start"],
    });
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-flowdown-grant": grant.id,
        },
        body: JSON.stringify({
          method: "flow.runs.start",
          params: {
            runId: "run-bridge-p3",
            workspaceId: "ws",
            flowName: "adhoc",
            __artifactAllowed: true,
            artifact: { command: process.execPath, args: ["artifact.mjs"], cwd: dir },
          },
        }),
      });
      const body = (await response.json()) as { ok: boolean; error?: { message?: string } };
      expect(response.status).toBe(500);
      expect(body.ok).toBe(false);
      expect(String(body.error?.message)).toMatch(/^artifact_requires_owner:/);
    } finally {
      revokeFlowRuntimeGrant(grant.id);
    }
  });

  it("ignores non-owner flowPath and confines bindings.json inside the workspace (T-1208 P3 gap 2a)", async () => {
    const wsDir = nodePath.join(tmpDir, "workspace");
    const flowDir = nodePath.join(wsDir, "flows", "entry");
    const outsideDir = nodePath.join(tmpDir, "outside-secret");
    nodeFs.mkdirSync(flowDir, { recursive: true });
    nodeFs.mkdirSync(outsideDir, { recursive: true });
    nodeFs.writeFileSync(nodePath.join(flowDir, "bindings.json"), JSON.stringify({ scope: "flow" }));
    nodeFs.writeFileSync(nodePath.join(outsideDir, "bindings.json"), JSON.stringify({ scope: "secret" }));

    const artifactDir = nodePath.join(tmpDir, "artifact-cfg");
    nodeFs.mkdirSync(artifactDir, { recursive: true });
    nodeFs.writeFileSync(
      nodePath.join(artifactDir, "artifact.mjs"),
      "console.log(JSON.stringify({ configPath: process.env.FLOWDOWN_FLOW_CONFIG_PATH ?? null }));\nprocess.exit(0);\n",
    );

    const now = new Date().toISOString();
    getOrchestrationDb()
      .prepare(
        "INSERT INTO workspaces (id, slug, name, localPath, isDefault, createdAt, updatedAt) VALUES (?, ?, ?, ?, 0, ?, ?)",
      )
      .run("ws-cfg", "ws-cfg", "WS Config", wsDir, now, now);

    const call = makeApi();
    const buildFlowPath = nodePath.join(flowDir, "FLOW.md");
    const build = createFlowBuild({
      workspaceId: "ws-cfg",
      flowName: "entry",
      flowPath: buildFlowPath,
      artifact: { command: process.execPath, args: ["artifact.mjs"], cwd: artifactDir },
      status: "built",
    } as any);

    for (const hostileFlowPath of ["../outside-secret/FLOW.md", nodePath.join(outsideDir, "FLOW.md")]) {
      const res = await call(
        "flow.runs.start",
        {
          workspaceId: "ws-cfg",
          flowName: "entry",
          buildId: build.id,
          flowPath: hostileFlowPath,
          input: {},
        },
        clients["a non-owner API key"],
      );
      expect(res.ok).toBe(true);
      await waitFor(() => getRun(res.payload.run.id)?.status === "completed");
      expect(getRun(res.payload.run.id)?.flowPath).toBe(build.flowPath);
      const out = JSON.parse(stdoutOf(res.payload.run.id).trim());
      expect(out.configPath).toBe(nodePath.join(flowDir, "bindings.json"));
    }

    // Even when flowPath itself points outside the workspace (e.g. an owner-supplied traversal,
    // absolute path, or a symlink inside the workspace pointing outside), resolveFlowConfigPath
    // confines bindings.json inside wsDir and returns null.
    const symlinkFlowDir = nodePath.join(wsDir, "flows", "symlinked");
    nodeFs.symlinkSync(outsideDir, symlinkFlowDir, "dir");
    for (const escapingPath of [
      "../outside-secret/FLOW.md",
      nodePath.join(outsideDir, "FLOW.md"),
      "flows/symlinked/FLOW.md",
    ]) {
      const escapedRes = await call("flow.runs.start", {
        workspaceId: "ws-cfg",
        flowName: "escape",
        flowPath: escapingPath,
        artifact: { command: process.execPath, args: ["artifact.mjs"], cwd: artifactDir },
        input: {},
      });
      expect(escapedRes.ok).toBe(true);
      await waitFor(() => getRun(escapedRes.payload.run.id)?.status === "completed");
      const escapedOut = JSON.parse(stdoutOf(escapedRes.payload.run.id).trim());
      expect(escapedOut.configPath).toBeNull();
    }
  });

  it("confines non-owner projectId and agentId on a sealed build (T-1208 P3 gap 2b/2c)", async () => {
    const dir = writeReasonArtifact();
    const projA = createProject({ name: "Project A" });
    const projB = createProject({ name: "Project B" });
    ensureEntityLinked("agent", "agent-b-only", [projB.id]);

    const call = makeApi();
    const sealedBuild = createFlowBuild({
      workspaceId: "ws",
      flowName: "sealed",
      flowPath: "flows/sealed/FLOW.md",
      executionProjectId: projA.id,
      artifact: {
        command: process.execPath,
        args: ["artifact.mjs"],
        cwd: dir,
        runtimeAgents: ["helper", "agent-b-only"],
      },
      status: "built",
    } as any);

    const appInA = {
      connect: { client: { id: "arc-app" }, scopes: WRITE_ONLY },
      internal: { app: { ...outsideApp, scopeProjectId: projA.id } },
    };
    const appInB = {
      connect: { client: { id: "arc-app" }, scopes: WRITE_ONLY },
      internal: { app: { ...outsideApp, scopeProjectId: projB.id } },
    };

    // Non-owner cannot override projectId to another project.
    const wrongProjKey = await call(
      "flow.runs.start",
      { workspaceId: "ws", flowName: "sealed", buildId: sealedBuild.id, projectId: projB.id, input: {} },
      clients["a non-owner API key"],
    );
    expect(wrongProjKey.ok).toBe(false);
    expect(String(wrongProjKey.payload?.message)).toMatch(/^flow_project_not_allowed:/);

    // Outside app in projB cannot start a build sealed to projA, even without passing projectId.
    const wrongProjApp = await call(
      "flow.runs.start",
      { workspaceId: "ws", flowName: "sealed", buildId: sealedBuild.id, input: {} },
      appInB,
    );
    expect(wrongProjApp.ok).toBe(false);
    expect(String(wrongProjApp.payload?.message)).toMatch(/^flow_project_not_allowed:/);

    // Outside app in projA cannot pass projB.
    const appMismatchProj = await call(
      "flow.runs.start",
      { workspaceId: "ws", flowName: "sealed", buildId: sealedBuild.id, projectId: projB.id, input: {} },
      appInA,
    );
    expect(appMismatchProj.ok).toBe(false);
    expect(String(appMismatchProj.payload?.message)).toMatch(/^flow_project_not_allowed:/);

    // Non-owner cannot claim an agentId not declared on the sealed build.
    const undeclaredAgent = await call(
      "flow.runs.start",
      { workspaceId: "ws", flowName: "sealed", buildId: sealedBuild.id, agentId: "ops-secret", input: {} },
      clients["a non-owner API key"],
    );
    expect(undeclaredAgent.ok).toBe(false);
    expect(String(undeclaredAgent.payload?.message)).toMatch(/^flow_agent_not_allowed:/);

    // Non-owner cannot claim an agentId linked exclusively to another project.
    const otherProjectAgent = await call(
      "flow.runs.start",
      { workspaceId: "ws", flowName: "sealed", buildId: sealedBuild.id, agentId: "agent-b-only", input: {} },
      appInA,
    );
    expect(otherProjectAgent.ok).toBe(false);
    expect(String(otherProjectAgent.payload?.message)).toMatch(/^flow_agent_not_allowed:/);

    // Allowed: matching sealed project + declared agent (or omitted).
    const allowedApp = await call(
      "flow.runs.start",
      { workspaceId: "ws", flowName: "sealed", buildId: sealedBuild.id, agentId: "helper", input: {} },
      appInA,
    );
    expect(allowedApp.ok).toBe(true);
    await waitFor(() => getRun(allowedApp.payload.run.id)?.status === "completed");
    expect(getRun(allowedApp.payload.run.id)?.projectId).toBe(projA.id);
    expect(getRun(allowedApp.payload.run.id)?.agentId).toBe("helper");

    // Legacy build (no executionProjectId) linked to projA refuses projB from non-owner.
    ensureEntityLinked("flow", flowProjectEntityId("ws", "legacy"), [projA.id]);
    const legacyBuild = createFlowBuild({
      workspaceId: "ws",
      flowName: "legacy",
      flowPath: "flows/legacy/FLOW.md",
      artifact: { command: process.execPath, args: ["artifact.mjs"], cwd: dir },
      status: "built",
    } as any);
    const wrongLegacyProj = await call(
      "flow.runs.start",
      { workspaceId: "ws", flowName: "legacy", buildId: legacyBuild.id, projectId: projB.id, input: {} },
      clients["a non-owner API key"],
    );
    expect(wrongLegacyProj.ok).toBe(false);
    expect(String(wrongLegacyProj.payload?.message)).toMatch(/^flow_project_not_allowed:/);

    const okLegacyProj = await call(
      "flow.runs.start",
      { workspaceId: "ws", flowName: "legacy", buildId: legacyBuild.id, projectId: projA.id, input: {} },
      clients["a non-owner API key"],
    );
    expect(okLegacyProj.ok).toBe(true);
    await waitFor(() => getRun(okLegacyProj.payload.run.id)?.status === "completed");

    // F8: outside app in projB cannot start a legacy build linked only to projA, even with no projectId.
    const appInBLegacyA = await call(
      "flow.runs.start",
      { workspaceId: "ws", flowName: "legacy", buildId: legacyBuild.id, input: {} },
      appInB,
    );
    expect(appInBLegacyA.ok).toBe(false);
    expect(String(appInBLegacyA.payload?.message)).toMatch(/^flow_project_not_allowed:/);

    // F6: on a legacy build linked to [projA, projB], outside app in projA cannot request projB.
    ensureEntityLinked("flow", flowProjectEntityId("ws", "legacy-ab"), [projA.id, projB.id]);
    const legacyABBuild = createFlowBuild({
      workspaceId: "ws",
      flowName: "legacy-ab",
      flowPath: "flows/legacy-ab/FLOW.md",
      artifact: { command: process.execPath, args: ["artifact.mjs"], cwd: dir },
      status: "built",
    } as any);
    const appInARequestsB = await call(
      "flow.runs.start",
      { workspaceId: "ws", flowName: "legacy-ab", buildId: legacyABBuild.id, projectId: projB.id, input: {} },
      appInA,
    );
    expect(appInARequestsB.ok).toBe(false);
    expect(String(appInARequestsB.payload?.message)).toMatch(/^flow_project_not_allowed:/);

    const appInARequestsA = await call(
      "flow.runs.start",
      { workspaceId: "ws", flowName: "legacy-ab", buildId: legacyABBuild.id, projectId: projA.id, input: {} },
      appInA,
    );
    expect(appInARequestsA.ok).toBe(true);
    await waitFor(() => getRun(appInARequestsA.payload.run.id)?.status === "completed");
    expect(getRun(appInARequestsA.payload.run.id)?.projectId).toBe(projA.id);

    // P2: legacy unlinked build (no executionProjectId, no flow memberships) refuses an outside app
    // scoped to projA instead of falling back to DEFAULT_PROJECT_ID, while an outside app scoped
    // to DEFAULT_PROJECT_ID and a non-owner API key keep working.
    const unlinkedLegacyBuild = createFlowBuild({
      workspaceId: "ws",
      flowName: "legacy-unlinked",
      flowPath: "flows/legacy-unlinked/FLOW.md",
      artifact: { command: process.execPath, args: ["artifact.mjs"], cwd: dir },
      status: "built",
    } as any);
    const appInDefault = {
      connect: { client: { id: "arc-app" }, scopes: WRITE_ONLY },
      internal: { app: { ...outsideApp, scopeProjectId: DEFAULT_PROJECT_ID } },
    };

    const appInAUnlinked = await call(
      "flow.runs.start",
      { workspaceId: "ws", flowName: "legacy-unlinked", buildId: unlinkedLegacyBuild.id, input: {} },
      appInA,
    );
    expect(appInAUnlinked.ok).toBe(false);
    expect(String(appInAUnlinked.payload?.message)).toMatch(/^flow_project_not_allowed:/);

    const appInDefaultUnlinked = await call(
      "flow.runs.start",
      { workspaceId: "ws", flowName: "legacy-unlinked", buildId: unlinkedLegacyBuild.id, input: {} },
      appInDefault,
    );
    expect(appInDefaultUnlinked.ok).toBe(true);
    await waitFor(() => getRun(appInDefaultUnlinked.payload.run.id)?.status === "completed");
    expect(getRun(appInDefaultUnlinked.payload.run.id)?.projectId).toBe(DEFAULT_PROJECT_ID);

    // Non-owner API key keeps #1140's Default Project fallback on an unlinked legacy build,
    // and F12: a forged `__appProjectId` from an API key is stripped by gatewayRuntimeParams.
    const stripped = gatewayRuntimeParams(
      { workspaceId: "ws", flowName: "legacy-unlinked", __appProjectId: projA.id },
      clients["a non-owner API key"] as any,
    );
    expect("__appProjectId" in stripped).toBe(false);

    const apiKeyForgedAppProj = await call(
      "flow.runs.start",
      {
        workspaceId: "ws",
        flowName: "legacy-unlinked",
        buildId: unlinkedLegacyBuild.id,
        __appProjectId: projA.id,
        input: {},
      },
      clients["a non-owner API key"],
    );
    expect(apiKeyForgedAppProj.ok).toBe(true);
    await waitFor(() => getRun(apiKeyForgedAppProj.payload.run.id)?.status === "completed");
    expect(getRun(apiKeyForgedAppProj.payload.run.id)?.projectId).toBe(DEFAULT_PROJECT_ID);
  });
});
