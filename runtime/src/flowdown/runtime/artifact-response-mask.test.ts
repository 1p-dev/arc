/**
 * Structural outbound masking for flow and provider artifact commands,
 * arguments, and environment settings.
 */

import { describe, expect, it } from "vitest";
import {
  maskCommandTextForResponse,
  maskFlowArtifactForResponse,
  maskFlowBuildForResponse,
  maskFlowEventForResponse,
  maskFlowProviderForResponse,
  maskFlowProviderRunForResponse,
  maskFlowRunForResponse,
  maskFlowRunTreeForResponse,
  maskFlowTriggerForResponse,
} from "./artifact-response-mask.js";

const SAMPLE_LINE_TOKEN = ["ek", "live", "9f31c4a7b2e84d5f8c1a6b3d"].join("_");
const SAMPLE_OPAQUE_VALUE = "wh_opaque_value_that_must_be_masked_out_1234";
const SAMPLE_VAULT_REF = "vault:{01234567-89ab-cdef-0123-456789abcdef}";

describe("maskFlowArtifactForResponse", () => {
  it("keeps ordinary node artifact script paths, bare long flags, and cwd readable while omitting env", () => {
    const raw = {
      command: "/usr/bin/node",
      args: [
        "--no-warnings",
        "/workspace/flows/daily-brief/artifact.mjs",
        "D:\\flowdown-tests\\daily-brief\\artifact.mjs",
        "./helper.ts",
        "--dry-run",
      ],
      cwd: "/workspace/flows/daily-brief",
      env: { FLOW_SETTING: "value", API_URL: "https://api.example.com" },
      integrityHash: "a".repeat(64),
      runtimeAgents: ["main"],
    };

    const masked = maskFlowArtifactForResponse(raw);

    expect(masked).toEqual({
      command: "/usr/bin/node",
      args: [
        "--no-warnings",
        "/workspace/flows/daily-brief/artifact.mjs",
        "D:\\flowdown-tests\\daily-brief\\artifact.mjs",
        "./helper.ts",
        "--dry-run",
      ],
      cwd: "/workspace/flows/daily-brief",
      integrityHash: "a".repeat(64),
      runtimeAgents: ["main"],
    });
    expect("env" in masked).toBe(false);
    // Input object is never mutated so stored copies stay intact.
    expect(raw.env).toEqual({ FLOW_SETTING: "value", API_URL: "https://api.example.com" });
  });

  it("masks every non-allowlisted argument whole and passes command through redactCommandText", () => {
    const raw = {
      command: `env PASSWORD=hunter2 sh -lc "TOKEN=${SAMPLE_LINE_TOKEN} ./run.sh"`,
      args: [
        "-lc",
        `printf '%s' '${SAMPLE_OPAQUE_VALUE}'`,
        "--api-key",
        "short-key-val",
        "--password=inline-pass",
        "--token='quoted-tok'",
        "--secret=vault:{01234567-89ab-cdef-0123-456789abcdef}",
        "-pSecretValue",
        "-u",
        "bob:myurlpass",
        "-H",
        "X-API-Key: shortkey",
        "https://api.example.com/artifact.mjs",
        "artifact.mjs?token=abc",
        `/tmp/${SAMPLE_LINE_TOKEN}/artifact.mjs`,
        "../outside/artifact.mjs",
        "ordinary-dir",
        "1000",
        "--unknown-flag=carrying-value",
        "--flag:with-colon",
      ],
      env: { INTERNAL_FLAG: "1" },
    };

    const masked = maskFlowArtifactForResponse(raw);
    const serialized = JSON.stringify(masked);

    for (const secret of [
      "hunter2",
      SAMPLE_LINE_TOKEN,
      SAMPLE_OPAQUE_VALUE,
      "short-key-val",
      "inline-pass",
      "quoted-tok",
      "SecretValue",
      "myurlpass",
      "shortkey",
      "token=abc",
      "carrying-value",
      "with-colon",
      "INTERNAL_FLAG",
    ]) {
      expect(serialized).not.toContain(secret);
    }

    expect("env" in masked).toBe(false);
    expect(masked.args).toEqual([
      "[masked]",
      "[masked]",
      "--api-key",
      "[masked]",
      "[masked]",
      "[masked]",
      "[masked]",
      "[masked]",
      "[masked]",
      "[masked]",
      "[masked]",
      "[masked]",
      "[masked]",
      "[masked]",
      "[masked]",
      "[masked]",
      "[masked]",
      "[masked]",
      "[masked]",
      "[masked]",
    ]);
  });

  it("preserves exact Vault UUID references and env-var placeholders while rejecting partial or non-UUID forms", () => {
    const bareUuidRef = "vault:01234567-89ab-cdef-0123-456789abcdef";
    const raw = {
      command: "node",
      args: [
        "artifact.mjs",
        "--api-key",
        SAMPLE_VAULT_REF,
        bareUuidRef,
        "--password",
        "$FLOW_PASSWORD",
        "--token",
        "${FLOW_TOKEN}",
        `--token=${SAMPLE_VAULT_REF}`,
        `vault:{${SAMPLE_LINE_TOKEN}}`,
        "vault:{Bearer opaque-value}",
        "vault:{non-uuid-name}",
        "${FLOW_MODE:-fallback}",
        "$FLOW_PASSWORD/extra",
      ],
    };

    const masked = maskFlowArtifactForResponse(raw);
    const serialized = JSON.stringify(masked);

    expect(serialized).not.toContain(SAMPLE_LINE_TOKEN);
    expect(serialized).not.toContain("opaque-value");
    expect(serialized).not.toContain("non-uuid-name");
    expect(masked.args).toEqual([
      "artifact.mjs",
      "--api-key",
      SAMPLE_VAULT_REF,
      bareUuidRef,
      "--password",
      "$FLOW_PASSWORD",
      "--token",
      "${FLOW_TOKEN}",
      "[masked]",
      "[masked]",
      "[masked]",
      "[masked]",
      "[masked]",
      "[masked]",
    ]);
  });

  it("masks non-array args values on flow artifacts and artifact events", () => {
    const artifact = maskFlowArtifactForResponse({
      command: "node",
      args: "--api-key inline-secret",
    });
    const event = maskFlowEventForResponse({
      id: "ev-non-array",
      kind: "artifact_started",
      payload: {
        command: "node",
        args: "--api-key inline-secret",
      },
    });

    expect(artifact.args).toBe("[masked]");
    expect(event.payload.args).toBe("[masked]");
  });

  it("is idempotent when applied more than once", () => {
    const raw = {
      command: `sh -lc "TOKEN=${SAMPLE_LINE_TOKEN} ./run.sh"`,
      args: [
        "artifact.mjs",
        "--dry-run",
        "--api-key",
        "super-secret",
        "--password=hunter2",
        "-u",
        "bob:myurlpass",
        SAMPLE_VAULT_REF,
        "$FLOW_PASSWORD",
      ],
      env: { A: "1" },
    };

    const once = maskFlowArtifactForResponse(raw);
    const twice = maskFlowArtifactForResponse(once);

    expect(twice).toEqual(once);
  });
});

