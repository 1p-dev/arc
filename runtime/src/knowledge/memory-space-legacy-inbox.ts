/**
 * Legacy inbox content left beside a modern Memory Space (old tracker #900).
 *
 * A Space registered in the modern shape admits notes from one place only:
 * `<root>/memory/inbox`. Spaces that started life as a legacy Engram can still
 * have notes on the old routes, and nothing read them: inside the root on the
 * route a modernisation did not finish (`engram/inbox`, or `inbox` for the
 * oldest shape), or, for an agent's primary Space at `<workspace>/memory`, in
 * the agent's old Engram beside it (`engram/inbox`, `fold/engram/inbox`). A
 * live audit found ten durable notes across five agents stranded that way for
 * months, unconsolidated and unreported.
 *
 * Admission COPIES each such file into the active inbox and keeps the
 * original where it was, because the original is the rollback. The copy is
 * published only after its hash matches, and only then is the original
 * recorded as admitted in the Space's own ledger (`system/legacy-inbox.json`),
 * so a later pass never admits it a second time, even after Engram has
 * consolidated and removed the copy. Every write lands inside the Space's own
 * root; the legacy folders are only read.
 *
 * What cannot be admitted automatically (a folder, a link, an oversized file,
 * a name clash, or a note the caller holds back as a likely duplicate) is
 * reported, and `legacyInboxFinding` turns that into the operator-facing
 * finding. It clears on its own once the files are gone or admitted, so a
 * resolved Space never carries a stale finding.
 */

import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  futimesSync,
  linkSync,
  lstatSync,
  openSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { extname, join, relative, resolve } from "node:path";
import { isSamePath, isWithin, relativeWithin } from "../canon/paths.js";
import { MemorySpaceRefusal } from "../memory-space-registry/refusal.js";
import { readOpenedSync } from "./memory-space-bounded-read.js";
import { openSpaceFolder, openSpaceRoot, type SpaceFolder } from "./memory-space-contract-folder.js";
import { writeSpaceFile } from "./memory-space-contract-write.js";
import { descriptorWalkAvailable } from "./memory-space-descriptor-walk.js";
import { openFileSync } from "./memory-space-open-step.js";
import { openSafeExistingSync } from "./memory-space-safe-open.js";
import { resolveSafeExistingPath } from "./memory-space-safe-path.js";
import { readSafeExistingFile } from "./memory-space-safe-read.js";
import type { MemorySystemRow } from "./memory-systems.js";

/** The Space's record of which legacy originals were admitted, target-relative. */
export const LEGACY_INBOX_LEDGER_PATH = "system/legacy-inbox.json";

/** The finding's machine code: legacy inbox content the platform could not admit. */
export const LEGACY_INBOX_FINDING_CODE = "memory_space_legacy_inbox_unadmitted";

/** Anything larger waits for a person: admission runs on the gateway's thread. */
export const LEGACY_INBOX_MAX_ADMIT_BYTES = 64 * 1024 * 1024;

const LEDGER_VERSION = 1;

type LegacyInboxRow = Pick<
  MemorySystemRow,
  "slug" | "memory_id" | "system_root" | "workspace_path" | "is_legacy_engram" | "space_kind"
>;

type LegacyInboxRoute = {
  /** Stable ledger key for the route; never an absolute path. */
  id: string;
  base: "root" | "workspace";
  segments: readonly string[];
};

const ROOT_ROUTES: readonly LegacyInboxRoute[] = [
  { id: "root:engram/inbox", base: "root", segments: ["engram", "inbox"] },
  { id: "root:inbox", base: "root", segments: ["inbox"] },
];

const WORKSPACE_ROUTES: readonly LegacyInboxRoute[] = [
  { id: "workspace:engram/inbox", base: "workspace", segments: ["engram", "inbox"] },
  { id: "workspace:fold/engram/inbox", base: "workspace", segments: ["fold", "engram", "inbox"] },
];

export type LegacyInboxLocation = {
  route: string;
  /** The boundary root (`system_root` or `workspace_path`) this route lives inside. */
  base: string;
  directory: string;
  /** Where the operator finds it: relative to the Space's workspace when inside it. */
  display: string;
};

