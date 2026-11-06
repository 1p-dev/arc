/**
 * SkillCatalog -- one in-memory catalog of every skill body and note home the
 * runtime can see, across all registered sources, with per-source signatures,
 * a persisted snapshot for instant warm boot, and pure-lookup resolution.
 *
 * Invariants (private-repo/1p/plans/skills-resolution-rearchitecture/PLAN.md):
 *  - consumers read this catalog; no directory traversal on the turn path
 *  - signature sweeps are authoritative; events/watchers only reduce latency
 *  - sources are dependency-injected root dirs resolved by the caller through
 *    the central path helpers, so this module stays leaf-light and testable
 */

import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { overrideChain, pickWinner } from "./precedence.js";
import { computeSourceSignature, scanSourceRoot } from "./scan.js";
import type { CatalogEntry, CatalogSnapshotFile, NoteHome, ResolveContext, SourceId, SourceScan } from "./types.js";

interface SourceState extends SourceId {
  signature: string;
  entries: CatalogEntry[];
  noteHomes: Map<string, NoteHome>;
}

export interface SkillCatalogOptions {
  /** Absolute snapshot file path (state dir); omit to disable persistence. */
  snapshotPath?: string;
  /**
   * Called after any source actually changes (feed the invalidation epoch),
   * with the sources that changed, so the caller can scope what it
   * invalidates: a workspace's own `skills/` feeds nothing shared (#843).
   */
  onChange?: (changed: readonly SourceId[]) => void;
}

export class SkillCatalog {
  private sources = new Map<string, SourceState>();
  private byName = new Map<string, CatalogEntry[]>();
  private readonly opts: SkillCatalogOptions;

  constructor(opts: SkillCatalogOptions = {}) {
    this.opts = opts;
  }

  /** Register a source root. Idempotent per key; does not scan. */
  registerSource(id: SourceId): void {
    if (!this.sources.has(id.key)) {
      this.sources.set(id.key, { ...id, signature: "", entries: [], noteHomes: new Map() });
    }
  }

  removeSource(key: string): void {
    const removed = this.sources.get(key);
    if (removed && this.sources.delete(key)) {
      this.reindex();
      this.opts.onChange?.([sourceIdOf(removed)]);
    }
  }

  listSources(): SourceId[] {
    return [...this.sources.values()].map(({ key, ref, rootDir }) => ({ key, ref, rootDir }));
  }

  /** Scan one registered source now. Returns true when its content changed. */
  async refreshSource(key: string): Promise<boolean> {
    const state = this.sources.get(key);
    if (!state) return false;
    const scan = await scanSourceRoot(state.rootDir, state.ref);
    if (scan.signature === state.signature) return false;
    this.applyScan(state, scan);
    this.reindex();
    this.opts.onChange?.([sourceIdOf(state)]);
    return true;
  }

  /** Scan every registered source (initial build). */
  async buildAll(): Promise<void> {
    const changed: SourceId[] = [];
    for (const state of this.sources.values()) {
      const scan = await scanSourceRoot(state.rootDir, state.ref);
      if (scan.signature !== state.signature) {
        this.applyScan(state, scan);
        changed.push(sourceIdOf(state));
      }
    }
    this.reindex();
    if (changed.length > 0) this.opts.onChange?.(changed);
  }

  /**
   * The authoritative sweep: cheap signature per source, rescan only changed
   * ones. Returns the keys that changed.
   */
  async sweep(): Promise<string[]> {
    const changed: SourceId[] = [];
    for (const state of this.sources.values()) {
      const sig = await computeSourceSignature(state.rootDir);
      if (sig === state.signature) continue;
      const scan = await scanSourceRoot(state.rootDir, state.ref);
      this.applyScan(state, scan);
      changed.push(sourceIdOf(state));
    }
    if (changed.length > 0) {
      this.reindex();
      this.opts.onChange?.(changed);
      await this.saveSnapshot();
    }
    return changed.map((source) => source.key);
  }

  // ── Lookups (the turn path: pure map reads) ────────────────────────────────

  /** Every body carrying this name, unfiltered. */
  entriesFor(name: string): CatalogEntry[] {
    return this.byName.get(name) ?? [];
  }

  /** The winning body for this context, or null. No I/O. */
  resolve(name: string, ctx: ResolveContext = {}): CatalogEntry | null {
    return pickWinner(this.entriesFor(name), ctx);
  }

  /** Applicable bodies strongest-first (the override chain). No I/O. */
  chain(name: string, ctx: ResolveContext = {}): CatalogEntry[] {
    return overrideChain(this.entriesFor(name), ctx);
  }

  /** All entries (for search-index builds and parity diffs). */
  allEntries(): CatalogEntry[] {
    const out: CatalogEntry[] = [];
    for (const list of this.byName.values()) out.push(...list);
    return out;
  }

