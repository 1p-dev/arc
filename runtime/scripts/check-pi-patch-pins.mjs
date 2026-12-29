#!/usr/bin/env node
// Static gate over every patched dependency: the hashes agree, and a patch a
// production install needs actually ships.
//
// PART ONE, the hashes. A Pi patch file's SHA-256 is recorded in three places
// that must agree. They drift silently: any edit to the patch changes its hash,
// including an edit that only touches a comment inside the patched payload.
// Pins left behind break the install: npm fails
// closed in postinstall while pnpm fails OPEN -- a stale lock hash makes it
// install the previous patch, so the build dies later at type-check on subpaths
// the old patch never added.
//
// It also verifies the FOURTH pin, the per-file pristine/patched pairs in each
// entry's targets. The three hashes above can agree while it is stale: an edit
// inside a hunk changes the patched OUTPUT too, and the installer goes on
// refusing. Verifying it needs no pristine reinstall -- see
// verifyTargetHashes below.
//
// PART TWO, the parity, added 2026-09-02. A patch lives in TWO places and both
// come from one source of truth, the patch file:
//
//   pnpm.patchedDependencies  -- pnpm applies it while installing, which covers
//                                the dev checkout and the Docker image.
//   PI_PATCH_MANIFEST         -- the postinstall driver applies it, which is the
//                                ONLY way a bare-metal npm install gets it, and
//                                that needs the patch file in `files` too.
//
// Commit 57a904b56 landed the pnpm half of a pi-ai patch and not the npm half,
// and nothing was checking.
//
// Which patches need the npm half is NOT taken on trust: the production
// dependency closure is recomputed from pnpm-lock.yaml's own graph, walking from
// the published package's own prod dependencies. A patch on a package inside
// that closure must be in the manifest and in `files`; a patch on a package
// outside it (today only @whiskeysockets/baileys, which belongs to the
// extensions/whatsapp workspace) must be declared in
// PNPM_ONLY_PATCHED_DEPENDENCIES with its reason.
//
// PART THREE, the postinstall sentinels, added 2026-10-17 (#14). A manifest
// entry's downstreamWriters rewrite its package again after the patch: today
// scripts/patch-pi-ai-oauth-urls.mjs, whose string patches carry product
// behaviour (the emptied catalogue, the Anthropic and Codex adapter fixes). It
// carried the OAuth refresh evidence too until #14 moved every refresh exchange
// into the runtime. Each patch stamps a sentinel comment once it has landed,
// and until this part existed nothing looked for them outside the install
// itself. So every file the writer patches must be installed and carry its
// sentinel. The patches, their files and their sentinels are read from the
// writer's own source, never from a list kept here: the writer patches on
// import, so it is parsed, not loaded. The tests that need a sentinel read it
// through the same reader.
//
// PART FOUR, exact version pins, added 2026-12-26. Bare-metal installs run
// `npm install` without a lockfile, and the postinstall patch driver refuses
// any version other than the manifest's exact version. A semver range (`^`,
// `~`, `>=`, `x`, `*`) on a PI_PATCH_MANIFEST dependency in package.json, or
// on any production-closure package that pulls it in, lets the first newer
// upstream release break every bare-metal deploy and rollback.
//
// This check is static and cheap, so it runs in `pnpm check` and catches all
// four classes at lint time instead of at deploy time.
//
// Execution is gated behind a direct-invocation check so the self-test
// (src/agents/check-pi-patch-pins.test.ts) can import verifyTargetHashes
// without running the repo-wide checks or risking a process.exit.

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
import { parse as parseYaml } from "yaml";
import { textFromUnknown } from "../src/shared/unknown-text.js";
import {
  applyUnifiedFilePatch,
  PI_CODING_AGENT_PATCH_CONTRACT,
  PI_CODING_AGENT_PATCH_TARGETS,
  PI_PATCH_DRIVER_SCRIPT,
  PI_PATCH_MANIFEST,
  PNPM_ONLY_PATCHED_DEPENDENCIES,
} from "./apply-pi-coding-agent-patch.mjs";

const sha256 = (value) => createHash("sha256").update(value).digest("hex");

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const lockRelativePath = "pnpm-lock.yaml";

function fail(lines) {
  console.error(`check-pi-patch-pins: FAILED\n${lines.join("\n")}`);
  process.exit(1);
}

function tryApply(sourceText, patchText, relativePath, options) {
  try {
    return applyUnifiedFilePatch(sourceText, patchText, relativePath, options);
  } catch {
    return null;
  }
}

/**
 * Verify each target's recorded (pristine, patched) pair against the CURRENT
 * patch text, which is the pin the three whole-file hashes cannot see.
 *
 * No pristine reinstall is needed, because the patch itself carries both views
 * of every hunk:
 *
 *   - A file the patch CREATES has no pristine side, so applying it forward to
 *     an empty source reproduces the whole file. That needs no install at all.
 *   - Any other target is round-tripped through the installed copy: reverse the
 *     patch out of a patched file and the result must be the recorded pristine,
 *     or apply it to a pristine file and the result must be the recorded patched.
 *     Either direction proves the pair and the patch text still agree.
 *
 * An installed file matching NEITHER hash means the tree is mid-drift -- most
 * often the patch moved while node_modules still holds the previous payload,
 * which is exactly the state that makes a build fail later on subpaths the old
 * patch never added. Report it rather than silently passing.
 *
 * `downstreamTolerant` is the one exception, and it is a fact about the tree
 * rather than a loosening of the pins. pi-ai's dist/api/anthropic-messages.js is
 * rewritten AFTER this patch by scripts/patch-pi-ai-oauth-urls.mjs, so an
 * installed copy legitimately matches neither whole-file pin. There the hunks
 * decide: the patch must reverse cleanly out of the file (its post-image is
 * present) and must NOT apply forward (its pre-image is gone). The pins
 * themselves are proved against a pristine package by
 * src/agents/pi-ai-patch-delivery.test.ts instead.
 *
 * `options` is injectable for the self-test (targets, piRoot); production
 * callers pass the manifest entry's own values.
 */
