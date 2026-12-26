import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { LEGACY_FLOW_ARTIFACT_ENV_NAMES, LEGACY_REF_PROVIDERS } from "../../runtime/src/canon/legacy-names.js";
import {
  FLOWDOWN_ACCEPTANCE_AGENT_FIXTURES_ENV,
  FLOWDOWN_ACCEPTANCE_REQUIRE_AGENT_FIXTURES_ENV,
  buildAcceptanceAgentFixtureEnvironment,
} from "../../runtime/src/flowdown/builds/acceptance.js";
import {
  removeFlowBuildArtifactDirectory,
  setFlowBuildArtifactRootForTests,
  stageFlowBuildArtifact,
} from "../../runtime/src/flowdown/builds/artifacts.js";
import { createFlowBuild } from "../../runtime/src/flowdown/builds/registry.js";
import {
  FLOWDOWN_ACCEPTANCE_ATTEMPT_ENV,
  cleanupFlowdownAcceptanceAppData,
  configureFlowConnectionRuntime,
  flowRuntimePrincipalId,
  formatFlowVaultSetupFailure,
  parseFlowVaultBindingDefinitions,
  resumeArtifactRun,
  resolveFlowVaultBindingDefinition,
  serialiseFlowVaultChildMetadata,
  setFlowArtifactRuntimeDependenciesForTests,
  startArtifactRun,
} from "../../runtime/src/flowdown/runtime/artifact-runner.js";
import { createFlowRuntimeGrant } from "../../runtime/src/flowdown/runtime/grants.js";
import { createWait, markMatched, getWait } from "../../runtime/src/flowdown/runtime/run-waits.js";
import { applyTransition, createRun, getRun, listEvents } from "../../runtime/src/flowdown/store/runs.js";
import { registerFlowRuntimeGateway } from "../../runtime/src/gateway/player-one-registrations/flowRuntimeGateway.js";
import { registerAskVerbs } from "../../runtime/src/gateway/player-one-registrations/runtime/asks.js";
import { subscribeDomainEvents } from "../../runtime/src/infra/domain-events/bus.js";
import {
  setOrchestrationDbPathForTests as setDbPathForTests,
  closeOrchestrationDb as closeDb,
} from "../../runtime/src/player-one-db/orchestration-store.js";
import { localLinuxFlowRuntimeOverrides } from "../helpers/flow-runtime-linux.js";

const OLD_INPUT_ENV = LEGACY_FLOW_ARTIFACT_ENV_NAMES.PLAYER_ONE_FLOW_INPUT_JSON;
const OLD_RUN_ID_ENV = LEGACY_FLOW_ARTIFACT_ENV_NAMES.PLAYER_ONE_RUN_ID;

let tmpDir: string;
let tmpDb: string;
let previousAppDataRoot: string | undefined;

/**
 * `FlowEvent.payload` is the raw JSON blob column and is typed `unknown` at the
 * source, which is honest: the shape depends on the event kind. Read fields
 * through this rather than casting the event, so a payload that is not an
 * object fails here by name instead of somewhere downstream as `undefined`.
 */
function payloadOf(event: { payload: unknown } | undefined): Record<string, unknown> {
  const payload = event?.payload;
  if (payload === null || typeof payload !== "object") {
    throw new Error(`flow event payload is not an object: ${JSON.stringify(payload)}`);
  }
  return payload as Record<string, unknown>;
}

