export const ALLOWED_LOG_LEVELS = [
  "silent",
  "fatal",
  "error",
  "warn",
  "info",
  "debug",
  "trace",
] as const;

export type LogLevel = (typeof ALLOWED_LOG_LEVELS)[number];

export function tryParseLogLevel(level?: string): LogLevel | undefined {
  if (typeof level !== "string") {
    return undefined;
  }
  const candidate = level.trim();
  return ALLOWED_LOG_LEVELS.includes(candidate as LogLevel) ? (candidate as LogLevel) : undefined;
}

export function normalizeLogLevel(level?: string, fallback: LogLevel = "info") {
  return tryParseLogLevel(level) ?? fallback;
}

export function levelToMinLevel(level: LogLevel): number {
  // Internal verbosity rank (higher = more verbose). Used only for relative
  // comparisons such as "is debug enabled at the configured level". This is
  // NOT the tslog logLevelId scale -- use levelToTslogMinLevel for anything
  // handed to tslog's minLevel.
  const map: Record<LogLevel, number> = {
    fatal: 0,
    error: 1,
    warn: 2,
    info: 3,
    debug: 4,
    trace: 5,
    silent: Number.POSITIVE_INFINITY,
  };
  return map[level];
}

export function levelToTslogMinLevel(level: LogLevel): number {
  // tslog logLevelIds: silly=0, trace=1, debug=2, info=3, warn=4, error=5,
  // fatal=6; minLevel keeps entries with id >= minLevel. Feeding the internal
  // verbosity rank above into tslog inverted the scale for every level except
  // info: "debug" became warn-and-above and "warn" became debug-and-above.
  const map: Record<LogLevel, number> = {
    trace: 1,
    debug: 2,
    info: 3,
    warn: 4,
    error: 5,
    fatal: 6,
    silent: Number.POSITIVE_INFINITY,
  };
  return map[level];
}