export function verifyTargetHashes(patchText, options = {}) {
  const targets = options.targets ?? PI_CODING_AGENT_PATCH_TARGETS;
  const piRoot =
    options.piRoot ??
    path.join(
      packageRoot,
      "node_modules",
      "@earendil-works",
      "pi-coding-agent", // pii-ok: scoped package path
    );
  const downstreamTolerant = options.downstreamTolerant === true;
  const installed = existsSync(piRoot);
  const problems = [];
  let checked = 0;
  let skipped = 0;
  let structural = 0;

  for (const target of targets) {
    const { relativePath, pristineSha256, patchedSha256 } = target;
    const roundTrip = (source, opts) => {
      try {
        return sha256(applyUnifiedFilePatch(source, patchText, relativePath, opts));
      } catch (error) {
        // Reads as a corrupt patch, and almost never is. A context mismatch
        // here means the payload for THIS file moved while its recorded pair
        // stayed behind, so the hunks no longer line up with the copy on disk.
        problems.push(
          `  ${relativePath}: the patch no longer lines up with the installed copy.\n` +
            `    ${textFromUnknown(error instanceof Error ? error.message : error)}\n` +
            "    The payload for this file changed without its pristine/patched pair\n" +
            "    being re-stamped (or node_modules predates the change: `pnpm install`\n" +
            "    to rule that out, which fails closed with the actual hashes).",
        );
        return null;
      }
    };

    if (pristineSha256 === null) {
      const produced = roundTrip("", {});
      if (produced && produced !== patchedSha256) {
        problems.push(
          `  ${relativePath} (created by the patch)\n` +
            `    manifest patchedSha256: ${patchedSha256}\n` +
            `    patch actually yields : ${produced}`,
        );
      }
      checked += 1;
      continue;
    }

    if (!installed) {
      skipped += 1;
      continue;
    }

    const filePath = path.join(piRoot, relativePath);
    if (!existsSync(filePath)) {
      problems.push(`  ${relativePath}: listed in the manifest but missing from the package.`);
      continue;
    }
    const current = sha256(readFileSync(filePath, "utf8"));
    if (current === patchedSha256) {
      const pristine = roundTrip(readFileSync(filePath, "utf8"), { reverse: true });
      if (pristine && pristine !== pristineSha256) {
        problems.push(
          `  ${relativePath} (installed patched)\n` +
            `    manifest pristineSha256: ${pristineSha256}\n` +
            `    reversing the patch gives: ${pristine}`,
        );
      }
    } else if (current === pristineSha256) {
      const patched = roundTrip(readFileSync(filePath, "utf8"), {});
      if (patched && patched !== patchedSha256) {
        problems.push(
          `  ${relativePath} (installed pristine)\n` +
            `    manifest patchedSha256: ${patchedSha256}\n` +
            `    applying the patch gives: ${patched}`,
        );
      }
    } else if (downstreamTolerant) {
      // Neither pin, and this file is written again after the patch. Decide on
      // the hunks: the post-image must be there and the pre-image must not.
      const text = readFileSync(filePath, "utf8");
      const reversed = tryApply(text, patchText, relativePath, { reverse: true });
      const forward = tryApply(text, patchText, relativePath, {});
      if (reversed !== null && forward === null) {
        structural += 1;
      } else if (forward !== null) {
        problems.push(
          `  ${relativePath}: the installed copy still carries this patch's PRE-image.\n` +
            "    The patch is not applied in this tree. `pnpm install` applies it;\n" +
            "    if that does not, pnpm.patchedDependencies has lost the entry.",
        );
      } else {
        problems.push(
          `  ${relativePath}: installed copy matches neither pin (${current.slice(0, 16)}…)\n` +
            "    and the patch lines up with it in neither direction.\n" +
            "    node_modules is out of step with the patch -- run `pnpm install`.",
        );
      }
    } else {
      // Neither pin matches, so say WHICH side is wrong rather than guessing.
      // If the patch reverses cleanly out of this file back to the recorded
      // pristine, the copy on disk is the correct output for the current patch
      // and it is patchedSha256 that is stale. Otherwise the package itself is
      // out of step.
      const reversed = tryApply(readFileSync(filePath, "utf8"), patchText, relativePath, {
        reverse: true,
      });
      problems.push(
        reversed !== null && sha256(reversed) === pristineSha256
          ? `  ${relativePath} (installed copy is correct for this patch)\n` +
              `    manifest patchedSha256: ${patchedSha256}\n` +
              `    actual patched output : ${current}`
          : `  ${relativePath}: installed copy matches neither pin (${current.slice(0, 16)}…).\n` +
              "    node_modules is out of step with the patch -- run `pnpm install`.",
      );
    }
    checked += 1;
  }

  return { problems, checked, skipped, structural };
}

