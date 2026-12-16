import { createHash } from "node:crypto";
import { lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import * as path from "node:path";
import {
  admitLegacyInboxContent,
  LEGACY_INBOX_FINDING_CODE,
  legacyInboxFinding,
} from "../knowledge/memory-space-legacy-inbox.js";
import { hasRootOrAncestorLink } from "../knowledge/memory-space-safe-path.js";
import {
  listMemorySystems,
  readSettingsForSleep,
  resolveNestedMemorySystemRoots,
  type MemorySystemRow,
} from "../knowledge/memory-systems.js";
import type { WorkspaceRef } from "../orchestration/types.js";
import { createWorkspaceDirectory } from "../workspaces/files.js";
import {
  MemorySpacePermanentFaultError,
  type MemorySpaceBaselineExpectedIdentity,
  type MemorySpaceBaselineMaintenanceResult,
} from "./provider.js";

type BaselineLayout = "modern" | "legacy-wrapped" | "legacy-root";
type DirectoryState = "directory" | "missing";

type BaselinePlan = {
  layout: BaselineLayout;
  paths: {
    system: string;
    inbox: string;
    library: string;
  };
  directories: string[];
};

type BaselineIdentity = MemorySpaceBaselineMaintenanceResult["identity"];

const MEMORY_SPACE_BASELINE_IMPLEMENTATION_VERSION = 1;

const MODERN_PLAN: BaselinePlan = {
  layout: "modern",
  paths: {
    system: "system",
    inbox: "memory/inbox",
    library: "memory/library",
  },
  directories: ["system", "memory", "memory/inbox", "memory/library"],
};

const LEGACY_WRAPPED_PLAN: BaselinePlan = {
  layout: "legacy-wrapped",
  paths: {
    system: "system",
    inbox: "engram/inbox",
    library: "engram/library",
  },
  directories: ["system", "engram/inbox", "engram/library"],
};

const LEGACY_ROOT_PLAN: BaselinePlan = {
  layout: "legacy-root",
  paths: {
    system: "system",
    inbox: "inbox",
    library: "library",
  },
  directories: ["system", "inbox", "library"],
};

export const MEMORY_SPACE_BASELINE_LOCK_PATHS = [
  "system",
  "memory",
  "memory/inbox",
  "memory/library",
  "engram",
  "engram/inbox",
  "engram/library",
  "inbox",
  "library",
] as const;

class BaselineDeferredSignal extends Error {
  constructor(
    readonly code: string,
    reason: string,
  ) {
    super(reason);
    this.name = "BaselineDeferredSignal";
  }
}

function pathIsWithin(rootValue: string, targetValue: string): boolean {
  const root = path.resolve(rootValue);
  const target = path.resolve(targetValue);
  const relative = path.relative(root, target);
  return relative === "" || (!path.isAbsolute(relative) && !relative.startsWith(`..${path.sep}`) && relative !== "..");
}

export function canonicalMemorySpaceRoot(systemRoot: string, workspacePath?: string | null): string {
  if (hasRootOrAncestorLink(systemRoot, workspacePath)) {
    throw new Error("memory_space_root_link");
  }
  const resolved = realpathSync.native(systemRoot);
  if (!statSync(resolved).isDirectory()) {
    throw new Error("memory_space_root_not_directory");
  }
  return resolved;
}

export function memorySpaceRootFingerprint(systemRoot: string, workspacePath?: string | null): string {
  const canonical = canonicalMemorySpaceRoot(systemRoot, workspacePath);
  const stat = statSync(canonical, { bigint: true });
  return createHash("sha256")
    .update(
      JSON.stringify({
        canonicalRoot: process.platform === "win32" ? canonical.toLowerCase() : canonical,
        device: stat.dev.toString(),
        inode: stat.ino.toString(),
        birthtimeNs: stat.birthtimeNs.toString(),
      }),
    )
    .digest("hex");
}

function permanentFault(params: { category: string; code: string; reason: string; remediation: string }): never {
  throw new MemorySpacePermanentFaultError(params);
}

function normaliseRelativePath(value: string): string {
  const normalised = value.replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
  return process.platform === "win32" ? normalised.toLowerCase() : normalised;
}

function targetIsAtOrBelow(targetPath: string, boundaryPath: string): boolean {
  const target = normaliseRelativePath(targetPath);
  const boundary = normaliseRelativePath(boundaryPath);
  return target === boundary || target.startsWith(`${boundary}/`);
}

function inspectDirectoryPath(row: MemorySystemRow, relativePath: string): DirectoryState {
  const lexicalRoot = path.resolve(row.system_root);
  const segments = relativePath.replaceAll("\\", "/").split("/").filter(Boolean);
  const lexicalTarget = path.resolve(lexicalRoot, ...segments);
  if (!pathIsWithin(lexicalRoot, lexicalTarget)) {
    return permanentFault({
      category: "configuration",
      code: "memory_space_baseline_path_outside_root",
      reason: `Memory Space ${row.slug} has a baseline path outside its registered root.`,
      remediation: "Repair or re-register the Memory Space root, then re-enable Sleep.",
    });
  }

  let current = lexicalRoot;
  for (const segment of segments) {
    current = path.join(current, segment);
    let stat: ReturnType<typeof lstatSync>;
    try {
      stat = lstatSync(current);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        return "missing";
      }
      if (code === "ENOTDIR") {
        return permanentFault({
          category: "target_access",
          code: "memory_space_baseline_path_unsafe",
          reason: `Memory Space ${row.slug} has a non-directory component at \`${relativePath}\`.`,
          remediation:
            "Remove or relocate the conflicting entry, restore an ordinary directory path and re-enable Sleep.",
        });
      }
      return permanentFault({
        category: "target_access",
        code: "memory_space_baseline_path_unreadable",
        reason: `Memory Space ${row.slug} has an unreadable baseline path at \`${relativePath}\`.`,
        remediation: "Restore access to the path, then re-enable Sleep.",
      });
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      return permanentFault({
        category: "target_access",
        code: "memory_space_baseline_path_unsafe",
        reason: `Memory Space ${row.slug} has a linked or non-directory entry at \`${relativePath}\`.`,
        remediation:
          "Replace the conflicting entry with an ordinary directory inside the Memory Space, then re-enable Sleep.",
      });
    }
  }

  try {
    const physicalRoot = canonicalMemorySpaceRoot(lexicalRoot, row.workspace_path);
    const physicalTarget = realpathSync.native(lexicalTarget);
    if (!statSync(physicalTarget).isDirectory() || !pathIsWithin(physicalRoot, physicalTarget)) {
      return permanentFault({
        category: "target_access",
        code: "memory_space_baseline_path_unsafe",
        reason: `Memory Space ${row.slug} has an unsafe baseline path at \`${relativePath}\`.`,
        remediation: "Restore an ordinary contained directory at that path, then re-enable Sleep.",
      });
    }
  } catch (error) {
    if (error instanceof MemorySpacePermanentFaultError) {
      throw error;
    }
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      return "missing";
    }
    return permanentFault({
      category: "target_access",
      code: "memory_space_baseline_path_unreadable",
      reason: `Memory Space ${row.slug} has an unreadable baseline path at \`${relativePath}\`.`,
      remediation: "Restore access to the path, then re-enable Sleep.",
    });
  }
  return "directory";
}

