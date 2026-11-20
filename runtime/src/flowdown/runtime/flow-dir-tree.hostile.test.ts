import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Flowdown's recursive copies and deletes on a flow folder, which lives in a workspace an agent can write (#151):
 * `flow_instantiate`'s copy of an accepted snapshot into a new flow folder and its removal when the new flow is
 * refused, the runtime vendored into `<flow>/node_modules/flowdown-runtime`, and the build's staging copy of the flow
 * folder into the state dir's build store. Each used `cpSync` or `rmSync` with `recursive: true`, which walk by joined
 * path, so a folder an agent swapped for a link mid-walk was followed. The swap here is made from inside the call the
 * walk is about to make, on Linux, where the walk holds descriptors.
 */

const hook = vi.hoisted(() => ({
  before: undefined as undefined | ((op: string, target: string) => void),
  /** Called before `realpathSync(target)`: where each walk reads the real path of the folder it is about to pin. */
  realpath: undefined as undefined | ((target: string) => void),
  /** Called before `mkdirSync(target)`: the staging copy makes the build store between its checks and its pin. */
  mkdir: undefined as undefined | ((target: string) => void),
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const realpathSync = Object.assign(
    (...args: Parameters<typeof actual.realpathSync>) => {
      hook.realpath?.(String(args[0]));
      return actual.realpathSync(...args);
    },
    { native: actual.realpathSync.native },
  ) as typeof actual.realpathSync;
  const mkdirSync = ((...args: Parameters<typeof actual.mkdirSync>) => {
    hook.mkdir?.(String(args[0]));
    return actual.mkdirSync(...args);
  }) as typeof actual.mkdirSync;
  return { ...actual, realpathSync, mkdirSync, default: { ...actual, realpathSync, mkdirSync } };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  function wrap<A extends unknown[], R>(op: string, fn: (...args: A) => Promise<R>): (...args: A) => Promise<R> {
    return (...args: A) => {
      hook.before?.(op, String(args[0]));
      return fn(...args);
    };
  }
  const wrapped = { open: wrap("open", actual.open), readdir: wrap("readdir", actual.readdir) };
  return { ...actual, ...wrapped, default: { ...actual, ...wrapped } };
});

const { copyIntoNewFlowFolder, removeFlowFolder } = await import("./flow-dir-tree.js");
const { vendorRuntimeIntoFlow } = await import("./artifact-runner.js");
const { setFlowBuildArtifactRootForTests, stageFlowBuildArtifact } = await import("../builds/artifacts.js");

function realOf(at: string): string {
  const match = /^\/proc\/self\/fd\/(\d+)(\/.*)?$/.exec(at);
  if (!match) {
    return at;
  }
  try {
    return fs.readlinkSync(`/proc/self/fd/${match[1]}`) + (match[2] ?? "");
  } catch {
    return at;
  }
}

let enclosing = "";
let workspace = "";
let flows = "";
let state = "";

beforeEach(() => {
  enclosing = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "flow-dir-tree-")));
  workspace = path.join(enclosing, "workspace");
  flows = path.join(workspace, "flows");
  state = path.join(enclosing, "state");
  fs.mkdirSync(path.join(flows, "source", "lib"), { recursive: true });
  fs.writeFileSync(path.join(flows, "source", "FLOW.md"), "# Flow: source\n");
  fs.writeFileSync(path.join(flows, "source", "artifact.mjs"), "console.log('v1');\n");
  fs.writeFileSync(path.join(flows, "source", "lib", "step.mjs"), "export const step = 1;\n");
  fs.mkdirSync(state);
  fs.writeFileSync(path.join(state, "auth-profiles.json"), "outside secret");
});

afterEach(() => {
  hook.before = undefined;
  hook.realpath = undefined;
  hook.mkdir = undefined;
  delete process.env.FLOWDOWN_RUNTIME_JS_DIR;
  setFlowBuildArtifactRootForTests(null);
  fs.rmSync(enclosing, { recursive: true, force: true });
});

const stateNames = () => fs.readdirSync(state).toSorted();

/** Moves `folder` aside and links it to the state dir, once, on the first call `match` accepts. */
function swapOnce(match: (op: string, real: string) => boolean, folder: string): () => boolean {
  let done = false;
  hook.before = (op, at) => {
    if (!done && match(op, realOf(at))) {
      done = true;
      fs.renameSync(folder, `${folder}.orig`);
      fs.symlinkSync(state, folder);
    }
  };
  return () => done;
}

