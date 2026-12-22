/**
 * A config patch's acceptance run reads the patched bindings through the real artifact runner (`startArtifactRun`, not
 * mocked): the runner takes an acceptance config only under a staged `.bindings.patch-<uuid>.json` name, so a patch
 * pointing it at `bindings.json` failed every acceptance with "invalid staged Flowdown acceptance config path".
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../player-one-db/orchestration-store.js";
import { setFlowBuildArtifactRootForTests, stageFlowBuildArtifact } from "../builds/artifacts.js";
import { startArtifactRun } from "./artifact-runner.js";
import { stagePatchedAcceptanceConfig } from "./build-patch.js";
import { withFlowBuildAcceptanceCopy } from "./build-run.js";
import { startFlowRuntimeLocalBridge } from "./local-bridge.js";

let root = "";

beforeEach(async () => {
  await startFlowRuntimeLocalBridge(new Map());
  root = mkdtempSync(join(tmpdir(), "flow-patch-acceptance-"));
  setOrchestrationDbPathForTests(join(root, "orchestration.db"));
  setFlowBuildArtifactRootForTests(join(root, "builds"));
});

afterEach(() => {
  setFlowBuildArtifactRootForTests(null);
  closeOrchestrationDb();
  rmSync(root, { recursive: true, force: true });
});

/** A flow folder whose artifact copies the config the runner hands it to `out`, and exits. */
function flowFolder(out: string): { workspaceRoot: string; flowDir: string } {
  const workspaceRoot = join(root, "workspace");
  const flowDir = join(workspaceRoot, "flows", "demo");
  mkdirSync(flowDir, { recursive: true });
  writeFileSync(join(flowDir, "FLOW.md"), "# Flow: demo\n", "utf8");
  writeFileSync(
    join(flowDir, "artifact.mjs"),
    [
      'import { copyFileSync, writeFileSync } from "node:fs";',
      "const config = process.env.FLOWDOWN_FLOW_CONFIG_PATH;",
      `if (config) copyFileSync(config, ${JSON.stringify(out)}); else writeFileSync(${JSON.stringify(out)}, "none");`,
      "process.exit(0);",
      "",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(join(flowDir, "bindings.json"), `${JSON.stringify({ threshold: 1 })}\n`, "utf8");
  // The smoke bindings a build's own acceptance reads: a patch's acceptance must read the patch instead.
  writeFileSync(join(flowDir, "bindings.smoke.json"), `${JSON.stringify({ threshold: 0 })}\n`, "utf8");
  return { workspaceRoot, flowDir };
}

async function acceptanceRun(
  out: string,
  flowDir: string,
  workspaceRoot: string,
  artifactFor: (
    artifact: Parameters<typeof stagePatchedAcceptanceConfig>[0],
    cwd: string,
  ) => ReturnType<typeof stagePatchedAcceptanceConfig>,
) {
  const staged = await stageFlowBuildArtifact(
    { command: process.execPath, args: ["artifact.mjs"], cwd: flowDir },
    flowDir,
    { workspaceRoot },
  );
  try {
    writeFileSync(join(staged.stagingCwd, "bindings.json"), `${JSON.stringify({ threshold: 7 })}\n`, "utf8");
    return await withFlowBuildAcceptanceCopy(staged, async (artifact, cwd) => {
      const run = await startArtifactRun({
        workspaceId: "ws-patch",
        flowName: "demo",
        flowPath: join(flowDir, "FLOW.md"),
        artifact: {
          ...artifactFor(artifact, cwd),
          env: { FLOWDOWN_TEST_MODE: "1", FLOWDOWN_ACCEPTANCE_SMOKE: "1" },
        },
        shape: "state-machine",
        input: {},
        agentId: "passthrough",
        triggeredBy: { kind: "validation", ref: "flow.build.acceptance_smoke" },
      });
      // The copy lives only while acceptance runs: wait for the artifact inside it, as the smoke does.
      await vi.waitFor(() => expect(existsSync(out)).toBe(true), { timeout: 20_000, interval: 50 });
      return { run, cwd };
    });
  } finally {
    staged.discard();
  }
}

describe("flow config patch acceptance", () => {
  it("runs the acceptance smoke on the patched bindings, staged where the runner takes them", async () => {
    const out = join(root, "config-seen.json");
    const { workspaceRoot, flowDir } = flowFolder(out);
    const patched = `${JSON.stringify({ threshold: 7 })}\n`;

    const { run, cwd } = await acceptanceRun(out, flowDir, workspaceRoot, (artifact, acceptanceCwd) =>
      stagePatchedAcceptanceConfig(artifact, acceptanceCwd, patched),
    );

    expect(run.id).toBeTruthy();
    expect(readFileSync(out, "utf8")).toBe(patched);
    // The acceptance copy, and the staged config in it, are gone once acceptance ends.
    expect(existsSync(cwd)).toBe(false);
  });

  it("is refused by the runner when the acceptance config is the copy's own bindings.json (as before the fix)", async () => {
    const out = join(root, "unused.json");
    const { workspaceRoot, flowDir } = flowFolder(out);
    await expect(
      acceptanceRun(out, flowDir, workspaceRoot, (artifact, acceptanceCwd) => ({
        ...artifact,
        acceptanceConfigPath: join(acceptanceCwd, "bindings.json"),
      })),
    ).rejects.toThrow("invalid staged Flowdown acceptance config path");
  });
});
