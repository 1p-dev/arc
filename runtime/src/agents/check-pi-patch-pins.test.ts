import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import {
  applyUnifiedFilePatch,
  PI_PATCH_MANIFEST,
  PNPM_ONLY_PATCHED_DEPENDENCIES,
  PI_CODING_AGENT_PATCH_TARGETS,
} from "../../scripts/apply-pi-coding-agent-patch.mjs";
// @ts-expect-error -- plain .mjs script, no declarations; the self-test is its consumer.
import * as pinsCheck from "../../scripts/check-pi-patch-pins.mjs";

const { collectParityProblems, productionDependencyClosure, verifyTargetHashes } = pinsCheck;

/**
 * Self-test for the fourth-pin verifier in scripts/check-pi-patch-pins.mjs.
 *
 * The checker's failure mode is failing to fail: on 2026-08-14 a doc-path
 * rewrite inside the dist/core/sdk.js hunk left the per-file pins stale while
 * the three whole-file hashes were realigned, and every deploy kept dying at
 * the installer. These cases replay that incident against the verifier so a
 * refactor cannot quietly lose its detection.
 *
 * Everything runs against the REAL patch, manifest and installed package --
 * corruption is injected through the verifier's injectable options, never by
 * touching the tree.
 */

type Target = {
  relativePath: string;
  pristineSha256: string | null;
  patchedSha256: string;
};

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const patchText = fs.readFileSync(
  path.join(packageRoot, "patches/@earendil-works__pi-coding-agent@0.82.0.patch"), // pii-ok: scoped package path
  "utf8",
);
const targets = PI_CODING_AGENT_PATCH_TARGETS as Target[];
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

const corrupt = (relativePath: string, field: "pristineSha256" | "patchedSha256") =>
  targets.map((t) => (t.relativePath === relativePath ? { ...t, [field]: "0".repeat(64) } : t));

