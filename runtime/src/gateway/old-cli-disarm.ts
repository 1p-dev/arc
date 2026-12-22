import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { CLI_COMMAND_NAME, PLAYER_ONE_CLI_LAUNCHER } from "../canon/cli-launcher.js";
import { isPlayerOnePackageName } from "../canon/package-name.js";
import { isWithin, resolvePlayerOneConfigHome, resolvePlayerOneStateDir } from "../canon/paths.js";
import { resolveRequiredHomeDir } from "../infra/home-dir.js";
import { resolvePlayerOnePackageRootSync } from "../infra/player-one-root.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

/**
 * Older CLI packages whose default state directories (`~/.<name>`) may symlink
 * to the live `~/.1p` state directory on a converted install. Running any of
 * them against the live auth store rewrites `auth-profiles.json` in a legacy
 * fixed-payload shape that strips Arc's sections and machine sign-ins.
 */
export const OLD_CLI_NAMES = ["clawdbot", "moltbot", "moldbot", "openclaw"] as const;
export type OldCliName = (typeof OLD_CLI_NAMES)[number];

/** Marker placed inside the disarmed `dist/entry.js` stub for idempotency. */
export const OLD_CLI_DISARM_STUB_MARKER = "player-one-old-cli-disarm-stub";

export const OLD_CLI_DISARM_STUB_TEXT = [
  "#!/usr/bin/env node",
  `// ${OLD_CLI_DISARM_STUB_MARKER}`,
  `process.stderr.write("This is an older program; Player One replaced it. Use \`${CLI_COMMAND_NAME}\`.\\n");`,
  "process.exit(1);",
  "",
].join("\n");

export type OldCliDisarmEntry = {
  name: OldCliName;
  kind: "package" | "bin";
  /** Safe display label with no local filesystem paths (e.g. "clawdbot" or "clawdbot 2026.1.24-3"). */
  program: string;
  version?: string;
};

export type OldCliUnwritableReason =
  | "not_owned_by_user"
  | "running_as_root"
  | "outside_user_prefix"
  | "not_writable"
  | "outside_root"
  | "no_launcher";

export type OldCliUnwritableEntry = OldCliDisarmEntry & {
  reason: OldCliUnwritableReason;
};

export type OldCliDisarmReport = {
  checkedAt: number;
  activeNames: OldCliName[];
  disarmed: OldCliDisarmEntry[];
  alreadyDisarmed: OldCliDisarmEntry[];
  unwritable: OldCliUnwritableEntry[];
};

export type OldCliDisarmLogger = {
  info?: (message: string) => void;
  warn?: (message: string) => void;
};

export type OldCliDisarmOptions = {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  stateDir?: string;
  configHome?: string;
  /** Override global `node_modules` roots to inspect (tests). */
  nodeModulesRoots?: readonly string[];
  /** Override bin directories to inspect (tests). */
  binDirs?: readonly string[];
  /** Override the resolved `1p.mjs` launcher path (tests). */
  playerOneLauncherPath?: string | null;
  /** Override the running user's numeric uid (`null` disables POSIX uid check, e.g. on Windows). */
  uid?: number | null;
  /** Override `process.platform` (tests). */
  platform?: NodeJS.Platform;
  now?: () => number;
  log?: OldCliDisarmLogger;
};

const OLD_CLI_DISARM_STATE_KEY = Symbol.for("player-one.gateway.old-cli-disarm-report");

type DisarmStateHolder = {
  lastReport?: OldCliDisarmReport;
};

const stateHolder = resolveGlobalSingleton<DisarmStateHolder>(OLD_CLI_DISARM_STATE_KEY, () => ({}));

/** The most recent boot disarm report recorded in this process, if any. */
export function getLastOldCliDisarmReport(): OldCliDisarmReport | undefined {
  return stateHolder.lastReport;
}

/**
 * Distinct program names disarmed during this boot (for example `["clawdbot"]`),
 * in discovery order, with no local filesystem paths. Used by the operator
 * alert when a heal runs in the same boot.
 */
