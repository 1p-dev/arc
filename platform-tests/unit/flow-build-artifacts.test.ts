import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
import {
  assertFlowBuildArtifactIntegrity,
  computeFlowBuildArtifactHash,
  removeFlowBuildArtifactDirectory,
  setFlowBuildArtifactRootForTests,
  stageFlowBuildArtifact,
} from "../../runtime/src/flowdown/builds/artifacts.js";

let root: string;
let sourceDir: string;
let buildsRoot: string;

beforeEach(() => {
  root = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "flow-build-artifact-test-"));
  sourceDir = nodePath.join(root, "workspace", "flows", "sample");
  buildsRoot = nodePath.join(root, "state", "flowdown-builds");
  nodeFs.mkdirSync(sourceDir, { recursive: true });
  nodeFs.writeFileSync(nodePath.join(sourceDir, "artifact.mjs"), "console.log('v1');\n");
  setFlowBuildArtifactRootForTests(buildsRoot);
});

afterEach(() => {
  setFlowBuildArtifactRootForTests(null);
  // A retained snapshot is sealed read-only, directories included, so a plain
  // recursive remove cannot unlink inside it. Unseal the tree the same way the
  // runtime does before dropping the temp root.
  removeFlowBuildArtifactDirectory(buildsRoot);
  nodeFs.rmSync(root, { recursive: true, force: true });
});

