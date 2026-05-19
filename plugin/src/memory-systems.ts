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
import { join, basename, dirname } from "path";
import { getDb, sqlParams } from "./db.js";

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
}

export interface MemorySystemSettings {
  sleep: {
    threshold_files: number;
    threshold_minutes: number;
    enabled: boolean;
  };
}

export const DEFAULT_SETTINGS: MemorySystemSettings = {
  sleep: { threshold_files: 10, threshold_minutes: 60, enabled: true },
};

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
// ---------------------------------------------------------------------------

const CONTRACT_FILES = ["README.md", "READ.md", "WRITE.md", "access.json"] as const;

export function contractFilesPresent(systemRoot: string): boolean {
  return CONTRACT_FILES.every((f) => existsSync(join(systemRoot, f)));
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

/** List concept-category subdirectories at <system_root>/concepts/ (engram v1)
 *  or <system_root>/memory/concepts/ (two-zone). Hidden / dot folders skipped. */
export function listCategoryDirs(systemRoot: string): string[] {
  const conceptsPath = isDir(join(systemRoot, "memory", "concepts"))
    ? join(systemRoot, "memory", "concepts")
    : join(systemRoot, "concepts");
  if (!isDir(conceptsPath)) return [];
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
  const accessRaw = readFileOrNull(join(systemRoot, "access.json"));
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

// ---------------------------------------------------------------------------
// Registry CRUD
// ---------------------------------------------------------------------------

function rowFromDb(row: any): MemorySystemRow {
  return {
    slug: String(row.slug),
    workspace_path: String(row.workspace_path),
    system_root: String(row.system_root),
    audience: row.audience === "public" ? "public" : "internal",
    purpose: row.purpose ?? null,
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

export function getMemorySystem(slug: string): MemorySystemRow | null {
  const db = getDb();
  const row = db.prepare("SELECT * FROM memory_systems WHERE slug = ?").get(...sqlParams(slug));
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
  const {
    slug,
    workspace_path,
    system_root,
    fold_project = null,
    fold_project_id = null,
    fold_endpoint_url = null,
    fold_token_var = null,
    is_legacy_engram = false,
  } = input;
  if (!slug) throw new Error("slug is required");
  if (!system_root) throw new Error("system_root is required");
  if (!contractFilesPresent(system_root)) {
    throw new Error(`contract files missing at ${system_root} (need README.md, READ.md, WRITE.md, access.json)`);
  }
  const files = readContractFiles(system_root);
  if (!files.access) throw new Error(`access.json invalid at ${system_root}: ${files.accessError ?? "unknown"}`);

  const now = new Date().toISOString();
  const purpose = purposeFromReadme(files.readme_md);
  const categories = listCategoryDirs(system_root);
  const db = getDb();
  const existing = db.prepare("SELECT created_at FROM memory_systems WHERE slug = ?").get(...sqlParams(slug)) as any;
  const created_at = existing?.created_at ?? now;

  db.prepare(`
    INSERT INTO memory_systems
      (slug, workspace_path, system_root, audience, purpose, categories,
       access_json, fold_project, fold_project_id, fold_endpoint_url, fold_token_var,
       is_legacy_engram, created_at, updated_at, last_indexed)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(slug) DO UPDATE SET
      workspace_path = excluded.workspace_path,
      system_root = excluded.system_root,
      audience = excluded.audience,
      purpose = excluded.purpose,
      categories = excluded.categories,
      access_json = excluded.access_json,
      fold_project = excluded.fold_project,
      fold_project_id = excluded.fold_project_id,
      fold_endpoint_url = excluded.fold_endpoint_url,
      fold_token_var = excluded.fold_token_var,
      is_legacy_engram = excluded.is_legacy_engram,
      updated_at = excluded.updated_at,
      last_indexed = excluded.last_indexed
  `).run(...sqlParams(
    slug,
    workspace_path,
    system_root,
    files.access.audience,
    purpose,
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
  ));

  return getMemorySystem(slug)!;
}

/** Delete a row. Filesystem is untouched. */
export function deleteMemorySystem(slug: string): boolean {
  const db = getDb();
  const res = db.prepare("DELETE FROM memory_systems WHERE slug = ?").run(...sqlParams(slug));
  return (res.changes ?? 0) > 0;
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

  const accessPath = join(row.system_root, "access.json");
  writeFileSync(accessPath, JSON.stringify(validated.value, null, 2) + "\n", "utf8");

  // Append changelog entry. For two-zone systems the changelog lives under system/;
  // for legacy engram we just drop it next to the contract files.
  const systemDir = isDir(join(row.system_root, "system"))
    ? join(row.system_root, "system")
    : row.system_root;
  if (!existsSync(systemDir)) mkdirSync(systemDir, { recursive: true });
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

// ---------------------------------------------------------------------------
// Engram upgrade — runs the v0.2.2 contract-file generation inline.
// Called by the UI button and (eventually) the main-update v0.2.2 path.
// ---------------------------------------------------------------------------

const DEFAULT_INTERNAL_ACCESS: AccessJson = {
  audience: "internal",
  owners: ["main"],
  agents: {
    "*":    { r: true, w: true, s: true },
    "main": { r: true, w: true, s: true },
  },
};

function categoriesBulletList(cats: string[]): string {
  if (cats.length === 0) return "  - (none — concepts/ is empty or absent)";
  return cats.map((c) => `  - \`${c}/\` — facts about ${c.replace(/-/g, " ")}`).join("\n");
}

export interface UpgradeEngramInput {
  workspace_path: string;
  engram_root: string;
  fold_project?: string | null;
}

export interface UpgradeEngramResult {
  slug: string;
  generated: string[];  // contract files actually written this pass
  skipped: string[];    // contract files already present
  row: MemorySystemRow;
}

export function upgradeEngramInline(input: UpgradeEngramInput): UpgradeEngramResult {
  const { workspace_path, engram_root, fold_project = null } = input;
  if (!existsSync(engram_root)) throw new Error(`engram root does not exist: ${engram_root}`);

  const generated: string[] = [];
  const skipped: string[] = [];
  const categories = listCategoryDirs(engram_root);
  const cats = categoriesBulletList(categories);
  const foldSlug = fold_project ?? "(workspace Fold project)";

  // README.md
  const readmePath = join(engram_root, "README.md");
  if (existsSync(readmePath)) skipped.push("README.md");
  else {
    writeFileSync(readmePath, ENGRAM_README, "utf8");
    generated.push("README.md");
  }

  // READ.md
  const readPath = join(engram_root, "READ.md");
  if (existsSync(readPath)) skipped.push("READ.md");
  else {
    writeFileSync(readPath, renderTemplate(ENGRAM_READ, { "fold-project-slug": foldSlug, categories: cats }), "utf8");
    generated.push("READ.md");
  }

  // WRITE.md
  const writePath = join(engram_root, "WRITE.md");
  if (existsSync(writePath)) skipped.push("WRITE.md");
  else {
    writeFileSync(writePath, renderTemplate(ENGRAM_WRITE, { "fold-project-slug": foldSlug, categories: cats }), "utf8");
    generated.push("WRITE.md");
  }

  // access.json
  const accessPath = join(engram_root, "access.json");
  if (existsSync(accessPath)) skipped.push("access.json");
  else {
    writeFileSync(accessPath, JSON.stringify(DEFAULT_INTERNAL_ACCESS, null, 2) + "\n", "utf8");
    generated.push("access.json");
  }

  const row = registerMemorySystem({
    slug: "engram",
    workspace_path,
    system_root: engram_root,
    fold_project,
    is_legacy_engram: true,
  });

  return { slug: "engram", generated, skipped, row };
}

function renderTemplate(tmpl: string, vars: Record<string, string>): string {
  return tmpl.replace(/<([a-zA-Z0-9_-]+)>/g, (m, key) => (vars[key] !== undefined ? vars[key] : m));
}

const ENGRAM_README = `# Engram (Operator Memory)

The operator's private memory for this workspace. Inbox-driven; promoted into concepts and events.

- Audience: internal
- Owners: main
- Lifecycle: persistent

See \`READ.md\` to query, \`WRITE.md\` to add, \`access.json\` for ACLs.
`;

const ENGRAM_READ = `# Read engram

Engram is the workspace's internal memory. Search it via \`context_search\` (or directly via \`memory_search\` on Fold project \`<fold-project-slug>\` if you have read access).

## Structure

- \`memory.md\` — tiered priming file (Core, Conscious, Subconscious, Short-term, Archive). Read on demand.
- \`concepts/\` — structured notes, one entity per file. Categories:
<categories>
- \`inbox/\` — new entries pending promotion.
- \`events/YYYY/MM/\` — dated session digests and decisions.

## Cross-links

Concepts reference each other with \`[[name]]\` linking by file slug. Broken links are tolerated; the promote pass cleans them.

## Style

Operator-facing where possible — prose over jargon. Concept files keep frontmatter (\`created:\` / \`updated:\` dates) and stay under ~100 lines; split when they grow.
`;

const ENGRAM_WRITE = `# Write to engram

Engram is internal (operator-only). No public-write warning applies. Direct writes are allowed; the typical path is \`save_memory({ content: "..." })\` which the router lands in the right place.

## Write protocol

**Inbox-first.** Drop dated entries into \`inbox/<YYYY-MM-DD>-<slug>.md\`. \`save_memory\` does this when content does not clearly belong to an existing concept. A periodic promote pass sorts inbox into \`concepts/\` and \`events/\`.

Direct concept edits are allowed when the content clearly belongs.

## Categories

<categories>

## Naming

- Kebab-case slugs, lowercase, \`.md\` extension
- One entity per file (people, projects, tools) — not grouped lists
- Concepts under ~100 lines; split when they grow

## Filing decision rules

1. Existing concept file matches? Append or rewrite there.
2. New entity in a known category? New file in that category folder.
3. Cross-cutting or unclear? Drop into \`inbox/\` and let promotion decide.
4. Time-stamped event? \`events/YYYY/MM/<date>-<topic>.md\`.

## Folder hygiene

No folder should grow past ~100 entries. Shard by date for time-stamped material, by first letter for name-keyed entries, by topic for libraries. The promote pass enforces this.

## Cross-links

Use \`[[name]]\` linking by file slug. Broken links tolerated.

## Deduplication

Before creating a new concept, search Fold project \`<fold-project-slug>\` for near-duplicates. Merge if found; cite source in the merged file's history.
`;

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
  errors: { path: string; reason: string }[];
}

// ---------------------------------------------------------------------------
// Settings (per-system, on-disk at system/settings.json)
// ---------------------------------------------------------------------------

function settingsPath(systemRoot: string): string {
  return join(systemRoot, "system", "settings.json");
}

export function readSettings(systemRoot: string): MemorySystemSettings {
  const p = settingsPath(systemRoot);
  if (!existsSync(p)) return DEFAULT_SETTINGS;
  try {
    const raw = readFileSync(p, "utf8");
    const parsed = JSON.parse(raw);
    return {
      sleep: {
        threshold_files: typeof parsed?.sleep?.threshold_files === "number" ? parsed.sleep.threshold_files : DEFAULT_SETTINGS.sleep.threshold_files,
        threshold_minutes: typeof parsed?.sleep?.threshold_minutes === "number" ? parsed.sleep.threshold_minutes : DEFAULT_SETTINGS.sleep.threshold_minutes,
        enabled: typeof parsed?.sleep?.enabled === "boolean" ? parsed.sleep.enabled : DEFAULT_SETTINGS.sleep.enabled,
      },
    };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

export function writeSettings(systemRoot: string, settings: MemorySystemSettings): void {
  const dir = join(systemRoot, "system");
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  writeFileSync(settingsPath(systemRoot), JSON.stringify(settings, null, 2) + "\n", "utf8");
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
       SET threshold_files = ?, threshold_minutes = ?, sleep_enabled = ?
     WHERE slug = ?
  `).run(...sqlParams(
    s.sleep.threshold_files,
    s.sleep.threshold_minutes,
    s.sleep.enabled ? 1 : 0,
    slug,
  ));
}

// ---------------------------------------------------------------------------
// Inbox + sleep helpers
// ---------------------------------------------------------------------------

/** Return the inbox path for a memory system. Legacy engram keeps its
 *  inbox at `<root>/inbox/`; new two-zone systems keep theirs at
 *  `<root>/inbox/` too — root-level, OUTSIDE the Fold-indexed `memory/`
 *  zone so pending entries don't pollute consumer searches. */
export function inboxPath(systemRoot: string): string {
  return join(systemRoot, "inbox");
}

export function countInboxFiles(systemRoot: string): number {
  const p = inboxPath(systemRoot);
  if (!isDir(p)) return 0;
  try {
    return readdirSync(p).filter((f) => !f.startsWith(".") && f.endsWith(".md")).length;
  } catch {
    return 0;
  }
}

/** Bump last_sleep_at + (optionally) append a summary to system/sleep-log.md.
 *  Called by the engram agent via memory_system_sleep_complete when it's
 *  finished a sleep run. There's no lock to release — the scheduler tracks
 *  "one at a time" in memory (see memory-systems-sleep.ts). */
export function releaseSleep(slug: string, summary?: Record<string, unknown>): void {
  const db = getDb();
  const now = new Date().toISOString();
  db.prepare(`UPDATE memory_systems SET last_sleep_at = ? WHERE slug = ?`)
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
  reason: "files" | "minutes";
  inbox_files: number;
  minutes_since_last_sleep: number | null;
}

/** Find systems that should sleep next. Lowest-of-two-thresholds wins. */
export function findSleepCandidates(): SleepCandidate[] {
  const rows = listMemorySystems().filter((r) => r.sleep_enabled);
  const now = Date.now();
  const out: SleepCandidate[] = [];
  for (const row of rows) {
    const files = countInboxFiles(row.system_root);
    const sinceLastMs = row.last_sleep_at ? now - new Date(row.last_sleep_at).getTime() : null;
    const sinceLastMin = sinceLastMs === null ? null : Math.floor(sinceLastMs / 60000);
    const filesFires = files >= row.threshold_files && files > 0;
    const minutesFires = sinceLastMin !== null && sinceLastMin >= row.threshold_minutes && files > 0;
    if (filesFires || minutesFires) {
      out.push({
        slug: row.slug,
        reason: filesFires ? "files" : "minutes",
        inbox_files: files,
        minutes_since_last_sleep: sinceLastMin,
      });
    }
  }
  // Order so file-pressure systems run before time-pressure ones; ties
  // broken by inbox size (largest first).
  out.sort((a, b) => {
    if (a.reason !== b.reason) return a.reason === "files" ? -1 : 1;
    return b.inbox_files - a.inbox_files;
  });
  return out;
}

export function scanForMemorySystems(workspacePaths: string[]): ScanReport {
  const report: ScanReport = { registered: [], skipped_v1_engrams: [], errors: [] };

  for (const wsPath of workspacePaths) {
    if (!isDir(wsPath)) continue;

    // Engram
    const engramRoot = findEngramRoot(wsPath);
    if (engramRoot) {
      if (contractFilesPresent(engramRoot)) {
        try {
          registerMemorySystem({
            slug: "engram",
            workspace_path: wsPath,
            system_root: engramRoot,
            is_legacy_engram: true,
          });
          report.registered.push("engram");
        } catch (e: any) {
          report.errors.push({ path: engramRoot, reason: e?.message ?? String(e) });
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
 * Reads context_sources for each unbound row's fold_project slug; if a
 * matching `fold:<slug>` source exists with config.projectId, copies the
 * UUID + url + tokenVar over. Runs once at boot (idempotent — a second
 * pass with the same DB state is a no-op).
 *
 * Returns the slugs that were updated. Silent on rows where context_sources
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
    const source = db
      .prepare("SELECT config FROM context_sources WHERE id = ?")
      .get(...sqlParams(`fold:${r.fold_project}`)) as { config: string } | undefined;
    if (!source) continue;
    let cfg: { projectId?: string; url?: string; tokenVar?: string } = {};
    try { cfg = JSON.parse(source.config); } catch { continue; }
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
