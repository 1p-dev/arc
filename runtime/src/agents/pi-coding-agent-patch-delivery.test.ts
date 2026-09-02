import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyPiCodingAgentPatch,
  applyUnifiedFilePatch,
  PI_CODING_AGENT_PATCH_CONTRACT,
  PI_CODING_AGENT_PATCH_CONTRACT_URL,
  PI_CODING_AGENT_PATCH_PATH,
  PI_CODING_AGENT_PATCH_SHA256,
  PI_CODING_AGENT_PATCH_TARGETS,
  PI_CODING_AGENT_VERSION,
} from "../../scripts/apply-pi-coding-agent-patch.mjs";

const runtimePackageRoot = fileURLToPath(new URL("../..", import.meta.url));
const repoRoot = path.resolve(runtimePackageRoot, "..");
const installedPiRoot = path.join(
  runtimePackageRoot,
  "node_modules",
  "@earendil-works",
  "pi-coding-agent",
);
const committedPatchPath = path.join(runtimePackageRoot, PI_CODING_AGENT_PATCH_PATH);
const patchText = fs.readFileSync(committedPatchPath, "utf8");

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

const targetContents = new Map(
  PI_CODING_AGENT_PATCH_TARGETS.map(
    (target: { relativePath: string; pristineSha256: string | null; patchedSha256: string }) => {
      const patched = fs.readFileSync(path.join(installedPiRoot, target.relativePath), "utf8");
      const pristine = applyUnifiedFilePatch(patched, patchText, target.relativePath, {
        reverse: true,
      });
      return [target.relativePath, { patched, pristine }] as const;
    },
  ),
);

type FixtureState = "pristine" | "patched";

const fixtureRoots: string[] = [];

function createFixture(
  options: {
    version?: string;
    states?: FixtureState[];
    missingTargetIndex?: number;
  } = {},
): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-coding-agent-patch-"));
  fixtureRoots.push(root);
  const piRoot = path.join(root, "node_modules", "@earendil-works", "pi-coding-agent");
  fs.mkdirSync(piRoot, { recursive: true });

  const fixturePatchPath = path.join(root, PI_CODING_AGENT_PATCH_PATH);
  fs.mkdirSync(path.dirname(fixturePatchPath), { recursive: true });
  fs.copyFileSync(committedPatchPath, fixturePatchPath);

  for (const [index, target] of PI_CODING_AGENT_PATCH_TARGETS.entries()) {
    if (index === options.missingTargetIndex) {
      continue;
    }
    const state = options.states?.[index] ?? "pristine";
    const content = targetContents.get(target.relativePath)?.[state];
    if (state === "pristine" && target.pristineSha256 === null) {
      continue;
    }
    if (content === undefined) {
      throw new Error(`Missing ${state} fixture for ${target.relativePath}.`);
    }
    const targetPath = path.join(piRoot, target.relativePath);
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, content);
  }
  if (options.version !== undefined) {
    const packageJsonPath = path.join(piRoot, "package.json");
    const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, "utf8")) as {
      version: string;
    };
    packageJson.version = options.version;
    fs.writeFileSync(packageJsonPath, `${JSON.stringify(packageJson, null, "\t")}\n`);
  }
  return root;
}

function readFixtureTarget(root: string, targetIndex: number): string | undefined {
  const target = PI_CODING_AGENT_PATCH_TARGETS[targetIndex];
  const targetPath = path.join(
    root,
    "node_modules",
    "@earendil-works",
    "pi-coding-agent",
    target.relativePath,
  );
  return fs.existsSync(targetPath) ? fs.readFileSync(targetPath, "utf8") : undefined;
}

