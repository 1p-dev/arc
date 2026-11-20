import { createHash, randomUUID } from "node:crypto";
import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
import { playerOneStatePath as statePath } from "../../canon/paths.js";
import { isSamePath, isWithin, relativeWithin } from "../../canon/paths.js";
import { resolvePathViaExistingAncestorSync } from "../../infra/boundary-path.js";
import { resolveRequiredHomeDir } from "../../infra/home-dir.js";
import { copyPinnedTree } from "../../workspaces/pinned-copy.js";
import { withPinnedFolder } from "../../workspaces/pinned-tree.js";
import type { FlowArtifactSpec } from "./artifact-spec.js";

export interface StagedFlowBuildArtifact {
  readonly sourceCwd: string;
  readonly stagingCwd: string;
  readonly finalCwd: string;
  readonly artifact: FlowArtifactSpec;
  createAcceptanceCopy(): FlowBuildArtifactAcceptanceCopy;
  promote(): FlowArtifactSpec;
  retain(): void;
  discard(): void;
}

export interface FlowBuildArtifactAcceptanceCopy {
  readonly cwd: string;
  readonly artifact: FlowArtifactSpec;
  discard(): void;
}

export type FlowBuildArtifactIntegrityVersion = 1 | 2;

interface FlowBuildArtifactHashOptions {
  version?: FlowBuildArtifactIntegrityVersion;
  executableFiles?: readonly string[];
}

let artifactRootOverride: string | null = null;

/** Test-only location override. Passing null restores the state-dir root. */
export function setFlowBuildArtifactRootForTests(root: string | null): void {
  artifactRootOverride = root;
}

export function flowBuildArtifactRoot(): string {
  return artifactRootOverride ?? statePath("flowdown-builds");
}

/**
 * The folder a flow's source must really be inside when it is copied: the build store for a snapshot it holds, else
 * the Workspace the caller named. A copy pins its source against this (`withPinnedFolder`'s root), so the kernel's
 * answer for the folder it opens proves containment and a flow folder swapped for a link after the checks is refused,
 * not followed (#151). Undefined when neither applies: a caller that names no Workspace has the identity rule alone.
 */
export function flowSourceRoot(source: string, workspaceRoot: string | undefined): string | undefined {
  const store = flowBuildArtifactRoot();
  return isWithin(store, source) ? store : workspaceRoot?.trim() || undefined;
}

export interface StageFlowBuildArtifactOptions {
  /**
   * The Workspace the candidate must live in, as the caller resolved it. The
   * candidate is accepted when it resolves inside this root or inside the
   * platform's own build store; anything else is an escape and is refused.
   * Omitted only by callers that cannot name a Workspace, which then have the
   * identity rule (`artifact.cwd` IS the flow artifact directory) alone.
   */
  workspaceRoot?: string;
}

/**
 * Copy a compiler candidate into a unique private directory before any
 * acceptance code runs. Promotion is an atomic same-filesystem rename; callers
 * retain the final directory only after the build/trigger transaction commits.
 *
 * The candidate is usually the flow's folder in a workspace, where an agent can
 * swap a folder for a link while the copy runs, so it is read through held
 * folders (#151) and a swap is never followed into the private copy.
 */