  /**
   * Note homes for a skill in resolution order: project bundle notes are
   * exclusive while a project body wins (two-home contract, skill-notes.ts);
   * otherwise the agent's workspace home then the shared custom home.
   */
  noteHomesFor(name: string, ctx: ResolveContext = {}): NoteHome[] {
    const winner = this.resolve(name, ctx);
    if (winner && winner.source.kind === "project") {
      const projectKeyPrefix = `project:${winner.source.projectId}:`;
      const homes: NoteHome[] = [];
      for (const state of this.sources.values()) {
        if (!state.key.startsWith(projectKeyPrefix)) continue;
        const home = state.noteHomes.get(name);
        if (home) homes.push(home);
      }
      return homes;
    }
    const homes: NoteHome[] = [];
    if (ctx.agentId) {
      const ws = this.sources.get(`workspace:${ctx.agentId}`);
      const home = ws?.noteHomes.get(name);
      if (home) homes.push(home);
    }
    const custom = this.sources.get("custom");
    const shared = custom?.noteHomes.get(name);
    if (shared) homes.push(shared);
    return homes;
  }

  // ── Snapshot persistence ───────────────────────────────────────────────────

  async saveSnapshot(): Promise<void> {
    const p = this.opts.snapshotPath;
    if (!p) return;
    const file: CatalogSnapshotFile = { version: 1, savedAtMs: Date.now(), sources: {} };
    for (const s of this.sources.values()) {
      file.sources[s.key] = {
        rootDir: s.rootDir,
        ref: s.ref,
        signature: s.signature,
        entries: s.entries,
        noteHomes: Object.fromEntries(s.noteHomes),
      };
    }
    await fsp.mkdir(path.dirname(p), { recursive: true });
    const tmp = `${p}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(file));
    await fsp.rename(tmp, p);
  }

  /**
   * Warm boot: load the snapshot, validate each registered source's signature
   * against the live listing, rescan only invalidated sources. Unregistered
   * snapshot sources are ignored; unsnapshotted registered sources scan fresh.
   */
  async loadSnapshotAndValidate(): Promise<{ reused: string[]; rescanned: string[] }> {
    const reused: string[] = [];
    const rescanned: SourceId[] = [];
    let snap: CatalogSnapshotFile | null = null;
    if (this.opts.snapshotPath) {
      try {
        const raw = await fsp.readFile(this.opts.snapshotPath, "utf8");
        const parsed = JSON.parse(raw) as CatalogSnapshotFile;
        if (parsed && parsed.version === 1 && parsed.sources) snap = parsed;
      } catch {
        snap = null; // fail-open: absent or corrupt snapshot means full build
      }
    }
    for (const state of this.sources.values()) {
      const stored = snap?.sources[state.key];
      const liveSig = await computeSourceSignature(state.rootDir);
      if (stored && stored.rootDir === state.rootDir && stored.signature === liveSig) {
        state.signature = stored.signature;
        state.entries = stored.entries;
        state.noteHomes = new Map(Object.entries(stored.noteHomes));
        reused.push(state.key);
      } else {
        const scan = await scanSourceRoot(state.rootDir, state.ref);
        this.applyScan(state, scan);
        rescanned.push(sourceIdOf(state));
      }
    }
    this.reindex();
    if (rescanned.length > 0) {
      this.opts.onChange?.(rescanned);
      await this.saveSnapshot();
    }
    return { reused, rescanned: rescanned.map((source) => source.key) };
  }

  // ── Internals ──────────────────────────────────────────────────────────────

  private applyScan(state: SourceState, scan: SourceScan): void {
    state.signature = scan.signature;
    state.entries = scan.entries;
    state.noteHomes = scan.noteHomes;
  }

  private reindex(): void {
    this.byName = new Map();
    for (const state of this.sources.values()) {
      for (const entry of state.entries) {
        const list = this.byName.get(entry.name);
        if (list) list.push(entry);
        else this.byName.set(entry.name, [entry]);
      }
    }
  }
}

/** The identity of a source, without its scan state. */
function sourceIdOf(state: SourceId): SourceId {
  return { key: state.key, ref: state.ref, rootDir: state.rootDir };
}

/** Canonical source keys, so callers and lookups agree. */
export function sourceKey(ref: {
  kind: string;
  role?: string;
  agentId?: string;
  projectId?: string;
  library?: string;
}): string {
  switch (ref.kind) {
    case "role":
      return `role:${ref.role}`;
    case "workspace":
      return `workspace:${ref.agentId}`;
    case "project":
      return `project:${ref.projectId}:${ref.library}`;
    default:
      return ref.kind;
  }
}
