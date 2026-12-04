import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { isWithin } from "../canon/paths.js";
import { listActivities } from "../jobs/store/activities.js";
import { getJob } from "../jobs/store/jobs.js";
import { listRuns } from "../jobs/store/runs.js";
import { listTasks } from "../jobs/store/tasks.js";
import type { Job, Run, Task, TaskActivity } from "../orchestration/types.js";
import { workspaceGet, workspaceList } from "../workspaces/manager.js";
import { isWorkspaceIgnoredCaptureRelativePath, isWorkspaceIgnoredDirName } from "../workspaces/watch-ignore.js";

export type SearchDocumentType = "job" | "task" | "workspace_file";

export type SearchDocument = {
  id: string;
  type: SearchDocumentType;
  source_id: string;
  title: string;
  body: string;
  scope_key?: string;
  staleness_key?: string;
  created_at?: string;
  updated_at?: string;
  job_id?: string;
  run_id?: string;
  task_id?: string;
  agent_id?: string;
  workspace_id?: string;
  workspace_path?: string;
  tags?: string[];
};

export async function buildJobSearchDocuments(jobId: string): Promise<SearchDocument[]> {
  const job = await getJob(jobId);
  if (!job) {
    return [];
  }
  const runs = await listRuns(jobId);

  return [
    {
      id: `job:${job.id}`,
      type: "job",
      source_id: job.id,
      title: job.title || job.id,
      body: buildJobBody(job, runs),
      scope_key: `job:${job.id}`,
      created_at: job.createdAt,
      updated_at: job.updatedAt,
      job_id: job.id,
      tags: compactTags(["job", job.status]),
    },
  ];
}

export async function buildTaskSearchDocuments(jobId: string): Promise<SearchDocument[]> {
  const [job, runs, tasks, activities] = await Promise.all([
    getJob(jobId),
    listRuns(jobId),
    listTasks(jobId),
    listActivities(jobId),
  ]);

  const runsById = new Map(runs.map((run) => [run.id, run]));
  const activitiesByTaskId = groupBy(activities, (activity) => activity.taskId);

  return tasks.map((task) => ({
    id: `task:${task.id}`,
    type: "task",
    source_id: task.id,
    title: task.title || task.id,
    body: buildTaskBody({
      task,
      job: job ?? undefined,
      run: runsById.get(task.runId),
      activities: activitiesByTaskId.get(task.id) ?? [],
    }),
    scope_key: `job_tasks:${jobId}`,
    created_at: task.createdAt,
    updated_at: latestTimestamp([
      task.completedAt,
      task.claimedAt,
      ...(activitiesByTaskId.get(task.id) ?? []).map((activity) => activity.timestamp),
    ]),
    job_id: task.jobId,
    run_id: task.runId,
    task_id: task.id,
    agent_id: task.assignedTo,
    tags: compactTags(["task", task.status, task.assignedTo]),
  }));
}

/** Fingerprint stand-in for a workspace that has no indexable directory. It has
 *  to be a distinct value rather than the hash of an empty crawl, so that a
 *  workspace which disappears still clears its scope exactly once. */
const ABSENT_WORKSPACE_FINGERPRINT = "absent";

export type WorkspaceFileScope = {
  /** Changes if and only if the documents this crawl would produce change. */
  fingerprint: string;
  /**
   * Covers the workspace-level fields every document body carries (name, slug,
   * description). When this moves, every document in the scope moves with it,
   * so the caller re-ships the whole scope rather than computing a per-file delta.
   */
  metaFingerprint: string;
  fileCount: number;
  /**
   * True when the crawl stopped at MAX_WORKSPACE_FILES. The set is then a prefix
   * of the tree, not the tree, and a count comparison against another crawler
   * is only as good as the two agreeing on the prefix (#535, #544).
   */
  capped: boolean;
  /**
   * Per-file fingerprint (size + mtime) keyed by relative path: the state a later
   * crawl is diffed against to find exactly which files moved. Kept by the caller
   * between crawls; at most MAX_WORKSPACE_FILES short strings per workspace.
   */
  files: Map<string, string>;
  /** Deferred: a caller whose fingerprint already matches never pays for this. */
  documents: () => SearchDocument[];
  /** Documents for a subset of paths, in the order given; paths the crawl did not see are skipped. */
  documentsFor: (relativePaths: Iterable<string>) => SearchDocument[];
  /** The id a document for this path carries -- what an explicit delete names. */
  documentId: (relativePath: string) => string;
};

