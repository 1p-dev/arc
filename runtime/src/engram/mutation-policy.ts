import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { NativeEngramActiveTarget } from "./active-target.js";
import { engramCleanupModeFromPendingKeys } from "./policy.js";
import type { EngramTargetBinding } from "./types.js";

export type EngramMutationRequest =
  | { kind: "write" | "edit" | "delete"; path: unknown }
  | { kind: "create-directory" | "delete-directory"; path: unknown }
  | { kind: "move"; path: unknown; destinationPath: unknown };

type ResolvedPathPolicy = {
  relativeToIndex: string | null;
  zone: EngramTargetBinding["zones"][number] | null;
  contract: "summary" | "recall" | "read" | "write" | "notes" | "legacy-index" | null;
};

function normaliseTargetPath(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new Error("engram_mutation_path_required");
  }
  const value = raw.trim().replaceAll("\\", "/").replace(/^\.\//, "");
  if (
    !value ||
    value.startsWith("/") ||
    /^[A-Za-z]:/.test(value) ||
    value.includes("\0") ||
    value.split("/").some((segment) => !segment || segment === "." || segment === "..")
  ) {
    throw new Error("engram_mutation_path_invalid");
  }
  return value;
}

function indexedRelativePath(binding: EngramTargetBinding, targetPath: string): string | null {
  if (binding.indexedRoot === ".") {
    return targetPath;
  }
  if (!targetPath.startsWith(`${binding.indexedRoot}/`)) {
    return null;
  }
  return targetPath.slice(binding.indexedRoot.length + 1);
}

function targetPathIsExcluded(binding: EngramTargetBinding, targetPath: string): boolean {
  const comparableTarget = process.platform === "win32" ? targetPath.toLowerCase() : targetPath;
  return binding.excludedRoots.some((rootValue) => {
    const comparableRoot = process.platform === "win32" ? rootValue.toLowerCase() : rootValue;
    return comparableTarget === comparableRoot || comparableTarget.startsWith(`${comparableRoot}/`);
  });
}

function resolvePathPolicy(
  binding: EngramTargetBinding,
  rawPath: unknown,
): ResolvedPathPolicy & { targetPath: string } {
  const targetPath = normaliseTargetPath(rawPath);
  if (targetPathIsExcluded(binding, targetPath)) {
    return { targetPath, relativeToIndex: null, zone: null, contract: null };
  }
  if (targetPath === "READ.md") {
    return { targetPath, relativeToIndex: null, zone: null, contract: "read" };
  }
  if (targetPath === "SUMMARY.md") {
    return { targetPath, relativeToIndex: null, zone: null, contract: "summary" };
  }
  if (targetPath === "RECALL.md") {
    return { targetPath, relativeToIndex: null, zone: null, contract: "recall" };
  }
  if (targetPath === "WRITE.md") {
    return { targetPath, relativeToIndex: null, zone: null, contract: "write" };
  }
  if (targetPath === "NOTES.md") {
    return { targetPath, relativeToIndex: null, zone: null, contract: "notes" };
  }
  const legacyIndexes =
    binding.indexedRoot === "." ? ["memory.md", "engram/memory.md"] : [`${binding.indexedRoot}/memory.md`];
  if (binding.layout === "legacy" && legacyIndexes.includes(targetPath)) {
    return { targetPath, relativeToIndex: "memory.md", zone: null, contract: "legacy-index" };
  }

  const relativeToIndex = indexedRelativePath(binding, targetPath);
  if (!relativeToIndex) {
    return { targetPath, relativeToIndex: null, zone: null, contract: null };
  }
  const zone =
    [...binding.zones]
      .filter(
        (candidate) =>
          candidate.path === "*" ||
          relativeToIndex === candidate.path ||
          relativeToIndex.startsWith(`${candidate.path}/`),
      )
      .toSorted(
        (left, right) => (right.path === "*" ? -1 : right.path.length) - (left.path === "*" ? -1 : left.path.length),
      )[0] ?? null;
  return { targetPath, relativeToIndex, zone, contract: null };
}