export async function stageFlowBuildArtifact(
  artifact: FlowArtifactSpec,
  fallbackCwd: string,
  options: StageFlowBuildArtifactOptions = {},
): Promise<StagedFlowBuildArtifact> {
  const sourceCwd = nodePath.resolve(artifact.cwd?.trim() || fallbackCwd);
  assertSafeCandidateDirectory(sourceCwd, fallbackCwd, options.workspaceRoot);
  if (!nodeFs.existsSync(sourceCwd) || !nodeFs.statSync(sourceCwd).isDirectory()) {
    throw new Error(`Flowdown build artifact directory does not exist: ${sourceCwd}`);
  }
  validateArtifactPaths(artifact, sourceCwd);
  inspectCandidateTree(sourceCwd);
  assertFlowBuildArtifactIntegrity(artifact);
  const sourceExecutableFiles =
    artifact.integrityVersion === 2
      ? normaliseExecutableFiles(artifact.executableFiles, sourceCwd)
      : listFlowBuildArtifactExecutableFiles(sourceCwd);

  const root = nodePath.resolve(flowBuildArtifactRoot());
  nodeFs.mkdirSync(root, { recursive: true });
  const token = randomUUID(); // secret-scan-ok: random directory nonce, not an authentication credential.
  const stagingCwd = nodePath.join(root, `flow_compile_${token}`);
  const finalCwd = nodePath.join(root, `flow_build_${token}`);
  let currentCwd = stagingCwd;
  let retained = false;
  let promotedArtifact: FlowArtifactSpec | null = null;
  let acceptanceSeal: { integrityHash: string; executableFiles: string[] } | null = null;
  const acceptanceCopies = new Set<string>();

  try {
    // From where the candidate really is (a link to it that stays in the Workspace was accepted above), pinned
    // against the root it must be inside: the checks above ran by path, and the folder can be swapped since.
    const sourceReal = nodeFs.realpathSync(sourceCwd);
    const sourceParent = nodePath.dirname(sourceReal);
    await withPinnedFolder(
      sourceParent,
      (from) =>
        withPinnedFolder(root, (into) =>
          copyPinnedTree(
            { pin: from, name: nodePath.basename(sourceReal) },
            { pin: into, segments: [nodePath.basename(stagingCwd)] },
            {
              folderOnly: true,
              filter: (relative) => shouldCopyCandidatePath(sourceCwd, nodePath.join(sourceCwd, relative)),
            },
          ),
        ),
      flowSourceRoot(sourceCwd, options.workspaceRoot) ?? sourceParent,
    );
    inspectCandidateTree(stagingCwd);
    makeFlowBuildArtifactTreeWritable(stagingCwd, sourceExecutableFiles);
    nodeFs.writeFileSync(
      nodePath.join(stagingCwd, "compile-state.json"),
      `${JSON.stringify({ status: "running", updatedAt: new Date().toISOString() })}\n`,
      "utf8",
    );
  } catch (error) {
    nodeFs.rmSync(stagingCwd, { recursive: true, force: true });
    throw new Error(`Could not stage the Flowdown build artifact: ${(error as Error).message}`, { cause: error });
  }

  const stagedArtifact = rebaseFlowArtifact(artifact, sourceCwd, stagingCwd);
  return {
    sourceCwd,
    stagingCwd,
    finalCwd,
    artifact: stagedArtifact,
    createAcceptanceCopy() {
      if (promotedArtifact) {
        throw new Error("Cannot create an acceptance copy from a promoted Flowdown build artifact.");
      }
      const acceptanceCwd = nodePath.join(root, `flow_acceptance_${randomUUID()}`);
      try {
        nodeFs.cpSync(stagingCwd, acceptanceCwd, {
          recursive: true,
          dereference: false,
        });
        inspectCandidateTree(acceptanceCwd);
        makeFlowBuildArtifactTreeWritable(acceptanceCwd, listFlowBuildArtifactExecutableFiles(stagingCwd));
        nodeFs.rmSync(nodePath.join(acceptanceCwd, "compile-state.json"), { force: true });
        const executableFiles = listFlowBuildArtifactExecutableFiles(acceptanceCwd);
        const integrityHash = computeFlowBuildArtifactHash(acceptanceCwd, {
          version: 2,
          executableFiles,
        });
        if (
          acceptanceSeal &&
          (acceptanceSeal.integrityHash !== integrityHash ||
            acceptanceSeal.executableFiles.length !== executableFiles.length ||
            acceptanceSeal.executableFiles.some((value, index) => value !== executableFiles[index]))
        ) {
          throw new Error("The Flowdown build candidate changed between acceptance copies.");
        }
        acceptanceSeal = { integrityHash, executableFiles };
      } catch (error) {
        removeFlowBuildArtifactDirectory(acceptanceCwd);
        throw new Error(`Could not create the Flowdown acceptance copy: ${(error as Error).message}`, { cause: error });
      }
      acceptanceCopies.add(acceptanceCwd);
      let discarded = false;
      return {
        cwd: acceptanceCwd,
        artifact: rebaseFlowArtifact(stagedArtifact, stagingCwd, acceptanceCwd),
        discard() {
          if (discarded) {
            return;
          }
          discarded = true;
          acceptanceCopies.delete(acceptanceCwd);
          removeFlowBuildArtifactDirectory(acceptanceCwd);
        },
      };
    },
    promote() {
      if (promotedArtifact) {
        return promotedArtifact;
      }
      if (acceptanceCopies.size > 0) {
        throw new Error("Cannot promote a Flowdown build artifact while an acceptance copy is active.");
      }
      if (!acceptanceSeal) {
        throw new Error("Cannot promote a Flowdown build artifact before acceptance has snapshotted it.");
      }
      nodeFs.rmSync(nodePath.join(stagingCwd, "compile-state.json"), { force: true });
      const executableFiles = listFlowBuildArtifactExecutableFiles(stagingCwd);
      const integrityHash = computeFlowBuildArtifactHash(stagingCwd, {
        version: 2,
        executableFiles,
      });
      if (
        integrityHash !== acceptanceSeal.integrityHash ||
        executableFiles.length !== acceptanceSeal.executableFiles.length ||
        executableFiles.some((value, index) => value !== acceptanceSeal!.executableFiles[index])
      ) {
        throw new Error("The Flowdown build candidate changed after its acceptance snapshot; nothing was promoted.");
      }
      nodeFs.renameSync(stagingCwd, finalCwd);
      currentCwd = finalCwd;
      protectFlowBuildArtifactDirectory(finalCwd, executableFiles);
      promotedArtifact = {
        ...rebaseFlowArtifact(stagedArtifact, stagingCwd, finalCwd),
        integrityVersion: 2,
        executableFiles,
        integrityHash,
      };
      return promotedArtifact;
    },
    retain() {
      if (currentCwd !== finalCwd) {
        throw new Error("Cannot retain an unpromoted Flowdown build artifact.");
      }
      retained = true;
    },
    discard() {
      if (retained) {
        return;
      }
      for (const acceptanceCwd of acceptanceCopies) {
        removeFlowBuildArtifactDirectory(acceptanceCwd);
      }
      acceptanceCopies.clear();
      removeFlowBuildArtifactDirectory(currentCwd);
    },
  };
}

