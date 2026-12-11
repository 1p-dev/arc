import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import {
  applyPiPatchEntry,
  applyUnifiedFilePatch,
  JITI_PATCH_PATH,
  JITI_PATCH_SHA256,
  JITI_PATCH_TARGETS,
  JITI_VERSION,
  PI_PATCH_MANIFEST,
} from "../../scripts/apply-pi-coding-agent-patch.mjs";

/**
 * The jiti patch (patches/jiti@2.7.0.patch, explained in patches/jiti@2.7.0.patch.md): // pii-ok: patch paths
 * upstream unjs/jiti#519's fast path for a relative `./x.js` import of `x.ts`.
 *
 * Three things are pinned here. The tree's own jiti carries the fast path, so a
 * jiti bump that drops it fails this file rather than quietly bringing back the
 * 50-100 s source plugin loads (T-73efe517553b). The postinstall driver applies
 * the patch to a bare-metal npm layout and refuses a drifted file without writing
 * anything. And the resolver's behaviour: what still wins, what changed order,
 * and that a failed import throws exactly what an unpatched jiti throws.
 *
 * The pristine file is never kept in the repository: it is the patched file with
 * the patch reversed, and its hash must be the registry's (npm pack jiti@2.7.0).
 */

const runtimeRoot = fileURLToPath(new URL("../..", import.meta.url));
const requireFromRuntime = createRequire(path.join(runtimeRoot, "package.json"));
const installedJitiRoot = path.dirname(requireFromRuntime.resolve("jiti/package.json"));
const patchText = fs.readFileSync(path.join(runtimeRoot, JITI_PATCH_PATH), "utf8");
const jitiEntry = PI_PATCH_MANIFEST.find((entry) => entry.id === "jiti")!;
const [target] = JITI_PATCH_TARGETS;
const FAST_PATH_MARKER = "/* arc patch, unjs/jiti#519:";
const sha256 = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

const installedPatched = fs.readFileSync(path.join(installedJitiRoot, target.relativePath), "utf8");
const pristine = applyUnifiedFilePatch(installedPatched, patchText, target.relativePath, { reverse: true });

const tempRoots: string[] = [];
function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of tempRoots.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("the tree's own jiti", () => {
  it("is the pinned version, patched by pnpm, with the fast path in it", () => {
    expect(JSON.parse(fs.readFileSync(path.join(installedJitiRoot, "package.json"), "utf8")).version).toBe(
      JITI_VERSION,
    );
    expect(sha256(fs.readFileSync(path.join(runtimeRoot, JITI_PATCH_PATH)))).toBe(JITI_PATCH_SHA256);
    expect(sha256(installedPatched)).toBe(target.patchedSha256);
    expect(installedPatched).toContain(FAST_PATH_MARKER);
  });

  it("is pinned exact in package.json, because a bare-metal deploy installs without a lockfile", () => {
    // A range (^2.7.0) lets that npm install take a newer jiti the moment one is
    // published; the postinstall driver then refuses it and every deploy fails.
    const pkg = JSON.parse(fs.readFileSync(path.join(runtimeRoot, "package.json"), "utf8")) as {
      dependencies: Record<string, string>;
    };
    expect(pkg.dependencies.jiti).toBe(JITI_VERSION);
  });

  it("reverses to the registry's own file", () => {
    expect(sha256(pristine)).toBe(target.pristineSha256);
    expect(pristine).not.toContain(FAST_PATH_MARKER);
  });
});