const INBOX_KEY_PREFIX = "inbox:";
export const ENGRAM_HELD_BACK_DIR = "held-back";

function isHeldBackPath(targetPath: string): boolean {
  return targetPath.split("/")[0]?.toLowerCase() === ENGRAM_HELD_BACK_DIR;
}

function isHeldBackChildDestination(targetPath: string): boolean {
  const segments = targetPath.split("/");
  return segments.length === 2 && segments[0] === ENGRAM_HELD_BACK_DIR && Boolean(segments[1]);
}

/**
 * `held-back/` is only unindexed when Fold indexes a subdirectory below the
 * Space root (e.g. `memory`). In the oldest legacy layout (`indexedRoot === "."`)
 * `held-back/` sits inside the Fold-indexed root, so moving an unsafe note there
 * would still index it.
 */
function canUseUnindexedHeldBack(binding: EngramTargetBinding): boolean {
  return (
    binding.indexedRoot !== "." &&
    binding.indexedRoot.toLowerCase() !== ENGRAM_HELD_BACK_DIR &&
    indexedRelativePath(binding, `${ENGRAM_HELD_BACK_DIR}/x`) === null
  );
}

function admittedInboxItems(target: NativeEngramActiveTarget): Set<string> {
  return new Set(
    target.pendingSnapshot
      .filter((key) => key.startsWith(INBOX_KEY_PREFIX))
      .map((key) => key.slice(INBOX_KEY_PREFIX.length)),
  );
}

function isInboxPath(policy: ResolvedPathPolicy): boolean {
  const firstSegment = policy.relativeToIndex?.split("/")[0]?.toLowerCase();
  return firstSegment === "inbox";
}

function assertAdmittedInboxSource(
  target: NativeEngramActiveTarget,
  policy: ResolvedPathPolicy & { targetPath: string },
): void {
  const rest = policy.relativeToIndex?.startsWith("inbox/") ? policy.relativeToIndex.slice("inbox/".length) : "";
  if (!rest || rest.includes("/") || !admittedInboxItems(target).has(rest)) {
    deny(policy.targetPath);
  }
}

function organizeOncePending(target: NativeEngramActiveTarget, zonePath: string): Set<string> {
  const prefix = `zone:${zonePath}:`;
  return new Set(target.pendingSnapshot.filter((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length)));
}

function isManifestPath(policy: ResolvedPathPolicy): boolean {
  return !!policy.zone && policy.relativeToIndex === `${policy.zone.path}/.organized.json`;
}

function deny(path: string): never {
  throw new Error(`engram_mutation_outside_sleep_policy:${path}`);
}

function cleanupWasAdmitted(target: NativeEngramActiveTarget): boolean {
  return engramCleanupModeFromPendingKeys(target.pendingSnapshot) !== "none";
}

function isRetirableLegacyEngramPath(binding: EngramTargetBinding, targetPath: string): boolean {
  if (binding.layout !== "two-zone" || targetPathIsExcluded(binding, targetPath)) {
    return false;
  }
  const insideIndexedRoot =
    binding.indexedRoot === "." ||
    targetPath === binding.indexedRoot ||
    targetPath.startsWith(`${binding.indexedRoot}/`);
  return !insideIndexedRoot && (targetPath === "engram" || targetPath.startsWith("engram/"));
}

function assertSingleMutation(
  target: NativeEngramActiveTarget,
  kind: "write" | "edit" | "delete",
  rawPath: unknown,
): void {
  const policy = resolvePathPolicy(target.targetBinding, rawPath);
  if (isHeldBackPath(policy.targetPath)) {
    deny(policy.targetPath);
  }
  if (
    kind === "delete" &&
    cleanupWasAdmitted(target) &&
    isRetirableLegacyEngramPath(target.targetBinding, policy.targetPath)
  ) {
    return;
  }
  if (policy.contract) {
    if (kind === "write" || kind === "edit") {
      return;
    }
    if (policy.contract === "legacy-index" && kind === "delete" && cleanupWasAdmitted(target)) {
      return;
    }
    deny(policy.targetPath);
  }
  if (!policy.zone || policy.zone.policy === "untouched") {
    deny(policy.targetPath);
  }
  if (policy.zone.policy === "curated" || policy.zone.policy === "sharded") {
    if (isInboxPath(policy)) {
      assertAdmittedInboxSource(target, policy);
    }
    return;
  }
  if (isManifestPath(policy)) {
    if (kind === "write") {
      return;
    }
    deny(policy.targetPath);
  }
  deny(policy.targetPath);
}

