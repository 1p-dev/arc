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
const FEISHU_RUNTIME_ENTRY = "extensions/feishu/sdk-runtime";
const FEISHU_RUNTIME_SOURCE = "extensions/feishu/sdk-runtime.ts";

let tempRoot = "";
let packageRoot = "";
let outDir = "";
let cliEntry = "";
let feishuEntry = "";
let feishuRuntimeEntry = "";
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
  await fs.symlink(
    await fs.realpath(sourcePath),
    targetPath,
    process.platform === "win32" ? "junction" : "dir",
  );
}

async function stageRootRuntimePackages(): Promise<void> {
  const manifest = JSON.parse(
    await fs.readFile(path.join(process.cwd(), "package.json"), "utf8"),
  ) as {
    dependencies?: Record<string, string>;
    optionalDependencies?: Record<string, string>;
  };
  rootRuntimePackages = [
    ...new Set([
      ...Object.keys(manifest.dependencies ?? {}),
      ...Object.keys(manifest.optionalDependencies ?? {}),
    ]),
  ].sort();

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
    OPENCLAW_CONFIG_PATH: path.join(testState, "openclaw.json"),
    OPENCLAW_STATE_DIR: testState,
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
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-built-cli-feishu-"));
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
        [FEISHU_RUNTIME_ENTRY]: FEISHU_RUNTIME_SOURCE,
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
    feishuRuntimeEntry = path.join(outDir, `${FEISHU_RUNTIME_ENTRY}.js`);
    feishuSdkInstall = path.join(
      outDir,
      "extensions",
      "feishu",
      "node_modules",
      ...FEISHU_SDK.split("/"),
    );
  }, 120_000);

  afterAll(async () => {
    if (tempRoot) {
      await fs.rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("keeps the Feishu SDK out of the emitted package root", async () => {
    expect(rootRuntimePackages).not.toContain(FEISHU_SDK);
    expect(await pathExists(path.join(packageRoot, "node_modules", ...FEISHU_SDK.split("/")))).toBe(
      false,
    );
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

  it("fails the emitted Feishu entry only because its extension-local SDK is absent", async () => {
    expect(await pathExists(feishuSdkInstall)).toBe(false);
    const result = runNode([
      "--input-type=module",
      "--eval",
      "await import(process.argv[1]);",
      pathToFileURL(feishuEntry).href,
    ]);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("ERR_MODULE_NOT_FOUND");
    expect(result.stderr).toContain(FEISHU_SDK);
  });

  it("loads the emitted Feishu entry from its extension-local SDK", async () => {
    const emittedRuntime = await fs.readFile(feishuRuntimeEntry, "utf8");
    expect(emittedRuntime).toContain(FEISHU_SDK);
    expect(emittedRuntime).not.toContain("resolve(__dirname");

    await stagePackageLink(FEISHU_SDK, path.join(outDir, "extensions", "feishu", "node_modules"));
    expect(await pathExists(feishuSdkInstall)).toBe(true);
    expect(resolveFrom(cliEntry, FEISHU_SDK)).toBeUndefined();
    expect(resolveFrom(feishuRuntimeEntry, FEISHU_SDK)).toBeDefined();

    const script = [
      "const pluginModule = await import(process.argv[1]);",
      "const sdkModule = await import(process.argv[2]);",
      'if (typeof pluginModule.default?.register !== "function") {',
      '  throw new Error("Feishu entry did not expose plugin registration");',
      "}",
      'if (typeof sdkModule.default?.Client !== "function") {',
      '  throw new Error("Feishu SDK runtime did not expose Client");',
      "}",
    ].join("\n");
    const result = runNode([
      "--input-type=module",
      "--eval",
      script,
      pathToFileURL(feishuEntry).href,
      pathToFileURL(feishuRuntimeEntry).href,
    ]);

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
