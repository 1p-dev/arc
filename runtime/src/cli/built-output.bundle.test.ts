import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const tsdownModuleUrl = pathToFileURL(require.resolve("tsdown")).href;
const FEISHU_SDK = "@larksuiteoapi/node-sdk";
const FEISHU_ENTRY = "extensions/feishu/index";
const FEISHU_SOURCE = "extensions/feishu/index.ts";
// A test-only entry, so a script can reach the SDK loader in the emitted
// output. feishu's own modules import it statically as well, which is what
// lets the bundler move it into a shared chunk at the dist root, as the real
// build does with such modules (#833, #834).
const FEISHU_SDK_LOADER_ENTRY = "extensions/feishu/src/sdk";
const FEISHU_SDK_LOADER_SOURCE = "extensions/feishu/src/sdk.ts";

let tempRoot = "";
let packageRoot = "";
let outDir = "";
let cliEntry = "";
let feishuEntry = "";
let feishuSdkLoaderEntry = "";
let feishuSdkInstall = "";
let testHome = "";
let testState = "";
let rootRuntimePackages: string[] = [];

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function listJavaScriptFiles(root: string): Promise<string[]> {
  const entries = await fs.readdir(root, { withFileTypes: true });
  const nested = await Promise.all(
    entries.map(async (entry) => {
      const entryPath = path.join(root, entry.name);
      if (entry.isDirectory()) {
        return await listJavaScriptFiles(entryPath);
      }
      return entry.isFile() && entry.name.endsWith(".js") ? [entryPath] : [];
    }),
  );
  return nested.flat();
}

async function stagePackageLink(packageName: string, targetNodeModules: string): Promise<void> {
  const packageSegments = packageName.split("/");
  const sourcePath = path.join(process.cwd(), "node_modules", ...packageSegments);
  const targetPath = path.join(targetNodeModules, ...packageSegments);
  await fs.mkdir(path.dirname(targetPath), { recursive: true });
  await fs.symlink(await fs.realpath(sourcePath), targetPath, process.platform === "win32" ? "junction" : "dir");
}

async function stageRootRuntimePackages(): Promise<void> {
  const manifest = JSON.parse(await fs.readFile(path.join(process.cwd(), "package.json"), "utf8")) as {
    dependencies?: Record<string, string>;
    optionalDependencies?: Record<string, string>;
  };
  rootRuntimePackages = [
    ...new Set([...Object.keys(manifest.dependencies ?? {}), ...Object.keys(manifest.optionalDependencies ?? {})]),
  ].toSorted();

  const rootNodeModules = path.join(packageRoot, "node_modules");
  await Promise.all(
    rootRuntimePackages
      .filter((packageName) => packageName !== FEISHU_SDK)
      .map(async (packageName) => await stagePackageLink(packageName, rootNodeModules)),
  );
}

function runNode(args: string[]) {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: testHome,
    NO_COLOR: "1",
    PLAYER_ONE_CONFIG_PATH: path.join(testState, "1p.json"),
    PLAYER_ONE_STATE_DIR: testState,
  };
  delete env.NODE_OPTIONS;
  delete env.NODE_PATH;

  return spawnSync(process.execPath, args, {
    cwd: packageRoot,
    encoding: "utf8",
    env,
    timeout: 30_000,
  });
}

function resolveFrom(entryPath: string, specifier: string): string | undefined {
  try {
    return createRequire(entryPath).resolve(specifier);
  } catch {
    return undefined;
  }
}

function outputExcerpt(value: string): string {
  const maxLength = 6_000;
  if (value.length <= maxLength) {
    return value;
  }
  const headLength = 1_000;
  return `${value.slice(0, headLength)}\n… ${value.length - maxLength} characters omitted …\n${value.slice(-(maxLength - headLength))}`;
}

function commandFailure(result: ReturnType<typeof runNode>): string {
  return [
    result.error ? String(result.error) : undefined,
    result.stdout ? `stdout:\n${outputExcerpt(result.stdout)}` : undefined,
    result.stderr ? `stderr:\n${outputExcerpt(result.stderr)}` : undefined,
  ]
    .filter(Boolean)
    .join("\n");
}