describe("check-pi-patch-pins verifyTargetHashes", () => {
  it("passes the real tree with every target checked", () => {
    const result = verifyTargetHashes(patchText);
    expect(result.problems).toEqual([]);
    expect(result.checked).toBe(targets.length);
    expect(result.skipped).toBe(0);
  });

  it("catches a stale patchedSha256 and prints the actual value", () => {
    const result = verifyTargetHashes(patchText, {
      targets: corrupt("dist/core/sdk.js", "patchedSha256"),
    });
    expect(result.problems).toHaveLength(1);
    expect(result.problems[0]).toContain("dist/core/sdk.js");
    const real = targets.find((t) => t.relativePath === "dist/core/sdk.js")!;
    // The report must hand over the value to re-stamp with, not just complain.
    expect(result.problems[0]).toContain(real.patchedSha256);
  });

  it("catches a stale pristineSha256 through the reverse round-trip", () => {
    const result = verifyTargetHashes(patchText, {
      targets: corrupt("dist/core/sdk.js", "pristineSha256"),
    });
    expect(result.problems).toHaveLength(1);
    expect(result.problems[0]).toContain("dist/core/sdk.js");
  });

  it("verifies a patch-created file with no install at all", () => {
    const created = targets.filter((t) => t.pristineSha256 === null);
    expect(created.length).toBeGreaterThan(0);
    const missingRoot = path.join(os.tmpdir(), "pi-pins-selftest-nonexistent");
    const healthy = verifyTargetHashes(patchText, { piRoot: missingRoot });
    expect(healthy.problems).toEqual([]);
    // Only the created files are checkable without the package; the rest skip.
    expect(healthy.checked).toBe(created.length);
    expect(healthy.skipped).toBe(targets.length - created.length);

    const corrupted = verifyTargetHashes(patchText, {
      piRoot: missingRoot,
      targets: corrupt(created[0]!.relativePath, "patchedSha256"),
    });
    expect(corrupted.problems).toHaveLength(1);
    expect(corrupted.problems[0]).toContain("created by the patch");
  });

  it("replays the 2026-08-14 incident: a payload edit with the pins left behind", () => {
    // The exact edit that caused it -- rewrite a documentation path inside the
    // dist/core/sdk.js hunk -- with the per-file pins kept at their old values.
    const marker =
      "// Easy headless patch contract: planning/coding-harness/pi-headless-runtime-patch.md";
    expect(patchText).toContain(marker);
    const editedPatch = patchText.replace(
      marker,
      "// Easy headless patch contract: planning/somewhere-else/pi-headless-runtime-patch.md",
    );
    const result = verifyTargetHashes(editedPatch);
    expect(result.problems.length).toBeGreaterThanOrEqual(1);
    expect(result.problems.join("\n")).toContain("dist/core/sdk.js");
  });

  it("tolerates a target another postinstall stage rewrites, and only that one", () => {
    // pi-ai's dist file is rewritten again by patch-pi-ai-oauth-urls.mjs, so an
    // installed copy legitimately matches neither whole-file pin. The hunks
    // decide there; everywhere else the pins still do.
    const piAi = PI_PATCH_MANIFEST.find((entry) => entry.id === "pi-ai")!;
    const piAiPatch = fs.readFileSync(path.join(packageRoot, piAi.patchPath), "utf8");
    const installed = path.join(packageRoot, piAi.installRoots[0]);
    if (!fs.existsSync(installed)) {
      throw new Error(`this suite needs ${piAi.installRoots[0]} installed`);
    }

    const tolerant = verifyTargetHashes(piAiPatch, {
      targets: piAi.targets,
      piRoot: installed,
      downstreamTolerant: true,
    });
    expect(tolerant.problems).toEqual([]);
    expect(tolerant.checked).toBe(piAi.targets.length);

    // The control: without the flag the same tree is reported, so the tolerance
    // is a property of the entry rather than something the checker always does.
    const strict = verifyTargetHashes(piAiPatch, {
      targets: piAi.targets,
      piRoot: installed,
    });
    expect(strict.problems.length).toBeGreaterThan(0);
  });

  it("catches an unpatched copy even where the pins cannot decide", () => {
    const piAi = PI_PATCH_MANIFEST.find((entry) => entry.id === "pi-ai")!;
    const piAiPatch = fs.readFileSync(path.join(packageRoot, piAi.patchPath), "utf8");
    const target = piAi.targets[0];
    const installedFile = path.join(packageRoot, piAi.installRoots[0], target.relativePath);
    // Reverse the patch out of the installed copy: the pre-image is back, the
    // downstream rewrites are still there, so neither pin matches. An install
    // in that state is precisely the shipped-unpatched bug.
    const unpatched = applyUnifiedFilePatch(
      fs.readFileSync(installedFile, "utf8"),
      piAiPatch,
      target.relativePath,
      { reverse: true },
    );
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-pins-unpatched-"));
    try {
      const filePath = path.join(tmp, target.relativePath);
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, unpatched);
      const result = verifyTargetHashes(piAiPatch, {
        targets: piAi.targets,
        piRoot: tmp,
        downstreamTolerant: true,
      });
      expect(result.problems).toHaveLength(1);
      expect(result.problems[0]).toContain("PRE-image");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("diagnoses an installed copy matching neither pin as tree drift", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-pins-selftest-"));
    try {
      const rel = "dist/core/sdk.js";
      fs.mkdirSync(path.join(tmp, path.dirname(rel)), { recursive: true });
      fs.writeFileSync(path.join(tmp, rel), "garbage that matches neither hash\n");
      const result = verifyTargetHashes(patchText, {
        piRoot: tmp,
        targets: targets.filter((t) => t.relativePath === rel),
      });
      expect(result.problems).toHaveLength(1);
      expect(result.problems[0]).toContain("matches neither pin");
      expect(result.problems[0]).toContain(
        sha256("garbage that matches neither hash\n").slice(0, 16),
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

/**
 * The parity rule, replayed against the head that shipped the bug.
 *
 * On 2026-09-02 a pi-ai patch was in pnpm.patchedDependencies and nowhere
 * else: pnpm applied it in the dev tree and in the Docker image, and an npm
 * install did not. Nothing checked, so nothing complained.
 *
 * Everything runs against the REAL package.json and lockfile; the broken head is
 * reconstructed through the injectable options rather than by editing the tree.
 */
describe("check-pi-patch-pins parity rule", () => {
  const packageJson = JSON.parse(
    fs.readFileSync(path.join(packageRoot, "package.json"), "utf8"),
  ) as {
    files: string[];
    scripts: Record<string, string>;
    pnpm: { patchedDependencies: Record<string, string> };
  };
  const lock = parseYaml(fs.readFileSync(path.join(packageRoot, "pnpm-lock.yaml"), "utf8"));
  const closure: Set<string> = productionDependencyClosure(lock);
  const patchSha256ByPath = (relativePath: string) => {
    const full = path.join(packageRoot, relativePath);
    return fs.existsSync(full)
      ? createHash("sha256").update(fs.readFileSync(full)).digest("hex")
      : undefined;
  };
  const run = (overrides: Record<string, unknown> = {}) =>
    collectParityProblems({ packageJson, lock, closure, patchSha256ByPath, ...overrides });

  it("reads production installation from the lockfile graph, not from a declaration", () => {
    // The published package's own prod dependencies reach both pi packages and
    // do not reach baileys, which belongs to the extensions/whatsapp workspace.
    expect(closure.has("@earendil-works/pi-ai")).toBe(true);
    expect(closure.has("@earendil-works/pi-coding-agent")).toBe(true);
    expect(closure.has("@whiskeysockets/baileys")).toBe(false);
  });

  it("passes the tree as it stands", () => {
    expect(run().problems).toEqual([]);
  });

  it("fails a pnpm-only patch on a production dependency (the 2026-09-02 head)", () => {
    const problems: string[] = run({
      manifest: PI_PATCH_MANIFEST.filter((entry) => entry.id !== "pi-ai"),
    }).problems;

    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("@earendil-works/pi-ai@0.82.0");
    expect(problems[0]).toContain("ships UNPATCHED");
  });

  it("fails a manifest entry whose patch never reaches the tarball", () => {
    const problems: string[] = run({
      packageJson: {
        ...packageJson,
        files: packageJson.files.filter(
          (entry) => entry !== "patches/@earendil-works__pi-ai@0.82.0.patch",
        ),
      },
    }).problems;

    expect(problems.join("\n")).toContain('is not in package.json "files"');
  });

  it("fails when postinstall stops running the driver", () => {
    const problems: string[] = run({
      packageJson: {
        ...packageJson,
        scripts: { ...packageJson.scripts, postinstall: "node scripts/patch-pi-ai-oauth-urls.mjs" },
      },
    }).problems;

    expect(problems.join("\n")).toContain("scripts.postinstall does not run");
  });

  it("fails a manifest entry that pnpm no longer patches", () => {
    const { "@earendil-works/pi-ai@0.82.0": _dropped, ...rest } =
      packageJson.pnpm.patchedDependencies;
    const problems: string[] = run({
      packageJson: { ...packageJson, pnpm: { patchedDependencies: rest } },
    }).problems;

    expect(problems.join("\n")).toContain("not in pnpm.patchedDependencies");
  });

  it("fails an undeclared pnpm-only patch and accepts the declared one", () => {
    const problems: string[] = run({ pnpmOnly: [] }).problems;
    expect(problems.join("\n")).toContain("@whiskeysockets/baileys@7.0.0-rc14");
    expect(problems.join("\n")).toContain("PNPM_ONLY_PATCHED_DEPENDENCIES");

    const notes: string[] = run().notes;
    expect(notes.join("\n")).toContain("extensions/whatsapp");
    expect(PNPM_ONLY_PATCHED_DEPENDENCIES.map((entry) => entry.lockKey)).toEqual([
      "@whiskeysockets/baileys@7.0.0-rc14",
    ]);
  });

  it("fails a lockfile hash that has drifted from the patch file", () => {
    const drifted = {
      ...lock,
      patchedDependencies: {
        ...lock.patchedDependencies,
        "@earendil-works/pi-ai@0.82.0": {
          ...lock.patchedDependencies["@earendil-works/pi-ai@0.82.0"],
          hash: "0".repeat(64),
        },
      },
    };
    const problems: string[] = run({ lock: drifted }).problems;

    expect(problems.join("\n")).toContain("pnpm install --lockfile-only");
  });
});
