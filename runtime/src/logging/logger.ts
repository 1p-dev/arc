import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Logger as TsLogger } from "tslog";
import { getCommandPathWithRootOptions } from "../cli/argv.js";
import type { PlayerOneConfig } from "../config/types.js";
import { POSIX_PLAYER_ONE_TMP_DIR, resolvePreferredPlayerOneTmpDir } from "../infra/tmp-player-one-dir.js";
import { readLoggingConfig } from "./config.js";
import type { ConsoleStyle } from "./console.js";
import { resolveEnvLogLevelOverride } from "./env-log-level.js";
import { type LogLevel, levelToMinLevel, levelToTslogMinLevel, normalizeLogLevel } from "./levels.js";
import { previousLogPartPath } from "./log-file-parts.js";
import { resolveNodeRequireFromMeta } from "./node-require.js";
import { loggingState, type RollingLogState } from "./state.js";
import { formatLocalIsoWithOffset } from "./timestamps.js";

type ProcessWithBuiltinModule = NodeJS.Process & {
  getBuiltinModule?: (id: string) => unknown;
};

function canUseNodeFs(): boolean {
  const getBuiltinModule = (process as ProcessWithBuiltinModule).getBuiltinModule;
  if (typeof getBuiltinModule !== "function") {
    return false;
  }
  try {
    return getBuiltinModule("fs") !== undefined;
  } catch {
    return false;
  }
}

const TEST_LOG_DIR_NAME = "player-one-test-logs";

/**
 * Where a vitest run's default log folder goes: inside the run's throwaway home
 * (`test/test-env.ts` sets PLAYER_ONE_TEST_HOME before any runtime module loads),
 * else a fixed folder of its own under the OS temp dir. Never the shared
 * /tmp/player-one, which a live install on the same host writes and prunes, so a
 * test's log lines can't land in (or age out) that install's logs.
 */
function resolveTestLogDir(): string | undefined {
  if (process.env.VITEST !== "true") {
    return undefined;
  }
  const testHome = process.env.PLAYER_ONE_TEST_HOME?.trim();
  return path.join(testHome || os.tmpdir(), TEST_LOG_DIR_NAME);
}

function resolveDefaultLogDir(): string {
  if (!canUseNodeFs()) {
    return POSIX_PLAYER_ONE_TMP_DIR;
  }
  return resolveTestLogDir() ?? resolvePreferredPlayerOneTmpDir();
}

function resolveDefaultLogFile(defaultLogDir: string): string {
  return canUseNodeFs() ? path.join(defaultLogDir, "player-one.log") : `${POSIX_PLAYER_ONE_TMP_DIR}/player-one.log`;
}

export const DEFAULT_LOG_DIR = resolveDefaultLogDir();
export const DEFAULT_LOG_FILE = resolveDefaultLogFile(DEFAULT_LOG_DIR); // legacy single-file path

const LOG_PREFIX = "player-one";
const LOG_SUFFIX = ".log";
const MAX_LOG_AGE_MS = 24 * 60 * 60 * 1000; // 24h
// At the cap the file is moved to its `.1` part and writing carries on, so a
// file and its part hold at most twice this (see rotateFullLogFile).
const DEFAULT_MAX_LOG_FILE_BYTES = 500 * 1024 * 1024; // 500 MB

const requireConfig = resolveNodeRequireFromMeta(import.meta.url);

export type LoggerSettings = {
  level?: LogLevel;
  file?: string;
  maxFileBytes?: number;
  consoleLevel?: LogLevel;
  consoleStyle?: ConsoleStyle;
};

type LogObj = { date?: Date } & Record<string, unknown>;

type ResolvedSettings = {
  level: LogLevel;
  file: string;
  maxFileBytes: number;
};
type InternalResolvedSettings = ResolvedSettings & {
  isDefaultRolling: boolean;
};
export type LoggerResolvedSettings = ResolvedSettings;
export type LogTransportRecord = Record<string, unknown>;
export type LogTransport = (logObj: LogTransportRecord) => void;

