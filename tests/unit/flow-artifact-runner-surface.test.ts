import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import * as nodeOs from "node:os";
import * as nodeUrl from "node:url";
import {
  configureFlowConnectionRuntime,
  flowdownRuntimeJsDirHoldsRuntime,
  dryOpenFlowVaultBindings,
  hasActiveArtifactRun,
  listFlowConnectionAdapterIds,
  listFlowConnectionCapabilities,
  readFlowBuildVaultBindings,
  resolveFlowdownRuntimeJsDir,
  runIsolatedFlowCheck,
  setFlowArtifactRuntimeDependenciesForTests,
} from "../../easyclaw/src/flowdown/runtime/artifact-runner.js";
import { localLinuxFlowRuntimeOverrides } from "../helpers/flow-runtime-linux.js";
import { flowdownRuntimeJsCandidates } from "../../easyclaw/src/flowdown/runtime/shipped-paths.js";

/**
 * Characterisation pins for the runner exports that had no coverage anywhere
 * when the module moved into the gateway. Written before the move so the move
 * is measured against them rather than against nothing.
 */

let tmpDir: string;
let previousCwd: string;
let previousRuntimeDir: string | undefined;

beforeEach(() => {
  tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "flow-runner-surface-"));
  previousCwd = process.cwd();
  previousRuntimeDir = process.env.FLOWDOWN_RUNTIME_JS_DIR;
});

afterEach(() => {
  process.chdir(previousCwd);
  if (previousRuntimeDir === undefined) delete process.env.FLOWDOWN_RUNTIME_JS_DIR;
  else process.env.FLOWDOWN_RUNTIME_JS_DIR = previousRuntimeDir;
  configureFlowConnectionRuntime(undefined);
  nodeFs.rmSync(tmpDir, { recursive: true, force: true });
});

/** The marker the resolver probes for; a directory without it is not a hit. */
function makeRuntimeDir(at: string): string {
  nodeFs.mkdirSync(at, { recursive: true });
  nodeFs.writeFileSync(nodePath.join(at, "flowdown-runtime.mjs"), "export {};\n");
  return at;
}

describe("resolveFlowdownRuntimeJsDir", () => {
  it("takes FLOWDOWN_RUNTIME_JS_DIR when it holds the runtime entry", () => {
    const dir = makeRuntimeDir(nodePath.join(tmpDir, "explicit"));
    process.env.FLOWDOWN_RUNTIME_JS_DIR = dir;
    expect(resolveFlowdownRuntimeJsDir()).toBe(dir);
  });

  it("ignores FLOWDOWN_RUNTIME_JS_DIR when the entry is missing, rather than trusting the name", () => {
    const empty = nodePath.join(tmpDir, "empty");
    nodeFs.mkdirSync(empty, { recursive: true });
    process.env.FLOWDOWN_RUNTIME_JS_DIR = empty;
    process.chdir(tmpDir);
    expect(resolveFlowdownRuntimeJsDir()).not.toBe(empty);
  });

  /**
   * The ladder is MODULE-RELATIVE before it is cwd-relative: the resolver
   * probes `__dirname/..` and `__dirname/../..` ahead of the working
   * directory, so from `plugin/src` it reaches the repository's own
   * `flowdown/runtime/js`. Proved by answering from a barren working
   * directory, which the cwd rungs could not satisfy.
   *
   * This is the rung that MOVES when the module moves. If this file changes
   * home, the module-relative rungs stop reaching the runtime and the answer
   * falls through to cwd -- same result in a tree whose cwd happens to sit
   * beside the runtime, by a weaker route. #584 is the same family of fault.
   */
  it("reaches the repository runtime from the module's own location, not the working directory", () => {
    const barren = nodePath.join(tmpDir, "barren");
    nodeFs.mkdirSync(barren, { recursive: true });
    delete process.env.FLOWDOWN_RUNTIME_JS_DIR;
    process.chdir(barren);
    const resolved = resolveFlowdownRuntimeJsDir();
    expect(resolved).not.toBeNull();
    expect(nodeFs.existsSync(nodePath.join(resolved!, "flowdown-runtime.mjs"))).toBe(true);
    expect(resolved).toBe(
      nodePath.resolve(
        nodeUrl.fileURLToPath(new URL("../../", import.meta.url)),
        "flowdown",
        "runtime",
        "js",
      ),
    );
  });
});

