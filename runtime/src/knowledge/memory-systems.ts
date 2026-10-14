/**
 * Memory systems registry — data-access helpers.
 *
 * One row per memory system on this instance. Source of truth is the four
 * contract files on disk (README.md, READ.md, WRITE.md, access.json) at
 * <system_root>; this module owns the SQLite cache the scanner and the
 * `memory_systems.register` RPC populate.
 *
 * Two flavours of memory system are tracked:
 *   - Legacy engram — lives in the main Player One workspace at <workspace>/engram/
 *     (or <workspace>/fold/engram/). Detected by the v0.2.2 upgrade after
 *     contract files exist at that root. `is_legacy_engram = 1`.
 *   - Two-zone systems — their own Player One workspace `mem-<slug>/` with
 *     `system/` + `memory/` subdirs. `is_legacy_engram = 0`.
 *
 * The data-access functions never reach the filesystem on their own — the
 * RPC layer / scanner reads/writes contract files and passes parsed values
 * in. This keeps the module testable and SQLite-only.
 */

import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "fs";
import { randomUUID } from "node:crypto";
import { join, dirname, isAbsolute, relative, resolve, sep } from "path";
import { isSamePath, relativeWithin } from "../canon/paths.js";
import { getFoldSource } from "../context-sources/store.js";
import {
  MEMORY_SLEEP_DEFAULT_THRESHOLD_FILES,
  MEMORY_SLEEP_DEFAULT_THRESHOLD_MINUTES,
} from "../player-one-db/orchestration-schema.js";
import { getOrchestrationDb as getDb, sqlParams } from "../player-one-db/orchestration-store.js";
import { truncateForModel } from "../infra/truncate-for-model.js";
import { MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY, MEMORY_SPACE_SLUG_RE } from "../memory-spaces/provider.js";
import { deleteGlobalMemoryConnection } from "../projects/memory-connections.js";
import { deleteLinksForEntity } from "../projects/store.js";
import { projectWorkspaceOwnershipById } from "../projects/workspace-scope.js";
import { corePrimaryAgentForMemorySlug } from "./memory-system-primary.js";
import {
  MEMORY_SPACE_RECALL_READ_GUIDANCE,
  newMemorySpaceRecallIndex,
  writeContractRequiresEngramCleanup,
} from "./memory-system-scaffold.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type Audience = "internal" | "public";

export const MEMORY_SYSTEM_SLUG_RE = MEMORY_SPACE_SLUG_RE;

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
  /** Durable registry identity. It survives ordinary re-registration and path moves. */
  memory_id: string;
  /** Increments whenever workspace_path or system_root changes for this identity. */
  binding_version: number;
  workspace_path: string;
  system_root: string;
  audience: Audience;
  purpose: string | null;
  /** Display title — cache of the README H1 (single source on disk). Null → callers fall back to slug. */
  title: string | null;
  /** Recall-time summary from SUMMARY.md, with a legacy README fallback. */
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
  /** Folder under memory/ (e.g. "inbox", "library", "user", "drive").
   *  `*` is the neutral curated fallback for paths without a more specific
   *  zone; it grants no authority outside the indexed memory root. */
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
  /** Deprecated metadata parsed and preserved for old settings files.
   *  No current runtime path selects, loads or injects it automatically. */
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
  sleep: {
    threshold_files: MEMORY_SLEEP_DEFAULT_THRESHOLD_FILES,
    threshold_minutes: MEMORY_SLEEP_DEFAULT_THRESHOLD_MINUTES,
    enabled: true,
  },
  memory_write_skill: null,
  zones: null,
  space_kind: "shared",
  owner_agent_id: null,
};

/** Compatibility fallback used when settings.zones is null/absent.
 *  These policies do not make the guessed roots permanent. New Memory Spaces
 *  persist their neutral zone configuration explicitly. */
export const DEFAULT_ZONES: MemoryZone[] = [
  { path: "inbox", policy: "curated" },
  { path: "concepts", policy: "curated" },
  { path: "events", policy: "curated" },
  { path: "library", policy: "sharded" },
  { path: "user", policy: "organize-once" },
];

const ZONE_POLICIES: ReadonlySet<ZonePolicy> = new Set(["curated", "organize-once", "sharded", "untouched"]);

/** The effective zones for a system: settings.zones if set, else DEFAULT_ZONES. */
export function resolveZones(settings: MemorySystemSettings): MemoryZone[] {
  return settings.zones && settings.zones.length > 0 ? settings.zones : DEFAULT_ZONES;
}

function zoneForPath(settings: MemorySystemSettings, relPathUnderMemory: string): MemoryZone | null {
  const target = normalizeZonePath(relPathUnderMemory.replace(/^[\\/]+/, ""));
  if (!target) {
    return null;
  }
  return (
    resolveZones(settings)
      .map((candidate) => ({ ...candidate, path: normalizeZonePath(candidate.path) }))
      .filter(
        (candidate): candidate is MemoryZone =>
          !!candidate.path &&
          (candidate.path === "*" ||
            target === candidate.path ||
            // path-comparison-allow: two zone-RELATIVE paths from one binding.
            target.startsWith(`${candidate.path}/`)),
      )
      .toSorted(
        (left, right) => (right.path === "*" ? -1 : right.path.length) - (left.path === "*" ? -1 : left.path.length),
      )[0] ?? null
  );
}

/** The policy governing a path under memory/. Nested zones are valid, so the
 *  longest exact path prefix wins, then a configured `*` fallback. A `mount`
 *  forces `untouched`. Returns null when no configured zone contains the path. */
export function zonePolicyForPath(settings: MemorySystemSettings, relPathUnderMemory: string): ZonePolicy | null {
  const zone = zoneForPath(settings, relPathUnderMemory);
  return zone ? (zone.mount ? "untouched" : zone.policy) : null;
}

export interface MemorySystemDetail extends MemorySystemRow {
  readme_md: string | null;
  summary_md: string | null;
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
//     RECALL.md            ← Engram-maintained compact recall index
//     READ.md              ← agent guidance: when this Space applies
//     WRITE.md             ← agent guidance: intake path and note content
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
  if (existsSync(next)) {
    return next;
  }
  const legacy = join(systemRoot, "access.json");
  if (existsSync(legacy)) {
    return legacy;
  }
  return next; // default to new location for writes when neither exists
}

/** Always returns the canonical (new) access.json path. Use this for WRITES
 *  that should land in the system/ subdir even when a legacy file is still
 *  present. */
export function accessJsonWritePath(systemRoot: string): string {
  return join(systemRoot, "system", "access.json");
}

export function contractFilesPresent(systemRoot: string): boolean {
  if (!ROOT_CONTRACT_FILES.every((f) => existsSync(join(systemRoot, f)))) {
    return false;
  }
  // access.json may live at <root>/system/access.json (new) or <root>/access.json (legacy)
  if (existsSync(join(systemRoot, "system", "access.json"))) {
    return true;
  }
  if (existsSync(join(systemRoot, "access.json"))) {
    return true;
  }
  return false;
}

