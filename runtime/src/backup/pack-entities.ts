// Split out of pack.ts (chunk 21). Bodies verbatim by line range.
//
// Jobs, Workspaces and agents: the three packers that dump database rows
// alongside a file tree.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readAgentProfile } from "../agents/agent-registry.js";
import {
  resolvePlayerOneConfigPath as getConfigPath,
  isSamePath,
  WORKSPACE_STATE_DIRNAME,
  WORKSPACE_STATE_FILENAME,
} from "../canon/paths.js";
import { composeAgentsIntoConfig } from "../config/mutate.js";
import { readAgentCardNames } from "../flowdown/runtime/agent-card-names.js";
import { getOrchestrationDb as getDb, sqlParams } from "../player-one-db/orchestration-store.js";
import { normalizeAgentId } from "../routing/session-key.js";
import { textFromUnknown } from "../shared/unknown-text.js";
import { packAgentCard } from "./agent-card-pack.js";
import { depId } from "./manifest.js";
import { leftOutAsSecret, walkFilesAsync } from "./pack-files.js";
import type { EntityPacker, ListedEntity } from "./pack-types.js";
import { countFromAll, listPageFromAll } from "./paging.js";
import { redactSecrets } from "./redact.js";
import { listFolder, openFolder, walkFolder } from "./verified-walk.js";
import { sha256Buffer } from "./zip-stream.js";

// ---------------------------------------------------------------------------
// Job packer: dump rows from jobs/runs/tasks/activities/messages
// ---------------------------------------------------------------------------

export interface JobBundle {
  job: Record<string, unknown>;
  runs: Record<string, unknown>[];
  tasks: Record<string, unknown>[];
  activities: Record<string, unknown>[];
  messages: Record<string, unknown>[];
}

export function loadJobBundle(jobId: string): JobBundle | null {
  const db = getDb();
  const job = db.prepare(`SELECT * FROM jobs WHERE id = ?`).get(...sqlParams(jobId)) as
    | Record<string, unknown>
    | undefined;
  if (!job) {
    return null;
  }
  const runs = db.prepare(`SELECT * FROM runs WHERE jobId = ? ORDER BY "order" ASC`).all(...sqlParams(jobId)) as Record<
    string,
    unknown
  >[];
  const tasks = db.prepare(`SELECT * FROM tasks WHERE jobId = ?`).all(...sqlParams(jobId)) as Record<string, unknown>[];
  const activities = db
    .prepare(`SELECT * FROM activities WHERE jobId = ? ORDER BY timestamp ASC`)
    .all(...sqlParams(jobId)) as Record<string, unknown>[];
  const messages = db
    .prepare(`SELECT * FROM messages WHERE jobId = ? ORDER BY sentAt ASC`)
    .all(...sqlParams(jobId)) as Record<string, unknown>[];
  return { job, runs, tasks, activities, messages };
}

export function listAllJobs(): ListedEntity[] {
  const db = getDb();
  const rows = db.prepare(`SELECT id, title FROM jobs ORDER BY createdAt DESC`).all() as Array<{
    id: string;
    title: string;
  }>;
  return rows.map((r) => ({ id: r.id, name: r.title }));
}

/**
 * `COUNT(*)` of a table whose every row `list("all")` returns, within the
 * eligible ids when there are some. The ids go in as one JSON array, so a large
 * set never meets SQLite's bound-variable limit. Paging stays on the in-memory
 * pager: SQLite's `lower()` and `LIKE` fold ASCII only, so a native search would
 * miss "Проект" for "проект".
 */