/**
 * Crawl a workspace once and return its fingerprint plus a deferred document
 * builder.
 *
 * The caller compares the fingerprint against the last one it shipped and skips
 * everything downstream when they match. That matters because this scope is
 * rebuilt on every `workspace.files.updated`, which a scheduled sync emits once
 * a minute per mounted workspace: on an idle tenant that meant 1,513 documents
 * built, serialised and posted for zero upserts, 1,440 times a day. The crawl
 * itself still runs -- it is how the fingerprint is obtained -- but the
 * allocation-heavy half stops.
 *
 * The fingerprint covers everything a document's contents depend on: the
 * workspace name, slug and description all appear in the body, so renaming a
 * workspace without touching a file still forces the rebuild it needs.
 */
/**
 * What the caller knows changed since the last crawl of this workspace.
 *
 * `changedPaths` are paths relative to the workspace root, as the workspace
 * watcher reports them, and must be the whole of what changed. With them a
 * crawl checks only those paths (their folders, their parents, the files at or
 * below them) and trusts the rest of what it kept. Without them it sweeps:
 * one stat per folder and per kept file, and a listing only of a folder whose
 * mtime moved. That is what a sync, a tool write or any event that does not
 * name its paths needs, and what a crawl does at least every
 * FULL_RESTAT_EVERY_MS whatever it is told.
 */
export type WorkspaceCrawlHint = {
  changedPaths?: readonly string[];
};

export async function buildWorkspaceFileSearchScope(
  workspaceId: string,
  hint: WorkspaceCrawlHint = {},
): Promise<WorkspaceFileScope> {
  const documentId = (relativePath: string): string => truncateId(`workspace_file:${workspaceId}:${relativePath}`);
  const absent: WorkspaceFileScope = {
    fingerprint: ABSENT_WORKSPACE_FINGERPRINT,
    metaFingerprint: ABSENT_WORKSPACE_FINGERPRINT,
    fileCount: 0,
    capped: false,
    files: new Map(),
    documents: () => [],
    documentsFor: () => [],
    documentId,
  };

  const workspace = await workspaceGet(workspaceId);
  if (!workspace) {
    forgetWorkspaceCrawl(workspaceId);
    return absent;
  }
  if (!workspace.localPath || !fs.existsSync(workspace.localPath)) {
    forgetWorkspaceCrawl(workspaceId);
    return absent;
  }

  const entries = await crawlWorkspaceFiles(workspaceId, workspace.localPath, hint);

  // crawlWorkspaceFiles returns its entries sorted by path (it sorts before
  // truncating, #544), so the hash below is stable for an unchanged tree.
  const ordered = entries;
  const metaLine = `${workspace.name ?? ""}\u0000${workspace.slug ?? ""}\u0000${workspace.description ?? ""}\n`;
  const hash = crypto.createHash("sha256");
  hash.update(metaLine);
  const files = new Map<string, string>();
  for (const entry of ordered) {
    hash.update(`${entry.relativePath}\u0000${entry.size}\u0000${entry.modifiedAt}\n`);
    // Size AND mtime: mtime alone misses a same-second rewrite of equal length.
    files.set(entry.relativePath, `${entry.size}:${entry.modifiedAt}`);
  }
  const byPath = new Map(entries.map((entry) => [entry.relativePath, entry] as const));

  const toDocument = (entry: (typeof entries)[number]): SearchDocument => ({
    id: documentId(entry.relativePath),
    type: "workspace_file",
    source_id: truncateId(`${workspaceId}:${entry.relativePath}`),
    title: entry.name,
    body: [entry.relativePath, workspace.name, workspace.slug, workspace.description].filter(Boolean).join("\n"),
    scope_key: `workspace_files:${workspaceId}`,
    updated_at: entry.modifiedAt,
    workspace_id: workspaceId,
    workspace_path: entry.relativePath,
    tags: compactTags(["workspace_file", entry.extension || "noext"]),
  });

  return {
    fingerprint: hash.digest("hex"),
    metaFingerprint: crypto.createHash("sha256").update(metaLine).digest("hex"),
    fileCount: entries.length,
    capped: entries.length >= MAX_WORKSPACE_FILES,
    files,
    documents: () => entries.map(toDocument),
    documentsFor: (relativePaths) => {
      const out: SearchDocument[] = [];
      for (const relativePath of relativePaths) {
        const entry = byPath.get(relativePath);
        if (entry) {
          out.push(toDocument(entry));
        }
      }
      return out;
    },
    documentId,
  };
}