/**
 * A bare directory is not evidence of a layout. Only a route that actually
 * holds something distinguishes the Space's real shape from a stray directory
 * left by an earlier scan, an aborted migration or a baseline repair that ran
 * while the row was flagged the other way.
 *
 * Reads through `lstat` so a symlinked route never counts and never gets
 * traversed; the ordinary baseline checks still fault on it moments later.
 */
function routeHoldsContent(row: MemorySystemRow, relativePath: string): boolean {
  const segments = relativePath.replaceAll("\\", "/").split("/").filter(Boolean);
  const target = path.resolve(row.system_root, ...segments);
  try {
    if (!lstatSync(target).isDirectory()) {
      return false;
    }
    return readdirSync(target).length > 0;
  } catch {
    return false;
  }
}

type BaselineCandidate = { plan: BaselinePlan; holdsContent: boolean };

/**
 * A route counts as established when its inbox exists. Its inbox OR its library
 * holding content is what makes it the Space's real layout: a Space that has
 * been consolidating carries its history in the library while the inbox sits
 * empty between runs, so inbox contents alone would flip the chosen layout
 * every time a sleep pass drained it.
 */
function establishedCandidate(row: MemorySystemRow, plan: BaselinePlan): BaselineCandidate | null {
  if (inspectDirectoryPath(row, plan.paths.inbox) !== "directory") {
    return null;
  }
  return {
    plan,
    holdsContent: routeHoldsContent(row, plan.paths.inbox) || routeHoldsContent(row, plan.paths.library),
  };
}