/** Verify the server-computed seal stored with an accepted artifact record. */
export function assertFlowBuildArtifactIntegrity(artifact: FlowArtifactSpec): void {
  const cwd = artifact.cwd?.trim();
  if (!cwd || !isImmutableFlowBuildArtifactDirectory(cwd)) {
    return;
  }
  if (!artifact.integrityHash?.trim()) {
    throw new Error("Flowdown accepted artifact is missing its integrity seal; recompile the flow.");
  }
  const version: FlowBuildArtifactIntegrityVersion = artifact.integrityVersion === 2 ? 2 : 1;
  const actual = computeFlowBuildArtifactHash(cwd, {
    version,
    executableFiles: version === 2 ? artifact.executableFiles : undefined,
  });
  if (actual !== artifact.integrityHash) {
    throw new Error("Flowdown accepted artifact bytes changed after acceptance; recompile the flow.");
  }
}

/** Compute the stable content seal used by accepted build records and backups. */
export function computeFlowBuildArtifactHash(directory: string, options: FlowBuildArtifactHashOptions = {}): string {
  const root = nodePath.resolve(directory);
  if (!nodeFs.existsSync(root) || !nodeFs.statSync(root).isDirectory()) {
    throw new Error(`Flowdown accepted artifact directory is unavailable: ${root}`);
  }
  const version = options.version ?? 2;
  const executableFiles =
    version === 2
      ? normaliseExecutableFiles(options.executableFiles ?? listFlowBuildArtifactExecutableFiles(root), root)
      : [];
  const executable = new Set(executableFiles);
  const unseenExecutable = new Set(executableFiles);
  const hash = createHash("sha256");
  if (version === 2) {
    hash.update("flowdown-artifact-integrity:v2\0");
  }
  const walk = (current: string): void => {
    const entries = nodeFs
      .readdirSync(current, { withFileTypes: true })
      .toSorted((left, right) =>
        version === 2 ? compareArtifactPath(left.name, right.name) : left.name.localeCompare(right.name),
      );
    for (const entry of entries) {
      const path = nodePath.join(current, entry.name);
      const relative = nodePath.relative(root, path).split(nodePath.sep).join("/");
      if (entry.isSymbolicLink()) {
        throw new Error(`Flowdown accepted artifact contains a symbolic link: ${relative}`);
      }
      if (entry.isDirectory()) {
        hash.update(`d\0${relative}\0`);
        walk(path);
        continue;
      }
      if (!entry.isFile()) {
        continue;
      }
      if (version === 2) {
        const executableMarker = executable.has(relative) ? "x" : "-";
        unseenExecutable.delete(relative);
        hash.update(`f\0${relative}\0${executableMarker}\0`);
      } else {
        hash.update(`f\0${relative}\0`);
      }
      hash.update(nodeFs.readFileSync(path));
      hash.update("\0");
    }
  };
  walk(root);
  if (unseenExecutable.size > 0) {
    throw new Error(
      `Flowdown accepted artifact executable metadata names missing files: ${Array.from(unseenExecutable).join(", ")}`,
    );
  }
  return hash.digest("hex");
}

