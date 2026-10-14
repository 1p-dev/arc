/**
 * The build moves extension modules into shared chunks at the dist root, away
 * from the extension directory whose node_modules holds their external
 * dependencies (#833, #834, #838). These helpers reproduce that layout for one
 * module: bundle it into a file at the root of a temporary dist, and install a
 * stand-in package wherever a test wants one.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build, type Plugin } from "esbuild";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

/** Plugin-SDK subpaths a bundled test module may import, mapped to the one source file it needs. */
const SDK_SUBPATH_SOURCES: Record<string, string> = {
  "player-one/plugin-sdk/infra-runtime": path.join(repoRoot, "src", "infra", "extension-dependency.ts"),
};

/**
 * Bundle `entry` into `<distDir>/<name>.mjs`, with every package left external
 * as the real build leaves an extension's staged dependencies. `stubs` replaces
 * an import specifier with module source.
 */
export async function bundleIntoDistChunk(params: {
  entry: string;
  distDir: string;
  name: string;
  stubs?: Record<string, string>;
}): Promise<string> {
  fs.mkdirSync(params.distDir, { recursive: true });
  const outfile = path.join(params.distDir, `${params.name}.mjs`);
  const stubs = params.stubs ?? {};
  const redirect: Plugin = {
    name: "dist-chunk-redirects",
    setup(pluginBuild) {
      pluginBuild.onResolve({ filter: /.*/ }, (args) => {
        if (args.path in stubs) {
          return { path: args.path, namespace: "stub" };
        }
        const source = SDK_SUBPATH_SOURCES[args.path];
        return source ? { path: source } : undefined;
      });
      pluginBuild.onLoad({ filter: /.*/, namespace: "stub" }, (args) => ({
        contents: stubs[args.path],
        loader: "js",
      }));
    },
  };
  await build({
    entryPoints: [params.entry],
    outfile,
    bundle: true,
    format: "esm",
    platform: "node",
    packages: "external",
    logLevel: "silent",
    plugins: [redirect],
  });
  return outfile;
}

/** A CommonJS package `name` under `nodeModulesDir` whose index.js is `source`. */
export function installStandInPackage(nodeModulesDir: string, name: string, source: string): void {
  const dir = path.join(nodeModulesDir, ...name.split("/"));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name, main: "index.js" }));
  fs.writeFileSync(path.join(dir, "index.js"), source);
}
