/**
 * Characterisation pins for the shape-executor registry and the immutable
 * artifact-directory predicate (chunk 17, series 17i). Neither had a test.
 *
 * The registry is what turns a run's recorded shape into the code that runs
 * it. Its empty case THROWS, and the throw reaches the caller as a failure to
 * start the run at all -- which is why its fallback rule matters: an unknown or
 * missing shape resolves to the default rather than failing, so legacy rows and
 * builds compiled before the shape column keep running.
 *
 * `isImmutableFlowBuildArtifactDirectory` decides whether a directory is an
 * accepted, read-only snapshot under the builds root. Read too widely it would
 * treat someone else's directory as ours and make it writable; read too
 * narrowly, a promoted snapshot is edited in place.
 *
 * Subjects: `easyclaw/src/flowdown/runtime/shape-executor.ts` and
 * `easyclaw/src/flowdown/builds/artifacts.ts`. The executor map lives on a
 * process-wide slot, which is why the empty-registry case above is a real
 * state rather than a hypothetical one.
 */

import * as nodePath from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  flowBuildArtifactRoot,
  isImmutableFlowBuildArtifactDirectory,
  setFlowBuildArtifactRootForTests,
} from "../../easyclaw/src/flowdown/builds/artifacts.js";
import {
  getShapeExecutor,
  hasShapeExecutor,
  registerShapeExecutor,
  type FlowShapeExecutor,
} from "../../easyclaw/src/flowdown/runtime/shape-executor.js";

const executor = (shape: string): FlowShapeExecutor =>
  ({ shape, start: async () => ({}), resume: async () => ({}) }) as never;

describe("the shape-executor registry", () => {
  it("throws when nothing is registered, and names the shape it wanted", () => {
    // Importing this module alone registers nothing; the runner is what
    // registers the state-machine executor at load. This is the state a
    // second module graph would be in.
    expect(() => getShapeExecutor("state-machine" as never)).toThrow(
      /no flow shape executor registered .*state-machine/,
    );
  });

  it("resolves a registered shape", () => {
    registerShapeExecutor(executor("state-machine"));
    expect(getShapeExecutor("state-machine" as never).shape).toBe("state-machine");
  });

  it("falls back to the default for an unknown, null or missing shape", () => {
    // The compatibility rule: rows written before the shape column, and builds
    // whose shape the compiler never stamped, still run.
    registerShapeExecutor(executor("state-machine"));
    expect(getShapeExecutor("no-such-shape" as never).shape).toBe("state-machine");
    expect(getShapeExecutor(null).shape).toBe("state-machine");
    expect(getShapeExecutor(undefined).shape).toBe("state-machine");
  });

  it("hasShapeExecutor does NOT fall back, which is what makes it useful", () => {
    // getShapeExecutor answers "what will run this"; hasShapeExecutor answers
    // "is this shape actually implemented". Conflating them would report every
    // shape as supported.
    registerShapeExecutor(executor("state-machine"));
    expect(hasShapeExecutor("state-machine" as never)).toBe(true);
    expect(hasShapeExecutor("no-such-shape" as never)).toBe(false);
  });

  it("re-registering a shape replaces it rather than adding a second", () => {
    registerShapeExecutor(executor("state-machine"));
    const replacement = { ...executor("state-machine"), marker: 1 } as never;
    registerShapeExecutor(replacement);
    expect(getShapeExecutor("state-machine" as never)).toBe(replacement);
  });
});

describe("isImmutableFlowBuildArtifactDirectory", () => {
  afterEach(() => {
    setFlowBuildArtifactRootForTests(null);
  });

  it("accepts a flow_build_* directory directly under the builds root", () => {
    setFlowBuildArtifactRootForTests("/builds");
    expect(isImmutableFlowBuildArtifactDirectory("/builds/flow_build_abc")).toBe(true);
    expect(isImmutableFlowBuildArtifactDirectory("/builds/flow_build_abc/nested")).toBe(true);
  });

  it("refuses anything outside the root, however it is spelled", () => {
    setFlowBuildArtifactRootForTests("/builds");
    expect(isImmutableFlowBuildArtifactDirectory("/elsewhere/flow_build_abc")).toBe(false);
    expect(isImmutableFlowBuildArtifactDirectory("/builds/../flow_build_abc")).toBe(false);
    expect(isImmutableFlowBuildArtifactDirectory("/builds/flow_build_abc/../../x")).toBe(false);
  });

  it("refuses the root itself, and a sibling that merely starts with the same name", () => {
    setFlowBuildArtifactRootForTests("/builds");
    expect(isImmutableFlowBuildArtifactDirectory("/builds")).toBe(false);
    // The first segment must START with flow_build_, so a compile scratch
    // directory beside the snapshots is not treated as one.
    expect(isImmutableFlowBuildArtifactDirectory("/builds/compile_abc")).toBe(false);
    expect(isImmutableFlowBuildArtifactDirectory("/builds/notflow_build_abc")).toBe(false);
  });

  it("refuses an empty, blank or absent value rather than resolving it to the root", () => {
    setFlowBuildArtifactRootForTests("/builds");
    expect(isImmutableFlowBuildArtifactDirectory(undefined)).toBe(false);
    expect(isImmutableFlowBuildArtifactDirectory("")).toBe(false);
    expect(isImmutableFlowBuildArtifactDirectory("   ")).toBe(false);
  });

  it("reads the root through the override, so the answer follows the layout", () => {
    setFlowBuildArtifactRootForTests("/one");
    expect(flowBuildArtifactRoot()).toBe("/one");
    expect(isImmutableFlowBuildArtifactDirectory("/one/flow_build_x")).toBe(true);
    setFlowBuildArtifactRootForTests("/two");
    expect(isImmutableFlowBuildArtifactDirectory("/one/flow_build_x")).toBe(false);
    expect(isImmutableFlowBuildArtifactDirectory("/two/flow_build_x")).toBe(true);
  });

  it("falls back to the canon state path when no override is set", () => {
    setFlowBuildArtifactRootForTests(null);
    // Not a literal path: whatever the resolver says, the root ends in the
    // builds directory name and the predicate is consistent with it.
    const root = flowBuildArtifactRoot();
    expect(nodePath.basename(root)).toBe("flowdown-builds");
    expect(isImmutableFlowBuildArtifactDirectory(nodePath.join(root, "flow_build_x"))).toBe(true);
  });
});
