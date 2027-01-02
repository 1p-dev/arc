import { randomUUID } from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { parseFrontmatter } from "../agents/skills/frontmatter.js";
import { resolveStateDir } from "../config/paths.js";
import { writeTextAtomic } from "../infra/json-files.js";
import { decodeUtf8ForEdit } from "../infra/utf8-text-edit.js";
import { getPlayerOneDb } from "../player-one-db/database.js";
import { KeyedAsyncQueue } from "../plugin-sdk/keyed-async-queue.js";
import { isPathInside } from "../security/scan-paths.js";
import { scanDirectoryWithSummary, type SkillScanSummary } from "../security/skill-scanner.js";
import { PROJECT_CONTENT_DIRNAME } from "./content-dirname.js";
import { emitProjectsChanged } from "./events.js";
import { checkSkillNotesLimit, type SkillNotesLimitExceeded } from "./skill-notes-limit.js";

export const PROJECT_SKILL_LIBRARIES = ["skills", "skill-data"] as const;
export const PROJECT_SKILL_VISIBILITIES = ["force", "hint", "search", "routed"] as const;
export const PROJECT_SKILLS_CONFIG_VERSION = 1 as const;
export const PROJECT_SKILL_BUNDLE_LIMITS = {
  maxDepth: 8,
  maxFiles: 256,
  maxFileBytes: 2 * 1024 * 1024,
  maxTotalBytes: 10 * 1024 * 1024,
} as const;

export type ProjectSkillLibrary = (typeof PROJECT_SKILL_LIBRARIES)[number];
export type ProjectSkillVisibility = (typeof PROJECT_SKILL_VISIBILITIES)[number];

export type ProjectSkillRef = {
  projectId: string;
  library: ProjectSkillLibrary;
  name: string;
};

export type ProjectSkillMetadata = ProjectSkillRef & {
  visibility: ProjectSkillVisibility;
  updatedAt: string;
};

export type ResolvedProjectSkill = ProjectSkillMetadata & {
  directoryPath: string;
  skillFilePath: string;
};

export type ProjectSkillsConfig = {
  version: typeof PROJECT_SKILLS_CONFIG_VERSION;
  forceLoaded: string[];
  hinted: string[];
};

export type ProjectSkillFileInput = {
  filePath: string;
  content: string | Uint8Array;
};

export type ProjectSkillWriteInput = ProjectSkillRef & {
  files: readonly ProjectSkillFileInput[];
  /**
   * The mark to give the skill as part of the write. Omitted leaves
   * `skills-config.json` untouched, so a create lands on the derived default
   * (`search` for `skills`, `routed` for `skill-data`) and an update keeps
   * whatever mark the skill already carried.
   */
  visibility?: ProjectSkillVisibility;
};

export type ProjectSkillCopyInput = {
  source: ProjectSkillRef;
  destination: ProjectSkillRef;
};

export type ProjectSkillMoveInput = ProjectSkillCopyInput;

export type ProjectSkillNoteAppendInput = ProjectSkillRef & {
  entry: string;
};

export type ProjectSkillNoteAppendResult =
  | { written: true }
  | { written: false; reason: "duplicate_lesson_recent" }
  | ({ written: false; reason: "skill_notes_limit_exceeded" } & SkillNotesLimitExceeded);

export type ProjectSkillNotesReplaceInput = ProjectSkillRef & {
  content: string;
};

export type ProjectSkillNotesReplaceResult =
  | { written: true; cleared: boolean }
  | ({
      written: false;
      cleared: false;
      reason: "skill_notes_limit_exceeded";
    } & SkillNotesLimitExceeded);

export class ProjectSkillNotesLimitError extends Error implements SkillNotesLimitExceeded {
  readonly code = "project_skill_notes_limit_exceeded";
  readonly currentBytes: number;
  readonly proposedBytes: number;
  readonly limitBytes: number;

  constructor(details: SkillNotesLimitExceeded) {
    super(
      `project_skill_notes_limit_exceeded: current=${details.currentBytes} proposed=${details.proposedBytes} limit=${details.limitBytes}`,
    );
    this.name = "ProjectSkillNotesLimitError";
    this.currentBytes = details.currentBytes;
    this.proposedBytes = details.proposedBytes;
    this.limitBytes = details.limitBytes;
  }
}

export type ProjectSkillTrashRecord = {
  trashId: string;
  source: ProjectSkillRef;
  visibility: ProjectSkillVisibility;
  trashedAt: string;
};

export type RestoreTrashedProjectSkillInput = {
  trashId: string;
  destination?: ProjectSkillRef;
};

type BundleInspection = {
  fileCount: number;
  totalBytes: number;
};

type ProjectSkillAuditAction =
  | "create"
  | "update"
  | "copy"
  | "move"
  | "trash"
  | "restore"
  | "delete"
  | "note"
  | "visibility";

type ProjectSkillAuditRecord = {
  id: string;
  at: string;
  action: ProjectSkillAuditAction;
  projectIds: string[];
  source?: ProjectSkillRef;
  destination?: ProjectSkillRef;
  trashId?: string;
  inspection?: BundleInspection;
  scan?: Pick<SkillScanSummary, "scannedFiles" | "critical" | "warn" | "info">;
};

const PROJECT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const PROJECT_SKILL_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const TRASH_ID_PATTERN = /^[a-f0-9-]{36}$/;
const PROTECTED_PROJECT_SKILL_NAMES = new Set(["sandbox-agent-core", "sandbox-remember"]);
const mutationQueue = new KeyedAsyncQueue();

function requireRegisteredProject(projectId: string): void {
  if (!getPlayerOneDb().prepare("SELECT 1 FROM projects WHERE id = ?").get(projectId)) {
    throw new Error("project_not_found");
  }
}

function assertProjectId(value: unknown): string {
  const projectId = typeof value === "string" ? value.trim() : "";
  if (!PROJECT_ID_PATTERN.test(projectId)) {
    throw new Error("invalid_project_id");
  }
  return projectId;
}

function assertProjectSkillLibrary(value: unknown): ProjectSkillLibrary {
  if (typeof value === "string" && PROJECT_SKILL_LIBRARIES.includes(value as ProjectSkillLibrary)) {
    return value as ProjectSkillLibrary;
  }
  throw new Error("invalid_project_skill_library");
}

export function isProtectedProjectSkillName(value: unknown): boolean {
  return typeof value === "string" && (value.startsWith("nano-") || PROTECTED_PROJECT_SKILL_NAMES.has(value));
}

/** Whether a name is one a project skill can have (lowercase words joined by hyphens, 128 at most). */
export function isProjectSkillName(value: unknown): boolean {
  const name = typeof value === "string" ? value.trim() : "";
  return PROJECT_SKILL_NAME_PATTERN.test(name) && name.length <= 128;
}

export function assertProjectSkillName(value: unknown): string {
  const name = typeof value === "string" ? value.trim() : "";
  if (!isProjectSkillName(name)) {
    throw new Error("invalid_project_skill_name");
  }
  if (isProtectedProjectSkillName(name)) {
    throw new Error("protected_project_skill_name");
  }
  return name;
}

function normalizeProjectSkillRef(ref: ProjectSkillRef, requireProject = true): ProjectSkillRef {
  const normalized = {
    projectId: assertProjectId(ref?.projectId),
    library: assertProjectSkillLibrary(ref?.library),
    name: assertProjectSkillName(ref?.name),
  };
  if (requireProject) {
    requireRegisteredProject(normalized.projectId);
  }
  return normalized;
}

function resolveProjectsRoot(): string {
  const stateRootPath = path.resolve(resolveStateDir());
  const stateRoot = fsSync.existsSync(stateRootPath) ? fsSync.realpathSync(stateRootPath) : stateRootPath;
  const projectsRoot = path.resolve(stateRoot, PROJECT_CONTENT_DIRNAME);
  const stat = lstatSyncOrNull(projectsRoot);
  if (stat && (!stat.isDirectory() || stat.isSymbolicLink())) {
    throw new Error("project_skill_path_escape");
  }
  return projectsRoot;
}

function resolveProjectSkillsSystemRoot(): string {
  return path.join(resolveProjectsRoot(), ".project-skills");
}

export function resolveProjectContentRoot(projectIdValue: string): string {
  const projectId = assertProjectId(projectIdValue);
  requireRegisteredProject(projectId);
  const projectsRoot = resolveProjectsRoot();
  const projectRoot = path.resolve(projectsRoot, projectId);
  if (!isPathInside(projectsRoot, projectRoot)) {
    throw new Error("project_skill_path_escape");
  }
  const stat = lstatSyncOrNull(projectRoot);
  if (stat && (!stat.isDirectory() || stat.isSymbolicLink())) {
    throw new Error("project_skill_path_escape");
  }
  return projectRoot;
}