/**
 * Every package name an `npm install` of the PUBLISHED package would install,
 * walked from the root importer's own production dependencies through the
 * lockfile's snapshot graph.
 *
 * This is what decides whether a patch needs a production path. Extension
 * workspaces (`extensions/*`) are separate importers and are deliberately not
 * roots here: their dependencies are not in the published package's tree.
 */
export function productionDependencyClosure(lock) {
  const rootImporter = lock?.importers?.["."];
  if (!rootImporter) {
    throw new Error("pnpm-lock.yaml has no '.' importer.");
  }
  const snapshots = lock.snapshots ?? {};
  const seen = new Set();
  const names = new Set();
  const queue = [];
  const push = (name, version) => {
    if (typeof version !== "string") {
      return;
    }
    const key = `${name}@${version}`;
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    names.add(name);
    queue.push(key);
  };

  for (const field of ["dependencies", "optionalDependencies"]) {
    for (const [name, entry] of Object.entries(rootImporter[field] ?? {})) {
      push(name, entry?.version);
    }
  }
  while (queue.length > 0) {
    const snapshot = snapshots[queue.pop()];
    if (!snapshot) {
      continue;
    }
    for (const field of ["dependencies", "optionalDependencies"]) {
      for (const [name, version] of Object.entries(snapshot[field] ?? {})) {
        push(name, version);
      }
    }
  }
  return names;
}

/** "@scope/name@1.2.3" -> "@scope/name". */
function packageNameFromLockKey(lockKey) {
  const at = lockKey.lastIndexOf("@");
  return at <= 0 ? lockKey : lockKey.slice(0, at);
}

const EXACT_SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u;
const WORKSPACE_OR_LOCAL_SPEC_RE = /^(?:workspace:|link:|file:)/u;
const ROOT_PROD_DEP_FIELDS = ["dependencies", "optionalDependencies"];
const ALL_PACKAGE_DEP_FIELDS = ["dependencies", "optionalDependencies", "devDependencies", "peerDependencies"];

/** True only for a single concrete semver version (no `^`, `~`, `>=`, `x`, `*`, `||`, or range operators). */
export function isExactSemverVersion(spec) {
  return typeof spec === "string" && EXACT_SEMVER_RE.test(spec);
}

/** @param {string} version */
function stripPnpmVersionSuffix(version) {
  const paren = version.indexOf("(");
  return paren === -1 ? version : version.slice(0, paren);
}

/**
 * @param {string} fromImporter
 * @param {string} version
 * @returns {string | null}
 */
function resolveLinkedImporterPath(fromImporter, version) {
  if (!version.startsWith("link:")) {
    return null;
  }
  const target = version.slice("link:".length);
  const resolved = path.posix.normalize(fromImporter === "." ? target : path.posix.join(fromImporter, target));
  return resolved === "" ? "." : resolved;
}

/**
 * Every dependency covered by PI_PATCH_MANIFEST must be pinned to its exact
 * manifest version (no semver ranges) in runtime/package.json and in every
 * production-closure package that pulls it in, so lockfile-free bare-metal
 * `npm install` cannot drift to an unpatched release.
 *
 * `options` is injectable so the self-test can drive the rule without editing
 * this tree.
 */
