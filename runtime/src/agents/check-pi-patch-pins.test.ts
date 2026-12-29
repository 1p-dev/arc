import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import {
  applyUnifiedFilePatch,
  PI_PATCH_MANIFEST,
  PNPM_ONLY_PATCHED_DEPENDENCIES,
  PI_CODING_AGENT_PATCH_TARGETS,
} from "../../scripts/apply-pi-coding-agent-patch.mjs";
// @ts-expect-error -- plain .mjs script, no declarations; the self-test is its consumer.
import * as pinsCheck from "../../scripts/check-pi-patch-pins.mjs";

const {
  collectParityProblems,
  collectVersionPinProblems,
  isExactSemverVersion,
  productionDependencyClosure,
  readPostinstallSentinelPatches,
  verifyPostinstallSentinels,
  verifyTargetHashes,
} = pinsCheck;

/**
 * Self-test for the fourth-pin verifier in scripts/check-pi-patch-pins.mjs.
 *
 * The checker's failure mode is failing to fail: an edit inside a hunk
 * can leave the per-file pins stale while the three whole-file hashes are
 * realigned, and the installer then refuses. These cases run that against the
 * verifier so a refactor cannot quietly lose its detection.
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
      targets: corrupt(created[0].relativePath, "patchedSha256"),
    });
    expect(corrupted.problems).toHaveLength(1);
    expect(corrupted.problems[0]).toContain("created by the patch");
  });

  it("refuses a payload edit with the pins left behind", () => {
    // The exact edit that caused it -- rewrite a documentation path inside the
    // dist/core/sdk.js hunk -- with the per-file pins kept at their old values.
    const marker = "// Player One headless patch contract: planning/coding-harness/pi-headless-runtime-patch.md";
    expect(patchText).toContain(marker);
    const editedPatch = patchText.replace(
      marker,
      "// Player One headless patch contract: planning/somewhere-else/pi-headless-runtime-patch.md",
    );
    const result = verifyTargetHashes(editedPatch);
    expect(result.problems.length).toBeGreaterThanOrEqual(1);
    expect(result.problems.join("\n")).toContain("dist/core/sdk.js");
  });

  it("tolerates a target another postinstall stage rewrites, and only that one", () => {
    // When a downstream postinstall stage rewrites a patched file again, the
    // copy on disk legitimately matches neither whole-file pin. With
    // downstreamTolerant the hunks decide; everywhere else the pins still do.
    const piAi = PI_PATCH_MANIFEST.find((entry) => entry.id === "pi-ai")!;
    const piAiPatch = fs.readFileSync(path.join(packageRoot, piAi.patchPath), "utf8");
    const target = piAi.targets[0];
    const installedFile = path.join(packageRoot, piAi.installRoots[0], target.relativePath);
    if (!fs.existsSync(installedFile)) {
      throw new Error(`this suite needs ${piAi.installRoots[0]} installed`);
    }
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-pins-downstream-"));
    try {
      const filePath = path.join(tmp, target.relativePath);
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, `${fs.readFileSync(installedFile, "utf8")}\n// downstream postinstall rewrite\n`);

      const tolerant = verifyTargetHashes(piAiPatch, {
        targets: [target],
        piRoot: tmp,
        downstreamTolerant: true,
      });
      expect(tolerant.problems).toEqual([]);
      expect(tolerant.checked).toBe(1);

      // The control: without the flag the same tree is reported, so the tolerance
      // is a property of the entry rather than something the checker always does.
      const strict = verifyTargetHashes(piAiPatch, {
        targets: [target],
        piRoot: tmp,
      });
      expect(strict.problems.length).toBeGreaterThan(0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("catches an unpatched copy even where the pins cannot decide", () => {
    const piAi = PI_PATCH_MANIFEST.find((entry) => entry.id === "pi-ai")!;
    const piAiPatch = fs.readFileSync(path.join(packageRoot, piAi.patchPath), "utf8");
    const target = piAi.targets[0];
    const installedFile = path.join(packageRoot, piAi.installRoots[0], target.relativePath);
    // Reverse the patch out of the installed copy and add a downstream rewrite
    // so neither whole-file pin matches while the pre-image is back. An install
    // in that state is precisely the shipped-unpatched bug.
    const unpatched = applyUnifiedFilePatch(fs.readFileSync(installedFile, "utf8"), piAiPatch, target.relativePath, {
      reverse: true,
    });
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-pins-unpatched-"));
    try {
      const filePath = path.join(tmp, target.relativePath);
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, `${unpatched}\n// downstream postinstall rewrite\n`);
      // Only the one file is in the temporary tree, so only it is checked.
      const result = verifyTargetHashes(piAiPatch, {
        targets: [target],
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
      expect(result.problems[0]).toContain(sha256("garbage that matches neither hash\n").slice(0, 16));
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
  const packageJson = JSON.parse(fs.readFileSync(path.join(packageRoot, "package.json"), "utf8")) as {
    files: string[];
    scripts: Record<string, string>;
    pnpm: { patchedDependencies: Record<string, string> };
  };
  const lock = parseYaml(fs.readFileSync(path.join(packageRoot, "pnpm-lock.yaml"), "utf8"));
  const closure: Set<string> = productionDependencyClosure(lock);
  const patchSha256ByPath = (relativePath: string) => {
    const full = path.join(packageRoot, relativePath);
    return fs.existsSync(full) ? createHash("sha256").update(fs.readFileSync(full)).digest("hex") : undefined;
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
        files: packageJson.files.filter((entry) => entry !== "patches/@earendil-works__pi-ai@0.82.0.patch"),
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
    const { "@earendil-works/pi-ai@0.82.0": _dropped, ...rest } = packageJson.pnpm.patchedDependencies;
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

/**
 * Part three, the sentinels scripts/patch-pi-ai-oauth-urls.mjs stamps after
 * pi-ai's patch (#14). Until it existed nothing but the install itself looked
 * for them, so a tree those patches had not landed in passed every lint-time
 * check.
 *
 * The patches come from the writer's own source, through the reader the check
 * uses, and every fixture is built from them, so nothing here restates a
 * sentinel. The fixtures are throwaway trees rather than the real install,
 * because a lane worktree's shared node_modules can lag a newly added patch
 * until the next install.
 */
