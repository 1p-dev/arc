/**
 * An instantiated flow's acceptance run reads the binding overrides it was given, through the real build staging, the
 * real acceptance copy and the real artifact runner (`startArtifactRun` is wrapped, not replaced). In smoke mode the
 * runner prefers the copy's `bindings.smoke.json` over its `bindings.json`, so overrides merged only into
 * `bindings.json` were never what the acceptance ran on.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../player-one-db/orchestration-store.js";
import { removeFlowBuildArtifactDirectory, setFlowBuildArtifactRootForTests } from "../builds/artifacts.js";
import { createFlowBuild } from "../builds/registry.js";
import type { FlowRun } from "../lib/types.js";

const seen = vi.hoisted(() => ({ out: "", configPaths: [] as Array<string | undefined> }));

vi.mock("./artifact-runner.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./artifact-runner.js")>();
  return {
    ...actual,
    startArtifactRun: async (params: Parameters<typeof actual.startArtifactRun>[0]): Promise<FlowRun> => {
      seen.configPaths.push(params.artifact.acceptanceConfigPath);
      const run = await actual.startArtifactRun(params);
      // The acceptance copy lives only while acceptance runs: wait for the artifact inside it.
      await vi.waitFor(() => expect(existsSync(seen.out)).toBe(true), { timeout: 20_000, interval: 50 });
      return run;
    },
  };
});

const { runFlowInstantiate } = await import("./build-patch.js");
const { startFlowRuntimeLocalBridge } = await import("./local-bridge.js");

let root = "";

beforeEach(async () => {
  await startFlowRuntimeLocalBridge(new Map());
  root = mkdtempSync(join(tmpdir(), "flow-instantiate-acceptance-"));
  setOrchestrationDbPathForTests(join(root, "orchestration.db"));
  setFlowBuildArtifactRootForTests(join(root, "builds"));
  seen.out = join(root, "config-seen.json");
  seen.configPaths = [];
});

afterEach(() => {
  setFlowBuildArtifactRootForTests(null);
  closeOrchestrationDb();
  removeFlowBuildArtifactDirectory(join(root, "builds"));
  rmSync(root, { recursive: true, force: true });
});

/** An accepted source flow whose artifact copies the config the runner hands it to `seen.out`, and exits. */
function acceptedSourceFlow(files: Record<string, Buffer> = {}): void {
  const sourceDir = join(root, "flows", "source");
  mkdirSync(sourceDir, { recursive: true });
  const flowPath = join(sourceDir, "FLOW.md");
  writeFileSync(flowPath, "# Flow: source\n\n## Steps\n\n### Start\n\nReturn.\n", "utf8");
  writeFileSync(
    join(sourceDir, "artifact.mjs"),
    [
      'import { copyFileSync, writeFileSync } from "node:fs";',
      "const config = process.env.FLOWDOWN_FLOW_CONFIG_PATH;",
      `if (config) copyFileSync(config, ${JSON.stringify(seen.out)}); else writeFileSync(${JSON.stringify(seen.out)}, "none");`,
      "process.exit(0);",
      "",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(join(sourceDir, "bindings.json"), `${JSON.stringify({ threshold: 1, list: "ops" })}\n`, "utf8");
  // The source's own smoke bindings: an instantiate's acceptance must read its overrides instead.
  writeFileSync(join(sourceDir, "bindings.smoke.json"), `${JSON.stringify({ threshold: 0, list: "smoke" })}\n`, "utf8");
  for (const [name, bytes] of Object.entries(files)) {
    writeFileSync(join(sourceDir, name), bytes);
  }
  createFlowBuild({
    workspaceId: "workspace",
    flowName: "source",
    flowPath,
    artifact: { command: process.execPath, args: ["artifact.mjs"], cwd: sourceDir },
    compileReport: { smokeRuns: [{ name: "instantiate", input: {} }] },
    status: "built",
  });
}

/** Runs the instantiate; its outcome (the artifact saves no result) is not what these tests check. */
async function instantiate(bindings?: Record<string, unknown>): Promise<void> {
  await runFlowInstantiate({
    workspaceId: "workspace",
    sourceFlowName: "source",
    newFlowName: "variant",
    bindings,
    smokeTimeoutMs: 1_000,
  }).catch(() => undefined);
}

describe("flow instantiate acceptance", () => {
  it("runs the acceptance on the binding overrides, not the source's smoke bindings", async () => {
    acceptedSourceFlow();

    await instantiate({ threshold: 7 });

    const config = JSON.parse(readFileSync(seen.out, "utf8")) as { threshold: number; list: string };
    expect(config).toEqual({ threshold: 7, list: "ops" });
    expect(seen.configPaths).toHaveLength(1);
    expect(seen.configPaths[0]).toMatch(/[\\/]\.bindings\.patch-[a-f0-9-]+\.json$/);
    // The staged config went with the acceptance copy.
    expect(existsSync(seen.configPaths[0] ?? "")).toBe(false);
  });

  it("keeps the source's smoke bindings when no overrides are given", async () => {
    acceptedSourceFlow();

    await instantiate();

    expect(seen.configPaths).toEqual([undefined]);
    const config = JSON.parse(readFileSync(seen.out, "utf8")) as { threshold: number; list: string };
    expect(config).toEqual({ threshold: 0, list: "smoke" });
  });

  it.each(["FLOW.md", "bindings.json", "REVIEW.md"])(
    "refuses an accepted %s that is not UTF-8, and leaves no new flow behind",
    async (file) => {
      const texts: Record<string, string> = {
        "FLOW.md": "# Flow: source\n\n## Steps\n\n### Start\n\nCaf\u00e9.\n",
        "bindings.json": '{"threshold":1,"list":"caf\u00e9"}\n',
        "REVIEW.md": "# Review\n\ncaf\u00e9\n",
      };
      const bytes = Buffer.from(texts[file] ?? "", "latin1");
      const sourceFile = join(root, "flows", "source", file);
      acceptedSourceFlow({ [file]: bytes });

      await expect(
        runFlowInstantiate({
          workspaceId: "workspace",
          sourceFlowName: "source",
          newFlowName: "variant",
          bindings: { threshold: 9 },
          smokeTimeoutMs: 1_000,
        }),
      ).rejects.toMatchObject({ code: "file_not_utf8", message: expect.stringContaining(file) });

      expect(existsSync(join(root, "flows", "variant"))).toBe(false);
      expect(readFileSync(sourceFile).equals(bytes)).toBe(true);
    },
  );
});