beforeEach(() => {
  tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "flow-artifact-runner-"));
  tmpDb = nodePath.join(tmpDir, "test.db");
  previousAppDataRoot = process.env.FLOWDOWN_APP_DATA_ROOT;
  process.env.FLOWDOWN_APP_DATA_ROOT = nodePath.join(tmpDir, "app-data");
  setDbPathForTests(tmpDb);
  // Run as the Linux host this actually is, through the real isolation
  // decision, launching the artifact locally instead of over ssh.
  setFlowArtifactRuntimeDependenciesForTests(localLinuxFlowRuntimeOverrides());
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
  setFlowArtifactRuntimeDependenciesForTests(null);
  setFlowBuildArtifactRootForTests(null);
  configureFlowConnectionRuntime(undefined);
  if (previousAppDataRoot == null) delete process.env.FLOWDOWN_APP_DATA_ROOT;
  else process.env.FLOWDOWN_APP_DATA_ROOT = previousAppDataRoot;
  try {
    // Sealed snapshots are read-only down to their directories; unseal them
    // first or the temp tree survives every run.
    removeFlowBuildArtifactDirectory(nodePath.join(tmpDir, "flowdown-builds"));
    nodeFs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

/** The operator's own connection: the owner, who may start a run from an artifact of their own (T-1208). */
const OWNER_CLIENT = { connect: { client: { id: "cli" }, scopes: ["operator.admin"] } };

function makeApi() {
  const handlers = new Map<string, any>();
  const subagentRuns: any[] = [];
  const api = {
    registerGatewayMethod(name: string, handler: any) {
      handlers.set(name, handler);
    },
    runtime: {
      subagent: {
        run: async (request: any) => {
          subagentRuns.push(request);
          return { runId: `agent_run_${subagentRuns.length}` };
        },
        waitForRun: async () => ({ status: "ok" }),
        getSessionMessages: async () => ({ messages: [] }),
      },
    },
  };
  registerFlowRuntimeGateway(api as any);
  return {
    async call(method: string, params: Record<string, unknown>) {
      const handler = handlers.get(method);
      if (!handler) throw new Error(`missing handler: ${method}`);
      type CallResponse = { ok: boolean; payload?: any };
      let response: CallResponse | null = null;
      await handler({
        params,
        client: OWNER_CLIENT,
        respond(ok: boolean, payload?: unknown) {
          response = { ok, payload };
        },
      });
      if (!response) throw new Error("handler did not respond");
      // `respond` is called from inside the handler, which TS's control flow
      // cannot see, so it still believes `response` is null here and narrows
      // the post-guard type to `never`. Every property read on the result then
      // errored -- 87 of them across these four files. The cast restores the
      // shape the guard has already proved.
      return response as CallResponse;
    },
    subagentRuns,
  };
}

describe("flow artifact runner", () => {
  it("uses a stable principal per workspace and flow", () => {
    expect(flowRuntimePrincipalId("workspace-a", "daily-report")).toBe("flow:workspace-a:daily-report");
  });

  it("refuses an accepted snapshot whose pinned runtime was removed", async () => {
    const sourceDir = nodePath.join(tmpDir, "runtime-missing-source");
    const runtimeDir = nodePath.join(sourceDir, "node_modules", "flowdown-runtime");
    nodeFs.mkdirSync(runtimeDir, { recursive: true });
    nodeFs.writeFileSync(nodePath.join(sourceDir, "artifact.js"), "process.exit(0);\n");
    nodeFs.writeFileSync(nodePath.join(runtimeDir, "flowdown-runtime.mjs"), "export {};\n");
    setFlowBuildArtifactRootForTests(nodePath.join(tmpDir, "flowdown-builds"));
    const staged = await stageFlowBuildArtifact(
      {
        command: process.execPath,
        args: ["artifact.js"],
        cwd: sourceDir,
      },
      sourceDir,
    );
    staged.createAcceptanceCopy().discard();
    const artifact = staged.promote();
    staged.retain();
    const runtimePath = nodePath.join(artifact.cwd!, "node_modules", "flowdown-runtime", "flowdown-runtime.mjs");
    // Unlinking inside a sealed snapshot needs write on the containing
    // directory, not on the file: unseal that directory to stage the tamper.
    nodeFs.chmodSync(nodePath.dirname(runtimePath), 0o755);
    nodeFs.rmSync(runtimePath, { force: true });

    const started = await makeApi().call("flow.runs.start", {
      workspaceId: "ws_test",
      flowName: "sealed-runtime-missing",
      artifact,
    });

    expect(started.ok).toBe(false);
    expect(JSON.stringify(started.payload)).toMatch(/bytes changed after acceptance/i);
    expect(nodeFs.existsSync(runtimePath)).toBe(false);
  });

  it("keeps a suspended run suspended when its accepted snapshot fails resume integrity", async () => {
    const sourceDir = nodePath.join(tmpDir, "resume-integrity-source");
    nodeFs.mkdirSync(sourceDir, { recursive: true });
    nodeFs.writeFileSync(nodePath.join(sourceDir, "artifact.js"), "process.exit(0);\n");
    setFlowBuildArtifactRootForTests(nodePath.join(tmpDir, "flowdown-builds"));
    const staged = await stageFlowBuildArtifact(
      {
        command: process.execPath,
        args: ["artifact.js"],
        cwd: sourceDir,
      },
      sourceDir,
    );
    staged.createAcceptanceCopy().discard();
    const artifact = staged.promote();
    staged.retain();
    const run = createRun({
      flowName: "resume-integrity",
      flowPath: nodePath.join(sourceDir, "FLOW.md"),
      inputs: {},
      triggeredBy: { kind: "manual", ref: "test" },
      agentId: "main",
      sessionId: "flow-artifact:test",
      workspaceId: "ws_test",
      projectId: "project_test",
      artifactSnapshot: artifact,
    });
    await applyTransition(run.id, (current) => ({
      runAfter: { ...current, status: "suspended" },
      events: [],
    }));
    const artifactPath = nodePath.join(artifact.cwd!, "artifact.js");
    nodeFs.chmodSync(artifactPath, 0o644);
    nodeFs.writeFileSync(artifactPath, "process.exit(1);\n");

    await expect(
      resumeArtifactRun({
        runId: run.id,
        resumeEvent: {
          matchedAwait: { kind: "correlation", id: "resume-test" },
          event: { type: "test.resume" },
        },
      }),
    ).rejects.toThrow(/bytes changed after acceptance/i);
    expect(getRun(run.id)?.status).toBe("suspended");
  });

  it("preserves the underlying vault setup failure without a misleading migration diagnosis", () => {
    expect(
      formatFlowVaultSetupFailure(
        "flow:workspace-a:daily-report",
        new Error("Plugin runtime connections are unavailable.\nRetry after startup."),
      ),
    ).toBe(
      "Flowdown vault session setup failed for flow:workspace-a:daily-report: Plugin runtime connections are unavailable. Retry after startup.",
    );
  });

  // #608. The service records `binding_mismatch` and friends, then used to
  // throw a bare VaultAccessDeniedError, so this formatter could only ever say
  // "Vault access denied" and the agent had nothing true to report. On the old
  // code both of these fail: the reason and the principals are absent.
  it("names the recorded denial reason instead of only that access was denied", () => {
    class VaultAccessDeniedError extends Error {
      readonly reason?: string;
      readonly detail?: string;
      constructor(reason?: string, detail?: string) {
        super(reason ? `Vault access denied (${reason})` : "Vault access denied");
        this.name = "VaultAccessDeniedError";
        this.reason = reason;
        this.detail = detail;
      }
    }
    const message = formatFlowVaultSetupFailure(
      "flow:workspace-a:daily-report",
      new VaultAccessDeniedError(
        "binding_mismatch",
        "binding belongs to agent:main in project-chat but the caller is agent:flow-runner in project-chat",
      ),
    );
    expect(message).toContain("binding_mismatch");
    // The line that identifies a chat-minted binding without a transcript read.
    expect(message).toContain("binding belongs to agent:main");
    expect(message).toContain("the caller is agent:flow-runner");
  });

  it("still names the reason when a denial carries no specifics", () => {
    class VaultAccessDeniedError extends Error {
      readonly reason?: string;
      constructor(reason?: string) {
        super("Vault access denied");
        this.name = "VaultAccessDeniedError";
        this.reason = reason;
      }
    }
    expect(formatFlowVaultSetupFailure("flow:w:r", new VaultAccessDeniedError("policy_denied"))).toContain(
      "policy_denied",
    );
  });

  it("accepts broker binding metadata and rejects legacy credential files", () => {
    expect(
      parseFlowVaultBindingDefinitions({
        credentials: [
          {
            name: "billing",
            bindingId: "binding_1",
            consumer: "flowdown:billing",
            purpose: "submit invoices",
          },
        ],
      }),
    ).toEqual([
      {
        name: "billing",
        bindingId: "binding_1",
        consumer: "flowdown:billing",
        purpose: "submit invoices",
      },
    ]);

    expect(() =>
      parseFlowVaultBindingDefinitions({
        credentials: [{ name: "billing.json", envVar: "BILLING_CREDENTIALS_PATH" }],
      }),
    ).toThrow(/heal-vault-migration.*Plaintext fallback is disabled/iu);
  });

  it("reads a connection reference a build before the rename sealed with the old provider", () => {
    const [definition] = parseFlowVaultBindingDefinitions({
      credentials: [
        {
          name: "calendar",
          connectionRef: {
            source: "connection",
            provider: LEGACY_REF_PROVIDERS[0],
            adapter: "google-workspace",
            id: "connected-account-1",
          },
          capability: "calendar",
          access: "readwrite",
        },
      ],
    });
    expect(definition.connectionRef).toEqual({
      source: "connection",
      provider: "player-one",
      adapter: "google-workspace",
      id: "connected-account-1",
    });
  });

  it("accepts a stable connection reference and resolves it to an approved binding", async () => {
    const [definition] = parseFlowVaultBindingDefinitions({
      credentials: [
        {
          name: "calendar",
          connectionRef: {
            source: "connection",
            provider: "player-one",
            adapter: "google-workspace",
            id: "connected-account-1",
          },
          capability: "calendar",
          access: "readwrite",
        },
      ],
    });
    expect(definition).toMatchObject({ name: "calendar", capability: "calendar" });

    configureFlowConnectionRuntime({
      prepareUse: async () => ({
        status: "ready",
        connectionRef: definition.connectionRef!,
        bindingId: "binding-calendar",
        consumer: "google-workspace",
        purpose: "use Google Calendar read/write from Flowdown",
      }),
    } as any);

    await expect(
      resolveFlowVaultBindingDefinition({
        definition,
        principalId: "flow:workspace:calendar",
        projectId: "project-1",
        sessionKey: "flow-run:run-1",
      }),
    ).resolves.toEqual({
      name: "calendar",
      bindingId: "binding-calendar",
      consumer: "google-workspace",
      purpose: "use Google Calendar read/write from Flowdown",
    });
  });

  it("retains the gateway connection runtime after a later hook-only registration", async () => {
    const [definition] = parseFlowVaultBindingDefinitions({
      credentials: [
        {
          name: "calendar",
          connectionRef: {
            source: "connection",
            provider: "player-one",
            adapter: "google-workspace",
            id: "connected-account-1",
          },
          capability: "calendar",
        },
      ],
    });
    let gatewayCalls = 0;
    let unavailableCalls = 0;
    configureFlowConnectionRuntime({
      prepareUse: async () => {
        gatewayCalls += 1;
        return {
          status: "ready",
          connectionRef: definition.connectionRef!,
          bindingId: "binding-calendar",
          consumer: "google-workspace",
          purpose: "use Google Calendar from Flowdown",
        };
      },
    } as any);
    configureFlowConnectionRuntime({
      prepareUse: async () => {
        unavailableCalls += 1;
        throw new Error("Plugin runtime connections are only available while the gateway is running.");
      },
    } as any);

    const resolve = () =>
      resolveFlowVaultBindingDefinition({
        definition,
        principalId: "flow:workspace:calendar",
        projectId: "project-1",
        sessionKey: "flow-run:run-1",
      });
    await expect(resolve()).resolves.toMatchObject({ bindingId: "binding-calendar" });
    await expect(resolve()).resolves.toMatchObject({ bindingId: "binding-calendar" });
    expect(unavailableCalls).toBe(1);
    expect(gatewayCalls).toBe(2);
  });

  it("does not retry a genuine connection failure through another runtime", async () => {
    const [definition] = parseFlowVaultBindingDefinitions({
      credentials: [
        {
          name: "calendar",
          connectionRef: {
            source: "connection",
            provider: "player-one",
            adapter: "google-workspace",
            id: "connected-account-1",
          },
          capability: "calendar",
        },
      ],
    });
    const olderRuntime = {
      prepareUse: async () => {
        throw new Error("older runtime must not receive this request");
      },
    };
    configureFlowConnectionRuntime(olderRuntime as any);
    configureFlowConnectionRuntime({
      prepareUse: async () => {
        throw new Error("Vault access denied");
      },
    } as any);

    await expect(
      resolveFlowVaultBindingDefinition({
        definition,
        principalId: "flow:workspace:calendar",
        projectId: "project-1",
        sessionKey: "flow-run:run-1",
      }),
    ).rejects.toThrow("Vault access denied");
  });

  it("projects only binding names and expiry to an artifact", () => {
    const metadata = serialiseFlowVaultChildMetadata({
      billing: { expiresAt: 1_700_000_000_000 },
    });
    expect(metadata).toEqual({ billing: { expiresAt: 1_700_000_000_000 } });
    expect(JSON.stringify(metadata)).not.toMatch(/capability|sessionId|bindingId|helperPath|dataSocket/iu);

    const runnerSource = nodeFs.readFileSync(
      new URL("../../runtime/src/flowdown/runtime/artifact-runner.ts", import.meta.url),
      "utf8",
    );
    expect(runnerSource).not.toMatch(/FLOWDOWN_VAULT_SESSIONS_JSON|capabilityPath|\.vault-sessions/iu);
  });

  it("does not inherit gateway environment or gateway tokens", async () => {
    const sentinelName = "FLOWDOWN_GATEWAY_ENV_SENTINEL";
    const previousSentinel = process.env[sentinelName];
    const previousToken = process.env.PLAYER_ONE_GATEWAY_TOKEN;
    process.env[sentinelName] = "must-not-leak";
    process.env.PLAYER_ONE_GATEWAY_TOKEN = "must-not-leak";
    const scriptPath = nodePath.join(tmpDir, "print-env.js");
    nodeFs.writeFileSync(
      scriptPath,
      [
        `console.log(JSON.stringify({ sentinel: process.env.${sentinelName}, gatewayToken: process.env.PLAYER_ONE_GATEWAY_TOKEN, runToken: process.env.PLAYER_ONE_RUN_TOKEN }));`,
        "process.exit(0);",
      ].join("\n"),
    );

    try {
      const api = makeApi();
      const started = await api.call("flow.runs.start", {
        workspaceId: "ws_test",
        flowName: "clean-environment-test",
        artifact: { command: process.execPath, args: [scriptPath], cwd: tmpDir },
      });
      if (!started.ok) throw new Error(JSON.stringify(started.payload));
      expect(started).toMatchObject({ ok: true });
      const runId = started.payload.run.id;
      await waitFor(() => getRun(runId)?.status === "completed");
      const output = listEvents({ runId })
        .filter((event) => event.kind === "artifact_stdout")
        .map((event) => String(payloadOf(event).text ?? ""))
        .join("");
      expect(output).toContain("{}");
      expect(output).not.toContain("must-not-leak");
    } finally {
      if (previousSentinel == null) delete process.env[sentinelName];
      else process.env[sentinelName] = previousSentinel;
      if (previousToken == null) delete process.env.PLAYER_ONE_GATEWAY_TOKEN;
      else process.env.PLAYER_ONE_GATEWAY_TOKEN = previousToken;
    }
  });

  // A flow compiled before the rename to Player One reads its input and run
  // context under the old names. With no build to say which runtime it was
  // compiled against, the runner sets both (ruling 46).
  it("hands an artifact with no known build its input under the old names too", async () => {
    const scriptPath = nodePath.join(tmpDir, "print-old-input.js");
    nodeFs.writeFileSync(
      scriptPath,
      [
        `console.log(JSON.stringify({ input: process.env.${OLD_INPUT_ENV}, newInput: process.env.PLAYER_ONE_FLOW_INPUT_JSON, runId: Boolean(process.env.${OLD_RUN_ID_ENV}) }));`,
        "process.exit(0);",
      ].join("\n"),
    );
    const api = makeApi();
    const started = await api.call("flow.runs.start", {
      workspaceId: "ws_test",
      flowName: "old-compiled-input-test",
      input: { greeting: "hello" },
      artifact: { command: process.execPath, args: [scriptPath], cwd: tmpDir },
    });
    if (!started.ok) throw new Error(JSON.stringify(started.payload));
    const runId = started.payload.run.id;
    await waitFor(() => getRun(runId)?.status === "completed");
    const output = listEvents({ runId })
      .filter((event) => event.kind === "artifact_stdout")
      .map((event) => String(payloadOf(event).text ?? ""))
      .join("");
    const printed = JSON.parse(output.trim().split("\n").at(-1) ?? "{}");
    expect(JSON.parse(printed.input)).toEqual({ greeting: "hello" });
    expect(printed.input).toBe(printed.newInput);
    expect(printed.runId).toBe(true);
  });

  // Until local-ai #7 a compatibility installation also passed the gateway's
  // own credentials (any `*_API_KEY`, `*_TOKEN`, ...) to a flow; the operator
  // ended that on 2026-10-11 (27d5eea8fc, `infra/agent-runtime-env.ts`), on
  // every profile. The rest of the legacy environment still reaches the flow.
  it("preserves a legacy flow environment until that flow is converted", async () => {
    const sentinelName = "LEGACY_FLOW_SETTING";
    const credentialName = "LEGACY_FLOW_API_KEY";
    const previous = process.env[sentinelName];
    const previousCredential = process.env[credentialName];
    const previousGatewayToken = process.env.PLAYER_ONE_GATEWAY_TOKEN;
    process.env[sentinelName] = "legacy-flow-value";
    process.env[credentialName] = "legacy-flow-credential"; // secret-scan-ok
    process.env.PLAYER_ONE_GATEWAY_TOKEN = "platform-control-value"; // secret-scan-ok
    setFlowArtifactRuntimeDependenciesForTests({
      ...localLinuxFlowRuntimeOverrides(),
      installationProfile: "legacy-compatible",
    });
    const scriptPath = nodePath.join(tmpDir, "print-legacy-env.js");
    nodeFs.writeFileSync(
      scriptPath,
      `console.log(JSON.stringify({ legacy: process.env.${sentinelName}, credential: Boolean(process.env.${credentialName}), gateway: Boolean(process.env.PLAYER_ONE_GATEWAY_TOKEN) }));`,
    );

    try {
      const api = makeApi();
      const started = await api.call("flow.runs.start", {
        workspaceId: "ws_test",
        flowName: "legacy-environment-test",
        artifact: {
          command: process.execPath,
          args: [scriptPath],
          cwd: tmpDir,
          env: { PLAYER_ONE_GATEWAY_TOKEN: "declared-platform-control-value" }, // secret-scan-ok
        },
      });
      if (!started.ok) throw new Error(JSON.stringify(started.payload));
      const runId = started.payload.run.id;
      await waitFor(() => getRun(runId)?.status === "completed");
      const output = listEvents({ runId })
        .filter((event) => event.kind === "artifact_stdout")
        .map((event) => String(payloadOf(event).text ?? ""))
        .join("");
      expect(output).toContain(JSON.stringify({ legacy: "legacy-flow-value", credential: false, gateway: false }));
    } finally {
      if (previous == null) delete process.env[sentinelName];
      else process.env[sentinelName] = previous;
      if (previousCredential == null) delete process.env[credentialName];
      else process.env[credentialName] = previousCredential; // secret-scan-ok
      if (previousGatewayToken == null) delete process.env.PLAYER_ONE_GATEWAY_TOKEN;
      else process.env.PLAYER_ONE_GATEWAY_TOKEN = previousGatewayToken; // secret-scan-ok
    }
  });

  it("strips compile-time vault definitions from a legacy acceptance child", async () => {
    setFlowArtifactRuntimeDependenciesForTests({
      ...localLinuxFlowRuntimeOverrides(),
      installationProfile: "legacy-compatible",
    });
    const scriptPath = nodePath.join(tmpDir, "print-legacy-smoke-env.js");
    nodeFs.writeFileSync(
      scriptPath,
      `console.log(JSON.stringify({ vaultBindings: process.env.FLOWDOWN_VAULT_BINDINGS_JSON ?? null }));`,
    );

    const api = makeApi();
    const started = await api.call("flow.runs.start", {
      workspaceId: "ws_test",
      flowName: "legacy-acceptance-environment-test",
      artifact: {
        command: process.execPath,
        args: [scriptPath],
        cwd: tmpDir,
        env: {
          FLOWDOWN_ACCEPTANCE_SMOKE: "1",
          FLOWDOWN_VAULT_BINDINGS_JSON: JSON.stringify([
            {
              name: "calendar",
              bindingId: "binding-calendar",
              consumer: "calendar",
              purpose: "read availability",
            },
          ]),
        },
      },
    });
    if (!started.ok) throw new Error(JSON.stringify(started.payload));
    const runId = started.payload.run.id;
    await waitFor(() => getRun(runId)?.status === "completed");
    const output = listEvents({ runId })
      .filter((event) => event.kind === "artifact_stdout")
      .map((event) => String(payloadOf(event).text ?? ""))
      .join("");
    expect(output).toContain(JSON.stringify({ vaultBindings: null }));
  });

  // #750: the acceptance smoke puts its case-local agent fixtures in the
  // artifact's env. The gateway reads them back from the run's snapshot; the
  // child never reads them. Refusing them as unknown child env failed every
  // flow_build on a vault-native install before the child was spawned.
  it("launches an acceptance child on a vault-native install and keeps the gateway's fixtures out of it", async () => {
    // localLinuxFlowRuntimeOverrides() declares vault-native, the managed first-boot profile.
    const scriptPath = nodePath.join(tmpDir, "print-acceptance-env.js");
    nodeFs.writeFileSync(
      scriptPath,
      `console.log(JSON.stringify({ fixtures: process.env.${FLOWDOWN_ACCEPTANCE_AGENT_FIXTURES_ENV} ?? null, required: process.env.${FLOWDOWN_ACCEPTANCE_REQUIRE_AGENT_FIXTURES_ENV} ?? null, attempt: process.env.${FLOWDOWN_ACCEPTANCE_ATTEMPT_ENV} ?? null, smoke: process.env.FLOWDOWN_ACCEPTANCE_SMOKE ?? null }));`,
    );
    const fixtureEnv = buildAcceptanceAgentFixtureEnvironment({ tape: [], required: true });

    const api = makeApi();
    const started = await api.call("flow.runs.start", {
      workspaceId: "ws_test",
      flowName: "vault-native-acceptance-environment-test",
      artifact: {
        command: process.execPath,
        args: [scriptPath],
        cwd: tmpDir,
        env: {
          FLOWDOWN_TEST_MODE: "1",
          FLOWDOWN_ACCEPTANCE_SMOKE: "1",
          FLOWDOWN_DISABLE_EXTERNAL_SIDE_EFFECTS: "1",
          [FLOWDOWN_ACCEPTANCE_ATTEMPT_ENV]: "attempt-750",
          ...fixtureEnv,
        },
      },
    });
    if (!started.ok) throw new Error(JSON.stringify(started.payload));
    const runId = started.payload.run.id;
    await waitFor(() => getRun(runId)?.status === "completed");
    const output = listEvents({ runId })
      .filter((event) => event.kind === "artifact_stdout")
      .map((event) => String(payloadOf(event).text ?? ""))
      .join("");
    expect(output).toContain(JSON.stringify({ fixtures: null, required: null, attempt: null, smoke: "1" }));
    // What answers call_agent during the smoke is the snapshot, so it keeps them.
    expect(getRun(runId)?.artifactSnapshot).toMatchObject({ env: fixtureEnv });
  });

  // TODO: this test feeds flow.build a v3-style request; v4 acceptance now
  // requires the worker to write compilation-notes.md (with the filled-in
  // Coverage Contract) via flow_compilation_notes BEFORE flow.build. Skipped
  // until the test is updated to mirror the v4 acceptance pipeline.
  it.skip("records a flow build and starts the latest build by flow name", async () => {
    const scriptPath = nodePath.join(tmpDir, "built-flow.js");
    nodeFs.writeFileSync(
      scriptPath,
      ["console.log('built artifact');", "setTimeout(() => process.exit(0), 10);"].join("\n"),
    );
    const flowPath = nodePath.join(tmpDir, "FLOW.md");
    nodeFs.writeFileSync(flowPath, "# Flow: artifact-built-test\n\n## Steps\n\n### Run\nDo it.\n");

    const api = makeApi();
    const built = await api.call("flow.build", {
      workspaceId: "ws_test",
      flowName: "artifact-built-test",
      flowPath,
      sourceText: nodeFs.readFileSync(flowPath, "utf8"),
      artifact: {
        command: process.execPath,
        args: [scriptPath],
        cwd: tmpDir,
      },
      compileReport: {
        sourceGaps: "none",
        assumptions: "none",
        secondSweep: "passed",
      },
      specHashes: {
        "FLOWDOWN-TOOLS-SPEC.md": "hash_tools",
      },
    });

    expect(built.ok).toBe(true);
    expect(built.payload.build).toMatchObject({
      workspaceId: "ws_test",
      flowName: "artifact-built-test",
      flowPath,
      artifact: {
        command: process.execPath,
        args: [scriptPath],
        cwd: tmpDir,
      },
      compileReport: {
        sourceGaps: "none",
      },
      specHashes: {
        "FLOWDOWN-TOOLS-SPEC.md": "hash_tools",
      },
      status: "built",
    });
    expect(built.payload.build.sourceHash).toMatch(/^[a-f0-9]{64}$/);

    const builds = await api.call("flow.builds.list", {
      workspaceId: "ws_test",
      flowName: "artifact-built-test",
    });
    expect(builds.ok).toBe(true);
    expect(builds.payload.builds).toHaveLength(1);

    const started = await api.call("flow.runs.start", {
      workspaceId: "ws_test",
      flowName: "artifact-built-test",
      input: { from: "latest-build" },
      agentId: "main",
    });

    expect(started.ok).toBe(true);
    expect(started.payload.build.id).toBe(built.payload.build.id);
    const runId = started.payload.run.id;
    await waitFor(() => getRun(runId)?.status === "completed");

    const run = getRun(runId);
    expect(run?.flowPath).toBe(flowPath);
    expect(run?.inputs).toEqual({ from: "latest-build" });
    expect(run?.buildId).toBe(built.payload.build.id);
    expect(run?.sourceHash).toBe(built.payload.build.sourceHash);
    expect(run?.artifactSnapshot).toMatchObject({
      command: process.execPath,
      args: [scriptPath],
      cwd: tmpDir,
    });
    const events = listEvents({ runId });
    expect(events.find((event) => event.kind === "artifact_started")?.payload).toMatchObject({
      buildId: built.payload.build.id,
      sourceHash: built.payload.build.sourceHash,
    });
    expect(events.find((event) => event.kind === "artifact_stdout")?.payload).toMatchObject({
      text: expect.stringContaining("built artifact"),
    });
  });

  it("delivers a wake that arrived while the artifact was still alive, instead of completing with no result", async () => {
    // #458: the dispatcher consumes a wait (markMatched) before it asks for the
    // resume, and `matched` is terminal. A resume declined because the process
    // was still up therefore strands the run: it exits with no open waits and
    // settles `completed` carrying no result, which acceptance reports as a
    // missing terminal result and a live flow shows as nothing at all.
    const script = nodePath.join(tmpDir, "await-then-exit.js");
    nodeFs.writeFileSync(
      script,
      [
        "if (process.env.PLAYER_ONE_INVOCATION_REASON === 'resume') {",
        "  console.log('resumed with the held wake');",
        "  process.exit(0);",
        "}",
        "console.log('registered await');",
        "setTimeout(() => process.exit(0), 300);",
      ].join("\n"),
    );

    makeApi();
    const started = await startArtifactRun({
      workspaceId: "ws_test",
      flowName: "resume-race-test",
      flowPath: nodePath.join(tmpDir, "FLOW.md"),
      artifact: { command: process.execPath, args: [script], cwd: tmpDir },
      input: {},
      agentId: "main",
    });
    const runId = started.id;

    // The artifact registered an await and is still running: in the reported
    // case it was finishing an inline agent call before exiting.
    const wait = createWait({
      runId,
      invocationId: "inv_1",
      matcher: { kind: "correlation", id: "call_1" },
    });

    // What the dispatcher does: claim the wait, then ask for the resume.
    expect(markMatched(wait.waitId, "evt_1")?.status).toBe("matched");
    await resumeArtifactRun({
      runId,
      resumeEvent: {
        matchedAwait: { kind: "correlation", id: "call_1" },
        event: { id: "evt_1", type: "agent.call.completed" },
      },
    });

    const skipped = listEvents({ runId }).find((event) => event.kind === "artifact_resume_skipped");
    expect(skipped?.payload).toMatchObject({ reason: "already_active", deferred: true });

    // Once the process that was in the way exits, the held wake is delivered.
    await waitFor(() => listEvents({ runId }).some((event) => event.kind === "artifact_resumed"), 8000);
    await waitFor(() => getRun(runId)?.status === "completed", 8000);

    const kinds = listEvents({ runId }).map((event) => event.kind);
    expect(kinds).toContain("artifact_resumed");
    expect(getWait(wait.waitId)?.status).toBe("matched");
    expect(
      listEvents({ runId })
        .filter((event) => event.kind === "artifact_stdout")
        .map((event) => (event.payload as { text?: string }).text ?? "")
        .join(""),
    ).toContain("resumed with the held wake");
  });

  it("starts an artifact, records process output, and completes the run", async () => {
    const scriptPath = nodePath.join(tmpDir, "complete-flow.js");
    nodeFs.writeFileSync(
      scriptPath,
      [
        "console.log('hello artifact');",
        "console.error('artifact warning');",
        "setTimeout(() => process.exit(0), 10);",
      ].join("\n"),
    );

    const api = makeApi();
    const started = await api.call("flow.runs.start", {
      workspaceId: "ws_test",
      flowName: "artifact-complete-test",
      artifact: {
        command: process.execPath,
        args: [scriptPath],
        cwd: tmpDir,
      },
      input: { inbox: "support" },
      agentId: "main",
    });

    expect(started.ok).toBe(true);
    const runId = started.payload.run.id;

    await waitFor(() => getRun(runId)?.status === "completed");

    const run = getRun(runId);
    expect(run?.status).toBe("completed");
    expect(run?.inputs).toEqual({ inbox: "support" });

    const events = listEvents({ runId });
    expect(events.map((event) => event.kind)).toContain("artifact_started");
    expect(events.map((event) => event.kind)).toContain("artifact_stdout");
    expect(events.map((event) => event.kind)).toContain("artifact_stderr");
    expect(events.map((event) => event.kind)).toContain("artifact_completed");
    expect(events.find((event) => event.kind === "artifact_stdout")?.payload).toMatchObject({
      text: expect.stringContaining("hello artifact"),
    });
  });

  it("isolates acceptance app data from live state and other build attempts", async () => {
    const scriptPath = nodePath.join(tmpDir, "acceptance-app-data.cjs");
    nodeFs.writeFileSync(scriptPath, "process.exit(0);\n");

    const first = await startArtifactRun({
      workspaceId: "ws_test",
      flowName: "acceptance-state-test",
      flowPath: nodePath.join(tmpDir, "FLOW.md"),
      artifact: {
        command: process.execPath,
        args: [scriptPath],
        cwd: tmpDir,
        env: {
          FLOWDOWN_ACCEPTANCE_SMOKE: "1",
          [FLOWDOWN_ACCEPTANCE_ATTEMPT_ENV]: "attempt-one",
        },
      },
      agentId: "passthrough",
      triggeredBy: { kind: "validation", ref: "flow.build.acceptance_smoke" },
    });
    const second = await startArtifactRun({
      workspaceId: "ws_test",
      flowName: "acceptance-state-test",
      flowPath: nodePath.join(tmpDir, "FLOW.md"),
      artifact: {
        command: process.execPath,
        args: [scriptPath],
        cwd: tmpDir,
        env: {
          FLOWDOWN_ACCEPTANCE_SMOKE: "1",
          [FLOWDOWN_ACCEPTANCE_ATTEMPT_ENV]: "attempt-two",
        },
      },
      agentId: "passthrough",
      triggeredBy: { kind: "validation", ref: "flow.build.acceptance_smoke" },
    });

    await waitFor(() => getRun(first.id)?.status === "completed");
    await waitFor(() => getRun(second.id)?.status === "completed");

    const firstStarted = listEvents({ runId: first.id }).find((event) => event.kind === "artifact_started");
    const secondStarted = listEvents({ runId: second.id }).find((event) => event.kind === "artifact_started");
    const firstDir = String(payloadOf(firstStarted).appDataDir);
    const secondDir = String(payloadOf(secondStarted).appDataDir);
    expect(firstDir).toBe(
      nodePath.join(
        process.env.FLOWDOWN_APP_DATA_ROOT!,
        "ws_test",
        "acceptance-state-test",
        ".acceptance",
        "attempt-one",
      ),
    );
    expect(secondDir).toBe(
      nodePath.join(
        process.env.FLOWDOWN_APP_DATA_ROOT!,
        "ws_test",
        "acceptance-state-test",
        ".acceptance",
        "attempt-two",
      ),
    );
    expect(firstDir).not.toBe(secondDir);
    expect(firstDir).not.toBe(nodePath.join(process.env.FLOWDOWN_APP_DATA_ROOT!, "ws_test", "acceptance-state-test"));

    cleanupFlowdownAcceptanceAppData({
      workspaceId: "ws_test",
      flowName: "acceptance-state-test",
      acceptanceAttemptId: "attempt-one",
    });
    expect(nodeFs.existsSync(firstDir)).toBe(false);
  });

  // TODO: same v4 compilation-notes.md requirement as the build test above.
  it.skip("passes the flowdown CLI bridge to spawned artifacts", async () => {
    const scriptPath = nodePath.join(tmpDir, "cli-bridge-flow.cjs");
    nodeFs.writeFileSync(
      scriptPath,
      [
        "const { spawnSync } = require('node:child_process');",
        "const cli = process.env.FLOWDOWN_CLI_PATH;",
        "console.log('flowdown-env', JSON.stringify({",
        "  endpoint: Boolean(process.env.FLOWDOWN_RUNTIME_ENDPOINT),",
        "  grant: Boolean(process.env.FLOWDOWN_CAPABILITY_GRANT),",
        "  cli: Boolean(cli),",
        "  appDataDir: Boolean(process.env.FLOWDOWN_APP_DATA_DIR),",
        "}));",
        "const result = spawnSync(process.execPath, [",
        "  cli,",
        "  'log',",
        "  '--level',",
        "  'info',",
        "  'child log',",
        "  '--data-json',",
        "  JSON.stringify({ source: 'child' }),",
        "], { encoding: 'utf8', env: process.env });",
        "console.log('cli-status', result.status);",
        "console.log('cli-stdout', (result.stdout || '').trim());",
        "console.error('cli-stderr', (result.stderr || '').trim());",
        "process.exit(result.status ?? 1);",
      ].join("\n"),
    );

    const api = makeApi();
    const started = await api.call("flow.runs.start", {
      workspaceId: "ws_test",
      flowName: "artifact-cli-bridge-test",
      artifact: {
        command: process.execPath,
        args: [scriptPath],
        cwd: tmpDir,
      },
      agentId: "main",
    });

    expect(started.ok).toBe(true);
    const runId = started.payload.run.id;

    await waitFor(() => getRun(runId)?.status === "completed");

    const events = listEvents({ runId });
    const startedEvent = events.find((event) => event.kind === "artifact_started");
    expect(startedEvent?.payload).toMatchObject({
      runtimeEndpoint: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+$/),
      grantId: expect.stringMatching(/^grant_/),
      flowdownCliPath: expect.stringContaining("flowdown"),
      appDataDir: expect.stringContaining("artifact-cli-bridge-test"),
    });
    expect(events.find((event) => event.kind === "runtime_log")?.payload).toMatchObject({
      level: "info",
      message: "child log",
      data: { source: "child" },
    });
    const stdoutText = events
      .filter((event) => event.kind === "artifact_stdout")
      .map((event) => {
        const text = payloadOf(event).text;
        return typeof text === "string" ? text : "";
      })
      .join("");
    expect(stdoutText).toContain("cli-status 0");
  });

  it("makes the flowdown CLI path executable for artifacts that spawn it directly", async () => {
    if (process.platform === "win32") return;

    const originalCliPath = process.env.FLOWDOWN_CLI_PATH;
    const cliPath = nodePath.join(tmpDir, "flowdown-direct.mjs");
    nodeFs.writeFileSync(cliPath, ["#!/usr/bin/env node", "console.log(JSON.stringify({ ok: true }));"].join("\n"));
    nodeFs.chmodSync(cliPath, 0o644);

    const scriptPath = nodePath.join(tmpDir, "direct-cli-flow.cjs");
    nodeFs.writeFileSync(
      scriptPath,
      [
        "const { spawnSync } = require('node:child_process');",
        "const cli = process.env.FLOWDOWN_CLI_PATH;",
        "const result = spawnSync(cli, ['heartbeat'], { encoding: 'utf8', env: process.env });",
        "console.log('direct-cli-status', result.status);",
        "console.error('direct-cli-stderr', (result.stderr || '').trim());",
        "process.exit(result.status ?? 1);",
      ].join("\n"),
    );

    process.env.FLOWDOWN_CLI_PATH = cliPath;
    try {
      const api = makeApi();
      const started = await api.call("flow.runs.start", {
        workspaceId: "ws_test",
        flowName: "artifact-direct-cli-bridge-test",
        artifact: {
          command: process.execPath,
          args: [scriptPath],
          cwd: tmpDir,
        },
        agentId: "main",
      });

      expect(started.ok).toBe(true);
      const runId = started.payload.run.id;

      await waitFor(() => getRun(runId)?.status === "completed");

      const events = listEvents({ runId });
      const startedEvent = events.find((event) => event.kind === "artifact_started");
      expect(startedEvent?.payload).toMatchObject({
        flowdownCliPath: cliPath,
      });
      expect(nodeFs.statSync(cliPath).mode & 0o111).toBe(0o111);
      const stdoutText = events
        .filter((event) => event.kind === "artifact_stdout")
        .map((event) => {
          const text = payloadOf(event).text;
          return typeof text === "string" ? text : "";
        })
        .join("");
      expect(stdoutText).toContain("direct-cli-status 0");
    } finally {
      if (originalCliPath == null) {
        delete process.env.FLOWDOWN_CLI_PATH;
      } else {
        process.env.FLOWDOWN_CLI_PATH = originalCliPath;
      }
    }
  });

  // TODO: same v4 compilation-notes.md requirement as the build test above.
  it.skip("requests healing analysis when an artifact exits with an error", async () => {
    const scriptPath = nodePath.join(tmpDir, "failed-flow.js");
    nodeFs.writeFileSync(scriptPath, ["console.error('intentional failure');", "process.exit(7);"].join("\n"));

    const api = makeApi();
    const started = await api.call("flow.runs.start", {
      workspaceId: "ws_test",
      flowName: "artifact-healing-test",
      artifact: {
        command: process.execPath,
        args: [scriptPath],
        cwd: tmpDir,
      },
      agentId: "main",
    });

    expect(started.ok).toBe(true);
    const runId = started.payload.run.id;

    await waitFor(() => getRun(runId)?.status === "failed");
    await waitFor(() => api.subagentRuns.length === 1);

    expect(api.subagentRuns[0]).toMatchObject({
      sessionKey: `flow-healing:${runId}`,
      deliver: true,
    });
    expect(api.subagentRuns[0].message).toContain("Flowdown runtime healing analysis requested");

    const events = listEvents({ runId });
    expect(events.map((event) => event.kind)).toContain("artifact_failed");
    expect(events.map((event) => event.kind)).toContain("healing_requested");
  });

  it("stops a running artifact and makes heartbeat report a stop request", async () => {
    const scriptPath = nodePath.join(tmpDir, "long-flow.js");
    nodeFs.writeFileSync(scriptPath, "setInterval(() => {}, 1000);\n");

    const api = makeApi();
    const started = await api.call("flow.runs.start", {
      workspaceId: "ws_test",
      flowName: "artifact-stop-test",
      artifact: {
        command: process.execPath,
        args: [scriptPath],
        cwd: tmpDir,
      },
    });

    expect(started.ok).toBe(true);
    const runId = started.payload.run.id;

    const stopped = await api.call("flow.runs.stop", {
      runId,
      reason: "operator_stop",
    });

    expect(stopped).toMatchObject({
      ok: true,
      payload: {
        run: {
          status: "stopped",
          terminalReason: "operator_stop",
        },
      },
    });

    const grant = createFlowRuntimeGrant(getRun(runId)!);
    const heartbeat = await api.call("flow.runtime.heartbeat", { runId, capabilityGrant: grant.id });
    expect(heartbeat).toMatchObject({
      ok: true,
      payload: {
        status: "stopped",
        stopRequested: true,
        reason: "operator_stop",
      },
    });

    const events = listEvents({ runId });
    expect(events.map((event) => event.kind)).toContain("artifact_stop_requested");
  });

  /**
   * A child outlives its run row, and its pipes keep flushing.
   *
   * The artifact runner appends the child's stdout from a stream `data`
   * handler, which is the top of its own call stack: nothing above it can
   * catch. `appendRuntimeEvent` throws for a run the store no longer has, and
   * in the runtime that lands in `installUncaughtExceptionHandler`, which does
   * not classify it and calls `process.exit(1)` -- the gateway goes down over
   * one late line of artifact output. Release 33892370199 caught two of these
   * from this very file (the suite's own `afterEach` repoints the store while
   * a stopped child is still draining) and reported them as unhandled errors.
   *
   * The gate file makes the second write happen strictly after the store has
   * moved, so the case drives the real window rather than waiting for it.
   */
  it("drops artifact output whose run has gone instead of throwing out of the stream handler", async () => {
    const gatePath = nodePath.join(tmpDir, "second-write.gate");
    const donePath = nodePath.join(tmpDir, "second-write.done");
    const scriptPath = nodePath.join(tmpDir, "late-output.cjs");
    nodeFs.writeFileSync(
      scriptPath,
      [
        "const fs = require('node:fs');",
        `const gate = ${JSON.stringify(gatePath)};`,
        `const done = ${JSON.stringify(donePath)};`,
        "console.log('first-chunk');",
        "const timer = setInterval(() => {",
        "  if (!fs.existsSync(gate)) return;",
        "  clearInterval(timer);",
        "  console.log('second-chunk');",
        "  fs.writeFileSync(done, 'ok');",
        "  process.exit(0);",
        "}, 10);",
      ].join("\n"),
    );

    const api = makeApi();
    const started = await api.call("flow.runs.start", {
      workspaceId: "ws_test",
      flowName: "artifact-late-output-test",
      artifact: { command: process.execPath, args: [scriptPath], cwd: tmpDir },
    });
    expect(started.ok).toBe(true);
    const runId = started.payload.run.id;

    // The first chunk proves the child is up and its stdout is wired through
    // the runner, so the second one exercises the same handler.
    await waitFor(
      () => listEvents({ runId }).some((event) => event.kind === "artifact_stdout"),
      60_000,
      "the artifact's first stdout chunk",
    );

    // Exactly what this suite's afterEach does to a run that is still going.
    closeDb();
    const movedDb = nodePath.join(tmpDir, "moved.db");
    setDbPathForTests(movedDb);
    // The store is genuinely empty for this run now, whichever way it says so.
    expect(getRun(runId) ?? null).toBeNull();

    const uncaught: unknown[] = [];
    const onUncaught = (error: unknown) => uncaught.push(error);
    process.on("uncaughtException", onUncaught);
    try {
      nodeFs.writeFileSync(gatePath, "go");
      await waitFor(() => nodeFs.existsSync(donePath), 60_000, "the child's second write");
      // The write landed; give its pipe the turns it needs to deliver. This is
      // a drain, not the decision: at parent the throw arrives in the first one.
      for (let i = 0; i < 20; i++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        if (uncaught.length > 0) break;
      }
      expect(uncaught.map((error) => (error instanceof Error ? error.message : String(error)))).toEqual([]);
    } finally {
      process.off("uncaughtException", onUncaught);
    }

    // Positive control on the SAME fixture: with the run still in the store,
    // that second chunk is recorded, so the assertion above is about the guard
    // and not about a chunk that never arrives.
    closeDb();
    setDbPathForTests(tmpDb);
    const controlGate = nodePath.join(tmpDir, "control.gate");
    const controlDone = nodePath.join(tmpDir, "control.done");
    const controlScript = nodePath.join(tmpDir, "late-output-control.cjs");
    nodeFs.writeFileSync(
      controlScript,
      nodeFs
        .readFileSync(scriptPath, "utf8")
        .replace(JSON.stringify(gatePath), JSON.stringify(controlGate))
        .replace(JSON.stringify(donePath), JSON.stringify(controlDone)),
    );
    const controlStarted = await api.call("flow.runs.start", {
      workspaceId: "ws_test",
      flowName: "artifact-late-output-control",
      artifact: { command: process.execPath, args: [controlScript], cwd: tmpDir },
    });
    expect(controlStarted.ok).toBe(true);
    const controlRunId = controlStarted.payload.run.id;
    await waitFor(
      () => listEvents({ runId: controlRunId }).some((event) => event.kind === "artifact_stdout"),
      60_000,
      "the control artifact's first stdout chunk",
    );
    nodeFs.writeFileSync(controlGate, "go");
    await waitFor(() => getRun(controlRunId)?.status === "completed", 60_000, "the control run to complete");
    const controlOutput = listEvents({ runId: controlRunId })
      .filter((event) => event.kind === "artifact_stdout")
      .map((event) => String(payloadOf(event).text ?? ""))
      .join("");
    expect(controlOutput).toContain("second-chunk");
  });
});

