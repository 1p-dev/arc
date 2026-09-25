/**
 * The Lark SDK loads on first use, synchronously, from the extension's own
 * node_modules (#833).
 *
 * The plugin loader requires plugin modules synchronously, and sdk.ts used to
 * `await import(...)` the SDK at its top level: Node refuses such a graph with
 * ERR_REQUIRE_ASYNC_MODULE, and jiti's transform cannot run it either, so the
 * feishu channel could not load at all.
 *
 * The SDK is a neverBundle dependency staged only into
 * dist/extensions/feishu/node_modules, and the build moves this module into a
 * shared chunk at the dist root. The dist case below bundles sdk.ts into a file
 * at the root of a temporary dist, with a stand-in SDK installed only in
 * dist/extensions/feishu/node_modules, and requires it the way the loader does.
 */
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const here = path.dirname(fileURLToPath(import.meta.url));
const nodeRequire = createRequire(import.meta.url);
const LOADS = "__feishuStandInLarkLoads";

type SdkModule = typeof import("./sdk.js");

let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "feishu-sdk-chunk-"));
  delete (globalThis as Record<string, unknown>)[LOADS];
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
  delete (globalThis as Record<string, unknown>)[LOADS];
});

function installStandInSdk(nodeModulesDir: string): void {
  const dir = path.join(nodeModulesDir, "@larksuiteoapi", "node-sdk");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({ name: "@larksuiteoapi/node-sdk", main: "index.js" }),
  );
  fs.writeFileSync(
    path.join(dir, "index.js"),
    `globalThis.${LOADS} = (globalThis.${LOADS} ?? 0) + 1;\nexports.Client = function Client() {};\nexports.standIn = true;\n`,
  );
}

async function bundleIntoDistChunk(): Promise<string> {
  const distDir = path.join(root, "dist");
  fs.mkdirSync(distDir, { recursive: true });
  const outfile = path.join(distDir, "feishu-sdk-chunk.mjs");
  await build({
    entryPoints: [path.join(here, "sdk.ts")],
    outfile,
    bundle: true,
    format: "esm",
    platform: "node",
    packages: "external",
    logLevel: "silent",
  });
  return outfile;
}

describe("the Feishu SDK shipped in a dist chunk", () => {
  it("requires synchronously, loads nothing until first use, then resolves the extension-local SDK once", async () => {
    const chunk = await bundleIntoDistChunk();
    installStandInSdk(path.join(root, "dist", "extensions", "feishu", "node_modules"));

    const mod = nodeRequire(chunk) as SdkModule;
    expect((globalThis as Record<string, unknown>)[LOADS]).toBeUndefined();

    const sdk = mod.loadLarkSdk() as unknown as { Client: unknown; standIn?: boolean };
    expect(sdk.standIn).toBe(true);
    expect(typeof sdk.Client).toBe("function");
    expect(mod.loadLarkSdk()).toBe(sdk);
    expect((globalThis as Record<string, unknown>)[LOADS]).toBe(1);
  });

  it("names the SDK when it is not installed", async () => {
    const chunk = await bundleIntoDistChunk();
    const mod = nodeRequire(chunk) as SdkModule;

    expect(() => mod.loadLarkSdk()).toThrow(/@larksuiteoapi\/node-sdk/);
  });
});

describe("the Feishu SDK from source", () => {
  it("resolves the installed SDK", async () => {
    const { loadLarkSdk } = await import("./sdk.js");

    expect(typeof loadLarkSdk().Client).toBe("function");
  });
});