export function getDisarmedOldCliNamesThisBoot(): string[] {
  const report = stateHolder.lastReport;
  if (!report || report.disarmed.length === 0) {
    return [];
  }
  return [...new Set(report.disarmed.map((entry) => entry.name))];
}

/** Clear recorded boot disarm state (tests). */
export function resetOldCliDisarmReportForTests(): void {
  stateHolder.lastReport = undefined;
}

function lstatOrNull(target: string): fs.Stats | null {
  try {
    return fs.lstatSync(target);
  } catch {
    return null;
  }
}

function realpathOrNull(target: string): string | null {
  try {
    return fs.realpathSync(target);
  } catch {
    return null;
  }
}

function isWritableDirOrFile(target: string): boolean {
  try {
    fs.accessSync(target, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function readSmallNoFollowSync(target: string, maxBytes: number): string | null {
  const noFollow = fs.constants.O_NOFOLLOW ?? 0;
  let fd: number | undefined;
  try {
    fd = fs.openSync(target, fs.constants.O_RDONLY | noFollow);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      return null;
    }
    const len = Math.min(stat.size, maxBytes);
    const buf = Buffer.alloc(len);
    const bytesRead = fs.readSync(fd, buf, 0, len, 0);
    return buf.subarray(0, bytesRead).toString("utf8");
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error on read-only descriptor.
      }
    }
  }
}

function readPackageJsonMetadata(pkgDirReal: string): { name?: string; version?: string; escaped?: boolean } {
  const pkgJsonPath = path.join(pkgDirReal, "package.json");
  const stat = lstatOrNull(pkgJsonPath);
  if (!stat) {
    return {};
  }
  let targetToRead = pkgJsonPath;
  if (stat.isSymbolicLink()) {
    const resolved = realpathOrNull(pkgJsonPath);
    if (!resolved || !isWithin(pkgDirReal, resolved)) {
      return { escaped: true };
    }
    targetToRead = resolved;
  } else if (!stat.isFile()) {
    return {};
  }
  const text = readSmallNoFollowSync(targetToRead, 64 * 1024);
  if (!text) {
    return {};
  }
  try {
    const parsed = JSON.parse(text) as { name?: unknown; version?: unknown };
    return {
      ...(typeof parsed.name === "string" && parsed.name.trim() ? { name: parsed.name.trim() } : {}),
      ...(typeof parsed.version === "string" && parsed.version.trim() ? { version: parsed.version.trim() } : {}),
    };
  } catch {
    return {};
  }
}

function findNearestPackageJson(startFile: string): { pkgDir: string; name?: string; version?: string } | null {
  let current = path.dirname(startFile);
  for (let depth = 0; depth < 6; depth += 1) {
    const candidate = path.join(current, "package.json");
    const stat = lstatOrNull(candidate);
    if (stat?.isFile()) {
      const meta = readPackageJsonMetadata(current);
      return {
        pkgDir: current,
        ...(meta.name ? { name: meta.name } : {}),
        ...(meta.version ? { version: meta.version } : {}),
      };
    }
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }
  return null;
}

function formatProgramLabel(name: OldCliName, version?: string): string {
  return version ? `${name} ${version}` : name;
}

function defaultPlayerOneLauncherPath(): string | null {
  const packageRoot = resolvePlayerOnePackageRootSync({
    moduleUrl: import.meta.url,
    argv1: process.argv[1],
    cwd: process.cwd(),
  });
  if (!packageRoot) {
    return null;
  }
  const candidate = path.join(packageRoot, PLAYER_ONE_CLI_LAUNCHER);
  return realpathOrNull(candidate);
}

const POSIX_SYSTEM_ROOTS = new Set([
  "/",
  "/usr",
  "/usr/local",
  "/opt",
  "/bin",
  "/sbin",
  "/lib",
  "/lib64",
  "/etc",
  "/var",
]);

