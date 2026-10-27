/**
 * The parser libraries Online 3D Viewer (`online-3d-viewer`) loads at run time, and the UI's own copies of them.
 *
 * The viewer fetches its parsers from jsDelivr, at addresses written into its code. The UI's CSP runs scripts from its
 * own origin only, and a person's own machine should not call a third party to open their file, so the build serves
 * the ones it uses under `assets/3d/` and points the viewer there (o3dv-libs-plugin.ts). Each version is pinned in
 * ui/package.json to the one the viewer names; the plugin refuses to build when they differ. Every library finds its
 * .wasm beside its own script, so each keeps its package's layout under a folder named for its version, which also lets
 * nginx cache `assets/` for a year.
 *
 * OpenCascade (occt-import-js: STEP, IGES, BREP, FreeCAD) writes code at run time (Emscripten's embind builds its
 * call wrappers with `new Function`), which the page's CSP refuses. The viewer runs it in a worker, so the worker is
 * started from its own address on this origin instead of the blob the viewer makes, and the server sends that script
 * a policy of its own that allows it (`buildWasmWorkerCspHeader`, runtime/src/gateway/control-ui-csp.ts; operator,
 * 2026-10-27). The page's policy is unchanged. Rhino (rhino3dm) and IFC (web-ifc) do the same but run on the page
 * itself, so they are not served and their formats are not opened (model-formats.ts).
 */

import { ENVIRONMENT_PACKAGE, o3dvLibAssetPath, type O3dvServedFiles } from "./o3dv-assets";

/** A library address in the viewer's code, replaced whole by the path of its copy here. */
interface O3dvLibAddress extends O3dvServedFiles {
  cdnUrl: string;
  /** What the address names, as a path in the package. */
  entry: string;
}

/** OpenCascade, whose worker the viewer starts in `CreateOcctWorker`, which the rewrite replaces. */
export const O3DV_OCCT: O3dvServedFiles & { worker: string } = {
  pkg: "occt-import-js",
  version: "0.0.22",
  worker: "dist/occt-import-js-worker.js",
  files: ["dist/occt-import-js.js", "dist/occt-import-js.wasm", "dist/occt-import-js-worker.js"],
};

const ADDRESSES: readonly O3dvLibAddress[] = [
  {
    // Compressed glTF. The decoder is WebAssembly without embind, so it runs on the page.
    // jsDelivr minifies a file on request; the package ships only the unminified one.
    cdnUrl: "https://cdn.jsdelivr.net/npm/draco3d@1.5.7/draco_decoder_nodejs.min.js",
    pkg: "draco3d",
    version: "1.5.7",
    entry: "draco_decoder_nodejs.js",
    files: ["draco_decoder_nodejs.js", "draco_decoder.wasm"],
  },
  // Not served and not installed: pointed here only so that nothing can reach jsDelivr. Their formats never reach
  // the viewer (model-formats.ts).
  { cdnUrl: "https://cdn.jsdelivr.net/npm/rhino3dm@8.17.0/rhino3dm.min.js", pkg: "rhino3dm", version: "8.17.0", entry: "rhino3dm.min.js", files: [] },
  { cdnUrl: "https://cdn.jsdelivr.net/npm/web-ifc@0.0.68/web-ifc-api-iife.js", pkg: "web-ifc", version: "0.0.68", entry: "web-ifc-api-iife.js", files: [] },
];

/** Everything the build serves for the viewer, each checked against its installed version. */
export const O3DV_SERVED: readonly O3dvServedFiles[] = [
  O3DV_OCCT,
  ...ADDRESSES.filter((lib) => lib.files.length > 0),
  ENVIRONMENT_PACKAGE,
];

/** The viewer's own module, wherever the package is installed. */
export const O3DV_MODULE = /[\\/]online-3d-viewer[\\/]build[\\/]engine[\\/]o3dv\.module\.js$/;

/** The viewer's worker factory, which fetches the OCCT worker from jsDelivr and runs it from a blob. */
const OCCT_WORKER_FACTORY = /function CreateOcctWorker \(worker\)\r?\n\{[\s\S]*?\r?\n\}\r?\n/;

/** An address left in the viewer's code that would still load a script or a module from another origin. */
const REMOTE_CODE = /cdn\.jsdelivr\.net|unpkg\.com|https?:\/\/[^'"\s]+\.(?:m?js|wasm)\b/;

/** An absolute address for a served file, built where it is used: a worker resolves nothing against a page. */
function localUrl(base: string, lib: O3dvServedFiles, file: string): string {
  return `new URL(${JSON.stringify(`${base}${o3dvLibAssetPath(lib, file)}`)}, self.location.href).href`;
}

/**
 * The viewer's code with every library address pointing at the UI's own copy and the OCCT worker started from its own
 * address. Throws when the code is not what the table expects or an address it does not know is left, so a release of
 * the viewer that moves or adds a library fails the build instead of reaching for the internet.
 */
export function rewriteO3dvLibUrls(code: string, base: string): string {
  if (!OCCT_WORKER_FACTORY.test(code)) {
    throw new Error("online-3d-viewer no longer has CreateOcctWorker as o3dv-libs.ts expects it");
  }
  let out = code.replace(
    OCCT_WORKER_FACTORY,
    `function CreateOcctWorker (worker)\n{\n\treturn Promise.resolve (new Worker (${localUrl(base, O3DV_OCCT, O3DV_OCCT.worker)}));\n}\n`,
  );
  for (const lib of ADDRESSES) {
    const literal = `'${lib.cdnUrl}'`;
    if (!out.includes(literal)) {
      throw new Error(`online-3d-viewer no longer loads ${lib.cdnUrl}: update o3dv-libs.ts`);
    }
    out = out.split(literal).join(localUrl(base, lib, lib.entry));
  }
  const left = REMOTE_CODE.exec(out);
  if (left) {
    throw new Error(`online-3d-viewer still loads code from ${left[0]}: add it to o3dv-libs.ts`);
  }
  return out;
}
