import syncFs from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  isSamePath,
  playerOneWorkspaceStatePath,
  resolvePlayerOneConfigHome,
  resolvePlayerOneConfigPath,
} from "../canon/paths.js";
import { agentFilesEnabled, listAgentEntryFiles } from "../config/agent-files.js";
import { readConfigSourceForProjection } from "../config/io.js";
import type { PlayerOneConfig } from "../config/types.js";
import { FALLBACK_AGENT_ID } from "../gateway/http-utils.js";
import { openBoundaryFile } from "../infra/boundary-file-read.js";
import { runCommandWithTimeout } from "../process/exec.js";
import { isCronSessionKey, isSubagentSessionKey, normalizeAgentId } from "../routing/session-key.js";
import { resolveUserPath } from "../utils.js";
import { readHarnessAgentState } from "./agent-harness/execution-kind.js";
import { resolveAgentWorkspaceDir, resolveDefaultAgentId } from "./agent-scope.js";
import { removeWorkspaceBootstrapFile } from "./workspace-bootstrap-file.js";
import { resolveWorkspaceTemplateDir } from "./workspace-templates.js";

export function resolveDefaultAgentWorkspaceDir(
  env: NodeJS.ProcessEnv = process.env,
  homedir: () => string = os.homedir,
): string {
  const configHome = resolvePlayerOneConfigHome(env, homedir);
  const profile = env.PLAYER_ONE_PROFILE?.trim();
  if (profile && profile.toLowerCase() !== "default") {
    return path.join(configHome, `workspace-${profile}`);
  }
  return path.join(configHome, "workspace");
}

export const DEFAULT_AGENT_WORKSPACE_DIR = resolveDefaultAgentWorkspaceDir();
export const DEFAULT_AGENTS_FILENAME = "AGENTS.md";
export const DEFAULT_ROLE_FILENAME = "ROLE.md";
export const DEFAULT_USER_FILENAME = "USER.md";
export const DEFAULT_SENTRY_FILENAME = "SENTRY.md";
// Deprecated, no longer seeded, read, or runtime-loaded -- kept only so the type
// union + platform-tests/fixtures below can still name them.
export const DEFAULT_SOUL_FILENAME = "SOUL.md";
export const DEFAULT_TOOLS_FILENAME = "TOOLS.md";
/** Legacy Sentry checklist filename (pre-rename). Still read for back-compat. */
export const LEGACY_SENTRY_FILENAME = "HEARTBEAT.md";
/**
 * Seed content for a fresh SENTRY.md. Inlined (not loaded from the packaged
 * bootstrap-templates dir) on purpose: it is a one-line dormant stub, and a
 * runtime-critical template loaded from disk was fragile -- it broke agent
 * provisioning when the template file was renamed/removed or a deploy did not
 * ship it. Keeping it in code means it always ships with the bundle.
 */
export const DEFAULT_SENTRY_TEMPLATE =
  "# SENTRY.md -- your ambient checklist. Empty (or comments only) means Sentry is off; add a task line to arm it.\n";
export const DEFAULT_BOOTSTRAP_FILENAME = "BOOTSTRAP.md";
export const DEFAULT_MEMORY_FILENAME = "MEMORY.md";
export const DEFAULT_MEMORY_ALT_FILENAME = "memory.md";
const WORKSPACE_STATE_VERSION = 1;

const workspaceTemplateCache = new Map<string, Promise<string>>();
let gitAvailabilityPromise: Promise<boolean> | null = null;
const MAX_WORKSPACE_BOOTSTRAP_FILE_BYTES = 2 * 1024 * 1024;

// File content cache keyed by stable file identity to avoid stale reads.
const workspaceFileCache = new Map<string, { content: string; identity: string }>();

/**
 * Read workspace files via boundary-safe open and cache by inode/dev/size/mtime identity.
 */
type WorkspaceGuardedReadResult =
  | { ok: true; content: string }
  | { ok: false; reason: "path" | "validation" | "io"; error?: unknown };

function workspaceFileIdentity(stat: syncFs.Stats, canonicalPath: string): string {
  return `${canonicalPath}|${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}`;
}

