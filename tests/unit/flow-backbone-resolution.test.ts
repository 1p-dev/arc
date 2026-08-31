/**
 * Deploy-77 D2: the backbone resolver anchored its ladder on
 * `typeof __dirname === "string" ? __dirname : null` -- the gateway ships
 * ESM, so the anchor was NULL in production, and every module-relative rung
 * silently vanished. The dead bare-metal $EXT rung had masked that for as
 * long as it existed; ruling R4 removed it, and every conductor run start
 * threw backbone-not-found. Two siblings (the flowdown CLI and runtime-js
 * resolvers) shared the same anchor and survived only on the same masking.
 *
 * The deployed condition is not directly reproducible here: vitest's
 * transform DEFINES `__dirname` for source files. So the anchor is a
 * parameterised helper, and this file drives its ESM arm explicitly.
 */
import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  artifactRunnerModuleDir,
  resolveBackboneDir,
  resolveFlowdownRuntimeJsDir,
  flowdownRuntimeJsDirHoldsRuntime,
} from "../../easyclaw/src/flowdown/runtime/artifact-runner.js";

const repoRoot = nodePath.resolve(nodePath.dirname(fileURLToPath(import.meta.url)), "../..");

let savedBackbonesDir: string | undefined;

beforeEach(() => {
  savedBackbonesDir = process.env.FLOWDOWN_BACKBONES_DIR;
  delete process.env.FLOWDOWN_BACKBONES_DIR;
});

afterEach(() => {
  if (savedBackbonesDir === undefined) delete process.env.FLOWDOWN_BACKBONES_DIR;
  else process.env.FLOWDOWN_BACKBONES_DIR = savedBackbonesDir;
});

describe("the artifact runner's module anchor", () => {
  it("answers the module's own directory under the deployed ESM condition, never null", () => {
    // cjsDirname null IS the deployed condition: an ESM build has no
    // __dirname. The anchor must fall through to import.meta.url, not to
    // nothing -- a null anchor drops every module-relative rung.
    const anchor = artifactRunnerModuleDir(null);
    expect(anchor).toBe(nodePath.join(repoRoot, "easyclaw", "src", "flowdown", "runtime"));
  });

  it("resolves the shipped concierge backbone from the ESM anchor", () => {
    // The whole D2 impact in one call: with the anchor the ESM build gets,
    // the ladder must reach <package root>/assets/flow-backbones.
    const dir = resolveBackboneDir("concierge", artifactRunnerModuleDir(null));
    expect(dir).toBe(
      nodePath.join(repoRoot, "easyclaw", "assets", "flow-backbones", "concierge"),
    );
    expect(nodeFs.existsSync(nodePath.join(dir!, "artifact.mjs"))).toBe(true);
  });

  it("resolves conductor too -- the shape every conductor run start needs", () => {
    const dir = resolveBackboneDir("conductor", artifactRunnerModuleDir(null));
    expect(dir).toBe(
      nodePath.join(repoRoot, "easyclaw", "assets", "flow-backbones", "conductor"),
    );
  });

  it("keeps the bare CJS-only anchor idiom out of the ladder call sites", () => {
    // The class pin: the idiom may appear exactly once, as the helper's own
    // default parameter. A moduleDir built inline from `typeof __dirname`
    // is the deploy-77 defect coming back.
    const src = nodeFs.readFileSync(
      nodePath.join(repoRoot, "easyclaw", "src", "flowdown", "runtime", "artifact-runner.ts"),
      "utf8",
    );
    expect(src).not.toMatch(/moduleDir: typeof __dirname/);
  });

  it("the runtime-js sibling answers through the same anchor", () => {
    // Not a failing pin at any head -- coverage that the sibling still
    // resolves the repository runtime after sharing the fixed anchor.
    const dir = resolveFlowdownRuntimeJsDir();
    expect(dir).not.toBeNull();
    expect(flowdownRuntimeJsDirHoldsRuntime(dir!)).toBe(true);
  });
});