export async function findOwningWorkspaceIdForLocalPath(localPath: string): Promise<string | null> {
  const target = path.resolve(localPath);
  const workspaces = await workspaceList();

  let best: { id: string; root: string } | null = null;
  for (const workspace of workspaces) {
    if (!workspace.localPath) {
      continue;
    }
    const root = path.resolve(workspace.localPath);
    const prefix = `${root}${path.sep}`;
    if (target !== root && !target.startsWith(prefix)) {
      continue;
    }
    if (!best || root.length > best.root.length) {
      best = { id: workspace.id, root };
    }
  }

  return best?.id ?? null;
}

/** Extensions we can usefully full-text index. */
const TEXT_EXTENSIONS = new Set([
  // prose / docs
  "md",
  "txt",
  "rst",
  "adoc",
  "org",
  "tex",
  "rtf",
  // data / config
  "csv",
  "tsv",
  "json",
  "jsonl",
  "ndjson",
  "yaml",
  "yml",
  "toml",
  "ini",
  "cfg",
  "conf",
  "properties",
  "xml",
  "html",
  "htm",
  "svg",
  // code
  "js",
  "mjs",
  "cjs",
  "ts",
  "mts",
  "cts",
  "jsx",
  "tsx",
  "py",
  "rb",
  "go",
  "rs",
  "java",
  "kt",
  "scala",
  "c",
  "h",
  "cpp",
  "hpp",
  "cc",
  "cs",
  "fs",
  "sh",
  "bash",
  "zsh",
  "fish",
  "ps1",
  "bat",
  "cmd",
  "sql",
  "graphql",
  "gql",
  "prisma",
  "css",
  "scss",
  "less",
  "sass",
  "lua",
  "r",
  "jl",
  "ex",
  "exs",
  "erl",
  "hs",
  "swift",
  "m",
  "mm",
  "dart",
  "v",
  "zig",
  "tf",
  "hcl",
  "nix",
  "dhall",
  // misc text
  "log",
  "env",
  "makefile",
  "dockerfile",
]);

/** Names (no extension) we treat as text. */
const TEXT_NAMES = new Set([
  "makefile",
  "dockerfile",
  "rakefile",
  "gemfile",
  "procfile",
  "brewfile",
  "justfile",
  "vagrantfile",
  "license",
  "licence",
  "readme",
  "changelog",
  "authors",
  "todo",
  "contributing",
]);

const MAX_WORKSPACE_FILES = 5000;

function isTextFile(name: string): boolean {
  const ext = path.extname(name).replace(/^\./, "").toLowerCase();
  if (ext && TEXT_EXTENSIONS.has(ext)) {
    return true;
  }
  return TEXT_NAMES.has(name.toLowerCase());
}

/**
 * Yield to the event loop every this-many directory entries scanned.
 *
 * This crawl runs IN-PROCESS (same Node process as the runtime). A previous
 * synchronous `readdirSync`/`statSync` sweep of a many-file upload -- e.g. an
 * unpacked WhatsApp export of ~1100 files on networked PVC storage -- blocked
 * the event loop for hundreds of ms per crawl, long enough to starve the
 * runtime WebSocket ping/pong and drop session RPCs with a 1006 abnormal
 * closure. Switching to async fs (each await hands control back to the loop)
 * plus an explicit periodic yield keeps the loop responsive even when a
 * single directory holds thousands of non-text entries (no stat await to
 * break up the inner loop). See engram/inbox/large-attachment-event-loop-block.md.
 */
const YIELD_EVERY_ENTRIES = 256;

/**
 * A listing read this close after its folder's mtime may share that mtime with
 * a later change (coarse mtimes on some filesystems and mounts, two changes in
 * one tick), so it is read again on the next crawl. The same rule as git's
 * "racily clean" index entries. Files kept on the same terms.
 */