describe("immutable Flowdown build artifacts", () => {
  it("promotes a private snapshot and keeps later source edits out", async () => {
    const staged = await stageFlowBuildArtifact({
      command: process.execPath,
      args: ["artifact.mjs"],
      cwd: sourceDir,
    }, sourceDir);
    staged.createAcceptanceCopy().discard();
    nodeFs.writeFileSync(nodePath.join(sourceDir, "artifact.mjs"), "console.log('v2');\n");

    const promoted = staged.promote();
    staged.retain();

    expect(promoted.cwd).toBe(staged.finalCwd);
    expect(promoted.integrityVersion).toBe(2);
    expect(promoted.executableFiles).toEqual([]);
    expect(promoted.integrityHash).toMatch(/^[a-f0-9]{64}$/u);
    expect(nodeFs.readFileSync(nodePath.join(promoted.cwd!, "artifact.mjs"), "utf8"))
      .toContain("v1");
    expect(() => assertFlowBuildArtifactIntegrity(promoted)).not.toThrow();
  });

  it("runs acceptance from a disposable copy and promotes only the unexecuted candidate", async () => {
    const staged = await stageFlowBuildArtifact({
      command: process.execPath,
      args: ["artifact.mjs"],
      cwd: sourceDir,
    }, sourceDir);
    const acceptanceCopy = staged.createAcceptanceCopy();
    nodeFs.writeFileSync(
      nodePath.join(acceptanceCopy.cwd, "artifact.mjs"),
      "console.log('self-modified');\n",
    );

    expect(() => staged.promote()).toThrow(/acceptance copy is active/i);
    acceptanceCopy.discard();
    const promoted = staged.promote();
    staged.retain();

    expect(nodeFs.readFileSync(nodePath.join(promoted.cwd!, "artifact.mjs"), "utf8"))
      .toContain("v1");
    expect(() => assertFlowBuildArtifactIntegrity(promoted)).not.toThrow();
  });

  it("refuses promotion when the candidate changes after its acceptance snapshot", async () => {
    const staged = await stageFlowBuildArtifact({
      command: process.execPath,
      args: ["artifact.mjs"],
      cwd: sourceDir,
    }, sourceDir);
    staged.createAcceptanceCopy().discard();
    nodeFs.writeFileSync(
      nodePath.join(staged.stagingCwd, "artifact.mjs"),
      "console.log('changed after acceptance');\n",
    );

    expect(() => staged.promote()).toThrow(/changed after its acceptance snapshot/i);
    staged.discard();
    expect(nodeFs.existsSync(staged.finalCwd)).toBe(false);
  });

  it("detects drift in a promoted snapshot and can discard a read-only tree", async () => {
    const staged = await stageFlowBuildArtifact({
      command: process.execPath,
      args: ["artifact.mjs"],
      cwd: sourceDir,
    }, sourceDir);
    staged.createAcceptanceCopy().discard();
    const promoted = staged.promote();
    const artifactPath = nodePath.join(promoted.cwd!, "artifact.mjs");
    nodeFs.chmodSync(artifactPath, 0o644);
    nodeFs.writeFileSync(artifactPath, "console.log('changed');\n");

    expect(() => assertFlowBuildArtifactIntegrity(promoted)).toThrow(/bytes changed after acceptance/i);
    staged.discard();
    expect(nodeFs.existsSync(staged.finalCwd)).toBe(false);
  });

  it("rejects an absolute executable argument outside artifact.cwd", async () => {
    const outside = nodePath.join(root, "outside.mjs");
    nodeFs.writeFileSync(outside, "console.log('outside');\n");

    await expect(stageFlowBuildArtifact({
      command: process.execPath,
      args: [outside],
      cwd: sourceDir,
    }, sourceDir)).rejects.toThrow(/escapes artifact\.cwd/i);
  });

  it("rejects relative command and acceptance-config escapes", async () => {
    await expect(stageFlowBuildArtifact({
      command: "../outside.sh",
      args: [],
      cwd: sourceDir,
    }, sourceDir)).rejects.toThrow(/command escapes artifact\.cwd/i);

    await expect(stageFlowBuildArtifact({
      command: process.execPath,
      args: ["artifact.mjs"],
      cwd: sourceDir,
      acceptanceConfigPath: "../outside.json",
    }, sourceDir)).rejects.toThrow(/acceptance config escapes artifact\.cwd/i);
  });

  it("rejects extensionless executable escapes and nested artifact cwd", async () => {
    await expect(stageFlowBuildArtifact({
      command: "../outside-runner",
      args: [],
      cwd: sourceDir,
    }, sourceDir)).rejects.toThrow(/command escapes artifact\.cwd/i);

    await expect(stageFlowBuildArtifact({
      command: process.execPath,
      args: ["../outside-payload"],
      cwd: sourceDir,
    }, sourceDir)).rejects.toThrow(/argument escapes artifact\.cwd/i);

    const nested = nodePath.join(sourceDir, "dist");
    nodeFs.mkdirSync(nested);
    nodeFs.writeFileSync(nodePath.join(nested, "artifact.mjs"), "console.log('nested');\n");
    await expect(stageFlowBuildArtifact({
      command: process.execPath,
      args: ["artifact.mjs"],
      cwd: nested,
    }, sourceDir)).rejects.toThrow(/cwd must equal the flow artifact directory/i);
  });

  it("accepts a candidate reached through a link that stays in the Workspace, and refuses one that escapes", async () => {
    // A link whose target is inside the Workspace is a naming detail, not an
    // escape: this is the shape of every path on a migrated install, where the
    // Player One-name alias sits on the home component (mai, 2026-09-14).
    const workspaceRoot = nodePath.join(root, "workspace");
    const linkedRoot = nodePath.join(root, "workspace", "linked-flow");
    nodeFs.symlinkSync(sourceDir, linkedRoot, process.platform === "win32" ? "junction" : "dir");
    const staged = await stageFlowBuildArtifact({
      command: process.execPath,
      args: ["artifact.mjs"],
      cwd: linkedRoot,
    }, linkedRoot, { workspaceRoot });
    staged.createAcceptanceCopy().discard();
    staged.discard();

    // A link that leaves the Workspace is still an escape and still refused.
    const outsideFlows = nodePath.join(root, "outside-flows");
    const ancestorFlow = nodePath.join(outsideFlows, "ancestor-flow");
    nodeFs.mkdirSync(ancestorFlow, { recursive: true });
    nodeFs.writeFileSync(nodePath.join(ancestorFlow, "artifact.mjs"), "console.log('outside');\n");
    const linkedFlows = nodePath.join(workspaceRoot, "linked-flows");
    nodeFs.symlinkSync(outsideFlows, linkedFlows, process.platform === "win32" ? "junction" : "dir");
    const throughLinkedAncestor = nodePath.join(linkedFlows, "ancestor-flow");
    await expect(stageFlowBuildArtifact({
      command: process.execPath,
      args: ["artifact.mjs"],
      cwd: throughLinkedAncestor,
    }, throughLinkedAncestor, { workspaceRoot })).rejects.toThrow(/resolves outside its Workspace/i);
  });

  it("rejects a symlinked child tree", async () => {
    const outsideDirectory = nodePath.join(root, "outside-tree");
    nodeFs.mkdirSync(outsideDirectory);
    nodeFs.writeFileSync(nodePath.join(outsideDirectory, "secret"), "outside\n");
    nodeFs.symlinkSync(
      outsideDirectory,
      nodePath.join(sourceDir, "linked-child"),
      process.platform === "win32" ? "junction" : "dir",
    );
    await expect(stageFlowBuildArtifact({
      command: process.execPath,
      args: ["artifact.mjs"],
      cwd: sourceDir,
    }, sourceDir)).rejects.toThrow(/do not allow symbolic links/i);
  });

  it("seals canonical executable intent independently of host file modes", () => {
    const contentOnly = computeFlowBuildArtifactHash(sourceDir, {
      version: 2,
      executableFiles: [],
    });
    const executable = computeFlowBuildArtifactHash(sourceDir, {
      version: 2,
      executableFiles: ["artifact.mjs"],
    });

    expect(executable).not.toBe(contentOnly);
    expect(computeFlowBuildArtifactHash(sourceDir, {
      version: 2,
      executableFiles: ["artifact.mjs"],
    })).toBe(executable);
  });
});
