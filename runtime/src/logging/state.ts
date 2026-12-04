import { resolveGlobalSingleton } from "../shared/global-singleton.js";

// Shared across ESM and CJS module instances (e.g., createRequire fallback under tsx)
// so re-entrancy guards hold across module-loader boundaries.
const resolvingFlags = resolveGlobalSingleton(Symbol.for("player-one.logging.resolving-flags"), () => ({
  console: false,
  logger: false,
}));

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
