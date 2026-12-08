import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createFlowBuild } from "../../runtime/src/flowdown/builds/registry.js";
import { setFlowArtifactRuntimeDependenciesForTests } from "../../runtime/src/flowdown/runtime/artifact-runner.js";
import { getRun, listEvents } from "../../runtime/src/flowdown/store/runs.js";
import { registerFlowRuntimeGateway } from "../../runtime/src/gateway/player-one-registrations/flowRuntimeGateway.js";
import {
  resolveStartInvocation,
  sourceDeclaresEntryPoint,
} from "../../runtime/src/gateway/player-one-registrations/runtime/flowRunsTool.js";
import {
  setOrchestrationDbPathForTests as setDbPathForTests,
  closeOrchestrationDb as closeDb,
} from "../../runtime/src/player-one-db/orchestration-store.js";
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
  setFlowArtifactRuntimeDependenciesForTests(localLinuxFlowRuntimeOverrides());
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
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
    const build = createFlowBuild({
      workspaceId: "ws",
      flowName: "entry",
      flowPath: "flows/x/FLOW.md",
      artifact: { command: process.execPath, args: ["artifact.mjs"], cwd: dir },
      status: "built",
    } as any);
    for (const client of [clients["a non-owner API key"], clients["a WRITE-scope device that is no owner's app"]]) {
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
});