const RACY_WINDOW_MS = 2_000;

/**
 * However complete the hints look, a crawl sweeps at least this often. The
 * workspace watcher holds one entry budget for the whole workspace base
 * (`WATCH_MAX_ENTRIES`, 50,000), and an install whose workspaces hold more
 * than that (mai: 337k files) raises no event for most of them. A change
 * there is seen by the next crawl that sweeps: the next event that names
 * nothing, or this.
 */
const FULL_RESTAT_EVERY_MS = 10 * 60_000;

/** At most this many workspaces keep a crawl between events (least recently crawled goes first). */
const MAX_KEPT_CRAWLS = 64;

/**
 * At most this many files and folders are kept across every workspace's
 * crawl (about 200 bytes each, so some 50 MB). Least recently crawled
 * workspaces go first; one that alone holds more is not kept, and crawls as
 * it did before kept crawls. mai's workspaces hold some 135k text files.
 */
const MAX_KEPT_ENTRIES = 250_000;

type CrawledFile = {
  relativePath: string;
  name: string;
  extension: string;
  modifiedAt: string;
  size: number;
};

/** A text file a crawl may index: its path below the root, its name, and the folder it is in. */
type Candidate = { relativePath: string; name: string; dir: string };

type KeptFolder = {
  ino: number;
  mtimeMs: number;
  ctimeMs: number;
  readAt: number;
  /** Text files directly in this folder. */
  textFiles: Candidate[];
  subfolders: string[];
};

type KeptFileStat = { ino: number; size: number; mtimeMs: number; ctimeMs: number; readAt: number; modifiedAt: string };

type KeptCrawl = {
  root: string;
  folders: Map<string, KeptFolder>;
  /** Stats of the files the last crawl kept (at most MAX_WORKSPACE_FILES), by relative path. */
  stats: Map<string, KeptFileStat>;
  /** Every text file found, sorted by path: patched, not re-sorted, when a folder moves. */
  candidates: Candidate[];
  fullRestatAt: number;
  /** Files and folders this crawl holds, counted against MAX_KEPT_ENTRIES. */
  entries: number;
};

const keptCrawls = new Map<string, KeptCrawl>();
let keptEntries = 0;

/** Filesystem work done by workspace crawls, for tests and probes that hold it to what changed. */
export const workspaceCrawlCounters = { folderReads: 0, folderStats: 0, fileStats: 0 };

/** Drop what is kept for a workspace's crawl (it was deleted, or its folder is gone). */
export function forgetWorkspaceCrawl(workspaceId: string): void {
  keptEntries -= keptCrawls.get(workspaceId)?.entries ?? 0;
  keptCrawls.delete(workspaceId);
}

/** Forget every kept crawl and zero the counters (tests). */
export function resetWorkspaceCrawlsForTests(): void {
  keptCrawls.clear();
  keptEntries = 0;
  workspaceCrawlCounters.folderReads = 0;
  workspaceCrawlCounters.folderStats = 0;
  workspaceCrawlCounters.fileStats = 0;
}

function isRacy(readAt: number, mtimeMs: number): boolean {
  return readAt - mtimeMs < RACY_WINDOW_MS;
}

function byRelativePath(a: { relativePath: string }, b: { relativePath: string }): number {
  return a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0;
}

/** Two lists sorted by path, as one. */
function mergeSorted(a: Candidate[], b: Candidate[]): Candidate[] {
  if (b.length === 0) {
    return a;
  }
  const out: Candidate[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    out.push(byRelativePath(a[i], b[j]) <= 0 ? a[i++] : b[j++]);
  }
  while (i < a.length) {
    out.push(a[i++]);
  }
  while (j < b.length) {
    out.push(b[j++]);
  }
  return out;
}

/** Whether `relativePath` is a hinted path or sits below one. */
function isHinted(relativePath: string, hinted: ReadonlySet<string>): boolean {
  if (hinted.has(relativePath)) {
    return true;
  }
  for (let cut = relativePath.lastIndexOf("/"); cut > 0; cut = relativePath.lastIndexOf("/", cut - 1)) {
    if (hinted.has(relativePath.slice(0, cut))) {
      return true;
    }
  }
  return false;
}