type SentinelPatch = { label: string; group?: string; file: string; sentinel: string };
type DeclaredPatches = { installRoots: string[]; patches: SentinelPatch[] };

describe("check-pi-patch-pins postinstall sentinels", () => {
  const piAi = PI_PATCH_MANIFEST.find((entry) => entry.id === "pi-ai")!;
  const [writer] = piAi.downstreamWriters;
  const writerSource = fs.readFileSync(path.join(packageRoot, writer), "utf8");
  const declared: DeclaredPatches = readPostinstallSentinelPatches(writerSource, writer);
  const [primaryRoot] = declared.installRoots;
  const created: string[] = [];

  afterEach(() => {
    for (const root of created.splice(0)) {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  /** Sentinels per declared file, the shape of a tree every patch landed in. */
  function landedSentinels(): Map<string, string[]> {
    const files = new Map<string, string[]>();
    for (const patch of declared.patches) {
      const sentinels = files.get(patch.file) ?? [];
      if (!sentinels.includes(patch.sentinel)) {
        sentinels.push(patch.sentinel);
      }
      files.set(patch.file, sentinels);
    }
    return files;
  }

  /** A throwaway tree whose top-level pi-ai holds `files`. */
  function treeWith(files: Map<string, string[]>): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-pins-sentinels-"));
    created.push(root);
    for (const [file, sentinels] of files) {
      const full = path.join(root, primaryRoot, file);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, ["// pi-ai dist body", ...sentinels, ""].join("\n"));
    }
    return root;
  }

  it("reads every patch the writer declares, from the writer itself", () => {
    // Two readings of one script must agree, so the reader cannot drop a
    // declaration it failed to understand and pass the tree anyway.
    const declarations = writerSource.match(/^applyPatch\(\{$/gm) ?? [];
    expect(declared.patches.length).toBeGreaterThan(0);
    expect(declared.patches).toHaveLength(declarations.length);
    // The writer's roots are the manifest entry's: one per npm and pnpm layout.
    expect(declared.installRoots.map((root) => path.join(root))).toEqual(
      piAi.installRoots.map((root) => path.join(root)),
    );
  });

  it("patches nothing in pi-ai's auth modules (#14)", () => {
    // OAuth refresh evidence once rode string patches here, so a pi bump could
    // strip it and leave every dead credential retrying forever. The runtime
    // now makes each refresh exchange itself (agents/provider-oauth-refresh.ts);
    // a patch under dist/auth/ would bring that dependency back.
    expect(declared.patches.filter((patch) => patch.file.startsWith("dist/auth/"))).toEqual([]);
  });

  it("passes a tree every patch has landed in", () => {
    const files = landedSentinels();
    const result = verifyPostinstallSentinels(declared, { packageRoot: treeWith(files) });
    expect(result.problems).toEqual([]);
    expect(result.checked).toBe([...files.values()].flat().length);
  });

  it("fails one missing sentinel, naming the patch and the file", () => {
    // A file that carries more than one patch, so the check has to be per
    // sentinel: the file is there and patched, just not by this one.
    const missing = declared.patches.find((patch) =>
      declared.patches.some((other) => other.file === patch.file && other.sentinel !== patch.sentinel),
    )!;
    expect(missing).toBeDefined();
    const files = landedSentinels();
    files.set(
      missing.file,
      files.get(missing.file)!.filter((sentinel) => sentinel !== missing.sentinel),
    );

    const result = verifyPostinstallSentinels(declared, { packageRoot: treeWith(files) });
    expect(result.problems).toHaveLength(1);
    expect(result.problems[0]).toContain(missing.label);
    expect(result.problems[0]).toContain(path.join(primaryRoot, missing.file));
    expect(result.problems[0]).toContain(missing.sentinel);
  });

  it("fails a target file that is not installed, naming the patch and the file", () => {
    const gone = declared.patches.at(-1)!;
    const files = landedSentinels();
    const expected = files.get(gone.file)!.length;
    files.delete(gone.file);

    const result = verifyPostinstallSentinels(declared, { packageRoot: treeWith(files) });
    expect(result.problems).toHaveLength(expected);
    expect(result.problems.join("\n")).toContain(`${gone.label}: ${gone.file} is missing`);
  });

  it("checks a nested duplicate wherever npm installed one", () => {
    // Module resolution picks the nearest copy, so an unpatched nested pi-ai is
    // the copy pi-coding-agent loads, however well the top-level one is patched.
    expect(declared.installRoots.length).toBeGreaterThan(1);
    const nestedRoot = declared.installRoots[1];
    const target = declared.patches.at(-1)!;
    const root = treeWith(landedSentinels());
    fs.mkdirSync(path.join(root, nestedRoot, path.dirname(target.file)), { recursive: true });
    fs.writeFileSync(path.join(root, nestedRoot, target.file), "// unpatched nested duplicate\n");

    const result = verifyPostinstallSentinels(declared, { packageRoot: root });
    expect(result.problems).toHaveLength(1);
    expect(result.problems[0]).toContain(path.join(nestedRoot, target.file));
  });

  it("refuses a declaration it cannot read rather than skipping it", () => {
    const variableSentinel = writerSource.replace(/sentinel: "[^"]+",/, "sentinel: SENTINEL,");
    expect(() => readPostinstallSentinelPatches(variableSentinel, writer)).toThrow(/cannot read statically/);

    // An empty sentinel is in every file, so it would pass any tree.
    const emptySentinel = writerSource.replace(/sentinel: "[^"]+",/, 'sentinel: "",');
    expect(() => readPostinstallSentinelPatches(emptySentinel, writer)).toThrow(/cannot read statically/);

    const outsidePackage = writerSource.replace('targets: piAiTargets("', 'targets: piAiTargets("../../');
    expect(() => readPostinstallSentinelPatches(outsidePackage, writer)).toThrow(/outside the pi-ai package/);

    const passedAround = `${writerSource}\n[].forEach(applyPatch);\n`;
    expect(() => readPostinstallSentinelPatches(passedAround, writer)).toThrow(/other than by a direct call/);
  });
});

describe("check-pi-patch-pins exact version pins", () => {
  const packageJson = JSON.parse(fs.readFileSync(path.join(packageRoot, "package.json"), "utf8")) as {
    dependencies: Record<string, string>;
    optionalDependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  const lock = parseYaml(fs.readFileSync(path.join(packageRoot, "pnpm-lock.yaml"), "utf8"));

  it("passes the real tree with exact pins everywhere", () => {
    expect(collectVersionPinProblems({ packageJson, lock }).problems).toEqual([]);
  });

  it("recognizes exact semver versions and rejects ranges", () => {
    expect(isExactSemverVersion("2.7.0")).toBe(true);
    expect(isExactSemverVersion("1.2.0-beta.3")).toBe(true);
    for (const range of ["^2.7.0", "~2.7.0", ">=2.7.0", "<=2.7.0", "2.7.x", "2.x", "*", "2.7.0 || 2.8.0", "latest"]) {
      expect(isExactSemverVersion(range), range).toBe(false);
    }
  });

  it.each(["^2.7.0", "~2.7.0", ">=2.7.0", "2.7.x", "*"])(
    "rejects semver range %s on a PI_PATCH_MANIFEST dependency in package.json",
    (range) => {
      const problems: string[] = collectVersionPinProblems({
        packageJson: { ...packageJson, dependencies: { ...packageJson.dependencies, jiti: range } },
        lock,
      }).problems;
      expect(problems).toHaveLength(1);
      expect(problems[0]).toContain('package.json dependencies."jiti"');
      expect(problems[0]).toContain(range);
    },
  );

  it("rejects a PI_PATCH_MANIFEST dependency that is omitted from root prod dependencies", () => {
    const { jiti: _omitted, ...restDeps } = packageJson.dependencies;
    const problems: string[] = collectVersionPinProblems({
      packageJson: { ...packageJson, dependencies: restDeps },
      lock,
    }).problems;
    expect(problems.join("\n")).toContain("jiti@2.7.0");
    expect(problems.join("\n")).toContain("not pinned directly");
  });

  it("rejects a stale range specifier in pnpm-lock.yaml", () => {
    const driftedLock = {
      ...lock,
      importers: {
        ...lock.importers,
        ".": {
          ...lock.importers["."],
          dependencies: {
            ...lock.importers["."].dependencies,
            jiti: { ...lock.importers["."].dependencies.jiti, specifier: "^2.7.0" },
          },
        },
      },
    };
    const problems: string[] = collectVersionPinProblems({ packageJson, lock: driftedLock }).problems;
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('importers["."].dependencies."jiti"');
  });

  it("rejects a semver range on a root production dependency that transitively pulls in a patched package", () => {
    const problems: string[] = collectVersionPinProblems({
      packageJson: {
        ...packageJson,
        dependencies: { ...packageJson.dependencies, "@earendil-works/pi-agent-core": "^0.82.0" },
      },
      lock,
    }).problems;
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('package.json dependencies."@earendil-works/pi-agent-core"');
    expect(problems[0]).toContain("@earendil-works/pi-ai@0.82.0");
  });

  it("rejects a semver range in a linked workspace package pulled into the production closure", () => {
    const withWorkspaceLock = {
      ...lock,
      importers: {
        ...lock.importers,
        ".": {
          ...lock.importers["."],
          dependencies: {
            ...lock.importers["."].dependencies,
            "@player-one/helper": { specifier: "workspace:*", version: "link:packages/helper" },
          },
        },
        "packages/helper": {
          dependencies: {
            jiti: { specifier: "^2.7.0", version: lock.importers["."].dependencies.jiti.version },
          },
        },
      },
    };
    const problems: string[] = collectVersionPinProblems({
      packageJson: {
        ...packageJson,
        dependencies: { ...packageJson.dependencies, "@player-one/helper": "workspace:*" },
      },
      lock: withWorkspaceLock,
    }).problems;
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('packages/helper/package.json dependencies."jiti"');
    expect(problems[0]).toContain("^2.7.0");
  });

  it("rejects a production-closure snapshot resolving a patched dependency to a different version", () => {
    const piCoreKey = `@earendil-works/pi-agent-core@${lock.importers["."].dependencies["@earendil-works/pi-agent-core"].version}`;
    const driftedLock = {
      ...lock,
      snapshots: {
        ...lock.snapshots,
        [piCoreKey]: {
          ...lock.snapshots[piCoreKey],
          dependencies: {
            ...lock.snapshots[piCoreKey].dependencies,
            "@earendil-works/pi-ai": "0.83.0",
          },
        },
      },
    };
    const problems: string[] = collectVersionPinProblems({ packageJson, lock: driftedLock }).problems;
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("@earendil-works/pi-ai@0.83.0");
    expect(problems[0]).toContain("PI_PATCH_MANIFEST pins 0.82.0");
  });
});
