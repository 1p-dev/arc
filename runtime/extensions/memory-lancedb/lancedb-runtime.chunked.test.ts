/**
 * The build moves lancedb-runtime into a shared chunk at the dist root
 * (dist/lancedb-runtime-<hash>.js; dist/extensions/memory-lancedb/lancedb-runtime.js
 * is only a facade re-exporting it). A path relative to import.meta.url then
 * points at dist/, not at this extension's directory, and the module used to
 * read ./package.json that way while it was evaluated: ENOENT on
 * dist/package.json, so memory-lancedb could not load from any build (#834).
 *
 * This bundles the real module into a file of its own in a temporary dist
 * directory with no package.json beside it, the shape the build produces, and
 * requires it the way the plugin loader does.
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

let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "lancedb-runtime-chunk-"));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

async function bundleIntoDistChunk(): Promise<string> {
  const distDir = path.join(root, "dist");
  fs.mkdirSync(distDir, { recursive: true });
  const outfile = path.join(distDir, "lancedb-runtime-chunk.mjs");
  await build({
    entryPoints: [path.join(here, "lancedb-runtime.ts")],
    outfile,
    bundle: true,
    format: "esm",
    platform: "node",
    packages: "external",
    logLevel: "silent",
    plugins: [
      {
        // The SDK barrel re-exports the whole plugin SDK; the module only
        // needs resolveStateDir from it.
        name: "stub-plugin-sdk-barrel",
        setup(pluginBuild) {
          pluginBuild.onResolve({ filter: /^\.\/api\.js$/ }, () => ({ path: "api", namespace: "stub" }));
          pluginBuild.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
            contents: `export const resolveStateDir = () => ${JSON.stringify(root)};`,
            loader: "js",
          }));
        },
      },
    ],
  });
  return outfile;
}

describe("lancedb-runtime shipped in a dist chunk", () => {
  it("loads, and keeps the @lancedb/lancedb spec from the extension's package.json", async () => {
    const chunk = await bundleIntoDistChunk();
    expect(fs.existsSync(path.join(path.dirname(chunk), "package.json"))).toBe(false);

    const mod = nodeRequire(chunk) as typeof import("./lancedb-runtime.js");

    const expectedSpec = (
      JSON.parse(fs.readFileSync(path.join(here, "package.json"), "utf8")) as {
        dependencies: Record<string, string>;
      }
    ).dependencies["@lancedb/lancedb"];
    let manifestSeen: { dependencies: Record<string, string> } | undefined;
    const lancedb = { connect: () => undefined } as unknown as typeof import("@lancedb/lancedb");
    const loader = mod.createLanceDbRuntimeLoader({
      env: {},
      importBundled: async () => {
        throw new Error("no bundled @lancedb/lancedb here");
      },
      resolveRuntimeEntry: ({ manifest }) => {
        manifestSeen = manifest;
        return path.join(root, "lancedb-entry.js");
      },
      importResolved: async () => lancedb,
    });

    await expect(loader.load()).resolves.toBe(lancedb);
    expect(manifestSeen?.dependencies).toEqual({ "@lancedb/lancedb": expectedSpec });
  });
});