/**
 * The workspace's text files, sorted by path and capped at MAX_WORKSPACE_FILES,
 * with their size and mtime.
 *
 * The first crawl of a workspace reads every folder. Later crawls keep what the
 * disk says is unchanged: a folder is listed again only when its inode or mtime
 * moved (an entry was added, removed or renamed in it), and a kept file is
 * stat'ed again only when its folder was listed again or it was checked
 * (`WorkspaceCrawlHint` says what is checked). A crawl after a watcher event
 * therefore costs the paths it named; a sweep costs one stat per folder and per
 * kept file, never a listing of an unchanged folder.
 */
async function crawlWorkspaceFiles(
  workspaceId: string,
  workspaceRoot: string,
  hint: WorkspaceCrawlHint,
): Promise<CrawledFile[]> {
  // One spelling for every folder key, so a file's folder is found by dirname.
  const root = path.resolve(workspaceRoot);
  const previous = keptCrawls.get(workspaceId);
  const kept = previous && previous.root === root ? previous : undefined;
  const now = Date.now();
  // A sweep checks every folder and every kept file. Without one, only what
  // the hint names is checked: a named path's own folder and its parent (which
  // gained, lost or renamed it), and every file at or below a named path.
  const sweep = !kept || !hint.changedPaths || now - kept.fullRestatAt >= FULL_RESTAT_EVERY_MS;
  const hinted = new Set(
    (hint.changedPaths ?? []).map((p) => p.replace(/\\/g, "/").replace(/^\.?\/+|\/+$/g, "")).filter(Boolean),
  );
  const foldersToCheck = new Set<string>();
  for (const relativePath of hinted) {
    const abs = path.resolve(root, relativePath);
    if (!isWithin(root, abs)) {
      continue;
    }
    // The path and every folder above it: a new deep file whose new folders
    // were not named on their own is still found by its parents' mtimes.
    for (let dir = abs; ; dir = path.dirname(dir)) {
      foldersToCheck.add(dir);
      if (dir === root || path.dirname(dir) === dir) {
        break;
      }
    }
  }
  const folders = new Map<string, KeptFolder>();
  const changedFolders = new Set<string>();
  let scanned = 0;

  const stack = [root];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined) {
      break;
    }

    let folder = kept?.folders.get(current);
    if (folder && !sweep && !foldersToCheck.has(current) && !isRacy(folder.readAt, folder.mtimeMs)) {
      // Trusted without a stat: nothing named it, and the next sweep checks it.
      folders.set(current, folder);
      for (const name of folder.subfolders) {
        stack.push(path.join(current, name));
      }
      if (++scanned % YIELD_EVERY_ENTRIES === 0) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      continue;
    }
    let stat: fs.Stats | undefined;
    try {
      stat = await fs.promises.stat(current);
      workspaceCrawlCounters.folderStats++;
    } catch {
      continue; // gone or unreadable -- skip rather than abort the whole crawl
    }
    if (
      !folder ||
      folder.ino !== stat.ino ||
      folder.mtimeMs !== stat.mtimeMs ||
      folder.ctimeMs !== stat.ctimeMs ||
      isRacy(folder.readAt, folder.mtimeMs)
    ) {
      const readAt = Date.now();
      let dirents: fs.Dirent[];
      try {
        dirents = await fs.promises.readdir(current, { withFileTypes: true });
      } catch {
        continue; // unreadable directory -- skip rather than abort the whole crawl
      }
      workspaceCrawlCounters.folderReads++;
      folder = { ino: stat.ino, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, readAt, textFiles: [], subfolders: [] };
      for (const entry of dirents) {
        // Yield periodically so a huge directory (e.g. a media dump with no
        // text files, hence no stat await to break up this loop) can't hold
        // the event loop.
        if (++scanned % YIELD_EVERY_ENTRIES === 0) {
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
        if (entry.name.startsWith(".")) {
          continue;
        }
        if (entry.isDirectory()) {
          if (!isWorkspaceIgnoredDirName(entry.name)) {
            folder.subfolders.push(entry.name);
          }
          continue;
        }
        if (!entry.isFile() || !isTextFile(entry.name)) {
          continue;
        }
        const relativePath = path.relative(root, path.join(current, entry.name)).replace(/\\/g, "/");
        if (isWorkspaceIgnoredCaptureRelativePath(relativePath)) {
          continue;
        }
        folder.textFiles.push({
          name: entry.name,
          relativePath,
          dir: current,
        });
      }
      changedFolders.add(current);
    } else if (++scanned % YIELD_EVERY_ENTRIES === 0) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    folders.set(current, folder);
    for (const name of folder.subfolders) {
      stack.push(path.join(current, name));
    }
  }

  // Sort BEFORE truncating (#544). The cap used to be applied inside the walk,
  // which made the retained set the first N in TRAVERSAL order -- an arbitrary
  // prefix. Nothing guarantees that order: it happens to be stable for an
  // unchanged directory on ext4, but that is an implementation detail rather
  // than a contract, and it does not survive a different filesystem, a restore,
  // or a rebuild of the tree. Worse, the search-indexer walks the same workspace
  // with its own crawler, and the two must select the SAME files or they
  // disagree about what a workspace contains -- the #522 failure in a different
  // pair of producers. Sorting first makes membership a property of the tree.
  //
  // Only paths are collected during the walk, so the truncation is deterministic
  // without paying a stat for every file in a huge tree: the cap still bounds the
  // stats to MAX_WORKSPACE_FILES. While no folder moved (and none vanished), the
  // last list stands; when some did, their files are taken out of it and their
  // new files merged in, so a crawl after one change sorts that folder's files,
  // not the workspace's (a re-sort of 50k paths held the loop for 160 ms).
  let candidates: Candidate[];
  if (!kept) {
    candidates = [];
    for (const folder of folders.values()) {
      for (const file of folder.textFiles) {
        candidates.push(file);
      }
    }
    candidates.sort(byRelativePath);
  } else if (changedFolders.size === 0 && folders.size === kept.folders.size) {
    candidates = kept.candidates;
  } else {
    const moved = new Set(changedFolders);
    for (const dir of kept.folders.keys()) {
      if (!folders.has(dir)) {
        moved.add(dir);
      }
    }
    const added: Candidate[] = [];
    for (const dir of changedFolders) {
      for (const file of folders.get(dir)?.textFiles ?? []) {
        added.push(file);
      }
    }
    added.sort(byRelativePath);
    candidates = mergeSorted(
      kept.candidates.filter((candidate) => !moved.has(candidate.dir)),
      added,
    );
  }
  const selected = candidates.slice(0, MAX_WORKSPACE_FILES);

  const stats = new Map<string, KeptFileStat>();
  const results: CrawledFile[] = [];
  for (const candidate of selected) {
    const keptStat = kept?.stats.get(candidate.relativePath);
    const mustStat =
      sweep ||
      !keptStat ||
      isRacy(keptStat.readAt, keptStat.mtimeMs) ||
      changedFolders.has(candidate.dir) ||
      isHinted(candidate.relativePath, hinted);
    let fileStat = keptStat;
    if (mustStat) {
      let stat: fs.Stats;
      try {
        stat = await fs.promises.stat(path.join(candidate.dir, candidate.name));
        workspaceCrawlCounters.fileStats++;
      } catch {
        continue; // file vanished between readdir and stat -- skip
      }
      fileStat =
        keptStat &&
        keptStat.ino === stat.ino &&
        keptStat.size === stat.size &&
        keptStat.mtimeMs === stat.mtimeMs &&
        keptStat.ctimeMs === stat.ctimeMs
          ? // Unchanged. A racy stat is re-dated, or it would stay racy and be
            // stat'ed again on every crawl for good.
            isRacy(keptStat.readAt, keptStat.mtimeMs)
            ? { ...keptStat, readAt: Date.now() }
            : keptStat
          : {
              ino: stat.ino,
              size: stat.size,
              mtimeMs: stat.mtimeMs,
              ctimeMs: stat.ctimeMs,
              readAt: Date.now(),
              modifiedAt: stat.mtime.toISOString(),
            };
    }
    if (!fileStat) {
      continue;
    }
    stats.set(candidate.relativePath, fileStat);
    results.push({
      relativePath: candidate.relativePath,
      name: candidate.name,
      extension: path.extname(candidate.name).replace(/^\./, "").toLowerCase(),
      modifiedAt: fileStat.modifiedAt,
      // Carried for the scope fingerprint: mtime alone misses a same-second
      // rewrite, and the stat is already paid for here.
      size: fileStat.size,
    });
  }

  forgetWorkspaceCrawl(workspaceId);
  const entries = folders.size + candidates.length;
  if (entries <= MAX_KEPT_ENTRIES) {
    keptCrawls.set(workspaceId, {
      root,
      folders,
      stats,
      candidates,
      fullRestatAt: sweep ? now : (kept?.fullRestatAt ?? now),
      entries,
    });
    keptEntries += entries;
  }
  for (const oldest of keptCrawls.keys()) {
    if (keptCrawls.size <= MAX_KEPT_CRAWLS && keptEntries <= MAX_KEPT_ENTRIES) {
      break;
    }
    forgetWorkspaceCrawl(oldest);
  }

  return results;
}

