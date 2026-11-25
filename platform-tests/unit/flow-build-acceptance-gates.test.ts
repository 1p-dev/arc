import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  executeInstalledFlowRuntimeCredentialRequest,
  isEmailSenderAllowed,
  setFlowRuntimeCredentialExecutor,
  validateAgentSafeFlowArtifact,
  validateDeclaredCredentialsAreUsed,
} from "../../runtime/src/gateway/player-one-registrations/flowRuntimeGateway.js";

/**
 * Pins for the four exports of flowRuntimeGateway.ts that no test named, all of
 * them gates that decide whether a build is safe to accept or a message is safe
 * to act on. Written before the module moves.
 */

let tmpDir: string;
let previousHome: string | undefined;

beforeEach(() => {
  tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "flow-gates-"));
  previousHome = process.env.PLAYER_ONE_HOME;
  process.env.PLAYER_ONE_HOME = tmpDir;
});

afterEach(() => {
  setFlowRuntimeCredentialExecutor(undefined);
  if (previousHome === undefined) delete process.env.PLAYER_ONE_HOME;
  else process.env.PLAYER_ONE_HOME = previousHome;
  nodeFs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("executeInstalledFlowRuntimeCredentialRequest", () => {
  /** No executor installed is a refusal by name, not a silent undefined. */
  it("refuses by name when no executor is installed", () => {
    setFlowRuntimeCredentialExecutor(undefined);
    expect(() => executeInstalledFlowRuntimeCredentialRequest({ runId: "r" } as never)).toThrow(
      /Flowdown credential executor is unavailable/u,
    );
  });

  it("delegates to the installed executor and returns what it answers", async () => {
    const seen: unknown[] = [];
    setFlowRuntimeCredentialExecutor((async (input: unknown) => {
      seen.push(input);
      return { ok: true };
    }) as never);
    await expect(executeInstalledFlowRuntimeCredentialRequest({ runId: "r" } as never)).resolves.toEqual({ ok: true });
    expect(seen).toEqual([{ runId: "r" }]);
  });
});

describe("isEmailSenderAllowed", () => {
  function writeConfig(config: unknown): void {
    const dir = nodePath.join(tmpDir, ".1p");
    nodeFs.mkdirSync(dir, { recursive: true });
    nodeFs.writeFileSync(nodePath.join(dir, "1p.json"), JSON.stringify(config));
  }

  /**
   * This gate FAILS OPEN on every uncertainty: no address, no config, no
   * allow-list, unreadable config. That is deliberate -- an email allow-list is
   * opt-in and a broken config must not silently mute a flow -- but it means
   * "allowed" carries no evidence of a decision, so each open path is pinned
   * individually rather than as one happy case.
   */
  it("allows when the address is empty", () => {
    expect(isEmailSenderAllowed("primary", "   ")).toBe(true);
  });

  it("allows when there is no config file at all", () => {
    expect(isEmailSenderAllowed("primary", "someone@example.com")).toBe(true);
  });

  it("allows when the config is unreadable rather than refusing the message", () => {
    const dir = nodePath.join(tmpDir, ".1p");
    nodeFs.mkdirSync(dir, { recursive: true });
    nodeFs.writeFileSync(nodePath.join(dir, "1p.json"), "{ not json");
    expect(isEmailSenderAllowed("primary", "someone@example.com")).toBe(true);
  });

  it("treats an empty allow list as allow-all", () => {
    writeConfig({ channels: { email: { accounts: { primary: { filters: { allowFrom: [] } } } } } });
    expect(isEmailSenderAllowed("primary", "someone@example.com")).toBe(true);
  });

  it("admits an exact address and refuses one that is not listed", () => {
    writeConfig({
      channels: {
        email: { accounts: { primary: { filters: { allowFrom: ["alice@example.com"] } } } },
      },
    });
    expect(isEmailSenderAllowed("primary", "alice@example.com")).toBe(true);
    expect(isEmailSenderAllowed("primary", "mallory@example.com")).toBe(false);
  });

  it("matches case-insensitively", () => {
    writeConfig({
      channels: {
        email: { accounts: { primary: { filters: { allowFrom: ["Alice@Example.COM"] } } } },
      },
    });
    expect(isEmailSenderAllowed("primary", "ALICE@example.com")).toBe(true);
  });

  /** `*` is a wildcard; every other regex metacharacter is literal. */
  it("expands only the star, and anchors the whole address", () => {
    writeConfig({
      channels: {
        email: { accounts: { primary: { filters: { allowFrom: ["*@example.com"] } } } },
      },
    });
    expect(isEmailSenderAllowed("primary", "anyone@example.com")).toBe(true);
    expect(isEmailSenderAllowed("primary", "anyone@example.com.evil.test")).toBe(false);
  });

  it("does not let a dot in the pattern match any character", () => {
    writeConfig({
      channels: {
        email: { accounts: { primary: { filters: { allowFrom: ["alice@example.com"] } } } },
      },
    });
    expect(isEmailSenderAllowed("primary", "alice@examplexcom")).toBe(false);
  });

  it("ignores a blank entry in the list rather than treating it as a wildcard", () => {
    writeConfig({
      channels: {
        email: { accounts: { primary: { filters: { allowFrom: ["  ", "alice@example.com"] } } } },
      },
    });
    expect(isEmailSenderAllowed("primary", "mallory@example.com")).toBe(false);
  });
});

describe("validateAgentSafeFlowArtifact", () => {
  function writeArtifact(source: string): { flowPath: string; artifactCwd: string } {
    const dir = nodePath.join(tmpDir, "flow");
    nodeFs.mkdirSync(dir, { recursive: true });
    nodeFs.writeFileSync(nodePath.join(dir, "artifact.mjs"), source);
    return { flowPath: nodePath.join(dir, "FLOW.md"), artifactCwd: dir };
  }

  it("passes an artifact with no credential findings", () => {
    const paths = writeArtifact("export default async function run() { return { ok: true }; }\n");
    expect(() => validateAgentSafeFlowArtifact(paths)).not.toThrow();
  });

  /**
   * The refusal names the heal skill and the approved route, because the
   * operator reading it has to know what to do next, not merely that it failed.
   */
  it("refuses a raw secret from the environment, naming the skill and the approved route", () => {
    const paths = writeArtifact("const token = process.env.STRIPE_API_KEY;\n");
    expect(() => validateAgentSafeFlowArtifact(paths)).toThrow(/heal-vault-migration[\s\S]*rt\.credentials/u);
  });
});

describe("validateDeclaredCredentialsAreUsed", () => {
  it("says nothing when the artifact file is missing -- other gates own that", () => {
    expect(() =>
      validateDeclaredCredentialsAreUsed({
        flowPath: nodePath.join(tmpDir, "absent", "FLOW.md"),
        artifact: { command: "node" } as never,
      }),
    ).not.toThrow();
  });

  it("says nothing when the artifact declares no credentials", () => {
    const dir = nodePath.join(tmpDir, "flow2");
    nodeFs.mkdirSync(dir, { recursive: true });
    nodeFs.writeFileSync(nodePath.join(dir, "artifact.mjs"), "export default async () => {};\n");
    expect(() =>
      validateDeclaredCredentialsAreUsed({
        flowPath: nodePath.join(dir, "FLOW.md"),
        artifactCwd: dir,
        artifact: { command: "node" } as never,
      }),
    ).not.toThrow();
  });
});

describe("the flow runtime gateway's export surface", () => {
  /**
   * Rule 10's surface pin, written before the cut. A split can LOSE an export
   * as easily as gain one -- three followed their bodies into siblings in
   * chunk 20's split and nothing else in the ladder noticed. This is the list
   * the module must still present after the move and after the split; a name
   * leaving it is a decision, not a side effect.
   */
  it("is exactly these names", async () => {
    const surface = await import("../../runtime/src/gateway/player-one-registrations/flowRuntimeGateway.js");
    expect(Object.keys(surface).toSorted()).toEqual([
      "assertFlowdownModernBuildAcceptance",
      "callAgent",
      "collectFlowArtifactSecurityFindings",
      "createFlowRuntimeHandlers",
      "createFlowdownCompilerBuildAdmission",
      "executeInstalledFlowRuntimeCredentialRequest",
      // T-inside-rule (#208): a flow's maker origin and its run's starter, read by the runtime and pinned by tests.
      "flowRunInputProvenance",
      "flowRunStarterOrigin",
      "gatewayRuntimeParams",
      "injectMessageIntoSession",
      "isEmailSenderAllowed",
      "registerFlowRuntimeGateway",
      "resolveAcceptedBuildTriggerState",
      "runAcceptanceSmoke",
      "runAcceptanceSmokeSuite",
      "runFlowBuild",
      "runFlowInstantiate",
      "runFlowPatchConfig",
      "setFlowRuntimeCredentialExecutor",
      "validateAgentSafeFlowArtifact",
      "validateDeclaredCredentialsAreUsed",
      "validateJsonSchema",
    ]);
  });
});
