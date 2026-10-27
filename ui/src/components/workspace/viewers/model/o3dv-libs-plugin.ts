/**
 * The build's half of o3dv-libs.ts: points Online 3D Viewer's parser addresses at the UI's own copies and serves
 * those copies, and gives three's loaders the bounded fflate (fflate-bounded.ts) in place of the copy they bundle. The build rewrites the viewer's module and writes the files under `assets/3d/`; the dev server
 * pre-bundles the viewer with esbuild, which a Vite transform never sees, so the same rewrite runs as an esbuild
 * plugin there, and the files are served straight from node_modules.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Plugin } from "vite";
import { o3dvLibAssetPath } from "./o3dv-assets";
import { O3DV_MODULE, O3DV_SERVED, rewriteO3dvLibUrls } from "./o3dv-libs";

function contentType(file: string): string {
  if (file.endsWith(".wasm")) return "application/wasm";
  if (file.endsWith(".jpg")) return "image/jpeg";
  if (file.endsWith(".txt")) return "text/plain; charset=utf-8";
  return "text/javascript; charset=utf-8";
}

/** Each package installed at the version the table names, or the build stops: a library's .wasm must match its script. */
function checkInstalledVersions(root: string): void {
  for (const lib of O3DV_SERVED) {
    const manifest = path.join(root, "node_modules", lib.pkg, "package.json");
    const installed = (JSON.parse(fs.readFileSync(manifest, "utf8")) as { version?: string }).version;
    if (installed !== lib.version) {
      throw new Error(`o3dv-libs.ts serves ${lib.pkg}@${lib.version}, but ${installed ?? "nothing"} is installed`);
    }
  }
}

/**
 * The dev server keeps a pre-bundled dependency until its lock file or its config changes, and it reads an esbuild
 * plugin by name only: a name carrying the rewrite's own source bundles the viewer again whenever the rewrite changes.
 */
const REWRITE_ID = createHash("sha256")
  .update(fs.readFileSync(path.join(__dirname, "o3dv-libs.ts")))
  .update(fs.readFileSync(path.join(__dirname, "o3dv-assets.ts")))
  .update(fs.readFileSync(path.join(__dirname, "fflate-bounded.ts")))
  .digest("hex")
  .slice(0, 8);

/** three's bundled fflate, which its 3MF, AMF and FBX loaders import, and the bounded one they get instead. */
const THREE_FFLATE = /[\\/]three[\\/]examples[\\/]jsm[\\/]libs[\\/]fflate\.module\.js$/;
export const FFLATE_BOUNDED = path.join(__dirname, "fflate-bounded.ts");

/** The module an import resolves to from three's loaders, by the path it names (`../libs/fflate.module.js`). */
export function isThreeFflate(source: string, importer: string | undefined): boolean {
  if (!importer || !source.startsWith(".")) return false;
  const from = importer.replace(/\\/g, "/").split("?")[0];
  return THREE_FFLATE.test(path.posix.join(path.posix.dirname(from), source));
}

export function o3dvLocalLibs(): Plugin {
  let base = "/";
  let root = process.cwd();
  const sourceOf = (pkg: string, file: string) => path.join(root, "node_modules", pkg, file);

  return {
    name: "o3dv-local-libs",
    // Before Vite's own resolver, so three's loaders never reach their bundled fflate.
    enforce: "pre",
    resolveId(source, importer) {
      return isThreeFflate(source, importer) ? FFLATE_BOUNDED : null;
    },
    config() {
      return {
        optimizeDeps: {
          esbuildOptions: {
            plugins: [
              {
                name: `o3dv-local-libs-${REWRITE_ID}`,
                setup(build) {
                  build.onResolve({ filter: /fflate\.module\.js$/ }, (args) =>
                    isThreeFflate(args.path, args.importer) ? { path: FFLATE_BOUNDED } : undefined,
                  );
                  build.onLoad({ filter: O3DV_MODULE }, async (args) => ({
                    contents: rewriteO3dvLibUrls(await fs.promises.readFile(args.path, "utf8"), base),
                    loader: "js",
                  }));
                },
              },
            ],
          },
        },
      };
    },
    configResolved(config) {
      base = config.base;
      root = config.root;
      checkInstalledVersions(root);
    },
    transform(code, id) {
      return O3DV_MODULE.test(id) ? { code: rewriteO3dvLibUrls(code, base), map: null } : null;
    },
    generateBundle() {
      for (const lib of O3DV_SERVED) {
        for (const file of lib.files) {
          this.emitFile({ type: "asset", fileName: o3dvLibAssetPath(lib, file), source: fs.readFileSync(sourceOf(lib.pkg, file)) });
        }
      }
    },
    configureServer(server) {
      // Exact paths only: nothing outside the table is reachable through this.
      const served = new Map<string, string>();
      for (const lib of O3DV_SERVED) {
        for (const file of lib.files) served.set(`${base}${o3dvLibAssetPath(lib, file)}`, sourceOf(lib.pkg, file));
      }
      server.middlewares.use((req, res, next) => {
        const file = served.get((req.url ?? "").split("?")[0]);
        if (!file) return next();
        res.setHeader("Content-Type", contentType(file));
        fs.createReadStream(file).pipe(res);
      });
    },
  };
}