type LogWriteTarget = {
  file: string;
  currentFileBytes: number;
  warnedAboutSizeCap: boolean;
};

const externalTransports = new Set<LogTransport>();

function shouldSkipLoadConfigFallback(argv: string[] = process.argv): boolean {
  const [primary, secondary] = getCommandPathWithRootOptions(argv, 2);
  return primary === "config" && secondary === "validate";
}

function attachExternalTransport(logger: TsLogger<LogObj>, transport: LogTransport): void {
  logger.attachTransport((logObj: LogObj) => {
    if (!externalTransports.has(transport)) {
      return;
    }
    try {
      transport(logObj as LogTransportRecord);
    } catch {
      // never block on logging failures
    }
  });
}

function canUseSilentVitestFileLogFastPath(envLevel: LogLevel | undefined): boolean {
  return (
    process.env.VITEST === "true" &&
    process.env.PLAYER_ONE_TEST_FILE_LOG !== "1" &&
    !envLevel &&
    !loggingState.overrideSettings
  );
}

function resolveInternalSettings(): InternalResolvedSettings {
  if (!canUseNodeFs()) {
    return {
      level: "silent",
      file: DEFAULT_LOG_FILE,
      maxFileBytes: DEFAULT_MAX_LOG_FILE_BYTES,
      isDefaultRolling: false,
    };
  }

  const envLevel = resolveEnvLogLevelOverride();
  // Test runs default file logs to silent. Skip config reads and fallback load in the
  // common case to avoid pulling heavy config/schema stacks on startup.
  if (canUseSilentVitestFileLogFastPath(envLevel)) {
    return {
      level: "silent",
      file: defaultRollingPathForToday(),
      maxFileBytes: DEFAULT_MAX_LOG_FILE_BYTES,
      isDefaultRolling: true,
    };
  }

  let cfg: PlayerOneConfig["logging"] | undefined =
    (loggingState.overrideSettings as LoggerSettings | null) ?? readLoggingConfig();
  if (
    !cfg &&
    !shouldSkipLoadConfigFallback() &&
    !loggingState.resolvingLoggerSettings &&
    !loggingState.resolvingConsoleSettings
  ) {
    loggingState.resolvingLoggerSettings = true;
    try {
      const loaded = requireConfig?.("../config/config.js") as
        | {
            loadConfig?: () => PlayerOneConfig;
          }
        | undefined;
      cfg = loaded?.loadConfig?.().logging;
    } catch {
      cfg = undefined;
    } finally {
      loggingState.resolvingLoggerSettings = false;
    }
  }
  const defaultLevel =
    process.env.VITEST === "true" && process.env.PLAYER_ONE_TEST_FILE_LOG !== "1" ? "silent" : "info";
  const fromConfig = normalizeLogLevel(cfg?.level, defaultLevel);
  const level = envLevel ?? fromConfig;
  const isDefaultRolling = !cfg?.file;
  const file = cfg?.file ?? defaultRollingPathForToday();
  const maxFileBytes = resolveMaxLogFileBytes(cfg?.maxFileBytes);
  return { level, file, maxFileBytes, isDefaultRolling };
}

function settingsChanged(a: InternalResolvedSettings | null, b: InternalResolvedSettings): boolean {
  if (!a) {
    return true;
  }
  if (a.level !== b.level || a.maxFileBytes !== b.maxFileBytes || a.isDefaultRolling !== b.isDefaultRolling) {
    return true;
  }
  if (a.isDefaultRolling) {
    return path.dirname(a.file) !== path.dirname(b.file);
  }
  return a.file !== b.file;
}

export function isFileLogLevelEnabled(level: LogLevel): boolean {
  const resolvingConfig = loggingState.resolvingConsoleSettings || loggingState.resolvingLoggerSettings;
  const settings = (loggingState.cachedSettings as InternalResolvedSettings | null) ?? resolveInternalSettings();
  if (!loggingState.cachedSettings && !resolvingConfig) {
    loggingState.cachedSettings = settings;
  }
  if (settings.level === "silent") {
    return false;
  }
  return levelToMinLevel(level) <= levelToMinLevel(settings.level);
}