/**
 * #919: the agents a build's FLOW.md declares reach the grant of every run of
 * it, measured where the artifact meets it: the artifact itself calls the
 * local bridge. A call the grant admits gets past it to the handler, which then
 * refuses the missing prompt; a call it does not admit is answered 403 there.
 */
describe("named agents a build declares (#919)", () => {
  const PROBE = [
    "const agents = process.argv.slice(2);",
    "(async () => {",
    "  const out = [];",
    "  for (const agentId of agents) {",
    "    const res = await fetch(process.env.FLOWDOWN_RUNTIME_ENDPOINT, {",
    "      method: 'POST',",
    "      headers: { 'content-type': 'application/json', 'x-flowdown-grant': process.env.FLOWDOWN_CAPABILITY_GRANT },",
    "      body: JSON.stringify({ method: 'flow.runtime.callAgent', params: { runId: process.env.PLAYER_ONE_RUN_ID, agentId } }),",
    "    });",
    "    const body = await res.json().catch(() => null);",
    "    out.push({ agentId, status: res.status, message: body && body.error ? body.error.message : null });",
    "  }",
    "  console.log('PROBE' + JSON.stringify({ reason: process.env.PLAYER_ONE_INVOCATION_REASON, out }) + 'END');",
    "  setTimeout(() => process.exit(0), 300);",
    "})().catch((err) => { console.error(String(err)); process.exit(3); });",
  ].join("\n");

  type Probe = { reason: string; out: Array<{ agentId: string; status: number; message: string | null }> };

  function probesOf(runId: string): Probe[] {
    const text = listEvents({ runId })
      .filter((event) => event.kind === "artifact_stdout")
      .map((event) => {
        const chunk = payloadOf(event).text;
        return typeof chunk === "string" ? chunk : "";
      })
      .join("");
    return [...text.matchAll(/PROBE(.*?)END/g)].map((match) => JSON.parse(match[1]) as Probe);
  }

  function statusOf(probe: Probe | undefined, agentId: string): number | undefined {
    return probe?.out.find((entry) => entry.agentId === agentId)?.status;
  }

  it("admits them at start and on resume, from the run's snapshot, and refuses every other agent", async () => {
    const script = nodePath.join(tmpDir, "named-agent-probe.cjs");
    nodeFs.writeFileSync(script, PROBE);
    makeApi();

    const started = await startArtifactRun({
      workspaceId: "ws_test",
      flowName: "named-agent-flow",
      flowPath: nodePath.join(tmpDir, "FLOW.md"),
      artifact: {
        command: process.execPath,
        args: [script, "zz-reviewer", "stranger", "main"],
        cwd: tmpDir,
        runtimeAgents: ["zz-reviewer"],
      },
      input: {},
      // Acceptance's identity: main is not this run's agent, so main is refused
      // here exactly as it was before #919 unless FLOW.md declares it.
      agentId: "passthrough",
    });
    const runId = started.id;
    // Keep the run open across its first exit so it can be resumed.
    const wait = createWait({ runId, invocationId: "inv_1", matcher: { kind: "correlation", id: "call_1" } });
    await waitFor(() => getRun(runId)?.status === "suspended", 30_000, "the first invocation to suspend");

    expect(markMatched(wait.waitId, "evt_1")?.status).toBe("matched");
    await resumeArtifactRun({
      runId,
      resumeEvent: {
        matchedAwait: { kind: "correlation", id: "call_1" },
        event: { id: "evt_1", type: "agent.call.completed" },
      },
    });
    await waitFor(() => getRun(runId)?.status === "completed", 30_000, "the resumed run to complete");

    const [first, resumed] = probesOf(runId);
    expect(resumed?.reason).toBe("resume");
    for (const probe of [first, resumed]) {
      // Past the grant: the handler answers, and what it refuses is the prompt.
      expect(statusOf(probe, "zz-reviewer")).not.toBe(403);
      expect(probe?.out.find((entry) => entry.agentId === "zz-reviewer")?.message).toMatch(/prompt/);
      expect(statusOf(probe, "stranger")).toBe(403);
      expect(statusOf(probe, "main")).toBe(403);
    }
    expect(first?.out.find((entry) => entry.agentId === "stranger")?.message).toContain("`agent:stranger`");

    // Each refusal is on the run's record, naming the agent, once per call.
    const refusals = listEvents({ runId }).filter((event) => event.kind === "runtime_grant_refused");
    expect(refusals.map((event) => payloadOf(event).agentId)).toEqual(["stranger", "main", "stranger", "main"]);
    expect(payloadOf(refusals[0])).toMatchObject({ method: "flow.runtime.callAgent", status: 403 });
  });

  it("keeps an artifact accepted before runtimeAgents existed on exactly the grant it had", async () => {
    const script = nodePath.join(tmpDir, "legacy-agent-probe.cjs");
    nodeFs.writeFileSync(script, PROBE);
    makeApi();
    const flowPath = nodePath.join(tmpDir, "FLOW.md");
    const artifact = { command: process.execPath, args: [script, "zz-reviewer", "main", "passthrough"], cwd: tmpDir };
    const build = createFlowBuild({
      workspaceId: "ws_test",
      flowName: "legacy-agent-flow",
      flowPath,
      artifact,
      makerOrigin: "operator",
    });

    const started = await startArtifactRun({
      workspaceId: "ws_test",
      flowName: "legacy-agent-flow",
      flowPath,
      artifact,
      buildId: build.id,
      input: {},
      agentId: "main",
    });
    await waitFor(() => getRun(started.id)?.status === "completed", 30_000, "the legacy run to complete");

    const [probe] = probesOf(started.id);
    expect(statusOf(probe, "zz-reviewer")).toBe(403);
    expect(statusOf(probe, "main")).not.toBe(403);
    expect(statusOf(probe, "passthrough")).not.toBe(403);
    expect(getRun(started.id)?.artifactSnapshot).not.toHaveProperty("runtimeAgents");
  });

  it("notes on the run, once, that an owner-made flow's asks went past the usual number", async () => {
    const script = nodePath.join(tmpDir, "ask-limit-probe.cjs");
    nodeFs.writeFileSync(script, PROBE.replace("flow.runtime.callAgent", "flow.runtime.askAgent"));
    makeApi();
    registerAskVerbs({ registerGatewayMethod() {} } as any);
    const started = await startArtifactRun({
      workspaceId: "ws_test",
      flowName: "ask-limit-flow",
      flowPath: nodePath.join(tmpDir, "FLOW.md"),
      artifact: { command: process.execPath, args: [script, "one", "two", "three"], cwd: tmpDir },
      input: {},
      agentId: "main",
      runtimeGrant: { enforceAskAgentGrant: false, limits: { maxAgentCalls: 1 } },
    });
    await waitFor(() => getRun(started.id)?.status === "completed", 30_000, "the asking run to complete");

    const [probe] = probesOf(started.id);
    expect(probe?.out).toHaveLength(3);
    for (const entry of probe?.out ?? []) {
      // Past the grant: what the handler refuses is the missing prompt.
      expect(entry.message).toMatch(/prompt/);
    }
    const notes = listEvents({ runId: started.id })
      .filter((event) => event.kind === "runtime_log")
      .map(payloadOf)
      .filter((payload) => String(payload.message).includes("more than 1 agent calls"));
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ level: "warn", data: { method: "flow.runtime.askAgent" } });
  });

  it("refuses a malformed runtimeAgents list rather than granting from it", async () => {
    makeApi();
    await expect(
      startArtifactRun({
        workspaceId: "ws_test",
        flowName: "malformed-agents-flow",
        flowPath: nodePath.join(tmpDir, "FLOW.md"),
        artifact: {
          command: process.execPath,
          args: ["-e", "process.exit(0)"],
          cwd: tmpDir,
          runtimeAgents: "zz-reviewer" as unknown as string[],
        },
        input: {},
        agentId: "main",
      }),
    ).rejects.toThrow(/runtimeAgents must be an array of agent ids/);
  });
});

