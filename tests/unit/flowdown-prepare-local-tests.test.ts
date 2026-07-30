import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createFlowdownPrepareLocalTestsTool } from "../../plugin/src/tools/flowdown-prepare-local-tests.js";

const runtimeSource = join(__dirname, "../../flowdown/runtime/js");
let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "flowdown-prepare-local-tests-"));
  process.env.FLOWDOWN_RUNTIME_JS_DIR = runtimeSource;
});

afterEach(() => {
  delete process.env.FLOWDOWN_RUNTIME_JS_DIR;
  rmSync(root, { recursive: true, force: true });
});

describe("flowdown_prepare_local_tests", () => {
  it("replaces a stale local runtime before scenario execution", async () => {
    const flowDir = join(root, "flows", "example");
    const runtimeDir = join(flowDir, "node_modules", "flowdown-runtime");
    mkdirSync(runtimeDir, { recursive: true });
    writeFileSync(join(flowDir, "FLOW.md"), "# Flow: example\n");
    writeFileSync(join(runtimeDir, "flowdown-runtime.mjs"), "stale runtime");

    const result = await createFlowdownPrepareLocalTestsTool(root).execute("prepare", {
      flowPath: join(flowDir, "FLOW.md"),
    });
    const payload = JSON.parse(result.content[0].text);

    expect(payload).toMatchObject({
      prepared: true,
      flowDir,
      runtimeVersion: expect.stringMatching(/^[a-f0-9]{16}$/),
      error: null,
    });
    expect(readFileSync(join(runtimeDir, "flowdown-runtime.mjs"), "utf8")).not.toBe("stale runtime");
    expect(readFileSync(join(runtimeDir, "lib", "scenario-runner.mjs"), "utf8")).toContain(
      "export class ScenarioRunner",
    );
  });

  it("rejects a path that is not a flow directory", async () => {
    const result = await createFlowdownPrepareLocalTestsTool(root).execute("prepare", {
      flowPath: root,
    });
    const payload = JSON.parse(result.content[0].text);

    expect(payload).toMatchObject({
      prepared: false,
      error: "flow_path_must_reference_FLOW_md_or_its_directory",
    });
  });
});
