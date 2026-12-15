import { resolveGlobalSingleton } from "../shared/global-singleton.js";

export type RollingLogState = {
  dir: string;
  tz: string;
  dayStartMs: number;
  nextDayStartMs: number;
  file: string;
  currentFileBytes: number;
  warnedAboutSizeCap: boolean;
};

// Shared across ESM and CJS module instances (e.g., createRequire fallback under tsx)
// so re-entrancy guards hold across module-loader boundaries.
const resolvingFlags = resolveGlobalSingleton(Symbol.for("player-one.logging.resolving-flags"), () => ({
  console: false,
  logger: false,
}));

// Shared across module instances so every writer (subsystem, service, console,
// plugin SDK) rolls and tracks the active daily file through one state.
const sharedRollingState = resolveGlobalSingleton<RollingLogState>(
  Symbol.for("player-one.logging.rolling-state"),
  () => ({
    dir: "",
    tz: "",
    dayStartMs: Number.NaN,
    nextDayStartMs: Number.NaN,
    file: "",
    currentFileBytes: 0,
    warnedAboutSizeCap: false,
  }),
);

export const loggingState = {
  cachedLogger: null as unknown,
  cachedSettings: null as unknown,
  cachedConsoleSettings: null as unknown,
  overrideSettings: null as unknown,
  invalidEnvLogLevelValue: null as string | null,
  consolePatched: false,
  forceConsoleToStderr: false,
  consoleTimestampPrefix: false,
  consoleSubsystemFilter: null as string[] | null,
  rollingState: sharedRollingState,
  get resolvingConsoleSettings(): boolean {
    return resolvingFlags.console;
  },
  set resolvingConsoleSettings(value: boolean) {
    resolvingFlags.console = value;
  },
  get resolvingLoggerSettings(): boolean {
    return resolvingFlags.logger;
  },
  set resolvingLoggerSettings(value: boolean) {
    resolvingFlags.logger = value;
  },
  streamErrorHandlersInstalled: false,
  rawConsole: null as {
    log: typeof console.log;
    info: typeof console.info;
    warn: typeof console.warn;
    error: typeof console.error;
  } | null,
};