/** Capture executable intent once, before transport filesystems can discard it. */
export function listFlowBuildArtifactExecutableFiles(directory: string): string[] {
  const root = nodePath.resolve(directory);
  const executable: string[] = [];
  const walk = (current: string): void => {
    const entries = nodeFs
      .readdirSync(current, { withFileTypes: true })
      .toSorted((left, right) => compareArtifactPath(left.name, right.name));
    for (const entry of entries) {
      const path = nodePath.join(current, entry.name);
      const relative = nodePath.relative(root, path).split(nodePath.sep).join("/");
      if (entry.isSymbolicLink()) {
        throw new Error(`Flowdown accepted artifact contains a symbolic link: ${relative}`);
      }
      if (entry.isDirectory()) {
        walk(path);
      } else if (entry.isFile() && (nodeFs.statSync(path).mode & 0o111) !== 0) {
        executable.push(relative);
      }
    }
  };
  walk(root);
  return executable.toSorted(compareArtifactPath);
}

/** Remove a staged or promoted tree, including read-only accepted snapshots. */
export function removeFlowBuildArtifactDirectory(directory: string): void {
  if (!nodeFs.existsSync(directory)) {
    return;
  }
  makeFlowBuildArtifactTreeWritable(directory);
  nodeFs.rmSync(directory, { recursive: true, force: true });
}

export function isImmutableFlowBuildArtifactDirectory(value: string | undefined): boolean {
  if (!value?.trim()) {
    return false;
  }
  // The root is derived from the state dir; `value` is a PERSISTED build cwd,
  // which may reach the same tree by another route (a symlink). Compared raw,
  // such a build stops reading as immutable, the read-only workspace guard
  // comes off, and the run falls back to mutating its own source tree. The
  // first segment must come from the SAME call as the containment answer.
  const relative = relativeWithin(flowBuildArtifactRoot(), value);
  return Boolean(relative && relative.split(nodePath.sep)[0]?.startsWith("flow_build_"));
}

function shouldCopyCandidatePath(sourceRoot: string, source: string): boolean {
  // path-comparison-allow: the root this walk was started from against a path
  // the same walk just built onto it -- one string, one call, never a second
  // route to the same tree.
  if (nodePath.resolve(source) === nodePath.resolve(sourceRoot)) {
    return true;
  }
  const basename = nodePath.basename(source);
  if (basename === "build-info.json" || basename === "compile-state.json") {
    return false;
  }
  if (/^\.bindings\.patch-[a-f0-9-]+\.json$/i.test(basename)) {
    return false;
  }
  return true;
}

