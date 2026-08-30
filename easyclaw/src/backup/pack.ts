// Per-entity-type packers. Each packer knows how to enumerate, pack, and
// declare dependencies for entities of its type. Packing is "raw":
//
//   - File-based entities (skills, workspace files, session transcripts,
//     agent workspaces) copy files verbatim into the zip.
//   - DB-backed entities (jobs, cron triggers, workspaces metadata) dump
//     rows as JSON.
//   - Hybrid entities (agents = openclaw.json entry + workspace dir + DB
//     workspace row) emit a bundle of both.
//
// No transforms. The manifest records paths and checksums; apply.ts does
// the reverse.

import { existsSync, lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import { lstat, readFile, readdir } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import {
  getOrchestrationDb as getDb,
  sqlParams,
} from "../easy-db/orchestration-store.js";
import type { EntityType, ManifestEntity } from "./manifest.js";
import { depId } from "./manifest.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { redactSecrets } from "./redact.js";
import { sha256Buffer, type ZipPartWriter } from "./zip-stream.js";
import { listFlows, type FlowSummary } from "../flowdown/list.js";
import { assertFlowBuildArtifactIntegrity } from "../flowdown/builds/artifacts.js";
import { getLatestSuccessfulFlowBuild } from "../flowdown/builds/registry.js";
import { listContactLists } from "../flowdown/runtime/contacts.js";
import type { FlowTriggerRuntimeState } from "../flowdown/store/trigger-registry.js";
import {
  getFlowProvider,
  listFlowProviders,
} from "../flowdown/store/provider-registry.js";
import {
  getMemorySystem,
  listMemorySystems,
} from "../knowledge/memory-systems.js";
import { getScheduledTaskAdapter } from "./scheduled-task-adapter.js";
import {
  getProjectSkill,
  listProjectSkills,
  parseProjectSkillEntityId,
  projectSkillEntityId,
  resolveProjectSkillDirectory,
  type ProjectSkillRef,
} from "../projects/skills-store.js";

/** Yield control to the event loop so we don't block for seconds. */
const yieldTick = () => new Promise<void>((r) => setImmediate(r));

export interface PackContext {
  writer: ZipPartWriter;
  includeWorkspaceFiles: boolean;
  includeSecrets: boolean;
  /** Include an agent's per-agent skills (`<workspace>/skills/`). */
  includeAgentSkills: boolean;
  /** Projects included by the export scope, for context-sensitive dependencies. */
  projectIds?: readonly string[];
}

export interface ListedEntity {
  id: string;
  name: string;
}

export interface ListContext {
  /** Projects included by the export scope, for project-owned entities. */
  projectIds?: readonly string[];
}

export interface EntityPacker {
  readonly type: EntityType;
  /** Enumerate entities for this type. `"all"` returns everything. May be
   *  async (flows enumerate from disk). */
  list(
    selection: "all" | string[],
    context?: ListContext,
  ): ListedEntity[] | Promise<ListedEntity[]>;
  /** Compute direct dependency ids for the given entity (type-prefixed). */
  deps(id: string, context?: ListContext): string[] | Promise<string[]>;
  /**
   * Write the entity's files into the zip via ctx.writer and return a
   * manifest entry for its primary file. Additional supporting files may
   * be written as separate entries; only the primary is indexed in the
   * manifest's entities[] list.
   */
  pack(id: string, ctx: PackContext): Promise<ManifestEntity>;
}

// ---------------------------------------------------------------------------
// Utility: recursively walk a directory, yielding files relative to root
// ---------------------------------------------------------------------------

export function* walkFiles(root: string): Generator<{ absPath: string; relPath: string }> {
  const stack: string[] = [root];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of entries) {
      const abs = join(dir, name);
      let st;
      try {
        st = lstatSync(abs);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        stack.push(abs);
      } else if (st.isFile()) {
        yield { absPath: abs, relPath: relative(root, abs).split("\\").join("/") };
      }
    }
  }
}

/** Async version of walkFiles — yields to the event loop every N files. */
export async function* walkFilesAsync(
  root: string,
  yieldEvery = 50,
): AsyncGenerator<{ absPath: string; relPath: string }> {
  const stack: string[] = [root];
  let count = 0;
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries: string[];
    try {
      entries = await readdir(dir);
    } catch {
      continue;
    }
    for (const name of entries) {
      const abs = join(dir, name);
      let st;
      try {
        st = await lstat(abs);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        stack.push(abs);
      } else if (st.isFile()) {
        yield { absPath: abs, relPath: relative(root, abs).split("\\").join("/") };
        count++;
        if (count % yieldEvery === 0) await yieldTick();
      }
    }
  }
}

export function projectSkillArchiveBase(ref: ProjectSkillRef): string {
  return [
    "projectSkills",
    encodeURIComponent(ref.projectId),
    ref.library,
    encodeURIComponent(ref.name),
  ].join("/");
}

// ---------------------------------------------------------------------------
// Project-skill packer: a complete project-owned skill bundle plus its
// visibility metadata. Project identity is part of the entity id rather than
// an ordinary project membership because a project skill has exactly one
// owner and may share its name with a skill in another project.
// ---------------------------------------------------------------------------

export const projectSkillPacker: EntityPacker = {
  type: "projectSkill",
  async list(selection, context) {
    if (selection !== "all") {
      return selection.map((id) => {
        const ref = parseProjectSkillEntityId(id);
        return { id, name: ref.name };
      });
    }
    const listed = await Promise.all(
      (context?.projectIds ?? []).map((projectId) => listProjectSkills(projectId)),
    );
    return listed.flat().map((skill) => ({
      id: projectSkillEntityId(skill),
      name: skill.name,
    }));
  },
  deps() {
    return [];
  },
  async pack(id, ctx) {
    const ref = parseProjectSkillEntityId(id);
    const metadata = await getProjectSkill(ref);
    if (!metadata) throw new Error(`project skill not found: ${id}`);
    const directory = resolveProjectSkillDirectory(ref);
    const basePath = projectSkillArchiveBase(ref);
    const primaryPath = `${basePath}/SKILL.md`;
    let primarySha = "";
    let primaryBytes = 0;
    let anyFile = false;
    for await (const file of walkFilesAsync(directory)) {
      if (!ctx.includeSecrets && isSecretPath(file.relPath)) continue;
      const entryName = `${basePath}/${file.relPath}`;
      await ctx.writer.appendFile(file.absPath, entryName);
      anyFile = true;
      if (file.relPath === "SKILL.md") {
        const data = await readFile(file.absPath);
        primarySha = sha256Buffer(data);
        primaryBytes = data.length;
      }
    }
    if (!anyFile || !primarySha) {
      throw new Error(`project skill bundle is missing SKILL.md: ${id}`);
    }
    return {
      type: "projectSkill",
      id,
      name: ref.name,
      path: primaryPath,
      sha256: primarySha,
      bytes: primaryBytes,
      deps: [],
      partNumber: ctx.writer.openPartNumber,
      logicalKey: id,
      projectSkill: {
        sourceProjectId: ref.projectId,
        library: ref.library,
        visibility: metadata.visibility,
      },
    };
  },
};