/** Every file's bytes under `at`, joined, walked without following a link (`readdir`'s own walk follows). */
function allBytes(at: string): string {
  return fs
    .readdirSync(at)
    .map((name) => path.join(at, name))
    .map((full) => {
      const stat = fs.lstatSync(full);
      return stat.isDirectory() ? allBytes(full) : stat.isFile() ? fs.readFileSync(full, "utf8") : "";
    })
    .join("\n");
}

describe.skipIf(process.platform !== "linux")("flow_instantiate's copy into a new flow folder", () => {
  const target = () => ({ workspaceRoot: workspace, flowsDir: flows, name: "copy" });

  it("writes nothing into the state dir when a folder it made is swapped for a link", async () => {
    const made = path.join(flows, "copy", "lib");
    const swapped = swapOnce((op, real) => op === "open" && real === path.join(made, "step.mjs"), made);
    await copyIntoNewFlowFolder(path.join(flows, "source"), target());
    expect(swapped()).toBe(true);
    expect(stateNames()).toEqual(["auth-profiles.json"]);
    expect(fs.readFileSync(path.join(`${made}.orig`, "step.mjs"), "utf8")).toContain("step");
  });

  it("reads nothing from the state dir when a source folder is swapped for a link", async () => {
    const lib = path.join(flows, "source", "lib");
    const swapped = swapOnce((op, real) => op === "readdir" && real === lib, lib);
    await copyIntoNewFlowFolder(path.join(flows, "source"), target()).catch(() => undefined);
    expect(swapped()).toBe(true);
    expect(allBytes(path.join(flows))).not.toContain("outside secret");
  });

  it("refuses a flows folder that is not inside its workspace", async () => {
    const elsewhere = path.join(enclosing, "elsewhere-flows");
    fs.mkdirSync(elsewhere);
    await expect(
      copyIntoNewFlowFolder(path.join(flows, "source"), {
        workspaceRoot: workspace,
        flowsDir: elsewhere,
        name: "copy",
      }),
    ).rejects.toThrow("invalid_workspace_path");
    expect(fs.readdirSync(elsewhere)).toEqual([]);
  });
});

describe.skipIf(process.platform !== "linux")("removing a refused new flow folder", () => {
  it("follows nothing out of the flow folder when a child is swapped for a link as it is listed", async () => {
    const lib = path.join(flows, "source", "lib");
    const swapped = swapOnce((op, real) => op === "readdir" && real === lib, lib);
    await expect(removeFlowFolder({ workspaceRoot: workspace, flowsDir: flows, name: "source" })).rejects.toThrow(
      "workspace_directory_changed",
    );
    expect(swapped()).toBe(true);
    expect(stateNames()).toEqual(["auth-profiles.json"]);
  });
});

describe.skipIf(process.platform !== "linux")("vendoring the runtime into a flow folder", () => {
  beforeEach(() => {
    const runtime = path.join(enclosing, "shipped-runtime");
    fs.mkdirSync(path.join(runtime, "lib"), { recursive: true });
    fs.writeFileSync(path.join(runtime, "flowdown-runtime.mjs"), "export {};\n");
    fs.writeFileSync(path.join(runtime, "lib", "helpers.mjs"), "export {};\n");
    process.env.FLOWDOWN_RUNTIME_JS_DIR = runtime;
  });

  it("refuses a node_modules that is a link to the state dir, and leaves the state dir as it was", async () => {
    fs.symlinkSync(state, path.join(flows, "source", "node_modules"));
    fs.mkdirSync(path.join(state, "flowdown-runtime"));
    fs.writeFileSync(path.join(state, "flowdown-runtime", "keep.txt"), "kept");
    expect((await vendorRuntimeIntoFlow(path.join(flows, "source"), workspace)).runtimeVersion).toBeNull();
    expect(fs.readdirSync(path.join(state, "flowdown-runtime"))).toEqual(["keep.txt"]);
    expect(stateNames()).toEqual(["auth-profiles.json", "flowdown-runtime"]);
  });

  it("removes nothing outside when the old copy's folder is swapped for a link mid-delete", async () => {
    const old = path.join(flows, "source", "node_modules", "flowdown-runtime", "lib");
    fs.mkdirSync(old, { recursive: true });
    fs.writeFileSync(path.join(old, "stale.mjs"), "stale");
    const swapped = swapOnce((op, real) => op === "readdir" && real === old, old);
    await vendorRuntimeIntoFlow(path.join(flows, "source"), workspace);
    expect(swapped()).toBe(true);
    expect(stateNames()).toEqual(["auth-profiles.json"]);
    expect(fs.readFileSync(path.join(state, "auth-profiles.json"), "utf8")).toBe("outside secret");
  });

  it("still vendors a real copy over a link the old layout left", async () => {
    fs.mkdirSync(path.join(flows, "source", "node_modules"));
    fs.symlinkSync(state, path.join(flows, "source", "node_modules", "flowdown-runtime"));
    expect((await vendorRuntimeIntoFlow(path.join(flows, "source"), workspace)).runtimeVersion).toMatch(
      /^[0-9a-f]{16}$/,
    );
    const vendored = path.join(flows, "source", "node_modules", "flowdown-runtime");
    expect(fs.lstatSync(vendored).isDirectory()).toBe(true);
    expect(fs.existsSync(path.join(vendored, "lib", "helpers.mjs"))).toBe(true);
    expect(stateNames()).toEqual(["auth-profiles.json"]);
  });
});

