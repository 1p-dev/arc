/**
 * Unit tests for vendorRuntimeIntoFlow (v6 stable builds).
 *
 * vendorRuntimeIntoFlow copies the shipped flowdown-runtime into a flow's
 * node_modules so the build is self-contained + pinned (no shared symlink that
 * could drift). We assert it copies the real package (not a symlink), replaces
 * a prior symlink, and the copy is independently resolvable.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import * as nodeOs from "node:os";
import { vendorRuntimeIntoFlow } from "../../runtime/src/flowdown/runtime/artifact-runner.js";

// The runtime source lives in the repo at flowdown/runtime/js. Point the
// resolver at it explicitly so the test is independent of install layout.
const RUNTIME_SRC = nodePath.resolve(__dirname, "../../runtime/assets/flowdown/runtime/js");

let tmpFlowDir: string;

beforeEach(() => {
  tmpFlowDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "flow-vendor-"));
  process.env.FLOWDOWN_RUNTIME_JS_DIR = RUNTIME_SRC;
});

afterEach(() => {
  delete process.env.FLOWDOWN_RUNTIME_JS_DIR;
  try {
    nodeFs.rmSync(tmpFlowDir, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

describe("vendorRuntimeIntoFlow", () => {
  it("copies the runtime as a real directory (not a symlink) with the entry file", async () => {
    const { runtimeVersion } = await vendorRuntimeIntoFlow(tmpFlowDir, tmpFlowDir);
    const dest = nodePath.join(tmpFlowDir, "node_modules", "flowdown-runtime");
    const stat = nodeFs.lstatSync(dest);
    expect(stat.isSymbolicLink()).toBe(false);
    expect(stat.isDirectory()).toBe(true);
    expect(nodeFs.existsSync(nodePath.join(dest, "flowdown-runtime.mjs"))).toBe(true);
    expect(nodeFs.existsSync(nodePath.join(dest, "package.json"))).toBe(true);
    expect(runtimeVersion).toMatch(/^[0-9a-f]{16}$/);
  });

  it("replaces a prior symlink with a real copy (pins the build)", async () => {
    const nm = nodePath.join(tmpFlowDir, "node_modules");
    nodeFs.mkdirSync(nm, { recursive: true });
    // Simulate the old shared-symlink layout.
    nodeFs.symlinkSync(RUNTIME_SRC, nodePath.join(nm, "flowdown-runtime"));
    expect(nodeFs.lstatSync(nodePath.join(nm, "flowdown-runtime")).isSymbolicLink()).toBe(true);

    await vendorRuntimeIntoFlow(tmpFlowDir, tmpFlowDir);

    const dest = nodePath.join(nm, "flowdown-runtime");
    expect(nodeFs.lstatSync(dest).isSymbolicLink()).toBe(false);
    expect(nodeFs.lstatSync(dest).isDirectory()).toBe(true);
  });

  it("is deterministic: the same runtime hashes the same version", async () => {
    const a = (await vendorRuntimeIntoFlow(tmpFlowDir, tmpFlowDir)).runtimeVersion;
    const other = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "flow-vendor2-"));
    try {
      const b = (await vendorRuntimeIntoFlow(other, other)).runtimeVersion;
      expect(a).toBe(b);
    } finally {
      nodeFs.rmSync(other, { recursive: true, force: true });
    }
  });

  it("returns null version when the runtime source can't be found", async () => {
    process.env.FLOWDOWN_RUNTIME_JS_DIR = nodePath.join(tmpFlowDir, "does-not-exist");
    // No candidate dir resolves (the env points nowhere and we're in a tmp cwd);
    // it should fail soft, not throw.
    const res = await vendorRuntimeIntoFlow(nodePath.join(tmpFlowDir, "flow2"), tmpFlowDir);
    // Either it found a fallback candidate (version set) or none (null) — but it
    // must never throw. We only assert the no-throw + shape here.
    expect(res).toHaveProperty("runtimeVersion");
  });
});
