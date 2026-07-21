/**
 * Memory systems registry — data-access helpers.
 *
 * One row per memory system on this instance. Source of truth is the four
 * contract files on disk (README.md, READ.md, WRITE.md, access.json) at
 * <system_root>; this module owns the SQLite cache the scanner and the
 * `memory_systems.register` RPC populate.
 *
 * Two flavours of memory system are tracked:
 *   - Legacy engram — lives in the main Easy workspace at <workspace>/engram/
 *     (or <workspace>/fold/engram/). Detected by the v0.2.2 upgrade after
 *     contract files exist at that root. `is_legacy_engram = 1`.
 *   - Two-zone systems — their own Easy workspace `mem-<slug>/` with
 *     `system/` + `memory/` subdirs. `is_legacy_engram = 0`.
 *
 * The data-access functions never reach the filesystem on their own — the
 * RPC layer / scanner reads/writes contract files and passes parsed values
 * in. This keeps the module testable and SQLite-only.
 */

import { existsSync, readdirSync, readFileSync, statSync, writeFileSync, mkdirSync, appendFileSync } from "fs";
import { join, basename, dirname, resolve } from "path";
import { getFoldSource } from "openclaw/plugin-sdk/context-sources";
import { getDb, sqlParams } from "./db.js";
import {
  deleteGlobalMemoryConnection,
  deleteLinksForEntity,
} from "./projects.js";
import { corePrimaryAgentForMemorySlug } from "./memory-system-primary.js";
import { projectWorkspaceOwnershipById } from "./project-workspace-scope.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type Audience = "internal" | "public";

export interface AccessJsonAgentEntry {
  r: boolean;
  w: boolean;
  /**
   * `s` = "search-default". When true, this memory system is included in
   * the agent's `context_search` auto fan-out. When false (and `r: true`),
   * the agent can still query this system explicitly by targeting its
   * slug, but it does not show up in their default search results — so
   * other agents' memories don't bleed into every fan-out just because
   * the access flag was granted.
   *
   * Older access.json files without the `s` field default `s = r` on
   * load (preserves prior behaviour: anyone with read auto-included).
   * New memories generated via `memory_system_create` with an
   * `owner_agent` set: owner gets `s: true`, everyone else gets
   * `s: false` regardless of `r`.
   */
  s: boolean;
}

export interface AccessJson {
  audience: Audience;
  owners: string[];
  agents: Record<string, AccessJsonAgentEntry>;
}

export interface MemorySystemRow {
  slug: string;
  workspace_path: string;
  system_root: string;
  audience: Audience;
  purpose: string | null;
  /** Display title — cache of the README H1 (single source on disk). Null → callers fall back to slug. */
  title: string | null;
  /** Recall-time summary — cache of the README `## Summary` line. Null → callers fall back to purpose. */
  summary: string | null;
  categories: string[];
  access_json: AccessJson;
  fold_project: string | null;
  /** Immutable Fold project UUID. Survives slug renames. Null if no Fold attached. */
  fold_project_id: string | null;
  /** Fold endpoint URL the project lives on. Disambiguates multi-endpoint setups. */
  fold_endpoint_url: string | null;
  /** Env var name that holds the Fold API token for this endpoint. */
  fold_token_var: string | null;
  is_legacy_engram: boolean;
  created_at: string;
  updated_at: string;
  last_indexed: string | null;
  threshold_files: number;
  threshold_minutes: number;
  sleep_enabled: boolean;
  last_sleep_at: string | null;
  /** Last attempted sleep start. This gates automatic runs even when launch fails. */
  last_sleep_started_at: string | null;
  /** Session key of the durable in-flight sleep run. */
  sleep_run_id: string | null;
  /** Pending-work keys captured before the in-flight run started. */
  sleep_pending_snapshot: string[];
  /** Persistent automatic-sleep circuit breaker. */
  sleep_fault_at: string | null;
  sleep_fault_reason: string | null;
  /** Canonical ownership classification cached from system/settings.json. */
  space_kind: "agent" | "shared";
  /** Owning agent for an agent-primary Memory Space; null for shared spaces. */
  owner_agent_id: string | null;
}

/** What an agent may do to a zone's structure inside memory/.
 *  - curated:        agent continuously organizes (inbox -> concepts/events).
 *  - organize-once:  one intelligent pass on a fresh drop, then hands-off (user/).
 *  - sharded:        mechanical reshape for navigability only, never by meaning (library/).
 *  - untouched:      never moved/renamed (mounts, sacred user structure). */
export type ZonePolicy = "curated" | "organize-once" | "sharded" | "untouched";

export interface MemoryZone {
  /** Folder under memory/ (e.g. "inbox", "library", "user", "drive"). */
  path: string;
  policy: ZonePolicy;
  /** Optional external mount backing this zone (e.g. a Google Drive). Implies
   *  the agent never reorganizes it — treated as `untouched`. */
  mount?: string;
}

export interface MemorySystemSettings {
  sleep: {
    threshold_files: number;
    threshold_minutes: number;
    enabled: boolean;
  };
  /** Name of a `memory-style-*` skill that describes the writer protocol
   *  for this system. When set, save_memory surfaces the skill alongside
   *  the system's WRITE.md so the LLM can load the canonical filing rules
   *  instead of re-deriving them from a long WRITE.md. WRITE.md still
   *  exists and may carry per-system tweaks; the skill is the default
   *  shape, WRITE.md is the local override. null = no skill, WRITE.md is
   *  the sole source (legacy engrams, bespoke systems). */
  memory_write_skill: string | null;
  /** Zones under memory/ and their mutation policy. null/absent => DEFAULT_ZONES.
   *  Governs who reorganizes each sub-area; everything under memory/ is still
   *  Fold-indexed and searchable regardless of policy. */
  zones: MemoryZone[] | null;
  /** Agent-primary spaces follow their owning agent into project context. */
  space_kind: "agent" | "shared";
  /** Exactly one primary Memory Space may name a given agent. */
  owner_agent_id: string | null;
}

export const DEFAULT_SETTINGS: MemorySystemSettings = {
  sleep: { threshold_files: 10, threshold_minutes: 60, enabled: true },
  memory_write_skill: null,
  zones: null,
  space_kind: "shared",
  owner_agent_id: null,
};

/** Default zone set: scaffolded on new systems, and the effective zones when
 *  settings.zones is null/absent. inbox/concepts/events are the curated
 *  evolving memory; library/ is a mechanically-sharded reference drop zone;
 *  user/ is the operator's own space (organize once, then hands-off). */
export const DEFAULT_ZONES: MemoryZone[] = [
  { path: "inbox", policy: "curated" },
  { path: "concepts", policy: "curated" },
  { path: "events", policy: "curated" },
  { path: "library", policy: "sharded" },
  { path: "user", policy: "organize-once" },
];

const ZONE_POLICIES: ZonePolicy[] = ["curated", "organize-once", "sharded", "untouched"];

/** The effective zones for a system: settings.zones if set, else DEFAULT_ZONES. */
export function resolveZones(settings: MemorySystemSettings): MemoryZone[] {
  return settings.zones && settings.zones.length > 0 ? settings.zones : DEFAULT_ZONES;
}

/** The policy governing a path under memory/ — matched on the top-level folder
 *  (the zone). A `mount` forces `untouched`. Returns null when no zone matches
 *  (an unknown top-level folder the operator added; caller decides how to treat
 *  it — default to leaving it alone). */
export function zonePolicyForPath(settings: MemorySystemSettings, relPathUnderMemory: string): ZonePolicy | null {
  const top = relPathUnderMemory.replace(/^[\\/]+/, "").replace(/\\/g, "/").split("/")[0];
  if (!top) return null;
  for (const z of resolveZones(settings)) {
    const zoneTop = z.path.replace(/^[\\/]+/, "").replace(/\\/g, "/").split("/")[0];
    if (zoneTop === top) return z.mount ? "untouched" : z.policy;
  }
  return null;
}

export interface MemorySystemDetail extends MemorySystemRow {
  readme_md: string | null;
  read_md: string | null;
  write_md: string | null;
}