describe.skipIf(process.platform !== "linux")("the build's staging copy of the flow folder", () => {
  it("brings nothing from the state dir into the build store when a flow folder is swapped for a link", async () => {
    const store = path.join(enclosing, "build-store");
    setFlowBuildArtifactRootForTests(store);
    const lib = path.join(flows, "source", "lib");
    const swapped = swapOnce((op, real) => op === "readdir" && real === lib, lib);
    const source = path.join(flows, "source");
    const staged = await stageFlowBuildArtifact(
      { command: process.execPath, args: ["artifact.mjs"], cwd: source },
      source,
      {
        workspaceRoot: workspace,
      },
    ).catch(() => null);
    expect(swapped()).toBe(true);
    expect(allBytes(store)).not.toContain("outside secret");
    staged?.discard();
  });
});

/**
 * The whole flow folder swapped for a link to the state dir after the caller checked it: each walk reads the folder's
 * real path just before it pins it, and that read is where the swap is made, so the pin is all that stands between the
 * walk and the link's target. Each pin is proven against the root the folder must be inside.
 */
describe.skipIf(process.platform !== "linux")("a whole flow folder swapped for a link before its walk pins it", () => {
  /** Moves `folder` aside and links it to the state dir when its real path is read, once. */
  function swapWholeFolderWhenResolved(folder: string): () => boolean {
    let done = false;
    hook.realpath = (target) => {
      if (!done && target === folder) {
        done = true;
        fs.renameSync(folder, `${folder}.orig`);
        fs.symlinkSync(state, folder);
      }
    };
    return () => done;
  }

  it("flow_instantiate's copy refuses, and copies nothing from the state dir", async () => {
    const source = path.join(flows, "source");
    const swapped = swapWholeFolderWhenResolved(source);
    await expect(
      copyIntoNewFlowFolder(source, { workspaceRoot: workspace, flowsDir: flows, name: "copy" }),
    ).rejects.toThrow("invalid_workspace_path");
    expect(swapped()).toBe(true);
    expect(fs.existsSync(path.join(flows, "copy"))).toBe(false);
  });

  it("the build's staging copy refuses, and brings nothing from the state dir into the build store", async () => {
    const store = path.join(enclosing, "build-store");
    setFlowBuildArtifactRootForTests(store);
    const source = path.join(flows, "source");
    const artifact = { command: process.execPath, args: ["artifact.mjs"], cwd: source };
    // Its checks (containment, links, executables) run by path first; the swap is made after them, as it makes the store.
    let swappedAfterChecks = false;
    hook.mkdir = (target) => {
      if (!swappedAfterChecks && target === store) {
        swappedAfterChecks = true;
        fs.renameSync(source, `${source}.orig`);
        fs.symlinkSync(state, source);
      }
    };
    const swapped = () => swappedAfterChecks;
    await expect(stageFlowBuildArtifact(artifact, source, { workspaceRoot: workspace })).rejects.toThrow(
      /invalid_workspace_path/,
    );
    expect(swapped()).toBe(true);
    expect(allBytes(store)).not.toContain("outside secret");
  });

  it("vendoring the runtime refuses, and writes nothing into the state dir", async () => {
    const runtime = path.join(enclosing, "shipped-runtime");
    fs.mkdirSync(runtime);
    fs.writeFileSync(path.join(runtime, "flowdown-runtime.mjs"), "export {};\n");
    process.env.FLOWDOWN_RUNTIME_JS_DIR = runtime;
    const source = path.join(flows, "source");
    // The vendor reads the shipped runtime's real path first: the swap is made then.
    let swapped = false;
    hook.realpath = (target) => {
      if (!swapped && target === runtime) {
        swapped = true;
        fs.renameSync(source, `${source}.orig`);
        fs.symlinkSync(state, source);
      }
    };
    expect((await vendorRuntimeIntoFlow(source, workspace)).runtimeVersion).toBeNull();
    expect(swapped).toBe(true);
    expect(stateNames()).toEqual(["auth-profiles.json"]);
  });
});