describe("maskFlowBuildForResponse, maskFlowRunForResponse, and maskFlowEventForResponse", () => {
  it("masks build.artifact without modifying builds that omit artifact", () => {
    const minimal = { id: "build-1" };
    expect(maskFlowBuildForResponse(minimal)).toEqual({ id: "build-1" });

    const full = {
      id: "build-2",
      artifact: {
        command: "node",
        args: ["artifact.mjs", "--token", "secret-val"],
        cwd: "/workspace/flows/demo",
        env: { FOO: "bar" },
      },
    };
    const masked = maskFlowBuildForResponse(full);
    expect(masked.artifact).toEqual({
      command: "node",
      args: ["artifact.mjs", "--token", "[masked]"],
      cwd: "/workspace/flows/demo",
    });
    expect("env" in masked.artifact).toBe(false);
    expect(full.artifact.env).toEqual({ FOO: "bar" });
  });

  it("masks run.artifactSnapshot and fallback flowPath while leaving ordinary flowPath and minimal runs untouched", () => {
    const minimal = { id: "run-1", status: "running", flowPath: "/workspace/flows/demo/FLOW.md" };
    expect(maskFlowRunForResponse(minimal)).toBe(minimal);

    const withFallback = {
      id: "run-2",
      flowPath: `env PASSWORD=hunter2 /missing/flow.sh`,
      artifactSnapshot: {
        command: "node",
        args: ["artifact.mjs", "--password", "hunter2"],
        cwd: "/workspace/flows/demo",
        env: { SETTING: "hidden" },
      },
    };
    const masked = maskFlowRunForResponse(withFallback);
    expect(JSON.stringify(masked)).not.toContain("hunter2");
    expect(JSON.stringify(masked)).not.toContain("hidden");
    expect("env" in (masked.artifactSnapshot as Record<string, unknown>)).toBe(false);
    expect((masked.artifactSnapshot as Record<string, unknown>).args).toEqual([
      "artifact.mjs",
      "--password",
      "[masked]",
    ]);
  });

  it("masks artifact_* and healing launch-failure events while leaving unrelated events untouched", () => {
    const started = {
      id: "ev-1",
      kind: "artifact_started",
      payload: {
        command: "node",
        args: ["artifact.mjs", "--api-key", "my-secret-key"],
        env: { EXTRA: "1" },
        cwd: "/tmp/flow",
        pid: 42,
      },
    };
    const resumed = {
      id: "ev-2",
      kind: "artifact_resumed",
      payload: {
        command: "sh",
        args: ["-c", `Authorization: Bearer ${SAMPLE_LINE_TOKEN}`],
        cwd: "/tmp/flow",
      },
    };
    const logEvent = {
      id: "ev-3",
      kind: "runtime_log",
      payload: { level: "info", message: "step complete" },
    };

    const maskedStarted = maskFlowEventForResponse(started);
    const maskedResumed = maskFlowEventForResponse(resumed);

    expect(maskedStarted.payload.args).toEqual(["artifact.mjs", "--api-key", "[masked]"]);
    expect("env" in maskedStarted.payload).toBe(false);
    expect(maskedStarted.payload.pid).toBe(42);
    expect(maskedResumed.payload.args).toEqual(["[masked]", "[masked]"]);
    expect(maskFlowEventForResponse(logEvent)).toBe(logEvent);

    const failedLaunch = {
      id: "ev-4",
      kind: "artifact_failed",
      payload: { error: `spawn env PASSWORD=hunter2 /missing ENOENT` },
    };
    const healingRequested = {
      id: "ev-5",
      kind: "healing_requested",
      payload: {
        reason: "artifact_error",
        error: `spawn env PASSWORD=hunter2 /missing ENOENT`,
        payload: { error: `spawn env PASSWORD=hunter2 /missing ENOENT` },
      },
    };
    const plainFailure = {
      id: "ev-6",
      kind: "artifact_failed",
      payload: { error: "exit_1" },
    };

    expect(JSON.stringify(maskFlowEventForResponse(failedLaunch))).not.toContain("hunter2");
    expect(JSON.stringify(maskFlowEventForResponse(healingRequested))).not.toContain("hunter2");
    expect(maskFlowEventForResponse(plainFailure)).toBe(plainFailure);
    expect(maskCommandTextForResponse("exit_1")).toBe("exit_1");
  });

  it("masks runs and events in a run tree while preserving custom shapes", () => {
    expect(maskFlowRunTreeForResponse({ root: "r1", children: [] })).toEqual({ root: "r1", children: [] });

    const tree = {
      runs: [
        {
          id: "r1",
          artifactSnapshot: { command: "node", args: ["--token", "tree-secret"], env: { K: "v" } },
        },
      ],
      events: [
        {
          id: "e1",
          kind: "artifact_started",
          payload: { command: "node", args: ["--token", "tree-secret"] },
        },
      ],
    };
    const masked = maskFlowRunTreeForResponse(tree);
    expect(JSON.stringify(masked)).not.toContain("tree-secret");
    expect("env" in (masked.runs[0].artifactSnapshot as Record<string, unknown>)).toBe(false);
  });
});