function resolveAllowedUserBases(params: {
  platform: NodeJS.Platform;
  homeDir: string;
  env: NodeJS.ProcessEnv;
  uid: number | null;
}): string[] {
  if (params.platform === "win32") {
    const winCandidates: string[] = [params.homeDir];
    for (const candidate of [params.env.USERPROFILE, params.env.APPDATA, params.env.LOCALAPPDATA]) {
      if (candidate?.trim()) {
        winCandidates.push(candidate.trim());
      }
    }
    return dedupeExistingDirs(winCandidates);
  }
  if (params.uid === 0) {
    return [];
  }
  const posixCandidates: string[] = [params.homeDir];
  for (const candidate of [params.env.NPM_CONFIG_PREFIX, params.env.npm_config_prefix, params.env.PNPM_HOME]) {
    if (candidate?.trim()) {
      posixCandidates.push(candidate.trim());
    }
  }
  const bases: string[] = [];
  for (const dir of dedupeExistingDirs(posixCandidates)) {
    if (POSIX_SYSTEM_ROOTS.has(dir)) {
      continue;
    }
    if (params.uid !== null) {
      const stat = lstatOrNull(dir);
      if (!stat || stat.uid === 0 || stat.uid !== params.uid) {
        continue;
      }
    }
    bases.push(dir);
  }
  return bases;
}

function isWithinAllowedUserBases(targetPath: string, allowedBases: readonly string[]): boolean {
  return allowedBases.some((base) => isWithin(base, targetPath));
}

function discoverNodeModulesRoots(
  homeDir: string,
  env: NodeJS.ProcessEnv,
  binDirs: readonly string[],
  platform: NodeJS.Platform,
): string[] {
  const candidates: string[] = [];
  for (const prefix of [env.NPM_CONFIG_PREFIX, env.npm_config_prefix]) {
    if (prefix?.trim()) {
      candidates.push(path.join(prefix.trim(), "lib", "node_modules"));
      candidates.push(path.join(prefix.trim(), "node_modules"));
    }
  }
  if (platform === "win32") {
    if (env.APPDATA?.trim()) {
      candidates.push(path.join(env.APPDATA.trim(), "npm", "node_modules"));
    }
    if (env.LOCALAPPDATA?.trim()) {
      candidates.push(path.join(env.LOCALAPPDATA.trim(), "npm", "node_modules"));
      candidates.push(path.join(env.LOCALAPPDATA.trim(), "pnpm", "global", "5", "node_modules"));
    }
  }
  candidates.push(path.join(homeDir, ".npm-global", "lib", "node_modules"));
  if (process.execPath) {
    candidates.push(path.resolve(path.dirname(process.execPath), "..", "lib", "node_modules"));
  }
  if (platform !== "win32") {
    candidates.push("/usr/local/lib/node_modules", "/usr/lib/node_modules");
  }
  for (const binDir of binDirs) {
    if (path.basename(binDir) === "bin") {
      candidates.push(path.resolve(binDir, "..", "lib", "node_modules"));
    }
  }
  return dedupeExistingDirs(candidates);
}

function discoverBinDirs(homeDir: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] {
  const rawPath = env.PATH ?? "";
  const candidates = rawPath
    .split(path.delimiter)
    .map((entry) => entry.trim())
    .filter(Boolean);
  candidates.push(path.join(homeDir, ".npm-global", "bin"));
  if (env.PNPM_HOME?.trim()) {
    candidates.push(env.PNPM_HOME.trim());
  }
  if (platform === "win32") {
    if (env.APPDATA?.trim()) {
      candidates.push(path.join(env.APPDATA.trim(), "npm"));
    }
    if (env.LOCALAPPDATA?.trim()) {
      candidates.push(path.join(env.LOCALAPPDATA.trim(), "pnpm"));
    }
  }
  return dedupeExistingDirs(candidates);
}

function dedupeExistingDirs(candidates: readonly string[]): string[] {
  const seen = new Set<string>();
  const dirs: string[] = [];
  for (const candidate of candidates) {
    const real = realpathOrNull(candidate);
    if (!real || seen.has(real)) {
      continue;
    }
    const stat = lstatOrNull(real);
    if (!stat?.isDirectory()) {
      continue;
    }
    seen.add(real);
    dirs.push(real);
  }
  return dirs;
}

