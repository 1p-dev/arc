/**
 * Build acceptance smoke and explicit-artifact `flow.runs.start` honour the
 * build admission's `makerOrigin` (and the owner starter) rather than reading
 * buildless runs as unknown/restricted:
 * - An owner-admitted build whose FLOW.md asks undeclared `main` passes smoke.
 * - An outside-admitted build with the same undeclared ask fails at smoke.
 * - A build patch passes the patched maker origin into smoke.
 * - An owner's explicit-artifact `flow.runs.start` (no buildId) stays
 *   unrestricted on start and resume.
 */

import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
import { DEFAULT_PROJECT_ID } from "player-one/plugin-sdk/projects";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  removeFlowBuildArtifactDirectory,
  setFlowBuildArtifactRootForTests,
} from "../../runtime/src/flowdown/builds/artifacts.js";
import { setFlowArtifactRuntimeDependenciesForTests } from "../../runtime/src/flowdown/runtime/artifact-runner.js";
import { createFlowRuntimeGrant, isRestrictedAskAgentFlowRun } from "../../runtime/src/flowdown/runtime/grants.js";
import { getRun } from "../../runtime/src/flowdown/store/runs.js";
import {
  createFlowdownCompilerBuildAdmission,
  registerFlowRuntimeGateway,
  runFlowBuild,
  runFlowPatchConfig,
} from "../../runtime/src/gateway/player-one-registrations/flowRuntimeGateway.js";
import { registerAskVerbs } from "../../runtime/src/gateway/player-one-registrations/runtime/asks.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../runtime/src/player-one-db/database.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../../runtime/src/player-one-db/orchestration-store.js";
import { localLinuxFlowRuntimeOverrides } from "../helpers/flow-runtime-linux.js";

let tmpDir: string;
let workspaceDir: string;
let artifactRoot: string;

function makeGatewayApi() {
  const handlers = new Map<string, (args: Record<string, unknown>) => Promise<void> | void>();
  const api = {
    registerGatewayMethod(name: string, handler: (args: Record<string, unknown>) => Promise<void> | void) {
      handlers.set(name, handler);
    },
    on() {},
    logger: { info() {}, warn() {} },
    runtime: {
      subagent: {
        run: async () => ({ runId: "agent_run_1" }),
        waitForRun: async () => ({ status: "ok" }),
        getSessionMessages: async () => ({
          messages: [{ role: "assistant", content: JSON.stringify({ summary: "ok" }) }],
        }),
      },
    },
  };
  registerFlowRuntimeGateway(api as never);
  registerAskVerbs(api as never);
  return {
    async call(method: string, params: Record<string, unknown> = {}, client?: unknown) {
      const handler = handlers.get(method);
      if (!handler) {
        throw new Error(`missing handler: ${method}`);
      }
      let response: { ok: boolean; payload?: unknown } | null = null;
      await handler({
        params,
        client,
        respond(ok: boolean, payload?: unknown) {
          response = { ok, payload };
        },
      });
      if (!response) {
        throw new Error("handler did not respond");
      }
      return response as { ok: boolean; payload?: Record<string, unknown> };
    },
  };
}

function writeAskMainArtifact(filePath: string): void {
  nodeFs.writeFileSync(
    filePath,
    [
      "const endpoint = process.env.FLOWDOWN_RUNTIME_ENDPOINT;",
      "const grant = process.env.FLOWDOWN_CAPABILITY_GRANT;",
      "const runId = process.env.PLAYER_ONE_RUN_ID;",
      "async function call(method, params) {",
      "  const res = await fetch(endpoint, {",
      "    method: 'POST',",
      "    headers: { 'content-type': 'application/json', 'x-flowdown-grant': grant },",
      "    body: JSON.stringify({ method, params: { runId, ...params } }),",
      "  });",
      "  const body = await res.json();",
      "  if (!res.ok || !body.ok) {",
      "    throw new Error(`${res.status}: ${body?.error?.message ?? 'failed'}`);",
      "  }",
      "  return body.payload;",
      "}",
      "await call('flow.runtime.askAgent', {",
      "  agent: 'main',",
      "  prompt: 'Summarise status',",
      "  schema: { type: 'object', properties: { summary: { type: 'string' } } },",
      "  metadata: { __rt: { smokeKey: 'call_agent:conversation=summary:step=ask' } },",
      "});",
      "await call('flow.runtime.saveResult', { result: { ok: true, code: 'done' } });",
      "",
    ].join("\n"),
  );
}

function writeFlowSource(flowDir: string, flowName: string): string {
  nodeFs.mkdirSync(flowDir, { recursive: true });
  const flowPath = nodePath.join(flowDir, "FLOW.md");
  nodeFs.writeFileSync(
    flowPath,
    [
      `# Flow: ${flowName}`,
      "",
      "> Asks the main agent without declaring agent:main under Requires.",
      "",
      "## Shape",
      "llm-stepped",
      "",
      "## Steps",
      "",
      "### Ask main",
      "Ask main for a summary.",
      "",
    ].join("\n"),
  );
  return flowPath;
}