export function rebaseFlowArtifact(artifact: FlowArtifactSpec, sourceCwd: string, targetCwd: string): FlowArtifactSpec {
  return {
    ...artifact,
    command: rebasePathInsideDirectory(artifact.command, sourceCwd, targetCwd),
    args: artifact.args?.map((arg) => rebasePathInsideDirectory(arg, sourceCwd, targetCwd)),
    cwd: targetCwd,
    acceptanceConfigPath: artifact.acceptanceConfigPath
      ? rebasePathInsideDirectory(artifact.acceptanceConfigPath, sourceCwd, targetCwd)
      : undefined,
  };
}

function rebasePathInsideDirectory(value: string, sourceCwd: string, targetCwd: string): string {
  if (!nodePath.isAbsolute(value)) {
    return value;
  }
  const resolved = nodePath.resolve(value);
  const relative = nodePath.relative(sourceCwd, resolved);
  // path-comparison-allow: `sourceCwd` against a path from the SAME build
  // record, rebased together by `rebaseFlowArtifact`; one record, one spelling.
  if (
    relative === "" ||
    // path-comparison-allow: one build record, one spelling (see above).
    relative === ".." ||
    // path-comparison-allow: one build record, one spelling (see above).
    relative.startsWith(`..${nodePath.sep}`) ||
    nodePath.isAbsolute(relative)
  ) {
    return value;
  }
  return nodePath.join(targetCwd, relative);
}

/**
 * WHERE A CANDIDATE MAY LIVE.
 *
 * This guard used to walk every component of `artifact.cwd` from the
 * filesystem root and refuse the build if any of them was a symlink. That
 * refuses every build on an install whose home or state dir is reached through
 * a symlink, on flows whose files never moved.
 *
 * The ruled answer: a path is acceptable when its REALPATH is inside the
 * Workspace's realpath, whichever route either side takes. A link on the home
 * or config-home component is a naming detail, never a refusal. A
 * symlink that ESCAPES the Workspace is still an escape and still refused --
 * which is what the component walk was really there for, and what the
 * containment check below actually measures.
 *
 * The comparison goes through the canon API (`canon/paths.ts`), which is the
 * one owner of "are these two routes to the same tree": lexical first, then
 * realpath. The candidate's own subtree keeps its
 * strict rule -- `inspectCandidateTree` refuses any symlink INSIDE the artifact,
 * before and after staging, so a link swapped in mid-copy is still caught.
 */
function assertSafeCandidateDirectory(sourceCwd: string, fallbackCwd: string, workspaceRoot?: string): void {
  const allowedRoot = nodePath.resolve(fallbackCwd);
  if (!isSamePath(allowedRoot, sourceCwd)) {
    throw new Error(`Flowdown artifact.cwd must equal the flow artifact directory: ${allowedRoot}`);
  }
  const forbidden = [
    nodePath.parse(sourceCwd).root,
    nodePath.resolve(resolveRequiredHomeDir(process.env, nodeOs.homedir)),
    nodePath.resolve(flowBuildArtifactRoot()),
  ];
  if (forbidden.some((root) => isSamePath(root, sourceCwd))) {
    throw new Error(`Flowdown artifact.cwd is too broad to snapshot safely: ${sourceCwd}`);
  }
  assertCandidateWithinKnownRoot(sourceCwd, workspaceRoot);
}

/**
 * The escape rule. A candidate must resolve inside the Workspace the caller
 * named, or inside the build store this module owns (a patch or an instantiate
 * stages a previously promoted artifact, which lives there rather than in the
 * Workspace). Both sides are compared through the canon API, so the answer is
 * about where the paths POINT, not how they are written.
 */
function assertCandidateWithinKnownRoot(sourceCwd: string, workspaceRoot: string | undefined): void {
  if (!workspaceRoot?.trim()) {
    return;
  }
  // Both sides are canonicalised FIRST, then compared lexically. The canon
  // API's own realpath step is a last resort that only runs when the lexical
  // comparison has already failed, which is right for "are these two routes to
  // one tree" and wrong for "did this input escape": a link sitting inside the
  // Workspace and pointing out of it is lexically inside, and the question
  // would never reach the filesystem. Resolving both ends first asks the only
  // question that matters -- where does this actually land -- and takes the
  // spelling out of it on the way.
  const candidate = resolvePathViaExistingAncestorSync(sourceCwd);
  if (
    isWithin(resolvePathViaExistingAncestorSync(workspaceRoot), candidate, { realpath: false }) ||
    isWithin(resolvePathViaExistingAncestorSync(flowBuildArtifactRoot()), candidate, { realpath: false })
  ) {
    return;
  }
  throw new Error(
    `Flowdown artifact.cwd resolves outside its Workspace and the flow build store: ${sourceCwd} ` +
      `(Workspace: ${nodePath.resolve(workspaceRoot)})`,
  );
}