/**
 * Wait on the store's own signal, not on a clock.
 *
 * Every predicate here is settled by a run transition, and `applyTransition`
 * publishes `flow.run.updated` (or `flow.run.cancelled`) after each one, so the
 * decision can be the event rather than the next poll tick. That matters
 * because these runs spawn real processes: the case that spawns TWO cold node
 * starts (the artifact, then the flowdown CLI it launches itself) took longer
 * than the old 2000ms ceiling on a contended 4-vCPU runner and failed release
 * 33892370199 with a bare "timed out waiting for condition", while the run
 * underneath was healthy.
 *
 * The slow poll stays as a fallback for the one predicate the bus does not
 * drive (the fake api's subagent-run counter), and the ceiling stays as a hang
 * detector rather than a race: it is long enough that only a genuinely stuck
 * run reaches it, and it says what it was still waiting on when it does.
 */
async function waitFor(predicate: () => boolean, timeoutMs = 60_000, label = "condition"): Promise<void> {
  if (predicate()) return;
  let unsubscribe: (() => void) | undefined;
  let poll: NodeJS.Timeout | undefined;
  let deadline: NodeJS.Timeout | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      const settled = () => {
        let ok = false;
        try {
          ok = predicate();
        } catch (err) {
          reject(err);
          return true;
        }
        if (ok) resolve();
        return ok;
      };
      unsubscribe = subscribeDomainEvents(() => {
        settled();
      });
      // Neither timer is unref'd. Both are cleared in the finally below, and an
      // unref'd pair would leave this wait depending on some unrelated handle
      // to keep the loop alive -- a promise nothing can settle rather than a
      // named timeout.
      poll = setInterval(() => {
        settled();
      }, 50);
      deadline = setTimeout(() => {
        reject(new Error(`timed out waiting for ${label} after ${timeoutMs}ms`));
      }, timeoutMs);
      // The transition can land between the first check and the subscribe.
      settled();
    });
  } finally {
    unsubscribe?.();
    if (poll) clearInterval(poll);
    if (deadline) clearTimeout(deadline);
  }
}
