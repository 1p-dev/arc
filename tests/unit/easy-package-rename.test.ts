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
import * as easyProjects from "easy/plugin-sdk/projects";
import * as openclawProjects from "openclaw/plugin-sdk/projects";

/**
 * R1 stage 1 step 4: the gateway package is `easy`, and `easy/plugin-sdk/*` is
 * the specifier. The pre-rename `openclaw/plugin-sdk/*` keeps resolving for one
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
  process.env.EASY_REPO_ROOT,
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
  return JSON.parse(read("easyclaw/package.json")) as GatewayManifest;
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

/** A directory whose node_modules links BOTH package names at the real gateway checkout. */
function linkedConsumerDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "easy-package-rename-"));
  scratchDirs.push(dir);
  mkdirSync(path.join(dir, "node_modules"));
  for (const name of PACKAGE_NAMES) {
    symlinkSync(resolve(repoRoot, "easyclaw"), path.join(dir, "node_modules", name), "dir");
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
  it("the image links node_modules/easy and node_modules/openclaw at /app for both bundles", () => {
    const dockerfile = read("Dockerfile");
    // team-orchestration: both links, at the same target, in one RUN.
    expect(dockerfile).toMatch(/&& ln -sfn \/app node_modules\/easy \\\n\s+&& ln -sfn \/app node_modules\/openclaw\n/u);
    // easy-models chains through team-orchestration's links, both names.
    for (const name of PACKAGE_NAMES) {
      expect(dockerfile).toContain(
        `ln -s /app/team-orchestration/node_modules/${name} /app/easy-models/node_modules/${name}`,
      );
    }
  });

  it("the plugin bundle keeps the SDK external under both names, for both bundles it builds", () => {
    const build = read("plugin/scripts/build.mjs");
    const externalLists = [...build.matchAll(/external: \[([\s\S]*?)\]/gu)]
      .map((match) => match[1])
      .filter((list) => list.includes("plugin-sdk"));
    // team-orchestration and easy-models; the flowdown lint bundle has no SDK.
    expect(externalLists).toHaveLength(2);
    for (const list of externalLists) {
      for (const name of PACKAGE_NAMES) {
        expect(list).toContain(`"${name}/plugin-sdk"`);
      }
    }
  });

  it("esbuild's package externals cover every subpath under both names", () => {
    // The prefix semantics the externals list relies on, proven rather than
    // assumed: a bundle importing four SDK subpaths under the two names leaves
    // all four as bare requires.
    const pluginRequire = createRequire(resolve(repoRoot, "plugin", "package.json"));
    const esbuild = pluginRequire("esbuild") as typeof import("esbuild");
    const result = esbuild.buildSync({
      stdin: {
        contents: [
          'require("easy/plugin-sdk");',
          'require("easy/plugin-sdk/easy-paths");',
          'require("openclaw/plugin-sdk");',
          'require("openclaw/plugin-sdk/easy-paths");',
        ].join("\n"),
        resolveDir: repoRoot,
        loader: "js",
      },
      bundle: true,
      write: false,
      platform: "node",
      format: "cjs",
      external: ["easy/plugin-sdk", "openclaw/plugin-sdk"],
      logLevel: "silent",
    });
    const output = Buffer.from(result.outputFiles[0].contents).toString("utf8");
    for (const name of PACKAGE_NAMES) {
      expect(output).toContain(`require("${name}/plugin-sdk")`);
      expect(output).toContain(`require("${name}/plugin-sdk/easy-paths")`);
    }
  });

  it("tsconfig paths map the two names onto the same sources, in the gateway and in this lane", () => {
    for (const file of ["easyclaw/tsconfig.json", "tests/tsconfig.json"]) {
      const text = read(file).replace(/^\s*\/\/.*$/gmu, "");
      const paths = (JSON.parse(text) as { compilerOptions: { paths: Record<string, string[]> } })
        .compilerOptions.paths;
      const openclawKeys = Object.keys(paths).filter((key) => key.startsWith("openclaw/"));
      expect(openclawKeys.length, file).toBeGreaterThan(0);
      for (const key of openclawKeys) {
        const twin = `easy/${key.slice("openclaw/".length)}`;
        expect(paths[twin], `${file}: ${twin}`).toEqual(paths[key]);
      }
      // Canonical first: a reader of the map meets the package's own name first.
      expect(Object.keys(paths)[0]?.startsWith("easy/"), file).toBe(true);
    }
  });

  it("this lane's vitest aliases resolve the two names to one module", () => {
    // Two static imports of the same seam under the two names: one namespace,
    // one module evaluation. The alias list in tests/vitest.config.ts is what
    // makes that so; a second entry pointing at a copy would fail this.
    expect(easyProjects).toBe(openclawProjects);
    expect(easyProjects.DEFAULT_PROJECT_ID).toBe(openclawProjects.DEFAULT_PROJECT_ID);
  });
});

describe("Node itself resolves both names to one file and loads one module", () => {
  const distDir = resolve(repoRoot, "easyclaw", "dist", "plugin-sdk");
  if (!existsSync(distDir)) {
    throw new Error(`${distDir} is missing: build easyclaw before running the tests lane`);
  }

  it("require.resolve gives one realpath per exported subpath, whichever name asks", () => {
    const consumer = linkedConsumerDir();
    const require = createRequire(path.join(consumer, "probe.cjs"));
    const built = exportedSubpaths().filter((sub) => existsSync(path.join(distDir, `${sub}.js`)));
    expect(built.length).toBeGreaterThan(50);
    for (const sub of built) {
      const viaEasy = require.resolve(`easy/plugin-sdk/${sub}`);
      const viaOpenclaw = require.resolve(`openclaw/plugin-sdk/${sub}`);
      expect(viaOpenclaw, sub).toBe(viaEasy);
      expect(viaEasy, sub).toBe(realpathSync(path.join(distDir, `${sub}.js`)));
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
      `const a = await import("easy/plugin-sdk/${subpath}");`,
      `const b = await import("openclaw/plugin-sdk/${subpath}");`,
      'const require = createRequire(process.cwd() + "/probe.cjs");',
      `const c = require("easy/plugin-sdk/${subpath}");`,
      `const d = require("openclaw/plugin-sdk/${subpath}");`,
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