function assertMoveMutation(target: NativeEngramActiveTarget, rawSource: unknown, rawDestination: unknown): void {
  const source = resolvePathPolicy(target.targetBinding, rawSource);
  const destination = resolvePathPolicy(target.targetBinding, rawDestination);
  if (isHeldBackPath(source.targetPath)) {
    deny(source.targetPath);
  }
  if (isHeldBackPath(destination.targetPath)) {
    if (
      !canUseUnindexedHeldBack(target.targetBinding) ||
      !isHeldBackChildDestination(destination.targetPath) ||
      targetPathIsExcluded(target.targetBinding, destination.targetPath) ||
      !isInboxPath(source)
    ) {
      deny(destination.targetPath);
    }
    assertAdmittedInboxSource(target, source);
    return;
  }
  if (source.contract || destination.contract) {
    deny(source.contract ? source.targetPath : destination.targetPath);
  }
  if (!source.zone || !destination.zone) {
    deny(!source.zone ? source.targetPath : destination.targetPath);
  }
  if (isManifestPath(source) || isManifestPath(destination)) {
    deny(isManifestPath(source) ? source.targetPath : destination.targetPath);
  }
  if (source.zone.policy === "untouched" || destination.zone.policy === "untouched") {
    deny(source.zone.policy === "untouched" ? source.targetPath : destination.targetPath);
  }
  if (isInboxPath(destination)) {
    deny(destination.targetPath);
  }
  if (isInboxPath(source)) {
    assertAdmittedInboxSource(target, source);
  }
  const sourceOrganizeOnce = source.zone.policy === "organize-once";
  if (sourceOrganizeOnce) {
    const pending = organizeOncePending(target, source.zone.path);
    if (!source.relativeToIndex || !pending.has(source.relativeToIndex)) {
      deny(source.targetPath);
    }
    if (destination.zone.policy !== "organize-once" || source.zone.path !== destination.zone.path) {
      deny(destination.targetPath);
    }
  }
  if (destination.zone.policy === "organize-once") {
    if (!sourceOrganizeOnce || source.zone.path !== destination.zone.path) {
      deny(destination.targetPath);
    }
  }
}

/**
 * The reserved deposit area for large sources, relative to the indexed root.
 *
 * The base prompt tells Engram to move a large inbox file intact into numbered
 * shards below this route, and the baseline scaffold creates `inbox` and
 * `library` but not this one. Protection is about deletion: nothing may remove
 * a reserved route. Refusing its CREATION as well left the first deposit in any
 * Space with no possible move -- the shard's parent could not be made -- and
 * the run's blocked finish paused every Space's sleep for the cooldown (#768).
 */
const LIBRARY_DEPOSIT_ROUTE = "library/inbox";

function isCreatableReservedRoute(kind: "create-directory" | "delete-directory", policy: ResolvedPathPolicy): boolean {
  return kind === "create-directory" && policy.relativeToIndex === LIBRARY_DEPOSIT_ROUTE;
}

function isProtectedDirectoryRoot(binding: EngramTargetBinding, policy: ResolvedPathPolicy): boolean {
  if (!policy.relativeToIndex) {
    return true;
  }
  if (
    binding.zoneRootsExplicit !== false &&
    policy.zone?.path !== "*" &&
    policy.relativeToIndex === policy.zone?.path
  ) {
    return true;
  }
  return (
    policy.relativeToIndex.toLowerCase() === "inbox" ||
    policy.relativeToIndex === "library" ||
    policy.relativeToIndex === LIBRARY_DEPOSIT_ROUTE
  );
}

