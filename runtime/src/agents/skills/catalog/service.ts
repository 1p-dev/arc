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
import { relativeWithin } from "../../../canon/paths.js";
import { runTasksWithConcurrency } from "../../../utils/run-with-concurrency.js";
import { mayDeclareLinks, readSkillLinksFromFrontmatter } from "../pairings/links.js";
import { overrideChain, pickWinner } from "./precedence.js";
import {
  computeSourceSignature,
  isSourceUnreadableError,
  sameRootDirStamp,
  scanSourceRoot,
  statSourceRoot,
  type RootDirStamp,
} from "./scan.js";
import type { CatalogEntry, CatalogSnapshotFile, NoteHome, ResolveContext, SourceId, SourceScan } from "./types.js";

function formatError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Sources validated at once on a warm boot. Their filesystem calls are bounded
 * together by scan.ts's SCAN_MAX_FS_IN_FLIGHT, so this only keeps the number of
 * half-built sources small; it is not the handle cap.
 */
const VALIDATE_SOURCE_CONCURRENCY = 16;

/** Slow safety reconcile for unwatched in-place edits during dirty-only sweeps. */
const DEFAULT_DIRTY_SWEEP_RECONCILE_MS = 60 * 60 * 1000;

interface SourceState extends SourceId {
  signature: string;
  entries: CatalogEntry[];
  noteHomes: Map<string, NoteHome>;
  rootStamp: RootDirStamp | null;
  dirty: boolean;
  lastFullCheckAtMs: number;
  /** Its root exists but could not be read on the last check; warned once until it reads again. */
  unreadable: boolean;
}

export interface SweepOptions {
  /**
   * When true (used by the periodic maintenance sweep), only compute full
   * child-file signatures for sources marked dirty by a watcher, sources whose
   * `rootDir` stat moved/appeared/disappeared, or sources past the safety
   * reconcile interval. Absent roots still take a single `stat` and zero
   * `readdir`s. Omitted/false stays fully authoritative for direct callers.
   */
  dirtyOnly?: boolean;
  /** Interval before a clean existing root gets a full signature check in dirtyOnly mode. */
  fullReconcileIntervalMs?: number;
  /** Clock override for tests. */
  nowMs?: number;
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
  /**
   * Tool name -> the bodies that declare themselves its guide
   * (`metadata.player-one.guides`, pairings/links.ts). Built with `byName`,
   * so it changes only when a source does; it holds the entries themselves,
   * never a copy of a skill's text.
   */
  private guidesByTool = new Map<string, CatalogEntry[]>();
  private readonly opts: SkillCatalogOptions;

  constructor(opts: SkillCatalogOptions = {}) {
    this.opts = opts;
  }

  /** Register a source root. Idempotent per key; does not scan. */
  registerSource(id: SourceId): void {
    if (!this.sources.has(id.key)) {
      this.sources.set(id.key, {
        ...id,
        signature: "",
        entries: [],
        noteHomes: new Map(),
        rootStamp: null,
        dirty: true,
        lastFullCheckAtMs: 0,
        unreadable: false,
      });
    }
  }

  /** Mark one source dirty so the next dirty-only sweep checks its signature. */
  markDirty(key: string): void {
    const state = this.sources.get(key);
    if (state) {
      state.dirty = true;
    }
  }

  /** Mark every source whose rootDir contains (or equals) `changedPath`. */
  markDirtyByPath(changedPath: string): boolean {
    const resolved = path.resolve(changedPath);
    let matched = false;
    for (const state of this.sources.values()) {
      const rel = relativeWithin(state.rootDir, resolved);
      if (rel !== null) {
        state.dirty = true;
        matched = true;
      }
    }
    return matched;
  }

  /** Mark a workspace's skill source dirty. */
  markWorkspaceDirty(workspaceDir: string): void {
    const resolvedWorkspace = path.resolve(workspaceDir);
    const expectedRoot = path.join(resolvedWorkspace, "skills");
    let matched = false;
    for (const state of this.sources.values()) {
      if (state.ref.kind === "workspace" && path.resolve(state.rootDir) === expectedRoot) {
        state.dirty = true;
        matched = true;
      }
    }
    if (!matched) {
      this.markDirty(`workspace:${path.basename(resolvedWorkspace)}`);
    }
  }

  /** Mark both libraries of a project dirty. */
  markProjectDirty(projectId: string): void {
    this.markDirty(`project:${projectId}:skills`);
    this.markDirty(`project:${projectId}:skill-data`);
  }