/**
 * Find old CLI names whose default state directory (`~/.<name>`) resolves onto
 * the live Player One state directory or config home. Read-only: one `realpath`
 * per candidate name.
 */
export function findActiveOldCliNames(params: { homeDir: string; stateDir: string; configHome: string }): OldCliName[] {
  const liveTargets = new Set<string>();
  for (const candidate of [params.stateDir, params.configHome]) {
    const real = realpathOrNull(candidate);
    if (real) {
      liveTargets.add(real);
    }
  }
  if (liveTargets.size === 0) {
    return [];
  }
  const active: OldCliName[] = [];
  for (const name of OLD_CLI_NAMES) {
    const legacyDir = path.join(params.homeDir, `.${name}`);
    const real = realpathOrNull(legacyDir);
    if (real && liveTargets.has(real)) {
      active.push(name);
    }
  }
  return active;
}

function writeStubAtomic(distDir: string, entryPath: string, mode: number): void {
  const tmpPath = path.join(distDir, `.entry.js.disarm-tmp-${randomUUID()}`);
  const noFollow = fs.constants.O_NOFOLLOW ?? 0;
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | noFollow;
  const fd = fs.openSync(tmpPath, flags, mode);
  try {
    fs.writeFileSync(fd, OLD_CLI_DISARM_STUB_TEXT, "utf8");
    fs.fchmodSync(fd, mode);
  } catch (err) {
    try {
      fs.closeSync(fd);
    } catch {
      // Ignore close error during cleanup.
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore unlink error during cleanup.
    }
    throw err;
  }
  fs.closeSync(fd);
  try {
    fs.renameSync(tmpPath, entryPath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore unlink error during cleanup.
    }
    throw err;
  }
}