export function collectVersionPinProblems(options) {
  const { packageJson, lock, manifest = PI_PATCH_MANIFEST } = options;
  /** @type {string[]} */
  const problems = [];
  if (!manifest || manifest.length === 0) {
    return { problems };
  }

  const rootImporter = lock?.importers?.["."];
  if (!rootImporter) {
    throw new Error("pnpm-lock.yaml has no '.' importer.");
  }
  const importers = lock.importers ?? {};
  const snapshots = lock.snapshots ?? {};
  /** @type {Map<string, string>} */
  const manifestByName = new Map();
  for (const entry of manifest) {
    manifestByName.set(String(entry.packageName), String(entry.version));
  }

  // 1. Direct root declarations in package.json and pnpm-lock.yaml importers["."].
  for (const [packageName, version] of manifestByName) {
    let pinnedInProd = false;
    for (const field of ALL_PACKAGE_DEP_FIELDS) {
      const deps = packageJson?.[field];
      if (!deps || !Object.hasOwn(deps, packageName)) {
        continue;
      }
      const spec = String(deps[packageName]);
      if (ROOT_PROD_DEP_FIELDS.includes(field)) {
        pinnedInProd = true;
      }
      if (!isExactSemverVersion(spec) || spec !== version) {
        problems.push(
          `  package.json ${field}."${packageName}": declared as "${spec}", must be exact "${version}" (no semver range).\n` +
            "    Bare-metal deploys install with npm and no lockfile, and the postinstall patch\n" +
            `    driver refuses any version of ${packageName} other than ${version}.`,
        );
      }
    }
    if (!pinnedInProd) {
      problems.push(
        `  ${packageName}@${version}: covered by PI_PATCH_MANIFEST but not pinned directly in\n` +
          '    package.json "dependencies" or "optionalDependencies". Without a direct exact\n' +
          `    pin ("${packageName}": "${version}"), a lockfile-free npm install can resolve\n` +
          "    a newer version from a transitive range and fail postinstall.",
      );
    }
    for (const field of ROOT_PROD_DEP_FIELDS) {
      const lockSpec = rootImporter[field]?.[packageName]?.specifier;
      if (typeof lockSpec !== "string") {
        continue;
      }
      if (!isExactSemverVersion(lockSpec) || lockSpec !== version) {
        problems.push(
          `  ${lockRelativePath} importers["."].${field}."${packageName}": specifier is "${lockSpec}",\n` +
            `    must be exact "${version}" (re-run \`pnpm install --lockfile-only\` after pinning package.json).`,
        );
      }
    }
  }

  // 2. Walk the production closure from every root production dependency and
  //    every linked workspace importer it reaches, checking:
  //    - every snapshot edge targeting a manifest package resolves to its exact
  //      manifest version;
  //    - every root production dependency whose transitive closure pulls in a
  //      manifest package is itself pinned to an exact version (no range);
  //    - every linked workspace importer in the production closure that pulls in
  //      a manifest package (directly or transitively) declares exact versions.
  /** @type {Set<string>} */
  const reportedEdges = new Set();
  /** @type {Set<string>} */
  const reportedWorkspaceSpecs = new Set();

  /**
   * @param {"importer" | "snapshot"} startKind
   * @param {string} startKey
   */
  const walkSubgraph = (startKind, startKey) => {
    /** @type {Set<string>} */
    const reachedTargets = new Set();
    /** @type {Set<string>} */
    const seenSnapshots = new Set();
    /** @type {Set<string>} */
    const seenImporters = new Set();
    /** @type {Array<{ kind: "importer" | "snapshot"; key: string }>} */
    const queue = [{ kind: startKind, key: startKey }];

    /**
     * @param {string} parentLabel
     * @param {string} depName
     * @param {unknown} depVersion
     */
    const checkEdge = (parentLabel, depName, depVersion) => {
      const targetVersion = manifestByName.get(depName);
      if (targetVersion !== undefined) {
        reachedTargets.add(depName);
        if (typeof depVersion === "string" && !depVersion.startsWith("link:")) {
          const baseVersion = stripPnpmVersionSuffix(depVersion);
          if (baseVersion && baseVersion !== targetVersion) {
            const dedupe = `${parentLabel}|${depName}|${baseVersion}`;
            if (!reportedEdges.has(dedupe)) {
              reportedEdges.add(dedupe);
              problems.push(
                `  ${parentLabel} -> ${depName}@${baseVersion}: production dependency closure resolves\n` +
                  `    ${depName} to ${baseVersion}, but PI_PATCH_MANIFEST pins ${targetVersion}.`,
              );
            }
          }
        }
      }
    };

    while (queue.length > 0) {
      const current = queue.pop();
      if (!current) {
        continue;
      }
      if (current.kind === "importer") {
        if (seenImporters.has(current.key)) {
          continue;
        }
        seenImporters.add(current.key);
        const importer = importers[current.key];
        if (!importer) {
          continue;
        }
        for (const field of ROOT_PROD_DEP_FIELDS) {
          for (const [depName, depEntry] of Object.entries(importer[field] ?? {})) {
            const depVersion = depEntry?.version;
            checkEdge(`${current.key}/package.json`, depName, depVersion);
            if (typeof depVersion !== "string") {
              continue;
            }
            const linked = resolveLinkedImporterPath(current.key, depVersion);
            if (linked && importers[linked]) {
              queue.push({ kind: "importer", key: linked });
            } else {
              queue.push({ kind: "snapshot", key: `${depName}@${depVersion}` });
            }
          }
        }
        continue;
      }

      if (seenSnapshots.has(current.key)) {
        continue;
      }
      seenSnapshots.add(current.key);
      const snapshot = snapshots[current.key];
      if (!snapshot) {
        continue;
      }
      for (const field of ROOT_PROD_DEP_FIELDS) {
        for (const [depName, depVersion] of Object.entries(snapshot[field] ?? {})) {
          checkEdge(current.key, depName, depVersion);
          if (typeof depVersion === "string") {
            queue.push({ kind: "snapshot", key: `${depName}@${depVersion}` });
          }
        }
      }
    }

    return { reachedTargets, seenImporters };
  };

  /** @type {Set<string>} */
  const prodWorkspaceImporters = new Set();
  for (const field of ROOT_PROD_DEP_FIELDS) {
    for (const [depName, lockEntry] of Object.entries(rootImporter[field] ?? {})) {
      const depVersion = lockEntry?.version;
      if (typeof depVersion !== "string") {
        continue;
      }
      const linked = resolveLinkedImporterPath(".", depVersion);
      const result =
        linked && importers[linked]
          ? walkSubgraph("importer", linked)
          : walkSubgraph("snapshot", `${depName}@${depVersion}`);
      for (const imp of result.seenImporters) {
        prodWorkspaceImporters.add(imp);
      }
      const directTargetVersion = manifestByName.get(depName);
      if (directTargetVersion !== undefined) {
        // Check resolved version of direct manifest dependency as well.
        if (!depVersion.startsWith("link:")) {
          const baseVersion = stripPnpmVersionSuffix(depVersion);
          if (baseVersion && baseVersion !== directTargetVersion) {
            problems.push(
              `  package.json ${field}."${depName}": resolves to ${baseVersion} in ${lockRelativePath},\n` +
                `    but PI_PATCH_MANIFEST pins ${directTargetVersion}.`,
            );
          }
        }
        continue;
      }
      if (result.reachedTargets.size === 0) {
        continue;
      }
      const pulled = [...result.reachedTargets]
        .toSorted()
        .map((name) => `${name}@${manifestByName.get(name) ?? ""}`)
        .join(", ");
      const declaredSpec =
        packageJson?.[field] && Object.hasOwn(packageJson[field], depName)
          ? String(packageJson[field][depName])
          : undefined;
      if (
        declaredSpec !== undefined &&
        !WORKSPACE_OR_LOCAL_SPEC_RE.test(declaredSpec) &&
        !isExactSemverVersion(declaredSpec)
      ) {
        problems.push(
          `  package.json ${field}."${depName}": declared as "${declaredSpec}", but ${depName} pulls\n` +
            `    patched dependency ${pulled} into the production closure. Pin "${depName}" to an\n` +
            "    exact version (no semver range) so a lockfile-free npm install cannot upgrade it\n" +
            "    to a release that pulls an unpatched version.",
        );
      }
      const lockSpec = typeof lockEntry.specifier === "string" ? lockEntry.specifier : undefined;
      if (
        lockSpec !== undefined &&
        !WORKSPACE_OR_LOCAL_SPEC_RE.test(lockSpec) &&
        !isExactSemverVersion(lockSpec) &&
        lockSpec !== declaredSpec
      ) {
        problems.push(
          `  ${lockRelativePath} importers["."].${field}."${depName}": specifier is "${lockSpec}",\n` +
            `    but ${depName} pulls patched dependency ${pulled} into the production closure.\n` +
            "    Re-run `pnpm install --lockfile-only` after pinning package.json.",
        );
      }
    }
  }

  for (const impPath of prodWorkspaceImporters) {
    const importer = importers[impPath];
    if (!importer) {
      continue;
    }
    for (const field of ROOT_PROD_DEP_FIELDS) {
      for (const [depName, lockEntry] of Object.entries(importer[field] ?? {})) {
        const spec = typeof lockEntry?.specifier === "string" ? lockEntry.specifier : undefined;
        if (!spec || WORKSPACE_OR_LOCAL_SPEC_RE.test(spec)) {
          continue;
        }
        const directTargetVersion = manifestByName.get(depName);
        if (directTargetVersion !== undefined) {
          if (!isExactSemverVersion(spec) || spec !== directTargetVersion) {
            const key = `${impPath}|${field}|${depName}`;
            if (!reportedWorkspaceSpecs.has(key)) {
              reportedWorkspaceSpecs.add(key);
              problems.push(
                `  ${impPath}/package.json ${field}."${depName}": declared as "${spec}", must be exact\n` +
                  `    "${directTargetVersion}" (no semver range) because ${impPath} is in the production closure.`,
              );
            }
          }
          continue;
        }
        const depVersion = lockEntry?.version;
        if (typeof depVersion !== "string") {
          continue;
        }
        const linked = resolveLinkedImporterPath(impPath, depVersion);
        const sub =
          linked && importers[linked]
            ? walkSubgraph("importer", linked)
            : walkSubgraph("snapshot", `${depName}@${depVersion}`);
        if (sub.reachedTargets.size > 0 && !isExactSemverVersion(spec)) {
          const pulled = [...sub.reachedTargets]
            .toSorted()
            .map((name) => `${name}@${manifestByName.get(name) ?? ""}`)
            .join(", ");
          const key = `${impPath}|${field}|${depName}`;
          if (!reportedWorkspaceSpecs.has(key)) {
            reportedWorkspaceSpecs.add(key);
            problems.push(
              `  ${impPath}/package.json ${field}."${depName}": declared as "${spec}", but ${depName} pulls\n` +
                `    patched dependency ${pulled} into the production closure. Pin "${depName}" to an\n` +
                "    exact version (no semver range).",
            );
          }
        }
      }
    }
  }

  return { problems };
}

