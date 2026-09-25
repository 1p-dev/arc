import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { installStandInPackage } from "../../test/helpers/extensions/dist-chunk.js";
import { requireExtensionDependency } from "./extension-dependency.js";

let root: string;
let dist: string;
let chunkUrl: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "extension-dependency-"));
  dist = path.join(root, "dist");
  fs.mkdirSync(dist, { recursive: true });
  // A caller at the dist root, where the build puts shared chunks.
  chunkUrl = pathToFileURL(path.join(dist, "chunk-AbCdEfGh.js")).href;
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("requireExtensionDependency", () => {
  it("prefers a copy the caller's own location resolves", () => {
    installStandInPackage(path.join(dist, "node_modules"), "stand-in-dep", `exports.from = "beside";`);
    installStandInPackage(
      path.join(dist, "extensions", "demo", "node_modules"),
      "stand-in-dep",
      `exports.from = "ext";`,
    );

    expect((requireExtensionDependency(chunkUrl, "demo", "stand-in-dep") as { from: string }).from).toBe("beside");
  });

  it("falls back to the extension's own node_modules as seen from the dist root", () => {
    installStandInPackage(
      path.join(dist, "extensions", "demo", "node_modules"),
      "stand-in-dep",
      `exports.from = "ext";`,
    );

    expect((requireExtensionDependency(chunkUrl, "demo", "stand-in-dep") as { from: string }).from).toBe("ext");
  });

  it("names the package when neither place has it", () => {
    expect(() => requireExtensionDependency(chunkUrl, "demo", "stand-in-dep")).toThrow(/stand-in-dep/);
  });

  it("throws a failure inside the dependency as it is, without trying the next place", () => {
    installStandInPackage(path.join(dist, "node_modules"), "stand-in-dep", `throw new Error("broken on load");`);
    installStandInPackage(
      path.join(dist, "extensions", "demo", "node_modules"),
      "stand-in-dep",
      `exports.from = "ext";`,
    );

    expect(() => requireExtensionDependency(chunkUrl, "demo", "stand-in-dep")).toThrow("broken on load");
  });
});