export type LegacyInboxFile = { path: string; why: string };

export type LegacyInboxReport = {
  /** Copied into the active inbox by this pass. */
  admitted: Array<{ from: string; to: string }>;
  /** Already present in the active inbox byte for byte; recorded, not copied. */
  recorded: number;
  /** Not admitted because they look like a copy of something consolidated before. */
  held: LegacyInboxFile[];
  /** Not admissible without a person: folders, links, oversized files, clashes. */
  blocked: LegacyInboxFile[];
};

type LedgerEntry = {
  route: string;
  name: string;
  sha256: string;
  size: number;
  state: "admitted" | "held";
  destination: string | null;
  at: string;
  why?: string;
};

type Ledger = { version: number; entries: LedgerEntry[] };

export type LegacyInboxAdmissionOptions = {
  now?: () => Date;
  /**
   * Why a legacy file should not be copied even though the ledger has never
   * seen it, or null to admit it. The boot migration uses this for notes whose
   * name this Space has already consolidated: the ones an operator copied in
   * by hand before this fix, which a second copy would duplicate.
   */
  holdBack?: (name: string) => string | null;
};

function emptyReport(): LegacyInboxReport {
  return { admitted: [], recorded: 0, held: [], blocked: [] };
}

function isRealDirectory(value: string): boolean {
  try {
    const stat = lstatSync(value);
    return stat.isDirectory() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

/** Every component below `base` must be an ordinary directory: a link anywhere
 * in the chain could point the read or the write somewhere else. */
function isOrdinaryDirectoryChain(base: string, segments: readonly string[]): boolean {
  if (!isRealDirectory(base)) {
    return false;
  }
  let current = base;
  for (const segment of segments) {
    current = join(current, segment);
    if (!isRealDirectory(current)) {
      return false;
    }
  }
  return true;
}

function displayPath(row: Pick<MemorySystemRow, "system_root" | "workspace_path">, absolute: string): string {
  const fromWorkspace = relativeWithin(row.workspace_path, absolute);
  if (fromWorkspace !== null && fromWorkspace !== "") {
    return fromWorkspace.replaceAll("\\", "/");
  }
  return relative(row.system_root, absolute).replaceAll("\\", "/") || ".";
}

function isAgentPrimaryHome(row: LegacyInboxRow): boolean {
  return (
    row.space_kind === "agent" &&
    typeof row.workspace_path === "string" &&
    row.workspace_path.length > 0 &&
    isSamePath(row.system_root, join(row.workspace_path, "memory"))
  );
}

/**
 * The legacy inbox folders that feed this Space. Only a modern Space has any:
 * a legacy Space's own `engram/inbox` or `inbox` IS its active inbox. A folder
 * inside another registered Space belongs to that Space (its own inbox, or a
 * nested Space's), so it is never claimed here.
 */
export function legacyInboxLocations(
  row: LegacyInboxRow,
  registered: readonly LegacyInboxRow[],
): LegacyInboxLocation[] {
  if (row.is_legacy_engram) {
    return [];
  }
  const routes = isAgentPrimaryHome(row) ? [...ROOT_ROUTES, ...WORKSPACE_ROUTES] : ROOT_ROUTES;
  const others = registered.filter((other) => other.memory_id !== row.memory_id && other.slug !== row.slug);
  const locations: LegacyInboxLocation[] = [];
  for (const route of routes) {
    const base = route.base === "root" ? row.system_root : row.workspace_path;
    if (!isOrdinaryDirectoryChain(base, route.segments)) {
      continue;
    }
    const directory = resolve(base, ...route.segments);
    if (others.some((other) => isWithin(other.system_root, directory))) {
      continue;
    }
    locations.push({ route: route.id, base, directory, display: displayPath(row, directory) });
  }
  return locations;
}

function ledgerFile(row: LegacyInboxRow): string {
  return join(row.system_root, ...LEGACY_INBOX_LEDGER_PATH.split("/"));
}

function readLedger(row: LegacyInboxRow): Ledger {
  try {
    const raw = readSafeExistingFile(
      row.system_root,
      ledgerFile(row),
      "legacy_inbox_ledger_unsafe",
      "legacy_inbox_ledger_unreadable",
      undefined,
      row.workspace_path,
    );
    if (raw === null) {
      return { version: LEDGER_VERSION, entries: [] };
    }
    const parsed = JSON.parse(raw) as { entries?: unknown } | null;
    const entries = Array.isArray(parsed?.entries) ? parsed.entries : [];
    return {
      version: LEDGER_VERSION,
      entries: entries.filter(
        (entry): entry is LedgerEntry =>
          !!entry &&
          typeof entry === "object" &&
          typeof (entry as LedgerEntry).route === "string" &&
          typeof (entry as LedgerEntry).name === "string" &&
          typeof (entry as LedgerEntry).sha256 === "string" &&
          ((entry as LedgerEntry).state === "admitted" || (entry as LedgerEntry).state === "held"),
      ),
    };
  } catch {
    return { version: LEDGER_VERSION, entries: [] };
  }
}

/**
 * Through no link (`writeSpaceFile`): the Space is agent-writable, and the old
 * write, through a temp file of a name anyone could predict, followed a link
 * planted there to wherever it pointed, 1p.json included.
 */
function writeLedger(row: LegacyInboxRow, ledger: Ledger): void {
  writeSpaceFile({
    root: row.system_root,
    workspaceRoot: row.workspace_path,
    file: LEGACY_INBOX_LEDGER_PATH,
    text: `${JSON.stringify(ledger, null, 2)}\n`,
  });
}

function ledgerKey(route: string, name: string, sha256: string): string {
  return `${route}\n${name}\n${sha256}`;
}

function sha256OfBytes(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

const CREATE_NOFOLLOW_FLAGS = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);

function writeAll(fd: number, bytes: Buffer): void {
  let written = 0;
  while (written < bytes.length) {
    written += writeSync(fd, bytes, written, bytes.length - written);
  }
}

/**
 * Open `<root>/memory/inbox` through descriptor-pinned Space folders
 * (`openSpaceRoot` + `openSpaceFolder`), creating missing segments without
 * following symlinks. On Linux the returned `SpaceFolder` holds an open
 * directory descriptor, so a later symlink swap on `memory/inbox` cannot
 * redirect temporary or published files outside the Space.
 */
function openActiveInbox(row: LegacyInboxRow): SpaceFolder {
  let rootFolder: SpaceFolder | null = null;
  try {
    rootFolder = openSpaceRoot(row.system_root, row.workspace_path);
    return openSpaceFolder(rootFolder, "memory/inbox");
  } catch (error) {
    if (error instanceof MemorySpaceRefusal) {
      throw new Error("legacy_inbox_target_inbox_unsafe", { cause: error });
    }
    if ((error as Error | undefined)?.message === "memory_space_folder_missing") {
      throw new Error("legacy_inbox_target_root_unavailable", { cause: error });
    }
    throw error;
  } finally {
    rootFolder?.close();
  }
}

function destinationNames(name: string, sha256: string): string[] {
  const extension = extname(name);
  const stem = extension ? name.slice(0, -extension.length) : name;
  return [name, `${stem}.legacy-${sha256.slice(0, 8)}${extension}`];
}

function entryExistsNoFollow(folder: SpaceFolder, name: string): boolean {
  try {
    lstatSync(folder.at(name));
    return true;
  } catch {
    return false;
  }
}

/**
 * Read a legacy inbox source file safely without following symlinks or hard
 * links, bounded to `LEGACY_INBOX_MAX_ADMIT_BYTES`, returning its bytes and
 * timestamps.
 */
function readLegacySourceFile(
  location: LegacyInboxLocation,
  source: string,
  workspacePath: string | null | undefined,
): { bytes: Buffer; atime: Date; mtime: Date } {
  const anchorRoot = isSamePath(location.base, workspacePath ?? "") ? undefined : workspacePath;
  let opened;
  if (descriptorWalkAvailable()) {
    opened = openSafeExistingSync(
      location.base,
      source,
      "file",
      "legacy_inbox_source_unsafe",
      "legacy_inbox_source_unreadable",
      anchorRoot,
    );
  } else {
    const physical = resolveSafeExistingPath(
      location.base,
      source,
      "file",
      "legacy_inbox_source_unsafe",
      "legacy_inbox_source_unreadable",
      anchorRoot,
    );
    if (!physical) {
      throw new Error("legacy_inbox_source_missing");
    }
    const step = openFileSync(physical, "legacy_inbox_source_unsafe", "legacy_inbox_source_unreadable");
    opened = step === "missing" ? null : step;
  }
  if (!opened || !opened.stats.isFile() || opened.stats.nlink > 1) {
    if (opened) {
      closeSync(opened.fd);
    }
    throw new Error("legacy_inbox_source_unsafe");
  }
  const atime = opened.stats.atime;
  const mtime = opened.stats.mtime;
  const bytes = readOpenedSync(opened, "legacy_inbox_source_unreadable", LEGACY_INBOX_MAX_ADMIT_BYTES);
  return { bytes, atime, mtime };
}

/**
 * Publish a verified copy inside `inboxFolder` under `candidateName`, never
 * over an existing file and never through a symlink. The copy is written to a
 * unique dotfile via `O_CREAT | O_EXCL | O_NOFOLLOW` inside the pinned inbox
 * folder, timestamped through its open descriptor, verified against `sha256`,
 * and hard-linked into place through the same pinned folder.
 */
function publishVerifiedCopy(
  inboxFolder: SpaceFolder,
  location: LegacyInboxLocation,
  source: string,
  workspacePath: string | null | undefined,
  sha256: string,
  candidateName: string,
): "published" | "exists" {
  const { bytes, atime, mtime } = readLegacySourceFile(location, source, workspacePath);
  if (sha256OfBytes(bytes) !== sha256) {
    throw new Error("legacy_inbox_copy_unverified");
  }
  const tempName = `.${candidateName}.${randomUUID()}.admitting`;
  const tempPath = inboxFolder.at(tempName);
  const destinationPath = inboxFolder.at(candidateName);
  let fd: number | null = null;
  let tempCreated = false;
  try {
    fd = openSync(tempPath, CREATE_NOFOLLOW_FLAGS);
    tempCreated = true;
    writeAll(fd, bytes);
    futimesSync(fd, atime, mtime);
    closeSync(fd);
    fd = null;
    try {
      linkSync(tempPath, destinationPath);
      return "published";
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST" || entryExistsNoFollow(inboxFolder, candidateName)) {
        return "exists";
      }
      // A filesystem without hard links: the non-following existence check above is the guard.
      renameSync(tempPath, destinationPath);
      tempCreated = false;
      return "published";
    }
  } finally {
    if (fd !== null) {
      closeSync(fd);
    }
    if (tempCreated) {
      try {
        unlinkSync(tempPath);
      } catch {
        // Already linked/renamed or removed.
      }
    }
  }
}

function sameContent(inboxFolder: SpaceFolder, candidateName: string, sha256: string): boolean {
  try {
    const opened = openFileSync(
      inboxFolder.at(candidateName),
      "legacy_inbox_target_unsafe",
      "legacy_inbox_target_unreadable",
    );
    if (opened === "missing") {
      return false;
    }
    if (!opened.stats.isFile() || opened.stats.nlink > 1) {
      closeSync(opened.fd);
      return false;
    }
    const bytes = readOpenedSync(opened, "legacy_inbox_target_unreadable", LEGACY_INBOX_MAX_ADMIT_BYTES);
    return sha256OfBytes(bytes) === sha256;
  } catch {
    return false;
  }
}

type WalkedEntry =
  | { kind: "blocked"; shown: string; why: string }
  | {
      kind: "file";
      route: string;
      location: LegacyInboxLocation;
      name: string;
      shown: string;
      source: string;
      size: number;
      sha256: string;
    };

/** Every non-dot entry of the Space's legacy inbox folders, hashed when admissible. */
function walkLegacyInboxes(
  locations: readonly LegacyInboxLocation[],
  workspacePath: string | null | undefined,
): WalkedEntry[] {
  const walked: WalkedEntry[] = [];
  for (const location of locations) {
    let names: string[];
    try {
      names = readdirSync(location.directory)
        .filter((name) => !name.startsWith("."))
        .toSorted();
    } catch {
      walked.push({ kind: "blocked", shown: location.display, why: "the folder could not be read" });
      continue;
    }
    for (const name of names) {
      const source = join(location.directory, name);
      const shown = `${location.display}/${name}`;
      try {
        const stat = lstatSync(source);
        if (stat.isSymbolicLink() || !stat.isFile()) {
          walked.push({
            kind: "blocked",
            shown,
            why: stat.isDirectory() ? "it is a folder, and only single files are admitted" : "it is not a regular file",
          });
          continue;
        }
        if (stat.size > LEGACY_INBOX_MAX_ADMIT_BYTES) {
          walked.push({ kind: "blocked", shown, why: "it is larger than 64 MiB" });
          continue;
        }
        const { bytes } = readLegacySourceFile(location, source, workspacePath);
        walked.push({
          kind: "file",
          route: location.route,
          location,
          name,
          shown,
          source,
          size: bytes.byteLength,
          sha256: sha256OfBytes(bytes),
        });
      } catch {
        walked.push({ kind: "blocked", shown, why: "it could not be read" });
      }
    }
  }
  return walked;
}

/**
 * What is left in this Space's legacy inbox folders, without changing
 * anything: files the ledger has never seen (`unadmitted`), and those it holds
 * back or cannot admit. All three empty means the Space is fully admitted.
 */
export function inspectLegacyInboxContent(
  row: LegacyInboxRow,
  registered: readonly LegacyInboxRow[],
): { unadmitted: LegacyInboxFile[]; held: LegacyInboxFile[]; blocked: LegacyInboxFile[] } {
  const result = {
    unadmitted: [] as LegacyInboxFile[],
    held: [] as LegacyInboxFile[],
    blocked: [] as LegacyInboxFile[],
  };
  const locations = legacyInboxLocations(row, registered);
  if (locations.length === 0) {
    return result;
  }
  const known = new Map(
    readLedger(row).entries.map((entry) => [ledgerKey(entry.route, entry.name, entry.sha256), entry]),
  );
  for (const entry of walkLegacyInboxes(locations, row.workspace_path)) {
    if (entry.kind === "blocked") {
      result.blocked.push({ path: entry.shown, why: entry.why });
      continue;
    }
    const seen = known.get(ledgerKey(entry.route, entry.name, entry.sha256));
    if (seen?.state === "admitted") {
      continue;
    }
    if (seen?.state === "held") {
      result.held.push({ path: entry.shown, why: seen.why ?? "it may already be in the Space" });
      continue;
    }
    result.unadmitted.push({ path: entry.shown, why: "not admitted yet" });
  }
  return result;
}

/**
 * Admit this Space's legacy inbox content into its active inbox. Idempotent:
 * a second pass copies nothing and records nothing new. Throws only when the
 * Space's own inbox or ledger cannot be used safely; a single file that cannot
 * be admitted is reported instead.
 */
export function admitLegacyInboxContent(
  row: LegacyInboxRow,
  registered: readonly LegacyInboxRow[],
  options: LegacyInboxAdmissionOptions = {},
): LegacyInboxReport {
  const report = emptyReport();
  const locations = legacyInboxLocations(row, registered);
  if (locations.length === 0) {
    return report;
  }
  const now = options.now ?? (() => new Date());
  const ledger = readLedger(row);
  const known = new Map(ledger.entries.map((entry) => [ledgerKey(entry.route, entry.name, entry.sha256), entry]));
  let ledgerChanged = false;
  let inboxFolder: SpaceFolder | null = null;
  const inboxDisplayBase = join(row.system_root, "memory", "inbox");
  const record = (
    file: Extract<WalkedEntry, { kind: "file" }>,
    state: LedgerEntry["state"],
    destination: string | null,
    why?: string,
  ) => {
    const entry: LedgerEntry = {
      route: file.route,
      name: file.name,
      sha256: file.sha256,
      size: file.size,
      state,
      destination: destination === null ? null : displayPath(row, destination),
      at: now().toISOString(),
      ...(why ? { why } : {}),
    };
    ledger.entries.push(entry);
    known.set(ledgerKey(entry.route, entry.name, entry.sha256), entry);
    ledgerChanged = true;
  };

  try {
    for (const file of walkLegacyInboxes(locations, row.workspace_path)) {
      if (file.kind === "blocked") {
        report.blocked.push({ path: file.shown, why: file.why });
        continue;
      }
      const seen = known.get(ledgerKey(file.route, file.name, file.sha256));
      if (seen?.state === "admitted") {
        continue;
      }
      if (seen?.state === "held") {
        report.held.push({ path: file.shown, why: seen.why ?? "it may already be in the Space" });
        continue;
      }
      const heldBecause = options.holdBack?.(file.name) ?? null;
      if (heldBecause) {
        record(file, "held", null, heldBecause);
        report.held.push({ path: file.shown, why: heldBecause });
        continue;
      }
      inboxFolder ??= openActiveInbox(row);
      let settled = false;
      for (const candidate of destinationNames(file.name, file.sha256)) {
        const destination = join(inboxDisplayBase, candidate);
        let outcome: "published" | "exists" = "exists";
        if (!entryExistsNoFollow(inboxFolder, candidate)) {
          try {
            outcome = publishVerifiedCopy(
              inboxFolder,
              file.location,
              file.source,
              row.workspace_path,
              file.sha256,
              candidate,
            );
          } catch {
            report.blocked.push({ path: file.shown, why: "its copy could not be written and verified" });
            settled = true;
            break;
          }
        }
        if (outcome === "published") {
          record(file, "admitted", destination);
          report.admitted.push({ from: file.shown, to: displayPath(row, destination) });
          settled = true;
          break;
        }
        // Something is already there. The same bytes mean this note was
        // admitted before (by hand, or by a pass that stopped before its
        // ledger write): record it. Anything else is a different note that
        // happens to share the name, so try the next name.
        if (sameContent(inboxFolder, candidate, file.sha256)) {
          record(file, "admitted", destination);
          report.recorded += 1;
          settled = true;
          break;
        }
      }
      if (!settled) {
        report.blocked.push({ path: file.shown, why: "the inbox already holds different files under its names" });
      }
    }
  } finally {
    inboxFolder?.close();
    if (ledgerChanged) {
      writeLedger(row, ledger);
    }
  }
  return report;
}

const FINDING_LIST_LIMIT = 5;

/**
 * The operator-facing finding for what a pass left behind, or null when
 * nothing is left. Worded for the person who has to act: which files, why,
 * and the two ways to clear it.
 */
export function legacyInboxFinding(
  row: Pick<MemorySystemRow, "slug" | "system_root" | "workspace_path">,
  report: Pick<LegacyInboxReport, "held" | "blocked">,
): { code: string; reason: string } | null {
  const left = [...report.held, ...report.blocked];
  if (left.length === 0) {
    return null;
  }
  const listed = left
    .slice(0, FINDING_LIST_LIMIT)
    .map((file) => `${file.path} (${file.why})`)
    .join("; ");
  const more = left.length > FINDING_LIST_LIMIT ? `; and ${left.length - FINDING_LIST_LIMIT} more` : "";
  const inbox = displayPath(row, join(row.system_root, "memory", "inbox"));
  return {
    code: LEGACY_INBOX_FINDING_CODE,
    reason:
      `${left.length} file(s) in an old inbox folder beside Memory Space ${JSON.stringify(row.slug)} ` +
      `are not in its inbox, so Engram cannot consolidate them: ${listed}${more}. ` +
      `For each, delete it if its content is already in the Space, or move it into ${inbox}/ to have it consolidated. ` +
      "This clears by itself once none are left.",
  };
}