/**
 * The two-place rule, checked against the lockfile's own dependency graph.
 *
 * `options` is injectable so the self-test can drive the rule with a package
 * manifest and a closure of its own rather than by editing this tree.
 */
export function collectParityProblems(options) {
  const {
    packageJson,
    lock,
    closure,
    manifest = PI_PATCH_MANIFEST,
    pnpmOnly = PNPM_ONLY_PATCHED_DEPENDENCIES,
    patchSha256ByPath = () => undefined,
  } = options;
  const problems = [];
  const notes = [];
  const patchedDependencies = packageJson?.pnpm?.patchedDependencies ?? {};
  const files = packageJson?.files ?? [];
  const postinstall = packageJson?.scripts?.postinstall ?? "";
  const lockPatched = lock?.patchedDependencies ?? {};

  const manifestByLockKey = new Map(
    manifest.map((entry) => [`${String(entry.packageName)}@${String(entry.version)}`, entry]),
  );
  const pnpmOnlyByLockKey = new Map(pnpmOnly.map((entry) => [String(entry.lockKey), entry]));

  for (const [lockKey, declaredPatchPath] of Object.entries(patchedDependencies)) {
    const patchPath = String(declaredPatchPath);
    const name = packageNameFromLockKey(lockKey);
    const entry = manifestByLockKey.get(lockKey);
    const declaredPnpmOnly = pnpmOnlyByLockKey.get(lockKey);
    const production = closure.has(name);

    const lockEntry = lockPatched[lockKey];
    const lockPath = lockEntry ? String(lockEntry.path) : undefined;
    const lockHash = lockEntry ? String(lockEntry.hash) : undefined;
    if (!lockEntry) {
      problems.push(`  ${lockKey}: no patchedDependencies entry in ${lockRelativePath}.`);
    } else if (lockPath !== patchPath) {
      problems.push(`  ${lockKey}: package.json points at ${patchPath}, ${lockRelativePath} at ${String(lockPath)}.`);
    }
    const fileSha256 = patchSha256ByPath(patchPath);
    if (fileSha256 === undefined) {
      problems.push(`  ${lockKey}: patch file ${patchPath} is missing.`);
    } else if (lockHash !== undefined && lockHash !== fileSha256) {
      problems.push(
        `  ${lockKey}: ${patchPath} is ${fileSha256}\n` +
          `    ${lockRelativePath} patchedDependencies hash: ${lockHash}\n` +
          "    Re-stamp with `pnpm install --lockfile-only`.",
      );
    }

    if (production) {
      if (!entry) {
        problems.push(
          `  ${lockKey}: patched for pnpm only, but an npm install of this package\n` +
            `    installs ${name} (it is in the published production dependency graph).\n` +
            "    npm knows nothing about pnpm.patchedDependencies, so on bare metal the\n" +
            "    dependency ships UNPATCHED and nothing says so. Add an entry to\n" +
            `    PI_PATCH_MANIFEST in ${PI_PATCH_DRIVER_SCRIPT} and list ${patchPath}\n` +
            '    in package.json "files".',
        );
        continue;
      }
      if (entry.productionInstalled !== true) {
        problems.push(
          `  ${lockKey}: the manifest entry says productionInstalled=${String(entry.productionInstalled)},\n` +
            "    but the lockfile graph says it is installed in production.",
        );
      }
      if (entry.patchPath !== patchPath) {
        problems.push(
          `  ${lockKey}: the manifest entry patches ${String(entry.patchPath)}, package.json ${patchPath}.`,
        );
      }
      if (fileSha256 !== undefined && entry.patchSha256 !== fileSha256) {
        problems.push(
          `  ${lockKey}: ${patchPath} is ${fileSha256}\n` +
            `    ${PI_PATCH_DRIVER_SCRIPT} pin: ${String(entry.patchSha256)}`,
        );
      }
      if (!files.includes(patchPath)) {
        problems.push(
          `  ${lockKey}: ${patchPath} is not in package.json "files", so the published\n` +
            "    package does not carry it and the postinstall driver fails closed.",
        );
      }
      notes.push(`${lockKey}: production (npm + pnpm)`);
      continue;
    }

    if (entry) {
      problems.push(
        `  ${lockKey}: in PI_PATCH_MANIFEST, but ${name} is NOT in the published\n` +
          "    production dependency graph. The driver would fail closed looking for a\n" +
          "    package that is never installed. Remove the manifest entry.",
      );
      continue;
    }
    if (!declaredPnpmOnly) {
      problems.push(
        `  ${lockKey}: patched for pnpm only and not declared. If that is right, add it\n` +
          `    to PNPM_ONLY_PATCHED_DEPENDENCIES in ${PI_PATCH_DRIVER_SCRIPT} with the\n` +
          "    reason; if it is not, add a PI_PATCH_MANIFEST entry instead.",
      );
      continue;
    }
    notes.push(`${lockKey}: pnpm only -- ${String(declaredPnpmOnly.reason)}`);
  }

  for (const manifestEntry of manifest) {
    const lockKey = `${String(manifestEntry.packageName)}@${String(manifestEntry.version)}`;
    if (!(lockKey in patchedDependencies)) {
      problems.push(
        `  ${lockKey}: in PI_PATCH_MANIFEST but not in pnpm.patchedDependencies, so pnpm\n` +
          "    installs (the dev tree and the Docker image) never apply it.",
      );
    }
  }
  for (const declaredEntry of pnpmOnly) {
    const lockKey = String(declaredEntry.lockKey);
    if (!(lockKey in patchedDependencies)) {
      problems.push(`  ${lockKey}: declared in PNPM_ONLY_PATCHED_DEPENDENCIES but no longer patched.`);
    }
  }

  if (manifest.length > 0) {
    if (!files.includes(PI_PATCH_DRIVER_SCRIPT)) {
      problems.push(`  ${PI_PATCH_DRIVER_SCRIPT} is not in package.json "files".`);
    }
    if (!postinstall.includes(`node ${PI_PATCH_DRIVER_SCRIPT}`)) {
      problems.push(
        `  package.json scripts.postinstall does not run \`node ${PI_PATCH_DRIVER_SCRIPT}\`,\n` +
          "    so an npm install applies none of the pinned patches.",
      );
    }
  }

  return { problems, notes };
}