function resolveLogRecordDate(logObj: LogObj): Date {
  if (logObj.date instanceof Date && Number.isFinite(logObj.date.getTime())) {
    return logObj.date;
  }
  return new Date();
}

function resetRollingState(): void {
  const state = loggingState.rollingState;
  state.dir = "";
  state.tz = "";
  state.dayStartMs = Number.NaN;
  state.nextDayStartMs = Number.NaN;
  state.file = "";
  state.currentFileBytes = 0;
  state.warnedAboutSizeCap = false;
}

/**
 * Resolve the active daily rolling log file, caching local midnight bounds so
 * same-day writes pay only an in-memory timestamp range check (no fs syscalls).
 */
function ensureRollingTarget(dir: string, nowMs: number): RollingLogState {
  const state = loggingState.rollingState;
  const tz = process.env.TZ ?? "";
  if (state.dir === dir && state.tz === tz && nowMs >= state.dayStartMs && nowMs < state.nextDayStartMs) {
    return state;
  }
  const date = new Date(nowMs);
  const year = date.getFullYear();
  const month = date.getMonth();
  const day = date.getDate();
  const dayStartMs = new Date(year, month, day, 0, 0, 0, 0).getTime();
  const nextDayStartMs = new Date(year, month, day + 1, 0, 0, 0, 0).getTime();
  const file = path.join(dir, `${LOG_PREFIX}-${formatLocalDate(date)}${LOG_SUFFIX}`);

  fs.mkdirSync(dir, { recursive: true });
  pruneOldRollingLogs(dir, nowMs, file);

  state.dir = dir;
  state.tz = tz;
  state.dayStartMs = dayStartMs;
  state.nextDayStartMs = nextDayStartMs;
  state.file = file;
  state.currentFileBytes = getCurrentLogFileBytes(file);
  state.warnedAboutSizeCap = false;
  return state;
}

/**
 * Move a full log file aside so writing can carry on under its own name.
 * Returns false when the file could not be moved; the caller then drops the
 * line as before. Another process writing the same file may have moved it
 * already, so the real size is read first.
 */
function rotateFullLogFile(target: LogWriteTarget, payloadBytes: number, maxFileBytes: number, now: Date): boolean {
  const actualBytes = getCurrentLogFileBytes(target.file);
  if (actualBytes + payloadBytes <= maxFileBytes) {
    target.currentFileBytes = actualBytes;
    return true;
  }
  const previousPart = previousLogPartPath(target.file);
  try {
    fs.renameSync(target.file, previousPart);
  } catch {
    return false;
  }
  target.currentFileBytes = 0;
  target.warnedAboutSizeCap = false;
  const noticeLine = `${JSON.stringify({
    time: formatLocalIsoWithOffset(now),
    level: "warn",
    subsystem: "logging",
    message: `log file size cap reached; earlier lines moved to ${previousPart}, replacing the lines it held file=${target.file} maxFileBytes=${maxFileBytes}`,
  })}\n`;
  if (appendLogLine(target.file, noticeLine)) {
    target.currentFileBytes = Buffer.byteLength(noticeLine, "utf8");
  }
  return true;
}

function writeToTarget(target: LogWriteTarget, payload: string, maxFileBytes: number, now: Date): void {
  const payloadBytes = Buffer.byteLength(payload, "utf8");
  if (target.currentFileBytes + payloadBytes > maxFileBytes) {
    // After one failed move, drop lines without retrying the move on each one.
    if (target.warnedAboutSizeCap) {
      return;
    }
    if (rotateFullLogFile(target, payloadBytes, maxFileBytes, now)) {
      if (appendLogLine(target.file, payload)) {
        target.currentFileBytes += payloadBytes;
      }
      return;
    }
    target.warnedAboutSizeCap = true;
    const warningLine = JSON.stringify({
      time: formatLocalIsoWithOffset(now),
      level: "warn",
      subsystem: "logging",
      message: `log file size cap reached and the file could not be moved aside; suppressing writes file=${target.file} maxFileBytes=${maxFileBytes}`,
    });
    appendLogLine(target.file, `${warningLine}\n`);
    process.stderr.write(
      `[player-one] log file size cap reached and the file could not be moved aside; suppressing writes file=${target.file} maxFileBytes=${maxFileBytes}\n`,
    );
    return;
  }
  if (appendLogLine(target.file, payload)) {
    target.currentFileBytes += payloadBytes;
  }
}