function inspectAndDisarmPackage(params: {
  rootReal: string;
  name: OldCliName;
  platform: NodeJS.Platform;
  uid: number | null;
  allowedUserBases: readonly string[];
  report: OldCliDisarmReport;
}): void {
  const { rootReal, name, platform, uid, allowedUserBases, report } = params;
  const pkgPath = path.join(rootReal, name);
  const pkgStat = lstatOrNull(pkgPath);
  if (!pkgStat) {
    return;
  }
  if (pkgStat.isSymbolicLink()) {
    const pkgTarget = realpathOrNull(pkgPath);
    if (!pkgTarget || !isWithin(rootReal, pkgTarget)) {
      report.unwritable.push({ name, kind: "package", program: name, reason: "outside_root" });
      return;
    }
  } else if (!pkgStat.isDirectory()) {
    return;
  }

  const pkgReal = realpathOrNull(pkgPath);
  if (!pkgReal || !isWithin(rootReal, pkgReal)) {
    report.unwritable.push({ name, kind: "package", program: name, reason: "outside_root" });
    return;
  }

  const meta = readPackageJsonMetadata(pkgReal);
  if (meta.escaped) {
    report.unwritable.push({ name, kind: "package", program: name, reason: "outside_root" });
    return;
  }
  if (isPlayerOnePackageName(meta.name)) {
    return;
  }

  const distPath = path.join(pkgReal, "dist");
  const distStat = lstatOrNull(distPath);
  if (!distStat) {
    return;
  }
  if (distStat.isSymbolicLink()) {
    report.unwritable.push({
      name,
      kind: "package",
      program: formatProgramLabel(name, meta.version),
      ...(meta.version ? { version: meta.version } : {}),
      reason: "outside_root",
    });
    return;
  }
  if (!distStat.isDirectory()) {
    return;
  }

  const entryPath = path.join(distPath, "entry.js");
  const entryStat = lstatOrNull(entryPath);
  if (!entryStat) {
    return;
  }
  const baseEntry: OldCliDisarmEntry = {
    name,
    kind: "package",
    program: formatProgramLabel(name, meta.version),
    ...(meta.version ? { version: meta.version } : {}),
  };

  if (entryStat.isSymbolicLink()) {
    report.unwritable.push({ ...baseEntry, reason: "outside_root" });
    return;
  }
  if (!entryStat.isFile()) {
    return;
  }

  const currentHead = readSmallNoFollowSync(entryPath, 1024);
  if (currentHead !== null && currentHead.includes(OLD_CLI_DISARM_STUB_MARKER)) {
    report.alreadyDisarmed.push(baseEntry);
    return;
  }

  if (platform !== "win32" && uid === 0) {
    report.unwritable.push({ ...baseEntry, reason: "running_as_root" });
    return;
  }
  if (
    platform !== "win32" &&
    uid !== null &&
    (entryStat.uid === 0 || entryStat.uid !== uid || distStat.uid === 0 || distStat.uid !== uid)
  ) {
    report.unwritable.push({ ...baseEntry, reason: "not_owned_by_user" });
    return;
  }
  if (!isWithinAllowedUserBases(entryPath, allowedUserBases)) {
    report.unwritable.push({ ...baseEntry, reason: "outside_user_prefix" });
    return;
  }
  if (!isWritableDirOrFile(distPath) || !isWritableDirOrFile(entryPath)) {
    report.unwritable.push({ ...baseEntry, reason: "not_writable" });
    return;
  }

  const disarmedPath = path.join(distPath, "entry.js.disarmed");
  const existingDisarmedStat = lstatOrNull(disarmedPath);
  if (existingDisarmedStat?.isSymbolicLink()) {
    report.unwritable.push({ ...baseEntry, reason: "outside_root" });
    return;
  }

  const mode = entryStat.mode & 0o777 || 0o755;
  try {
    fs.renameSync(entryPath, disarmedPath);
  } catch {
    report.unwritable.push({ ...baseEntry, reason: "not_writable" });
    return;
  }
  try {
    writeStubAtomic(distPath, entryPath, mode);
  } catch {
    // Roll back the rename so we never leave the package without an entry file.
    try {
      fs.renameSync(disarmedPath, entryPath);
    } catch {
      // Best-effort rollback.
    }
    report.unwritable.push({ ...baseEntry, reason: "not_writable" });
    return;
  }
  report.disarmed.push(baseEntry);
}

function targetLooksLikeOldCli(name: OldCliName, targetPath: string): boolean {
  const normalized = targetPath.split(path.sep).join("/");
  return normalized.includes(`/${name}/`) || normalized.endsWith(`/${name}`);
}

