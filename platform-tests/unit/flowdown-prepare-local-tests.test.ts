/**
 * `flowdown_prepare_local_tests` replaces a flow directory's vendored
 * flowdown-runtime with the runtime's shipped one before local business and
 * scenario tests, so an older pinned harness cannot make a correct artifact
 * look broken. 116 lines, and two cases before this: the happy path and one
 * refusal. Chunk 17, lane 17B -- the pins are written against the plugin copy
 * and repointed with it, so a failure after the move is the move.
 */

import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The vendor call, passed straight through unless a case says otherwise.
 *
 * The gateway-cannot-find-its-runtime branch is unreachable from the env var:
 * `resolveFlowdownRuntimeJsDir` only honours `FLOWDOWN_RUNTIME_JS_DIR` when the
 * directory actually holds `flowdown-runtime.mjs`, and otherwise falls through
 * to module-relative candidates that always hit the repo's own copy. Pointing
 * the variable at nothing therefore prepares successfully, which is worth
 * knowing and is pinned below. So the branch is driven at the seam.
 */
const vendor = vi.hoisted(() => ({ unavailable: false }));

vi.mock("../../runtime/src/flowdown/runtime/artifact-runner.js", async (importOriginal) => {
  const actual = await importOriginal<Record<string, any>>();
  return {
    ...actual,
    vendorRuntimeIntoFlow: (flowDir: string, within: string) =>
      vendor.unavailable ? { runtimeVersion: null } : actual.vendorRuntimeIntoFlow(flowDir, within),
  };
});

const { createFlowdownPrepareLocalTestsTool } = await import(
  "../../runtime/src/agents/tools/flowdown/flowdown-prepare-local-tests.js"
);

/** Every result is one JSON text part. */
async function prepare(
  params: Record<string, unknown>,
  workspaceDir?: string,
): Promise<Record<string, any>> {
  const tool = createFlowdownPrepareLocalTestsTool(workspaceDir ?? root);
  const result = await tool.execute("prepare", params);
  return JSON.parse(result.content[0].text);
}

/** A flow directory the tool will accept: a FLOW.md is all it looks for. */
function seedFlow(...segments: string[]): string {
  const flowDir = join(root, ...segments);
  mkdirSync(flowDir, { recursive: true });
  writeFileSync(join(flowDir, "FLOW.md"), "# Flow: example\n");
  return flowDir;
}

const runtimeSource = join(__dirname, "../../runtime/assets/flowdown/runtime/js");
let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "flowdown-prepare-local-tests-"));
  process.env.FLOWDOWN_RUNTIME_JS_DIR = runtimeSource;
  vendor.unavailable = false;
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