function assertDirectoryMutation(
  target: NativeEngramActiveTarget,
  kind: "create-directory" | "delete-directory",
  rawPath: unknown,
): void {
  const policy = resolvePathPolicy(target.targetBinding, rawPath);
  if (isHeldBackPath(policy.targetPath)) {
    if (
      kind === "create-directory" &&
      canUseUnindexedHeldBack(target.targetBinding) &&
      policy.targetPath === ENGRAM_HELD_BACK_DIR &&
      !targetPathIsExcluded(target.targetBinding, policy.targetPath)
    ) {
      return;
    }
    deny(policy.targetPath);
  }
  if (
    kind === "delete-directory" &&
    cleanupWasAdmitted(target) &&
    isRetirableLegacyEngramPath(target.targetBinding, policy.targetPath)
  ) {
    return;
  }
  if (
    policy.contract ||
    !policy.zone ||
    policy.zone.policy === "untouched" ||
    isManifestPath(policy) ||
    (isProtectedDirectoryRoot(target.targetBinding, policy) && !isCreatableReservedRoute(kind, policy))
  ) {
    deny(policy.targetPath);
  }
  if (kind === "create-directory") {
    if (policy.zone.policy === "curated" || policy.zone.policy === "sharded") {
      return;
    }
    deny(policy.targetPath);
  }
  if (policy.zone.policy === "curated" || policy.zone.policy === "sharded" || policy.zone.policy === "organize-once") {
    return;
  }
  deny(policy.targetPath);
}

export function assertEngramMutationAllowed(target: NativeEngramActiveTarget, request: EngramMutationRequest): void {
  if (request.kind === "move") {
    assertMoveMutation(target, request.path, request.destinationPath);
    return;
  }
  if (request.kind === "create-directory" || request.kind === "delete-directory") {
    assertDirectoryMutation(target, request.kind, request.path);
    return;
  }
  assertSingleMutation(target, request.kind, request.path);
}

function pathIsWithin(rootValue: string, targetValue: string): boolean {
  const rel = relative(rootValue, targetValue);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
}

function parseJson(raw: unknown, errorCode: string): unknown {
  if (typeof raw !== "string") {
    throw new Error(errorCode);
  }
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new Error(errorCode);
  }
}

function parseProposedManifest(raw: unknown): unknown[] {
  const parsed = parseJson(raw, "engram_manifest_json_invalid");
  if (!Array.isArray(parsed)) {
    throw new Error("engram_manifest_json_invalid");
  }
  return parsed;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .toSorted()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "undefined";
}

function normaliseManifestPath(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new Error("engram_manifest_entry_invalid");
  }
  const value = raw.trim().replaceAll("\\", "/");
  if (
    !value ||
    value.startsWith("/") ||
    /^[A-Za-z]:/.test(value) ||
    value.includes("\0") ||
    value.split("/").some((segment) => !segment || segment === "." || segment === "..")
  ) {
    throw new Error("engram_manifest_entry_invalid");
  }
  return value;
}

function targetPathForIndexedRelative(binding: EngramTargetBinding, indexedPath: string): string {
  return binding.indexedRoot === "." ? indexedPath : `${binding.indexedRoot}/${indexedPath}`;
}

function assertContainedRegularFile(systemRoot: string, targetPath: string): void {
  const lexicalRoot = resolve(systemRoot);
  const lexicalFile = resolve(lexicalRoot, ...targetPath.split("/"));
  if (!pathIsWithin(lexicalRoot, lexicalFile) || !existsSync(lexicalFile)) {
    throw new Error("engram_manifest_destination_missing");
  }
  try {
    let current = lexicalRoot;
    for (const segment of relative(lexicalRoot, lexicalFile).split(sep).filter(Boolean)) {
      current = resolve(current, segment);
      if (lstatSync(current).isSymbolicLink()) {
        throw new Error("engram_manifest_destination_invalid");
      }
    }
    const physicalRoot = realpathSync(lexicalRoot);
    const physicalFile = realpathSync(lexicalFile);
    if (!pathIsWithin(physicalRoot, physicalFile) || !statSync(physicalFile).isFile()) {
      throw new Error("engram_manifest_destination_invalid");
    }
  } catch (error) {
    if ((error as Error).message === "engram_manifest_destination_invalid") {
      throw error;
    }
    throw new Error("engram_manifest_destination_missing", { cause: error });
  }
}