  /** Mark every registered source dirty (global/unscoped change event). */
  markAllDirty(): void {
    for (const state of this.sources.values()) {
      state.dirty = true;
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
    if (!state) {
      return false;
    }
    const liveRoot = await statSourceRoot(state.rootDir);
    let scan: SourceScan;
    try {
      scan = await scanSourceRoot(state.rootDir, state.ref);
    } catch (err) {
      // Called on a lookup's path: an unreadable root costs that lookup
      // nothing new, and the sweep retries it.
      if (isSourceUnreadableError(err)) {
        this.markUnreadable(state, err);
        return false;
      }
      throw err;
    }
    const sameSignature = scan.signature === state.signature;
    this.markChecked(state, liveRoot, Date.now(), scan.incomplete === true && !sameSignature);
    if (sameSignature) {
      return false;
    }
    this.applyScan(state, scan);
    this.reindex();
    this.opts.onChange?.([sourceIdOf(state)]);
    return true;
  }

  /** Scan every registered source (initial build). */
  async buildAll(): Promise<void> {
    const changed: SourceId[] = [];
    const nowMs = Date.now();
    for (const state of this.sources.values()) {
      const liveRoot = await statSourceRoot(state.rootDir);
      let scan: SourceScan;
      try {
        scan = await scanSourceRoot(state.rootDir, state.ref);
      } catch (err) {
        if (isSourceUnreadableError(err)) {
          this.markUnreadable(state, err);
          continue;
        }
        throw err;
      }
      const changedSource = scan.signature !== state.signature;
      this.markChecked(state, liveRoot, nowMs, scan.incomplete === true && changedSource);
      if (changedSource) {
        this.applyScan(state, scan);
        changed.push(sourceIdOf(state));
      }
    }
    this.reindex();
    if (changed.length > 0) {
      this.opts.onChange?.(changed);
    }
  }

  /**
   * The authoritative sweep: cheap signature per source, rescan only changed
   * ones. With `dirtyOnly: true` (the periodic scheduler), clean sources whose
   * `rootDir` stat has not moved skip child-file signature walks until a
   * watcher marks them dirty, their root mtime moves, or the safety reconcile
   * interval elapses. Returns the keys that changed.
   */
  async sweep(options?: SweepOptions): Promise<string[]> {
    const dirtyOnly = options?.dirtyOnly === true;
    const reconcileIntervalMs = options?.fullReconcileIntervalMs ?? DEFAULT_DIRTY_SWEEP_RECONCILE_MS;
    const nowMs = options?.nowMs ?? Date.now();
    const changed: SourceId[] = [];
    for (const state of this.sources.values()) {
      const liveRoot = await statSourceRoot(state.rootDir);
      if (!state.dirty && !liveRoot.exists && state.rootStamp && !state.rootStamp.exists && state.signature !== "") {
        // Still absent: 1 stat, 0 readdirs.
        state.dirty = false;
        state.lastFullCheckAtMs = nowMs;
        continue;
      }
      if (dirtyOnly) {
        const rootMoved = !sameRootDirStamp(state.rootStamp, liveRoot);
        const reconcileDue =
          liveRoot.exists && reconcileIntervalMs > 0 && nowMs - state.lastFullCheckAtMs >= reconcileIntervalMs;
        if (!state.dirty && !rootMoved && !reconcileDue) {
          continue;
        }
      }
      // An unreadable root keeps the entries it had and stays dirty, so the
      // next sweep tries it again; it never reads as absent-and-clean.
      let scan: SourceScan;
      try {
        const sig = await computeSourceSignature(state.rootDir);
        if (sig === state.signature) {
          this.markChecked(state, liveRoot, nowMs);
          continue;
        }
        scan = await scanSourceRoot(state.rootDir, state.ref);
      } catch (err) {
        if (isSourceUnreadableError(err)) {
          this.markUnreadable(state, err);
          continue;
        }
        throw err;
      }
      const sameSignature = scan.signature === state.signature;
      this.markChecked(state, liveRoot, nowMs, scan.incomplete === true && !sameSignature);
      if (sameSignature) {
        continue;
      }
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

  /**
   * The guide this context gets for a tool: of the bodies declaring it, those
   * that are their own name's winner here (a workspace copy without the link
   * shadows a shipped one with it), strongest first by the same precedence.
   * Null when none applies. No I/O.
   */
  guideFor(tool: string, ctx: ResolveContext = {}): CatalogEntry | null {
    const declared = this.guidesByTool.get(tool);
    if (!declared) {
      return null;
    }
    const live = declared.filter((entry) => this.resolve(entry.name, ctx) === entry);
    return pickWinner(live, ctx);
  }

  /** All entries (for search-index builds and parity diffs). */
  allEntries(): CatalogEntry[] {
    const out: CatalogEntry[] = [];
    for (const list of this.byName.values()) {
      out.push(...list);
    }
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
        if (!state.key.startsWith(projectKeyPrefix)) {
          continue;
        }
        const home = state.noteHomes.get(name);
        if (home) {
          homes.push(home);
        }
      }
      return homes;
    }
    const homes: NoteHome[] = [];
    if (ctx.agentId) {
      const ws = this.sources.get(`workspace:${ctx.agentId}`);
      const home = ws?.noteHomes.get(name);
      if (home) {
        homes.push(home);
      }
    }
    const custom = this.sources.get("custom");
    const shared = custom?.noteHomes.get(name);
    if (shared) {
      homes.push(shared);
    }
    return homes;
  }

  // ── Snapshot persistence ───────────────────────────────────────────────────

  async saveSnapshot(): Promise<void> {
    const p = this.opts.snapshotPath;
    if (!p) {
      return;
    }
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
        if (parsed && parsed.version === 1 && parsed.sources) {
          snap = parsed;
        }
      } catch {
        snap = null; // fail-open: absent or corrupt snapshot means full build
      }
    }
    const nowMs = Date.now();
    // Sources validate concurrently, a few at a time; every filesystem call
    // under them shares one in-flight bound (scan.ts, SCAN_MAX_FS_IN_FLIGHT).
    // Each source touches only its own state, and the outcomes are collected
    // in registration order, so reused/rescanned read as the sequential pass's.
    const states = [...this.sources.values()];
    const outcomes = await runTasksWithConcurrency({
      tasks: states.map((state) => async (): Promise<"reused" | "rescanned" | "failed"> => {
        const stored = snap?.sources[state.key];
        try {
          const [liveRoot, liveSig] = await Promise.all([
            statSourceRoot(state.rootDir),
            computeSourceSignature(state.rootDir),
          ]);
          if (stored && stored.rootDir === state.rootDir && stored.signature === liveSig) {
            const noteHomes = new Map(Object.entries(stored.noteHomes));
            state.signature = stored.signature;
            state.entries = stored.entries;
            state.noteHomes = noteHomes;
            this.markChecked(state, liveRoot, nowMs);
            return "reused";
          }
          await this.rescanForBoot(state, liveRoot, nowMs);
          return "rescanned";
        } catch (err) {
          // An unreadable root (or one whose real path cannot be resolved, so
          // nothing in it can be containment-checked) admits nothing and is
          // left dirty for the sweep.
          if (isSourceUnreadableError(err)) {
            this.markUnreadable(state, err);
            return "failed";
          }
          // Any other failure (a damaged snapshot record, say) never fails
          // the boot for the others. It gets a fresh scan, as a corrupt
          // snapshot does; only if that fails too is it left empty and dirty
          // for the sweep.
          try {
            await this.rescanForBoot(state, await statSourceRoot(state.rootDir), nowMs);
            return "rescanned";
          } catch (retryErr) {
            if (isSourceUnreadableError(retryErr)) {
              this.markUnreadable(state, retryErr);
              return "failed";
            }
            state.dirty = true;
            console.warn(
              `[skill-catalog] source ${state.key} not loaded at boot, left for the sweep: ${formatError(retryErr)}`,
            );
            return "failed";
          }
        }
      }),
      limit: VALIDATE_SOURCE_CONCURRENCY,
    });
    states.forEach((state, index) => {
      const outcome = outcomes.results[index];
      if (outcome === "reused") {
        reused.push(state.key);
      } else if (outcome === "rescanned") {
        rescanned.push(sourceIdOf(state));
      }
    });
    this.reindex();
    if (rescanned.length > 0) {
      this.opts.onChange?.(rescanned);
      await this.saveSnapshot();
    }
    return { reused, rescanned: rescanned.map((source) => source.key) };
  }

  // ── Internals ──────────────────────────────────────────────────────────────

  private markChecked(state: SourceState, liveRoot: RootDirStamp, nowMs: number, incomplete = false): void {
    state.rootStamp = liveRoot;
    state.dirty = incomplete;
    state.lastFullCheckAtMs = nowMs;
    state.unreadable = false;
  }

  /**
   * The root exists but could not be read: keep what the source had (nothing,
   * on a first load), mark it dirty so the sweep retries, and warn once until
   * it reads again. Named by its key, never its path.
   */
  private markUnreadable(state: SourceState, err: Error): void {
    state.dirty = true;
    if (!state.unreadable) {
      state.unreadable = true;
      console.warn(
        `[skill-catalog] source ${state.key} could not be read (${err.message}); it keeps what it had and the sweep retries it`,
      );
    }
  }

  private async rescanForBoot(state: SourceState, liveRoot: RootDirStamp, nowMs: number): Promise<void> {
    const scan = await scanSourceRoot(state.rootDir, state.ref);
    this.applyScan(state, scan);
    this.markChecked(state, liveRoot, nowMs, scan.incomplete === true);
  }

  private applyScan(state: SourceState, scan: SourceScan): void {
    state.signature = scan.signature;
    state.entries = scan.entries;
    state.noteHomes = scan.noteHomes;
  }

  private reindex(): void {
    this.byName = new Map();
    this.guidesByTool = new Map();
    for (const state of this.sources.values()) {
      for (const entry of state.entries) {
        const list = this.byName.get(entry.name);
        if (list) {
          list.push(entry);
        } else {
          this.byName.set(entry.name, [entry]);
        }
        // A substring test first: only the few skills that may declare links
        // have their metadata parsed.
        if (!mayDeclareLinks(entry.frontmatter)) {
          continue;
        }
        for (const tool of readSkillLinksFromFrontmatter(entry.frontmatter).guides) {
          const guides = this.guidesByTool.get(tool);
          if (guides) {
            guides.push(entry);
          } else {
            this.guidesByTool.set(tool, [entry]);
          }
        }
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