export interface RegisterInput {
  slug: string;
  workspace_path: string;
  system_root: string;
  fold_project?: string | null;
  /** Pass alongside fold_project to make the binding robust to slug renames. */
  fold_project_id?: string | null;
  fold_endpoint_url?: string | null;
  fold_token_var?: string | null;
  is_legacy_engram?: boolean;
}

// ---------------------------------------------------------------------------
// Contract file helpers (filesystem)
//
// Layout (current, post-2026-05-19 restructure):
//   <root>/
//     README.md            ← contract: who this is for
//     READ.md              ← contract: how to query
//     WRITE.md             ← contract: how to file
//     system/
//       access.json        ← ACLs (moved out of root)
//       changelog.md
//       sleep-log.md
//     memory/
//       inbox/             ← pending entries (Fold-indexed now that it's under memory/)
//       concepts/<cat>/
//       library/
//       events/ ...
//
// Legacy layout (pre-restructure, still tolerated on read):
//   <root>/access.json
//   <root>/inbox/
//
// Resolvers below prefer the new location, fall back to the legacy one.
// Writes always target the new location.
// ---------------------------------------------------------------------------

const ROOT_CONTRACT_FILES = ["README.md", "READ.md", "WRITE.md"] as const;

/** Resolve the access.json path for an existing system: new location wins,
 *  legacy root-level location falls back. Use this for READS. */
export function accessJsonPath(systemRoot: string): string {
  const next = join(systemRoot, "system", "access.json");
  if (existsSync(next)) return next;
  const legacy = join(systemRoot, "access.json");
  if (existsSync(legacy)) return legacy;
  return next; // default to new location for writes when neither exists
}

/** Always returns the canonical (new) access.json path. Use this for WRITES
 *  that should land in the system/ subdir even when a legacy file is still
 *  present. */
export function accessJsonWritePath(systemRoot: string): string {
  return join(systemRoot, "system", "access.json");
}

export function contractFilesPresent(systemRoot: string): boolean {
  if (!ROOT_CONTRACT_FILES.every((f) => existsSync(join(systemRoot, f)))) return false;
  // access.json may live at <root>/system/access.json (new) or <root>/access.json (legacy)
  if (existsSync(join(systemRoot, "system", "access.json"))) return true;
  if (existsSync(join(systemRoot, "access.json"))) return true;
  return false;
}

/** Returns true if the path looks like an engram v1 layout that needs upgrading. */
export function isLegacyEngramCandidate(systemRoot: string): boolean {
  if (!existsSync(systemRoot)) return false;
  if (!existsSync(join(systemRoot, "memory.md"))) return false;
  if (!isDir(join(systemRoot, "inbox"))) return false;
  if (!isDir(join(systemRoot, "concepts"))) return false;
  // If contract files are already there, it's been upgraded — not a candidate.
  if (contractFilesPresent(systemRoot)) return false;
  return true;
}

function isDir(p: string): boolean {
  try { return statSync(p).isDirectory(); } catch { return false; }
}

function readFileOrNull(p: string): string | null {
  try { return readFileSync(p, "utf8"); } catch { return null; }
}

/**
 * Find engram roots inside a workspace. Returns the first match it finds in
 * priority order. Caller decides whether the result is a v1 candidate
 * (needs upgrade) or already has contract files.
 */
export function findEngramRoot(workspacePath: string): string | null {
  const candidates = [
    join(workspacePath, "fold", "engram"),  // post-0.1.14
    join(workspacePath, "engram"),          // legacy / project repos
  ];
  for (const c of candidates) {
    if (isDir(c) && existsSync(join(c, "memory.md"))) return c;
  }
  return null;
}

/** List concept-category subdirectories. Checks three shapes in order:
 *  1. `<root>/memory/concepts/` — new canonical (memory_system_create).
 *  2. `<root>/engram/concepts/` — legacy engram with the 0.2.2 fold/ wrapper.
 *  3. `<root>/concepts/` — older legacy (engram folder IS system_root).
 *  Hidden / dot folders skipped. */