/**
 * The sentinel-guarded patches a postinstall writer declares, read from its own
 * source.
 *
 * The writer applies its patches at module scope, so importing it would patch
 * the tree; it is parsed instead. Two shapes are read, exactly as
 * scripts/patch-pi-ai-oauth-urls.mjs writes them:
 *
 *   function piAiTargets(subpath) { return [join(repoRoot, "<root>", subpath), ...]; }
 *   applyPatch({ label: "...", group: "...", targets: piAiTargets("<file>"), sentinel: "...", ... });
 *
 * (`group` is optional.) Anything else throws with the line it could not read.
 * A reader that skipped a declaration it did not understand would pass a tree
 * missing that patch, which is the silence this part exists to end.
 */
export function readPostinstallSentinelPatches(source, fileName) {
  const sourceFile = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const unreadable = (node, what) => {
    const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
    return new Error(`${fileName}:${line}: ${what}, which check-pi-patch-pins cannot read statically.`);
  };
  const literal = (node) =>
    node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) ? node.text : undefined;
  const calls = (node, name) =>
    ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === name;

  const readInstallRoots = (declaration) => {
    const parameter = declaration.parameters[0]?.name;
    const returned = declaration.body?.statements.find((statement) => ts.isReturnStatement(statement))?.expression;
    if (!parameter || !ts.isIdentifier(parameter) || !returned || !ts.isArrayLiteralExpression(returned)) {
      throw unreadable(declaration, "piAiTargets does not return an array literal of paths");
    }
    return returned.elements.map((element) => {
      const args = calls(element, "join") ? element.arguments : [];
      const root = args.length === 3 ? literal(args[1]) : undefined;
      if (!root || !ts.isIdentifier(args[2]) || args[2].text !== parameter.text) {
        throw unreadable(element, `piAiTargets returns a path that is not join(repoRoot, "<root>", ${parameter.text})`);
      }
      return root;
    });
  };

  const readPatch = (call) => {
    const [options] = call.arguments;
    if (!options || !ts.isObjectLiteralExpression(options)) {
      throw unreadable(call, "an applyPatch call does not take an object literal");
    }
    const fields = new Map();
    for (const property of options.properties) {
      if (!ts.isPropertyAssignment(property) || !ts.isIdentifier(property.name)) {
        throw unreadable(property, "an applyPatch option is not a plain `name: value` property");
      }
      fields.set(property.name.text, property.initializer);
    }
    const label = literal(fields.get("label"));
    const sentinel = literal(fields.get("sentinel"));
    const group = fields.has("group") ? literal(fields.get("group")) : undefined;
    const targets = fields.get("targets");
    const file = targets && calls(targets, "piAiTargets") ? literal(targets.arguments[0]) : undefined;
    if (!label || !sentinel || !file || (fields.has("group") && !group)) {
      throw unreadable(
        call,
        `applyPatch${label ? ` "${label}"` : ""} does not declare a literal label, sentinel and targets: piAiTargets("<file>")`,
      );
    }
    if (path.isAbsolute(file) || file.split(/[\\/]/).includes("..")) {
      throw unreadable(targets, `applyPatch "${label}" targets ${file}, outside the pi-ai package`);
    }
    return { label, group, file, sentinel };
  };

  let installRoots;
  const patches = [];
  const visit = (node) => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === "piAiTargets") {
      installRoots = readInstallRoots(node);
    } else if (calls(node, "applyPatch")) {
      patches.push(readPatch(node));
    } else if (ts.isIdentifier(node) && node.text === "applyPatch") {
      // Only its declaration and direct calls are readable. Passing it around
      // (`list.forEach(applyPatch)`) would hide the patches in data.
      const declaresIt = ts.isFunctionDeclaration(node.parent) && node.parent.name === node;
      const callsIt = ts.isCallExpression(node.parent) && node.parent.expression === node;
      if (!declaresIt && !callsIt) {
        throw unreadable(node, "applyPatch is used other than by a direct call");
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);

  if (!installRoots || installRoots.length === 0) {
    throw new Error(
      `${fileName}: no piAiTargets(subpath) naming the pi-ai install roots, so there is nothing to check.`,
    );
  }
  if (patches.length === 0) {
    throw new Error(`${fileName}: no applyPatch(...) calls found, so there is nothing to check.`);
  }
  return { installRoots, patches };
}