function resolveBaselinePlan(row: MemorySystemRow): BaselinePlan {
  if (!row.is_legacy_engram) {
    return MODERN_PLAN;
  }

  const modern = establishedCandidate(row, MODERN_PLAN);
  const wrapped = establishedCandidate(row, LEGACY_WRAPPED_PLAN);
  const root = establishedCandidate(row, LEGACY_ROOT_PLAN);
  if (modern?.holdsContent) {
    return permanentFault({
      category: "configuration",
      code: "memory_space_baseline_layout_ambiguous",
      reason: `Legacy Memory Space ${row.slug} also holds content on a modern \`memory/inbox\` route.`,
      remediation: "Merge the mixed layouts into one established legacy inbox, then re-enable Sleep.",
    });
  }

  const established = [...(wrapped ? [wrapped] : []), ...(root ? [root] : [])];
  if (established.length === 0) {
    return permanentFault({
      category: "configuration",
      code: "memory_space_baseline_layout_missing",
      reason: `Legacy Memory Space ${row.slug} has no established \`engram/inbox\` or root \`inbox\` route.`,
      remediation: "Restore the Space's real legacy inbox or migrate it explicitly, then re-enable Sleep.",
    });
  }

  const populated = established.filter((candidate) => candidate.holdsContent);
  if (populated.length > 1) {
    return permanentFault({
      category: "configuration",
      code: "memory_space_baseline_layout_ambiguous",
      reason: `Legacy Memory Space ${row.slug} holds content on both \`engram/inbox\` and root \`inbox\` routes.`,
      remediation: "Merge the two legacy layouts into one established inbox, then re-enable Sleep.",
    });
  }
  // With nothing to weigh, the wrapped route wins by declaration order so the
  // choice stays stable across checks rather than alternating between empties.
  return (populated[0] ?? established[0]).plan;
}

function baselineIdentity(row: MemorySystemRow): BaselineIdentity {
  return {
    id: row.memory_id,
    bindingVersion: row.binding_version,
    rootFingerprint: memorySpaceRootFingerprint(row.system_root, row.workspace_path),
  };
}

function assertExpectedIdentityMatches(
  row: MemorySystemRow,
  current: BaselineIdentity,
  expected: MemorySpaceBaselineExpectedIdentity | undefined,
): void {
  if (!expected) {
    return;
  }
  if (
    expected.id === current.id &&
    expected.bindingVersion === current.bindingVersion &&
    (expected.rootFingerprint === undefined || expected.rootFingerprint === current.rootFingerprint)
  ) {
    return;
  }
  throw new BaselineDeferredSignal(
    "memory_space_baseline_target_changed",
    `Memory Space ${row.slug} no longer matches the identity expected by the gateway.`,
  );
}