describe("maskFlowProviderForResponse and maskFlowProviderRunForResponse", () => {
  it("masks provider commands and launch errors while omitting both args and env", () => {
    const provider = {
      id: "prov-1",
      artifact: {
        command: `env PASSWORD=provpass node`,
        args: ["provider.mjs", "--api-key", "prov-secret"],
        cwd: "/tmp/prov",
        env: { PROV_ENV: "secret-setting" },
      },
      manifest: {
        name: "demo",
        artifact: {
          command: "node",
          args: ["provider.mjs", "--api-key", "prov-secret"],
          cwd: "/tmp/prov",
          env: { PROV_ENV: "secret-setting" },
        },
      },
    };
    const providerRun = {
      id: "prun-1",
      command: {
        command: "node",
        args: ["provider.mjs", "--password=run-pass"],
        cwd: "/tmp/prov",
        dryRun: true,
        env: { RUN_ENV: "hidden" },
      },
      lastError: `spawn env PASSWORD=provlaunch /missing ENOENT`,
    };

    const maskedProvider = maskFlowProviderForResponse(provider);
    const maskedRun = maskFlowProviderRunForResponse(providerRun);

    expect(JSON.stringify(maskedProvider)).not.toContain("provpass");
    expect(JSON.stringify(maskedProvider)).not.toContain("prov-secret");
    expect(JSON.stringify(maskedProvider)).not.toContain("secret-setting");
    expect("env" in maskedProvider.artifact).toBe(false);
    expect("args" in maskedProvider.artifact).toBe(false);
    expect(maskedProvider.artifact.cwd).toBe("/tmp/prov");
    expect("env" in (maskedProvider.manifest.artifact as Record<string, unknown>)).toBe(false);
    expect("args" in (maskedProvider.manifest.artifact as Record<string, unknown>)).toBe(false);

    expect(JSON.stringify(maskedRun)).not.toContain("run-pass");
    expect(JSON.stringify(maskedRun)).not.toContain("provlaunch");
    expect(JSON.stringify(maskedRun)).not.toContain("hidden");
    expect("env" in maskedRun.command).toBe(false);
    expect("args" in maskedRun.command).toBe(false);
    expect(maskedRun.command.cwd).toBe("/tmp/prov");
    expect(maskedRun.command.dryRun).toBe(true);

    // Stored copies stay intact.
    expect(provider.artifact.args).toContain("prov-secret");
    expect(providerRun.command.args).toContain("--password=run-pass");
  });

  it("masks trigger lastError when command text is present and leaves plain errors unchanged", () => {
    const plain = { id: "trig-1", lastError: "exit_1" };
    expect(maskFlowTriggerForResponse(plain)).toBe(plain);

    const launchError = { id: "trig-2", lastError: "spawn env PASSWORD=trigpass /missing ENOENT" };
    const masked = maskFlowTriggerForResponse(launchError);
    expect(JSON.stringify(masked)).not.toContain("trigpass");
    expect(launchError.lastError).toContain("trigpass");
  });
});