// ---------------------------------------------------------------------------
// Shared-skill packer: copies a SHARED custom skill dir verbatim. Its roots are
// the custom-skills dir(s) only — bundled system skills are NEVER exported. The
// one exception is their operator refinements, handled by the systemNote packer.
// ---------------------------------------------------------------------------

/**
 * The export-side skill roots come from the canon, and are ONE record per
 * process when a caller overrides them.
 *
 * They used to be handed in by `plugin/index.ts`, which built them as
 * `os.homedir()` + a hard-coded `.openclaw` segment. That is the same fact the
 * gateway's own skill catalogue resolves through `resolveEasyConfigHome()` and
 * `resolveEasyCustomSkillsDir()` (`agents/skills/catalog/wiring.ts`), so this
 * reads it from there instead of taking a second answer on trust.
 *
 * The override still exists because tests need to point the packer at a
 * fixture, and it is a record per process for the same reason the rest of this
 * domain's state is: the plugin reaches this module through
 * `easy/plugin-sdk/easy-backup`, so it is evaluated in two graphs.
 */
interface BackupSkillRoots {
  /** null = not overridden; the canon answers. */
  skillRoots: string[] | null;
  systemSkillRoots: string[] | null;
}

const SKILL_ROOTS_SLOT = Symbol.for("easy.backup.skill-roots");

function skillRootsState(): BackupSkillRoots {
  return resolveGlobalSingleton<BackupSkillRoots>(SKILL_ROOTS_SLOT, () => ({
    skillRoots: null,
    systemSkillRoots: null,
  }));
}

/** Where SHARED custom skills live: `<configHome>/custom-skills`. */
function effectiveSkillRoots(): string[] {
  return skillRootsState().skillRoots ?? [resolveEasyCustomSkillsDir()];
}

/**
 * Where BUNDLED system skills live: `<configHome>/skills` and
 * `<configHome>/skill-data`, the same two trees skills-sync maintains.
 */
function effectiveSystemSkillRoots(): string[] {
  return (
    skillRootsState().systemSkillRoots ?? [
      easyConfigHomePath("skills"),
      easyConfigHomePath("skill-data"),
    ]
  );
}

/** The roots the shared-skill packer walks. The canon's answer unless overridden. */
export function backupSkillRoots(): string[] {
  return effectiveSkillRoots();
}

/** The bundled system-skill roots the systemNote packer harvests from. */
export function backupSystemSkillRoots(): string[] {
  return effectiveSystemSkillRoots();
}

/** Override the SHARED custom-skill roots (the "skill" entity). Tests only. */
export function configureSkillRoots(roots: string[]): void {
  skillRootsState().skillRoots = roots.slice();
}

/** Roots for BUNDLED system skills — used ONLY to harvest NOTES.md refinements
 *  (the "systemNote" entity). The skills themselves are never exported.
 *  Since the skill-notes two-home model (2026-07), notes live in the shared
 *  custom-skills home and ride along with the "skill" entity instead — these
 *  roots only yield systemNotes on instances that haven't migrated yet. */
export function configureSystemSkillRoots(roots: string[]): void {
  skillRootsState().systemSkillRoots = roots.slice();
}

/**
 * Drop both overrides so the canon answers again.
 *
 * The state is on a process-wide slot, so `vi.resetModules()` hands a test a
 * fresh module and the SAME record: without this, one suite's fixture roots
 * would be another suite's "canon" answer.
 */
export function clearBackupSkillRootOverridesForTests(): void {
  const state = skillRootsState();
  state.skillRoots = null;
  state.systemSkillRoots = null;
}

function findSkillDir(id: string): string | null {
  for (const root of effectiveSkillRoots()) {
    const candidate = join(root, id);
    try {
      if (statSync(candidate).isDirectory()) return candidate;
    } catch {
      // not here, try next
    }
  }
  return null;
}

