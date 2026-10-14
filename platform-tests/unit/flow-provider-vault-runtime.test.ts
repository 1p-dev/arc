import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import * as nodeOs from "node:os";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../runtime/src/player-one-db/database.js";
import { createProject, linkEntity } from "../../runtime/src/projects/store.js";
import { DEFAULT_PROJECT_ID } from "../../runtime/src/projects/types.js";
import {
  flowProviderRuntimePrincipalId,
  getFlowProviderVaultBinding,
  releaseFlowProviderVaultBinding,
  resolveFlowProviderProjectId,
} from "../../runtime/src/flowdown/runtime/provider-vault.js";
import type { FlowProvider } from "../../runtime/src/flowdown/store/provider-registry.js";

/**
 * Characterisation pins for the provider vault runtime, which had no direct
 * coverage of any of its five real exports when it moved into the runtime --
 * only its two test seams were named anywhere. Written before the move.
 */

let tmpDir: string;

beforeEach(() => {
  tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "flow-provider-vault-"));
  setPlayerOneDbPathForTests(nodePath.join(tmpDir, "1p.db"));
});

afterEach(() => {
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  nodeFs.rmSync(tmpDir, { recursive: true, force: true });
});

function provider(overrides: Record<string, unknown> = {}): FlowProvider {
  return {
    id: "stripe",
    workspaceId: "ws_1",
    manifest: {},
    ...overrides,
  } as unknown as FlowProvider;
}

describe("flowProviderRuntimePrincipalId", () => {
  /**
   * The principal a provider's vault sessions are minted for. Its shape is a
   * contract, not a detail: the vault matches a minted binding against it, so
   * a change here silently invalidates every existing provider binding.
   */
  it("names the workspace and the provider, in that order", () => {
    expect(flowProviderRuntimePrincipalId(provider())).toBe("flow-provider:ws_1:stripe");
  });

  it("keeps providers in different workspaces apart", () => {
    expect(flowProviderRuntimePrincipalId(provider({ workspaceId: "ws_2" }))).not.toBe(
      flowProviderRuntimePrincipalId(provider()),
    );
  });
});

describe("resolveFlowProviderProjectId", () => {
  it("takes the project the manifest declares", () => {
    const project = createProject({ name: "Declared" });
    expect(resolveFlowProviderProjectId(provider({ manifest: { projectId: project.id } }))).toBe(
      project.id,
    );
  });

  it("trims a declared project id before resolving it", () => {
    const project = createProject({ name: "Padded" });
    expect(
      resolveFlowProviderProjectId(provider({ manifest: { projectId: `  ${project.id}  ` } })),
    ).toBe(project.id);
  });

  /** A declared project that does not exist is a refusal, not a fallback. */
  it("refuses a declared project that does not exist", () => {
    expect(() =>
      resolveFlowProviderProjectId(provider({ manifest: { projectId: "no-such-project" } })),
    ).toThrow("provider_project_not_found");
  });

  it("infers the workspace's project when it belongs to exactly one", () => {
    const project = createProject({ name: "Only" });
    linkEntity("workspace", "ws_1", project.id);
    expect(resolveFlowProviderProjectId(provider())).toBe(project.id);
  });

  /**
   * Two memberships and no declaration is ambiguous, and guessing would run
   * the provider against the wrong project's resources. Refused by name.
   */
  it("refuses when the workspace belongs to more than one project and none is declared", () => {
    const first = createProject({ name: "First" });
    const second = createProject({ name: "Second" });
    linkEntity("workspace", "ws_1", [first.id, second.id]);
    expect(() => resolveFlowProviderProjectId(provider())).toThrow("provider_project_required");
  });

  it("falls back to the default project when the workspace belongs to none", () => {
    expect(resolveFlowProviderProjectId(provider())).toBe(DEFAULT_PROJECT_ID);
  });
});

describe("the provider vault binding registry", () => {
  it("answers undefined for a run that has opened nothing", () => {
    expect(getFlowProviderVaultBinding("run_unknown", "billing")).toBeUndefined();
  });

  it("reports nothing released for a run that has opened nothing", async () => {
    await expect(releaseFlowProviderVaultBinding("run_unknown", "billing")).resolves.toBe(false);
  });
});
