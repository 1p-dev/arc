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

import { readdirSync, statSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { join, relative } from "node:path";
import { getDb, sqlParams } from "../db.js";
import type { EntityType, ManifestEntity } from "./manifest.js";
import { depId } from "./manifest.js";
import { sha256Buffer, type ZipPartWriter } from "./zip-stream.js";

/** Yield control to the event loop so we don't block for seconds. */
const yieldTick = () => new Promise<void>((r) => setImmediate(r));

export interface PackContext {
  writer: ZipPartWriter;
  includeWorkspaceFiles: boolean;
  includeSecrets: boolean;
}

export interface ListedEntity {
  id: string;
  name: string;
}

export interface EntityPacker {
  readonly type: EntityType;
  /** Enumerate entities for this type. `"all"` returns everything. */
  list(selection: "all" | string[]): ListedEntity[];
  /** Compute direct dependency ids for the given entity (type-prefixed). */
  deps(id: string): string[];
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
        st = statSync(abs);
      } catch {
        continue;
      }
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
        st = await stat(abs);
      } catch {
        continue;
      }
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

// ---------------------------------------------------------------------------
// Skill packer: pure file copy from plugin/skills/<id>/ and skill-data/<id>/
// ---------------------------------------------------------------------------

import { homedir } from "node:os";

const PLUGIN_SKILLS_DIRS = [
  // Both locations are searched; the first hit wins for listing/deps.
  // Runtime path of the built plugin is not known here, so we probe
  // relative to ~/.openclaw/plugins/* -- in dev the paths differ.
  // A runtime-provided path is preferred; see configureSkillRoots().
];

let skillRoots: string[] = [];

/** Provide runtime skill root directories (called once at plugin init). */
export function configureSkillRoots(roots: string[]): void {
  skillRoots = roots.slice();
}

function findSkillDir(id: string): string | null {
  for (const root of skillRoots) {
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
  for (const root of skillRoots) {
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
    const json = JSON.stringify(bundle, null, 2);
    const buf = Buffer.from(json, "utf-8");
    const path = `jobs/${id}/bundle.json`;
    await ctx.writer.append(path, buf);
    return {
      type: "job",
      id,
      name: String(bundle.job.title ?? id),
      path,
      sha256: sha256Buffer(buf),
      bytes: buf.length,
      deps: this.deps(id),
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
    // 1. Metadata row.
    const metaJson = JSON.stringify(ws, null, 2);
    const metaBuf = Buffer.from(metaJson, "utf-8");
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
      deps: this.deps(id),
      partNumber: ctx.writer.openPartNumber,
    };
  },
};

function isSecretPath(relPath: string): boolean {
  const lower = relPath.toLowerCase();
  return (
    lower.endsWith(".env") ||
    lower.includes("/credentials") ||
    lower.includes("/.credentials") ||
    lower.endsWith("credentials.json") ||
    lower.endsWith("secrets.json")
  );
}

// ---------------------------------------------------------------------------
// Agent packer: openclaw.json entry + agent workspace dir + prompt-config.json
// + workspaces table row for the agent.
// ---------------------------------------------------------------------------

import { readFileSync } from "node:fs";

const OPENCLAW_DIR = join(homedir(), ".openclaw");
const OPENCLAW_CONFIG = join(OPENCLAW_DIR, "openclaw.json");

interface OpenClawAgentEntry {
  id: string;
  name: string;
  workspace?: string;
  agentDir?: string;
  skills?: string[];
  [k: string]: unknown;
}

function readOpenClawAgents(): OpenClawAgentEntry[] {
  try {
    const raw = readFileSync(OPENCLAW_CONFIG, "utf-8");
    const config = JSON.parse(raw) as Record<string, unknown>;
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
  deps(id) {
    const agent = findOpenClawAgent(id);
    if (!agent) return [];
    const deps = new Set<string>();
    for (const skill of agent.skills ?? []) {
      deps.add(depId("skill", skill));
    }
    return [...deps];
  },
  async pack(id, ctx) {
    const agent = findOpenClawAgent(id);
    if (!agent) {
      throw new Error(`agent not found in openclaw.json: ${id}`);
    }
    const base = `agents/${id}`;

    // 1. Agent config entry.
    const entryJson = JSON.stringify(agent, null, 2);
    const entryBuf = Buffer.from(entryJson, "utf-8");
    const entryPath = `${base}/config.json`;
    await ctx.writer.append(entryPath, entryBuf);

    // 2. Agent workspace directory (ROLE.md, AGENTS.md, etc).
    if (agent.workspace) {
      try {
        for await (const f of walkFilesAsync(agent.workspace)) {
          if (!ctx.includeSecrets && isSecretPath(f.relPath)) continue;
          await ctx.writer.appendFile(f.absPath, `${base}/workspace/${f.relPath}`);
        }
      } catch {
        // workspace may not exist yet
      }
    }

    // 3. Workspaces table row for this agent.
    const db = getDb();
    const wsRow = db
      .prepare(`SELECT * FROM workspaces WHERE agentId = ?`)
      .get(...sqlParams(id)) as Record<string, unknown> | undefined;
    if (wsRow) {
      const wsJson = JSON.stringify(wsRow, null, 2);
      const wsBuf = Buffer.from(wsJson, "utf-8");
      await ctx.writer.append(`${base}/workspace-row.json`, wsBuf);
    }

    return {
      type: "agent",
      id,
      name: agent.name ?? id,
      path: entryPath,
      sha256: sha256Buffer(entryBuf),
      bytes: entryBuf.length,
      deps: this.deps(id),
      partNumber: ctx.writer.openPartNumber,
    };
  },
};

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

const packers: Record<EntityType, EntityPacker | null> = {
  agent: agentPacker,
  skill: skillPacker,
  settings: null, // TODO: plugin-state.json + prompt-config.json per agent
  workspace: workspacePacker,
  session: null, // TODO: session_index row + transcript .jsonl file
  job: jobPacker,
  cron: null, // TODO: location in OpenClaw config to be confirmed
};

export function getPacker(type: EntityType): EntityPacker {
  const packer = packers[type];
  if (!packer) {
    throw new Error(`packer for entity type '${type}' is not yet implemented`);
  }
  return packer;
}

export function hasPacker(type: EntityType): boolean {
  return packers[type] !== null;
}