afterEach(() => {
  for (const root of fixtureRoots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe("strict Pi coding-agent patch installer", () => {
  it("reconstructs the exact pinned pristine and patched files", () => {
    expect(sha256(fs.readFileSync(committedPatchPath))).toBe(PI_CODING_AGENT_PATCH_SHA256);
    for (const target of PI_CODING_AGENT_PATCH_TARGETS) {
      const contents = targetContents.get(target.relativePath);
      if (target.pristineSha256 === null) {
        expect(contents?.pristine).toBe("");
      } else {
        expect(sha256(contents?.pristine ?? "")).toBe(target.pristineSha256);
      }
      expect(sha256(contents?.patched ?? "")).toBe(target.patchedSha256);
    }
  });

  it("applies the committed patch to an exact pristine 0.82.0 package", () => {
    const root = createFixture();

    expect(applyPiCodingAgentPatch(root)).toMatchObject({ status: "applied" });

    for (const [index, target] of PI_CODING_AGENT_PATCH_TARGETS.entries()) {
      expect(sha256(readFixtureTarget(root, index) ?? "")).toBe(target.patchedSha256);
    }
  });

  it("accepts an already-patched package without rewriting it", () => {
    const root = createFixture({
      states: PI_CODING_AGENT_PATCH_TARGETS.map(() => "patched"),
    });
    const before = PI_CODING_AGENT_PATCH_TARGETS.map((_, index) => readFixtureTarget(root, index));

    expect(applyPiCodingAgentPatch(root)).toMatchObject({ status: "already-patched" });
    expect(PI_CODING_AGENT_PATCH_TARGETS.map((_, index) => readFixtureTarget(root, index))).toEqual(
      before,
    );
  });

  it("rejects drift before writing any target", () => {
    const root = createFixture();
    const driftedPath = path.join(
      root,
      "node_modules",
      "@earendil-works",
      "pi-coding-agent",
      PI_CODING_AGENT_PATCH_TARGETS[1].relativePath,
    );
    fs.appendFileSync(driftedPath, "\n// upstream drift\n");
    const before = PI_CODING_AGENT_PATCH_TARGETS.map((_, index) => readFixtureTarget(root, index));

    expect(() => applyPiCodingAgentPatch(root)).toThrow(
      new RegExp(`refusing to patch drifted.*${PI_CODING_AGENT_PATCH_CONTRACT}`, "is"),
    );
    expect(PI_CODING_AGENT_PATCH_TARGETS.map((_, index) => readFixtureTarget(root, index))).toEqual(
      before,
    );
  });

  it("rejects a partially patched package", () => {
    const root = createFixture({ states: ["patched"] });
    const before = PI_CODING_AGENT_PATCH_TARGETS.map((_, index) => readFixtureTarget(root, index));

    expect(() => applyPiCodingAgentPatch(root)).toThrow(
      new RegExp(`partially patched.*${PI_CODING_AGENT_PATCH_CONTRACT}`, "is"),
    );
    expect(PI_CODING_AGENT_PATCH_TARGETS.map((_, index) => readFixtureTarget(root, index))).toEqual(
      before,
    );
  });

  it("restores existing targets and removes new targets when the final replacement fails", () => {
    const root = createFixture();
    const before = PI_CODING_AGENT_PATCH_TARGETS.map((_, index) => readFixtureTarget(root, index));

    expect(() =>
      applyPiCodingAgentPatch(root, {
        replaceFile(sourcePath: string, targetPath: string, targetIndex: number) {
          fs.renameSync(sourcePath, targetPath);
          if (targetIndex === PI_CODING_AGENT_PATCH_TARGETS.length - 1) {
            throw new Error("injected final-target replacement failure");
          }
        },
      }),
    ).toThrow(
      new RegExp(
        `injected final-target replacement failure.*${PI_CODING_AGENT_PATCH_CONTRACT}`,
        "is",
      ),
    );
    expect(PI_CODING_AGENT_PATCH_TARGETS.map((_, index) => readFixtureTarget(root, index))).toEqual(
      before,
    );

    const piRoot = path.join(root, "node_modules", "@earendil-works", "pi-coding-agent");
    for (const directory of new Set(
      PI_CODING_AGENT_PATCH_TARGETS.map((target) =>
        path.dirname(path.join(piRoot, target.relativePath)),
      ),
    )) {
      expect(fs.readdirSync(directory).filter((entry) => entry.includes(".easy-patch-"))).toEqual(
        [],
      );
    }
  });

  it("does not remove a new target that appeared before this transaction attempted it", () => {
    const root = createFixture();
    const newTarget = PI_CODING_AGENT_PATCH_TARGETS.find(
      (target) => target.pristineSha256 === null,
    );
    expect(newTarget).toBeDefined();
    const newTargetPath = path.join(
      root,
      "node_modules",
      "@earendil-works",
      "pi-coding-agent",
      newTarget?.relativePath ?? "missing",
    );

    expect(() =>
      applyPiCodingAgentPatch(root, {
        replaceFile(sourcePath: string, targetPath: string, targetIndex: number) {
          fs.renameSync(sourcePath, targetPath);
          if (targetIndex === 0) {
            fs.mkdirSync(path.dirname(newTargetPath), { recursive: true });
            fs.writeFileSync(newTargetPath, "concurrent file\n");
            throw new Error("injected pre-new-target failure");
          }
        },
      }),
    ).toThrow(/injected pre-new-target failure/i);

    expect(fs.readFileSync(newTargetPath, "utf8")).toBe("concurrent file\n");
    expect(readFixtureTarget(root, 0)).toBe(targetContents.get("package.json")?.pristine);
  });

  it("preserves non-patch content created during a new-target replacement attempt", () => {
    const root = createFixture();
    const newTargetIndex = PI_CODING_AGENT_PATCH_TARGETS.findIndex(
      (target) => target.pristineSha256 === null,
    );
    expect(newTargetIndex).toBeGreaterThan(-1);
    const newTargetPath = path.join(
      root,
      "node_modules",
      "@earendil-works",
      "pi-coding-agent",
      PI_CODING_AGENT_PATCH_TARGETS[newTargetIndex].relativePath,
    );

    expect(() =>
      applyPiCodingAgentPatch(root, {
        replaceFile(sourcePath: string, targetPath: string, targetIndex: number) {
          if (targetIndex === newTargetIndex) {
            fs.writeFileSync(targetPath, "concurrent replacement\n", { flag: "wx" });
            throw new Error("injected attempted-new-target race");
          }
          fs.renameSync(sourcePath, targetPath);
        },
      }),
    ).toThrow(
      new RegExp(`could not be restored completely.*${PI_CODING_AGENT_PATCH_CONTRACT}`, "is"),
    );

    expect(fs.readFileSync(newTargetPath, "utf8")).toBe("concurrent replacement\n");
    expect(readFixtureTarget(root, 0)).toBe(targetContents.get("package.json")?.pristine);
  });

  it("rejects the wrong version or a missing target", () => {
    const wrongVersionRoot = createFixture({ version: "0.82.1" });
    expect(() => applyPiCodingAgentPatch(wrongVersionRoot)).toThrow(
      new RegExp(
        `expected ${PI_CODING_AGENT_VERSION.replaceAll(".", "\\.")}.*${PI_CODING_AGENT_PATCH_CONTRACT}`,
        "is",
      ),
    );
    expect(() => applyPiCodingAgentPatch(wrongVersionRoot)).toThrow(
      expect.objectContaining({
        message: expect.stringContaining(PI_CODING_AGENT_PATCH_CONTRACT_URL),
      }),
    );

    const missingTargetRoot = createFixture({ missingTargetIndex: 1 });
    expect(() => applyPiCodingAgentPatch(missingTargetRoot)).toThrow(
      new RegExp(`target is missing.*${PI_CODING_AGENT_PATCH_CONTRACT}`, "is"),
    );
  });

  it("rejects patch-file drift and an unexpected pre-existing new target", () => {
    const patchDriftRoot = createFixture();
    fs.appendFileSync(path.join(patchDriftRoot, PI_CODING_AGENT_PATCH_PATH), "\n# drift\n");
    expect(() => applyPiCodingAgentPatch(patchDriftRoot)).toThrow(
      new RegExp(`SHA-256.*${PI_CODING_AGENT_PATCH_CONTRACT}`, "is"),
    );

    const newTargetIndex = PI_CODING_AGENT_PATCH_TARGETS.findIndex(
      (target) => target.pristineSha256 === null,
    );
    expect(newTargetIndex).toBeGreaterThan(-1);
    const unexpectedTargetRoot = createFixture();
    const unexpectedTargetPath = path.join(
      unexpectedTargetRoot,
      "node_modules",
      "@earendil-works",
      "pi-coding-agent",
      PI_CODING_AGENT_PATCH_TARGETS[newTargetIndex].relativePath,
    );
    fs.mkdirSync(path.dirname(unexpectedTargetPath), { recursive: true });
    fs.writeFileSync(unexpectedTargetPath, "unexpected local file\n");
    expect(() => applyPiCodingAgentPatch(unexpectedTargetRoot)).toThrow(
      new RegExp(`refusing to patch drifted.*${PI_CODING_AGENT_PATCH_CONTRACT}`, "is"),
    );
    expect(fs.readFileSync(unexpectedTargetPath, "utf8")).toBe("unexpected local file\n");
  });

  it("ships the strict installer before dependency installation", () => {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(runtimePackageRoot, "package.json"), "utf8"),
    ) as {
      files: string[];
      scripts: Record<string, string>;
    };
    expect(pkg.files).toEqual(
      expect.arrayContaining([
        PI_CODING_AGENT_PATCH_PATH,
        "scripts/apply-pi-coding-agent-patch.mjs",
        "scripts/patch-pi-ai-oauth-urls.mjs",
      ]),
    );
    expect(pkg.scripts.postinstall).toBe(
      "node scripts/apply-pi-coding-agent-patch.mjs && node scripts/patch-pi-ai-oauth-urls.mjs",
    );

    for (const dockerfilePath of [
      path.join(repoRoot, "Dockerfile"),
      path.join(runtimePackageRoot, "Dockerfile"),
    ]) {
      const dockerfile = fs.readFileSync(dockerfilePath, "utf8");
      expect(dockerfile.indexOf("scripts/apply-pi-coding-agent-patch.mjs")).toBeGreaterThan(-1);
      expect(dockerfile.indexOf("scripts/apply-pi-coding-agent-patch.mjs")).toBeLessThan(
        dockerfile.indexOf("pnpm install --frozen-lockfile"),
      );
    }
  });
});