describe.sequential("built CLI and Feishu runtime output", () => {
  beforeAll(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-built-cli-feishu-"));
    packageRoot = path.join(tempRoot, "package");
    outDir = path.join(packageRoot, "dist");
    testHome = path.join(tempRoot, "home");
    testState = path.join(tempRoot, "state");
    await fs.mkdir(outDir, { recursive: true });
    await fs.mkdir(testHome, { recursive: true });
    await fs.mkdir(testState, { recursive: true });
    await fs.writeFile(path.join(packageRoot, "package.json"), '{"type":"module"}\n', "utf8");

    const { build } = await import(tsdownModuleUrl);
    await build({
      clean: false,
      config: false,
      deps: {
        neverBundle: ["@lancedb/lancedb", FEISHU_SDK],
      },
      dts: false,
      entry: {
        entry: "src/entry.ts",
        [FEISHU_ENTRY]: FEISHU_SOURCE,
        [FEISHU_SDK_LOADER_ENTRY]: FEISHU_SDK_LOADER_SOURCE,
      },
      env: { NODE_ENV: "production" },
      fixedExtension: false,
      logLevel: "error",
      minify: true,
      outDir,
      platform: "node",
    });
    await stageRootRuntimePackages();

    cliEntry = path.join(outDir, "entry.js");
    feishuEntry = path.join(outDir, `${FEISHU_ENTRY}.js`);
    feishuSdkLoaderEntry = path.join(outDir, `${FEISHU_SDK_LOADER_ENTRY}.js`);
    feishuSdkInstall = path.join(outDir, "extensions", "feishu", "node_modules", ...FEISHU_SDK.split("/"));
  }, 120_000);

  afterAll(async () => {
    if (tempRoot) {
      await fs.rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("keeps the Feishu SDK out of the emitted package root", async () => {
    expect(rootRuntimePackages).not.toContain(FEISHU_SDK);
    expect(await pathExists(path.join(packageRoot, "node_modules", ...FEISHU_SDK.split("/")))).toBe(false);
    expect(await pathExists(feishuSdkInstall)).toBe(false);
    expect(resolveFrom(cliEntry, FEISHU_SDK)).toBeUndefined();
  });

  it.each([
    ["root", ["--help"]],
    ["agents", ["agents", "--help"]],
    ["agents bind", ["agents", "bind", "--help"]],
    ["agents list", ["agents", "list", "--help"]],
    ["configure", ["configure", "--help"]],
    ["channels", ["channels", "--help"]],
    ["status", ["status", "--help"]],
  ])("boots the emitted %s help command without the Feishu SDK installed", async (_label, args) => {
    expect(await pathExists(feishuSdkInstall)).toBe(false);
    expect(resolveFrom(cliEntry, FEISHU_SDK)).toBeUndefined();
    const result = runNode([cliEntry, ...args]);
    expect(result.status, commandFailure(result)).toBe(0);
    expect(result.stderr).not.toContain(FEISHU_SDK);
  });

  it("requires the emitted Feishu entry synchronously without its SDK, which loads on first use", async () => {
    // The plugin loader requires plugin entries synchronously. A top-level
    // await in the Feishu graph made that fail with ERR_REQUIRE_ASYNC_MODULE (#833).
    expect(await pathExists(feishuSdkInstall)).toBe(false);
    const script = [
      "const pluginModule = require(process.argv[1]);",
      'if (typeof pluginModule.default?.register !== "function") {',
      '  throw new Error("Feishu entry did not expose plugin registration");',
      "}",
      "const { loadLarkSdk } = require(process.argv[2]);",
      "try {",
      "  loadLarkSdk();",
      "} catch (error) {",
      "  console.error(String(error));",
      "  process.exit(3);",
      "}",
    ].join("\n");
    const result = runNode(["--eval", script, feishuEntry, feishuSdkLoaderEntry]);

    expect(result.status, commandFailure(result)).toBe(3);
    expect(result.stderr).toContain(FEISHU_SDK);
    expect(result.stderr).not.toContain("ERR_REQUIRE_ASYNC_MODULE");
  });

  it("loads the Feishu SDK from its extension-local install", async () => {
    await stagePackageLink(FEISHU_SDK, path.join(outDir, "extensions", "feishu", "node_modules"));
    expect(await pathExists(feishuSdkInstall)).toBe(true);
    expect(resolveFrom(cliEntry, FEISHU_SDK)).toBeUndefined();

    const script = [
      "const pluginModule = require(process.argv[1]);",
      'if (typeof pluginModule.default?.register !== "function") {',
      '  throw new Error("Feishu entry did not expose plugin registration");',
      "}",
      "const sdk = require(process.argv[2]).loadLarkSdk();",
      'if (typeof sdk.Client !== "function") {',
      '  throw new Error("the Feishu SDK loader did not return Client");',
      "}",
    ].join("\n");
    const result = runNode(["--eval", script, feishuEntry, feishuSdkLoaderEntry]);

    expect(result.status, commandFailure(result)).toBe(0);
    expect(result.stderr).not.toContain("__dirname is not defined");
  });

  it("does not embed the Feishu SDK's CommonJS __dirname fallback in ESM output", async () => {
    const emittedFiles = await listJavaScriptFiles(outDir);
    const unsafeChunks: string[] = [];

    for (const emittedFile of emittedFiles) {
      const contents = await fs.readFile(emittedFile, "utf8");
      if (contents.includes(FEISHU_SDK) && /\.resolve\(__dirname/u.test(contents)) {
        unsafeChunks.push(path.relative(outDir, emittedFile));
      }
    }

    expect(unsafeChunks).toEqual([]);
  });
});