function inspectAndDisarmBin(params: {
  binDirReal: string;
  name: OldCliName;
  platform: NodeJS.Platform;
  uid: number | null;
  allowedUserBases: readonly string[];
  playerOneLauncherReal: string | null;
  report: OldCliDisarmReport;
}): void {
  const { binDirReal, name, platform, uid, allowedUserBases, playerOneLauncherReal, report } = params;
  const binPath = path.join(binDirReal, name);
  const binStat = lstatOrNull(binPath);
  if (!binStat) {
    return;
  }

  const binReal = realpathOrNull(binPath);
  if (playerOneLauncherReal && binReal === playerOneLauncherReal) {
    report.alreadyDisarmed.push({ name, kind: "bin", program: name });
    return;
  }

  if (binReal) {
    const nearestPkg = findNearestPackageJson(binReal);
    if (nearestPkg && isPlayerOnePackageName(nearestPkg.name)) {
      report.alreadyDisarmed.push({ name, kind: "bin", program: name });
      return;
    }
  }

  let version: string | undefined;
  let originalSymlinkTarget: string | undefined;
  if (binStat.isSymbolicLink()) {
    let rawTarget: string;
    try {
      rawTarget = fs.readlinkSync(binPath);
    } catch {
      return;
    }
    originalSymlinkTarget = rawTarget;
    const resolvedFromBin = path.resolve(binDirReal, rawTarget);
    const nearestPkg = binReal ? findNearestPackageJson(binReal) : null;
    const isOldPkgName =
      nearestPkg?.name !== undefined && (OLD_CLI_NAMES as readonly string[]).includes(nearestPkg.name);
    if (!isOldPkgName && !targetLooksLikeOldCli(name, resolvedFromBin)) {
      return;
    }
    version = nearestPkg?.version;
  } else if (binStat.isFile()) {
    const content = readSmallNoFollowSync(binPath, 8192);
    if (!content) {
      return;
    }
    if (content.includes(OLD_CLI_DISARM_STUB_MARKER)) {
      report.alreadyDisarmed.push({ name, kind: "bin", program: name });
      return;
    }
    if (!content.includes(`node_modules/${name}`) && !content.includes(`/${name}/dist/entry.js`)) {
      return;
    }
  } else {
    return;
  }

  const baseEntry: OldCliDisarmEntry = {
    name,
    kind: "bin",
    program: formatProgramLabel(name, version),
    ...(version ? { version } : {}),
  };

  const binDirStat = lstatOrNull(binDirReal);
  if (!binDirStat) {
    return;
  }
  if (platform !== "win32" && uid === 0) {
    report.unwritable.push({ ...baseEntry, reason: "running_as_root" });
    return;
  }
  if (
    platform !== "win32" &&
    uid !== null &&
    (binStat.uid === 0 || binStat.uid !== uid || binDirStat.uid === 0 || binDirStat.uid !== uid)
  ) {
    report.unwritable.push({ ...baseEntry, reason: "not_owned_by_user" });
    return;
  }
  if (!isWithinAllowedUserBases(binPath, allowedUserBases)) {
    report.unwritable.push({ ...baseEntry, reason: "outside_user_prefix" });
    return;
  }
  if (!isWritableDirOrFile(binDirReal)) {
    report.unwritable.push({ ...baseEntry, reason: "not_writable" });
    return;
  }
  if (!playerOneLauncherReal) {
    report.unwritable.push({ ...baseEntry, reason: "no_launcher" });
    return;
  }

  if (binStat.isFile()) {
    const disarmedBinPath = `${binPath}.disarmed`;
    if (lstatOrNull(disarmedBinPath)?.isSymbolicLink()) {
      report.unwritable.push({ ...baseEntry, reason: "outside_root" });
      return;
    }
    try {
      fs.renameSync(binPath, disarmedBinPath);
      fs.symlinkSync(playerOneLauncherReal, binPath);
    } catch {
      try {
        if (!lstatOrNull(binPath) && lstatOrNull(disarmedBinPath)) {
          fs.renameSync(disarmedBinPath, binPath);
        }
      } catch {
        // Best-effort rollback.
      }
      report.unwritable.push({ ...baseEntry, reason: "not_writable" });
      return;
    }
    report.disarmed.push(baseEntry);
    return;
  }

  // Preserve the original symlink target as `<bin>.disarmed` so an undo
  // (`mv <bin>.disarmed <bin>`) restores the exact link target.
  const disarmedBinPath = `${binPath}.disarmed`;
  const existingDisarmedStat = lstatOrNull(disarmedBinPath);
  if (existingDisarmedStat?.isDirectory()) {
    report.unwritable.push({ ...baseEntry, reason: "outside_root" });
    return;
  }
  let createdBackupLink = false;
  if (!existingDisarmedStat && originalSymlinkTarget !== undefined) {
    try {
      fs.symlinkSync(originalSymlinkTarget, disarmedBinPath);
      createdBackupLink = true;
    } catch {
      report.unwritable.push({ ...baseEntry, reason: "not_writable" });
      return;
    }
  }

  const tmpLink = path.join(binDirReal, `.${name}.disarm-tmp-${randomUUID()}`);
  try {
    fs.symlinkSync(playerOneLauncherReal, tmpLink);
    fs.renameSync(tmpLink, binPath);
  } catch {
    try {
      fs.unlinkSync(tmpLink);
    } catch {
      // Ignore cleanup failure.
    }
    if (createdBackupLink) {
      try {
        fs.unlinkSync(disarmedBinPath);
      } catch {
        // Ignore cleanup failure.
      }
    }
    report.unwritable.push({ ...baseEntry, reason: "not_writable" });
    return;
  }
  report.disarmed.push(baseEntry);
}