/** Returns true if the path looks like an engram v1 layout that needs upgrading. */
export function isLegacyEngramCandidate(systemRoot: string): boolean {
  if (!existsSync(systemRoot)) {
    return false;
  }
  if (!existsSync(join(systemRoot, "memory.md"))) {
    return false;
  }
  if (!isDir(join(systemRoot, "inbox"))) {
    return false;
  }
  if (!isDir(join(systemRoot, "concepts"))) {
    return false;
  }
  // If contract files are already there, it's been upgraded — not a candidate.
  if (contractFilesPresent(systemRoot)) {
    return false;
  }
  return true;
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function readFileOrNull(p: string): string | null {
  try {
    return readFileSync(p, "utf8");
  } catch {
    return null;
  }
}

/**
 * Find engram roots inside a workspace. Upgraded Spaces are identified by
 * their contracts, so retiring the legacy memory.md and empty engram subtree
 * cannot make a Fold wrapper or engram root disappear from later scans.
 * memory.md remains a marker only for unupgraded v1 candidates.
 */
export function findEngramRoot(workspacePath: string): string | null {
  const foldWrapper = join(workspacePath, "fold");
  const candidates = [
    join(foldWrapper, "engram"), // post-0.1.14 content inside a Fold wrapper
    join(workspacePath, "engram"), // legacy / project repos
  ];
  for (const root of [foldWrapper, ...candidates]) {
    if (isDir(root) && contractFilesPresent(root)) {
      return root;
    }
  }
  for (const root of candidates) {
    if (isLegacyEngramCandidate(root)) {
      return root;
    }
  }
  return null;
}

/** List concept-category subdirectories. Checks three shapes in order:
 *  1. `<root>/memory/concepts/` — a modern space after Engram establishes concepts.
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
  if (!conceptsPath) {
    return [];
  }
  try {
    return readdirSync(conceptsPath, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith("."))
      .map((e) => e.name)
      .toSorted();
  } catch {
    return [];
  }
}

/** Parse and validate access.json. Returns null + reason if invalid. */
export function parseAccessJson(raw: string): { ok: true; value: AccessJson } | { ok: false; error: string } {
  let parsed: any;
  try {
    parsed = JSON.parse(raw);
  } catch (e: any) {
    return { ok: false, error: `invalid JSON: ${e?.message ?? e}` };
  }
  if (typeof parsed !== "object" || parsed === null) {
    return { ok: false, error: "root must be an object" };
  }
  const audience = parsed.audience;
  if (audience !== "internal" && audience !== "public") {
    return {
      ok: false,
      error: `audience must be "internal" or "public" (got ${JSON.stringify(audience)})`,
    };
  }
  const owners = Array.isArray(parsed.owners) ? parsed.owners.filter((o: any) => typeof o === "string") : [];
  const agentsRaw = parsed.agents;
  if (typeof agentsRaw !== "object" || agentsRaw === null) {
    return { ok: false, error: "agents must be an object" };
  }
  if (!agentsRaw["*"]) {
    return { ok: false, error: "agents must include a '*' fallback row" };
  }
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

/** Read the required contracts and optional SUMMARY.md. Throws if access.json is invalid. */
export function readContractFiles(systemRoot: string): {
  readme_md: string | null;
  summary_md: string | null;
  read_md: string | null;
  write_md: string | null;
  access: AccessJson | null;
  accessError?: string;
} {
  const readme_md = readFileOrNull(join(systemRoot, "README.md"));
  const summary_md = readFileOrNull(join(systemRoot, "SUMMARY.md"));
  const read_md = readFileOrNull(join(systemRoot, "READ.md"));
  const write_md = readFileOrNull(join(systemRoot, "WRITE.md"));
  const accessRaw = readFileOrNull(accessJsonPath(systemRoot));
  if (!accessRaw) {
    return { readme_md, summary_md, read_md, write_md, access: null };
  }
  const parsed = parseAccessJson(accessRaw);
  if (!parsed.ok) {
    return { readme_md, summary_md, read_md, write_md, access: null, accessError: parsed.error };
  }
  return { readme_md, summary_md, read_md, write_md, access: parsed.value };
}

/** First paragraph of README.md — the routing purpose. */
export function purposeFromReadme(readme: string | null): string | null {
  if (!readme) {
    return null;
  }
  const body = readme.replace(/^---[\s\S]*?---\n?/, ""); // strip frontmatter
  for (const para of body.split(/\n\s*\n/)) {
    const trimmed = para.trim();
    if (trimmed.length === 0) {
      continue;
    }
    if (trimmed.startsWith("#")) {
      continue;
    } // skip headings
    // Strip simple markdown for the routing purpose
    return truncateForModel(trimmed.replace(/[*_`]/g, ""), 280, { what: "summary" });
  }
  return null;
}

/** Display title — the first ATX heading of README.md, at ANY level (`#`,
 *  `##`, …). The README's leading heading is the single source of truth for
 *  the title; this just reads it. Existing systems' READMEs commonly lead
 *  with `##`, so matching H1-only would miss them. Null when no heading. */
export function titleFromReadme(readme: string | null): string | null {
  if (!readme) {
    return null;
  }
  const body = readme.replace(/^---[\s\S]*?---\n?/, ""); // strip frontmatter
  for (const line of body.split("\n")) {
    const m = /^#{1,6}\s+(.+?)\s*$/.exec(line);
    if (m) {
      const t = truncateForModel(m[1].replace(/[*_`]/g, "").trim(), 120, { what: "title" });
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
  if (!readme) {
    return null;
  }
  const body = readme.replace(/^---[\s\S]*?---\n?/, "");
  const lines = body.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (/^##\s+summary\s*$/i.test(lines[i].trim())) {
      for (let j = i + 1; j < lines.length; j++) {
        const t = lines[j].trim();
        if (t.length === 0) {
          continue;
        }
        if (t.startsWith("#")) {
          break;
        } // hit the next heading without content
        return t.replace(/[*_`]/g, "");
      }
      return null;
    }
  }
  return null;
}

/** Canonical agent-search description from SUMMARY.md. The source file is
 * deliberately kept short by its writers, so consumers must not clip or
 * regenerate it. Only surrounding file whitespace is removed. */
export function summaryFromSummaryDocument(summary: string | null): string | null {
  if (summary === null) {
    return null;
  }
  const content = summary.trim();
  return content || null;
}

// ---------------------------------------------------------------------------
// Registry CRUD
// ---------------------------------------------------------------------------

function rowFromDb(row: any): MemorySystemRow {
  const ownerAgentId =
    typeof row.owner_agent_id === "string" && row.owner_agent_id.trim() ? row.owner_agent_id.trim() : null;
  const spaceKind = row.space_kind === "agent" && ownerAgentId ? "agent" : "shared";
  const systemRoot = String(row.system_root);
  let liveSummary: string | null = null;
  try {
    liveSummary = summaryFromSummaryDocument(readOptionalMemorySystemSleepSummary(systemRoot));
  } catch {
    // Registry reads stay available if an out-of-band SUMMARY.md is unsafe or
    // unreadable. Engram preflight surfaces the exact file error separately.
  }
  return {
    slug: String(row.slug),
    memory_id: String(row.memory_id),
    binding_version: typeof row.binding_version === "number" ? row.binding_version : 1,
    workspace_path: String(row.workspace_path),
    system_root: systemRoot,
    audience: row.audience === "public" ? "public" : "internal",
    purpose: row.purpose ?? null,
    title: row.title ?? null,
    summary: liveSummary ?? row.summary ?? null,
    categories: safeJson(row.categories, []) as string[],
    access_json: safeJson(row.access_json, {
      audience: "internal",
      owners: [],
      agents: { "*": { r: false, w: false, s: false } },
    }) as AccessJson,
    fold_project: row.fold_project ?? null,
    fold_project_id: row.fold_project_id ?? null,
    fold_endpoint_url: row.fold_endpoint_url ?? null,
    fold_token_var: row.fold_token_var ?? null,
    is_legacy_engram: !!row.is_legacy_engram,
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
    last_indexed: row.last_indexed ?? null,
    threshold_files:
      typeof row.threshold_files === "number" ? row.threshold_files : DEFAULT_SETTINGS.sleep.threshold_files,
    threshold_minutes:
      typeof row.threshold_minutes === "number" ? row.threshold_minutes : DEFAULT_SETTINGS.sleep.threshold_minutes,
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
  if (typeof raw !== "string") {
    return fallback;
  }
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function listMemorySystems(): MemorySystemRow[] {
  const db = getDb();
  const rows = db.prepare("SELECT * FROM memory_systems ORDER BY slug ASC").all();
  return rows.map(rowFromDb);
}

function comparableFsPath(value: string): string {
  const resolved = resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * Do two memory-system roots name the same directory?
 *
 * Through the canon API, because `memory_systems.system_root` is PERSISTED
 * while the proposed root is derived from a workspace path resolved now. Raw,
 * the uniqueness guard stopped seeing a conflict it should refuse, and the
 * primary-agent backfill stopped matching a row to the agent workspace that
 * owns it, once the two sides spelled the config home differently.
 */
function sameFsPath(left: string, right: string): boolean {
  return isSamePath(left, right);
}

function physicalMemorySystemRoot(systemRoot: string): string {
  try {
    const physical = realpathSync.native(resolve(systemRoot));
    if (!statSync(physical).isDirectory()) {
      throw new Error("not_directory");
    }
    return comparableFsPath(physical);
  } catch {
    throw new Error("memory_system_physical_root_unavailable");
  }
}

/**
 * Through the canon API: both roots are PERSISTED `memory_systems.system_root`
 * values, written at different times and so possibly under different spellings
 * of the config home. The returned remainder is the nested-root list itself, so
 * it must come from the same call as the containment answer.
 */
function targetRelativeRoot(root: string, candidate: string): string | null {
  const rel = relativeWithin(root, candidate);
  if (!rel) {
    return null;
  }
  return rel.replaceAll("\\", "/");
}

/**
 * Resolve all registered Memory Spaces physically nested beneath one target.
 * Returned paths are relative to the target root and never expose host paths.
 * A second row resolving to the target root is ambiguous and fails closed.
 */
export function resolveNestedMemorySystemRoots(row: MemorySystemRow): string[] {
  const targetPhysical = physicalMemorySystemRoot(row.system_root);
  const targetLexical = comparableFsPath(row.system_root);
  const nested = new Set<string>();

  for (const candidate of listMemorySystems()) {
    if (candidate.slug === row.slug) {
      continue;
    }
    const candidateLexical = comparableFsPath(candidate.system_root);
    let candidatePhysical: string | null = null;
    try {
      candidatePhysical = physicalMemorySystemRoot(candidate.system_root);
    } catch {
      // A stale unrelated row must not disable every Memory Space. If its
      // lexical root is inside this target, preserve that boundary until the
      // row can be repaired and resolved physically.
      const lexicalRelative = targetRelativeRoot(targetLexical, candidateLexical);
      if (lexicalRelative) {
        nested.add(lexicalRelative);
      } else if (candidateLexical === targetLexical) {
        throw new Error(`memory_system_physical_root_ambiguous:${candidate.slug}`);
      }
      continue;
    }

    if (candidatePhysical === targetPhysical) {
      throw new Error(`memory_system_physical_root_ambiguous:${candidate.slug}`);
    }
    const physicalRelative = targetRelativeRoot(targetPhysical, candidatePhysical);
    if (physicalRelative) {
      nested.add(physicalRelative);
    }
  }

  return [...nested].toSorted((left, right) => left.localeCompare(right));
}

function assertMemorySystemPhysicalRootUnique(slug: string, systemRoot: string): void {
  const proposedPhysical = physicalMemorySystemRoot(systemRoot);
  const proposedLexical = comparableFsPath(systemRoot);
  for (const candidate of listMemorySystems()) {
    if (candidate.slug === slug) {
      continue;
    }
    const candidateLexical = comparableFsPath(candidate.system_root);
    if (candidateLexical === proposedLexical || sameFsPath(candidate.system_root, systemRoot)) {
      throw new Error(`memory_system_physical_root_conflict:${candidate.slug}`);
    }
    try {
      if (physicalMemorySystemRoot(candidate.system_root) === proposedPhysical) {
        throw new Error(`memory_system_physical_root_conflict:${candidate.slug}`);
      }
    } catch (error) {
      if ((error as Error).message.startsWith("memory_system_physical_root_conflict:")) {
        throw error;
      }
      // An unrelated unresolved registry row has no proven identity conflict.
      // Binding resolution will re-check it dynamically once it resolves.
    }
  }
}

/** List the canonical one-per-agent primary Memory Spaces. Shared and malformed
 * rows are excluded so callers can safely derive agent-owned relationships. */
export function listPrimaryAgentMemorySystems(): MemorySystemRow[] {
  return listMemorySystems().filter((row) => row.space_kind === "agent" && row.owner_agent_id !== null);
}

/** Resolve one agent's primary Memory Space. The partial unique index makes
 * this a zero-or-one relationship. */
export function getPrimaryAgentMemorySystem(agentId: string): MemorySystemRow | null {
  const cleanAgentId = agentId.trim();
  if (!cleanAgentId) {
    return null;
  }
  const db = getDb();
  const row = db
    .prepare(
      `SELECT * FROM memory_systems
      WHERE space_kind = 'agent' AND owner_agent_id = ?
      LIMIT 1`,
    )
    .get(...sqlParams(cleanAgentId));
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
  if (!row) {
    return null;
  }
  const files = readContractFiles(row.system_root);
  return {
    ...row,
    readme_md: files.readme_md,
    summary_md: readOptionalMemorySystemSleepSummary(row.system_root),
    read_md: files.read_md,
    write_md: files.write_md,
  };
}

/**
 * Upsert a memory system from its contract files. Throws if access.json is
 * missing or invalid — caller is expected to verify presence first.
 */
export function registerMemorySystem(input: RegisterInput): MemorySystemRow {
  const { slug, workspace_path, system_root } = input;
  if (!slug) {
    throw new Error("slug is required");
  }
  if (!MEMORY_SYSTEM_SLUG_RE.test(slug)) {
    throw new Error(`invalid memory system slug: ${JSON.stringify(slug)}`);
  }
  if (!system_root) {
    throw new Error("system_root is required");
  }
  if (!contractFilesPresent(system_root)) {
    throw new Error(`contract files missing at ${system_root} (need README.md, READ.md, WRITE.md, access.json)`);
  }
  const files = readContractFiles(system_root);
  if (!files.access) {
    throw new Error(`access.json invalid at ${system_root}: ${files.accessError ?? "unknown"}`);
  }

  const now = new Date().toISOString();
  const purpose = purposeFromReadme(files.readme_md);
  const title = titleFromReadme(files.readme_md);
  const summary =
    summaryFromSummaryDocument(readOptionalMemorySystemSleepSummary(system_root)) ?? summaryFromReadme(files.readme_md);
  const categories = listCategoryDirs(system_root);
  const settings = readSettings(system_root);
  const db = getDb();
  assertMemorySystemPhysicalRootUnique(slug, system_root);
  const existing = db
    .prepare(`SELECT memory_id, binding_version, workspace_path, system_root,
                     created_at, fold_project, fold_project_id, fold_endpoint_url,
                     fold_token_var, is_legacy_engram
                FROM memory_systems WHERE slug = ?`)
    .get(...sqlParams(slug)) as any;
  const created_at = existing?.created_at ?? now;
  const memory_id = typeof existing?.memory_id === "string" && existing.memory_id ? existing.memory_id : randomUUID();
  const previousBindingVersion =
    Number.isSafeInteger(existing?.binding_version) && existing.binding_version >= 1 ? existing.binding_version : 1;
  const bindingMoved =
    !!existing && (existing.workspace_path !== workspace_path || existing.system_root !== system_root);
  const binding_version = existing ? previousBindingVersion + (bindingMoved ? 1 : 0) : 1;
  // Fold binding + legacy flag: field ABSENT (undefined) = preserve what the
  // row already has; explicit null = clear (the set_fold_project RPC's
  // documented unbind path). A bare re-register (scan sweep, title refresh)
  // must never strip a live binding or demote a legacy engram.
  const fold_project = input.fold_project === undefined ? (existing?.fold_project ?? null) : input.fold_project;
  const fold_project_id =
    input.fold_project_id === undefined ? (existing?.fold_project_id ?? null) : input.fold_project_id;
  const fold_endpoint_url =
    input.fold_endpoint_url === undefined ? (existing?.fold_endpoint_url ?? null) : input.fold_endpoint_url;
  const fold_token_var = input.fold_token_var === undefined ? (existing?.fold_token_var ?? null) : input.fold_token_var;
  const is_legacy_engram = input.is_legacy_engram === undefined ? !!existing?.is_legacy_engram : input.is_legacy_engram;

  db.prepare(`
    INSERT INTO memory_systems
      (slug, memory_id, binding_version, workspace_path, system_root,
       audience, purpose, title, summary, categories,
       access_json, fold_project, fold_project_id, fold_endpoint_url, fold_token_var,
       is_legacy_engram, created_at, updated_at, last_indexed,
       threshold_files, threshold_minutes, sleep_enabled, space_kind, owner_agent_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(slug) DO UPDATE SET
      memory_id = excluded.memory_id,
      binding_version = excluded.binding_version,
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
  `).run(
    ...sqlParams(
      slug,
      memory_id,
      binding_version,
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
    ),
  );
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
  if (deleted) {
    deleteLinksForEntity("memory", slug);
  }
  return deleted;
}

/**
 * Update access.json on disk AND in the DB row. Appends a one-line entry to
 * system/changelog.md (or creates it if absent) so changes are auditable.
 * Returns the updated row.
 */
export function updateAccessJson(slug: string, nextAccess: AccessJson, actor: string): MemorySystemRow {
  const row = getMemorySystem(slug);
  if (!row) {
    throw new Error(`memory system not found: ${slug}`);
  }
  // Validate the new access.json shape using the same parser
  const validated = parseAccessJson(JSON.stringify(nextAccess));
  if (!validated.ok) {
    throw new Error(`invalid access.json: ${validated.error}`);
  }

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
  if (existsSync(changelogPath)) {
    appendFileSync(changelogPath, entry);
  } else {
    writeFileSync(changelogPath, `# Changelog\n\n${entry}`, "utf8");
  }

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
  if (!row) {
    throw new Error(`memory system not found: ${slug}`);
  }
  const clean = title.replace(/[\r\n]+/g, " ").trim();
  if (!clean) {
    throw new Error("title cannot be empty");
  }

  const readmePath = join(row.system_root, "README.md");
  const existing = readFileOrNull(readmePath) ?? "";
  writeFileSync(readmePath, rewriteReadmeTitle(existing, clean), "utf8");

  const systemDir = join(row.system_root, "system");
  mkdirSync(systemDir, { recursive: true });
  const changelogPath = join(systemDir, "changelog.md");
  const entry = `- ${new Date().toISOString()} [${actor}] title set to "${clean}"\n`;
  if (existsSync(changelogPath)) {
    appendFileSync(changelogPath, entry);
  } else {
    writeFileSync(changelogPath, `# Changelog\n\n${entry}`, "utf8");
  }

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
// Scanner — walk known paths and reconcile the registry. Returns the slugs
// touched this pass. Operator-triggered only: the Memories page's Rescan
// button (`memory_systems.scan`) and the `memory_system_rescan` tool are its
// two callers. Nothing runs it at boot or on a timer, so it is not a place to
// put work that has to happen on its own.
// ---------------------------------------------------------------------------

/**
 * Scan a set of workspace roots for memory systems. For each workspace:
 *   - Check for an engram folder (legacy or post-0.1.14). If it has contract
 *     files, register it. If it's a v1 candidate, leave it for the operator
 *     to upgrade via the UI.
 *   - Walk <workspace>/memories/ for two-zone-shape memory systems (root
 *     has the four contract files).
 *   - When the workspace belongs to an agent, check its primary home at
 *     <workspace>/memory. That is where every agent primary lives, and it was
 *     unswept until #704: a primary that lost its registry row (a create that
 *     died after writing the scaffold, or the folder agent_delete leaves
 *     behind) stayed invisible to `memory_system_rescan` while sitting on disk.
 *
 * Returns a summary of what was found.
 */
export interface ScanReport {
  registered: string[];
  /** The subset of `registered` that had no registry row before this sweep:
   *  a discovered Space, as opposed to one this sweep merely refreshed. The
   *  callers attach Fold to these, the way create does for a new Space. */
  discovered: string[];
  skipped_v1_engrams: string[];
  /** Duplicate on-disk copies whose slug is already registered at a different,
   *  still-live root (e.g. an abandoned first home after a re-create). Skipped
   *  so they can't steal the slug and flip the live system's root every sweep. */
  skipped_duplicates: { slug: string; path: string; registered_root: string }[];
  /** Agent primaries found at <agent-ws>/memory with no registry row and
   *  registered by this sweep. Their slugs ride `registered` as well, so a
   *  caller reporting discoveries needs no special case. */
  registered_primaries: { slug: string; owner_agent_id: string; path: string }[];
  /** Contract-bearing folders at an agent's primary home that this sweep would
   *  not adopt, each with the reason. Registering one anyway would file an
   *  identity nobody checked -- the #702 failure with a new cause. */
  skipped_primaries: { path: string; owner_agent_id: string | null; reason: string }[];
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
function normalizeZonePath(raw: unknown): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const normalized = raw.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  if (!normalized || normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized) || normalized.includes("\0")) {
    return null;
  }
  const segments = normalized.split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) {
    return null;
  }
  return segments.join("/");
}

function parseZones(raw: unknown): MemoryZone[] | null {
  if (!Array.isArray(raw)) {
    return null;
  }
  const out: MemoryZone[] = [];
  for (const z of raw) {
    if (!z || typeof z !== "object") {
      continue;
    }
    const path = normalizeZonePath(z.path);
    const policy = z.policy;
    if (!path || !ZONE_POLICIES.has(policy) || (path === "*" && (policy !== "curated" || z.mount !== undefined))) {
      continue;
    }
    const mountRaw = z.mount;
    const mount = typeof mountRaw === "string" && mountRaw.trim() ? mountRaw.trim() : undefined;
    out.push(mount ? { path, policy, mount } : { path, policy });
  }
  return out.length > 0 ? out : null;
}

function parseZonesForSleep(raw: unknown): MemoryZone[] | null {
  if (raw === undefined || raw === null) {
    return null;
  }
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error("engram_sleep_zones_invalid");
  }
  const zones: MemoryZone[] = [];
  const seen = new Set<string>();
  for (const candidate of raw) {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
      throw new Error("engram_sleep_zones_invalid");
    }
    const value = candidate as Record<string, unknown>;
    const path = normalizeZonePath(value.path);
    const policy = value.policy;
    if (
      !path ||
      !ZONE_POLICIES.has(policy as ZonePolicy) ||
      (path === "*" && (policy !== "curated" || Object.prototype.hasOwnProperty.call(value, "mount")))
    ) {
      throw new Error("engram_sleep_zones_invalid");
    }
    const identity = path.toLowerCase();
    if (seen.has(identity)) {
      throw new Error("engram_sleep_zones_ambiguous");
    }
    seen.add(identity);
    let mount: string | undefined;
    if (Object.prototype.hasOwnProperty.call(value, "mount")) {
      if (typeof value.mount !== "string" || !value.mount.trim()) {
        throw new Error("engram_sleep_zones_invalid");
      }
      mount = value.mount.trim();
    }
    zones.push(mount ? { path, policy: policy as ZonePolicy, mount } : { path, policy: policy as ZonePolicy });
  }
  for (const ancestor of zones) {
    const ancestorUntouched = !!ancestor.mount || ancestor.policy === "untouched";
    if (!ancestorUntouched) {
      continue;
    }
    for (const descendant of zones) {
      if (
        // path-comparison-allow: two zone-RELATIVE paths from one policy list.
        descendant.path.startsWith(`${ancestor.path}/`) &&
        !descendant.mount &&
        descendant.policy !== "untouched"
      ) {
        throw new Error("engram_sleep_zones_ambiguous");
      }
    }
  }
  return zones;
}

function parseSpaceIdentity(raw: unknown): Pick<MemorySystemSettings, "space_kind" | "owner_agent_id"> {
  if (!raw || typeof raw !== "object") {
    return { space_kind: "shared", owner_agent_id: null };
  }
  const value = raw as Record<string, unknown>;
  const ownerAgentId = typeof value.owner_agent_id === "string" ? value.owner_agent_id.trim() : "";
  if (value.space_kind === "agent" && ownerAgentId) {
    return { space_kind: "agent", owner_agent_id: ownerAgentId };
  }
  return { space_kind: "shared", owner_agent_id: null };
}

export function readSettings(systemRoot: string): MemorySystemSettings {
  const p = settingsPath(systemRoot);
  if (!existsSync(p)) {
    return DEFAULT_SETTINGS;
  }
  try {
    const raw = readFileSync(p, "utf8");
    const parsed = JSON.parse(raw);
    const identity = parseSpaceIdentity(parsed);
    return {
      sleep: {
        threshold_files:
          typeof parsed?.sleep?.threshold_files === "number"
            ? parsed.sleep.threshold_files
            : DEFAULT_SETTINGS.sleep.threshold_files,
        threshold_minutes:
          typeof parsed?.sleep?.threshold_minutes === "number"
            ? parsed.sleep.threshold_minutes
            : DEFAULT_SETTINGS.sleep.threshold_minutes,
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

/** Strict policy read used by Engram preflight and target binding. Missing
 * settings use documented defaults; an existing unsafe or malformed policy
 * must surface instead of silently widening mutation authority. */
export function readSettingsForSleep(systemRoot: string): MemorySystemSettings {
  const lexicalPath = settingsPath(systemRoot);
  const physicalPath = resolveSafeExistingPath(
    systemRoot,
    lexicalPath,
    "file",
    "engram_sleep_settings_unsafe",
    "engram_sleep_settings_unreadable",
  );
  if (!physicalPath) {
    return DEFAULT_SETTINGS;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(physicalPath, "utf8")) as unknown;
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new Error("engram_sleep_settings_invalid_json", { cause: error });
    }
    throw new Error("engram_sleep_settings_unreadable", { cause: error });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("engram_sleep_settings_invalid");
  }
  const value = parsed as Record<string, any>;
  const identity = parseSpaceIdentity(value);
  return {
    sleep: {
      threshold_files:
        typeof value.sleep?.threshold_files === "number"
          ? value.sleep.threshold_files
          : DEFAULT_SETTINGS.sleep.threshold_files,
      threshold_minutes:
        typeof value.sleep?.threshold_minutes === "number"
          ? value.sleep.threshold_minutes
          : DEFAULT_SETTINGS.sleep.threshold_minutes,
      enabled: typeof value.sleep?.enabled === "boolean" ? value.sleep.enabled : DEFAULT_SETTINGS.sleep.enabled,
    },
    memory_write_skill:
      typeof value.memory_write_skill === "string" && value.memory_write_skill.trim()
        ? value.memory_write_skill.trim()
        : null,
    zones: parseZonesForSleep(value.zones),
    ...identity,
  };
}

export function writeSettings(systemRoot: string, settings: MemorySystemSettings): void {
  const dir = join(systemRoot, "system");
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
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
  if (!row) {
    return;
  }
  const s = readSettings(row.system_root);
  const db = getDb();
  db.prepare(`
    UPDATE memory_systems
       SET threshold_files = ?, threshold_minutes = ?, sleep_enabled = ?,
           space_kind = ?, owner_agent_id = ?
     WHERE slug = ?
  `).run(
    ...sqlParams(
      s.sleep.threshold_files,
      s.sleep.threshold_minutes,
      s.sleep.enabled ? 1 : 0,
      s.space_kind,
      s.owner_agent_id,
      slug,
    ),
  );
}

export type PrimaryAgentMemoryBackfillResult = {
  slug: string;
  owner_agent_id: string;
  matched_by: "agent-workspace-root" | "core-alias";
};

type PrimaryAgentMemoryCandidate = PrimaryAgentMemoryBackfillResult & {
  row: MemorySystemRow;
};

/**
 * Add canonical primary-agent metadata to legacy rows only when ownership is
 * unambiguous. Exact `<registered-agent-workspace>/memory` roots win. Known
 * core slugs are a fallback when exactly one owner-consistent alias exists.
 * Competing candidates and ordinary owner-only shared spaces remain shared.
 */
export function backfillPrimaryAgentMemoryMetadata(): PrimaryAgentMemoryBackfillResult[] {
  const db = getDb();
  const rows = listMemorySystems();
  const agentWorkspaces = db
    .prepare(
      `SELECT agentId, localPath FROM workspaces
      WHERE kind = 'agent' AND agentId IS NOT NULL AND agentId != ''
        AND localPath IS NOT NULL AND localPath != ''`,
    )
    .all() as Array<{ agentId: string; localPath: string }>;

  const alreadyAssigned = new Set(
    rows.filter((row) => row.space_kind === "agent" && row.owner_agent_id).map((row) => row.owner_agent_id as string),
  );
  for (const row of rows) {
    if (row.space_kind !== "agent") {
      continue;
    }
    deleteLinksForEntity("memory", row.slug);
    deleteGlobalMemoryConnection(row.slug);
  }
  const candidatesByAgent = new Map<string, PrimaryAgentMemoryCandidate[]>();

  for (const row of rows) {
    if (row.space_kind !== "shared") {
      continue;
    }

    const exactAgents = agentWorkspaces
      .filter(
        (workspace) =>
          sameFsPath(row.workspace_path, workspace.localPath) &&
          sameFsPath(row.system_root, join(workspace.localPath, "memory")),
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
    } else if (uniqueExactAgents.length === 0 && coreAgent && row.access_json.owners.includes(coreAgent)) {
      candidate = {
        row,
        slug: row.slug,
        owner_agent_id: coreAgent,
        matched_by: "core-alias",
      };
    }

    if (!candidate || alreadyAssigned.has(candidate.owner_agent_id)) {
      continue;
    }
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
    if (exact.length > 1) {
      continue;
    }
    const aliases = entries.filter((entry) => entry.matched_by === "core-alias");
    if (aliases.length === 1) {
      selected.push(aliases[0]);
    }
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

export type MemoryRecallBackfillReport = {
  updated: Array<{ slug: string; files: string[] }>;
  errors: Array<{ slug: string; error: string }>;
};

/** Cheap idempotent rollout for the root recall contract. Existing content is
 * never overwritten; semantic curation remains Engram's work. */
export function backfillMemoryRecallContracts(): MemoryRecallBackfillReport {
  const report: MemoryRecallBackfillReport = { updated: [], errors: [] };
  for (const row of listMemorySystems()) {
    const files: string[] = [];
    try {
      if (readOptionalMemorySystemSleepRecall(row.system_root) === null) {
        const physicalRoot = resolveSafeExistingPath(
          row.system_root,
          row.system_root,
          "directory",
          "memory_recall_root_unsafe",
          "memory_recall_root_unreadable",
        );
        if (!physicalRoot) {
          throw new Error("memory_recall_root_missing");
        }
        try {
          writeFileSync(join(physicalRoot, "RECALL.md"), newMemorySpaceRecallIndex(), {
            encoding: "utf8",
            flag: "wx",
          });
          files.push("RECALL.md");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
            throw error;
          }
          readOptionalMemorySystemSleepRecall(row.system_root);
        }
      }

      const readPath = resolveSafeExistingPath(
        row.system_root,
        join(row.system_root, "READ.md"),
        "file",
        "engram_sleep_contract_unsafe:READ.md",
        "engram_sleep_contract_unreadable:READ.md",
      );
      if (!readPath) {
        throw new Error("engram_sleep_contract_missing:READ.md");
      }
      const read = readFileSync(readPath, "utf8");
      if (!/\bRECALL\.md\b/.test(read)) {
        writeFileSync(readPath, `${read.trimEnd()}\n\n${MEMORY_SPACE_RECALL_READ_GUIDANCE}\n`, "utf8");
        files.push("READ.md");
      }
      if (files.length > 0) {
        report.updated.push({ slug: row.slug, files });
      }
    } catch (error) {
      report.errors.push({
        slug: row.slug,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return report;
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
 *  Writes target the new canonical via `inboxWritePath()`; guarded target
 *  resolution preserves the established inbox for legacy engrams. */
export function inboxPath(systemRoot: string): string {
  const candidates = [
    join(systemRoot, "memory", "inbox"), // new canonical
    join(systemRoot, "engram", "inbox"), // 0.2.2-style legacy (engram/ subfolder)
    join(systemRoot, "inbox"), // older legacy (engram root IS system root)
  ];
  for (const c of candidates) {
    if (existsSync(c)) {
      return c;
    }
  }
  return candidates[0];
}

/** Resolve the inbox from the registered layout rather than whichever stray
 * directory happens to exist first. Modern Memory Spaces always use
 * memory/inbox. Legacy Engram wrappers prefer engram/inbox, while the oldest
 * legacy shape uses inbox directly under the registered root. */
export function memorySystemInboxPath(row: Pick<MemorySystemRow, "system_root" | "is_legacy_engram">): string {
  if (!row.is_legacy_engram) {
    return join(row.system_root, "memory", "inbox");
  }
  const wrapped = join(row.system_root, "engram", "inbox");
  if (existsSync(wrapped)) {
    return wrapped;
  }
  return join(row.system_root, "inbox");
}

export function readMemorySystemSleepContract(
  systemRoot: string,
  fileName: "README.md" | "READ.md" | "WRITE.md",
): string {
  const physicalPath = resolveSafeExistingPath(
    systemRoot,
    join(systemRoot, fileName),
    "file",
    `engram_sleep_contract_unsafe:${fileName}`,
    `engram_sleep_contract_unreadable:${fileName}`,
  );
  if (!physicalPath) {
    throw new Error(`engram_sleep_contract_missing:${fileName}`);
  }
  try {
    return readFileSync(physicalPath, "utf8");
  } catch {
    throw new Error(`engram_sleep_contract_unreadable:${fileName}`);
  }
}

/** Read the optional canonical agent-search description. The raw document is
 * returned without clipping so every consumer receives the complete source. */
export function readOptionalMemorySystemSleepSummary(systemRoot: string): string | null {
  const fileName = "SUMMARY.md";
  const physicalPath = resolveSafeExistingPath(
    systemRoot,
    join(systemRoot, fileName),
    "file",
    `engram_sleep_contract_unsafe:${fileName}`,
    `engram_sleep_contract_unreadable:${fileName}`,
  );
  if (!physicalPath) {
    return null;
  }
  try {
    return readFileSync(physicalPath, "utf8");
  } catch {
    throw new Error(`engram_sleep_contract_unreadable:${fileName}`);
  }
}

/** Read Engram's optional compact recall index with the same containment and
 * symlink checks as the required Memory Space contracts. */
export function readOptionalMemorySystemSleepRecall(systemRoot: string): string | null {
  const fileName = "RECALL.md";
  const physicalPath = resolveSafeExistingPath(
    systemRoot,
    join(systemRoot, fileName),
    "file",
    `engram_sleep_contract_unsafe:${fileName}`,
    `engram_sleep_contract_unreadable:${fileName}`,
  );
  if (!physicalPath) {
    return null;
  }
  try {
    return readFileSync(physicalPath, "utf8");
  } catch {
    throw new Error(`engram_sleep_contract_unreadable:${fileName}`);
  }
}

/** Read Engram's optional per-space working notes with the same containment
 * and symlink checks as the required Memory Space contracts. */
export function readOptionalMemorySystemSleepNotes(systemRoot: string): string | null {
  const fileName = "NOTES.md";
  const physicalPath = resolveSafeExistingPath(
    systemRoot,
    join(systemRoot, fileName),
    "file",
    `engram_sleep_contract_unsafe:${fileName}`,
    `engram_sleep_contract_unreadable:${fileName}`,
  );
  if (!physicalPath) {
    return null;
  }
  try {
    return readFileSync(physicalPath, "utf8");
  } catch {
    throw new Error(`engram_sleep_contract_unreadable:${fileName}`);
  }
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

/**
 * Whether a direct child of a Space's inbox is pending work: any file a writer
 * dropped there, whatever its type, not only Markdown notes. Engram's own
 * instructions name documents, archives and exports as things that arrive in
 * the inbox and are deposited intact in the library, so a PDF that did not
 * count sat there unnoticed (#788). Dotfiles and folders are not work. A
 * folder named like a note (`x.md`) is still offered, so the scan refuses it
 * as an unsafe entry rather than passing over it.
 */
function isPendingInboxChild(entry: { name: string; isDirectory(): boolean }): boolean {
  return !entry.name.startsWith(".") && (!entry.isDirectory() || entry.name.endsWith(".md"));
}

export function countInboxFiles(memory: string | Pick<MemorySystemRow, "system_root" | "is_legacy_engram">): number {
  const p = typeof memory === "string" ? inboxPath(memory) : memorySystemInboxPath(memory);
  if (!isDir(p)) {
    return 0;
  }
  try {
    return readdirSync(p, { withFileTypes: true }).filter((entry) => !entry.isDirectory() && isPendingInboxChild(entry))
      .length;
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
function listZoneFilesRel(
  systemRoot: string,
  memRoot: string,
  zonePath: string,
  ownsPath: (relativeToMemory: string) => boolean = () => true,
): string[] {
  const resolved = resolveZoneDirectory(systemRoot, memRoot, zonePath);
  if (!resolved) {
    return [];
  }
  const { zone, root } = resolved;
  const out: string[] = [];
  const walk = (dir: string, rel: string): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      throw new Error(`engram_pending_zone_unreadable:${zone}`);
    }
    for (const e of entries) {
      if (e.name.startsWith(".")) {
        continue;
      } // skip .organized.json + dot-dirs
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      const memoryRelative = `${zone}/${childRel}`;
      if (!ownsPath(memoryRelative)) {
        continue;
      }
      if (e.isDirectory()) {
        walk(join(dir, e.name), childRel);
      } else if (e.isFile()) {
        out.push(memoryRelative);
      } else {
        throw new Error(`engram_pending_zone_entry_unsafe:${memoryRelative}`);
      }
    }
  };
  walk(root, "");
  return out;
}

function isContainedPath(root: string, candidate: string): boolean {
  // path-comparison-allow: the boundary root against a path resolved onto it
  // in the same call -- the symlink/traversal half of `resolveSafeExistingPath`.
  const rel = relative(root, candidate);
  // path-comparison-allow: the boundary root against a path resolved onto it in
  // the same call -- the traversal half of `resolveSafeExistingPath`.
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function resolveSafeExistingPath(
  boundaryRoot: string,
  candidatePath: string,
  expectedType: "directory" | "file",
  unsafeCode: string,
  unreadableCode: string,
): string | null {
  const lexicalRoot = resolve(boundaryRoot);
  const lexicalCandidate = resolve(candidatePath);
  if (!isContainedPath(lexicalRoot, lexicalCandidate)) {
    throw new Error(unsafeCode);
  }
  const relativePath = relative(lexicalRoot, lexicalCandidate);
  const segments = relativePath ? relativePath.split(sep).filter(Boolean) : [];
  let current = lexicalRoot;
  let finalStat: ReturnType<typeof lstatSync> | undefined;
  try {
    if (segments.length === 0) {
      finalStat = statSync(lexicalRoot);
    } else {
      for (const segment of segments) {
        current = join(current, segment);
        finalStat = lstatSync(current);
        if (finalStat.isSymbolicLink()) {
          throw new Error(unsafeCode);
        }
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    if ((error as Error).message === unsafeCode) {
      throw error;
    }
    throw new Error(unreadableCode, { cause: error });
  }
  if (!finalStat || (expectedType === "file" ? !finalStat.isFile() : !finalStat.isDirectory())) {
    throw new Error(unsafeCode);
  }
  try {
    const physicalRoot = realpathSync(lexicalRoot);
    const physicalCandidate = realpathSync(lexicalCandidate);
    if (!statSync(physicalRoot).isDirectory() || !isContainedPath(physicalRoot, physicalCandidate)) {
      throw new Error(unsafeCode);
    }
    return physicalCandidate;
  } catch (error) {
    if ((error as Error).message === unsafeCode) {
      throw error;
    }
    throw new Error(unreadableCode, { cause: error });
  }
}

/** Resolve one configured zone to its exact physical directory. Both lexical
 * and real-path containment are required so traversal and symlinked roots
 * cannot make a zone scan escape the Memory Space's indexed root. */
function resolveZoneDirectory(
  systemRoot: string,
  memRoot: string,
  zonePath: string,
): { zone: string; root: string; lexicalRoot: string } | null {
  const zone = normalizeZonePath(zonePath);
  if (!zone) {
    throw new Error("engram_pending_zone_path_invalid");
  }
  const lexicalMemoryRoot = resolve(memRoot);
  const lexicalZoneRoot = resolve(lexicalMemoryRoot, ...zone.split("/"));
  if (!isContainedPath(lexicalMemoryRoot, lexicalZoneRoot)) {
    throw new Error(`engram_pending_zone_unsafe:${zone}`);
  }
  const physicalZoneRoot = resolveSafeExistingPath(
    systemRoot,
    lexicalZoneRoot,
    "directory",
    `engram_pending_zone_unsafe:${zone}`,
    `engram_pending_zone_unreadable:${zone}`,
  );
  return physicalZoneRoot ? { zone, root: physicalZoneRoot, lexicalRoot: lexicalZoneRoot } : null;
}

/** Collect every string value anywhere in a parsed JSON value (recursively). */
function collectStringsDeep(v: unknown, out: Set<string>): void {
  if (typeof v === "string") {
    out.add(v);
  } else if (Array.isArray(v)) {
    for (const x of v) {
      collectStringsDeep(x, out);
    }
  } else if (v && typeof v === "object") {
    for (const x of Object.values(v)) {
      collectStringsDeep(x, out);
    }
  }
}

/** Read the set of already-handled paths from a zone's `.organized.json`
 *  manifest. Tolerant of shape — the engram agent isn't schema-pinned, so it
 *  may write `["user/x.md", ...]` or `[{ original, filed, ... }, ...]`. We
 *  treat any path string mentioned anywhere in the file as "handled", so a
 *  file's current (filed) path matching marks it settled. A missing manifest
 *  is empty; an existing invalid or unsafe manifest fails preflight. */
function readOrganizedManifest(systemRoot: string, memRoot: string, zonePath: string): Set<string> {
  const resolved = resolveZoneDirectory(systemRoot, memRoot, zonePath);
  if (!resolved) {
    return new Set();
  }
  const p = join(resolved.lexicalRoot, ".organized.json");
  const physicalManifest = resolveSafeExistingPath(
    systemRoot,
    p,
    "file",
    `engram_pending_manifest_unsafe:${resolved.zone}`,
    `engram_pending_manifest_unreadable:${resolved.zone}`,
  );
  if (!physicalManifest) {
    return new Set();
  }
  try {
    const set = new Set<string>();
    collectStringsDeep(JSON.parse(readFileSync(physicalManifest, "utf8")), set);
    return set;
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new Error(`engram_pending_manifest_invalid:${resolved.zone}`, { cause: error });
    }
    throw new Error(`engram_pending_manifest_unreadable:${resolved.zone}`, { cause: error });
  }
}

export interface ZonePendingWork {
  /** Zone folder under memory/ (e.g. "user"). */
  zone: string;
  /** Files present in the zone but NOT yet in its `.organized.json` manifest,
   *  as memory-root-relative paths — what an organize-once pass would file. */
  newFiles: string[];
}

export interface PendingInboxEntry {
  /** Path-free direct child filename. */
  name: string;
  /** Exact physical file size captured by this pending-work scan. */
  sizeBytes: number;
}

export interface PendingWork {
  inboxFiles: number;
  /** Direct file entries of any type in the resolved inbox, sorted by filename. */
  inboxEntries: PendingInboxEntry[];
  /** organize-once zones holding unmanifested (freshly-dropped) files. */
  organizeOnce: ZonePendingWork[];
  /** The exact first-sleep marker remains in WRITE.md. */
  cleanupDue: boolean;
  /** True when the engram agent has anything to do — the pre-spawn guard, so
   *  we never wake the sleep agent for a system with nothing pending. */
  hasWork: boolean;
}

type PendingInboxEntryStat = {
  isFile(): boolean;
  isSymbolicLink(): boolean;
  size: number;
};

function snapshotPendingInboxEntry(
  safeEntry: string,
  name: string,
  readStat: (path: string) => PendingInboxEntryStat = lstatSync,
): PendingInboxEntry {
  const unsafeCode = `engram_pending_inbox_entry_unsafe:${name}`;
  const unreadableCode = `engram_pending_inbox_entry_unreadable:${name}`;
  let stat: PendingInboxEntryStat;
  try {
    stat = readStat(safeEntry);
  } catch {
    throw new Error(unreadableCode);
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(unsafeCode);
  }
  if (!Number.isSafeInteger(stat.size) || stat.size < 0) {
    throw new Error(unreadableCode);
  }
  return { name, sizeBytes: stat.size };
}

export const __testing = {
  snapshotPendingInboxEntry,
};

function normaliseTargetRelativePath(value: string): string | null {
  const normalized = value.replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
  if (!normalized || normalized === ".") {
    return null;
  }
  const segments = normalized.split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) {
    return null;
  }
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function targetPathIsExcluded(targetRelativePath: string, excludedRoots: readonly string[]): boolean {
  const target = normaliseTargetRelativePath(targetRelativePath);
  if (!target) {
    return false;
  }
  return excludedRoots.some((rootValue) => {
    const root = normaliseTargetRelativePath(rootValue);
    // path-comparison-allow: two already-normalised target-RELATIVE strings.
    return !!root && (target === root || target.startsWith(`${root}/`));
  });
}

function targetRelativeMemoryPath(systemRoot: string, memoryRoot: string, memoryRelativePath: string): string {
  const memoryRootRelative = relative(resolve(systemRoot), resolve(memoryRoot)).replaceAll("\\", "/");
  return memoryRootRelative && memoryRootRelative !== "."
    ? `${memoryRootRelative}/${memoryRelativePath}`
    : memoryRelativePath;
}

function pendingInboxEntries(row: MemorySystemRow, excludedRoots: readonly string[]): PendingInboxEntry[] {
  const inbox = memorySystemInboxPath(row);
  const inboxRelative = relative(resolve(row.system_root), resolve(inbox)).replaceAll("\\", "/");
  if (targetPathIsExcluded(inboxRelative, excludedRoots)) {
    return [];
  }
  const physicalInbox = resolveSafeExistingPath(
    row.system_root,
    inbox,
    "directory",
    "engram_pending_inbox_unsafe",
    "engram_pending_inbox_unreadable",
  );
  if (!physicalInbox) {
    return [];
  }
  let entries;
  try {
    entries = readdirSync(physicalInbox, { withFileTypes: true });
  } catch {
    throw new Error("engram_pending_inbox_unreadable");
  }
  return entries
    .filter(isPendingInboxChild)
    .map((entry) => {
      if (!entry.isFile()) {
        throw new Error(`engram_pending_inbox_entry_unsafe:${entry.name}`);
      }
      const safeEntry = resolveSafeExistingPath(
        row.system_root,
        join(inbox, entry.name),
        "file",
        `engram_pending_inbox_entry_unsafe:${entry.name}`,
        `engram_pending_inbox_entry_unreadable:${entry.name}`,
      );
      if (!safeEntry) {
        throw new Error(`engram_pending_inbox_entry_unreadable:${entry.name}`);
      }
      return snapshotPendingInboxEntry(safeEntry, entry.name);
    })
    .toSorted((left, right) => left.name.localeCompare(right.name));
}

/**
 * Deterministic, agent-free answer to "does this memory system need a sleep
 * pass right now?". That means: the first-sleep cleanup marker, a non-empty
 * inbox (curated work), or an organize-once zone (e.g. `user/`) holding files
 * not yet in its `.organized.json` manifest (a fresh drop). Sharded and
 * untouched zones never count. The scheduler uses this both to trigger runs
 * and to skip spawning the agent when there is genuinely nothing to do.
 */
export function memorySystemPendingWork(row: MemorySystemRow, excludedRoots: readonly string[] = []): PendingWork {
  readMemorySystemSleepContract(row.system_root, "READ.md");
  const writeContract = readMemorySystemSleepContract(row.system_root, "WRITE.md");
  const cleanupDue = writeContractRequiresEngramCleanup(writeContract);
  const settings = readSettingsForSleep(row.system_root);
  const inbox = memorySystemInboxPath(row);
  const inboxEntries = pendingInboxEntries(row, excludedRoots);
  const inboxFiles = inboxEntries.length;
  const memRoot = dirname(inbox);
  const organizeOnce: ZonePendingWork[] = [];
  for (const z of resolveZones(settings)) {
    const policy = z.mount ? "untouched" : z.policy;
    if (policy !== "organize-once") {
      continue;
    }
    const zonePath = normalizeZonePath(z.path);
    if (!zonePath) {
      throw new Error("engram_pending_zone_path_invalid");
    }
    const targetZonePath = targetRelativeMemoryPath(row.system_root, memRoot, zonePath);
    if (targetPathIsExcluded(targetZonePath, excludedRoots)) {
      continue;
    }
    const present = listZoneFilesRel(
      row.system_root,
      memRoot,
      zonePath,
      (file) =>
        zoneForPath(settings, file)?.path === zonePath &&
        !targetPathIsExcluded(targetRelativeMemoryPath(row.system_root, memRoot, file), excludedRoots),
    );
    if (present.length === 0) {
      continue;
    }
    const manifest = readOrganizedManifest(row.system_root, memRoot, zonePath);
    const newFiles = present.filter((f) => !manifest.has(f));
    if (newFiles.length > 0) {
      organizeOnce.push({ zone: zonePath, newFiles });
    }
  }
  return {
    inboxFiles,
    inboxEntries,
    organizeOnce,
    cleanupDue,
    hasWork: inboxFiles > 0 || organizeOnce.length > 0 || cleanupDue,
  };
}

/** Stable keys used to prove whether a sleep pass actually consumed work. */
export function pendingWorkSnapshot(pending: PendingWork): string[] {
  return [
    ...pending.inboxEntries.map((entry) => `inbox:${entry.name}`),
    ...pending.organizeOnce.flatMap((zone) => zone.newFiles.map((name) => `zone:${zone.zone}:${name}`)),
    ...(pending.cleanupDue ? [MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY] : []),
  ].toSorted();
}

/** The agent that owns each registered agent workspace. One query per sweep;
 *  the primary walk needs an owner for every workspace it visits, and this is
 *  the same authority `getAgentWorkspacePathSync` and the primary-metadata
 *  backfill read. A path claimed by two agent rows is ambiguous, so it gets no
 *  owner and no primary walk. */
function agentWorkspaceRows(): Array<{ agentId: string; localPath: string }> {
  try {
    return getDb()
      .prepare(
        `SELECT agentId, localPath FROM workspaces
          WHERE kind = 'agent' AND agentId IS NOT NULL AND agentId != ''
            AND localPath IS NOT NULL AND localPath != ''`,
      )
      .all() as Array<{ agentId: string; localPath: string }>;
  } catch {
    return [];
  }
}

function agentOwningWorkspace(rows: Array<{ agentId: string; localPath: string }>, wsPath: string): string | null {
  const owners = [...new Set(rows.filter((row) => sameFsPath(row.localPath, wsPath)).map((row) => row.agentId))];
  return owners.length === 1 ? owners[0] : null;
}

/** The slug a discovered primary is registered under: the house convention
 *  `<agent>-mem` (the one core provisioning uses), then a numbered sibling when
 *  a LIVE Space already holds it. A dead registered root falls through, the
 *  same self-healing rule the memories walk applies. */
function freePrimaryMemorySlug(ownerAgentId: string, systemRoot: string): string | null {
  for (const candidate of [`${ownerAgentId}-mem`, `${ownerAgentId}-mem-2`]) {
    if (!MEMORY_SYSTEM_SLUG_RE.test(candidate)) {
      continue;
    }
    const held = getMemorySystem(candidate);
    if (!held || sameFsPath(held.system_root, systemRoot) || !contractFilesPresent(held.system_root)) {
      return candidate;
    }
  }
  return null;
}

/**
 * Reconcile one agent workspace's primary home (`<agent-ws>/memory`) against
 * the registry. Adoption is deliberately narrow, because this sweep WRITES:
 * `registerMemorySystem` takes `space_kind` and `owner_agent_id` from the
 * folder's own settings.json, so adopting a folder whose identity says
 * anything else would register a shared Space at the primary home and report
 * it as a primary -- #702's outcome with a new cause. The same agreement is
 * what `memory_system_create` checks before it adopts (primary_root_foreign_settings).
 */
function scanAgentPrimaryHome(report: ScanReport, wsPath: string, ownerAgentId: string): void {
  const systemRoot = join(wsPath, "memory");
  if (!isDir(systemRoot) || !contractFilesPresent(systemRoot)) {
    return;
  }
  const rowAtRoot = findMemorySystemBySystemRoot(systemRoot);
  if (rowAtRoot) {
    return; // Already registered; the rescan's refresh pass owns it.
  }
  const skip = (reason: string) =>
    report.skipped_primaries.push({ path: systemRoot, owner_agent_id: ownerAgentId, reason });

  if (!existsSync(join(systemRoot, "system", "settings.json"))) {
    skip(
      `no system/settings.json, so nothing on disk says whose Space this is, and a sweep writes no files. ` +
        `Run memory_system_create with owner_agent "${ownerAgentId}" to adopt it.`,
    );
    return;
  }
  let identity: MemorySystemSettings;
  try {
    identity = readSettingsForSleep(systemRoot);
  } catch (e: any) {
    skip(`its system/settings.json could not be read (${e?.message ?? String(e)}), so its identity is unknown.`);
    return;
  }
  if (identity.space_kind !== "agent" || identity.owner_agent_id !== ownerAgentId) {
    skip(
      `its own system/settings.json says it is ${identity.space_kind}` +
        `${identity.owner_agent_id ? ` and belongs to ${identity.owner_agent_id}` : ""}, not ${ownerAgentId}'s primary. ` +
        `Registering it would file that identity, not a primary. Move or clear the folder, or repair its settings.`,
    );
    return;
  }
  const existingPrimary = getPrimaryAgentMemorySystem(ownerAgentId);
  if (existingPrimary) {
    if (sameFsPath(existingPrimary.system_root, systemRoot)) {
      return; // This folder, under another spelling of the same path.
    }
    // One agent, at most one primary — a partial unique index enforces it, so
    // without this the sweep would report an opaque SQL failure instead.
    skip(
      `${ownerAgentId} already holds primary Memory Space "${existingPrimary.slug}" at ${existingPrimary.system_root}; ` +
        `an agent has one primary. Resolve which of the two is the real one before adopting this folder.`,
    );
    return;
  }
  const slug = freePrimaryMemorySlug(ownerAgentId, systemRoot);
  if (!slug) {
    skip(
      `no free slug for ${ownerAgentId}'s primary ("${ownerAgentId}-mem" and "-mem-2" are live Memory Spaces elsewhere).`,
    );
    return;
  }
  try {
    registerMemorySystem({ slug, workspace_path: wsPath, system_root: systemRoot, is_legacy_engram: false });
    report.registered.push(slug);
    report.discovered.push(slug);
    report.registered_primaries.push({ slug, owner_agent_id: ownerAgentId, path: systemRoot });
  } catch (e: any) {
    report.errors.push({ path: systemRoot, reason: e?.message ?? String(e) });
  }
}

export function scanForMemorySystems(workspacePaths: string[]): ScanReport {
  const report: ScanReport = {
    registered: [],
    discovered: [],
    skipped_v1_engrams: [],
    skipped_duplicates: [],
    registered_primaries: [],
    skipped_primaries: [],
    errors: [],
  };
  const agentWorkspaces = agentWorkspaceRows();

  for (const wsPath of workspacePaths) {
    if (!isDir(wsPath)) {
      continue;
    }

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
            const candidates = base === "main" ? ["engram", "main-engram"] : [`${base}-engram`, `${base}-engram-2`];
            slug =
              candidates.find((c) => {
                const row = getMemorySystem(c);
                return !row || row.workspace_path === wsPath;
              }) ?? null;
          }
          if (!slug) {
            report.errors.push({
              path: systemRoot,
              reason: "no free engram slug (existing rows hold all candidates)",
            });
          } else {
            registerMemorySystem({
              slug,
              workspace_path: wsPath,
              system_root: systemRoot,
              is_legacy_engram: true,
            });
            report.registered.push(slug);
            if (!existingForRoot) {
              report.discovered.push(slug);
            }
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
          if (!entry.isDirectory()) {
            continue;
          }
          if (entry.name.startsWith(".")) {
            continue;
          }
          const systemRoot = join(memoriesParent, entry.name);
          if (!contractFilesPresent(systemRoot)) {
            continue;
          }
          // Slug-collision guard: when this slug is already registered at a
          // DIFFERENT root that still has its contract files, this dir is a
          // duplicate/orphaned copy (e.g. the abandoned first home left behind
          // by a re-create) — re-registering it would steal the slug and flip
          // the live system's root on every sweep. Skip and report. A dead
          // registered root (contract files gone) still falls through, so a
          // genuinely moved system keeps self-healing.
          const existingForSlug = getMemorySystem(entry.name);
          // The same directory under another spelling of the config home
          // (`~/.openclaw` against `~/.easy`, a persisted row against a
          // resolved workspace path) is the registered Space, not a copy of
          // it: refresh it under the row's own spelling so the row keeps its
          // spelling and its binding version. Compared raw, three Spaces on
          // mai read as "duplicate copies" on every sweep and were never
          // refreshed by the Memories page's Rescan (the #643 class).
          const sameSpaceOtherSpelling =
            !!existingForSlug &&
            existingForSlug.system_root !== systemRoot &&
            sameFsPath(existingForSlug.system_root, systemRoot);
          if (
            existingForSlug &&
            !sameSpaceOtherSpelling &&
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
              workspace_path: sameSpaceOtherSpelling ? existingForSlug.workspace_path : wsPath,
              system_root: sameSpaceOtherSpelling ? existingForSlug.system_root : systemRoot,
              is_legacy_engram: false,
            });
            report.registered.push(entry.name);
            if (!existingForSlug) {
              report.discovered.push(entry.name);
            }
          } catch (e: any) {
            report.errors.push({ path: systemRoot, reason: e?.message ?? String(e) });
          }
        }
      } catch (e: any) {
        report.errors.push({ path: memoriesParent, reason: e?.message ?? String(e) });
      }
    }

    // The agent primary at <workspace>/memory. Scoped to workspaces an agent
    // owns: a primary follows its owner, so a workspace nobody owns has no
    // primary home to sweep. That scoping is also why a DELETED agent's
    // leftover folder is not swept up — agent_delete drops the workspaces row
    // with the agent — and why forging the same id back makes it discoverable,
    // which is the case #704 is about.
    const ownerAgentId = agentOwningWorkspace(agentWorkspaces, wsPath);
    if (ownerAgentId) {
      try {
        scanAgentPrimaryHome(report, wsPath, ownerAgentId);
      } catch (e: any) {
        report.errors.push({ path: join(wsPath, "memory"), reason: e?.message ?? String(e) });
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
// rather than a raw path so the runtime can validate both halves before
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
        try {
          bytes += statSync(child).size;
        } catch {
          /* skip */
        }
      }
    }
  }
  return { files, bytes };
}

export function listTrashedMemorySystems(workspacePaths: string[]): TrashedMemorySystem[] {
  const out: TrashedMemorySystem[] = [];
  for (const wsPath of workspacePaths) {
    if (!isDir(wsPath)) {
      continue;
    }
    const trashRoot = join(wsPath, ".trash", "memory-systems");
    if (!isDir(trashRoot)) {
      continue;
    }
    let entries: Array<{ name: string; isDirectory: () => boolean }>;
    try {
      entries = readdirSync(trashRoot, { withFileTypes: true }) as unknown as typeof entries;
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }
      const dirPath = join(trashRoot, entry.name);
      const m = TRASH_DIR_NAME_RE.exec(entry.name);
      const slug = m?.groups?.slug ?? entry.name;
      const tsRaw = m?.groups?.ts ?? null;
      // Restore ISO by flipping last 4 dashes back into colons + dot:
      // "2026-05-19T20-49-12-001Z" -> "2026-05-19T20:49:12.001Z"
      let trashed_at: string | null = null;
      if (tsRaw) {
        const datePart = tsRaw.slice(0, 10); // YYYY-MM-DD
        const timePart = tsRaw.slice(11); // HH-MM-SS-mmmZ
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
    if (a.trashed_at && b.trashed_at) {
      return b.trashed_at.localeCompare(a.trashed_at);
    }
    if (a.trashed_at) {
      return -1;
    }
    if (b.trashed_at) {
      return 1;
    }
    return b.dir_name.localeCompare(a.dir_name);
  });
  return out;
}

/**
 * Backfill the robust Fold binding (project_id / endpoint_url / token_var)
 * on memory_systems rows that have only the old slug-based fold_project set.
 *
 * Reads the runtime-owned Fold source store for each unbound row's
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
  if (rows.length === 0) {
    return [];
  }

  const updated: string[] = [];
  for (const r of rows) {
    const source = getFoldSource(`fold:${r.fold_project}`);
    if (!source) {
      continue;
    }
    const cfg = source.config as { projectId?: string; url?: string; tokenVar?: string };
    if (!cfg.projectId) {
      continue;
    }
    db.prepare(
      "UPDATE memory_systems SET fold_project_id = ?, fold_endpoint_url = ?, fold_token_var = ?, updated_at = ? WHERE slug = ?",
    ).run(...sqlParams(cfg.projectId, cfg.url ?? null, cfg.tokenVar ?? null, new Date().toISOString(), r.slug));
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
  if (!workspacePath || !dirName) {
    throw new Error("workspace_path and dir_name are required");
  }
  if (dirName.includes("/") || dirName.includes("\\") || dirName === ".." || dirName === ".") {
    throw new Error(`invalid dir_name: ${dirName}`);
  }
  if (!isDir(workspacePath)) {
    throw new Error(`workspace not found: ${workspacePath}`);
  }
  const target = join(workspacePath, ".trash", "memory-systems", dirName);
  if (!isDir(target)) {
    throw new Error(`trashed entry not found: ${target}`);
  }
  return target;
}