describe("the runtime candidate ladder", () => {
  const ctx = { moduleDir: "/opt/gw/easyclaw/src/flowdown/runtime", home: "/home/op", cwd: "/srv" };

  /**
   * The rung that answers on mai bare metal, where the plugin is installed as
   * an extension under the operator's home rather than laid out by the image.
   * The module-relative rungs cannot reach it there, and neither can the
   * container rung, so this one is the whole answer -- and nothing covered it
   * until now.
   */
  it("probes the bare-metal extension directory under $HOME", () => {
    expect(flowdownRuntimeJsCandidates(ctx)).toContain(
      "/home/op/.openclaw/extensions/team-orchestration/flowdown/runtime/js",
    );
  });

  it("puts the image layout ahead of the home layout, and both ahead of the working directory", () => {
    const rungs = flowdownRuntimeJsCandidates(ctx);
    const image = rungs.indexOf("/app/team-orchestration/flowdown/runtime/js");
    const home = rungs.indexOf(
      "/home/op/.openclaw/extensions/team-orchestration/flowdown/runtime/js",
    );
    const cwd = rungs.indexOf("/srv/flowdown/runtime/js");
    expect(image).toBeGreaterThanOrEqual(0);
    expect(home).toBeGreaterThan(image);
    expect(cwd).toBeGreaterThan(home);
  });

  it("keeps the four module-relative rungs first, and drops them outside a module graph", () => {
    expect(flowdownRuntimeJsCandidates(ctx).slice(0, 4)).toEqual([
      "/opt/gw/easyclaw/src/flowdown/runtime/flowdown/runtime/js",
      "/opt/gw/easyclaw/src/flowdown/flowdown/runtime/js",
      "/opt/gw/easyclaw/src/flowdown/runtime/js",
      "/opt/gw/flowdown/runtime/js",
    ]);
    expect(flowdownRuntimeJsCandidates({ ...ctx, moduleDir: null })[0]).toBe(
      "/app/team-orchestration/flowdown/runtime/js",
    );
  });

  /**
   * The ladder and the probe together, on a real tree where ONLY the
   * bare-metal rung holds the runtime -- the mai case end to end.
   */
  it("resolves to the home rung when it is the only one that holds the runtime", () => {
    const home = nodePath.join(tmpDir, "home");
    const installed = nodePath.join(
      home,
      ".openclaw",
      "extensions",
      "team-orchestration",
      "flowdown",
      "runtime",
      "js",
    );
    makeRuntimeDir(installed);
    const rungs = flowdownRuntimeJsCandidates({
      moduleDir: nodePath.join(tmpDir, "nowhere"),
      home,
      cwd: nodePath.join(tmpDir, "elsewhere"),
    });
    expect(rungs.find(flowdownRuntimeJsDirHoldsRuntime)).toBe(installed);
  });
});

describe("flow connection catalogue", () => {
  it("answers empty when no gateway runtime is retained, so callers fail open", async () => {
    configureFlowConnectionRuntime(undefined);
    expect(await listFlowConnectionCapabilities()).toEqual({});
    expect(await listFlowConnectionAdapterIds()).toEqual([]);
  });

  it("lower-cases and trims adapter and capability ids", async () => {
    configureFlowConnectionRuntime({
      prepareUse: async () => ({ bindingId: "b", consumer: "c", purpose: "p" }),
      catalogue: async () => [
        { id: "  Gmail ", capabilities: [{ id: " Send " }, { id: "READ" }] },
        { id: "Slack", capabilities: [] },
      ],
    } as never);
    expect(await listFlowConnectionCapabilities()).toEqual({
      gmail: ["send", "read"],
      slack: [],
    });
    expect(await listFlowConnectionAdapterIds()).toEqual(["gmail", "slack"]);
  });

  it("drops an adapter with a blank id instead of keying on the empty string", async () => {
    configureFlowConnectionRuntime({
      prepareUse: async () => ({ bindingId: "b", consumer: "c", purpose: "p" }),
      catalogue: async () => [{ id: "   ", capabilities: [{ id: "x" }] }],
    } as never);
    expect(await listFlowConnectionCapabilities()).toEqual({});
  });

  it("fails open to empty when the catalogue throws", async () => {
    configureFlowConnectionRuntime({
      prepareUse: async () => ({ bindingId: "b", consumer: "c", purpose: "p" }),
      catalogue: async () => {
        throw new Error("gateway is down");
      },
    } as never);
    await expect(listFlowConnectionCapabilities()).resolves.toEqual({});
  });
});

describe("readFlowBuildVaultBindings", () => {
  it("reads the binding definitions an artifact declares", () => {
    expect(
      readFlowBuildVaultBindings({
        command: "node",
        env: {
          FLOWDOWN_VAULT_BINDINGS_JSON: JSON.stringify([
            {
              name: "billing",
              bindingId: "binding-1",
              consumer: "flowdown",
              purpose: "send-invoice",
            },
          ]),
        },
      } as never).map((binding) => binding.name),
    ).toEqual(["billing"]);
  });

  it("answers empty for an artifact that declares none", () => {
    expect(readFlowBuildVaultBindings({ command: "node" } as never)).toEqual([]);
  });
});

describe("dryOpenFlowVaultBindings", () => {
  it("probes nothing and answers empty when a build declares no bindings", async () => {
    await expect(
      dryOpenFlowVaultBindings({
        workspaceId: "w",
        flowName: "f",
        projectId: "p",
        definitions: [],
        attemptId: "attempt-1",
      }),
    ).resolves.toEqual([]);
  });
});

describe("hasActiveArtifactRun", () => {
  it("answers false for a run this process is not running", () => {
    expect(hasActiveArtifactRun("run-that-does-not-exist")).toBe(false);
  });
});

describe("runIsolatedFlowCheck", () => {
  it("captures the exit status and both streams of the checked command", async () => {
    setFlowArtifactRuntimeDependenciesForTests(localLinuxFlowRuntimeOverrides());
    const script = nodePath.join(tmpDir, "check.js");
    nodeFs.writeFileSync(
      script,
      "process.stdout.write('out'); process.stderr.write('err'); process.exit(3);\n",
    );
    const result = await runIsolatedFlowCheck({
      workspaceId: "w",
      flowName: "f",
      cwd: tmpDir,
      command: process.execPath,
      args: [script],
    });
    expect(result.status).toBe(3);
    expect(result.stdout).toContain("out");
    expect(result.stderr).toContain("err");
  });
});
