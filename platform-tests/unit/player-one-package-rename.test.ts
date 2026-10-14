import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path, { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import * as playerOneProjects from "player-one/plugin-sdk/projects";
import * as playerOneProjects from "player-one/plugin-sdk/projects";

/**
 * R1 stage 1 step 4: the runtime package is `easy`, and `player-one/plugin-sdk/*` is
 * the specifier. The pre-rename `player-one/plugin-sdk/*` keeps resolving for one
 * release, and it must resolve to the SAME module, never a copy: the SDK holds
 * singletons (the orchestration store's one connection, the event bus, the
 * tool catalogue), and a second evaluation under the other name would split
 * every one of them silently (the plugin double-evaluation class of incident).
 *
 * The alias is a symlink at the package level (the image links
 * `node_modules/easy` and `node_modules/openclaw` at the same directory) plus
 * the loader's alias map; both realpath to one file. Node's module map is keyed
 * by realpath, so one file is one module. This file pins each layer that has
 * to agree for that to stay true, and proves the Node-level identity itself
 * with real symlinks and a real child process, the way the image proof does.
 */

const locationCandidates = [
  process.env.PLAYER_ONE_REPO_ROOT,
  process.env.npm_config_local_prefix,
  process.env.INIT_CWD,
  process.cwd(),
  dirname(fileURLToPath(import.meta.url)),
].filter((value): value is string => Boolean(value));
const repoRoot: string = (() => {
  const found = locationCandidates
    .flatMap((location) => [location, resolve(location, ".."), resolve(location, "../..")])
    .find((location) => existsSync(resolve(location, "Dockerfile")));
  if (!found) {
    throw new Error("could not resolve the repository root for the package rename test");
  }
  return found;
})();
const read = (file: string): string => readFileSync(resolve(repoRoot, file), "utf8");

const PACKAGE_NAMES = ["easy", "openclaw"] as const;

type GatewayManifest = {
  name?: string;
  bin?: Record<string, string>;
  exports?: Record<string, unknown>;
};

function manifest(): GatewayManifest {
  return JSON.parse(read("runtime/package.json")) as GatewayManifest;
}

function exportedSubpaths(): string[] {
  return Object.keys(manifest().exports ?? {})
    .filter((key) => key.startsWith("./plugin-sdk/"))
    .map((key) => key.slice("./plugin-sdk/".length));
}

const scratchDirs: string[] = [];
afterAll(() => {
  for (const dir of scratchDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A directory whose node_modules links BOTH package names at the real runtime checkout. */
function linkedConsumerDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "player-one-package-rename-"));
  scratchDirs.push(dir);
  mkdirSync(path.join(dir, "node_modules"));
  for (const name of PACKAGE_NAMES) {
    symlinkSync(resolve(repoRoot, "runtime"), path.join(dir, "node_modules", name), "dir");
  }
  writeFileSync(path.join(dir, "probe.cjs"), "module.exports = {};\n");
  return dir;
}

describe("the gateway package is named easy", () => {
  it("carries the new name and still launches under both CLI names", () => {
    const pkg = manifest();
    expect(pkg.name).toBe("easy");
    expect(Object.keys(pkg.bin ?? {}).sort()).toEqual(["easy", "openclaw"]);
  });

  it("exports the plugin SDK by relative subpath, so the export map is name-agnostic", () => {
    // Node resolves `<name>/plugin-sdk/<sub>` by the node_modules DIRECTORY
    // name, then this map; the `name` field is not consulted. That is what
    // lets two directory names share one map and one set of files.
    const subpaths = exportedSubpaths();
    expect(subpaths.length).toBeGreaterThan(100);
    for (const key of Object.keys(manifest().exports ?? {})) {
      expect(key === "." || key.startsWith("./"), key).toBe(true);
    }
  });
});

describe("every resolution layer maps both names onto one target", () => {
  it("the image resolves the pre-flight's bare specifier by self-reference, with no node_modules link", () => {
    // The image used to link `node_modules/easy` and `node_modules/openclaw` at
    // /app inside the retired plugin directory, for ONE consumer: the container
    // pre-flight resolving player-one/plugin-sdk/* before the gateway starts. The
    // pre-flight now ships at /app/deploy, inside the `easy` package itself, so
    // Node answers the bare specifier through /app/package.json's own exports
    // map -- self-reference -- and the link is gone. player-one-models compiles into
    // /app/dist/extensions since the flip, so nothing else chained through it.
    const dockerfile = read("Dockerfile");
    expect(dockerfile).toContain("COPY --chown=node:node ops/deploy /app/deploy");
    expect(dockerfile).not.toMatch(/ln -sfn \/app node_modules\/player-one/u);

    // Self-reference, proven rather than assumed, on the layout the image has:
    // the package root, its exports map, and the script one directory inside it.
    const app = mkdtempSync(path.join(os.tmpdir(), "player-one-selfref-"));
    try {
      mkdirSync(path.join(app, "dist", "plugin-sdk"), { recursive: true });
      mkdirSync(path.join(app, "deploy"), { recursive: true });
      writeFileSync(
        path.join(app, "package.json"),
        JSON.stringify({
          name: manifest().name,
          version: "0.0.0",
          type: "module",
          exports: { "./plugin-sdk/state-paths": "./dist/plugin-sdk/state-paths.js" },
        }),
        "utf8",
      );
      writeFileSync(
        path.join(app, "dist", "plugin-sdk", "state-paths.js"),
        'export const PLAYER_ONE_CONFIG_FILENAME = "1p.json";\n',
        "utf8",
      );
      const probe = path.join(app, "deploy", "probe.mjs");
      writeFileSync(
        probe,
        [
          `import { PLAYER_ONE_CONFIG_FILENAME } from "${manifest().name}/plugin-sdk/state-paths";`,
          "process.stdout.write(PLAYER_ONE_CONFIG_FILENAME);",
        ].join("\n"),
        "utf8",
      );
      expect(execFileSync(process.execPath, [probe]).toString("utf8")).toBe("1p.json");
    } finally {
      rmSync(app, { recursive: true, force: true });
    }
  });

  it("esbuild's package externals cover every subpath under both names", () => {
    // The prefix semantics the externals list relies on, proven rather than
    // assumed: a bundle importing four SDK subpaths under the two names leaves
    // all four as bare requires.
    // esbuild came from the plugin package until it was retired; this lane
    // declares it now and resolves it from its own node_modules.
    const laneRequire = createRequire(resolve(repoRoot, "platform-tests", "package.json"));
    const esbuild = laneRequire("esbuild") as typeof import("esbuild");
    const result = esbuild.buildSync({
      stdin: {
        contents: [
          'require("player-one/plugin-sdk");',
          'require("player-one/plugin-sdk/player-one-paths");',
          'require("player-one/plugin-sdk");',
          'require("player-one/plugin-sdk/player-one-paths");',
        ].join("\n"),
        resolveDir: repoRoot,
        loader: "js",
      },
      bundle: true,
      write: false,
      platform: "node",
      format: "cjs",
      external: ["player-one/plugin-sdk", "player-one/plugin-sdk"],
      logLevel: "silent",
    });
    const output = Buffer.from(result.outputFiles[0].contents).toString("utf8");
    for (const name of PACKAGE_NAMES) {
      expect(output).toContain(`require("${name}/plugin-sdk")`);
      expect(output).toContain(`require("${name}/plugin-sdk/player-one-paths")`);
    }
  });

  it("tsconfig paths map the two names onto the same sources, in the gateway and in this lane", () => {
    for (const file of ["runtime/tsconfig.json", "platform-tests/tsconfig.json"]) {
      const text = read(file).replace(/^\s*\/\/.*$/gmu, "");
      const paths = (JSON.parse(text) as { compilerOptions: { paths: Record<string, string[]> } })
        .compilerOptions.paths;
      const playerOneKeys = Object.keys(paths).filter((key) => key.startsWith("player-one/"));
      expect(playerOneKeys.length, file).toBeGreaterThan(0);
      for (const key of playerOneKeys) {
        const twin = `player-one/${key.slice("player-one/".length)}`;
        expect(paths[twin], `${file}: ${twin}`).toEqual(paths[key]);
      }
      // Canonical first: a reader of the map meets the package's own name first.
      expect(Object.keys(paths)[0]?.startsWith("player-one/"), file).toBe(true);
    }
  });

  it("this lane's vitest aliases resolve the two names to one module", () => {
    // Two static imports of the same seam under the two names: one namespace,
    // one module evaluation. The alias list in platform-tests/vitest.config.ts is what
    // makes that so; a second entry pointing at a copy would fail this.
    expect(playerOneProjects).toBe(playerOneProjects);
    expect(playerOneProjects.DEFAULT_PROJECT_ID).toBe(playerOneProjects.DEFAULT_PROJECT_ID);
  });
});

describe("Node itself resolves both names to one file and loads one module", () => {
  const distDir = resolve(repoRoot, "runtime", "dist", "plugin-sdk");
  if (!existsSync(distDir)) {
    throw new Error(`${distDir} is missing: build runtime before running the tests lane`);
  }

  it("require.resolve gives one realpath per exported subpath, whichever name asks", () => {
    const consumer = linkedConsumerDir();
    const require = createRequire(path.join(consumer, "probe.cjs"));
    const built = exportedSubpaths().filter((sub) => existsSync(path.join(distDir, `${sub}.js`)));
    expect(built.length).toBeGreaterThan(50);
    for (const sub of built) {
      const viaPlayerOne = require.resolve(`player-one/plugin-sdk/${sub}`);
      const viaPlayerOne = require.resolve(`player-one/plugin-sdk/${sub}`);
      expect(viaPlayerOne, sub).toBe(viaPlayerOne);
      expect(viaPlayerOne, sub).toBe(realpathSync(path.join(distDir, `${sub}.js`)));
    }
  });

  it("one module instance across import() under both names and require() of the ESM", () => {
    // The image proof in one process: ESM import under each name, then a CJS
    // require(esm) under each name -- the way the plugin bundle reaches the
    // SDK -- and every one of them is the same namespace object.
    const consumer = linkedConsumerDir();
    const subpath = "account-id";
    expect(existsSync(path.join(distDir, `${subpath}.js`))).toBe(true);
    const script = [
      'import { createRequire } from "node:module";',
      `const a = await import("player-one/plugin-sdk/${subpath}");`,
      `const b = await import("player-one/plugin-sdk/${subpath}");`,
      'const require = createRequire(process.cwd() + "/probe.cjs");',
      `const c = require("player-one/plugin-sdk/${subpath}");`,
      `const d = require("player-one/plugin-sdk/${subpath}");`,
      "console.log(JSON.stringify({ esm: a === b, cjs: c === d, cjsIsEsm: c === a, keys: Object.keys(a).length }));",
    ].join("\n");
    const stdout = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: consumer,
      encoding: "utf8",
      env: { ...process.env, NODE_OPTIONS: "" },
    });
    const result = JSON.parse(stdout.trim()) as {
      esm: boolean;
      cjs: boolean;
      cjsIsEsm: boolean;
      keys: number;
    };
    expect(result).toEqual({ esm: true, cjs: true, cjsIsEsm: true, keys: result.keys });
    expect(result.keys).toBeGreaterThan(0);
  });
});