export function resolveProjectSkillLibraryRoot(projectIdValue: string, libraryValue: ProjectSkillLibrary): string {
  const library = assertProjectSkillLibrary(libraryValue);
  const projectRoot = resolveProjectContentRoot(projectIdValue);
  const libraryRoot = path.resolve(projectRoot, library);
  if (!isPathInside(projectRoot, libraryRoot)) {
    throw new Error("project_skill_path_escape");
  }
  return libraryRoot;
}

export function resolveProjectSkillDirectory(refValue: ProjectSkillRef): string {
  const ref = normalizeProjectSkillRef(refValue);
  const libraryRoot = resolveProjectSkillLibraryRoot(ref.projectId, ref.library);
  const directoryPath = path.resolve(libraryRoot, ref.name);
  if (!isPathInside(libraryRoot, directoryPath)) {
    throw new Error("project_skill_path_escape");
  }
  return directoryPath;
}

export function projectSkillEntityId(refValue: ProjectSkillRef): string {
  const ref = normalizeProjectSkillRef(refValue, false);
  return `project-skill:${ref.projectId}:${ref.library}:${ref.name}`;
}

export function parseProjectSkillEntityId(value: string): ProjectSkillRef {
  const match = /^project-skill:([^:]+):(skills|skill-data):([^:]+)$/.exec(value?.trim() ?? "");
  if (!match) {
    throw new Error("invalid_project_skill_entity_id");
  }
  return normalizeProjectSkillRef(
    { projectId: match[1], library: match[2] as ProjectSkillLibrary, name: match[3] },
    false,
  );
}

function normalizeRelativeFilePath(value: unknown): string {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!raw || raw.includes("\0") || path.isAbsolute(raw) || /^[A-Za-z]:/.test(raw)) {
    throw new Error("invalid_project_skill_file_path");
  }
  const segments = raw.split(/[\\/]+/);
  if (
    segments.length === 0 ||
    segments.length > PROJECT_SKILL_BUNDLE_LIMITS.maxDepth ||
    segments.some((segment) => !segment || segment === "." || segment === "..")
  ) {
    throw new Error("invalid_project_skill_file_path");
  }
  if (segments.some((segment) => segment === "node_modules" || segment.startsWith("."))) {
    throw new Error("project_skill_scanner_bypass_path");
  }
  return segments.join(path.sep);
}