describe("delivery to a bare-metal npm layout", () => {
  const fixtures: string[] = [];
  afterEach(() => {
    for (const root of fixtures.splice(0)) {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  function npmLayout(): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "jiti-patch-"));
    fixtures.push(root);
    fs.mkdirSync(path.join(root, "patches"), { recursive: true });
    fs.copyFileSync(path.join(runtimeRoot, JITI_PATCH_PATH), path.join(root, JITI_PATCH_PATH));
    for (const installRoot of jitiEntry.installRoots) {
      const dir = path.join(root, installRoot);
      fs.mkdirSync(path.join(dir, "dist"), { recursive: true });
      fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "jiti", version: JITI_VERSION }));
      fs.writeFileSync(path.join(dir, target.relativePath), pristine);
    }
    return root;
  }
  const read = (root: string, installRoot: string) =>
    fs.readFileSync(path.join(root, installRoot, target.relativePath), "utf8");

  it("patches every copy, and a second run changes nothing", () => {
    const root = npmLayout();
    expect(applyPiPatchEntry(jitiEntry, root).status).toBe("applied");
    for (const installRoot of jitiEntry.installRoots) {
      expect(sha256(read(root, installRoot))).toBe(target.patchedSha256);
      expect(read(root, installRoot)).toContain(FAST_PATH_MARKER);
    }
    expect(applyPiPatchEntry(jitiEntry, root).status).toBe("already-patched");
  });

  it("refuses a drifted file loudly and writes nothing", () => {
    const root = npmLayout();
    const first = path.join(root, jitiEntry.installRoots[0], target.relativePath);
    fs.writeFileSync(first, pristine.replace("function jitiResolve(", "function jitiResolveDrifted("));
    const before = jitiEntry.installRoots.map((installRoot) => read(root, installRoot));
    expect(() => applyPiPatchEntry(jitiEntry, root)).toThrow(/refusing to patch drifted dist\/jiti\.cjs/iu);
    expect(jitiEntry.installRoots.map((installRoot) => read(root, installRoot))).toEqual(before);
  });

  it("refuses another jiti version", () => {
    const root = npmLayout();
    fs.writeFileSync(
      path.join(root, jitiEntry.installRoots[0], "package.json"),
      JSON.stringify({ name: "jiti", version: "2.8.0" }),
    );
    expect(() => applyPiPatchEntry(jitiEntry, root)).toThrow(/expected 2\.7\.0/iu);
  });
});

describe("resolution with the patch", () => {
  type CreateJiti = (id: string) => { esmResolve: (id: string, opts: { parentURL: string }) => string };
  const patchedJiti = (requireFromRuntime("jiti") as { createJiti: CreateJiti }).createJiti;

  // An unpatched copy of the same package, for the error comparison.
  const pristineCopy = tempDir("jiti-pristine-");
  fs.cpSync(installedJitiRoot, pristineCopy, { recursive: true });
  fs.writeFileSync(path.join(pristineCopy, target.relativePath), pristine);
  const pristineJiti = (
    createRequire(path.join(pristineCopy, "package.json"))("./lib/jiti.cjs") as {
      createJiti: CreateJiti;
    }
  ).createJiti;

  const dir = tempDir("jiti-resolve-");
  for (const [file, body] of Object.entries({
    "index.ts": "",
    "only-ts.ts": "export const a = 1;",
    "both.js": "export const b = 1;",
    "both.ts": "export const b = 2;",
    "folder.js/index.ts": "export const c = 1;",
    "twin.ts": "export const d = 1;",
    "twin.js.ts": "export const d = 2;",
  })) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), body);
  }
  const parentURL = pathToFileURL(path.join(dir, "index.ts")).href;
  const resolveWith = (create: CreateJiti, id: string) =>
    path.relative(dir, fileURLToPath(create(parentURL).esmResolve(id, { parentURL })));

  it("takes ./x.js to x.ts when no x.js exists", () => {
    expect(resolveWith(patchedJiti, "./only-ts.js")).toBe("only-ts.ts");
    expect(resolveWith(pristineJiti, "./only-ts.js")).toBe("only-ts.ts");
  });

  it("still picks an x.js file or folder that exists", () => {
    expect(resolveWith(patchedJiti, "./both.js")).toBe("both.js");
    expect(resolveWith(patchedJiti, "./folder.js")).toBe(path.join("folder.js", "index.ts"));
  });

  it("changes one order: x.ts now wins over x.js.ts", () => {
    expect(resolveWith(pristineJiti, "./twin.js")).toBe("twin.js.ts");
    expect(resolveWith(patchedJiti, "./twin.js")).toBe("twin.ts");
  });

  it("throws exactly what an unpatched jiti throws for a missing import", () => {
    const errorOf = (create: CreateJiti) => {
      try {
        resolveWith(create, "./missing.js");
      } catch (error) {
        return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      }
      return "resolved";
    };
    const unpatched = errorOf(pristineJiti);
    expect(unpatched).not.toBe("resolved");
    expect(errorOf(patchedJiti)).toBe(unpatched);
  });
});