async function readWorkspaceFileWithGuards(params: {
  filePath: string;
  workspaceDir: string;
}): Promise<WorkspaceGuardedReadResult> {
  const opened = await openBoundaryFile({
    absolutePath: params.filePath,
    rootPath: params.workspaceDir,
    boundaryLabel: "workspace root",
    maxBytes: MAX_WORKSPACE_BOOTSTRAP_FILE_BYTES,
  });
  if (!opened.ok) {
    workspaceFileCache.delete(params.filePath);
    return opened;
  }

  const identity = workspaceFileIdentity(opened.stat, opened.path);
  const cached = workspaceFileCache.get(params.filePath);
  if (cached && cached.identity === identity) {
    syncFs.closeSync(opened.fd);
    return { ok: true, content: cached.content };
  }

  try {
    const content = syncFs.readFileSync(opened.fd, "utf-8");
    workspaceFileCache.set(params.filePath, { content, identity });
    return { ok: true, content };
  } catch (error) {
    workspaceFileCache.delete(params.filePath);
    return { ok: false, reason: "io", error };
  } finally {
    syncFs.closeSync(opened.fd);
  }
}

function stripFrontMatter(content: string): string {
  if (!content.startsWith("---")) {
    return content;
  }
  const endIndex = content.indexOf("\n---", 3);
  if (endIndex === -1) {
    return content;
  }
  const start = endIndex + "\n---".length;
  let trimmed = content.slice(start);
  trimmed = trimmed.replace(/^\s+/, "");
  return trimmed;
}

/** A workspace template as a workspace is seeded with it, front matter removed; cached per process. */
export async function loadTemplate(name: string): Promise<string> {
  const cached = workspaceTemplateCache.get(name);
  if (cached) {
    return cached;
  }

  const pending = (async () => {
    const templateDir = await resolveWorkspaceTemplateDir();
    const templatePath = path.join(templateDir, name);
    try {
      const content = await fs.readFile(templatePath, "utf-8");
      return stripFrontMatter(content);
    } catch {
      throw new Error(
        `Missing workspace template: ${name} (${templatePath}). Ensure the bootstrap-templates directory is packaged into dist.`,
      );
    }
  })();

  workspaceTemplateCache.set(name, pending);
  try {
    return await pending;
  } catch (error) {
    workspaceTemplateCache.delete(name);
    throw error;
  }
}

// Keep the legacy SOUL/TOOLS names in the type union even though
// the runtime allowlist (VALID_BOOTSTRAP_NAMES, loadWorkspaceBootstrapFiles
// entries) no longer loads them (see commit 26029f9cae). Tests and old
// fixtures still reference these names, and the type widening keeps them
// nameable without re-enabling runtime processing.
export type WorkspaceBootstrapFileName =
  | typeof DEFAULT_AGENTS_FILENAME
  | typeof DEFAULT_ROLE_FILENAME
  | typeof DEFAULT_SOUL_FILENAME
  | typeof DEFAULT_TOOLS_FILENAME
  | typeof DEFAULT_USER_FILENAME
  | typeof DEFAULT_SENTRY_FILENAME
  | typeof LEGACY_SENTRY_FILENAME
  | typeof DEFAULT_BOOTSTRAP_FILENAME
  | typeof DEFAULT_MEMORY_FILENAME
  | typeof DEFAULT_MEMORY_ALT_FILENAME;

export type WorkspaceBootstrapFile = {
  name: WorkspaceBootstrapFileName;
  path: string;
  content?: string;
  missing: boolean;
};

export type ExtraBootstrapLoadDiagnosticCode = "invalid-bootstrap-filename" | "missing" | "security" | "io";

export type ExtraBootstrapLoadDiagnostic = {
  path: string;
  reason: ExtraBootstrapLoadDiagnosticCode;
  detail: string;
};

type WorkspaceSetupState = {
  version: typeof WORKSPACE_STATE_VERSION;
  bootstrapSeededAt?: string;
  setupCompletedAt?: string;
};

/**
 * Set of recognized bootstrap filenames for runtime validation. No USER.md:
 * what an agent knows about the operator comes from their contact card
 * (`agents/prompt/operator-section.ts`), and a USER.md left in a workspace is
 * never loaded (operator ruling, 2026-09-23).
 */