function countRowsById(table: "jobs" | "workspaces", eligible?: ReadonlySet<string>): number {
  const db = getDb();
  const row = eligible
    ? db
        .prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE id IN (SELECT value FROM json_each(?))`)
        .get(...sqlParams(JSON.stringify([...eligible])))
    : db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get();
  return Number((row as { count: number | bigint }).count);
}

/**
 * The Workspaces a job works in, by id. The `jobs.workspaces` column is a JSON
 * array of the job's `WorkspaceRef` objects (`orchestration/types.ts`): a ref
 * names its Workspace by `workspaceId`, and a local ref without one by its
 * `uri`, the Workspace's own folder, matched where it lands rather than how it
 * is spelled (as `workspaces/access.ts` matches it). Rows from before named
 * refs held bare ids, read as ids. Anything else names no Workspace: reading
 * the objects as ids made a "workspace [object Object]" dependency, and the
 * job's own Workspace never travelled with it.
 */
export function jobWorkspaceIds(column: unknown): string[] {
  let refs: unknown;
  try {
    refs = JSON.parse(textFromUnknown(column ?? "[]"));
  } catch {
    return [];
  }
  if (!Array.isArray(refs)) {
    return [];
  }
  const ids = new Set<string>();
  let registered: Array<{ id: string; localPath: string }> | null = null;
  for (const ref of refs as unknown[]) {
    if (typeof ref === "string") {
      if (ref) {
        ids.add(ref);
      }
      continue;
    }
    if (!ref || typeof ref !== "object" || Array.isArray(ref)) {
      continue;
    }
    const { workspaceId, provider, uri } = ref as Record<string, unknown>;
    if (typeof workspaceId === "string" && workspaceId) {
      ids.add(workspaceId);
      continue;
    }
    if (provider !== "local" || typeof uri !== "string" || !uri) {
      continue;
    }
    registered ??= getDb().prepare(`SELECT id, localPath FROM workspaces`).all() as Array<{
      id: string;
      localPath: string;
    }>;
    const match = registered.find((workspace) => workspace.localPath && isSamePath(workspace.localPath, uri));
    if (match) {
      ids.add(match.id);
    }
  }
  return [...ids];
}

export const jobPacker: EntityPacker = {
  type: "job",
  list(selection) {
    if (selection === "all") {
      return listAllJobs();
    }
    const db = getDb();
    return selection.map((id) => {
      const row = db.prepare(`SELECT title FROM jobs WHERE id = ?`).get(...sqlParams(id)) as
        | { title: string }
        | undefined;
      return { id, name: row?.title ?? id };
    });
  },
  listPage: (request, context) => listPageFromAll(jobPacker, request, context),
  count: (context) => countRowsById("jobs", context?.eligible),
  deps(id) {
    const bundle = loadJobBundle(id);
    if (!bundle) {
      return [];
    }
    const deps = new Set<string>();
    for (const workspaceId of jobWorkspaceIds(bundle.job.workspaces)) {
      deps.add(depId("workspace", workspaceId));
    }
    // Agent that created the job.
    const createdByAgent = bundle.job.createdByAgent as string | null;
    if (createdByAgent) {
      deps.add(depId("agent", createdByAgent));
    }
    // Agents assigned to tasks.
    for (const t of bundle.tasks) {
      const assignedTo = t.assignedTo as string | null;
      if (assignedTo) {
        deps.add(depId("agent", assignedTo));
      }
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
      name: textFromUnknown(bundle.job.title ?? id),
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

export interface WorkspaceRow {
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

export function loadWorkspace(id: string): WorkspaceRow | null {
  const db = getDb();
  const row = db.prepare(`SELECT * FROM workspaces WHERE id = ?`).get(...sqlParams(id)) as WorkspaceRow | undefined;
  return row ?? null;
}

export const workspacePacker: EntityPacker = {
  type: "workspace",
  list(selection) {
    const db = getDb();
    if (selection === "all") {
      const rows = db.prepare(`SELECT id, name FROM workspaces ORDER BY createdAt DESC`).all() as Array<{
        id: string;
        name: string;
      }>;
      return rows;
    }
    return selection.map((id) => {
      const row = db.prepare(`SELECT name FROM workspaces WHERE id = ?`).get(...sqlParams(id)) as
        | { name: string }
        | undefined;
      return { id, name: row?.name ?? id };
    });
  },
  listPage: (request, context) => listPageFromAll(workspacePacker, request, context),
  count: (context) => countRowsById("workspaces", context?.eligible),
  deps(id) {
    const ws = loadWorkspace(id);
    if (!ws) {
      return [];
    }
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
    const metaPayload = ctx.includeSecrets ? portableMetadata : redactSecrets(portableMetadata);
    const metaBuf = Buffer.from(JSON.stringify(metaPayload, null, 2), "utf-8");
    const metaPath = `workspaces/${id}/metadata.json`;
    await ctx.writer.append(metaPath, metaBuf);

    // 2. Optional file tree under localPath.
    if (ctx.includeWorkspaceFiles && ws.localPath) {
      const base = `workspaces/${id}/files`;
      try {
        for await (const f of walkFilesAsync(ws.localPath)) {
          if (leftOutAsSecret(ctx, f.relPath, `${base}/${f.relPath}`)) {
            continue;
          }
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

// ---------------------------------------------------------------------------
// Agent packer: the registration entry, the capability profile, the contact
// card, the workspace's definition files (always) and working files (when
// ticked), the per-agent skills (when ticked), and the agent's Workspace row.
// ---------------------------------------------------------------------------

/** The folders below a workspace's root that hold part of the agent's definition. */
const AGENT_DEFINITION_FOLDERS = ["KNOWLEDGE", WORKSPACE_STATE_DIRNAME] as const;

/**
 * What defines an agent, as against what it makes.
 *
 * The files at the root of its workspace are its definition: ROLE.md,
 * AGENTS.md and SENTRY.md as the bootstrap seeds them, `prompt-config.json`,
 * `avatar.webp`, `example-prompts.md`, and whatever a pack put beside them.
 * Two places below the root are definition too: the born-configured marker
 * (`.1p/workspace-state.json`; without it the next turn seeds a
 * BOOTSTRAP.md self-gate into the restored workspace) and the `KNOWLEDGE/`
 * corpus a pack ships for its role to read. Everything else in the tree is
 * the agent's working files, which can be anything and any size, and travels
 * only when the operator ticks Workspace files. Before this split (2026-10-09)
 * a chat's agent arrived with no role and no folder at all, because the Chats
 * tab never ticks Workspace files.
 */
export function isAgentDefinitionFile(relPath: string): boolean {
  if (!relPath.includes("/")) {
    return true;
  }
  if (relPath === `${WORKSPACE_STATE_DIRNAME}/${WORKSPACE_STATE_FILENAME}`) {
    return true;
  }
  return relPath.startsWith("KNOWLEDGE/");
}

/**
 * The agent's definition files alone: the root listed once, never walked,
 * so a workspace holding a checked-out repository costs one readdir; then
 * the two definition folders, each opened without following a link.
 */
async function* walkAgentDefinitionFiles(workspace: string): AsyncGenerator<{ absPath: string; relPath: string }> {
  const root = await openFolder(workspace, null);
  if (!root) {
    return;
  }
  try {
    const entries = await listFolder(root, { statFiles: true });
    for (const entry of entries) {
      if (!entry.isDirectory) {
        yield { absPath: join(workspace, entry.name), relPath: entry.name };
      }
    }
    for (const entry of entries) {
      if (!entry.isDirectory || !entry.info || !AGENT_DEFINITION_FOLDERS.includes(entry.name as never)) {
        continue;
      }
      const folder = await openFolder(entry.path, entry.info);
      if (!folder) {
        continue;
      }
      try {
        for await (const file of walkFolder(folder, { openFiles: false }, entry.name)) {
          if (isAgentDefinitionFile(file.relPath)) {
            yield { absPath: join(workspace, ...file.relPath.split("/")), relPath: file.relPath };
          }
        }
      } finally {
        await folder.handle.close();
      }
    }
  } finally {
    await root.handle.close();
  }
}

export interface PlayerOneAgentEntry {
  id: string;
  name: string;
  workspace?: string;
  agentDir?: string;
  skills?: string[];
  [k: string]: unknown;
}

// Read agents EXACTLY as the gateway/applier does: resolve the config path via
// getConfigPath() (honours PLAYER_ONE_CONFIG_PATH / PLAYER_ONE_STATE_DIR on k8s
// tenants) and compose the per-agent mirror files in. In the default "only"
// mode 1p.json carries no agents.list — the agents live in
// <state>/agents/<id>/agent.json, and only composeAgentsIntoConfig surfaces
// them. Reading ~/.1p/1p.json raw (the old behaviour) returned an
// empty list in production and the wrong file on k8s, breaking agent export.
export function readPlayerOneAgents(): PlayerOneAgentEntry[] {
  try {
    const raw = readFileSync(getConfigPath(), "utf-8");
    const config = composeAgentsIntoConfig(JSON.parse(raw) as Record<string, unknown>);
    const agents = (config.agents as Record<string, unknown> | undefined) ?? {};
    const list = (agents.list as PlayerOneAgentEntry[] | undefined) ?? [];
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

export function findPlayerOneAgent(id: string): PlayerOneAgentEntry | null {
  return readPlayerOneAgents().find((a) => a.id === id) ?? null;
}

export const agentPacker: EntityPacker = {
  type: "agent",
  list(selection) {
    const all = readPlayerOneAgents();
    // An agent's name is its card's; the registration's is an older build's copy.
    const cards = readAgentCardNames();
    const nameOf = (id: string, entry?: PlayerOneAgentEntry) =>
      cards.get(normalizeAgentId(id))?.name ?? entry?.name ?? id;
    if (selection === "all") {
      return all.map((a) => ({ id: a.id, name: nameOf(a.id, a) }));
    }
    const byId = new Map(all.map((a) => [a.id, a]));
    return selection.map((id) => ({ id, name: nameOf(id, byId.get(id)) }));
  },
  listPage: (request, context) => listPageFromAll(agentPacker, request, context),
  count: (context) => countFromAll(agentPacker, context),
  deps() {
    // Self-contained: an agent's config + workspace row travel inline, its own
    // files/skills via the includeWorkspaceFiles/includeAgentSkills flags.
    // Bundled system skills are never exported, and shared custom skills are
    // their own selectable entity — so an agent has no pack-time deps.
    return [];
  },
  async pack(id, ctx) {
    const agent = findPlayerOneAgent(id);
    if (!agent) {
      throw new Error(`agent not found in 1p.json: ${id}`);
    }
    const base = `agents/${id}`;

    // 1. Agent config entry. Redact secret-named fields (model/provider API
    //    keys, MCP tokens, env) unless secrets were explicitly requested.
    //    Host-specific directories are never portable, so the importer derives
    //    fresh target paths instead of receiving the source machine's paths.
    const portableAgent: Record<string, unknown> = { ...agent };
    delete portableAgent.workspace;
    delete portableAgent.agentDir;
    const entryPayload = ctx.includeSecrets ? portableAgent : redactSecrets(portableAgent);
    const entryBuf = Buffer.from(JSON.stringify(entryPayload, null, 2), "utf-8");
    const entryPath = `${base}/config.json`;
    await ctx.writer.append(entryPath, entryBuf);

    // 1b. The capability profile (`agents/<id>/profile.json`: role, domain,
    //     strengths, search keywords), which the census has always named this
    //     packer the owner of. An agent without one (a built-in) carries none.
    const profile = readAgentProfile(id);
    if (profile) {
      const profilePayload = ctx.includeSecrets ? profile : redactSecrets(profile as Record<string, unknown>);
      await ctx.writer.append(
        `${base}/profile.json`,
        Buffer.from(`${JSON.stringify(profilePayload, null, 2)}\n`, "utf-8"),
      );
    }

    // 1c. The contact card: the agent's name, emoji and picture
    //     (agent-card-pack.ts). An agent with none carries none.
    const cardName = await packAgentCard(id, base, ctx.writer);

    // 2. The workspace. Its definition (`isAgentDefinitionFile`) travels with
    //    every agent; its working files only with includeWorkspaceFiles, since
    //    an active workspace can be huge. The per-agent skills subdir is
    //    packed separately (step 3) so "workspace files" and "agent skills"
    //    stay independently selectable: exclude it here to avoid packing it twice.
    if (agent.workspace) {
      const files = ctx.includeWorkspaceFiles
        ? walkFilesAsync(agent.workspace)
        : walkAgentDefinitionFiles(agent.workspace);
      for await (const f of files) {
        if (f.relPath === "skills" || f.relPath.startsWith("skills/")) {
          continue;
        }
        if (leftOutAsSecret(ctx, f.relPath, `${base}/workspace/${f.relPath}`)) {
          continue;
        }
        await ctx.writer.appendFile(f.absPath, `${base}/workspace/${f.relPath}`);
      }
    }

    // 3. Per-agent skills (`<workspace>/skills/`) — the agent's UNIQUE skills,
    //    independent of includeWorkspaceFiles.
    if (agent.workspace && ctx.includeAgentSkills) {
      try {
        for await (const f of walkFilesAsync(join(agent.workspace, "skills"))) {
          if (leftOutAsSecret(ctx, f.relPath, `${base}/skills/${f.relPath}`)) {
            continue;
          }
          await ctx.writer.appendFile(f.absPath, `${base}/skills/${f.relPath}`);
        }
      } catch {
        // no per-agent skills
      }
    }

    // 4. Workspaces table row for this agent.
    const db = getDb();
    const wsRow = db.prepare(`SELECT * FROM workspaces WHERE agentId = ?`).get(...sqlParams(id)) as
      | Record<string, unknown>
      | undefined;
    if (wsRow) {
      const portableWorkspaceRow = { ...wsRow };
      delete portableWorkspaceRow.localPath;
      const wsPayload = ctx.includeSecrets ? portableWorkspaceRow : redactSecrets(portableWorkspaceRow);
      const wsBuf = Buffer.from(JSON.stringify(wsPayload, null, 2), "utf-8");
      await ctx.writer.append(`${base}/workspace-row.json`, wsBuf);
    }

    return {
      type: "agent",
      id,
      name: cardName ?? agent.name ?? id,
      path: entryPath,
      sha256: sha256Buffer(entryBuf),
      bytes: entryBuf.length,
      deps: await this.deps(id),
      partNumber: ctx.writer.openPartNumber,
    };
  },
};
