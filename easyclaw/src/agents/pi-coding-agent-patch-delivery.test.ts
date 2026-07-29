import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyPiCodingAgentPatch,
  applyUnifiedFilePatch,
  PI_CODING_AGENT_PATCH_PATH,
  PI_CODING_AGENT_PATCH_SHA256,
  PI_CODING_AGENT_VERSION,
  PI_MODEL_RUNTIME_TARGETS,
} from "../../scripts/apply-pi-coding-agent-patch.mjs";

const easyclawRoot = fileURLToPath(new URL("../..", import.meta.url));
const repoRoot = path.resolve(easyclawRoot, "..");
const installedPiRoot = path.join(
  easyclawRoot,
  "node_modules",
  "@earendil-works",
  "pi-coding-agent",
);
const committedPatchPath = path.join(easyclawRoot, PI_CODING_AGENT_PATCH_PATH);
const patchText = fs.readFileSync(committedPatchPath, "utf8");

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

const targetContents = new Map(
  PI_MODEL_RUNTIME_TARGETS.map(
    (target: { relativePath: string; pristineSha256: string; patchedSha256: string }) => {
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
  fs.writeFileSync(
    path.join(piRoot, "package.json"),
    JSON.stringify({
      name: "@earendil-works/pi-coding-agent",
      version: options.version ?? "0.82.0",
    }),
  );

  const fixturePatchPath = path.join(root, PI_CODING_AGENT_PATCH_PATH);
  fs.mkdirSync(path.dirname(fixturePatchPath), { recursive: true });
  fs.copyFileSync(committedPatchPath, fixturePatchPath);

  for (const [index, target] of PI_MODEL_RUNTIME_TARGETS.entries()) {
    if (index === options.missingTargetIndex) {
      continue;
    }
    const state = options.states?.[index] ?? "pristine";
    const content = targetContents.get(target.relativePath)?.[state];
    if (content === undefined) {
      throw new Error(`Missing ${state} fixture for ${target.relativePath}.`);
    }
    const targetPath = path.join(piRoot, target.relativePath);
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, content);
  }
  return root;
}

function readFixtureTarget(root: string, targetIndex: number): string {
  const target = PI_MODEL_RUNTIME_TARGETS[targetIndex];
  return fs.readFileSync(
    path.join(root, "node_modules", "@earendil-works", "pi-coding-agent", target.relativePath),
    "utf8",
  );
}

afterEach(() => {
  for (const root of fixtureRoots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe("strict Pi coding-agent patch installer", () => {
  it("reconstructs the exact pinned pristine and patched files", () => {
    expect(sha256(fs.readFileSync(committedPatchPath))).toBe(PI_CODING_AGENT_PATCH_SHA256);
    for (const target of PI_MODEL_RUNTIME_TARGETS) {
      const contents = targetContents.get(target.relativePath);
      expect(sha256(contents?.pristine ?? "")).toBe(target.pristineSha256);
      expect(sha256(contents?.patched ?? "")).toBe(target.patchedSha256);
    }
  });

  it("applies the committed patch to an exact pristine 0.82.0 package", () => {
    const root = createFixture();

    expect(applyPiCodingAgentPatch(root)).toMatchObject({ status: "applied" });

    for (const [index, target] of PI_MODEL_RUNTIME_TARGETS.entries()) {
      expect(sha256(readFixtureTarget(root, index))).toBe(target.patchedSha256);
    }
  });

  it("accepts an already-patched package without rewriting it", () => {
    const root = createFixture({ states: ["patched", "patched"] });
    const before = PI_MODEL_RUNTIME_TARGETS.map((_, index) => readFixtureTarget(root, index));

    expect(applyPiCodingAgentPatch(root)).toMatchObject({ status: "already-patched" });
    expect(PI_MODEL_RUNTIME_TARGETS.map((_, index) => readFixtureTarget(root, index))).toEqual(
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
      PI_MODEL_RUNTIME_TARGETS[1].relativePath,
    );
    fs.appendFileSync(driftedPath, "\n// upstream drift\n");
    const before = PI_MODEL_RUNTIME_TARGETS.map((_, index) => readFixtureTarget(root, index));

    expect(() => applyPiCodingAgentPatch(root)).toThrow(/refusing to patch drifted/i);
    expect(PI_MODEL_RUNTIME_TARGETS.map((_, index) => readFixtureTarget(root, index))).toEqual(
      before,
    );
  });

  it("rejects a partially patched package", () => {
    const root = createFixture({ states: ["patched", "pristine"] });
    const before = PI_MODEL_RUNTIME_TARGETS.map((_, index) => readFixtureTarget(root, index));

    expect(() => applyPiCodingAgentPatch(root)).toThrow(/partially patched/i);
    expect(PI_MODEL_RUNTIME_TARGETS.map((_, index) => readFixtureTarget(root, index))).toEqual(
      before,
    );
  });

  it("restores every target when the second replacement fails", () => {
    const root = createFixture();
    const before = PI_MODEL_RUNTIME_TARGETS.map((_, index) => readFixtureTarget(root, index));

    expect(() =>
      applyPiCodingAgentPatch(root, {
        replaceFile(sourcePath: string, targetPath: string, targetIndex: number) {
          if (targetIndex === 1) {
            throw new Error("injected second-target replacement failure");
          }
          fs.renameSync(sourcePath, targetPath);
        },
      }),
    ).toThrow(/injected second-target replacement failure/i);
    expect(PI_MODEL_RUNTIME_TARGETS.map((_, index) => readFixtureTarget(root, index))).toEqual(
      before,
    );

    const piRoot = path.join(root, "node_modules", "@earendil-works", "pi-coding-agent");
    expect(
      fs
        .readdirSync(path.join(piRoot, "dist", "core"))
        .filter((entry) => entry.includes(".easy-patch-")),
    ).toEqual([]);
  });

  it("rejects the wrong version or a missing target", () => {
    const wrongVersionRoot = createFixture({ version: "0.82.1" });
    expect(() => applyPiCodingAgentPatch(wrongVersionRoot)).toThrow(
      new RegExp(`expected ${PI_CODING_AGENT_VERSION.replaceAll(".", "\\.")}`),
    );

    const missingTargetRoot = createFixture({ missingTargetIndex: 1 });
    expect(() => applyPiCodingAgentPatch(missingTargetRoot)).toThrow(/target is missing/i);
  });

  it("ships the strict installer before dependency installation", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(easyclawRoot, "package.json"), "utf8")) as {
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
      path.join(easyclawRoot, "Dockerfile"),
    ]) {
      const dockerfile = fs.readFileSync(dockerfilePath, "utf8");
      expect(dockerfile.indexOf("scripts/apply-pi-coding-agent-patch.mjs")).toBeGreaterThan(-1);
      expect(dockerfile.indexOf("scripts/apply-pi-coding-agent-patch.mjs")).toBeLessThan(
        dockerfile.indexOf("pnpm install --frozen-lockfile"),
      );
    }
  });
});