function validateArtifactPaths(artifact: FlowArtifactSpec, sourceCwd: string): void {
  if (artifact.acceptanceConfigPath) {
    const configPath = nodePath.isAbsolute(artifact.acceptanceConfigPath)
      ? nodePath.resolve(artifact.acceptanceConfigPath)
      : nodePath.resolve(sourceCwd, artifact.acceptanceConfigPath);
    if (!isPathInsideOrEqual(sourceCwd, configPath)) {
      throw new Error(`Flowdown acceptance config escapes artifact.cwd: ${artifact.acceptanceConfigPath}`);
    }
  }

  for (const arg of artifact.args ?? []) {
    const candidate = pathLikeArgument(arg);
    if (!candidate) {
      continue;
    }
    const resolved = nodePath.isAbsolute(candidate)
      ? nodePath.resolve(candidate)
      : nodePath.resolve(sourceCwd, candidate);
    if (!isPathInsideOrEqual(sourceCwd, resolved)) {
      throw new Error(`Flowdown executable argument escapes artifact.cwd: ${arg}`);
    }
  }

  const command = artifact.command.trim();
  const commandIsAbsolute = nodePath.isAbsolute(command);
  const commandIsPathLike = commandIsAbsolute || isPathLikeValue(command);
  const commandInsideArtifact =
    commandIsPathLike &&
    isPathInsideOrEqual(
      sourceCwd,
      commandIsAbsolute ? nodePath.resolve(command) : nodePath.resolve(sourceCwd, command),
    );
  const trustedNodeCommand = commandIsAbsolute
    ? isSamePath(command, process.execPath)
    : ["node", "node.exe"].includes(command.toLowerCase());
  if (!commandInsideArtifact && !trustedNodeCommand) {
    throw new Error(`Flowdown artifact command escapes artifact.cwd: ${artifact.command}`);
  }
}

function inspectCandidateTree(sourceCwd: string): void {
  const maxFiles = 4_096;
  const maxBytes = 64 * 1024 * 1024;
  let files = 0;
  let bytes = 0;
  const walk = (directory: string): void => {
    for (const entry of nodeFs.readdirSync(directory, { withFileTypes: true })) {
      const path = nodePath.join(directory, entry.name);
      if (!shouldCopyCandidatePath(sourceCwd, path)) {
        continue;
      }
      if (entry.isSymbolicLink()) {
        throw new Error(`Flowdown artifact snapshots do not allow symbolic links: ${path}`);
      }
      if (entry.isDirectory()) {
        walk(path);
        continue;
      }
      if (!entry.isFile()) {
        continue;
      }
      files += 1;
      bytes += nodeFs.statSync(path).size;
      if (files > maxFiles || bytes > maxBytes) {
        throw new Error(
          `Flowdown artifact directory is too large to snapshot safely (${files} files, ${bytes} bytes).`,
        );
      }
    }
  };
  walk(sourceCwd);
}

export function protectFlowBuildArtifactDirectory(directory: string, executableFiles?: readonly string[]): void {
  const root = nodePath.resolve(directory);
  const executable = new Set(
    executableFiles === undefined
      ? listFlowBuildArtifactExecutableFiles(root)
      : normaliseExecutableFiles(executableFiles, root),
  );
  const unseenExecutable = new Set(executable);
  const walk = (current: string): void => {
    for (const entry of nodeFs.readdirSync(current, { withFileTypes: true })) {
      const path = nodePath.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(path);
        chmodBestEffort(path, 0o555);
      } else if (entry.isFile()) {
        const relative = nodePath.relative(root, path).split(nodePath.sep).join("/");
        const shouldExecute = executable.has(relative);
        unseenExecutable.delete(relative);
        chmodBestEffort(path, shouldExecute ? 0o555 : 0o444);
      }
    }
  };
  walk(directory);
  if (unseenExecutable.size > 0) {
    throw new Error(
      `Flowdown accepted artifact executable metadata names missing files: ${Array.from(unseenExecutable).join(", ")}`,
    );
  }
  chmodBestEffort(directory, 0o555);
}