/**
 * Boot-time check for legacy CLIs (`clawdbot`, `moltbot`, `moldbot`, `openclaw`)
 * whose default state directory resolves to the live Player One state tree.
 *
 * Read-only when no legacy home link matches or when every matched install is
 * already disarmed. Disarms user-owned installs reversibly (preserving the
 * original entry as `entry.js.disarmed` and repointing bin links to `1p.mjs`),
 * never escalates privileges, never follows symlinks outside a `node_modules`
 * root, and never throws.
 */
export function checkAndDisarmOldClisAtBoot(options: OldCliDisarmOptions = {}): OldCliDisarmReport {
  const checkedAt = (options.now ?? Date.now)();
  const emptyReport = (): OldCliDisarmReport => ({
    checkedAt,
    activeNames: [],
    disarmed: [],
    alreadyDisarmed: [],
    unwritable: [],
  });

  try {
    const env = options.env ?? process.env;
    const homeDir = options.homeDir ?? resolveRequiredHomeDir(env);
    const stateDir = options.stateDir ?? resolvePlayerOneStateDir(env);
    const configHome = options.configHome ?? resolvePlayerOneConfigHome(env);
    const activeNames = findActiveOldCliNames({ homeDir, stateDir, configHome });
    const report: OldCliDisarmReport = {
      checkedAt,
      activeNames,
      disarmed: [],
      alreadyDisarmed: [],
      unwritable: [],
    };
    if (activeNames.length === 0) {
      stateHolder.lastReport = report;
      return report;
    }

    const platform = options.platform ?? process.platform;
    const uid =
      options.uid !== undefined
        ? options.uid
        : platform !== "win32" && typeof process.getuid === "function"
          ? process.getuid()
          : null;
    const allowedUserBases = resolveAllowedUserBases({ platform, homeDir, env, uid });
    const binDirs = options.binDirs ? dedupeExistingDirs(options.binDirs) : discoverBinDirs(homeDir, env, platform);
    const nodeModulesRoots = options.nodeModulesRoots
      ? dedupeExistingDirs(options.nodeModulesRoots)
      : discoverNodeModulesRoots(homeDir, env, binDirs, platform);
    const playerOneLauncherReal =
      options.playerOneLauncherPath !== undefined
        ? options.playerOneLauncherPath
          ? realpathOrNull(options.playerOneLauncherPath)
          : null
        : defaultPlayerOneLauncherPath();

    for (const rootReal of nodeModulesRoots) {
      for (const name of activeNames) {
        inspectAndDisarmPackage({ rootReal, name, platform, uid, allowedUserBases, report });
      }
    }
    for (const binDirReal of binDirs) {
      for (const name of activeNames) {
        inspectAndDisarmBin({ binDirReal, name, platform, uid, allowedUserBases, playerOneLauncherReal, report });
      }
    }

    stateHolder.lastReport = report;

    if (report.disarmed.length > 0) {
      const names = [...new Set(report.disarmed.map((entry) => entry.program))].join(",");
      options.log?.warn?.(
        `evt=old_cli_disarmed count=${report.disarmed.length} programs=${names} (original entries kept as entry.js.disarmed)`,
      );
    }
    if (report.unwritable.length > 0) {
      const summary = report.unwritable.map((entry) => `${entry.name}:${entry.kind}:${entry.reason}`).join(",");
      options.log?.warn?.(
        `evt=old_cli_disarm_skipped count=${report.unwritable.length} entries=${summary} (not modified; run with owner/root privileges to disarm system installs)`,
      );
    }
    return report;
  } catch (err) {
    options.log?.warn?.(`evt=old_cli_disarm_failed error=${err instanceof Error ? err.message : String(err)}`);
    const fallback = emptyReport();
    stateHolder.lastReport = fallback;
    return fallback;
  }
}