describe("flowdown_prepare_local_tests: what it will and will not take", () => {
  it.each([
    ["the parameter is absent", {}],
    ["it is an empty string", { flowPath: "" }],
    ["it is only whitespace", { flowPath: "   " }],
    ["it is not a string", { flowPath: 42 }],
  ])("refuses before touching the disk when %s", async (_label, params) => {
    expect(await prepare(params)).toEqual({ error: "missing_flowPath", prepared: false });
  });

  /**
   * Accepting the directory as well as the file is the whole ergonomics of the
   * tool: the agent has just been handed a flow directory by a build, and
   * making it append `/FLOW.md` is a step it will get wrong.
   */
  it("accepts the flow DIRECTORY, not only its FLOW.md", async () => {
    const flowDir = seedFlow("flows", "by-directory");
    expect(await prepare({ flowPath: flowDir })).toMatchObject({
      prepared: true,
      flowDir,
      runtimePath: join(flowDir, "node_modules", "flowdown-runtime"),
    });
  });

  it("resolves a path relative to the workspace root", async () => {
    const flowDir = seedFlow("flows", "relative");
    expect(await prepare({ flowPath: "flows/relative" })).toMatchObject({
      prepared: true,
      flowDir,
    });
  });

  /**
   * A file that exists but is not FLOW.md. The refusal is thrown INSIDE the
   * stat block, so it arrives on the same branch as a missing path and carries
   * the resolved path with it.
   */
  it("refuses a file in the flow directory that is not FLOW.md", async () => {
    const flowDir = seedFlow("flows", "wrong-file");
    const notes = join(flowDir, "notes.md");
    writeFileSync(notes, "# notes\n");
    expect(await prepare({ flowPath: notes })).toEqual({
      error: "flow_path_must_reference_FLOW_md_or_its_directory",
      prepared: false,
      path: notes,
    });
  });

  /** A directory with no FLOW.md is the second half of the same refusal. */
  it("refuses a directory that holds no FLOW.md", async () => {
    const empty = join(root, "flows", "not-a-flow");
    mkdirSync(empty, { recursive: true });
    expect(await prepare({ flowPath: empty })).toEqual({
      error: "flow_path_must_reference_FLOW_md_or_its_directory",
      prepared: false,
      path: empty,
    });
  });

  /**
   * A path that is not there at all fails at the stat, and the tool reports the
   * system error rather than dressing it as a flow-shape problem: a missing
   * directory and a wrongly-shaped one are different things to fix.
   */
  it("reports a path that does not exist as the stat failure it is", async () => {
    const missing = join(root, "flows", "ghost");
    const payload = await prepare({ flowPath: missing });
    expect(payload).toMatchObject({ prepared: false, path: missing });
    expect(payload.error).toContain("ENOENT");
  });
});