/** Restore owner-write permissions when an immutable snapshot becomes an editable copy. */
export function makeFlowBuildArtifactTreeWritable(directory: string, executableFiles?: readonly string[]): void {
  const root = nodePath.resolve(directory);
  const executable = executableFiles === undefined ? null : new Set(normaliseExecutableFiles(executableFiles, root));
  const walk = (current: string): void => {
    chmodBestEffort(current, 0o755);
    for (const entry of nodeFs.readdirSync(current, { withFileTypes: true })) {
      const path = nodePath.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(path);
      } else if (entry.isFile()) {
        const relative = nodePath.relative(root, path).split(nodePath.sep).join("/");
        const shouldExecute = executable?.has(relative) ?? (nodeFs.statSync(path).mode & 0o111) !== 0;
        chmodBestEffort(path, shouldExecute ? 0o755 : 0o644);
      }
    }
  };
  walk(directory);
}

function normaliseExecutableFiles(value: unknown, rootDirectory: string): string[] {
  if (!Array.isArray(value)) {
    throw new Error("Flowdown version 2 artifact integrity requires executableFiles metadata.");
  }
  const root = nodePath.resolve(rootDirectory);
  const seen = new Set<string>();
  const files: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string" || !entry || entry !== entry.trim() || entry.includes("\\")) {
      throw new Error("Flowdown artifact executableFiles must contain canonical POSIX relative paths.");
    }
    const segments = entry.split("/");
    if (
      nodePath.posix.isAbsolute(entry) ||
      segments.some((segment) => !segment || segment === "." || segment === "..")
    ) {
      throw new Error(`Flowdown artifact executable path is invalid: ${entry}`);
    }
    const resolved = nodePath.resolve(root, ...segments);
    if (!isPathInsideOrEqual(root, resolved)) {
      throw new Error(`Flowdown artifact executable path escapes its snapshot: ${entry}`);
    }
    if (seen.has(entry)) {
      throw new Error(`Flowdown artifact executable path is duplicated: ${entry}`);
    }
    seen.add(entry);
    files.push(entry);
  }
  return files.toSorted(compareArtifactPath);
}

function pathLikeArgument(value: string): string | null {
  let candidate = value.trim();
  if (!candidate) {
    return null;
  }
  if (candidate.startsWith("-")) {
    const separator = candidate.indexOf("=");
    if (separator < 0) {
      return null;
    }
    candidate = candidate.slice(separator + 1);
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//iu.test(candidate)) {
    return null;
  }
  return nodePath.isAbsolute(candidate) || isPathLikeValue(candidate) ? candidate : null;
}

function isPathLikeValue(value: string): boolean {
  return (
    value.startsWith(".") || value.includes("/") || value.includes("\\") || /\.(?:mjs|cjs|js|ts|py|sh)$/iu.test(value)
  );
}

function compareArtifactPath(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function chmodBestEffort(path: string, mode: number): void {
  try {
    nodeFs.chmodSync(path, mode);
  } catch {
    // The integrity seal remains authoritative on filesystems without chmod.
  }
}

function isPathInsideOrEqual(parent: string, child: string): boolean {
  // path-comparison-allow: both sides come from one artifact record (its cwd
  // and a path built onto that cwd in the same call), never two routes.
  const relative = nodePath.relative(nodePath.resolve(parent), nodePath.resolve(child));
  return (
    relative === "" ||
    // path-comparison-allow: one artifact record, one spelling (see above).
    (relative !== ".." &&
      // path-comparison-allow: one artifact record, one spelling (see above).
      !relative.startsWith(`..${nodePath.sep}`) &&
      !nodePath.isAbsolute(relative))
  );
}
