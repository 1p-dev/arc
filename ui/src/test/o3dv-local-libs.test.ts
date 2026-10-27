import fs from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { o3dvLocalLibs } from "@/components/workspace/viewers/model/o3dv-libs-plugin";
import { o3dvLibAssetPath } from "@/components/workspace/viewers/model/o3dv-assets";
import { O3DV_OCCT, O3DV_SERVED, rewriteO3dvLibUrls } from "@/components/workspace/viewers/model/o3dv-libs";

// Online 3D Viewer loads its parsers from jsDelivr; the build points it at the UI's own copies, and starts the
// OpenCascade worker from its own address so the server can give that script the policy it runs under
// (o3dv-libs.ts, runtime/src/gateway/control-ui-csp.ts buildWasmWorkerCspHeader). A release of the viewer that moves
// or adds a library has to fail the build, never reach for the internet.

const UI = path.resolve(__dirname, "../..");
const VIEWER = fs.readFileSync(path.join(UI, "node_modules/online-3d-viewer/build/engine/o3dv.module.js"), "utf8");

describe("the viewer's library addresses", () => {
  it("leave no address on another origin in the installed viewer", () => {
    const out = rewriteO3dvLibUrls(VIEWER, "/");
    expect(VIEWER).toContain("cdn.jsdelivr.net");
    expect(out).not.toContain("cdn.jsdelivr.net");
    expect(out).toContain('new URL("/assets/3d/draco3d@1.5.7/draco_decoder_nodejs.js", self.location.href).href');
  });

  it("start the OpenCascade worker from its own address on this origin, not from a blob", () => {
    const out = rewriteO3dvLibUrls(VIEWER, "/");
    const factory = /function CreateOcctWorker \(worker\)\n\{\n([\s\S]*?)\n\}\n/.exec(out)?.[1] ?? "";
    expect(factory).toBe(
      '\treturn Promise.resolve (new Worker (new URL("/assets/3d/occt-import-js@0.0.22/dist/occt-import-js-worker.js", self.location.href).href));',
    );
    expect(out).not.toContain("occtWorkerUrl = URL.createObjectURL");
  });

  it("follow the UI's base path", () => {
    expect(rewriteO3dvLibUrls(VIEWER, "/ui/")).toContain('"/ui/assets/3d/occt-import-js@0.0.22/dist/occt-import-js-worker.js"');
  });

  it("fail when the viewer's worker factory changed", () => {
    expect(() => rewriteO3dvLibUrls(VIEWER.replace("function CreateOcctWorker (worker)", "function MakeWorker ()"), "/")).toThrow(
      /CreateOcctWorker/,
    );
  });

  it("fail when an address moved", () => {
    const moved = VIEWER.replace("draco3d@1.5.7", "draco3d@1.5.8");
    expect(() => rewriteO3dvLibUrls(moved, "/")).toThrow(/draco3d@1.5.7/);
  });

  it("fail on an address on another origin the table does not know", () => {
    const added = `${VIEWER}\nLoadExternalLibraryFromUrl ('https://unpkg.com/new-parser@1.0.0/parser.js');\n`;
    expect(() => rewriteO3dvLibUrls(added, "/")).toThrow(/still loads code from/);
    const elsewhere = `${VIEWER}\nimportScripts ('https://example.com/x/parser.mjs');\n`;
    expect(() => rewriteO3dvLibUrls(elsewhere, "/")).toThrow(/still loads code from/);
  });
});

describe("what the build serves", () => {
  it("has every file installed, at the version the table names", () => {
    for (const lib of O3DV_SERVED) {
      const manifest = JSON.parse(fs.readFileSync(path.join(UI, "node_modules", lib.pkg, "package.json"), "utf8"));
      expect(manifest.version, lib.pkg).toBe(lib.version);
      for (const file of lib.files) expect(fs.existsSync(path.join(UI, "node_modules", lib.pkg, file)), file).toBe(true);
    }
  });

  it("keeps the build's table out of the page: the viewer imports only where its files are served", () => {
    for (const file of ["ModelViewer.tsx", "ModelViewerControls.tsx", "model-scene.ts", "model-export.ts", "model-file.ts"]) {
      const source = fs.readFileSync(path.join(UI, "src/components/workspace/viewers/model", file), "utf8");
      expect(source, file).not.toMatch(/from "\.\/o3dv-libs"/);
    }
  });

  it("serves the worker the table names, and neither Rhino nor IFC", () => {
    expect(O3DV_OCCT.files).toContain(O3DV_OCCT.worker);
    const pkgs = O3DV_SERVED.map((lib) => lib.pkg);
    expect(pkgs).not.toContain("rhino3dm");
    expect(pkgs).not.toContain("web-ifc");
  });

  it("serves the dev copies at their exact paths only", async () => {
    const plugin = o3dvLocalLibs();
    (plugin.configResolved as (config: unknown) => void)({ base: "/", root: UI });
    let handler: ((req: { url?: string }, res: unknown, next: () => void) => void) | null = null;
    (plugin.configureServer as (server: unknown) => void)({ middlewares: { use: (fn: typeof handler) => (handler = fn) } });
    expect(handler).not.toBeNull();

    const worker = `/${o3dvLibAssetPath(O3DV_OCCT, O3DV_OCCT.worker)}`;
    const res = Object.assign(new PassThrough(), { setHeader: vi.fn() });
    const chunks: Buffer[] = [];
    res.on("data", (chunk: Buffer) => chunks.push(chunk));
    const done = new Promise((resolve) => res.on("end", resolve));
    handler!({ url: `${worker}?t=1` }, res, () => {
      throw new Error("next() for a served file");
    });
    await done;
    expect(res.setHeader).toHaveBeenCalledWith("Content-Type", "text/javascript; charset=utf-8");
    expect(Buffer.concat(chunks).toString()).toContain("importScripts");

    for (const url of [
      "/assets/3d/occt-import-js@0.0.22/package.json",
      "/assets/3d/occt-import-js@0.0.22/dist/../package.json",
      "/assets/3d/occt-import-js@0.0.22/dist/..%2fpackage.json",
      "/assets/3d/../../package.json",
      "/assets/3d/OCCT-IMPORT-JS@0.0.22/dist/occt-import-js-worker.js",
      "/assets/3d/rhino3dm@8.17.0/rhino3dm.min.js",
    ]) {
      const next = vi.fn();
      handler!({ url }, { setHeader: vi.fn() }, next);
      expect(next, url).toHaveBeenCalledOnce();
    }
  });
});