function listAllSkills(): ListedEntity[] {
  const seen = new Set<string>();
  const out: ListedEntity[] = [];
  for (const root of effectiveSkillRoots()) {
    let entries: string[];
    try {
      entries = readdirSync(root);
    } catch {
      continue;
    }
    for (const name of entries) {
      if (seen.has(name)) continue;
      const abs = join(root, name);
      try {
        if (!statSync(abs).isDirectory()) continue;
      } catch {
        continue;
      }
      seen.add(name);
      out.push({ id: name, name });
    }
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

/** Locate a bundled system skill's NOTES.md across the system roots. */
function findSystemNoteFile(id: string): string | null {
  for (const root of effectiveSystemSkillRoots()) {
    const candidate = join(root, id, "NOTES.md");
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // not here, try next
    }
  }
  return null;
}

/** List bundled system skills that carry an operator NOTES.md refinement. */
function listSkillsWithNotes(): ListedEntity[] {
  const seen = new Set<string>();
  const out: ListedEntity[] = [];
  for (const root of effectiveSystemSkillRoots()) {
    let entries: string[];
    try {
      entries = readdirSync(root);
    } catch {
      continue;
    }
    for (const name of entries) {
      if (seen.has(name)) continue;
      try {
        if (!statSync(join(root, name, "NOTES.md")).isFile()) continue;
      } catch {
        continue;
      }
      seen.add(name);
      out.push({ id: name, name });
    }
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

export const skillPacker: EntityPacker = {
  type: "skill",
  list(selection) {
    if (selection === "all") return listAllSkills();
    return selection.map((id) => ({ id, name: id }));
  },
  deps() {
    return [];
  },
  async pack(id, ctx) {
    const dir = findSkillDir(id);
    if (!dir) {
      throw new Error(`skill not found: ${id}`);
    }
    const basePath = `skills/${id}`;
    let primaryPath = `${basePath}/SKILL.md`;
    let primarySha = "";
    let primaryBytes = 0;
    let anyFile = false;
    for await (const f of walkFilesAsync(dir)) {
      // Same redaction gate every other file-tree packer applies: never ship a
      // secret-named file (.env, *.pem, credentials, ...) without includeSecrets.
      if (!ctx.includeSecrets && isSecretPath(f.relPath)) continue;
      const entryName = `${basePath}/${f.relPath}`;
      await ctx.writer.appendFile(f.absPath, entryName);
      anyFile = true;
      if (f.relPath === "SKILL.md" || f.relPath === "_meta.json") {
        if (primarySha === "" || f.relPath === "SKILL.md") {
          primaryPath = entryName;
          const size = ctx.writer.fileSize(f.absPath);
          primaryBytes = size;
          const { readFile } = await import("node:fs/promises");
          primarySha = sha256Buffer(await readFile(f.absPath));
        }
      }
    }
    if (!anyFile) {
      throw new Error(`skill directory is empty: ${id}`);
    }
    return {
      type: "skill",
      id,
      name: id,
      path: primaryPath,
      sha256: primarySha,
      bytes: primaryBytes,
      deps: [],
      partNumber: ctx.writer.openPartNumber,
    };
  },
};

// ---------------------------------------------------------------------------
// System-note packer: an operator NOTES.md refinement saved onto a BUNDLED
// system skill. The skill itself is never exported — only the NOTES.md travels.
// id = the system skill's name.
// ---------------------------------------------------------------------------

export const systemNotePacker: EntityPacker = {
  type: "systemNote",
  list(selection) {
    if (selection === "all") return listSkillsWithNotes();
    return selection.map((id) => ({ id, name: id }));
  },
  deps() {
    return [];
  },
  async pack(id, ctx) {
    const file = findSystemNoteFile(id);
    if (!file) {
      throw new Error(`system note (NOTES.md) not found for skill: ${id}`);
    }
    const { readFile } = await import("node:fs/promises");
    const buf = await readFile(file);
    const path = `system-notes/${id}/NOTES.md`;
    await ctx.writer.append(path, buf);
    return {
      type: "systemNote",
      id,
      name: id,
      path,
      sha256: sha256Buffer(buf),
      bytes: buf.length,
      deps: [],
      partNumber: ctx.writer.openPartNumber,
    };
  },
};

// ---------------------------------------------------------------------------
// Job packer: dump rows from jobs/runs/tasks/activities/messages
// ---------------------------------------------------------------------------

interface JobBundle {
  job: Record<string, unknown>;
  runs: Record<string, unknown>[];
  tasks: Record<string, unknown>[];
  activities: Record<string, unknown>[];
  messages: Record<string, unknown>[];
}

function loadJobBundle(jobId: string): JobBundle | null {
  const db = getDb();
  const job = db
    .prepare(`SELECT * FROM jobs WHERE id = ?`)
    .get(...sqlParams(jobId)) as Record<string, unknown> | undefined;
  if (!job) return null;
  const runs = db
    .prepare(`SELECT * FROM runs WHERE jobId = ? ORDER BY "order" ASC`)
    .all(...sqlParams(jobId)) as Record<string, unknown>[];
  const tasks = db
    .prepare(`SELECT * FROM tasks WHERE jobId = ?`)
    .all(...sqlParams(jobId)) as Record<string, unknown>[];
  const activities = db
    .prepare(`SELECT * FROM activities WHERE jobId = ? ORDER BY timestamp ASC`)
    .all(...sqlParams(jobId)) as Record<string, unknown>[];
  const messages = db
    .prepare(`SELECT * FROM messages WHERE jobId = ? ORDER BY sentAt ASC`)
    .all(...sqlParams(jobId)) as Record<string, unknown>[];
  return { job, runs, tasks, activities, messages };
}

function listAllJobs(): ListedEntity[] {
  const db = getDb();
  const rows = db
    .prepare(`SELECT id, title FROM jobs ORDER BY createdAt DESC`)
    .all() as Array<{ id: string; title: string }>;
  return rows.map((r) => ({ id: r.id, name: r.title }));
}

export const jobPacker: EntityPacker = {
  type: "job",
  list(selection) {
    if (selection === "all") return listAllJobs();
    const db = getDb();
    return selection.map((id) => {
      const row = db
        .prepare(`SELECT title FROM jobs WHERE id = ?`)
        .get(...sqlParams(id)) as { title: string } | undefined;
      return { id, name: row?.title ?? id };
    });
  },
  deps(id) {
    const bundle = loadJobBundle(id);
    if (!bundle) return [];
    const deps = new Set<string>();
    // Workspaces referenced by the job (stored as JSON array of ids).
    try {
      const ws = JSON.parse(String(bundle.job.workspaces ?? "[]")) as string[];
      for (const wid of ws) if (wid) deps.add(depId("workspace", wid));
    } catch {
      // ignore
    }
    // Agent that created the job.
    const createdByAgent = bundle.job.createdByAgent as string | null;
    if (createdByAgent) deps.add(depId("agent", createdByAgent));
    // Agents assigned to tasks.
    for (const t of bundle.tasks) {
      const assignedTo = t.assignedTo as string | null;
      if (assignedTo) deps.add(depId("agent", assignedTo));
    }
    return [...deps];
  },
  async pack(id, ctx) {
    const bundle = loadJobBundle(id);
    if (!bundle) {
      throw new Error(`job not found: ${id}`);
    }
    const payload = ctx.includeSecrets ? bundle : redactSecrets(bundle);
    const buf = Buffer.from(JSON.stringify(payload, null, 2), "utf-8");
    const path = `jobs/${id}/bundle.json`;
    await ctx.writer.append(path, buf);
    return {
      type: "job",
      id,
      name: String(bundle.job.title ?? id),
      path,
      sha256: sha256Buffer(buf),
      bytes: buf.length,
      deps: await this.deps(id),
      partNumber: ctx.writer.openPartNumber,
    };
  },
};

// ---------------------------------------------------------------------------
// Workspace packer: DB row + optional file tree at localPath
// ---------------------------------------------------------------------------

interface WorkspaceRow {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  localPath: string;
  isDefault: number;
  agentId: string | null;
  kind: string;
  createdAt: string;
  updatedAt: string;
}

function loadWorkspace(id: string): WorkspaceRow | null {
  const db = getDb();
  const row = db
    .prepare(`SELECT * FROM workspaces WHERE id = ?`)
    .get(...sqlParams(id)) as WorkspaceRow | undefined;
  return row ?? null;
}

export const workspacePacker: EntityPacker = {
  type: "workspace",
  list(selection) {
    const db = getDb();
    if (selection === "all") {
      const rows = db
        .prepare(`SELECT id, name FROM workspaces ORDER BY createdAt DESC`)
        .all() as Array<{ id: string; name: string }>;
      return rows;
    }
    return selection.map((id) => {
      const row = db
        .prepare(`SELECT name FROM workspaces WHERE id = ?`)
        .get(...sqlParams(id)) as { name: string } | undefined;
      return { id, name: row?.name ?? id };
    });
  },
  deps(id) {
    const ws = loadWorkspace(id);
    if (!ws) return [];
    return ws.agentId ? [depId("agent", ws.agentId)] : [];
  },
  async pack(id, ctx) {
    const ws = loadWorkspace(id);
    if (!ws) {
      throw new Error(`workspace not found: ${id}`);
    }
    // 1. Portable metadata row. The source machine's absolute path is used
    // only to read optional files and must never enter the archive.
    const portableMetadata: Record<string, unknown> = { ...ws };
    delete portableMetadata.localPath;
    const metaPayload = ctx.includeSecrets
      ? portableMetadata
      : redactSecrets(portableMetadata);
    const metaBuf = Buffer.from(JSON.stringify(metaPayload, null, 2), "utf-8");
    const metaPath = `workspaces/${id}/metadata.json`;
    await ctx.writer.append(metaPath, metaBuf);

    // 2. Optional file tree under localPath.
    if (ctx.includeWorkspaceFiles && ws.localPath) {
      const base = `workspaces/${id}/files`;
      try {
        for await (const f of walkFilesAsync(ws.localPath)) {
          if (!ctx.includeSecrets && isSecretPath(f.relPath)) continue;
          await ctx.writer.appendFile(f.absPath, `${base}/${f.relPath}`);
        }
      } catch {
        // localPath may not exist or be accessible; skip file tree
      }
    }

    return {
      type: "workspace",
      id,
      name: ws.name,
      path: metaPath,
      sha256: sha256Buffer(metaBuf),
      bytes: metaBuf.length,
      deps: await this.deps(id),
      partNumber: ctx.writer.openPartNumber,
    };
  },
};

function isSecretPath(relPath: string): boolean {
  const lower = relPath.toLowerCase();
  const base = lower.split("/").pop() ?? lower;
  return (
    lower.endsWith(".env") ||
    base.startsWith(".env") || // .env.local, .env.production, ...
    lower.includes("/credentials") ||
    lower.includes("/.credentials") ||
    lower.endsWith("credentials.json") ||
    lower.endsWith("secrets.json") ||
    lower.endsWith(".pem") ||
    lower.endsWith(".key") ||
    base === "id_rsa" ||
    base === "id_ed25519" ||
    base === ".npmrc" ||
    base === ".git-credentials" ||
    base === ".netrc"
  );
}

// ---------------------------------------------------------------------------
// Agent packer: openclaw.json entry + agent workspace dir + prompt-config.json
// + workspaces table row for the agent.
// ---------------------------------------------------------------------------

import { readFileSync } from "node:fs";
import {
  easyConfigHomePath,
  resolveEasyConfigPath as getConfigPath,
  resolveEasyCustomSkillsDir,
} from "../canon/paths.js";
import { composeAgentsIntoConfig } from "../config/mutate.js";

interface OpenClawAgentEntry {
  id: string;
  name: string;
  workspace?: string;
  agentDir?: string;
  skills?: string[];
  [k: string]: unknown;
}

// Read agents EXACTLY as the gateway/applier does: resolve the config path via
// getConfigPath() (honours OPENCLAW_CONFIG_PATH / OPENCLAW_STATE_DIR on k8s
// tenants) and compose the per-agent mirror files in. In the default "only"
// mode openclaw.json carries no agents.list — the agents live in
// <state>/agents/<id>/agent.json, and only composeAgentsIntoConfig surfaces
// them. Reading ~/.openclaw/openclaw.json raw (the old behaviour) returned an
// empty list in production and the wrong file on k8s, breaking agent export.
function readOpenClawAgents(): OpenClawAgentEntry[] {
  try {
    const raw = readFileSync(getConfigPath(), "utf-8");
    const config = composeAgentsIntoConfig(
      JSON.parse(raw) as Record<string, unknown>,
    ) as Record<string, unknown>;
    const agents = (config.agents as Record<string, unknown> | undefined) ?? {};
    const list = (agents.list as OpenClawAgentEntry[] | undefined) ?? [];
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

function findOpenClawAgent(id: string): OpenClawAgentEntry | null {
  return readOpenClawAgents().find((a) => a.id === id) ?? null;
}

export const agentPacker: EntityPacker = {
  type: "agent",
  list(selection) {
    const all = readOpenClawAgents();
    if (selection === "all") {
      return all.map((a) => ({ id: a.id, name: a.name ?? a.id }));
    }
    const byId = new Map(all.map((a) => [a.id, a]));
    return selection.map((id) => {
      const a = byId.get(id);
      return { id, name: a?.name ?? id };
    });
  },
  deps() {
    // Self-contained: an agent's config + workspace row travel inline, its own
    // files/skills via the includeWorkspaceFiles/includeAgentSkills flags.
    // Bundled system skills are never exported, and shared custom skills are
    // their own selectable entity — so an agent has no pack-time deps.
    return [];
  },
  async pack(id, ctx) {
    const agent = findOpenClawAgent(id);
    if (!agent) {
      throw new Error(`agent not found in openclaw.json: ${id}`);
    }
    const base = `agents/${id}`;

    // 1. Agent config entry. Redact secret-named fields (model/provider API
    //    keys, MCP tokens, env) unless secrets were explicitly requested.
    //    Host-specific directories are never portable, so the importer derives
    //    fresh target paths instead of receiving the source machine's paths.
    const portableAgent: Record<string, unknown> = { ...agent };
    delete portableAgent.workspace;
    delete portableAgent.agentDir;
    const entryPayload = ctx.includeSecrets
      ? portableAgent
      : redactSecrets(portableAgent);
    const entryBuf = Buffer.from(JSON.stringify(entryPayload, null, 2), "utf-8");
    const entryPath = `${base}/config.json`;
    await ctx.writer.append(entryPath, entryBuf);

    // 2. Agent workspace directory (ROLE.md, AGENTS.md, working files). Gated
    //    behind includeWorkspaceFiles (an active workspace can be huge). The
    //    per-agent skills subdir is packed separately (step 3) so "workspace
    //    files" and "agent skills" stay independently selectable — exclude it
    //    here to avoid double-packing.
    if (agent.workspace && ctx.includeWorkspaceFiles) {
      try {
        for await (const f of walkFilesAsync(agent.workspace)) {
          if (f.relPath === "skills" || f.relPath.startsWith("skills/")) continue;
          if (!ctx.includeSecrets && isSecretPath(f.relPath)) continue;
          await ctx.writer.appendFile(f.absPath, `${base}/workspace/${f.relPath}`);
        }
      } catch {
        // workspace may not exist yet
      }
    }

    // 3. Per-agent skills (`<workspace>/skills/`) — the agent's UNIQUE skills,
    //    independent of includeWorkspaceFiles.
    if (agent.workspace && ctx.includeAgentSkills) {
      try {
        for await (const f of walkFilesAsync(join(agent.workspace, "skills"))) {
          if (!ctx.includeSecrets && isSecretPath(f.relPath)) continue;
          await ctx.writer.appendFile(f.absPath, `${base}/skills/${f.relPath}`);
        }
      } catch {
        // no per-agent skills
      }
    }

    // 4. Workspaces table row for this agent.
    const db = getDb();
    const wsRow = db
      .prepare(`SELECT * FROM workspaces WHERE agentId = ?`)
      .get(...sqlParams(id)) as Record<string, unknown> | undefined;
    if (wsRow) {
      const portableWorkspaceRow = { ...wsRow };
      delete portableWorkspaceRow.localPath;
      const wsPayload = ctx.includeSecrets
        ? portableWorkspaceRow
        : redactSecrets(portableWorkspaceRow);
      const wsBuf = Buffer.from(JSON.stringify(wsPayload, null, 2), "utf-8");
      await ctx.writer.append(`${base}/workspace-row.json`, wsBuf);
    }

    return {
      type: "agent",
      id,
      name: agent.name ?? id,
      path: entryPath,
      sha256: sha256Buffer(entryBuf),
      bytes: entryBuf.length,
      deps: await this.deps(id),
      partNumber: ctx.writer.openPartNumber,
    };
  },
};

// ---------------------------------------------------------------------------
// Flow packer: authored flow source dir (FLOW.md + siblings + vendored runtime)
// + the latest successful build row. Run history is intentionally excluded.
// ---------------------------------------------------------------------------

// A flow's id is `<workspaceId>::<flowName>` — flowName is only unique per
// workspace. parseDepId splits on the FIRST ":", so `flow:ws::name` parses back
// to type="flow", id="ws::name" correctly.
const FLOW_ID_SEP = "::";

function makeFlowId(workspaceId: string, flowName: string): string {
  return `${workspaceId}${FLOW_ID_SEP}${flowName}`;
}

export function splitFlowId(id: string): { workspaceId: string; flowName: string } {
  const i = id.indexOf(FLOW_ID_SEP);
  if (i < 0) return { workspaceId: "", flowName: id };
  return {
    workspaceId: id.slice(0, i),
    flowName: id.slice(i + FLOW_ID_SEP.length),
  };
}

/**
 * A flow id (`<workspaceId>::<flowName>`) is NOT a safe path segment — flowName
 * can contain spaces and ":" (illegal in Windows filenames). Map it to a single
 * filesystem-safe segment, suffixed with a hash of the full id so distinct ids
 * never collide. pack and apply both call this, so the path always matches.
 */
export function flowArchiveSegment(id: string): string {
  const safe = id.replace(/[^A-Za-z0-9._-]/g, "_");
  return `${safe}.${sha256Buffer(id).slice(0, 8)}`;
}

export function assertPortableFlowSourceRoot(flowDir: string, workspaceDir: string): void {
  if (lstatSync(flowDir).isSymbolicLink()) {
    throw new Error(`flow source root must not be a symbolic link: ${flowDir}`);
  }
  const canonicalWorkspaceDir = realpathSync(workspaceDir);
  const canonicalFlowDir = realpathSync(flowDir);
  const canonicalFlowRelative = relative(canonicalWorkspaceDir, canonicalFlowDir);
  if (
    canonicalFlowRelative === ".."
    || canonicalFlowRelative.startsWith(`..${sep}`)
    || isAbsolute(canonicalFlowRelative)
  ) {
    throw new Error(`flow source root escapes its workspace: ${flowDir}`);
  }
}

export interface PortableFlowTriggerState {
  subscriptionIndex: number;
  triggerType: string;
  state: FlowTriggerRuntimeState;
  fireCount: number;
  lastFiredAt: number | null;
  registeredAt: number;
}

async function allFlows(): Promise<FlowSummary[]> {
  // Backup needs tombstoned declarations as well as operator-visible triggers,
  // otherwise an unregistered row has no portable target identity.
  // Do not cache across calls: exports can run back-to-back after a create,
  // rebuild, disable or unregister, and stale discovery can omit a new flow or
  // revive old lifecycle state on restore.
  return listFlows({ includeUnregisteredTriggers: true });
}

async function findFlow(id: string): Promise<FlowSummary | null> {
  const { workspaceId, flowName } = splitFlowId(id);
  const flows = await allFlows();
  return (
    flows.find((f) => f.workspaceId === workspaceId && f.name === flowName) ?? null
  );
}

export const flowPacker: EntityPacker = {
  type: "flow",
  async list(selection) {
    const flows = await allFlows();
    if (selection === "all") {
      return flows.map((f) => ({
        id: makeFlowId(f.workspaceId, f.name),
        name: f.name,
      }));
    }
    return selection.map((id) => ({ id, name: splitFlowId(id).flowName }));
  },
  async deps(id) {
    const flow = await findFlow(id);
    if (!flow) return [];
    const { workspaceId } = splitFlowId(id);
    const deps = new Set<string>();
    deps.add(depId("workspace", workspaceId));
    for (const step of flow.steps) {
      // Skills are exported via the Shared skills tab (and bundled system skills
      // are never exported), so flows don't pull skill deps.
      for (const sub of step.runFlows) {
        if (sub) deps.add(depId("flow", makeFlowId(workspaceId, sub)));
      }
    }
    // Trigger providers this flow references (by name, same workspace).
    const providerNames = new Set<string>();
    for (const trig of flow.triggers) {
      // Preserve the previous dependency behaviour: an unregistered trigger
      // does not pull its provider into the export closure.
      if (trig.state === "unregistered") continue;
      const p = (trig.declaration as Record<string, unknown> | undefined)?.provider;
      if (typeof p === "string" && p.trim()) providerNames.add(p.trim());
    }
    if (providerNames.size > 0) {
      for (const prov of listFlowProviders({ workspaceId })) {
        // Channel-adapter / workspace-agnostic ("*") providers are reconciled
        // from openclaw.json on the target — not portable, and their
        // "workspace:*" dep is unpackable (would fail the whole export). Skip.
        if (prov.managedBy === "channel-adapter" || prov.workspaceId === "*") continue;
        if (providerNames.has(prov.name)) deps.add(depId("flowProvider", prov.id));
      }
    }
    return [...deps];
  },
  async pack(id, ctx) {
    const flow = await findFlow(id);
    if (!flow) throw new Error(`flow not found: ${id}`);
    const { workspaceId, flowName } = splitFlowId(id);
    const ws = loadWorkspace(workspaceId);
    if (!ws?.localPath) {
      throw new Error(`flow workspace has no localPath: ${workspaceId}`);
    }
    const flowDir = dirname(flow.path);
    assertPortableFlowSourceRoot(flowDir, ws.localPath);
    const toPosix = (p: string) => p.split("\\").join("/");
    const flowPathRel = toPosix(relative(ws.localPath, flow.path));
    const flowDirRel = toPosix(relative(ws.localPath, flowDir));
    const base = `flows/${flowArchiveSegment(id)}`;
    const build = getLatestSuccessfulFlowBuild({ workspaceId, flowName });

    // 1. Editable source tree byte-exact. This may contain unaccepted work, so
    //    the accepted executable snapshot is packed separately below.
    for await (const f of walkFilesAsync(flowDir)) {
      if (/^\.bindings\.patch-[a-f0-9-]+\.json$/i.test(f.relPath.split("/").pop() ?? "")) {
        continue;
      }
      if (!ctx.includeSecrets && isSecretPath(f.relPath)) continue;
      await ctx.writer.appendFile(f.absPath, `${base}/source/${f.relPath}`);
    }

    let artifactOmittedForSecrets = false;
    if (build?.artifactAvailable) {
      const artifactDir = build.artifact.cwd?.trim();
      if (!artifactDir || !existsSync(artifactDir) || !statSync(artifactDir).isDirectory()) {
        throw new Error(
          `accepted flow build ${build.id} is marked available but its artifact snapshot is missing`,
        );
      }
      assertFlowBuildArtifactIntegrity(build.artifact);
      const artifactFiles: Array<{ absPath: string; relPath: string }> = [];
      for await (const f of walkFilesAsync(artifactDir)) {
        artifactFiles.push(f);
      }
      artifactOmittedForSecrets = !ctx.includeSecrets // secret-scan-ok: boolean policy result, not a credential.
        && artifactFiles.some((file) => isSecretPath(file.relPath));
      if (!artifactOmittedForSecrets) {
        for (const file of artifactFiles) {
          await ctx.writer.appendFile(file.absPath, `${base}/artifact/${file.relPath}`);
        }
      }
    }

    // 2. Latest successful build row (raw, re-pathed on import). artifact.env is
    //    stripped unless secrets were requested.
    const db = getDb();
    if (build) {
      const rawBuild = db
        .prepare(`SELECT * FROM flow_builds WHERE id = ?`)
        .get(...sqlParams(build.id)) as Record<string, unknown> | undefined;
      if (rawBuild) {
        if (artifactOmittedForSecrets) {
          // Removing individual files would invalidate the accepted snapshot's
          // content seal. Export the build as unavailable instead, so a
          // no-secrets archive never carries credentials or claims altered
          // executable bytes are accepted.
          rawBuild.artifactAvailable = 0;
          rawBuild.cleanedAt = new Date().toISOString();
        }
        if (!ctx.includeSecrets && typeof rawBuild.artifact === "string") {
          try {
            const art = JSON.parse(rawBuild.artifact) as Record<string, unknown>;
            delete art.env;
            rawBuild.artifact = JSON.stringify(art);
          } catch {
            // leave artifact as-is if it doesn't parse
          }
        }
        await ctx.writer.append(
          `${base}/build.json`,
          Buffer.from(JSON.stringify(rawBuild, null, 2), "utf-8"),
        );
      }
    }

    // Trigger ids include the source workspace and absolute flow path, so they
    // cannot be copied verbatim to another instance. The declaration order is
    // stable because the source and accepted build travel byte-exact. Store an
    // exact snapshot of every hydrated declaration, including active defaults
    // with no row yet, and rebuild target ids during import. lastRunId is not
    // portable, and lastError can contain provider data, so neither is exported.
    const triggerStates: PortableFlowTriggerState[] = flow.triggers.map(
      (trigger, subscriptionIndex) => ({
        subscriptionIndex,
        triggerType: trigger.type,
        state: trigger.state,
        fireCount: trigger.fireCount,
        lastFiredAt: trigger.lastFiredAt ?? null,
        registeredAt: trigger.registeredAt,
      }),
    );

    // 3. Primary meta file (the manifest-indexed entry).
    const meta = {
      workspaceId,
      flowName,
      flowPathRel,
      flowDirRel,
      description: flow.description,
      shape: flow.shape,
      triggerStates,
    };
    const buf = Buffer.from(JSON.stringify(meta, null, 2), "utf-8");
    const path = `${base}/flow.json`;
    await ctx.writer.append(path, buf);

    return {
      type: "flow",
      id,
      name: flowName,
      path,
      sha256: sha256Buffer(buf),
      bytes: buf.length,
      deps: await this.deps(id),
      partNumber: ctx.writer.openPartNumber,
    };
  },
};

// ---------------------------------------------------------------------------
// Flow-provider packer: dump the flow_providers row. Imported as draft so the
// operator re-approves on the target (see apply.ts). Run history excluded.
// ---------------------------------------------------------------------------

export const flowProviderPacker: EntityPacker = {
  type: "flowProvider",
  list(selection) {
    if (selection === "all") {
      return listFlowProviders({}).map((p) => ({ id: p.id, name: p.name }));
    }
    return selection.map((id) => {
      const p = getFlowProvider(id);
      return { id, name: p?.name ?? id };
    });
  },
  deps(id) {
    const p = getFlowProvider(id);
    // No "workspace:*" dep for workspace-agnostic channel-adapter providers —
    // there is no such workspace row to pack.
    return p && p.workspaceId !== "*" ? [depId("workspace", p.workspaceId)] : [];
  },
  async pack(id, ctx) {
    const db = getDb();
    const row = db
      .prepare(`SELECT * FROM flow_providers WHERE id = ?`)
      .get(...sqlParams(id)) as Record<string, unknown> | undefined;
    if (!row) throw new Error(`flow provider not found: ${id}`);
    if (!ctx.includeSecrets) {
      for (const col of ["manifestJson", "artifactJson"]) {
        const v = row[col];
        if (typeof v === "string" && v) {
          try {
            row[col] = JSON.stringify(redactSecrets(JSON.parse(v)));
          } catch {
            // leave column as-is if it doesn't parse
          }
        }
      }
    }
    const buf = Buffer.from(JSON.stringify(row, null, 2), "utf-8");
    const path = `flowProviders/${id}.json`;
    await ctx.writer.append(path, buf);
    return {
      type: "flowProvider",
      id,
      name: String(row.name ?? id),
      path,
      sha256: sha256Buffer(buf),
      bytes: buf.length,
      deps: await this.deps(id),
      partNumber: ctx.writer.openPartNumber,
    };
  },
};

// ---------------------------------------------------------------------------
// Memory Spaces: portable contracts, settings and durable content. Absolute
// source paths and live Fold credentials never enter the archive.
// ---------------------------------------------------------------------------

type MemorySystemBundle = {
  slug: string;
  workspaceId: string;
  rootRelativeToWorkspace: string;
  isLegacyEngram: boolean;
  spaceKind: "agent" | "shared";
  ownerAgentId: string | null;
  foldBinding: { existed: boolean; projectName: string | null; disconnected: true };
};

const MEMORY_EXCLUDED_SEGMENTS = new Set([
  ".trash",
  "trash",
  ".cache",
  "cache",
  ".fold",
  "indexes",
  "node_modules",
]);

function includeMemoryFile(relPath: string): boolean {
  const parts = relPath.split("/");
  if (parts.some((part) => MEMORY_EXCLUDED_SEGMENTS.has(part.toLowerCase()))) return false;
  const filename = parts.at(-1)?.toLowerCase();
  return filename !== "scan-state.json" && filename !== "index.sqlite";
}

function memoryWorkspace(row: { workspace_path: string; system_root: string }): {
  id: string;
  rootRelativeToWorkspace: string;
} {
  const workspace = getDb().prepare(
    "SELECT id, localPath FROM workspaces WHERE localPath = ? LIMIT 1",
  ).get(...sqlParams(row.workspace_path)) as { id: string; localPath: string } | undefined;
  if (!workspace) throw new Error(`memory space workspace is not registered: ${row.workspace_path}`);
  const rel = relative(workspace.localPath, row.system_root).split("\\").join("/");
  if (!rel || rel === "." || rel === ".." || rel.startsWith("../") || rel.includes("/../")) {
    throw new Error(`memory space root is outside its workspace: ${row.system_root}`);
  }
  return { id: workspace.id, rootRelativeToWorkspace: rel };
}

export const memorySystemPacker: EntityPacker = {
  type: "memorySystem",
  list(selection) {
    const rows = listMemorySystems();
    const wanted = selection === "all" ? null : new Set(selection);
    return rows
      .filter((row) => !wanted || wanted.has(row.slug))
      .map((row) => ({ id: row.slug, name: row.title ?? row.slug }));
  },
  async deps(id) {
    const row = getMemorySystem(id);
    if (!row) return [];
    return [depId("workspace", memoryWorkspace(row).id)];
  },
  async pack(id, ctx) {
    const row = getMemorySystem(id);
    if (!row) throw new Error(`memory space not found: ${id}`);
    const workspace = memoryWorkspace(row);
    const segment = flowArchiveSegment(id);
    const bundle: MemorySystemBundle = {
      slug: row.slug,
      workspaceId: workspace.id,
      rootRelativeToWorkspace: workspace.rootRelativeToWorkspace,
      isLegacyEngram: row.is_legacy_engram,
      spaceKind: row.space_kind,
      ownerAgentId: row.owner_agent_id,
      foldBinding: {
        existed: Boolean(row.fold_project || row.fold_project_id || row.fold_endpoint_url),
        projectName: row.fold_project,
        disconnected: true,
      },
    };
    const buf = Buffer.from(JSON.stringify(bundle, null, 2), "utf-8");
    const path = `memorySystems/${segment}/metadata.json`;
    await ctx.writer.append(path, buf);
    for await (const file of walkFilesAsync(row.system_root)) {
      if (!includeMemoryFile(file.relPath)) continue;
      await ctx.writer.appendFile(file.absPath, `memorySystems/${segment}/files/${file.relPath}`);
    }
    return {
      type: "memorySystem",
      id,
      name: row.title ?? row.slug,
      path,
      sha256: sha256Buffer(buf),
      bytes: buf.length,
      deps: await this.deps(id, { projectIds: ctx.projectIds }),
      partNumber: ctx.writer.openPartNumber,
      logicalKey: row.slug,
    };
  },
};

// ---------------------------------------------------------------------------
// Contact lists: one bundle owns its list row, contacts and channel rows.
// ---------------------------------------------------------------------------

export const contactListPacker: EntityPacker = {
  type: "contactList",
  list(selection) {
    const rows = listContactLists();
    const wanted = selection === "all" ? null : new Set(selection);
    return rows
      .filter((row) => !wanted || wanted.has(row.id))
      .map((row) => ({ id: row.id, name: row.name }));
  },
  deps() {
    return [];
  },
  async pack(id, ctx) {
    const db = getDb();
    const list = db.prepare("SELECT * FROM contact_lists WHERE id = ?").get(...sqlParams(id)) as
      | Record<string, unknown>
      | undefined;
    if (!list) throw new Error(`contact list not found: ${id}`);
    const contacts = db.prepare("SELECT * FROM contacts WHERE listId = ? ORDER BY id")
      .all(...sqlParams(id)) as Record<string, unknown>[];
    const channels = db.prepare("SELECT * FROM contact_channels WHERE listId = ? ORDER BY id")
      .all(...sqlParams(id)) as Record<string, unknown>[];
    const portableChannels = channels.map((channel) => ({ ...channel, account: null }));
    const payload = ctx.includeSecrets
      ? { list, contacts, channels: portableChannels }
      : redactSecrets({ list, contacts, channels: portableChannels });
    const buf = Buffer.from(JSON.stringify(payload, null, 2), "utf-8");
    const path = `contactLists/${flowArchiveSegment(id)}/bundle.json`;
    await ctx.writer.append(path, buf);
    return {
      type: "contactList",
      id,
      name: String(list.name ?? id),
      path,
      sha256: sha256Buffer(buf),
      bytes: buf.length,
      deps: [],
      partNumber: ctx.writer.openPartNumber,
      logicalKey: id,
    };
  },
};

// ---------------------------------------------------------------------------
// Scheduled tasks: definitions through the live gateway cron service. Runtime
// timing state and target-owned delivery account credentials never travel.
// ---------------------------------------------------------------------------

function portableScheduledTask(source: Record<string, unknown>): {
  job: Record<string, unknown>;
  requiresDeliveryReconnect: boolean;
} {
  const job = structuredClone(source);
  const state = job.state && typeof job.state === "object"
    ? job.state as Record<string, unknown>
    : {};
  job.state = typeof state.attemptCount === "number"
    ? { attemptCount: state.attemptCount }
    : {};
  let requiresDeliveryReconnect = false;
  const stripAccount = (value: unknown): void => {
    if (!value || typeof value !== "object") return;
    const row = value as Record<string, unknown>;
    if (typeof row.accountId === "string" && row.accountId) requiresDeliveryReconnect = true;
    delete row.accountId;
  };
  stripAccount(job.delivery);
  if (job.delivery && typeof job.delivery === "object") {
    stripAccount((job.delivery as Record<string, unknown>).failureDestination);
  }
  stripAccount(job.failureAlert);
  if (requiresDeliveryReconnect) job.enabled = false;
  return { job, requiresDeliveryReconnect };
}

export const scheduledTaskPacker: EntityPacker = {
  type: "scheduledTask",
  async list(selection) {
    const rows = await getScheduledTaskAdapter().list({ includeDisabled: true });
    const wanted = selection === "all" ? null : new Set(selection);
    return rows
      .filter((row) => !wanted || wanted.has(row.id))
      .map((row) => ({ id: row.id, name: String(row.name ?? row.id) }));
  },
  deps(id) {
    const row = getScheduledTaskAdapter().getJob(id);
    return row && typeof row.agentId === "string" && row.agentId
      ? [depId("agent", row.agentId)]
      : [];
  },
  async pack(id, ctx) {
    const row = getScheduledTaskAdapter().getJob(id);
    if (!row) throw new Error(`scheduled task not found: ${id}`);
    const payload = portableScheduledTask(row);
    const buf = Buffer.from(JSON.stringify(payload, null, 2), "utf-8");
    const path = `scheduledTasks/${flowArchiveSegment(id)}/task.json`;
    await ctx.writer.append(path, buf);
    return {
      type: "scheduledTask",
      id,
      name: String(row.name ?? id),
      path,
      sha256: sha256Buffer(buf),
      bytes: buf.length,
      deps: await this.deps(id),
      partNumber: ctx.writer.openPartNumber,
      logicalKey: id,
    };
  },
};

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

const packers: Record<EntityType, EntityPacker | null> = {
  agent: agentPacker,
  skill: skillPacker, // shared custom skills (~/.openclaw/custom-skills)
  projectSkill: projectSkillPacker,
  systemNote: systemNotePacker,
  workspace: workspacePacker,
  job: jobPacker,
  flow: flowPacker,
  flowProvider: flowProviderPacker,
  memorySystem: memorySystemPacker,
  scheduledTask: scheduledTaskPacker,
  contactList: contactListPacker,
  chat: null,
  projects: null,
};

export function getPacker(type: EntityType): EntityPacker {
  const packer = packers[type];
  if (!packer) {
    throw new Error(`packer for entity type '${type}' is not yet implemented`);
  }
  return packer;
}

export function hasPacker(type: EntityType): boolean {
  return packers[type] != null;
}

/** Enumerate the selectable items of a type for the export UI's pickers. */
export async function listEntityCandidates(
  type: EntityType,
  context?: ListContext,
): Promise<ListedEntity[]> {
  if (!hasPacker(type)) return [];
  return await getPacker(type).list("all", context);
}