const VALID_BOOTSTRAP_NAMES: ReadonlySet<string> = new Set([
  DEFAULT_AGENTS_FILENAME,
  DEFAULT_ROLE_FILENAME,
  DEFAULT_SENTRY_FILENAME,
  DEFAULT_BOOTSTRAP_FILENAME,
  DEFAULT_MEMORY_FILENAME,
  DEFAULT_MEMORY_ALT_FILENAME,
]);

async function writeFileIfMissing(filePath: string, content: string): Promise<boolean> {
  try {
    await fs.writeFile(filePath, content, {
      encoding: "utf-8",
      flag: "wx",
    });
    return true;
  } catch (err) {
    const anyErr = err as { code?: string };
    if (anyErr.code !== "EEXIST") {
      throw err;
    }
    return false;
  }
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Keep an unfinished first-run playbook current.
 *
 * BOOTSTRAP.md is the platform's, not the operator's: it is seeded once and
 * followed until `onboarding_complete` removes it. A workspace seeded by an
 * older build whose operator never finished onboarding would otherwise follow
 * the old steps for ever: before 0.3.257 they wrote what the operator said
 * about themselves to USER.md, which nothing reads any more, so a person who
 * came back to finish setting up got an empty contact card and no language
 * for their voice notes. So while setup is not complete, a copy that differs
 * from this build's template is replaced by it. Skipped when this build has
 * no template (a source build that never generated it), and never fatal: the
 * old playbook still finishes onboarding.
 */
async function refreshUnfinishedBootstrap(bootstrapPath: string): Promise<void> {
  let template: string;
  try {
    template = await loadTemplate(DEFAULT_BOOTSTRAP_FILENAME);
  } catch {
    return;
  }
  try {
    const current = await fs.readFile(bootstrapPath, "utf-8");
    if (current === template) {
      return;
    }
    const temporary = `${bootstrapPath}.${process.pid}.tmp`;
    await fs.writeFile(temporary, template, "utf-8");
    await fs.rename(temporary, bootstrapPath);
  } catch (err) {
    console.warn(
      `[workspace] could not refresh an unfinished BOOTSTRAP.md: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

const resolveWorkspaceStatePath = playerOneWorkspaceStatePath;

function parseWorkspaceSetupState(raw: string): WorkspaceSetupState | null {
  try {
    const parsed = JSON.parse(raw) as {
      bootstrapSeededAt?: unknown;
      setupCompletedAt?: unknown;
      onboardingCompletedAt?: unknown;
    };
    if (!parsed || typeof parsed !== "object") {
      return null;
    }
    const legacyCompletedAt =
      typeof parsed.onboardingCompletedAt === "string" ? parsed.onboardingCompletedAt : undefined;
    return {
      version: WORKSPACE_STATE_VERSION,
      bootstrapSeededAt: typeof parsed.bootstrapSeededAt === "string" ? parsed.bootstrapSeededAt : undefined,
      setupCompletedAt: typeof parsed.setupCompletedAt === "string" ? parsed.setupCompletedAt : legacyCompletedAt,
    };
  } catch {
    return null;
  }
}

async function readWorkspaceSetupState(statePath: string): Promise<WorkspaceSetupState> {
  try {
    const raw = await fs.readFile(statePath, "utf-8");
    const parsed = parseWorkspaceSetupState(raw);
    if (
      parsed &&
      raw.includes('"onboardingCompletedAt"') &&
      !raw.includes('"setupCompletedAt"') &&
      parsed.setupCompletedAt
    ) {
      await writeWorkspaceSetupState(statePath, parsed);
    }
    return parsed ?? { version: WORKSPACE_STATE_VERSION };
  } catch (err) {
    const anyErr = err as { code?: string };
    if (anyErr.code !== "ENOENT") {
      throw err;
    }
    return {
      version: WORKSPACE_STATE_VERSION,
    };
  }
}

async function readWorkspaceSetupStateForDir(dir: string): Promise<WorkspaceSetupState> {
  const statePath = resolveWorkspaceStatePath(resolveUserPath(dir));
  return await readWorkspaceSetupState(statePath);
}

export async function isWorkspaceSetupCompleted(dir: string): Promise<boolean> {
  const state = await readWorkspaceSetupStateForDir(dir);
  return typeof state.setupCompletedAt === "string" && state.setupCompletedAt.trim().length > 0;
}

async function writeWorkspaceSetupState(statePath: string, state: WorkspaceSetupState): Promise<void> {
  await fs.mkdir(path.dirname(statePath), { recursive: true });
  const payload = `${JSON.stringify(state, null, 2)}\n`;
  const tmpPath = `${statePath}.tmp-${process.pid}-${Date.now().toString(36)}`;
  try {
    await fs.writeFile(tmpPath, payload, { encoding: "utf-8" });
    await fs.rename(tmpPath, statePath);
  } catch (err) {
    await fs.unlink(tmpPath).catch(() => {});
    throw err;
  }
}

async function hasGitRepo(dir: string): Promise<boolean> {
  try {
    await fs.stat(path.join(dir, ".git"));
    return true;
  } catch {
    return false;
  }
}

async function isGitAvailable(): Promise<boolean> {
  if (gitAvailabilityPromise) {
    return gitAvailabilityPromise;
  }

  gitAvailabilityPromise = (async () => {
    try {
      const result = await runCommandWithTimeout(["git", "--version"], { timeoutMs: 2_000 });
      return result.code === 0;
    } catch {
      return false;
    }
  })();

  return gitAvailabilityPromise;
}

async function ensureGitRepo(dir: string, isBrandNewWorkspace: boolean) {
  if (!isBrandNewWorkspace) {
    return;
  }
  if (await hasGitRepo(dir)) {
    return;
  }
  if (!(await isGitAvailable())) {
    return;
  }
  try {
    await runCommandWithTimeout(["git", "init"], { cwd: dir, timeoutMs: 10_000 });
  } catch {
    // Ignore git init failures; workspace creation should still succeed.
  }
}

// Process-lifetime memo of agent workspaces whose bootstrap has fully completed
// (setupCompletedAt). Lets ensureAgentWorkspace skip the ~16 per-turn PVC syscalls
// (9x fs.access + 6x writeFileIfMissing + state read + ensureGitRepo) for an
// established workspace. Process-lifetime only: a restart re-verifies from disk, and
// any workspace that has NOT reached its terminal setup state stays un-memoised so
// the bootstrap->seeded->completed state machine keeps advancing each turn.
const workspaceBootstrapEnsured = new Set<string>();

function readMainAgentTarget(): { id: string; workspace: string } | null {
  const configPath = resolvePlayerOneConfigPath();
  let cfg: PlayerOneConfig = {};
  try {
    syncFs.statSync(configPath);
    cfg = readConfigSourceForProjection(configPath) as PlayerOneConfig;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT" || syncFs.existsSync(configPath)) {
      return null;
    }
  }
  if (agentFilesEnabled() && listAgentEntryFiles().issues.length > 0) {
    return null;
  }
  const id = resolveDefaultAgentId(cfg);
  return { id, workspace: resolveAgentWorkspaceDir(cfg, id) };
}

export async function ensureAgentWorkspace(params: {
  dir?: string;
  ensureBootstrapFiles?: boolean;
  /**
   * Which agent this workspace belongs to. REQUIRED, and required for one
   * reason: the passthrough guard below reads it.
   *
   * It was optional, and not one of the eight call sites passed it, so the
   * guard never fired once -- every passthrough turn re-seeded AGENTS.md and
   * SENTRY.md, and the plugin's boot sweep was the only thing undoing it. An optional input that a guard depends on is a guard that is
   * off by default; making it required is what turns the eight sites into
   * compiler errors instead of a silent no-op.
   */
  agentId: string;
}): Promise<{
  dir: string;
  agentsPath?: string;
  heartbeatPath?: string;
  bootstrapPath?: string;
}> {
  const rawDir = params.dir?.trim() ? params.dir.trim() : DEFAULT_AGENT_WORKSPACE_DIR;
  const dir = resolveUserPath(rawDir);
  await fs.mkdir(dir, { recursive: true });

  // The passthrough agent (the runtime's tool-less fallback proxy) is bare by
  // design: its system prompt is stripped and it holds no tools. It must NEVER
  // carry workspace bootstrap files -- a seeded AGENTS.md is injected into the
  // wire prompt every turn, and on the Anthropic OAuth (Claude subscription)
  // path a large seeded AGENTS.md trips Anthropic's "third-party usage"
  // classifier, which bounces the request with a misleading "extra usage / plan
  // limits" 400. Never seed it, whatever the caller passes.
  //
  // A harness agent's home is not an Arc agent's workspace either: it holds
  // what its creation wrote (its AGENTS.md, a ROLE.md) and what people and the
  // agent put there, and its harness reads only those, through the hand-over
  // (agents/agent-harness/home.ts). Seeded here, a home with only an AGENTS.md
  // looked fresh and got main's onboarding playbook (BOOTSTRAP.md) and a
  // SENTRY.md on its first turn (Frank, 21 Nov 2026). Decided here, from its harness row, for every caller;
  // a row that cannot be read seeds nothing this turn (review L4).
  if (
    !params.ensureBootstrapFiles ||
    params.agentId === FALLBACK_AGENT_ID ||
    readHarnessAgentState(params.agentId) !== "ordinary"
  ) {
    return { dir };
  }

  const agentsPath = path.join(dir, DEFAULT_AGENTS_FILENAME);
  // Read only to recognise a workspace set up before USER.md was retired;
  // never written (operator ruling, 2026-09-23).
  const userPath = path.join(dir, DEFAULT_USER_FILENAME);
  const heartbeatPath = path.join(dir, DEFAULT_SENTRY_FILENAME);
  const bootstrapPath = path.join(dir, DEFAULT_BOOTSTRAP_FILENAME);
  const statePath = resolveWorkspaceStatePath(dir);

  // Established (setup-complete) workspace already verified this process: skip the
  // ~16 stat/write/git syscalls and return the (pure path.join) result directly.
  if (workspaceBootstrapEnsured.has(dir)) {
    return {
      dir,
      agentsPath,
      heartbeatPath,
      bootstrapPath,
    };
  }

  // Only the install's main agent runs first-run onboarding (BOOTSTRAP.md).
  // When config cannot be read or another agent shares main's folder, skip only
  // BOOTSTRAP.md and setup-state handling so AGENTS.md and SENTRY.md still seed.
  const mainTarget = readMainAgentTarget();
  const trimmedAgentId = params.agentId.trim();
  const isMainAgent =
    mainTarget !== null && trimmedAgentId.length > 0 && normalizeAgentId(trimmedAgentId) === mainTarget.id;
  const skipBootstrapHandling = mainTarget === null || (!isMainAgent && isSamePath(dir, mainTarget.workspace));

  const isBrandNewWorkspace = await (async () => {
    const templatePaths = [agentsPath, userPath, heartbeatPath];
    const userContentPaths = [
      path.join(dir, "memory"),
      path.join(dir, DEFAULT_MEMORY_FILENAME),
      path.join(dir, ".git"),
    ];
    const paths = [...templatePaths, ...userContentPaths];
    const existing = await Promise.all(
      paths.map(async (p) => {
        try {
          await fs.access(p);
          return true;
        } catch {
          return false;
        }
      }),
    );
    return existing.every((v) => !v);
  })();

  const agentsTemplate = await loadTemplate(DEFAULT_AGENTS_FILENAME);
  const heartbeatTemplate = DEFAULT_SENTRY_TEMPLATE;
  // SOUL.md / TOOLS.md / IDENTITY.md / USER.md are not seeded or read: identity
  // and personality live in ROLE.md, tool guidance in AGENTS.md, and what an
  // agent knows about the operator on the operator's contact card.
  await writeFileIfMissing(agentsPath, agentsTemplate);
  await writeFileIfMissing(heartbeatPath, heartbeatTemplate);

  let state: WorkspaceSetupState = { version: WORKSPACE_STATE_VERSION };
  let stateDirty = false;
  if (!skipBootstrapHandling) {
    state = await readWorkspaceSetupState(statePath);
    const markState = (next: Partial<WorkspaceSetupState>) => {
      state = { ...state, ...next };
      stateDirty = true;
    };
    const nowIso = () => new Date().toISOString();

    let bootstrapExists = await fileExists(bootstrapPath);
    if (!isMainAgent) {
      if (!state.setupCompletedAt) {
        if (bootstrapExists && state.bootstrapSeededAt) {
          try {
            await removeWorkspaceBootstrapFile(dir);
            workspaceFileCache.delete(bootstrapPath);
            markState({ setupCompletedAt: nowIso() });
          } catch (err) {
            console.warn(
              `[workspace] could not remove seeded BOOTSTRAP.md: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        } else {
          markState({ setupCompletedAt: nowIso() });
        }
      }
    } else {
      if (!state.bootstrapSeededAt && bootstrapExists) {
        markState({ bootstrapSeededAt: nowIso() });
      }

      if (!state.setupCompletedAt && state.bootstrapSeededAt && !bootstrapExists) {
        markState({ setupCompletedAt: nowIso() });
      }

      if (!state.bootstrapSeededAt && !state.setupCompletedAt && !bootstrapExists) {
        // Legacy migration path: if user-content indicators exist, treat setup as
        // complete and avoid recreating BOOTSTRAP for already-configured
        // workspaces. A USER.md is one of them: nothing seeds it any more, so one
        // present was left by an install that had set this workspace up.
        const hasUserContent = await (async () => {
          const indicators = [
            path.join(dir, "memory"),
            path.join(dir, DEFAULT_MEMORY_FILENAME),
            path.join(dir, ".git"),
            userPath,
          ];
          for (const indicator of indicators) {
            try {
              await fs.access(indicator);
              return true;
            } catch {
              // continue
            }
          }
          return false;
        })();
        if (hasUserContent) {
          markState({ setupCompletedAt: nowIso() });
        } else {
          // BOOTSTRAP.md is generated from deploy/templates at build (and seeded by
          // docker-setup on the container). If the packaged template is absent --
          // e.g. a source/dev build that never ran the generate step -- skip seeding
          // it rather than crash; the onboarding gate still shows, there's just no
          // playbook file until one is provided.
          let bootstrapTemplate: string | null = null;
          try {
            bootstrapTemplate = await loadTemplate(DEFAULT_BOOTSTRAP_FILENAME);
          } catch (err) {
            console.warn(
              `[workspace] BOOTSTRAP template unavailable; skipping bootstrap seed: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
          if (bootstrapTemplate != null) {
            const wroteBootstrap = await writeFileIfMissing(bootstrapPath, bootstrapTemplate);
            if (!wroteBootstrap) {
              bootstrapExists = await fileExists(bootstrapPath);
            } else {
              bootstrapExists = true;
            }
            if (bootstrapExists && !state.bootstrapSeededAt) {
              markState({ bootstrapSeededAt: nowIso() });
            }
          }
        }
      }

      if (!state.setupCompletedAt && bootstrapExists) {
        await refreshUnfinishedBootstrap(bootstrapPath);
      }
    }
  }

  if (stateDirty) {
    await writeWorkspaceSetupState(statePath, state);
  }
  await ensureGitRepo(dir, isBrandNewWorkspace && !skipBootstrapHandling);

  // Memoise only terminal-state workspaces: once setup is complete the ensure block
  // is pure waste on every subsequent turn. Pre-terminal workspaces stay un-memoised
  // so bootstrap recreation + state transitions keep running until setup completes.
  if (state.setupCompletedAt) {
    workspaceBootstrapEnsured.add(dir);
  }

  return {
    dir,
    agentsPath,
    heartbeatPath,
    bootstrapPath,
  };
}

async function resolveMemoryBootstrapEntry(
  resolvedDir: string,
): Promise<{ name: WorkspaceBootstrapFileName; filePath: string } | null> {
  // Prefer MEMORY.md; fall back to memory.md only when absent.
  // Checking both and deduplicating via realpath is unreliable on case-insensitive
  // file systems mounted in Docker (e.g. macOS volumes), where both names pass
  // fs.access() but realpath does not normalise case through the mount layer,
  // causing the same content to be injected twice and wasting tokens.
  for (const name of [DEFAULT_MEMORY_FILENAME, DEFAULT_MEMORY_ALT_FILENAME] as const) {
    const filePath = path.join(resolvedDir, name);
    try {
      await fs.access(filePath);
      return { name, filePath };
    } catch {
      // try next candidate
    }
  }
  return null;
}

export async function loadWorkspaceBootstrapFiles(dir: string): Promise<WorkspaceBootstrapFile[]> {
  const resolvedDir = resolveUserPath(dir);

  const entries: Array<{
    name: WorkspaceBootstrapFileName;
    filePath: string;
  }> = [
    {
      name: DEFAULT_AGENTS_FILENAME,
      filePath: path.join(resolvedDir, DEFAULT_AGENTS_FILENAME),
    },
    {
      name: DEFAULT_ROLE_FILENAME,
      filePath: path.join(resolvedDir, DEFAULT_ROLE_FILENAME),
    },
    {
      name: DEFAULT_SENTRY_FILENAME,
      filePath: path.join(resolvedDir, DEFAULT_SENTRY_FILENAME),
    },
    {
      name: DEFAULT_BOOTSTRAP_FILENAME,
      filePath: path.join(resolvedDir, DEFAULT_BOOTSTRAP_FILENAME),
    },
  ];

  const memoryEntry = await resolveMemoryBootstrapEntry(resolvedDir);
  if (memoryEntry) {
    entries.push(memoryEntry);
  }

  const result: WorkspaceBootstrapFile[] = [];
  for (const entry of entries) {
    const loaded = await readWorkspaceFileWithGuards({
      filePath: entry.filePath,
      workspaceDir: resolvedDir,
    });
    if (loaded.ok) {
      result.push({
        name: entry.name,
        path: entry.filePath,
        content: loaded.content,
        missing: false,
      });
    } else {
      result.push({ name: entry.name, path: entry.filePath, missing: true });
    }
  }
  return result;
}

const MINIMAL_BOOTSTRAP_ALLOWLIST = new Set([DEFAULT_AGENTS_FILENAME, DEFAULT_ROLE_FILENAME]);

export function filterBootstrapFilesForSession(
  files: WorkspaceBootstrapFile[],
  sessionKey?: string,
): WorkspaceBootstrapFile[] {
  if (!sessionKey || (!isSubagentSessionKey(sessionKey) && !isCronSessionKey(sessionKey))) {
    return files;
  }
  return files.filter((file) => MINIMAL_BOOTSTRAP_ALLOWLIST.has(file.name));
}

export async function loadExtraBootstrapFiles(dir: string, extraPatterns: string[]): Promise<WorkspaceBootstrapFile[]> {
  const loaded = await loadExtraBootstrapFilesWithDiagnostics(dir, extraPatterns);
  return loaded.files;
}

export async function loadExtraBootstrapFilesWithDiagnostics(
  dir: string,
  extraPatterns: string[],
): Promise<{
  files: WorkspaceBootstrapFile[];
  diagnostics: ExtraBootstrapLoadDiagnostic[];
}> {
  if (!extraPatterns.length) {
    return { files: [], diagnostics: [] };
  }
  const resolvedDir = resolveUserPath(dir);

  // Resolve glob patterns into concrete file paths
  const resolvedPaths = new Set<string>();
  for (const pattern of extraPatterns) {
    if (pattern.includes("*") || pattern.includes("?") || pattern.includes("{")) {
      try {
        const matches = fs.glob(pattern, { cwd: resolvedDir });
        for await (const m of matches) {
          resolvedPaths.add(m);
        }
      } catch {
        // glob not available or pattern error — fall back to literal
        resolvedPaths.add(pattern);
      }
    } else {
      resolvedPaths.add(pattern);
    }
  }

  const files: WorkspaceBootstrapFile[] = [];
  const diagnostics: ExtraBootstrapLoadDiagnostic[] = [];
  for (const relPath of resolvedPaths) {
    const filePath = path.resolve(resolvedDir, relPath);
    // Only load files whose basename is a recognized bootstrap filename
    const baseName = path.basename(relPath);
    if (!VALID_BOOTSTRAP_NAMES.has(baseName)) {
      diagnostics.push({
        path: filePath,
        reason: "invalid-bootstrap-filename",
        detail: `unsupported bootstrap basename: ${baseName}`,
      });
      continue;
    }
    const loaded = await readWorkspaceFileWithGuards({
      filePath,
      workspaceDir: resolvedDir,
    });
    if (loaded.ok) {
      files.push({
        name: baseName as WorkspaceBootstrapFileName,
        path: filePath,
        content: loaded.content,
        missing: false,
      });
      continue;
    }

    const reason: ExtraBootstrapLoadDiagnosticCode =
      loaded.reason === "path" ? "missing" : loaded.reason === "validation" ? "security" : "io";
    diagnostics.push({
      path: filePath,
      reason,
      detail:
        loaded.error instanceof Error ? loaded.error.message : typeof loaded.error === "string" ? loaded.error : reason,
    });
  }
  return { files, diagnostics };
}