function buildLogger(settings: InternalResolvedSettings): TsLogger<LogObj> {
  const logger = new TsLogger<LogObj>({
    name: "player-one",
    minLevel: levelToTslogMinLevel(settings.level),
    type: "hidden", // no ansi formatting
    // No caller position in `_meta.path`. tslog decides to capture one from its
    // DEFAULT pretty template, which names the file and line, even though a
    // `hidden` logger never renders that template: so every line paid for a
    // `new Error()` and a parse of its stack. Measured with this transport
    // (JSON line, appendFileSync), 79-95 us a line with the capture and 16-25 us
    // without. And it named nothing: a subsystem logger's position is always its
    // own `logToFile` call in `subsystem.ts`, which every captured line said. On a
    // starved 1-CPU tenant the boot's logging bursts held the loop for seconds,
    // and tslog's `getMeta` was a named frame in them (#824).
    hideLogPositionForProduction: true,
  });

  // Silent logging does not write files; skip all filesystem setup in this path.
  if (settings.level === "silent") {
    for (const transport of externalTransports) {
      attachExternalTransport(logger, transport);
    }
    return logger;
  }

  let resolveTarget: (nowMs: number) => LogWriteTarget;
  if (settings.isDefaultRolling) {
    const rollingDir = path.dirname(settings.file);
    const rollingTarget = ensureRollingTarget(rollingDir, Date.now());
    if (rollingTarget.currentFileBytes < settings.maxFileBytes) {
      rollingTarget.warnedAboutSizeCap = false;
    }
    resolveTarget = (nowMs) => ensureRollingTarget(rollingDir, nowMs);
  } else {
    fs.mkdirSync(path.dirname(settings.file), { recursive: true });
    // Clean up stale rolling logs when using a dated log filename.
    if (isRollingPath(settings.file)) {
      pruneOldRollingLogs(path.dirname(settings.file), Date.now(), settings.file);
    }
    const fixedTarget: LogWriteTarget = {
      file: settings.file,
      currentFileBytes: getCurrentLogFileBytes(settings.file),
      warnedAboutSizeCap: false,
    };
    resolveTarget = () => fixedTarget;
  }

  logger.attachTransport((logObj: LogObj) => {
    try {
      const now = resolveLogRecordDate(logObj);
      const target = resolveTarget(now.getTime());
      const time = formatLocalIsoWithOffset(now);
      const line = JSON.stringify({ ...logObj, time });
      writeToTarget(target, `${line}\n`, settings.maxFileBytes, now);
    } catch {
      // never block on logging failures
    }
  });
  for (const transport of externalTransports) {
    attachExternalTransport(logger, transport);
  }

  return logger;
}

function resolveMaxLogFileBytes(raw: unknown): number {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return Math.floor(raw);
  }
  return DEFAULT_MAX_LOG_FILE_BYTES;
}

function getCurrentLogFileBytes(file: string): number {
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
}

function appendLogLine(file: string, line: string): boolean {
  try {
    fs.appendFileSync(file, line, { encoding: "utf8" });
    return true;
  } catch {
    return false;
  }
}

export function getLogger(): TsLogger<LogObj> {
  const settings = resolveInternalSettings();
  const cachedLogger = loggingState.cachedLogger as TsLogger<LogObj> | null;
  const cachedSettings = loggingState.cachedSettings as InternalResolvedSettings | null;
  if (!cachedLogger || settingsChanged(cachedSettings, settings)) {
    loggingState.cachedLogger = buildLogger(settings);
    loggingState.cachedSettings = settings;
  }
  return loggingState.cachedLogger as TsLogger<LogObj>;
}