/** Truncates a string to 191 chars (MySQL utf8mb4 indexed VARCHAR limit), appending a short hash when truncation occurs to preserve uniqueness. */
function truncateId(value: string, maxLen = 191): string {
  if (value.length <= maxLen) {
    return value;
  }
  const hash = crypto.createHash("sha256").update(value).digest("hex").slice(0, 12);
  return `${value.slice(0, maxLen - 13)}:${hash}`;
}

function compactTags(values: Array<string | undefined>): string[] {
  return values.filter((value): value is string => Boolean(value && value.trim()));
}

function latestTimestamp(values: Array<string | undefined>): string | undefined {
  let best: string | undefined;
  let bestValue = -Infinity;

  for (const value of values) {
    if (!value) {
      continue;
    }
    const parsed = Date.parse(value);
    if (Number.isNaN(parsed)) {
      continue;
    }
    if (parsed > bestValue) {
      bestValue = parsed;
      best = value;
    }
  }

  return best;
}

function groupBy<T>(items: T[], keyFn: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = keyFn(item);
    const existing = groups.get(key);
    if (existing) {
      existing.push(item);
    } else {
      groups.set(key, [item]);
    }
  }
  return groups;
}

function buildJobBody(job: Job, runs: Run[]): string {
  const sections = [
    job.shortDescription,
    job.description,
    job.workspaces.length > 0
      ? `Workspaces:\n${job.workspaces
          .map((workspace) =>
            [workspace.label, workspace.uri, workspace.provider, workspace.mountPath].filter(Boolean).join(" | "),
          )
          .filter(Boolean)
          .join("\n")}`
      : undefined,
    job.team.members.length > 0
      ? `Team:\n${job.team.members
          .map((member) => [member.agentId, member.role, ...(member.capabilities ?? [])].filter(Boolean).join(" | "))
          .filter(Boolean)
          .join("\n")}`
      : undefined,
    runs.length > 0
      ? `Runs:\n${runs
          .map((run) => buildRunSummary(run))
          .filter(Boolean)
          .join("\n\n")}`
      : undefined,
  ];

  return sections.filter(Boolean).join("\n\n");
}