async function waitFor(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("timed out waiting for flow run condition");
}

beforeEach(() => {
  tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "flow-smoke-grant-"));
  workspaceDir = nodePath.join(tmpDir, "workspace");
  artifactRoot = nodePath.join(tmpDir, "builds");
  nodeFs.mkdirSync(workspaceDir, { recursive: true });
  setFlowBuildArtifactRootForTests(artifactRoot);
  setPlayerOneDbPathForTests(nodePath.join(tmpDir, "1p.db"));
  setOrchestrationDbPathForTests(nodePath.join(tmpDir, "orchestration.db"));
  const now = new Date().toISOString();
  getOrchestrationDb()
    .prepare(
      "INSERT INTO workspaces (id, slug, name, description, localPath, isDefault, isManual, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, 0, 1, ?, ?)",
    )
    .run("ws-smoke", "ws-smoke", "Smoke Workspace", "Smoke test workspace", workspaceDir, now, now);
  setFlowArtifactRuntimeDependenciesForTests(localLinuxFlowRuntimeOverrides());
});

afterEach(() => {
  closeOrchestrationDb();
  closePlayerOneDb();
  setOrchestrationDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  setFlowArtifactRuntimeDependenciesForTests(null);
  setFlowBuildArtifactRootForTests(null);
  removeFlowBuildArtifactDirectory(artifactRoot);
  nodeFs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("build acceptance smoke and explicit-artifact start honour makerOrigin", () => {
  it("passes acceptance smoke for an owner-admitted build asking undeclared main, and refuses an outside-admitted one", async () => {
    makeGatewayApi();

    const ownerDir = nodePath.join(workspaceDir, "flows", "owner-smoke-flow");
    const ownerFlowPath = writeFlowSource(ownerDir, "owner-smoke-flow");
    writeAskMainArtifact(nodePath.join(ownerDir, "artifact.mjs"));

    const ownerAccepted = await runFlowBuild(
      {
        workspaceId: "ws-smoke",
        flowName: "owner-smoke-flow",
        flowPath: ownerFlowPath,
        executionProjectId: DEFAULT_PROJECT_ID,
        shape: "llm-stepped",
        artifact: { command: process.execPath, args: ["artifact.mjs"], cwd: ownerDir },
        smokeRuns: [
          {
            name: "owner ask main",
            input: {},
            tape: [{ for: "call_agent:conversation=summary:step=ask", payload: { summary: "ok" } }],
          },
        ],
      },
      createFlowdownCompilerBuildAdmission({ origin: "operator", passedOn: false }),
    );
    expect(ownerAccepted.acceptance?.status).toBe("passed");
    expect(ownerAccepted.build.makerOrigin).toBe("operator");

    const outsideDir = nodePath.join(workspaceDir, "flows", "outside-smoke-flow");
    const outsideFlowPath = writeFlowSource(outsideDir, "outside-smoke-flow");
    writeAskMainArtifact(nodePath.join(outsideDir, "artifact.mjs"));

    await expect(
      runFlowBuild(
        {
          workspaceId: "ws-smoke",
          flowName: "outside-smoke-flow",
          flowPath: outsideFlowPath,
          executionProjectId: DEFAULT_PROJECT_ID,
          shape: "llm-stepped",
          artifact: { command: process.execPath, args: ["artifact.mjs"], cwd: outsideDir },
          smokeRuns: [
            {
              name: "outside ask main",
              input: {},
              tape: [{ for: "call_agent:conversation=summary:step=ask", payload: { summary: "ok" } }],
            },
          ],
        },
        createFlowdownCompilerBuildAdmission({ origin: "contact", passedOn: true }),
      ),
    ).rejects.toThrow(/runtime grant does not allow agent main/i);
  });

  it("carries the patched makerOrigin into build-patch acceptance smoke", async () => {
    makeGatewayApi();

    const patchDir = nodePath.join(workspaceDir, "flows", "patch-smoke-flow");
    nodeFs.mkdirSync(patchDir, { recursive: true });
    const patchFlowPath = nodePath.join(patchDir, "FLOW.md");
    nodeFs.writeFileSync(
      patchFlowPath,
      [
        "# Flow: patch-smoke-flow",
        "",
        "> State-machine flow patched by owner or outsider.",
        "",
        "## Entry Point",
        "Accepts `{}`.",
        "",
        "## Steps",
        "",
        "### Ask main",
        "Ask main for a summary.",
        "",
      ].join("\n"),
    );
    writeAskMainArtifact(nodePath.join(patchDir, "artifact.mjs"));
    nodeFs.writeFileSync(nodePath.join(patchDir, "bindings.json"), JSON.stringify({ label: "v1" }, null, 2));

    // Seed an accepted owner-made state-machine build directly so runFlowPatchConfig re-runs smoke.
    const { commitAcceptedFlowBuild } = await import("../../runtime/src/flowdown/builds/commit.js");
    const { stageFlowBuildArtifact } = await import("../../runtime/src/flowdown/builds/artifacts.js");
    const { computeFlowSourceHash } = await import("../../runtime/src/flowdown/builds/registry.js");
    const staged = await stageFlowBuildArtifact(
      { command: process.execPath, args: ["artifact.mjs"], cwd: patchDir, runtimeAgents: [] },
      patchDir,
      { workspaceRoot: workspaceDir },
    );
    const acceptanceCopy = staged.createAcceptanceCopy();
    acceptanceCopy.discard();
    const promoted = staged.promote();
    commitAcceptedFlowBuild({
      build: {
        workspaceId: "ws-smoke",
        flowName: "patch-smoke-flow",
        flowPath: patchFlowPath,
        executionProjectId: DEFAULT_PROJECT_ID,
        shape: "state-machine",
        expectedSourceHash: computeFlowSourceHash(patchFlowPath) ?? undefined,
        artifact: promoted,
        compileReport: {
          smokeRuns: [
            {
              name: "patch-case",
              input: {},
              tape: [{ for: "call_agent:conversation=summary:step=ask", payload: { summary: "ok" } }],
              expectedResult: { code: "done" },
            },
          ],
        },
        entryPointInputSchema: { type: "object" },
        status: "built",
        makerOrigin: "operator",
      },
      triggers: { workspaceId: "ws-smoke", flowName: "patch-smoke-flow", flowPath: patchFlowPath },
    });
    staged.retain();

    const ownerPatched = await runFlowPatchConfig({
      workspaceId: "ws-smoke",
      flowName: "patch-smoke-flow",
      set: { label: "v2" },
      patchingTurn: { origin: "operator", passedOn: false },
    });
    expect(ownerPatched.acceptance.status).toBe("passed");
    expect(ownerPatched.build.makerOrigin).toBe("operator");

    await expect(
      runFlowPatchConfig({
        workspaceId: "ws-smoke",
        flowName: "patch-smoke-flow",
        set: { label: "v3" },
        patchingTurn: { origin: "contact", passedOn: true },
      }),
    ).rejects.toThrow(/runtime grant does not allow agent main/i);
  });

  it("keeps an owner's explicit-artifact flow.runs.start unrestricted while rejecting non-owner explicit artifacts", async () => {
    const gateway = makeGatewayApi();

    const explicitDir = nodePath.join(workspaceDir, "flows", "explicit-artifact-flow");
    const explicitFlowPath = writeFlowSource(explicitDir, "explicit-artifact-flow");
    writeAskMainArtifact(nodePath.join(explicitDir, "artifact.mjs"));

    const ownerClient = {
      connect: {
        role: "operator",
        scopes: ["operator.admin", "operator.write", "operator.read"],
        client: { id: "player-one-ui", displayName: "Player One UI" },
      },
    };
    const nonOwnerKeyClient = {
      connect: {
        role: "operator",
        scopes: ["operator.write"],
        client: { id: "player-one-cli", displayName: "API Key" },
      },
      internal: { apiKeyCaller: { keyId: "ak_1", scopes: ["mcp.chat"] } },
    };

    const refused = await gateway.call(
      "flow.runs.start",
      {
        workspaceId: "ws-smoke",
        flowName: "explicit-artifact-flow",
        flowPath: explicitFlowPath,
        artifact: { command: process.execPath, args: ["artifact.mjs"], cwd: explicitDir },
      },
      nonOwnerKeyClient,
    );
    expect(refused.ok).toBe(false);
    expect(String(refused.payload?.message ?? "")).toMatch(/artifact_requires_owner/);

    const started = await gateway.call(
      "flow.runs.start",
      {
        workspaceId: "ws-smoke",
        flowName: "explicit-artifact-flow",
        flowPath: explicitFlowPath,
        artifact: { command: process.execPath, args: ["artifact.mjs"], cwd: explicitDir },
      },
      ownerClient,
    );
    expect(started.ok).toBe(true);
    const runId = (started.payload?.run as { id: string }).id;
    await waitFor(() => {
      const current = getRun(runId);
      return current?.status === "completed" || current?.status === "failed";
    });
    const finalRun = getRun(runId)!;
    expect(finalRun.status).toBe("completed");
    expect(finalRun.buildId).toBeNull();
    // Stays unrestricted across resume too (isRestrictedAskAgentFlowRun reads the persisted run row):
    expect(isRestrictedAskAgentFlowRun(finalRun)).toBe(false);
    expect(createFlowRuntimeGrant(finalRun).enforceAskAgentGrant).toBe(false);
  });
});
