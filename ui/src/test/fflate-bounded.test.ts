import fs from "node:fs";
import path from "node:path";
import { strFromU8, strToU8, zipSync, zlibSync } from "fflate";
import { describe, expect, it } from "vitest";
import {
  DecompressionBudgetError,
  inflateWithin,
  strFromU8 as boundedStrFromU8,
  unzipSync,
  unzlibSync,
} from "@/components/workspace/viewers/model/fflate-bounded";
import { FFLATE_BOUNDED, isThreeFflate } from "@/components/workspace/viewers/model/o3dv-libs-plugin";

// three's 3MF, AMF and FBX loaders unpack with the fflate copy three bundles (0.8.2, whose ZIP64 reader loops on a
// crafted archive); the build hands them fflate-bounded.ts instead, which is npm fflate 0.8.3 with a budget
// (security review of 2026-10-27).

const UI = path.resolve(__dirname, "../..");
const LOADERS = path.join(UI, "node_modules/three/examples/jsm/loaders");

describe("three's loaders get the bounded fflate", () => {
  it.each(["3MFLoader.js", "AMFLoader.js", "FBXLoader.js"])("%s imports the copy the build replaces", (loader) => {
    const source = fs.readFileSync(path.join(LOADERS, loader), "utf8");
    expect(source).toContain("from '../libs/fflate.module.js'");
    expect(isThreeFflate("../libs/fflate.module.js", path.join(LOADERS, loader))).toBe(true);
  });

  it("is replaced from three's loaders only, on any platform's paths", () => {
    expect(isThreeFflate("../libs/fflate.module.js", "C:\\ui\\node_modules\\three\\examples\\jsm\\loaders\\FBXLoader.js")).toBe(true);
    expect(isThreeFflate("../libs/fflate.module.js", "/ui/src/components/thing.ts")).toBe(false);
    expect(isThreeFflate("fflate", path.join(LOADERS, "FBXLoader.js"))).toBe(false);
    expect(isThreeFflate("../libs/fflate.module.js", undefined)).toBe(false);
    expect(FFLATE_BOUNDED.endsWith("fflate-bounded.ts")).toBe(true);
  });

  it("offers the rest of fflate the loaders call", () => {
    expect(boundedStrFromU8).toBe(strFromU8);
  });
});

describe("the budget", () => {
  it("inflates zlib data within it, byte for byte", () => {
    const text = "facet ".repeat(10_000);
    expect(strFromU8(inflateWithin(zlibSync(strToU8(text)), 1 << 20))).toBe(text);
    expect(strFromU8(unzlibSync(zlibSync(strToU8(text))))).toBe(text);
  });

  it("refuses a zlib bomb as soon as it passes the budget", () => {
    const bomb = zlibSync(new Uint8Array(8 * 1024 * 1024), { level: 9 });
    expect(bomb.length).toBeLessThan(64 * 1024);
    expect(() => inflateWithin(bomb, 1024 * 1024)).toThrow(DecompressionBudgetError);
  });

  it("refuses a zip that declares more than it may unpack, and opens an honest one", () => {
    const zip = new Uint8Array(zipSync({ "3D/3dmodel.model": strToU8("<model/>") }, { level: 0 }));
    expect(strFromU8(unzipSync(zip)["3D/3dmodel.model"])).toBe("<model/>");
    const view = new DataView(zip.buffer);
    for (let at = zip.length - 22; at >= 0; at -= 1) {
      if (view.getUint32(at, true) === 0x02014b50) {
        view.setUint32(at + 24, 0xfffffff0, true);
        break;
      }
    }
    expect(() => unzipSync(zip)).toThrow(DecompressionBudgetError);
  });
});