function appendedManifestEntries(existing: unknown, proposed: unknown[]): unknown[] {
  const prefix = Array.isArray(existing) ? existing : [existing];
  if (proposed.length < prefix.length) {
    throw new Error("engram_manifest_history_removal");
  }
  for (let index = 0; index < prefix.length; index += 1) {
    if (canonicalJson(prefix[index]) !== canonicalJson(proposed[index])) {
      throw new Error("engram_manifest_history_removal");
    }
  }
  return proposed.slice(prefix.length);
}

/** Keep organize-once history append-only. Files may disappear after their
 * first pass, but their manifest entries must still survive later runs. */
export function assertEngramManifestWriteIsMonotonic(
  target: NativeEngramActiveTarget,
  systemRoot: string,
  rawPath: unknown,
  rawContent: unknown,
): void {
  const policy = resolvePathPolicy(target.targetBinding, rawPath);
  if (!isManifestPath(policy)) {
    return;
  }

  const proposed = parseProposedManifest(rawContent);
  const lexicalRoot = resolve(systemRoot);
  const lexicalManifest = resolve(lexicalRoot, ...policy.targetPath.split("/"));
  if (!pathIsWithin(lexicalRoot, lexicalManifest)) {
    throw new Error("engram_manifest_path_invalid");
  }
  let existing: unknown = [];
  if (existsSync(lexicalManifest)) {
    let physicalRoot: string;
    let physicalManifest: string;
    try {
      physicalRoot = realpathSync(lexicalRoot);
      physicalManifest = realpathSync(lexicalManifest);
    } catch {
      throw new Error("engram_manifest_read_failed");
    }
    if (!pathIsWithin(physicalRoot, physicalManifest) || !statSync(physicalManifest).isFile()) {
      throw new Error("engram_manifest_path_invalid");
    }
    existing = parseJson(readFileSync(physicalManifest, "utf8"), "engram_manifest_existing_json_invalid");
  }

  const additions = appendedManifestEntries(existing, proposed);
  const pending = organizeOncePending(target, policy.zone!.path);
  const unconsumedSources = new Set(pending);
  const movedDestinations: string[] = [];
  const addedDestinations = new Set<string>();
  for (const entry of additions) {
    const filed = normaliseManifestPath(entry);
    if (addedDestinations.has(filed)) {
      throw new Error("engram_manifest_duplicate_destination");
    }
    addedDestinations.add(filed);
    const filedTargetPath = targetPathForIndexedRelative(target.targetBinding, filed);
    const filedPolicy = resolvePathPolicy(target.targetBinding, filedTargetPath);
    if (
      filedPolicy.zone?.policy !== "organize-once" ||
      filedPolicy.zone.path !== policy.zone!.path ||
      isManifestPath(filedPolicy)
    ) {
      throw new Error("engram_manifest_destination_outside_zone");
    }
    assertContainedRegularFile(systemRoot, filedTargetPath);
    if (unconsumedSources.delete(filed)) {
      continue;
    }
    movedDestinations.push(filed);
  }

  const absentSources = [...unconsumedSources].filter((source) => {
    const sourceTargetPath = targetPathForIndexedRelative(target.targetBinding, source);
    try {
      assertContainedRegularFile(systemRoot, sourceTargetPath);
      return false;
    } catch (error) {
      if ((error as Error).message === "engram_manifest_destination_missing") {
        return true;
      }
      throw error;
    }
  });
  if (movedDestinations.length > absentSources.length) {
    throw new Error("engram_manifest_move_not_proven");
  }
}