async function lstatOrNull(filePath: string): Promise<Awaited<ReturnType<typeof fs.lstat>> | null> {
  try {
    return await fs.lstat(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

function lstatSyncOrNull(filePath: string): fsSync.Stats | null {
  try {
    return fsSync.lstatSync(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

async function assertRealpathContained(rootPath: string, candidatePath: string): Promise<void> {
  const [rootReal, candidateReal] = await Promise.all([fs.realpath(rootPath), fs.realpath(candidatePath)]);
  if (!isPathInside(rootReal, candidateReal)) {
    throw new Error("project_skill_path_escape");
  }
}

async function assertRelativePathHasNoLinks(rootPath: string, relativePath: string): Promise<void> {
  let currentPath = rootPath;
  for (const segment of relativePath.split(path.sep)) {
    currentPath = path.join(currentPath, segment);
    const stat = await fs.lstat(currentPath);
    // Only a regular file with extra links is suspect. A directory's link count
    // counts itself plus every child directory, so it is at or above two on any
    // POSIX filesystem -- testing it here rejected every path with a directory
    // segment on ext4, while POSIX forbids hard links to directories anyway.
    if (stat.isSymbolicLink() || (stat.isFile() && stat.nlink > 1)) {
      throw new Error("project_skill_links_not_allowed");
    }
  }
}

async function inspectProjectSkillBundle(directoryPath: string): Promise<BundleInspection> {
  const rootStat = await lstatOrNull(directoryPath);
  if (!rootStat?.isDirectory() || rootStat.isSymbolicLink()) {
    throw new Error("invalid_project_skill_bundle");
  }
  const rootReal = await fs.realpath(directoryPath);
  let fileCount = 0;
  let totalBytes = 0;
  let hasSkillFile = false;
  const stack: Array<{ directoryPath: string; depth: number }> = [{ directoryPath, depth: 0 }];

  while (stack.length > 0) {
    const current = stack.pop()!;
    const entries = await fs.readdir(current.directoryPath, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === "node_modules" || entry.name.startsWith(".")) {
        throw new Error("project_skill_scanner_bypass_path");
      }
      const entryPath = path.join(current.directoryPath, entry.name);
      const stat = await fs.lstat(entryPath);
      if (stat.isSymbolicLink()) {
        throw new Error("project_skill_links_not_allowed");
      }
      await assertRealpathContained(rootReal, entryPath);
      if (stat.isDirectory()) {
        const nextDepth = current.depth + 1;
        if (nextDepth >= PROJECT_SKILL_BUNDLE_LIMITS.maxDepth) {
          throw new Error("project_skill_bundle_too_deep");
        }
        stack.push({ directoryPath: entryPath, depth: nextDepth });
        continue;
      }
      if (!stat.isFile()) {
        throw new Error("project_skill_special_files_not_allowed");
      }
      if (stat.nlink > 1) {
        throw new Error("project_skill_links_not_allowed");
      }
      fileCount += 1;
      totalBytes += stat.size;
      if (fileCount > PROJECT_SKILL_BUNDLE_LIMITS.maxFiles) {
        throw new Error("project_skill_bundle_too_many_files");
      }
      if (stat.size > PROJECT_SKILL_BUNDLE_LIMITS.maxFileBytes) {
        throw new Error("project_skill_file_too_large");
      }
      if (totalBytes > PROJECT_SKILL_BUNDLE_LIMITS.maxTotalBytes) {
        throw new Error("project_skill_bundle_too_large");
      }
      if (current.depth === 0 && entry.name === "SKILL.md") {
        hasSkillFile = true;
      }
    }
  }

  if (!hasSkillFile) {
    throw new Error("project_skill_manifest_required");
  }
  return { fileCount, totalBytes };
}

function readDeclaredSkillName(content: string): string {
  const declared = parseFrontmatter(content).name;
  return typeof declared === "string" ? declared.trim() : "";
}

async function assertProjectSkillBundleName(directoryPath: string, expectedName: string): Promise<void> {
  const content = await fs.readFile(path.join(directoryPath, "SKILL.md"), "utf8");
  if (readDeclaredSkillName(content) !== expectedName) {
    throw new Error("project_skill_name_mismatch");
  }
}

function replaceDeclaredSkillName(content: string, previousName: string, nextName: string): string {
  if (readDeclaredSkillName(content) !== previousName) {
    throw new Error("project_skill_name_mismatch");
  }
  const lineEnding = content.includes("\r\n") ? "\r\n" : "\n";
  const lines = content.split(/\r\n|\n|\r/);
  if (lines[0] !== "---") {
    throw new Error("project_skill_name_mismatch");
  }
  const frontmatterEnd = lines.indexOf("---", 1);
  if (frontmatterEnd < 0) {
    throw new Error("project_skill_name_mismatch");
  }
  const nameLines: number[] = [];
  for (let index = 1; index < frontmatterEnd; index += 1) {
    if (/^name\s*:/.test(lines[index] ?? "")) {
      nameLines.push(index);
    }
  }
  if (nameLines.length !== 1) {
    throw new Error("project_skill_name_mismatch");
  }
  lines[nameLines[0]] = `name: ${nextName}`;
  const updated = lines.join(lineEnding);
  if (readDeclaredSkillName(updated) !== nextName) {
    throw new Error("project_skill_name_mismatch");
  }
  return updated;
}

async function renameProjectSkillBundle(
  directoryPath: string,
  previousName: string,
  nextName: string,
): Promise<boolean> {
  if (previousName === nextName) {
    await assertProjectSkillBundleName(directoryPath, previousName);
    return false;
  }
  const skillFilePath = path.join(directoryPath, "SKILL.md");
  const content = decodeUtf8ForEdit(await fs.readFile(skillFilePath), `${previousName}/SKILL.md`);
  await writeTextAtomic(skillFilePath, replaceDeclaredSkillName(content, previousName, nextName), { mode: 0o600 });
  return true;
}

function extractProjectSkillLessonBody(line: string): string | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("-")) {
    return null;
  }
  return trimmed
    .replace(/^-\s*/, "")
    .replace(/^[A-Za-z]+\s+\d+(?:st|nd|rd|th)?\s+\d{4}\s*/, "")
    .replace(/^\d{4}-\d{2}-\d{2}\s*/, "")
    .replace(/^\[[^\]]+\]\s*/, "")
    .toLowerCase()
    .replace(/[`*_~]/g, "")
    .trim();
}

function projectSkillLessonOverlap(left: string, right: string): number {
  const collectTerms = (value: string) => new Set(value.split(/[^a-z0-9_]+/i).filter((term) => term.length >= 3));
  const leftTerms = collectTerms(left);
  const rightTerms = collectTerms(right);
  if (leftTerms.size === 0 || rightTerms.size === 0) {
    return 0;
  }
  let intersection = 0;
  for (const term of leftTerms) {
    if (rightTerms.has(term)) {
      intersection += 1;
    }
  }
  const union = leftTerms.size + rightTerms.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function isDuplicateProjectSkillLesson(entry: string, existing: string | null): boolean {
  const lesson = extractProjectSkillLessonBody(entry);
  if (!lesson || !existing) {
    return false;
  }
  return existing.split("\n").some((line) => {
    const candidate = extractProjectSkillLessonBody(line);
    return candidate ? projectSkillLessonOverlap(lesson, candidate) >= 0.6 : false;
  });
}

async function scanProjectSkillBundle(directoryPath: string): Promise<SkillScanSummary> {
  const scan = await scanDirectoryWithSummary(directoryPath, {
    maxFiles: PROJECT_SKILL_BUNDLE_LIMITS.maxFiles,
    maxFileBytes: PROJECT_SKILL_BUNDLE_LIMITS.maxFileBytes,
  });
  if (scan.critical > 0) {
    throw new Error("project_skill_security_scan_failed");
  }
  return scan;
}

function emptyProjectSkillsConfig(): ProjectSkillsConfig {
  return { version: PROJECT_SKILLS_CONFIG_VERSION, forceLoaded: [], hinted: [] };
}

function normalizeNameSet(value: unknown): string[] {
  if (!Array.isArray(value)) {
    throw new Error("invalid_project_skills_config");
  }
  return [...new Set(value.map((name) => assertProjectSkillName(name)))].toSorted();
}

function normalizeProjectSkillsConfig(value: unknown): ProjectSkillsConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("invalid_project_skills_config");
  }
  const record = value as Record<string, unknown>;
  if (record.version !== PROJECT_SKILLS_CONFIG_VERSION) {
    throw new Error("invalid_project_skills_config_version");
  }
  const forceLoaded = normalizeNameSet(record.forceLoaded);
  const hinted = normalizeNameSet(record.hinted);
  if (forceLoaded.some((name) => hinted.includes(name))) {
    throw new Error("project_skill_visibility_conflict");
  }
  return { version: PROJECT_SKILLS_CONFIG_VERSION, forceLoaded, hinted };
}

function resolveProjectSkillsConfigPath(projectId: string): string {
  return path.join(resolveProjectContentRoot(projectId), "skills-config.json");
}

async function readProjectSkillsConfigInternal(projectId: string): Promise<ProjectSkillsConfig> {
  const configPath = resolveProjectSkillsConfigPath(projectId);
  const stat = await lstatOrNull(configPath);
  if (!stat) {
    return emptyProjectSkillsConfig();
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink > 1) {
    throw new Error("invalid_project_skills_config");
  }
  if (stat.size > 64 * 1024) {
    throw new Error("invalid_project_skills_config");
  }
  await assertRealpathContained(resolveProjectContentRoot(projectId), configPath);
  try {
    return normalizeProjectSkillsConfig(JSON.parse(await fs.readFile(configPath, "utf8")));
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new Error("invalid_project_skills_config", { cause: error });
    }
    throw error;
  }
}

async function writeProjectSkillsConfigInternal(projectId: string, config: ProjectSkillsConfig): Promise<void> {
  const projectRoot = resolveProjectContentRoot(projectId);
  const configPath = path.join(projectRoot, "skills-config.json");
  if (config.forceLoaded.length === 0 && config.hinted.length === 0) {
    await fs.rm(configPath, { force: true });
    return;
  }
  await fs.mkdir(projectRoot, { recursive: true, mode: 0o700 });
  const temporaryPath = path.join(projectRoot, `.skills-config-${randomUUID()}.tmp`);
  try {
    await fs.writeFile(temporaryPath, `${JSON.stringify(config, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
      flag: "wx",
    });
    await fs.rename(temporaryPath, configPath);
  } finally {
    await fs.rm(temporaryPath, { force: true }).catch(() => undefined);
  }
}

function visibilityFor(
  library: ProjectSkillLibrary,
  name: string,
  config: ProjectSkillsConfig,
): ProjectSkillVisibility {
  if (library === "skill-data") {
    return "routed";
  }
  if (config.forceLoaded.includes(name)) {
    return "force";
  }
  if (config.hinted.includes(name)) {
    return "hint";
  }
  return "search";
}

function assertProjectSkillVisibility(value: unknown): ProjectSkillVisibility {
  if (!PROJECT_SKILL_VISIBILITIES.includes(value as ProjectSkillVisibility)) {
    throw new Error("invalid_project_skill_visibility");
  }
  return value as ProjectSkillVisibility;
}

/**
 * `routed` belongs to the `skill-data` library and to nothing else: a routed
 * child cannot be forced or hinted, and a searchable skill cannot be routed
 * without moving library. One rule, so the mark a write asks for and the mark
 * `set_visibility` asks for are refused on the same grounds.
 */
function assertVisibilityForLibrary(
  library: ProjectSkillLibrary,
  visibility: ProjectSkillVisibility,
): ProjectSkillVisibility {
  if ((library === "skill-data" && visibility !== "routed") || (library === "skills" && visibility === "routed")) {
    throw new Error("invalid_project_skill_visibility");
  }
  return visibility;
}

/** The mark a write asked for, validated against its library. Null when it asked for none. */
function requestedVisibility(
  input: { visibility?: ProjectSkillVisibility },
  library: ProjectSkillLibrary,
): ProjectSkillVisibility | null {
  if (input.visibility == null) {
    return null;
  }
  return assertVisibilityForLibrary(library, assertProjectSkillVisibility(input.visibility));
}

function nextVisibilityConfig(
  current: ProjectSkillsConfig,
  name: string,
  visibility: ProjectSkillVisibility,
): ProjectSkillsConfig {
  const forceLoaded = current.forceLoaded.filter((item) => item !== name);
  const hinted = current.hinted.filter((item) => item !== name);
  if (visibility === "force") {
    forceLoaded.push(name);
  }
  if (visibility === "hint") {
    hinted.push(name);
  }
  return normalizeProjectSkillsConfig({ version: PROJECT_SKILLS_CONFIG_VERSION, forceLoaded, hinted });
}

function sameProjectSkillsConfig(left: ProjectSkillsConfig, right: ProjectSkillsConfig): boolean {
  const equal = (a: string[], b: string[]) => a.length === b.length && a.every((item, index) => item === b[index]);
  return equal(left.forceLoaded, right.forceLoaded) && equal(left.hinted, right.hinted);
}

/**
 * Apply a write's requested mark. The caller already holds the mutation queue,
 * so this never enqueues. It returns the previous config for rollback, or null
 * when the mark was already the one the skill carried and nothing was written
 * -- `search` on a fresh name and `routed` on a `skill-data` child are the
 * derived defaults, and neither should leave a config file or an audit row.
 */
async function applyRequestedVisibility(
  projectId: string,
  name: string,
  visibility: ProjectSkillVisibility,
): Promise<ProjectSkillsConfig | null> {
  const current = await readProjectSkillsConfigInternal(projectId);
  const next = nextVisibilityConfig(current, name, visibility);
  if (sameProjectSkillsConfig(current, next)) {
    return null;
  }
  await writeProjectSkillsConfigInternal(projectId, next);
  return current;
}

async function metadataForExistingRef(
  ref: ProjectSkillRef,
  config: ProjectSkillsConfig,
): Promise<ProjectSkillMetadata | null> {
  const directoryPath = resolveProjectSkillDirectory(ref);
  const stat = await lstatOrNull(directoryPath);
  if (!stat) {
    return null;
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error("invalid_project_skill_bundle");
  }
  await assertRealpathContained(resolveProjectSkillLibraryRoot(ref.projectId, ref.library), directoryPath);
  const skillFile = path.join(directoryPath, "SKILL.md");
  const skillStat = await lstatOrNull(skillFile);
  if (!skillStat) {
    // A directory without SKILL.md is a project note OVERLAY (project-scoped
    // notes for a skill whose body lives outside the project). Overlays are
    // note homes, never skills: skip them here so listings and lookups treat
    // them as absent rather than corrupt.
    return null;
  }
  if (!skillStat.isFile() || skillStat.isSymbolicLink() || skillStat.nlink > 1) {
    throw new Error("project_skill_manifest_required");
  }
  return {
    ...ref,
    visibility: visibilityFor(ref.library, ref.name, config),
    updatedAt: stat.mtime.toISOString(),
  };
}

export async function readProjectSkillsConfig(projectIdValue: string): Promise<ProjectSkillsConfig> {
  const projectId = assertProjectId(projectIdValue);
  requireRegisteredProject(projectId);
  return await readProjectSkillsConfigInternal(projectId);
}

/**
 * One library's skills, read together. Every search lists them, and on a busy
 * gateway each read in a row waits its own turn on the event loop, so read one
 * after another a few skills could use up the search's whole deadline.
 */
async function listProjectSkillLibrary(
  projectId: string,
  library: ProjectSkillLibrary,
  config: ProjectSkillsConfig,
): Promise<ProjectSkillMetadata[]> {
  const libraryRoot = resolveProjectSkillLibraryRoot(projectId, library);
  const libraryStat = await lstatOrNull(libraryRoot);
  if (!libraryStat) {
    return [];
  }
  if (!libraryStat.isDirectory() || libraryStat.isSymbolicLink()) {
    throw new Error("invalid_project_skill_library");
  }
  const names = (await fs.readdir(libraryRoot, { withFileTypes: true })).map((entry) => {
    if (!entry.isDirectory() || entry.isSymbolicLink()) {
      throw new Error("invalid_project_skill_bundle");
    }
    return assertProjectSkillName(entry.name);
  });
  const listed = await Promise.all(names.map((name) => metadataForExistingRef({ projectId, library, name }, config)));
  return listed.filter((metadata): metadata is ProjectSkillMetadata => metadata !== null);
}

export async function listProjectSkills(projectIdValue: string): Promise<ProjectSkillMetadata[]> {
  const projectId = assertProjectId(projectIdValue);
  requireRegisteredProject(projectId);
  const config = await readProjectSkillsConfigInternal(projectId);
  const result = (
    await Promise.all(PROJECT_SKILL_LIBRARIES.map((library) => listProjectSkillLibrary(projectId, library, config)))
  ).flat();
  result.sort((left, right) => left.name.localeCompare(right.name) || left.library.localeCompare(right.library));
  const duplicate = result.find((item, index) => result[index - 1]?.name === item.name);
  if (duplicate) {
    throw new Error("project_skill_name_collision");
  }
  return result;
}

export async function getProjectSkill(refValue: ProjectSkillRef): Promise<ProjectSkillMetadata | null> {
  const ref = normalizeProjectSkillRef(refValue);
  const config = await readProjectSkillsConfigInternal(ref.projectId);
  return await metadataForExistingRef(ref, config);
}

export async function resolveProjectSkill(
  projectIdValue: string,
  nameValue: string,
): Promise<ResolvedProjectSkill | null> {
  const projectId = assertProjectId(projectIdValue);
  requireRegisteredProject(projectId);
  const name = assertProjectSkillName(nameValue);
  const matches: ProjectSkillMetadata[] = [];
  for (const library of PROJECT_SKILL_LIBRARIES) {
    const metadata = await getProjectSkill({ projectId, library, name });
    if (metadata) {
      matches.push(metadata);
    }
  }
  if (matches.length > 1) {
    throw new Error("project_skill_name_collision");
  }
  const metadata = matches[0];
  if (!metadata) {
    return null;
  }
  const directoryPath = resolveProjectSkillDirectory(metadata);
  return { ...metadata, directoryPath, skillFilePath: path.join(directoryPath, "SKILL.md") };
}

export async function readProjectSkillFile(input: ProjectSkillRef & { filePath: string }): Promise<Buffer> {
  const ref = normalizeProjectSkillRef(input);
  const relativePath = normalizeRelativeFilePath(input.filePath);
  const directoryPath = resolveProjectSkillDirectory(ref);
  const filePath = path.resolve(directoryPath, relativePath);
  if (!isPathInside(directoryPath, filePath)) {
    throw new Error("project_skill_path_escape");
  }
  const stat = await lstatOrNull(filePath);
  if (!stat) {
    throw new Error("project_skill_file_not_found");
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink > 1) {
    throw new Error("project_skill_file_not_regular");
  }
  if (stat.size > PROJECT_SKILL_BUNDLE_LIMITS.maxFileBytes) {
    throw new Error("project_skill_file_too_large");
  }
  await assertRelativePathHasNoLinks(directoryPath, relativePath);
  await assertRealpathContained(directoryPath, filePath);
  return await fs.readFile(filePath);
}

export function assertProjectSkillRootEmpty(projectIdValue: string): void {
  const projectRoot = resolveProjectContentRoot(projectIdValue);
  const stat = lstatSyncOrNull(projectRoot);
  if (!stat) {
    return;
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error("project_skill_content_remaining");
  }
  if (fsSync.readdirSync(projectRoot).length > 0) {
    throw new Error("project_skill_content_remaining");
  }
}

async function validateConfigReferences(projectId: string, config: ProjectSkillsConfig): Promise<void> {
  for (const name of [...config.forceLoaded, ...config.hinted]) {
    const metadata = await metadataForExistingRef({ projectId, library: "skills", name }, config);
    if (!metadata) {
      throw new Error("project_skill_visibility_target_not_found");
    }
  }
}

function emitProjectSkillsChanged(refs: ProjectSkillRef[]): void {
  const projectIds = [...new Set(refs.map((ref) => ref.projectId))];
  emitProjectsChanged({
    action: "skills_changed",
    ...(projectIds.length === 1 ? { projectId: projectIds[0] } : {}),
    projectIds,
    ...(refs.length === 1 ? { skillName: refs[0].name, skillLibrary: refs[0].library } : {}),
  });
}

async function appendAudit(record: Omit<ProjectSkillAuditRecord, "id" | "at">): Promise<void> {
  const systemRoot = resolveProjectSkillsSystemRoot();
  await fs.mkdir(systemRoot, { recursive: true, mode: 0o700 });
  const fullRecord: ProjectSkillAuditRecord = {
    id: randomUUID(),
    at: new Date().toISOString(),
    ...record,
  };
  await fs.appendFile(path.join(systemRoot, "audit.jsonl"), `${JSON.stringify(fullRecord)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
}

async function makeStageDirectory(label: string): Promise<string> {
  const stagingRoot = path.join(resolveProjectSkillsSystemRoot(), "staging");
  await fs.mkdir(stagingRoot, { recursive: true, mode: 0o700 });
  return await fs.mkdtemp(path.join(stagingRoot, `${label}-`));
}

async function writeInputFiles(directoryPath: string, files: readonly ProjectSkillFileInput[]): Promise<void> {
  if (files.length === 0 || files.length > PROJECT_SKILL_BUNDLE_LIMITS.maxFiles) {
    throw new Error(files.length === 0 ? "project_skill_files_required" : "project_skill_bundle_too_many_files");
  }
  const seen = new Set<string>();
  let totalBytes = 0;
  for (const file of files) {
    const relativePath = normalizeRelativeFilePath(file.filePath);
    const key = relativePath.toLocaleLowerCase("en-US");
    if (seen.has(key)) {
      throw new Error("duplicate_project_skill_file");
    }
    seen.add(key);
    const content =
      typeof file.content === "string"
        ? Buffer.from(file.content, "utf8")
        : file.content instanceof Uint8Array
          ? Buffer.from(file.content)
          : null;
    if (!content) {
      throw new Error("invalid_project_skill_file_content");
    }
    if (content.byteLength > PROJECT_SKILL_BUNDLE_LIMITS.maxFileBytes) {
      throw new Error("project_skill_file_too_large");
    }
    totalBytes += content.byteLength;
    if (totalBytes > PROJECT_SKILL_BUNDLE_LIMITS.maxTotalBytes) {
      throw new Error("project_skill_bundle_too_large");
    }
    const targetPath = path.resolve(directoryPath, relativePath);
    if (!isPathInside(directoryPath, targetPath)) {
      throw new Error("project_skill_path_escape");
    }
    await fs.mkdir(path.dirname(targetPath), { recursive: true, mode: 0o700 });
    await fs.writeFile(targetPath, content, { mode: 0o600, flag: "wx" });
  }
}

async function stageWriteInput(input: ProjectSkillWriteInput): Promise<{
  operationRoot: string;
  bundlePath: string;
  inspection: BundleInspection;
  scan: SkillScanSummary;
}> {
  const operationRoot = await makeStageDirectory("write");
  const bundlePath = path.join(operationRoot, "bundle");
  try {
    await fs.mkdir(bundlePath, { mode: 0o700 });
    await writeInputFiles(bundlePath, input.files);
    const inspection = await inspectProjectSkillBundle(bundlePath);
    await assertProjectSkillBundleName(bundlePath, input.name);
    const scan = await scanProjectSkillBundle(bundlePath);
    return { operationRoot, bundlePath, inspection, scan };
  } catch (error) {
    await fs.rm(operationRoot, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

async function readRootSkillNotes(directoryPath: string): Promise<Buffer | null> {
  return await fs.readFile(path.join(directoryPath, "NOTES.md")).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") {
      return null;
    }
    throw error;
  });
}

async function assertStagedSkillNotesLimit(bundlePath: string, currentBundlePath?: string): Promise<void> {
  const [currentContent, proposedContent] = await Promise.all([
    currentBundlePath ? readRootSkillNotes(currentBundlePath) : Promise.resolve(null),
    readRootSkillNotes(bundlePath),
  ]);
  if (!proposedContent) {
    return;
  }
  const limitExceeded = checkSkillNotesLimit(currentContent, proposedContent, {
    allowOversizedShrink: currentBundlePath !== undefined,
  });
  if (limitExceeded) {
    throw new ProjectSkillNotesLimitError(limitExceeded);
  }
}

async function refExists(ref: ProjectSkillRef): Promise<boolean> {
  return (await lstatOrNull(resolveProjectSkillDirectory(ref))) !== null;
}

async function assertNoCrossLibraryCollision(ref: ProjectSkillRef): Promise<void> {
  const otherLibrary: ProjectSkillLibrary = ref.library === "skills" ? "skill-data" : "skills";
  if (await refExists({ ...ref, library: otherLibrary })) {
    throw new Error("project_skill_name_collision");
  }
}

async function commitStagedBundle(
  stageBundlePath: string,
  destination: ProjectSkillRef,
  replace: boolean,
): Promise<string | null> {
  await assertProjectSkillBundleName(stageBundlePath, destination.name);
  const targetPath = resolveProjectSkillDirectory(destination);
  const targetStat = await lstatOrNull(targetPath);
  if (replace ? !targetStat : Boolean(targetStat)) {
    throw new Error(replace ? "project_skill_not_found" : "project_skill_exists");
  }
  await assertNoCrossLibraryCollision(destination);
  await fs.mkdir(path.dirname(targetPath), { recursive: true, mode: 0o700 });
  if (!replace) {
    await fs.rename(stageBundlePath, targetPath);
    return null;
  }
  const rollbackPath = path.join(path.dirname(stageBundlePath), "rollback");
  await fs.rename(targetPath, rollbackPath);
  try {
    await fs.rename(stageBundlePath, targetPath);
    return rollbackPath;
  } catch (error) {
    await fs.rename(rollbackPath, targetPath).catch(() => undefined);
    throw error;
  }
}

async function removeNameFromVisibility(projectId: string, name: string): Promise<ProjectSkillsConfig> {
  const current = await readProjectSkillsConfigInternal(projectId);
  const next = {
    version: PROJECT_SKILLS_CONFIG_VERSION,
    forceLoaded: current.forceLoaded.filter((item) => item !== name),
    hinted: current.hinted.filter((item) => item !== name),
  } satisfies ProjectSkillsConfig;
  await writeProjectSkillsConfigInternal(projectId, next);
  await pruneEmptyProjectContentRoot(projectId);
  return current;
}

async function pruneEmptyProjectContentRoot(projectId: string): Promise<void> {
  const projectRoot = resolveProjectContentRoot(projectId);
  for (const library of PROJECT_SKILL_LIBRARIES) {
    await fs.rmdir(path.join(projectRoot, library)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT" && error.code !== "ENOTEMPTY" && error.code !== "EEXIST") {
        throw error;
      }
    });
  }
  await fs.rmdir(projectRoot).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT" && error.code !== "ENOTEMPTY" && error.code !== "EEXIST") {
      throw error;
    }
  });
}

function compactScan(scan: SkillScanSummary): ProjectSkillAuditRecord["scan"] {
  return {
    scannedFiles: scan.scannedFiles,
    critical: scan.critical,
    warn: scan.warn,
    info: scan.info,
  };
}

async function withMutation<T>(run: () => Promise<T>): Promise<T> {
  return await mutationQueue.enqueue("project-skills", run);
}

export async function createProjectSkill(inputValue: ProjectSkillWriteInput): Promise<ProjectSkillMetadata> {
  return await withMutation(async () => {
    const ref = normalizeProjectSkillRef(inputValue);
    // Before staging: an unusable mark must not leave a bundle behind.
    const visibility = requestedVisibility(inputValue, ref.library);
    const staged = await stageWriteInput({ ...ref, files: inputValue.files });
    let committed = false;
    let previousConfig: ProjectSkillsConfig | null = null;
    try {
      await assertStagedSkillNotesLimit(staged.bundlePath);
      await commitStagedBundle(staged.bundlePath, ref, false);
      committed = true;
      if (visibility) {
        previousConfig = await applyRequestedVisibility(ref.projectId, ref.name, visibility);
      }
      const metadata = await getProjectSkill(ref);
      if (!metadata) {
        throw new Error("project_skill_create_failed");
      }
      await appendAudit({
        action: "create",
        projectIds: [ref.projectId],
        destination: ref,
        inspection: staged.inspection,
        scan: compactScan(staged.scan),
      });
      if (previousConfig) {
        await appendAudit({ action: "visibility", projectIds: [ref.projectId], destination: ref });
      }
      emitProjectSkillsChanged([ref]);
      return metadata;
    } catch (error) {
      if (previousConfig) {
        await writeProjectSkillsConfigInternal(ref.projectId, previousConfig).catch(() => undefined);
      }
      if (committed) {
        await fs.rm(resolveProjectSkillDirectory(ref), { recursive: true, force: true }).catch(() => undefined);
        await pruneEmptyProjectContentRoot(ref.projectId).catch(() => undefined);
      }
      throw error;
    } finally {
      await fs.rm(staged.operationRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  });
}

export async function updateProjectSkill(inputValue: ProjectSkillWriteInput): Promise<ProjectSkillMetadata> {
  return await withMutation(async () => {
    const ref = normalizeProjectSkillRef(inputValue);
    const visibility = requestedVisibility(inputValue, ref.library);
    const staged = await stageWriteInput({ ...ref, files: inputValue.files });
    let rollbackPath: string | null = null;
    let previousConfig: ProjectSkillsConfig | null = null;
    try {
      await assertStagedSkillNotesLimit(staged.bundlePath, resolveProjectSkillDirectory(ref));
      rollbackPath = await commitStagedBundle(staged.bundlePath, ref, true);
      if (visibility) {
        previousConfig = await applyRequestedVisibility(ref.projectId, ref.name, visibility);
      }
      const metadata = await getProjectSkill(ref);
      if (!metadata) {
        throw new Error("project_skill_update_failed");
      }
      await appendAudit({
        action: "update",
        projectIds: [ref.projectId],
        destination: ref,
        inspection: staged.inspection,
        scan: compactScan(staged.scan),
      });
      if (previousConfig) {
        await appendAudit({ action: "visibility", projectIds: [ref.projectId], destination: ref });
      }
      if (rollbackPath) {
        await fs.rm(rollbackPath, { recursive: true, force: true }).catch(() => undefined);
      }
      emitProjectSkillsChanged([ref]);
      return metadata;
    } catch (error) {
      if (previousConfig) {
        await writeProjectSkillsConfigInternal(ref.projectId, previousConfig).catch(() => undefined);
      }
      if (rollbackPath && (await lstatOrNull(rollbackPath))) {
        const targetPath = resolveProjectSkillDirectory(ref);
        await fs.rm(targetPath, { recursive: true, force: true }).catch(() => undefined);
        await fs.rename(rollbackPath, targetPath).catch(() => undefined);
      }
      throw error;
    } finally {
      await fs.rm(staged.operationRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  });
}

export async function appendProjectSkillNote(
  inputValue: ProjectSkillNoteAppendInput,
): Promise<ProjectSkillNoteAppendResult> {
  return await withMutation(async () => {
    const ref = normalizeProjectSkillRef(inputValue);
    const entry = typeof inputValue.entry === "string" ? inputValue.entry.trim() : "";
    if (!entry.startsWith("-") || entry.length > 2_048 || entry.includes("\0")) {
      throw new Error("invalid_project_skill_note_entry");
    }
    const staged = await stageExistingBundle(ref, "note");
    let rollbackPath: string | null = null;
    try {
      const notesPath = path.join(staged.bundlePath, "NOTES.md");
      const existingContent = await fs.readFile(notesPath).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") {
          return null;
        }
        throw error;
      });
      const existing = existingContent ? decodeUtf8ForEdit(existingContent, `${ref.name}/NOTES.md`) : null;
      if (isDuplicateProjectSkillLesson(entry, existing)) {
        return { written: false, reason: "duplicate_lesson_recent" };
      }
      const body = (existing ?? "").trimStart();
      const proposedContent = body ? `${entry}\n${body}` : `${entry}\n`;
      const limitExceeded = checkSkillNotesLimit(existingContent, proposedContent);
      if (limitExceeded) {
        return {
          written: false,
          reason: "skill_notes_limit_exceeded",
          ...limitExceeded,
        };
      }
      await writeTextAtomic(notesPath, proposedContent, {
        mode: 0o600,
      });
      const inspection = await inspectProjectSkillBundle(staged.bundlePath);
      const scan = await scanProjectSkillBundle(staged.bundlePath);
      rollbackPath = await commitStagedBundle(staged.bundlePath, ref, true);
      const metadata = await getProjectSkill(ref);
      if (!metadata) {
        throw new Error("project_skill_note_write_failed");
      }
      await appendAudit({
        action: "note",
        projectIds: [ref.projectId],
        destination: ref,
        inspection,
        scan: compactScan(scan),
      });
      if (rollbackPath) {
        await fs.rm(rollbackPath, { recursive: true, force: true }).catch(() => undefined);
      }
      emitProjectSkillsChanged([ref]);
      return { written: true };
    } catch (error) {
      if (rollbackPath && (await lstatOrNull(rollbackPath))) {
        const targetPath = resolveProjectSkillDirectory(ref);
        await fs.rm(targetPath, { recursive: true, force: true }).catch(() => undefined);
        await fs.rename(rollbackPath, targetPath).catch(() => undefined);
      }
      throw error;
    } finally {
      await fs.rm(staged.operationRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  });
}

/**
 * Project note OVERLAY: project-scoped notes for a skill whose BODY lives
 * outside the project (system, custom or workspace). The overlay is a
 * notes-only directory at the exact location bundle notes use --
 * `projects/<id>/<library>/<name>/` holding ONLY `NOTES.md` -- created on
 * demand by the first project-scoped save. A notes-only directory is never a
 * body: every body resolver requires `SKILL.md`, so an overlay cannot shadow
 * the shared skill. When a real bundle exists at the ref, the bundle note
 * path (full staging + audit) is used instead, transparently.
 *
 * Contract (operator-pinned 2026-08-17,
 * private-repo/1p/plans/skills-resolution-rearchitecture/PLAN.md): attachment is
 * additive, general -> specific (shared, agent, project; most specific reads
 * last); copy-into-project merges an existing overlay into the bundle notes.
 */
export async function readProjectSkillNotesAt(
  refValue: ProjectSkillRef,
): Promise<{ content: string | null; path: string }> {
  const ref = normalizeProjectSkillRef(refValue);
  const notesPath = path.join(resolveProjectSkillDirectory(ref), "NOTES.md");
  try {
    const raw = await fs.readFile(notesPath, "utf8");
    return { content: raw.trim() ? raw : null, path: notesPath };
  } catch {
    return { content: null, path: notesPath };
  }
}

export async function appendProjectSkillOverlayNote(
  inputValue: ProjectSkillNoteAppendInput,
): Promise<ProjectSkillNoteAppendResult> {
  const ref = normalizeProjectSkillRef(inputValue);
  const bundleDir = resolveProjectSkillDirectory(ref);
  if (await lstatOrNull(path.join(bundleDir, "SKILL.md"))) {
    return await appendProjectSkillNote(inputValue);
  }
  return await withMutation(async () => {
    const entry = typeof inputValue.entry === "string" ? inputValue.entry.trim() : "";
    if (!entry.startsWith("-") || entry.length > 2_048 || entry.includes("\0")) {
      throw new Error("invalid_project_skill_note_entry");
    }
    const notesPath = path.join(bundleDir, "NOTES.md");
    const existingContent = await fs.readFile(notesPath).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") {
        return null;
      }
      throw error;
    });
    const existing = existingContent ? decodeUtf8ForEdit(existingContent, `${ref.name}/NOTES.md`) : null;
    if (isDuplicateProjectSkillLesson(entry, existing)) {
      return { written: false, reason: "duplicate_lesson_recent" };
    }
    const body = (existing ?? "").trimStart();
    const proposedContent = body ? `${entry}\n${body}` : `${entry}\n`;
    const limitExceeded = checkSkillNotesLimit(existingContent, proposedContent);
    if (limitExceeded) {
      return { written: false, reason: "skill_notes_limit_exceeded", ...limitExceeded };
    }
    await fs.mkdir(bundleDir, { recursive: true, mode: 0o700 });
    await writeTextAtomic(notesPath, proposedContent, { mode: 0o600 });
    emitProjectSkillsChanged([ref]);
    return { written: true };
  });
}

export async function replaceProjectSkillOverlayNotes(
  inputValue: ProjectSkillNotesReplaceInput,
): Promise<ProjectSkillNotesReplaceResult> {
  const ref = normalizeProjectSkillRef(inputValue);
  const bundleDir = resolveProjectSkillDirectory(ref);
  if (await lstatOrNull(path.join(bundleDir, "SKILL.md"))) {
    return await replaceProjectSkillNotes(inputValue);
  }
  return await withMutation(async () => {
    const content = typeof inputValue.content === "string" ? inputValue.content : "";
    if (content.includes("\0")) {
      throw new Error("invalid_project_skill_notes_content");
    }
    const notesPath = path.join(bundleDir, "NOTES.md");
    const trimmed = content.trim();
    if (!trimmed) {
      // Clearing an overlay leaves no husk: remove the file, then the dir if
      // nothing else lives there (rmdir refuses non-empty by design).
      await fs.rm(notesPath, { force: true }).catch(() => undefined);
      await fs.rmdir(bundleDir).catch(() => undefined);
      emitProjectSkillsChanged([ref]);
      return { written: true, cleared: true };
    }
    const proposed = trimmed.endsWith("\n") ? trimmed : `${trimmed}\n`;
    const limitExceeded = checkSkillNotesLimit(null, proposed);
    if (limitExceeded) {
      return { written: false, cleared: false, reason: "skill_notes_limit_exceeded", ...limitExceeded };
    }
    await fs.mkdir(bundleDir, { recursive: true, mode: 0o700 });
    await writeTextAtomic(notesPath, proposed, { mode: 0o600 });
    emitProjectSkillsChanged([ref]);
    return { written: true, cleared: false };
  });
}

export async function replaceProjectSkillNotes(
  inputValue: ProjectSkillNotesReplaceInput,
): Promise<ProjectSkillNotesReplaceResult> {
  return await withMutation(async () => {
    const ref = normalizeProjectSkillRef(inputValue);
    const content = typeof inputValue.content === "string" ? inputValue.content : "";
    if (content.includes("\0")) {
      throw new Error("invalid_project_skill_notes_content");
    }
    const staged = await stageExistingBundle(ref, "note");
    let rollbackPath: string | null = null;
    try {
      const notesPath = path.join(staged.bundlePath, "NOTES.md");
      const currentContent = await fs.readFile(notesPath).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") {
          return null;
        }
        throw error;
      });
      const text = content.trim();
      const proposedContent = text ? `${text}\n` : "";
      const limitExceeded = checkSkillNotesLimit(currentContent, proposedContent, {
        allowOversizedShrink: true,
      });
      if (limitExceeded) {
        return {
          written: false,
          cleared: false,
          reason: "skill_notes_limit_exceeded",
          ...limitExceeded,
        };
      }
      if (text) {
        await writeTextAtomic(notesPath, proposedContent, { mode: 0o600 });
      } else {
        await fs.rm(notesPath, { force: true });
      }
      const inspection = await inspectProjectSkillBundle(staged.bundlePath);
      const scan = await scanProjectSkillBundle(staged.bundlePath);
      rollbackPath = await commitStagedBundle(staged.bundlePath, ref, true);
      const metadata = await getProjectSkill(ref);
      if (!metadata) {
        throw new Error("project_skill_note_write_failed");
      }
      await appendAudit({
        action: "note",
        projectIds: [ref.projectId],
        destination: ref,
        inspection,
        scan: compactScan(scan),
      });
      if (rollbackPath) {
        await fs.rm(rollbackPath, { recursive: true, force: true }).catch(() => undefined);
      }
      emitProjectSkillsChanged([ref]);
      return { written: true, cleared: !text };
    } catch (error) {
      if (rollbackPath && (await lstatOrNull(rollbackPath))) {
        const targetPath = resolveProjectSkillDirectory(ref);
        await fs.rm(targetPath, { recursive: true, force: true }).catch(() => undefined);
        await fs.rename(rollbackPath, targetPath).catch(() => undefined);
      }
      throw error;
    } finally {
      await fs.rm(staged.operationRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  });
}

export async function writeProjectSkillsConfig(
  projectIdValue: string,
  configValue: ProjectSkillsConfig,
): Promise<ProjectSkillsConfig> {
  return await withMutation(async () => {
    const projectId = assertProjectId(projectIdValue);
    requireRegisteredProject(projectId);
    const config = normalizeProjectSkillsConfig(configValue);
    await validateConfigReferences(projectId, config);
    const previous = await readProjectSkillsConfigInternal(projectId);
    await writeProjectSkillsConfigInternal(projectId, config);
    try {
      await appendAudit({ action: "visibility", projectIds: [projectId] });
      emitProjectsChanged({ action: "skills_changed", projectId, projectIds: [projectId] });
      return config;
    } catch (error) {
      await writeProjectSkillsConfigInternal(projectId, previous).catch(() => undefined);
      throw error;
    }
  });
}

export async function setProjectSkillVisibility(input: {
  projectId: string;
  name: string;
  visibility: ProjectSkillVisibility;
}): Promise<ProjectSkillsConfig> {
  return await withMutation(async () => {
    const projectId = assertProjectId(input.projectId);
    requireRegisteredProject(projectId);
    const name = assertProjectSkillName(input.name);
    const visibility = assertProjectSkillVisibility(input.visibility);
    const resolved = await resolveProjectSkill(projectId, name);
    if (!resolved) {
      throw new Error("project_skill_not_found");
    }
    assertVisibilityForLibrary(resolved.library, visibility);
    const current = await readProjectSkillsConfigInternal(projectId);
    const next = nextVisibilityConfig(current, name, visibility);
    await writeProjectSkillsConfigInternal(projectId, next);
    const ref = { projectId, library: resolved.library, name } satisfies ProjectSkillRef;
    try {
      await appendAudit({ action: "visibility", projectIds: [projectId], destination: ref });
      emitProjectSkillsChanged([ref]);
      return next;
    } catch (error) {
      await writeProjectSkillsConfigInternal(projectId, current).catch(() => undefined);
      throw error;
    }
  });
}

async function stageExistingBundle(
  ref: ProjectSkillRef,
  label: string,
  destinationName = ref.name,
): Promise<{
  operationRoot: string;
  bundlePath: string;
  inspection: BundleInspection;
  scan: SkillScanSummary;
}> {
  const sourcePath = resolveProjectSkillDirectory(ref);
  if (!(await lstatOrNull(sourcePath))) {
    throw new Error("project_skill_not_found");
  }
  await inspectProjectSkillBundle(sourcePath);
  await assertProjectSkillBundleName(sourcePath, ref.name);
  const operationRoot = await makeStageDirectory(label);
  const bundlePath = path.join(operationRoot, "bundle");
  try {
    await fs.cp(sourcePath, bundlePath, { recursive: true, errorOnExist: true, force: false });
    await renameProjectSkillBundle(bundlePath, ref.name, destinationName);
    const inspection = await inspectProjectSkillBundle(bundlePath);
    const scan = await scanProjectSkillBundle(bundlePath);
    return { operationRoot, bundlePath, inspection, scan };
  } catch (error) {
    await fs.rm(operationRoot, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

export async function copyProjectSkill(inputValue: ProjectSkillCopyInput): Promise<ProjectSkillMetadata> {
  return await withMutation(async () => {
    const source = normalizeProjectSkillRef(inputValue.source);
    const destination = normalizeProjectSkillRef(inputValue.destination);
    const staged = await stageExistingBundle(source, "copy", destination.name);
    let committed = false;
    try {
      await commitStagedBundle(staged.bundlePath, destination, false);
      committed = true;
      const metadata = await getProjectSkill(destination);
      if (!metadata) {
        throw new Error("project_skill_copy_failed");
      }
      await appendAudit({
        action: "copy",
        projectIds: [...new Set([source.projectId, destination.projectId])],
        source,
        destination,
        inspection: staged.inspection,
        scan: compactScan(staged.scan),
      });
      emitProjectSkillsChanged([source, destination]);
      return metadata;
    } catch (error) {
      if (committed) {
        await fs.rm(resolveProjectSkillDirectory(destination), { recursive: true, force: true }).catch(() => undefined);
        await pruneEmptyProjectContentRoot(destination.projectId).catch(() => undefined);
      }
      throw error;
    } finally {
      await fs.rm(staged.operationRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  });
}

export async function moveProjectSkill(inputValue: ProjectSkillMoveInput): Promise<ProjectSkillMetadata> {
  return await withMutation(async () => {
    const source = normalizeProjectSkillRef(inputValue.source);
    const destination = normalizeProjectSkillRef(inputValue.destination);
    if (projectSkillEntityId(source) === projectSkillEntityId(destination)) {
      const existing = await getProjectSkill(source);
      if (!existing) {
        throw new Error("project_skill_not_found");
      }
      return existing;
    }
    const sourceMetadata = await getProjectSkill(source);
    if (!sourceMetadata) {
      throw new Error("project_skill_not_found");
    }
    if (await refExists(destination)) {
      throw new Error("project_skill_exists");
    }
    await assertNoCrossLibraryCollision(destination);
    const sourcePath = resolveProjectSkillDirectory(source);
    const destinationPath = resolveProjectSkillDirectory(destination);
    await inspectProjectSkillBundle(sourcePath);
    await assertProjectSkillBundleName(sourcePath, source.name);
    const scan = await scanProjectSkillBundle(sourcePath);
    const inspection = await inspectProjectSkillBundle(sourcePath);
    const sourceConfig = await readProjectSkillsConfigInternal(source.projectId);
    const destinationConfig =
      source.projectId === destination.projectId
        ? sourceConfig
        : await readProjectSkillsConfigInternal(destination.projectId);
    await fs.mkdir(path.dirname(destinationPath), { recursive: true, mode: 0o700 });
    await fs.rename(sourcePath, destinationPath);
    let renamedBundle = false;
    try {
      renamedBundle = await renameProjectSkillBundle(destinationPath, source.name, destination.name);
      const sourceNext = {
        version: PROJECT_SKILLS_CONFIG_VERSION,
        forceLoaded: sourceConfig.forceLoaded.filter((name) => name !== source.name),
        hinted: sourceConfig.hinted.filter((name) => name !== source.name),
      } satisfies ProjectSkillsConfig;
      const destinationNext =
        source.projectId === destination.projectId
          ? sourceNext
          : ({
              version: PROJECT_SKILLS_CONFIG_VERSION,
              forceLoaded: [...destinationConfig.forceLoaded],
              hinted: [...destinationConfig.hinted],
            } satisfies ProjectSkillsConfig);
      if (destination.library === "skills") {
        if (sourceMetadata.visibility === "force") {
          destinationNext.forceLoaded.push(destination.name);
        }
        if (sourceMetadata.visibility === "hint") {
          destinationNext.hinted.push(destination.name);
        }
      }
      await writeProjectSkillsConfigInternal(source.projectId, normalizeProjectSkillsConfig(sourceNext));
      if (destination.projectId !== source.projectId) {
        await writeProjectSkillsConfigInternal(destination.projectId, normalizeProjectSkillsConfig(destinationNext));
      } else {
        await writeProjectSkillsConfigInternal(destination.projectId, normalizeProjectSkillsConfig(destinationNext));
      }
      await pruneEmptyProjectContentRoot(source.projectId);
      const metadata = await getProjectSkill(destination);
      if (!metadata) {
        throw new Error("project_skill_move_failed");
      }
      await appendAudit({
        action: "move",
        projectIds: [...new Set([source.projectId, destination.projectId])],
        source,
        destination,
        inspection,
        scan: compactScan(scan),
      });
      emitProjectSkillsChanged([source, destination]);
      return metadata;
    } catch (error) {
      if (renamedBundle) {
        await renameProjectSkillBundle(destinationPath, destination.name, source.name).catch(() => undefined);
      }
      await fs.mkdir(path.dirname(sourcePath), { recursive: true, mode: 0o700 }).catch(() => undefined);
      await fs.rename(destinationPath, sourcePath).catch(() => undefined);
      await writeProjectSkillsConfigInternal(source.projectId, sourceConfig).catch(() => undefined);
      if (destination.projectId !== source.projectId) {
        await writeProjectSkillsConfigInternal(destination.projectId, destinationConfig).catch(() => undefined);
      }
      throw error;
    }
  });
}

function resolveTrashDirectory(trashId: string): string {
  if (!TRASH_ID_PATTERN.test(trashId)) {
    throw new Error("invalid_project_skill_trash_id");
  }
  const trashRoot = path.join(resolveProjectSkillsSystemRoot(), "trash");
  const trashDirectory = path.resolve(trashRoot, trashId);
  if (!isPathInside(trashRoot, trashDirectory)) {
    throw new Error("project_skill_path_escape");
  }
  return trashDirectory;
}

export async function trashProjectSkill(refValue: ProjectSkillRef): Promise<ProjectSkillTrashRecord> {
  return await withMutation(async () => {
    const ref = normalizeProjectSkillRef(refValue);
    const metadata = await getProjectSkill(ref);
    if (!metadata) {
      throw new Error("project_skill_not_found");
    }
    const sourcePath = resolveProjectSkillDirectory(ref);
    const inspection = await inspectProjectSkillBundle(sourcePath);
    await assertProjectSkillBundleName(sourcePath, ref.name);
    const scan = await scanProjectSkillBundle(sourcePath);
    const previousConfig = await readProjectSkillsConfigInternal(ref.projectId);
    const record: ProjectSkillTrashRecord = {
      trashId: randomUUID(),
      source: ref,
      visibility: metadata.visibility,
      trashedAt: new Date().toISOString(),
    };
    const trashDirectory = resolveTrashDirectory(record.trashId);
    const bundlePath = path.join(trashDirectory, "bundle");
    await fs.mkdir(path.dirname(trashDirectory), { recursive: true, mode: 0o700 });
    await fs.mkdir(trashDirectory, { recursive: false, mode: 0o700 });
    await fs.writeFile(path.join(trashDirectory, "record.json"), `${JSON.stringify(record, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
      flag: "wx",
    });
    try {
      await fs.rename(sourcePath, bundlePath);
      await removeNameFromVisibility(ref.projectId, ref.name);
      await appendAudit({
        action: "trash",
        projectIds: [ref.projectId],
        source: ref,
        trashId: record.trashId,
        inspection,
        scan: compactScan(scan),
      });
      emitProjectSkillsChanged([ref]);
      return record;
    } catch (error) {
      if (await lstatOrNull(bundlePath)) {
        await fs.mkdir(path.dirname(sourcePath), { recursive: true, mode: 0o700 }).catch(() => undefined);
        await fs.rename(bundlePath, sourcePath).catch(() => undefined);
      }
      await writeProjectSkillsConfigInternal(ref.projectId, previousConfig).catch(() => undefined);
      await fs.rm(trashDirectory, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
  });
}

async function readTrashRecord(trashId: string): Promise<ProjectSkillTrashRecord> {
  const trashDirectory = resolveTrashDirectory(trashId);
  const recordPath = path.join(trashDirectory, "record.json");
  const stat = await lstatOrNull(recordPath);
  if (!stat?.isFile() || stat.isSymbolicLink() || stat.nlink > 1 || stat.size > 64 * 1024) {
    throw new Error("project_skill_trash_not_found");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(await fs.readFile(recordPath, "utf8"));
  } catch {
    throw new Error("invalid_project_skill_trash_record");
  }
  const value = parsed as Partial<ProjectSkillTrashRecord>;
  if (value.trashId !== trashId || typeof value.trashedAt !== "string") {
    throw new Error("invalid_project_skill_trash_record");
  }
  const source = normalizeProjectSkillRef(value.source as ProjectSkillRef, false);
  if (!PROJECT_SKILL_VISIBILITIES.includes(value.visibility as ProjectSkillVisibility)) {
    throw new Error("invalid_project_skill_trash_record");
  }
  return {
    trashId,
    source,
    visibility: value.visibility as ProjectSkillVisibility,
    trashedAt: value.trashedAt,
  };
}

export async function restoreTrashedProjectSkill(
  input: RestoreTrashedProjectSkillInput,
): Promise<ProjectSkillMetadata> {
  return await withMutation(async () => {
    const record = await readTrashRecord(input.trashId);
    const destination = normalizeProjectSkillRef(input.destination ?? record.source);
    if (await refExists(destination)) {
      throw new Error("project_skill_exists");
    }
    await assertNoCrossLibraryCollision(destination);
    const trashDirectory = resolveTrashDirectory(record.trashId);
    const bundlePath = path.join(trashDirectory, "bundle");
    const inspection = await inspectProjectSkillBundle(bundlePath);
    await assertProjectSkillBundleName(bundlePath, record.source.name);
    const scan = await scanProjectSkillBundle(bundlePath);
    const destinationPath = resolveProjectSkillDirectory(destination);
    const previousConfig = await readProjectSkillsConfigInternal(destination.projectId);
    await fs.mkdir(path.dirname(destinationPath), { recursive: true, mode: 0o700 });
    await fs.rename(bundlePath, destinationPath);
    let renamedBundle = false;
    try {
      renamedBundle = await renameProjectSkillBundle(destinationPath, record.source.name, destination.name);
      if (destination.library === "skills" && (record.visibility === "force" || record.visibility === "hint")) {
        const next = {
          version: PROJECT_SKILLS_CONFIG_VERSION,
          forceLoaded: previousConfig.forceLoaded.filter((name) => name !== destination.name),
          hinted: previousConfig.hinted.filter((name) => name !== destination.name),
        } satisfies ProjectSkillsConfig;
        (record.visibility === "force" ? next.forceLoaded : next.hinted).push(destination.name);
        await writeProjectSkillsConfigInternal(destination.projectId, normalizeProjectSkillsConfig(next));
      }
      const metadata = await getProjectSkill(destination);
      if (!metadata) {
        throw new Error("project_skill_restore_failed");
      }
      await appendAudit({
        action: "restore",
        projectIds: [destination.projectId],
        destination,
        trashId: record.trashId,
        inspection,
        scan: compactScan(scan),
      });
      await fs.rm(trashDirectory, { recursive: true, force: true });
      emitProjectSkillsChanged([destination]);
      return metadata;
    } catch (error) {
      if (renamedBundle) {
        await renameProjectSkillBundle(destinationPath, destination.name, record.source.name).catch(() => undefined);
      }
      await fs.rename(destinationPath, bundlePath).catch(() => undefined);
      await writeProjectSkillsConfigInternal(destination.projectId, previousConfig).catch(() => undefined);
      throw error;
    }
  });
}

export async function deleteProjectSkillPermanently(refValue: ProjectSkillRef): Promise<void> {
  await withMutation(async () => {
    const ref = normalizeProjectSkillRef(refValue);
    const sourcePath = resolveProjectSkillDirectory(ref);
    const inspection = await inspectProjectSkillBundle(sourcePath);
    await assertProjectSkillBundleName(sourcePath, ref.name);
    const scan = await scanProjectSkillBundle(sourcePath);
    const operationRoot = await makeStageDirectory("delete");
    const tombstonePath = path.join(operationRoot, "bundle");
    const previousConfig = await readProjectSkillsConfigInternal(ref.projectId);
    try {
      await fs.rename(sourcePath, tombstonePath);
      await removeNameFromVisibility(ref.projectId, ref.name);
      await appendAudit({
        action: "delete",
        projectIds: [ref.projectId],
        source: ref,
        inspection,
        scan: compactScan(scan),
      });
      await fs.rm(operationRoot, { recursive: true, force: true });
      emitProjectSkillsChanged([ref]);
    } catch (error) {
      if (await lstatOrNull(tombstonePath)) {
        await fs.mkdir(path.dirname(sourcePath), { recursive: true, mode: 0o700 }).catch(() => undefined);
        await fs.rename(tombstonePath, sourcePath).catch(() => undefined);
      }
      await writeProjectSkillsConfigInternal(ref.projectId, previousConfig).catch(() => undefined);
      await fs.rm(operationRoot, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
  });
}