export function getChildLogger(bindings?: Record<string, unknown>, opts?: { level?: LogLevel }): TsLogger<LogObj> {
  const base = getLogger();
  const minLevel = opts?.level ? levelToTslogMinLevel(opts.level) : undefined;
  const name = bindings ? JSON.stringify(bindings) : undefined;
  return base.getSubLogger({
    name,
    minLevel,
    prefix: bindings ? [name ?? ""] : [],
  });
}

// Baileys expects a pino-like logger shape. Provide a lightweight adapter.
export function toPinoLikeLogger(logger: TsLogger<LogObj>, level: LogLevel): PinoLikeLogger {
  const buildChild = (bindings?: Record<string, unknown>) =>
    toPinoLikeLogger(
      logger.getSubLogger({
        name: bindings ? JSON.stringify(bindings) : undefined,
      }),
      level,
    );

  return {
    level,
    child: buildChild,
    trace: (...args: unknown[]) => logger.trace(...args),
    debug: (...args: unknown[]) => logger.debug(...args),
    info: (...args: unknown[]) => logger.info(...args),
    warn: (...args: unknown[]) => logger.warn(...args),
    error: (...args: unknown[]) => logger.error(...args),
    fatal: (...args: unknown[]) => logger.fatal(...args),
  };
}

export type PinoLikeLogger = {
  level: string;
  child: (bindings?: Record<string, unknown>) => PinoLikeLogger;
  trace: (...args: unknown[]) => void;
  debug: (...args: unknown[]) => void;
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
  fatal: (...args: unknown[]) => void;
};

export function getResolvedLoggerSettings(): LoggerResolvedSettings {
  const { level, file, maxFileBytes } = resolveInternalSettings();
  return { level, file, maxFileBytes };
}

// Test helpers
export function setLoggerOverride(settings: LoggerSettings | null) {
  loggingState.overrideSettings = settings;
  loggingState.cachedLogger = null;
  loggingState.cachedSettings = null;
  loggingState.cachedConsoleSettings = null;
  resetRollingState();
}

export function resetLogger() {
  loggingState.cachedLogger = null;
  loggingState.cachedSettings = null;
  loggingState.cachedConsoleSettings = null;
  loggingState.overrideSettings = null;
  resetRollingState();
}

export function registerLogTransport(transport: LogTransport): () => void {
  externalTransports.add(transport);
  const logger = loggingState.cachedLogger as TsLogger<LogObj> | null;
  if (logger) {
    attachExternalTransport(logger, transport);
  }
  return () => {
    externalTransports.delete(transport);
  };
}

export const __test__ = {
  shouldSkipLoadConfigFallback,
};

function formatLocalDate(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function defaultRollingPathForToday(): string {
  const today = formatLocalDate(new Date());
  return path.join(DEFAULT_LOG_DIR, `${LOG_PREFIX}-${today}${LOG_SUFFIX}`);
}

function isRollingPath(file: string): boolean {
  const base = path.basename(file);
  return (
    base.startsWith(`${LOG_PREFIX}-`) &&
    base.endsWith(LOG_SUFFIX) &&
    base.length === `${LOG_PREFIX}-YYYY-MM-DD${LOG_SUFFIX}`.length
  );
}

function pruneOldRollingLogs(dir: string, nowMs: number = Date.now(), activeFile?: string): void {
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    const cutoff = nowMs - MAX_LOG_AGE_MS;
    const normalizedActiveFile = activeFile ? path.normalize(activeFile) : undefined;
    for (const entry of entries) {
      if (!entry.isFile()) {
        continue;
      }
      if (!entry.name.startsWith(`${LOG_PREFIX}-`) || !entry.name.endsWith(LOG_SUFFIX)) {
        continue;
      }
      const fullPath = path.join(dir, entry.name);
      if (normalizedActiveFile && path.normalize(fullPath) === normalizedActiveFile) {
        continue;
      }
      try {
        const stat = fs.statSync(fullPath);
        if (stat.mtimeMs < cutoff) {
          fs.rmSync(fullPath, { force: true });
        }
      } catch {
        // ignore errors during pruning
      }
    }
  } catch {
    // ignore missing dir or read errors
  }
}