export function listCategoryDirs(systemRoot: string): string[] {
  const candidates = [
    join(systemRoot, "memory", "concepts"),
    join(systemRoot, "engram", "concepts"),
    join(systemRoot, "concepts"),
  ];
  const conceptsPath = candidates.find((c) => isDir(c));
  if (!conceptsPath) return [];
  try {
    return readdirSync(conceptsPath, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith("."))
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
}

/** Parse and validate access.json. Returns null + reason if invalid. */
export function parseAccessJson(raw: string): { ok: true; value: AccessJson } | { ok: false; error: string } {
  let parsed: any;
  try { parsed = JSON.parse(raw); }
  catch (e: any) { return { ok: false, error: `invalid JSON: ${e?.message ?? e}` }; }
  if (typeof parsed !== "object" || parsed === null) return { ok: false, error: "root must be an object" };
  const audience = parsed.audience;
  if (audience !== "internal" && audience !== "public") {
    return { ok: false, error: `audience must be "internal" or "public" (got ${JSON.stringify(audience)})` };
  }
  const owners = Array.isArray(parsed.owners) ? parsed.owners.filter((o: any) => typeof o === "string") : [];
  const agentsRaw = parsed.agents;
  if (typeof agentsRaw !== "object" || agentsRaw === null) return { ok: false, error: "agents must be an object" };
  if (!agentsRaw["*"]) return { ok: false, error: "agents must include a '*' fallback row" };
  const agents: Record<string, AccessJsonAgentEntry> = {};
  for (const [name, entry] of Object.entries(agentsRaw)) {
    const e: any = entry;
    if (typeof e?.r !== "boolean" || typeof e?.w !== "boolean") {
      return { ok: false, error: `agent "${name}" must have boolean r/w flags` };
    }
    // Back-compat: older access.json files predate the `s` flag and may
    // still carry a now-retired `p` (promote) flag — both are tolerated
    // on read. `s` defaults to `r` so prior behaviour (anyone with read
    // was auto-included in context_search) is preserved on existing
    // systems. `p` is silently discarded.
    const s = typeof e.s === "boolean" ? e.s : !!e.r;
    agents[name] = { r: e.r, w: e.w, s };
  }
  return { ok: true, value: { audience, owners, agents } };
}

/** Read and parse all four contract files from disk. Throws if access.json is invalid. */
export function readContractFiles(systemRoot: string): {
  readme_md: string | null;
  read_md: string | null;
  write_md: string | null;
  access: AccessJson | null;
  accessError?: string;
} {
  const readme_md = readFileOrNull(join(systemRoot, "README.md"));
  const read_md = readFileOrNull(join(systemRoot, "READ.md"));
  const write_md = readFileOrNull(join(systemRoot, "WRITE.md"));
  const accessRaw = readFileOrNull(accessJsonPath(systemRoot));
  if (!accessRaw) return { readme_md, read_md, write_md, access: null };
  const parsed = parseAccessJson(accessRaw);
  if (!parsed.ok) return { readme_md, read_md, write_md, access: null, accessError: parsed.error };
  return { readme_md, read_md, write_md, access: parsed.value };
}

/** First paragraph of README.md — the routing purpose. */
export function purposeFromReadme(readme: string | null): string | null {
  if (!readme) return null;
  const body = readme.replace(/^---[\s\S]*?---\n?/, ""); // strip frontmatter
  for (const para of body.split(/\n\s*\n/)) {
    const trimmed = para.trim();
    if (trimmed.length === 0) continue;
    if (trimmed.startsWith("#")) continue; // skip headings
    // Strip simple markdown for the routing purpose
    return trimmed.replace(/[*_`]/g, "").slice(0, 280);
  }
  return null;
}

/** Display title — the first ATX heading of README.md, at ANY level (`#`,
 *  `##`, …). The README's leading heading is the single source of truth for
 *  the title; this just reads it. Existing systems' READMEs commonly lead
 *  with `##`, so matching H1-only would miss them. Null when no heading. */
export function titleFromReadme(readme: string | null): string | null {
  if (!readme) return null;
  const body = readme.replace(/^---[\s\S]*?---\n?/, ""); // strip frontmatter
  for (const line of body.split("\n")) {
    const m = /^#{1,6}\s+(.+?)\s*$/.exec(line);
    if (m) {
      const t = m[1].replace(/[*_`]/g, "").trim().slice(0, 120);
      return t.length > 0 ? t : null;
    }
  }
  return null;
}

/** Recall-time summary — the first non-empty line under a `## Summary`
 *  heading in README.md. Surfaced in context_search result headers so an
 *  agent knows which system a hit came from. Null when absent (callers fall
 *  back to the longer `purpose`). */
export function summaryFromReadme(readme: string | null): string | null {
  if (!readme) return null;
  const body = readme.replace(/^---[\s\S]*?---\n?/, "");
  const lines = body.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (/^##\s+summary\s*$/i.test(lines[i].trim())) {
      for (let j = i + 1; j < lines.length; j++) {
        const t = lines[j].trim();
        if (t.length === 0) continue;
        if (t.startsWith("#")) break; // hit the next heading without content
        return t.replace(/[*_`]/g, "").slice(0, 200);
      }
      return null;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Registry CRUD
// ---------------------------------------------------------------------------

function rowFromDb(row: any): MemorySystemRow {
  const ownerAgentId = typeof row.owner_agent_id === "string" && row.owner_agent_id.trim()
    ? row.owner_agent_id.trim()
    : null;
  const spaceKind = row.space_kind === "agent" && ownerAgentId ? "agent" : "shared";
  return {
    slug: String(row.slug),
    workspace_path: String(row.workspace_path),
    system_root: String(row.system_root),
    audience: row.audience === "public" ? "public" : "internal",
    purpose: row.purpose ?? null,
    title: row.title ?? null,
    summary: row.summary ?? null,
    categories: safeJson(row.categories, []) as string[],
    access_json: safeJson(row.access_json, { audience: "internal", owners: [], agents: { "*": { r: false, w: false, s: false } } }) as AccessJson,
    fold_project: row.fold_project ?? null,
    fold_project_id: row.fold_project_id ?? null,
    fold_endpoint_url: row.fold_endpoint_url ?? null,
    fold_token_var: row.fold_token_var ?? null,
    is_legacy_engram: !!row.is_legacy_engram,
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
    last_indexed: row.last_indexed ?? null,
    threshold_files: typeof row.threshold_files === "number" ? row.threshold_files : 10,
    threshold_minutes: typeof row.threshold_minutes === "number" ? row.threshold_minutes : 60,
    sleep_enabled: row.sleep_enabled === undefined ? true : !!row.sleep_enabled,
    last_sleep_at: row.last_sleep_at ?? null,
    last_sleep_started_at: row.last_sleep_started_at ?? null,
    sleep_run_id: row.sleep_run_id ?? null,
    sleep_pending_snapshot: safeJson(row.sleep_pending_snapshot, []) as string[],
    sleep_fault_at: row.sleep_fault_at ?? null,
    sleep_fault_reason: row.sleep_fault_reason ?? null,
    space_kind: spaceKind,
    owner_agent_id: spaceKind === "agent" ? ownerAgentId : null,
  };
}

function safeJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string") return fallback;
  try { return JSON.parse(raw) as T; } catch { return fallback; }
}

export function listMemorySystems(): MemorySystemRow[] {
  const db = getDb();
  const rows = db.prepare("SELECT * FROM memory_systems ORDER BY slug ASC").all();
  return rows.map(rowFromDb);
}

/** List the canonical one-per-agent primary Memory Spaces. Shared and malformed
 * rows are excluded so callers can safely derive agent-owned relationships. */
export function listPrimaryAgentMemorySystems(): MemorySystemRow[] {
  return listMemorySystems().filter(
    (row) => row.space_kind === "agent" && row.owner_agent_id !== null,
  );
}

/** Resolve one agent's primary Memory Space. The partial unique index makes
 * this a zero-or-one relationship. */
export function getPrimaryAgentMemorySystem(agentId: string): MemorySystemRow | null {
  const cleanAgentId = agentId.trim();
  if (!cleanAgentId) return null;
  const db = getDb();
  const row = db.prepare(
    `SELECT * FROM memory_systems
      WHERE space_kind = 'agent' AND owner_agent_id = ?
      LIMIT 1`,
  ).get(...sqlParams(cleanAgentId));
  return row ? rowFromDb(row) : null;
}

export function getMemorySystem(slug: string): MemorySystemRow | null {
  const db = getDb();
  const row = db.prepare("SELECT * FROM memory_systems WHERE slug = ?").get(...sqlParams(slug));
  return row ? rowFromDb(row) : null;
}

/** Look a system up by its on-disk root — the true idempotency key for scan
 *  sweeps, where the same engram may have been registered under any of several
 *  slug conventions ("engram", "<agent>-engram", …). */
export function findMemorySystemBySystemRoot(systemRoot: string): MemorySystemRow | null {
  const db = getDb();
  const row = db.prepare("SELECT * FROM memory_systems WHERE system_root = ?").get(...sqlParams(systemRoot));
  return row ? rowFromDb(row) : null;
}

export function getMemorySystemDetail(slug: string): MemorySystemDetail | null {
  const row = getMemorySystem(slug);
  if (!row) return null;
  const files = readContractFiles(row.system_root);
  return { ...row, readme_md: files.readme_md, read_md: files.read_md, write_md: files.write_md };
}

/**
 * Upsert a memory system from its contract files. Throws if access.json is
 * missing or invalid — caller is expected to verify presence first.
 */
export function registerMemorySystem(input: RegisterInput): MemorySystemRow {
  const { slug, workspace_path, system_root } = input;
  if (!slug) throw new Error("slug is required");
  if (!system_root) throw new Error("system_root is required");
  if (!contractFilesPresent(system_root)) {
    throw new Error(`contract files missing at ${system_root} (need README.md, READ.md, WRITE.md, access.json)`);
  }
  const files = readContractFiles(system_root);
  if (!files.access) throw new Error(`access.json invalid at ${system_root}: ${files.accessError ?? "unknown"}`);

  const now = new Date().toISOString();
  const purpose = purposeFromReadme(files.readme_md);
  const title = titleFromReadme(files.readme_md);
  const summary = summaryFromReadme(files.readme_md);
  const categories = listCategoryDirs(system_root);
  const settings = readSettings(system_root);
  const db = getDb();
  const existing = db
    .prepare("SELECT created_at, fold_project, fold_project_id, fold_endpoint_url, fold_token_var, is_legacy_engram FROM memory_systems WHERE slug = ?")
    .get(...sqlParams(slug)) as any;
  const created_at = existing?.created_at ?? now;
  // Fold binding + legacy flag: field ABSENT (undefined) = preserve what the
  // row already has; explicit null = clear (the set_fold_project RPC's
  // documented unbind path). A bare re-register (scan sweep, title refresh)
  // must never strip a live binding or demote a legacy engram.
  const fold_project = input.fold_project === undefined ? (existing?.fold_project ?? null) : input.fold_project;
  const fold_project_id = input.fold_project_id === undefined ? (existing?.fold_project_id ?? null) : input.fold_project_id;
  const fold_endpoint_url = input.fold_endpoint_url === undefined ? (existing?.fold_endpoint_url ?? null) : input.fold_endpoint_url;
  const fold_token_var = input.fold_token_var === undefined ? (existing?.fold_token_var ?? null) : input.fold_token_var;
  const is_legacy_engram = input.is_legacy_engram === undefined ? !!existing?.is_legacy_engram : input.is_legacy_engram;

  db.prepare(`
    INSERT INTO memory_systems
      (slug, workspace_path, system_root, audience, purpose, title, summary, categories,
       access_json, fold_project, fold_project_id, fold_endpoint_url, fold_token_var,
       is_legacy_engram, created_at, updated_at, last_indexed,
       threshold_files, threshold_minutes, sleep_enabled, space_kind, owner_agent_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(slug) DO UPDATE SET
      workspace_path = excluded.workspace_path,
      system_root = excluded.system_root,
      audience = excluded.audience,
      purpose = excluded.purpose,
      title = excluded.title,
      summary = excluded.summary,
      categories = excluded.categories,
      access_json = excluded.access_json,
      fold_project = excluded.fold_project,
      fold_project_id = excluded.fold_project_id,
      fold_endpoint_url = excluded.fold_endpoint_url,
      fold_token_var = excluded.fold_token_var,
      is_legacy_engram = excluded.is_legacy_engram,
      threshold_files = excluded.threshold_files,
      threshold_minutes = excluded.threshold_minutes,
      sleep_enabled = excluded.sleep_enabled,
      space_kind = excluded.space_kind,
      owner_agent_id = excluded.owner_agent_id,
      updated_at = excluded.updated_at,
      last_indexed = excluded.last_indexed
  `).run(...sqlParams(
    slug,
    workspace_path,
    system_root,
    files.access.audience,
    purpose,
    title,
    summary,
    JSON.stringify(categories),
    JSON.stringify(files.access),
    fold_project,
    fold_project_id,
    fold_endpoint_url,
    fold_token_var,
    is_legacy_engram ? 1 : 0,
    created_at,
    now,
    now,
    settings.sleep.threshold_files,
    settings.sleep.threshold_minutes,
    settings.sleep.enabled ? 1 : 0,
    settings.space_kind,
    settings.owner_agent_id,
  ));
  const registered = getMemorySystem(slug)!;
  if (registered.space_kind === "agent" || registered.owner_agent_id) {
    deleteLinksForEntity("memory", slug);
  }
  for (const [workspaceId, ownership] of projectWorkspaceOwnershipById()) {
    if (ownership.memorySpaceIds.includes(slug)) {
      deleteLinksForEntity("workspace", workspaceId);
    }
  }
  return registered;
}

/** Delete a row. Filesystem is untouched. */
export function deleteMemorySystem(slug: string): boolean {
  const db = getDb();
  const res = db.prepare("DELETE FROM memory_systems WHERE slug = ?").run(...sqlParams(slug));
  const deleted = (res.changes ?? 0) > 0;
  if (deleted) deleteLinksForEntity("memory", slug);
  return deleted;
}

/**
 * Update access.json on disk AND in the DB row. Appends a one-line entry to
 * system/changelog.md (or creates it if absent) so changes are auditable.
 * Returns the updated row.
 */
export function updateAccessJson(slug: string, nextAccess: AccessJson, actor: string): MemorySystemRow {
  const row = getMemorySystem(slug);
  if (!row) throw new Error(`memory system not found: ${slug}`);
  // Validate the new access.json shape using the same parser
  const validated = parseAccessJson(JSON.stringify(nextAccess));
  if (!validated.ok) throw new Error(`invalid access.json: ${validated.error}`);

  // Write access.json to its canonical location under <root>/system/.
  // Ensure the parent dir exists (older legacy systems may not have system/
  // yet). After this write, any legacy `<root>/access.json` is shadowed by
  // the new file because accessJsonPath() prefers the new location.
  const accessPath = accessJsonWritePath(row.system_root);
  mkdirSync(dirname(accessPath), { recursive: true });
  writeFileSync(accessPath, JSON.stringify(validated.value, null, 2) + "\n", "utf8");

  // Changelog lives under system/ (created above if it didn't exist).
  const systemDir = join(row.system_root, "system");
  const changelogPath = join(systemDir, "changelog.md");
  const entry = `- ${new Date().toISOString()} [${actor}] access.json edited\n`;
  if (existsSync(changelogPath)) appendFileSync(changelogPath, entry);
  else writeFileSync(changelogPath, `# Changelog\n\n${entry}`, "utf8");

  // Re-register so the DB row picks up the new access + any other drift
  return registerMemorySystem({
    slug,
    workspace_path: row.workspace_path,
    system_root: row.system_root,
    fold_project: row.fold_project,
    fold_project_id: row.fold_project_id,
    fold_endpoint_url: row.fold_endpoint_url,
    fold_token_var: row.fold_token_var,
    is_legacy_engram: row.is_legacy_engram,
  });
}

/** Replace the first ATX heading of a README with a new title, preserving the
 *  heading's existing level (`#`/`##`/…), frontmatter, and everything else.
 *  If there's no heading at all, prepend an H1. */
function rewriteReadmeTitle(readme: string, title: string): string {
  const fmMatch = /^(---[\s\S]*?---\n?)/.exec(readme);
  const fm = fmMatch ? fmMatch[1] : "";
  const body = fmMatch ? readme.slice(fm.length) : readme;
  const lines = body.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const m = /^(#{1,6})\s+/.exec(lines[i]);
    if (m) {
      lines[i] = `${m[1]} ${title}`; // keep the existing heading level
      return fm + lines.join("\n");
    }
  }
  return fm + `# ${title}\n\n` + body;
}

/**
 * Set a system's display title. The README H1 is the single source of truth,
 * so this rewrites the H1 in place (read-modify-write), appends a changelog
 * entry, and re-registers so the cached `title` column refreshes. No
 * settings.json involvement — keeps the title clear of the whole-object
 * settings-write footgun. Returns the updated row.
 */
export function setMemorySystemTitle(slug: string, title: string, actor: string): MemorySystemRow {
  const row = getMemorySystem(slug);
  if (!row) throw new Error(`memory system not found: ${slug}`);
  const clean = title.replace(/[\r\n]+/g, " ").trim();
  if (!clean) throw new Error("title cannot be empty");

  const readmePath = join(row.system_root, "README.md");
  const existing = readFileOrNull(readmePath) ?? "";
  writeFileSync(readmePath, rewriteReadmeTitle(existing, clean), "utf8");

  const systemDir = join(row.system_root, "system");
  mkdirSync(systemDir, { recursive: true });
  const changelogPath = join(systemDir, "changelog.md");
  const entry = `- ${new Date().toISOString()} [${actor}] title set to "${clean}"\n`;
  if (existsSync(changelogPath)) appendFileSync(changelogPath, entry);
  else writeFileSync(changelogPath, `# Changelog\n\n${entry}`, "utf8");

  return registerMemorySystem({
    slug,
    workspace_path: row.workspace_path,
    system_root: row.system_root,
    fold_project: row.fold_project,
    fold_project_id: row.fold_project_id,
    fold_endpoint_url: row.fold_endpoint_url,
    fold_token_var: row.fold_token_var,
    is_legacy_engram: row.is_legacy_engram,
  });
}

// ---------------------------------------------------------------------------
// Scanner — walk known paths and reconcile the registry. Called from boot
// + on a 1h interval. Returns the slugs touched this pass.
// ---------------------------------------------------------------------------

/**
 * Scan a set of workspace roots for memory systems. For each workspace:
 *   - Check for an engram folder (legacy or post-0.1.14). If it has contract
 *     files, register it. If it's a v1 candidate, leave it for the operator
 *     to upgrade via the UI.
 *   - Walk <workspace>/memories/ for two-zone-shape memory systems (root
 *     has the four contract files).
 *
 * Returns a summary of what was found.
 */
export interface ScanReport {
  registered: string[];
  skipped_v1_engrams: string[];
  /** Duplicate on-disk copies whose slug is already registered at a different,
   *  still-live root (e.g. an abandoned first home after a re-create). Skipped
   *  so they can't steal the slug and flip the live system's root every sweep. */
  skipped_duplicates: { slug: string; path: string; registered_root: string }[];
  errors: { path: string; reason: string }[];
}

// ---------------------------------------------------------------------------
// Settings (per-system, on-disk at system/settings.json)
// ---------------------------------------------------------------------------

function settingsPath(systemRoot: string): string {
  return join(systemRoot, "system", "settings.json");
}

/** Parse + validate settings.json `zones`. Drops malformed entries; returns
 *  null when none survive (caller falls back to DEFAULT_ZONES). */
function parseZones(raw: unknown): MemoryZone[] | null {
  if (!Array.isArray(raw)) return null;
  const out: MemoryZone[] = [];
  for (const z of raw) {
    if (!z || typeof z !== "object") continue;
    const path = typeof (z as any).path === "string" ? (z as any).path.trim() : "";
    const policy = (z as any).policy;
    if (!path || !ZONE_POLICIES.includes(policy)) continue;
    const mountRaw = (z as any).mount;
    const mount = typeof mountRaw === "string" && mountRaw.trim() ? mountRaw.trim() : undefined;
    out.push(mount ? { path, policy, mount } : { path, policy });
  }
  return out.length > 0 ? out : null;
}

function parseSpaceIdentity(raw: unknown): Pick<MemorySystemSettings, "space_kind" | "owner_agent_id"> {
  if (!raw || typeof raw !== "object") {
    return { space_kind: "shared", owner_agent_id: null };
  }
  const value = raw as Record<string, unknown>;
  const ownerAgentId = typeof value.owner_agent_id === "string"
    ? value.owner_agent_id.trim()
    : "";
  if (value.space_kind === "agent" && ownerAgentId) {
    return { space_kind: "agent", owner_agent_id: ownerAgentId };
  }
  return { space_kind: "shared", owner_agent_id: null };
}

export function readSettings(systemRoot: string): MemorySystemSettings {
  const p = settingsPath(systemRoot);
  if (!existsSync(p)) return DEFAULT_SETTINGS;
  try {
    const raw = readFileSync(p, "utf8");
    const parsed = JSON.parse(raw);
    const identity = parseSpaceIdentity(parsed);
    return {
      sleep: {
        threshold_files: typeof parsed?.sleep?.threshold_files === "number" ? parsed.sleep.threshold_files : DEFAULT_SETTINGS.sleep.threshold_files,
        threshold_minutes: typeof parsed?.sleep?.threshold_minutes === "number" ? parsed.sleep.threshold_minutes : DEFAULT_SETTINGS.sleep.threshold_minutes,
        enabled: typeof parsed?.sleep?.enabled === "boolean" ? parsed.sleep.enabled : DEFAULT_SETTINGS.sleep.enabled,
      },
      memory_write_skill:
        typeof parsed?.memory_write_skill === "string" && parsed.memory_write_skill.trim()
          ? parsed.memory_write_skill.trim()
          : null,
      zones: parseZones(parsed?.zones),
      ...identity,
    };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

export function writeSettings(systemRoot: string, settings: MemorySystemSettings): void {
  const dir = join(systemRoot, "system");
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const canonical = {
    ...settings,
    ...parseSpaceIdentity(settings),
  };
  writeFileSync(settingsPath(systemRoot), JSON.stringify(canonical, null, 2) + "\n", "utf8");
}

/** Apply settings from disk into the registry row (best-effort). Called by
 *  registerMemorySystem and by the sleep scheduler before deciding to fire. */
export function applySettingsToRow(slug: string): void {
  const row = getMemorySystem(slug);
  if (!row) return;
  const s = readSettings(row.system_root);
  const db = getDb();
  db.prepare(`
    UPDATE memory_systems
       SET threshold_files = ?, threshold_minutes = ?, sleep_enabled = ?,
           space_kind = ?, owner_agent_id = ?
     WHERE slug = ?
  `).run(...sqlParams(
    s.sleep.threshold_files,
    s.sleep.threshold_minutes,
    s.sleep.enabled ? 1 : 0,
    s.space_kind,
    s.owner_agent_id,
    slug,
  ));
}

export type PrimaryAgentMemoryBackfillResult = {
  slug: string;
  owner_agent_id: string;
  matched_by: "agent-workspace-root" | "core-alias";
};

type PrimaryAgentMemoryCandidate = PrimaryAgentMemoryBackfillResult & {
  row: MemorySystemRow;
};

function comparablePath(value: string): string {
  const absolute = resolve(value).replace(/[\\/]+$/, "");
  return process.platform === "win32" ? absolute.toLocaleLowerCase() : absolute;
}

/**
 * Add canonical primary-agent metadata to legacy rows only when ownership is
 * unambiguous. Exact `<registered-agent-workspace>/memory` roots win. Known
 * core slugs are a fallback when exactly one owner-consistent alias exists.
 * Competing candidates and ordinary owner-only shared spaces remain shared.
 */
export function backfillPrimaryAgentMemoryMetadata(): PrimaryAgentMemoryBackfillResult[] {
  const db = getDb();
  const rows = listMemorySystems();
  const agentWorkspaces = db.prepare(
    `SELECT agentId, localPath FROM workspaces
      WHERE kind = 'agent' AND agentId IS NOT NULL AND agentId != ''
        AND localPath IS NOT NULL AND localPath != ''`,
  ).all() as Array<{ agentId: string; localPath: string }>;

  const alreadyAssigned = new Set(
    rows
      .filter((row) => row.space_kind === "agent" && row.owner_agent_id)
      .map((row) => row.owner_agent_id as string),
  );
  for (const row of rows) {
    if (row.space_kind !== "agent") continue;
    deleteLinksForEntity("memory", row.slug);
    deleteGlobalMemoryConnection(row.slug);
  }
  const candidatesByAgent = new Map<string, PrimaryAgentMemoryCandidate[]>();

  for (const row of rows) {
    if (row.space_kind !== "shared") continue;

    const exactAgents = agentWorkspaces
      .filter((workspace) =>
        comparablePath(row.workspace_path) === comparablePath(workspace.localPath) &&
        comparablePath(row.system_root) === comparablePath(join(workspace.localPath, "memory")),
      )
      .map((workspace) => workspace.agentId);
    const uniqueExactAgents = [...new Set(exactAgents)];
    const coreAgent = corePrimaryAgentForMemorySlug(row.slug);

    let candidate: PrimaryAgentMemoryCandidate | null = null;
    if (
      uniqueExactAgents.length === 1 &&
      (!coreAgent || coreAgent === uniqueExactAgents[0]) &&
      row.access_json.owners.includes(uniqueExactAgents[0])
    ) {
      candidate = {
        row,
        slug: row.slug,
        owner_agent_id: uniqueExactAgents[0],
        matched_by: "agent-workspace-root",
      };
    } else if (
      uniqueExactAgents.length === 0 &&
      coreAgent &&
      row.access_json.owners.includes(coreAgent)
    ) {
      candidate = {
        row,
        slug: row.slug,
        owner_agent_id: coreAgent,
        matched_by: "core-alias",
      };
    }

    if (!candidate || alreadyAssigned.has(candidate.owner_agent_id)) continue;
    const entries = candidatesByAgent.get(candidate.owner_agent_id) ?? [];
    entries.push(candidate);
    candidatesByAgent.set(candidate.owner_agent_id, entries);
  }

  const selected: PrimaryAgentMemoryCandidate[] = [];
  for (const entries of candidatesByAgent.values()) {
    const exact = entries.filter((entry) => entry.matched_by === "agent-workspace-root");
    if (exact.length === 1) {
      selected.push(exact[0]);
      continue;
    }
    if (exact.length > 1) continue;
    const aliases = entries.filter((entry) => entry.matched_by === "core-alias");
    if (aliases.length === 1) selected.push(aliases[0]);
  }

  const updated: PrimaryAgentMemoryBackfillResult[] = [];
  for (const candidate of selected) {
    const previous = readSettings(candidate.row.system_root);
    const next: MemorySystemSettings = {
      ...previous,
      space_kind: "agent",
      owner_agent_id: candidate.owner_agent_id,
    };
    writeSettings(candidate.row.system_root, next);
    try {
      applySettingsToRow(candidate.slug);
      deleteLinksForEntity("memory", candidate.slug);
      deleteGlobalMemoryConnection(candidate.slug);
    } catch (error) {
      writeSettings(candidate.row.system_root, previous);
      applySettingsToRow(candidate.slug);
      throw error;
    }
    updated.push({
      slug: candidate.slug,
      owner_agent_id: candidate.owner_agent_id,
      matched_by: candidate.matched_by,
    });
  }
  return updated;
}

// ---------------------------------------------------------------------------
// Inbox + sleep helpers
// ---------------------------------------------------------------------------

/** Return the inbox path for a memory system. Three shapes are tolerated:
 *  1. New canonical: `<root>/memory/inbox/` — Fold-indexed under memory/.
 *  2. Legacy engram (system_root is the Fold root, content under engram/):
 *     `<root>/engram/inbox/`. Common case for 0.2.2-upgraded engrams.
 *  3. Older engram (system_root IS the engram-content folder): `<root>/inbox/`.
 *
 *  Writes target the new canonical via `inboxWritePath()`; for legacy
 *  engrams the LLM writes directly via WRITE.md-described paths. */
export function inboxPath(systemRoot: string): string {
  const candidates = [
    join(systemRoot, "memory", "inbox"),  // new canonical
    join(systemRoot, "engram", "inbox"),  // 0.2.2-style legacy (engram/ subfolder)
    join(systemRoot, "inbox"),            // older legacy (engram root IS system root)
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return candidates[0];
}

/** Resolve the inbox from the registered layout rather than whichever stray
 * directory happens to exist first. Modern Memory Spaces always use
 * memory/inbox. Legacy Engram wrappers prefer engram/inbox, while the oldest
 * legacy shape uses inbox directly under the registered root. */
export function memorySystemInboxPath(
  row: Pick<MemorySystemRow, "system_root" | "is_legacy_engram">,
): string {
  if (!row.is_legacy_engram) return join(row.system_root, "memory", "inbox");
  const wrapped = join(row.system_root, "engram", "inbox");
  if (existsSync(wrapped)) return wrapped;
  return join(row.system_root, "inbox");
}

/** Canonical (new) inbox path. Use for WRITES. */
export function inboxWritePath(systemRoot: string): string {
  return join(systemRoot, "memory", "inbox");
}

/** The Fold-indexed content root for a memory system — the parent of its
 *  inbox (`<root>/memory/` for modern systems; the legacy shapes resolve via
 *  inboxPath). This is the fold project's `root_path` (modulo
 *  FOLD_WORKSPACE_PREFIX translation) and the base that notify-changes
 *  relative paths are computed from. Single source of truth — fold-manager
 *  and the workspace watcher must derive it identically or notifications
 *  land on paths fold can't resolve. */
export function foldIndexedRoot(systemRoot: string): string {
  return dirname(inboxPath(systemRoot));
}

export function countInboxFiles(
  memory: string | Pick<MemorySystemRow, "system_root" | "is_legacy_engram">,
): number {
  const p = typeof memory === "string" ? inboxPath(memory) : memorySystemInboxPath(memory);
  if (!isDir(p)) return 0;
  try {
    return readdirSync(p).filter((f) => !f.startsWith(".") && f.endsWith(".md")).length;
  } catch {
    return 0;
  }
}

/**
 * List every file under a zone, as paths RELATIVE TO THE MEMORY ROOT
 * (e.g. "user/finance/Q1-budget.csv") — the same shape a zone's
 * `.organized.json` manifest records. Dotfiles and dot-dirs are skipped, so
 * the manifest itself (and any `.git` noise) is ignored.
 */
function listZoneFilesRel(memRoot: string, zonePath: string): string[] {
  const zoneTop = zonePath.replace(/^[\\/]+/, "").replace(/\\/g, "/").split("/")[0];
  if (!zoneTop) return [];
  const root = join(memRoot, zoneTop);
  if (!isDir(root)) return [];
  const out: string[] = [];
  const walk = (dir: string, rel: string): void => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name.startsWith(".")) continue; // skip .organized.json + dot-dirs
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(join(dir, e.name), childRel);
      else if (e.isFile()) out.push(`${zoneTop}/${childRel}`);
    }
  };
  walk(root, "");
  return out;
}

/** Collect every string value anywhere in a parsed JSON value (recursively). */
function collectStringsDeep(v: unknown, out: Set<string>): void {
  if (typeof v === "string") out.add(v);
  else if (Array.isArray(v)) for (const x of v) collectStringsDeep(x, out);
  else if (v && typeof v === "object") for (const x of Object.values(v)) collectStringsDeep(x, out);
}

/** Read the set of already-handled paths from a zone's `.organized.json`
 *  manifest. Tolerant of shape — the engram agent isn't schema-pinned, so it
 *  may write `["user/x.md", ...]` or `[{ original, filed, ... }, ...]`. We
 *  treat any path string mentioned anywhere in the file as "handled", so a
 *  file's current (filed) path matching marks it settled. Missing/invalid →
 *  empty set (everything looks fresh, which just means one more pass). */
function readOrganizedManifest(memRoot: string, zonePath: string): Set<string> {
  const zoneTop = zonePath.replace(/^[\\/]+/, "").replace(/\\/g, "/").split("/")[0];
  const p = join(memRoot, zoneTop, ".organized.json");
  if (!existsSync(p)) return new Set();
  try {
    const set = new Set<string>();
    collectStringsDeep(JSON.parse(readFileSync(p, "utf8")), set);
    return set;
  } catch {
    return new Set();
  }
}

export interface ZonePendingWork {
  /** Zone folder under memory/ (e.g. "user"). */
  zone: string;
  /** Files present in the zone but NOT yet in its `.organized.json` manifest,
   *  as memory-root-relative paths — what an organize-once pass would file. */
  newFiles: string[];
}

export interface PendingWork {
  inboxFiles: number;
  /** Direct Markdown entries in the resolved inbox, sorted by filename. */
  inboxEntries: string[];
  /** organize-once zones holding unmanifested (freshly-dropped) files. */
  organizeOnce: ZonePendingWork[];
  /** True when the engram agent has anything to do — the pre-spawn guard, so
   *  we never wake the sleep agent for a system with nothing pending. */
  hasWork: boolean;
}

/**
 * Deterministic, agent-free answer to "does this memory system need a sleep
 * pass right now?". That means: a non-empty inbox (curated work) OR an
 * organize-once zone (e.g. `user/`) holding files not yet in its
 * `.organized.json` manifest (a fresh drop). Sharded and untouched zones never
 * count — they're tidied opportunistically or never. The scheduler uses this
 * both to TRIGGER runs (zone drops, not just inbox files) and to SKIP spawning
 * the agent when there's genuinely nothing to do.
 */
export function memorySystemPendingWork(row: MemorySystemRow): PendingWork {
  const inbox = memorySystemInboxPath(row);
  let inboxEntries: string[] = [];
  try {
    if (isDir(inbox)) {
      inboxEntries = readdirSync(inbox)
        .filter((name) => !name.startsWith(".") && name.endsWith(".md"))
        .sort();
    }
  } catch {
    inboxEntries = [];
  }
  const inboxFiles = inboxEntries.length;
  const memRoot = dirname(inbox);
  const settings = readSettings(row.system_root);
  const organizeOnce: ZonePendingWork[] = [];
  for (const z of resolveZones(settings)) {
    const policy = z.mount ? "untouched" : z.policy;
    if (policy !== "organize-once") continue;
    const present = listZoneFilesRel(memRoot, z.path);
    if (present.length === 0) continue;
    const manifest = readOrganizedManifest(memRoot, z.path);
    const newFiles = present.filter((f) => !manifest.has(f));
    if (newFiles.length > 0) organizeOnce.push({ zone: z.path, newFiles });
  }
  return { inboxFiles, inboxEntries, organizeOnce, hasWork: inboxFiles > 0 || organizeOnce.length > 0 };
}

/** Stable keys used to prove whether a sleep pass actually consumed work. */
export function pendingWorkSnapshot(pending: PendingWork): string[] {
  return [
    ...pending.inboxEntries.map((name) => `inbox:${name}`),
    ...pending.organizeOnce.flatMap((zone) =>
      zone.newFiles.map((name) => `zone:${zone.zone}:${name}`),
    ),
  ].sort();
}

/** No automatic Memory Space sleep may start more often than this, whatever
 * file/time threshold caused it to become eligible. */
export const MIN_AUTOMATIC_SLEEP_INTERVAL_MINUTES = 60;

export function markSleepStarted(slug: string, runId: string, snapshot: string[]): void {
  const now = new Date().toISOString();
  const changed = getDb().prepare(
    `UPDATE memory_systems
        SET last_sleep_started_at = ?, sleep_run_id = ?, sleep_pending_snapshot = ?
      WHERE slug = ?`,
  ).run(...sqlParams(now, runId, JSON.stringify(snapshot), slug)).changes;
  if (changed === 0) throw new Error(`memory system not found: ${slug}`);
}

export function clearSleepRun(slug: string, runId?: string): boolean {
  const db = getDb();
  const result = runId
    ? db.prepare(
        `UPDATE memory_systems
            SET sleep_run_id = NULL, sleep_pending_snapshot = NULL
          WHERE slug = ? AND sleep_run_id = ?`,
      ).run(...sqlParams(slug, runId))
    : db.prepare(
        `UPDATE memory_systems
            SET sleep_run_id = NULL, sleep_pending_snapshot = NULL
          WHERE slug = ?`,
      ).run(...sqlParams(slug));
  return result.changes > 0;
}

export function tripSleepCircuit(slug: string, reason: string): MemorySystemRow {
  const now = new Date().toISOString();
  const changed = getDb().prepare(
    `UPDATE memory_systems
        SET sleep_fault_at = ?, sleep_fault_reason = ?,
            sleep_run_id = NULL, sleep_pending_snapshot = NULL
      WHERE slug = ?`,
  ).run(...sqlParams(now, reason.slice(0, 1000), slug)).changes;
  if (changed === 0) throw new Error(`memory system not found: ${slug}`);
  return getMemorySystem(slug)!;
}

export function clearSleepCircuit(slug: string): void {
  getDb().prepare(
    `UPDATE memory_systems
        SET sleep_fault_at = NULL, sleep_fault_reason = NULL
      WHERE slug = ?`,
  ).run(...sqlParams(slug));
}

/** Bump last_sleep_at + (optionally) append a summary to system/sleep-log.md.
 *  Called by the engram agent via memory_system_sleep_complete when it's
 *  finished a sleep run. There's no lock to release — the scheduler tracks
 *  "one at a time" in memory (see memory-systems-sleep.ts). */
export function releaseSleep(slug: string, summary?: Record<string, unknown>): void {
  const db = getDb();
  const now = new Date().toISOString();
  db.prepare(
    `UPDATE memory_systems
        SET last_sleep_at = ?, sleep_run_id = NULL, sleep_pending_snapshot = NULL,
            sleep_fault_at = NULL, sleep_fault_reason = NULL
      WHERE slug = ?`,
  )
    .run(...sqlParams(now, slug));
  if (summary) {
    try {
      const row = getMemorySystem(slug);
      if (!row) return;
      const logPath = join(row.system_root, "system", "sleep-log.md");
      const dir = join(row.system_root, "system");
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      const entry = `\n## ${now}\n\n\`\`\`json\n${JSON.stringify(summary, null, 2)}\n\`\`\`\n`;
      if (existsSync(logPath)) appendFileSync(logPath, entry);
      else writeFileSync(logPath, `# Sleep log\n${entry}`, "utf8");
    } catch { /* non-fatal */ }
  }
}

export interface SleepCandidate {
  slug: string;
  reason: "files" | "minutes" | "zone";
  inbox_files: number;
  minutes_since_last_sleep: number | null;
  minutes_since_last_start?: number | null;
}

/** Find systems that should sleep next. A run fires on inbox file-pressure,
 *  inbox time-pressure, OR a fresh organize-once zone drop (immediate — zone
 *  drops don't touch the inbox count, so they'd never run otherwise). */
export function findSleepCandidates(now = Date.now()): SleepCandidate[] {
  const rows = listMemorySystems().filter(
    (row) => row.sleep_enabled && !row.sleep_fault_at && !row.sleep_run_id,
  );
  const out: SleepCandidate[] = [];
  for (const row of rows) {
    const pending = memorySystemPendingWork(row);
    const files = pending.inboxFiles;
    const sinceLastMs = row.last_sleep_at ? now - new Date(row.last_sleep_at).getTime() : null;
    const sinceLastMin = sinceLastMs === null ? null : Math.floor(sinceLastMs / 60000);
    // A new low-volume Memory Space has no completion timestamp yet. Use its
    // creation time for eligibility so one inbox note does not wait forever
    // merely because it never reached the file-count threshold.
    const timeAnchor = row.last_sleep_at ?? row.created_at;
    const sinceTimeAnchorMin = Math.floor((now - new Date(timeAnchor).getTime()) / 60000);
    const sinceStartMs = row.last_sleep_started_at
      ? now - new Date(row.last_sleep_started_at).getTime()
      : null;
    const sinceStartMin = sinceStartMs === null ? null : Math.floor(sinceStartMs / 60000);
    if (
      sinceStartMin !== null &&
      Number.isFinite(sinceStartMin) &&
      sinceStartMin < MIN_AUTOMATIC_SLEEP_INTERVAL_MINUTES
    ) {
      continue;
    }
    const filesFires = files >= row.threshold_files && files > 0;
    const minutesFires = Number.isFinite(sinceTimeAnchorMin) && sinceTimeAnchorMin >= row.threshold_minutes && files > 0;
    const zoneFires = pending.organizeOnce.length > 0;
    if (filesFires || minutesFires || zoneFires) {
      out.push({
        slug: row.slug,
        reason: filesFires ? "files" : minutesFires ? "minutes" : "zone",
        inbox_files: files,
        minutes_since_last_sleep: sinceLastMin,
        minutes_since_last_start: sinceStartMin,
      });
    }
  }
  // Order so file-pressure systems run first, then time, then zone-only work;
  // ties broken by inbox size (largest first).
  const pri = (r: SleepCandidate["reason"]) => (r === "files" ? 0 : r === "minutes" ? 1 : 2);
  out.sort((a, b) => {
    const d = pri(a.reason) - pri(b.reason);
    return d !== 0 ? d : b.inbox_files - a.inbox_files;
  });
  return out;
}

export function scanForMemorySystems(workspacePaths: string[]): ScanReport {
  const report: ScanReport = { registered: [], skipped_v1_engrams: [], skipped_duplicates: [], errors: [] };

  for (const wsPath of workspacePaths) {
    if (!isDir(wsPath)) continue;

    // Engram
    const engramRoot = findEngramRoot(wsPath);
    if (engramRoot) {
      // Two valid system-root shapes for engram:
      //   1. New (0.2.2): contract files at <workspace>/fold/, engram content at <workspace>/fold/engram/.
      //      Detect: engramRoot's parent (basename === "fold") has contract files.
      //   2. Old: contract files at the engram folder itself.
      // Pick whichever has contract files; prefer the new shape when both exist.
      const parentDir = require("path").dirname(engramRoot);
      const parentIsFoldWrapper = require("path").basename(parentDir) === "fold";
      const newShapeRoot = parentIsFoldWrapper && contractFilesPresent(parentDir) ? parentDir : null;
      const oldShapeRoot = contractFilesPresent(engramRoot) ? engramRoot : null;
      const systemRoot = newShapeRoot ?? oldShapeRoot;
      if (systemRoot) {
        try {
          // Slug resolution keyed on the on-disk root, NOT a hardcoded
          // "engram": engrams get registered under several conventions
          // ("engram" for main, "<agent>-engram" from update passes), and a
          // multi-workspace scan with one shared slug clobbered whichever
          // workspace scanned first (row repointed, wrong Fold binding
          // carried). Refresh the root's own row when it has one; otherwise
          // claim a slug that no other workspace holds.
          const existingForRoot = findMemorySystemBySystemRoot(systemRoot);
          let slug = existingForRoot?.slug ?? null;
          if (!slug) {
            const base = require("path").basename(wsPath);
            const candidates = base === "main"
              ? ["engram", "main-engram"]
              : [`${base}-engram`, `${base}-engram-2`];
            slug = candidates.find((c) => {
              const row = getMemorySystem(c);
              return !row || row.workspace_path === wsPath;
            }) ?? null;
          }
          if (!slug) {
            report.errors.push({ path: systemRoot, reason: "no free engram slug (existing rows hold all candidates)" });
          } else {
            registerMemorySystem({
              slug,
              workspace_path: wsPath,
              system_root: systemRoot,
              is_legacy_engram: true,
            });
            report.registered.push(slug);
          }
        } catch (e: any) {
          report.errors.push({ path: systemRoot, reason: e?.message ?? String(e) });
        }
      } else if (isLegacyEngramCandidate(engramRoot)) {
        report.skipped_v1_engrams.push(engramRoot);
      }
    }

    // Two-zone systems under <workspace>/memories/<slug>/
    const memoriesParent = join(wsPath, "memories");
    if (isDir(memoriesParent)) {
      try {
        for (const entry of readdirSync(memoriesParent, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          if (entry.name.startsWith(".")) continue;
          const systemRoot = join(memoriesParent, entry.name);
          if (!contractFilesPresent(systemRoot)) continue;
          // Slug-collision guard: when this slug is already registered at a
          // DIFFERENT root that still has its contract files, this dir is a
          // duplicate/orphaned copy (e.g. the abandoned first home left behind
          // by a re-create) — re-registering it would steal the slug and flip
          // the live system's root on every sweep. Skip and report. A dead
          // registered root (contract files gone) still falls through, so a
          // genuinely moved system keeps self-healing.
          const existingForSlug = getMemorySystem(entry.name);
          if (
            existingForSlug &&
            existingForSlug.system_root !== systemRoot &&
            contractFilesPresent(existingForSlug.system_root)
          ) {
            report.skipped_duplicates.push({
              slug: entry.name,
              path: systemRoot,
              registered_root: existingForSlug.system_root,
            });
            continue;
          }
          try {
            registerMemorySystem({
              slug: entry.name,
              workspace_path: wsPath,
              system_root: systemRoot,
              is_legacy_engram: false,
            });
            report.registered.push(entry.name);
          } catch (e: any) {
            report.errors.push({ path: systemRoot, reason: e?.message ?? String(e) });
          }
        }
      } catch (e: any) {
        report.errors.push({ path: memoriesParent, reason: e?.message ?? String(e) });
      }
    }
  }

  return report;
}

// ---------------------------------------------------------------------------
// Trash listing
//
// Memory systems removed via `memory_systems.delete` with `trash: true` land
// in `<workspace>/.trash/memory-systems/<slug>-<timestamp>/`. These helpers
// enumerate those entries across the workspaces the caller knows about, and
// permanently purge a single entry. Purge takes (workspacePath, dirName)
// rather than a raw path so the gateway can validate both halves before
// touching the filesystem.
// ---------------------------------------------------------------------------

export interface TrashedMemorySystem {
  workspace_path: string;
  /** The folder name inside <workspace>/.trash/memory-systems/, e.g. "lena-2026-05-19T20-49-12-001Z". */
  dir_name: string;
  /** Absolute path on disk. UI displays it as a breadcrumb; do not pass it back to purge. */
  path: string;
  /** Best-effort slug extracted from dir_name (everything before the trailing ISO timestamp). */
  slug: string;
  /** Best-effort ISO timestamp parsed from dir_name. Null if the name doesn't end in a recognisable ts. */
  trashed_at: string | null;
  /** Files (recursive) inside the trashed directory. Helps the operator gauge what they're about to lose. */
  file_count: number;
  /** Bytes (recursive). Same idea as file_count. */
  size_bytes: number;
}

const TRASH_DIR_NAME_RE = /^(?<slug>.+)-(?<ts>\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)$/;

function dirStatsRecursive(root: string): { files: number; bytes: number } {
  let files = 0;
  let bytes = 0;
  const stack: string[] = [root];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    let entries: Array<{ name: string; isDirectory: () => boolean; isFile: () => boolean }>;
    try {
      entries = readdirSync(cur, { withFileTypes: true }) as unknown as typeof entries;
    } catch {
      continue;
    }
    for (const entry of entries) {
      const child = join(cur, entry.name);
      if (entry.isDirectory()) {
        stack.push(child);
      } else if (entry.isFile()) {
        files += 1;
        try { bytes += statSync(child).size; } catch { /* skip */ }
      }
    }
  }
  return { files, bytes };
}

export function listTrashedMemorySystems(workspacePaths: string[]): TrashedMemorySystem[] {
  const out: TrashedMemorySystem[] = [];
  for (const wsPath of workspacePaths) {
    if (!isDir(wsPath)) continue;
    const trashRoot = join(wsPath, ".trash", "memory-systems");
    if (!isDir(trashRoot)) continue;
    let entries: Array<{ name: string; isDirectory: () => boolean }>;
    try {
      entries = readdirSync(trashRoot, { withFileTypes: true }) as unknown as typeof entries;
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const dirPath = join(trashRoot, entry.name);
      const m = TRASH_DIR_NAME_RE.exec(entry.name);
      const slug = m?.groups?.slug ?? entry.name;
      const tsRaw = m?.groups?.ts ?? null;
      // Restore ISO by flipping last 4 dashes back into colons + dot:
      // "2026-05-19T20-49-12-001Z" -> "2026-05-19T20:49:12.001Z"
      let trashed_at: string | null = null;
      if (tsRaw) {
        const datePart = tsRaw.slice(0, 10); // YYYY-MM-DD
        const timePart = tsRaw.slice(11);     // HH-MM-SS-mmmZ
        const fixed = timePart.replace(/-/g, ":").replace(/:(\d{3}Z)$/, ".$1");
        trashed_at = `${datePart}T${fixed}`;
      }
      const stats = dirStatsRecursive(dirPath);
      out.push({
        workspace_path: wsPath,
        dir_name: entry.name,
        path: dirPath,
        slug,
        trashed_at,
        file_count: stats.files,
        size_bytes: stats.bytes,
      });
    }
  }
  // Newest first
  out.sort((a, b) => {
    if (a.trashed_at && b.trashed_at) return b.trashed_at.localeCompare(a.trashed_at);
    if (a.trashed_at) return -1;
    if (b.trashed_at) return 1;
    return b.dir_name.localeCompare(a.dir_name);
  });
  return out;
}

/**
 * Backfill the robust Fold binding (project_id / endpoint_url / token_var)
 * on memory_systems rows that have only the old slug-based fold_project set.
 *
 * Reads the gateway-owned Fold source store for each unbound row's
 * fold_project slug; if a
 * matching `fold:<slug>` source exists with config.projectId, copies the
 * UUID + url + tokenVar over. Runs once at boot (idempotent — a second
 * pass with the same DB state is a no-op).
 *
 * Returns the slugs that were updated. Silent on rows where the Fold source store
 * doesn't have a match yet (the next attach from the UI will fill them).
 */
export function backfillFoldBinding(): string[] {
  const db = getDb();
  // Only act on rows that need it: have a slug, missing UUID.
  const rows = db
    .prepare(
      "SELECT slug, fold_project FROM memory_systems WHERE fold_project IS NOT NULL AND (fold_project_id IS NULL OR fold_project_id = '')",
    )
    .all() as Array<{ slug: string; fold_project: string }>;
  if (rows.length === 0) return [];

  const updated: string[] = [];
  for (const r of rows) {
    const source = getFoldSource(`fold:${r.fold_project}`);
    if (!source) continue;
    const cfg = source.config as { projectId?: string; url?: string; tokenVar?: string };
    if (!cfg.projectId) continue;
    db.prepare(
      "UPDATE memory_systems SET fold_project_id = ?, fold_endpoint_url = ?, fold_token_var = ?, updated_at = ? WHERE slug = ?",
    ).run(
      ...sqlParams(
        cfg.projectId,
        cfg.url ?? null,
        cfg.tokenVar ?? null,
        new Date().toISOString(),
        r.slug,
      ),
    );
    updated.push(r.slug);
  }
  return updated;
}

/**
 * Resolve and validate a trashed-entry path. Used by the purge RPC.
 *
 * Validation:
 *   - `dirName` must be a single path segment (no `/`, no `\`, no `..`).
 *   - The resolved path must live inside `<workspacePath>/.trash/memory-systems/`.
 *   - The resolved path must exist and be a directory.
 *
 * Returns the absolute path. Throws on any validation failure.
 */
export function resolveTrashedMemorySystemPath(workspacePath: string, dirName: string): string {
  if (!workspacePath || !dirName) throw new Error("workspace_path and dir_name are required");
  if (dirName.includes("/") || dirName.includes("\\") || dirName === ".." || dirName === ".") {
    throw new Error(`invalid dir_name: ${dirName}`);
  }
  if (!isDir(workspacePath)) throw new Error(`workspace not found: ${workspacePath}`);
  const target = join(workspacePath, ".trash", "memory-systems", dirName);
  if (!isDir(target)) throw new Error(`trashed entry not found: ${target}`);
  return target;
}