function comparablePath(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function assertIdentityUnchanged(row: MemorySystemRow, expected: BaselineIdentity): void {
  const current = listMemorySystems().find((candidate) => candidate.memory_id === expected.id);
  if (
    !current ||
    current.memory_id !== expected.id ||
    current.binding_version !== expected.bindingVersion ||
    comparablePath(current.system_root) !== comparablePath(row.system_root) ||
    comparablePath(current.workspace_path) !== comparablePath(row.workspace_path)
  ) {
    throw new BaselineDeferredSignal(
      "memory_space_baseline_target_changed",
      `Memory Space ${row.slug} changed registration while its baseline was being checked.`,
    );
  }
  let currentFingerprint: string;
  try {
    currentFingerprint = memorySpaceRootFingerprint(current.system_root, current.workspace_path);
  } catch {
    throw new BaselineDeferredSignal(
      "memory_space_baseline_target_changed",
      `Memory Space ${row.slug} changed its physical root while its baseline was being checked.`,
    );
  }
  if (currentFingerprint !== expected.rootFingerprint) {
    throw new BaselineDeferredSignal(
      "memory_space_baseline_target_changed",
      `Memory Space ${row.slug} changed its physical root while its baseline was being checked.`,
    );
  }
}

function assertNoNestedTargetConflicts(row: MemorySystemRow, plan: BaselinePlan): void {
  let nestedRoots: string[];
  try {
    nestedRoots = resolveNestedMemorySystemRoots(row);
  } catch (error) {
    const code = error instanceof Error ? error.message.split(":", 1)[0] : "";
    if (code === "memory_system_physical_root_ambiguous") {
      return permanentFault({
        category: "configuration",
        code: "memory_space_baseline_nested_space_ambiguous",
        reason: `Memory Space ${row.slug} shares its physical root with another registered Space.`,
        remediation: "Repair the duplicate Memory Space registration, then re-enable Sleep.",
      });
    }
    throw error;
  }
  for (const target of plan.directories) {
    const nested = nestedRoots.find((root) => targetIsAtOrBelow(target, root));
    if (!nested) {
      continue;
    }
    return permanentFault({
      category: "configuration",
      code: "memory_space_baseline_nested_space_conflict",
      reason: `Memory Space ${row.slug} has a nested Space occupying baseline path \`${target}\`.`,
      remediation: "Repair the nested Space registration or relocate it, then re-enable Sleep.",
    });
  }
}

function assertNoMountedTargetConflicts(row: MemorySystemRow): void {
  const settings = readSettingsForSleep(row.system_root, row.workspace_path);
  for (const zone of settings.zones ?? []) {
    if (!zone.mount) {
      continue;
    }
    for (const target of ["inbox", "library"]) {
      if (!targetIsAtOrBelow(target, zone.path)) {
        continue;
      }
      return permanentFault({
        category: "configuration",
        code: "memory_space_baseline_mounted_path_conflict",
        reason: `Memory Space ${row.slug} has mounted zone \`${zone.path}\` occupying its ${target} route.`,
        remediation: "Move the mount to a separate zone or restore the standard local route, then re-enable Sleep.",
      });
    }
  }
}

function isTargetRace(error: unknown): boolean {
  const message = error instanceof Error ? error.message : "";
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return (
    message === "workspace_directory_parent_changed" ||
    message === "workspace_path_exists" ||
    message === "invalid_workspace_path" ||
    code === "ENOENT" ||
    code === "ENOTDIR" ||
    code === "EEXIST"
  );
}

function deferredResult(params: {
  identity: BaselineIdentity;
  plan: BaselinePlan | null;
  createdDirectories: string[];
  signal: BaselineDeferredSignal;
}): MemorySpaceBaselineMaintenanceResult {
  return {
    version: MEMORY_SPACE_BASELINE_IMPLEMENTATION_VERSION,
    status: "deferred",
    identity: params.identity,
    layout: params.plan?.layout ?? null,
    paths: params.plan ? { ...params.plan.paths } : null,
    createdDirectories: [...params.createdDirectories],
    code: params.signal.code,
    reason: params.signal.message,
  };
}

/**
 * A modern Space's old inbox routes feed its active inbox (old tracker #900):
 * notes an unfinished modernisation or an agent's former Engram left there are
 * copied in, originals kept, and whatever cannot be admitted comes back as a
 * finding. A finding never stops Sleep: the Space itself is healthy, and the
 * finding clears on the first check that finds nothing left. Any error is a
 * finding too, never a fault, because the Space's own layout is intact.
 */
function admitLegacyInbox(row: MemorySystemRow): {
  admitted: number;
  finding: { code: string; reason: string } | null;
} {
  try {
    const report = admitLegacyInboxContent(row, listMemorySystems());
    return { admitted: report.admitted.length, finding: legacyInboxFinding(row, report) };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      admitted: 0,
      finding: {
        code: LEGACY_INBOX_FINDING_CODE,
        reason:
          `Memory Space ${JSON.stringify(row.slug)} has files in an old inbox folder that could not be copied into its inbox (${detail}). ` +
          "Check that its memory/inbox and system folders are ordinary, writable folders; this clears by itself once they are.",
      },
    };
  }
}