describe("flowdown_prepare_local_tests: vendoring the runtime", () => {
  /**
   * The point of the tool. A flow directory that has never been prepared gets a
   * complete runtime, not just the entry file -- the scenario runner underneath
   * is what the local tests actually execute.
   */
  it("vendors a complete runtime into a directory that has none", async () => {
    const flowDir = seedFlow("flows", "fresh");
    const payload = await prepare({ flowPath: flowDir });
    expect(payload).toMatchObject({
      prepared: true,
      runtimeVersion: expect.stringMatching(/^[a-f0-9]{16}$/),
      error: null,
    });
    const vendored = join(flowDir, "node_modules", "flowdown-runtime");
    expect(existsSync(join(vendored, "flowdown-runtime.mjs"))).toBe(true);
    expect(readFileSync(join(vendored, "lib", "scenario-runner.mjs"), "utf8")).toContain(
      "export class ScenarioRunner",
    );
  });

  /**
   * The version is the SHIPPED runtime's, so two flows prepared from one
   * runtime agree. If it were derived from the destination, a stale copy would
   * report its own staleness as a fresh version and the tool would be useless.
   */
  it("reports the same version for every flow it prepares", async () => {
    const first = await prepare({ flowPath: seedFlow("flows", "one") });
    const second = await prepare({ flowPath: seedFlow("flows", "two") });
    expect(first.runtimeVersion).toBe(second.runtimeVersion);
  });

  /**
   * The vendor is a REPLACE, not a merge: a file left behind by an older
   * runtime would be importable and would shadow nothing, which is exactly the
   * stale-harness failure this tool exists to prevent.
   */
  it("removes a file the previous runtime left behind", async () => {
    const flowDir = seedFlow("flows", "stale");
    const vendored = join(flowDir, "node_modules", "flowdown-runtime");
    mkdirSync(vendored, { recursive: true });
    writeFileSync(join(vendored, "removed-in-a-later-version.mjs"), "export const gone = 1;\n");

    expect(await prepare({ flowPath: flowDir })).toMatchObject({ prepared: true });
    expect(existsSync(join(vendored, "removed-in-a-later-version.mjs"))).toBe(false);
    // The control: the replacement really did land in the same directory.
    expect(existsSync(join(vendored, "flowdown-runtime.mjs"))).toBe(true);
  });

  /** A sibling package under node_modules is not the tool's to touch. */
  it("leaves the rest of node_modules alone", async () => {
    const flowDir = seedFlow("flows", "siblings");
    const sibling = join(flowDir, "node_modules", "something-else");
    mkdirSync(sibling, { recursive: true });
    writeFileSync(join(sibling, "index.mjs"), "export const kept = 1;\n");

    expect(await prepare({ flowPath: flowDir })).toMatchObject({ prepared: true });
    expect(readFileSync(join(sibling, "index.mjs"), "utf8")).toBe("export const kept = 1;\n");
  });

  /**
   * When the gateway cannot find its own shipped runtime the tool says so
   * rather than reporting a successful preparation of nothing -- an agent that
   * believed it would run its scenarios against whatever was already there.
   */
  it("reports an unavailable runtime instead of a silent success", async () => {
    const flowDir = seedFlow("flows", "no-runtime");
    vendor.unavailable = true;
    expect(await prepare({ flowPath: flowDir })).toMatchObject({
      prepared: false,
      flowDir,
      runtimeVersion: null,
      runtimePath: null,
      error: "current_flowdown_runtime_unavailable",
    });
    expect(existsSync(join(flowDir, "node_modules", "flowdown-runtime"))).toBe(false);

    // The control the assertion above needs: the SAME flow directory in the
    // SAME fixture is prepared once the runtime is available again, so "nothing
    // was vendored" is a decision and not an unwritable directory.
    vendor.unavailable = false;
    expect(await prepare({ flowPath: flowDir })).toMatchObject({ prepared: true });
    expect(existsSync(join(flowDir, "node_modules", "flowdown-runtime"))).toBe(true);
  });

  /**
   * The resolver's own behaviour, pinned because it is surprising and it cost a
   * pin to find out: `FLOWDOWN_RUNTIME_JS_DIR` is not an override, it is a
   * FIRST CANDIDATE, and it is skipped unless it holds `flowdown-runtime.mjs`.
   * A test that points it at an empty directory expecting failure gets a
   * successful preparation from a module-relative fallback instead -- the same
   * "a path resolver's behaviour is a function of its location" lesson that
   * #584 was.
   */
  it("ignores a runtime dir override that does not hold the runtime", async () => {
    const flowDir = seedFlow("flows", "bad-override");
    process.env.FLOWDOWN_RUNTIME_JS_DIR = join(root, "empty-override");
    mkdirSync(join(root, "empty-override"), { recursive: true });
    expect(await prepare({ flowPath: flowDir })).toMatchObject({
      prepared: true,
      runtimeVersion: expect.stringMatching(/^[a-f0-9]{16}$/),
    });
  });
});

/**
 * The fourth tool in the family with the refusal leak fixed in 9b0776015 and
 * 74a817615. `error` is the code slot in this tool -- every other refusal it
 * returns puts a snake_case code there -- so a workspace refusal that wrote its
 * whole message into that field handed prose to a caller branching on a code.
 */
describe("flowdown_prepare_local_tests: a workspace refusal", () => {
  it("puts the code in the error field and the sentence beside it", async () => {
    const payload = await prepare({
      flowPath: "flows/a/FLOW.md",
      workspaceId: "ws_does_not_exist",
    });
    expect(payload).toMatchObject({ prepared: false, error: "workspace_not_found_or_inaccessible" });
    expect(payload.message).toContain('No Workspace called "ws_does_not_exist" is visible');
    expect(payload.message).toContain("workspace_list");
    expect(payload.error).not.toContain(" ");
  });

  /**
   * The control: the same tool on the same fixture still reports its OWN codes
   * in the same field, so `error` did not quietly become a message slot.
   */
  it("control: its own refusals still name a code in that field", async () => {
    expect(await prepare({ flowPath: "" })).toEqual({
      error: "missing_flowPath",
      prepared: false,
    });
  });
});