/**
 * Every file a postinstall writer patches is installed and carries the sentinel
 * the writer stamps once that patch has landed.
 *
 * This is the writer's own rule (its verifyOutcomes) applied to the tree as it
 * stands. A file is checked at every install root where it exists, because
 * module resolution picks the nearest copy and a nested duplicate without the
 * patch is as broken as the top-level one; it is missing only when no root has
 * it. Alternatives sharing one file and sentinel (a `group`) are one
 * requirement.
 *
 * `options.packageRoot` is injectable so the self-test can point the check at a
 * fixture tree.
 */
export function verifyPostinstallSentinels(declared, options = {}) {
  const root = options.packageRoot ?? packageRoot;
  const requirements = new Map();
  for (const patch of declared.patches) {
    const key = `${patch.file}\n${patch.sentinel}`;
    const requirement = requirements.get(key) ?? { file: patch.file, sentinel: patch.sentinel, labels: [] };
    requirement.labels.push(patch.label);
    requirements.set(key, requirement);
  }

  const problems = [];
  let checked = 0;
  for (const { file, sentinel, labels } of requirements.values()) {
    const name = labels.join(" / ");
    const present = declared.installRoots
      .map((installRoot) => path.join(installRoot, file))
      .filter((relativePath) => existsSync(path.join(root, relativePath)));
    if (present.length === 0) {
      problems.push(
        `  ${name}: ${file} is missing from every pi-ai install root (${declared.installRoots.join(", ")}).`,
      );
      continue;
    }
    for (const relativePath of present) {
      checked += 1;
      if (!readFileSync(path.join(root, relativePath), "utf8").includes(sentinel)) {
        problems.push(`  ${name}: ${relativePath} does not carry its sentinel ${sentinel}`);
      }
    }
  }
  return { problems, checked };
}