export async function maintainMemorySpaceBaseline(
  row: MemorySystemRow,
  expectedIdentity?: MemorySpaceBaselineExpectedIdentity,
): Promise<MemorySpaceBaselineMaintenanceResult> {
  const identity = baselineIdentity(row);
  const createdDirectories: string[] = [];
  let plan: BaselinePlan | null = null;

  try {
    assertExpectedIdentityMatches(row, identity, expectedIdentity);
    assertIdentityUnchanged(row, identity);
    plan = resolveBaselinePlan(row);

    const initialStates = new Map<string, DirectoryState>();
    for (const directory of plan.directories) {
      initialStates.set(directory, inspectDirectoryPath(row, directory));
    }
    assertNoMountedTargetConflicts(row);
    assertNoNestedTargetConflicts(row, plan);

    const ref: WorkspaceRef = { provider: "local", uri: row.system_root };
    for (const directory of plan.directories) {
      if (initialStates.get(directory) === "directory") {
        continue;
      }
      if (inspectDirectoryPath(row, directory) === "directory") {
        continue;
      }
      try {
        await createWorkspaceDirectory(ref, directory, () => assertIdentityUnchanged(row, identity));
        createdDirectories.push(directory);
      } catch (error) {
        if (error instanceof MemorySpacePermanentFaultError) {
          throw error;
        }
        if (error instanceof BaselineDeferredSignal) {
          throw error;
        }
        assertIdentityUnchanged(row, identity);
        if (inspectDirectoryPath(row, directory) === "directory") {
          continue;
        }
        if (isTargetRace(error)) {
          throw new BaselineDeferredSignal(
            "memory_space_baseline_directory_race",
            `Memory Space ${row.slug} changed \`${directory}\` while its baseline was being repaired.`,
          );
        }
        return permanentFault({
          category: "target_access",
          code: "memory_space_baseline_directory_create_failed",
          reason: `Memory Space ${row.slug} could not safely create \`${directory}\`.`,
          remediation: "Restore write access to the Memory Space root, then re-enable Sleep.",
        });
      }
    }

    for (const directory of plan.directories) {
      if (inspectDirectoryPath(row, directory) === "missing") {
        throw new BaselineDeferredSignal(
          "memory_space_baseline_directory_race",
          `Memory Space ${row.slug} changed \`${directory}\` while its baseline was being verified.`,
        );
      }
    }
    const legacy = plan.layout === "modern" ? admitLegacyInbox(row) : { admitted: 0, finding: null };
    assertIdentityUnchanged(row, identity);

    return {
      version: MEMORY_SPACE_BASELINE_IMPLEMENTATION_VERSION,
      status: createdDirectories.length > 0 || legacy.admitted > 0 ? "repaired" : "healthy",
      identity,
      layout: plan.layout,
      paths: { ...plan.paths },
      createdDirectories,
      code: legacy.finding?.code ?? null,
      reason: legacy.finding?.reason ?? null,
    };
  } catch (error) {
    if (error instanceof BaselineDeferredSignal) {
      return deferredResult({ identity, plan, createdDirectories, signal: error });
    }
    throw error;
  }
}