function buildTaskBody(params: { task: Task; job?: Job; run?: Run; activities: TaskActivity[] }): string {
  const sections = [
    params.task.description,
    params.task.plan,
    params.task.result,
    params.job ? buildJobContext(params.job) : undefined,
    params.run ? buildRunContext(params.run) : undefined,
    buildActivityContext(params.activities),
  ];

  return sections.filter(Boolean).join("\n\n");
}

function buildJobContext(job: Job): string | undefined {
  const parts = [job.title, job.shortDescription, job.description].filter(Boolean);
  return parts.length > 0 ? `Job Context:\n${parts.join("\n")}` : undefined;
}

function buildRunContext(run: Run): string | undefined {
  const parts = [run.instruction, run.plan, run.summary, run.status].filter(Boolean);
  return parts.length > 0 ? `Run Context:\n${parts.join("\n")}` : undefined;
}

function buildActivityContext(activities: TaskActivity[]): string | undefined {
  const lines = activities
    .slice(-8)
    .map((activity) => [activity.kind, activity.agent, activity.message].filter(Boolean).join(" | "))
    .filter(Boolean);

  return lines.length > 0 ? `Recent Activity:\n${lines.join("\n")}` : undefined;
}

function buildRunSummary(run: Run): string | undefined {
  const parts = [run.instruction, run.plan, run.summary, run.status].filter(Boolean);
  return parts.length > 0 ? parts.join("\n") : undefined;
}