function checkPostinstallSentinels(entry, writer) {
  let declared;
  try {
    declared = readPostinstallSentinelPatches(readFileSync(path.join(packageRoot, writer), "utf8"), writer);
  } catch (error) {
    fail([
      `  ${entry.id}: cannot read the patches ${writer} declares:`,
      `  ${textFromUnknown(error instanceof Error ? error.message : error)}`,
    ]);
  }
  const { problems, checked } = verifyPostinstallSentinels(declared);
  if (problems.length > 0) {
    fail([
      `  ${entry.id}: patches from ${writer} are not in the installed package:`,
      "",
      ...problems,
      "",
      `  ${writer} runs from postinstall and stamps each sentinel once its patch`,
      "  has landed. Run `pnpm install` to apply them; if one still does not land,",
      "  postinstall names it and fails, and that patch must be rewritten against the",
      "  installed dist.",
    ]);
  }
  return `${entry.id} ${writer}: ${declared.patches.length} patch(es), ${checked} sentinel(s) present`;
}

function main() {
  const packageJson = JSON.parse(readFileSync(path.join(packageRoot, "package.json"), "utf8"));
  const lock = parseYaml(readFileSync(path.join(packageRoot, lockRelativePath), "utf8"));
  const closure = productionDependencyClosure(lock);

  const patchSha256ByPath = (relativePath) => {
    const full = path.join(packageRoot, relativePath);
    return existsSync(full) ? sha256(readFileSync(full)) : undefined;
  };

  const parity = collectParityProblems({ packageJson, lock, closure, patchSha256ByPath });
  if (parity.problems.length > 0) {
    fail([
      "  Patched dependencies are not delivered consistently:",
      "",
      ...parity.problems,
      "",
      "  A patch a production install needs lives in TWO places, both derived from",
      "  the patch file: pnpm.patchedDependencies (pnpm applies it: dev tree, Docker",
      `  image) and PI_PATCH_MANIFEST in ${PI_PATCH_DRIVER_SCRIPT}`,
      '  plus package.json "files" (the postinstall driver applies it: bare-metal npm).',
      "  Landing only the pnpm half leaves production installs without a patch that",
      "  was believed shipped.",
    ]);
  }

  const versionPins = collectVersionPinProblems({ packageJson, lock });
  if (versionPins.problems.length > 0) {
    fail([
      "  Patched dependencies must be pinned to exact versions (no semver ranges):",
      "",
      ...versionPins.problems,
      "",
      "  Bare-metal deploys install with npm and no lockfile, and the postinstall",
      "  driver refuses any version other than the manifest's exact version.",
    ]);
  }

  // Per-entry: the three whole-file hashes, then the per-file target pins.
  const summaries = [];
  for (const entry of PI_PATCH_MANIFEST) {
    const patchPath = path.join(packageRoot, entry.patchPath);
    const patchSha256 = sha256(readFileSync(patchPath));
    if (patchSha256 !== entry.patchSha256) {
      fail([
        `  ${entry.patchPath}: ${patchSha256}`,
        `  ${PI_PATCH_DRIVER_SCRIPT} pin: ${entry.patchSha256}`,
        "",
        "  All three must hold the patch file's current SHA-256, landed in ONE commit.",
        "  Re-stamp the constant, then run `pnpm install --lockfile-only` for the lock hash.",
        "  The per-file target hashes are checked below and move in the same commit.",
      ]);
    }

    const patchText = readFileSync(patchPath, "utf8");
    const roots = entry.installRoots.filter((installRoot) => existsSync(path.join(packageRoot, installRoot)));
    let checked = 0;
    let skipped = 0;
    let structural = 0;
    const problems = [];
    for (const installRoot of roots.length > 0 ? roots : [entry.installRoots[0]]) {
      const result = verifyTargetHashes(patchText, {
        targets: entry.targets,
        piRoot: path.join(packageRoot, installRoot),
        downstreamTolerant: entry.downstreamWriters.length > 0,
      });
      checked += result.checked;
      skipped += result.skipped;
      structural += result.structural;
      problems.push(...result.problems.map((problem) => `  [${installRoot}]\n${problem}`));
    }
    if (problems.length > 0) {
      fail([
        `  ${entry.id}: per-file target hashes disagree with the patch payload:`,
        "",
        ...problems,
        "",
        "  Re-stamp the offending pristine/patched pair in the entry's targets",
        `  (${PI_PATCH_DRIVER_SCRIPT}), in the SAME commit as the patch and the`,
        "  hashes above. Never loosen a hash to make installation pass:",
        `  see ${PI_CODING_AGENT_PATCH_CONTRACT}.`,
      ]);
    }
    const targetNote = [
      `${checked} target(s)`,
      structural > 0 ? `${structural} by hunks` : undefined,
      skipped > 0 ? `${skipped} need an install` : undefined,
    ]
      .filter(Boolean)
      .join(", ");
    summaries.push(`${entry.id} ${patchSha256.slice(0, 16)}… (${targetNote})`);

    // Part three: what the downstream writers stamp after the patch.
    for (const writer of entry.downstreamWriters) {
      summaries.push(checkPostinstallSentinels(entry, writer));
    }
  }

  console.log(`check-pi-patch-pins: ok`);
  for (const summary of summaries) {
    console.log(`  ${summary}`);
  }
  for (const note of parity.notes) {
    console.log(`  ${note}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
