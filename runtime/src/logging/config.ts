import fs from "node:fs";
import { resolveConfigPath } from "../config/paths.js";
import type { PlayerOneConfig } from "../config/types.js";
import { parseJsonWithJson5Fallback } from "../utils/parse-json-compat.js";

type LoggingConfig = PlayerOneConfig["logging"];

// G1 patch (turn-timing follow-up): this function runs on EVERY log emission
// (getConsoleSettings -> resolveConsoleSettings -> readLoggingConfig), and a
// CPU profile showed the repeated readFileSync + JSON5 parse of the full
// config file dominating runtime busy time (~25%). Cache the parsed logging
// section in a single module-level entry validated against the file's
// mtime + size on every call: a stat per log line instead of a parse. Any
// write to the config invalidates on the next read, so there is no staleness
// window and no flush to coordinate. Theoretical miss: a same-millisecond
// rewrite with identical byte size; config edits do not do that.
let cached: {
  path: string;
  mtimeMs: number;
  size: number;
  value: LoggingConfig | undefined;
} | null = null;

export function readLoggingConfig(): LoggingConfig | undefined {
  const configPath = resolveConfigPath();
  try {
    const stat = fs.statSync(configPath, { throwIfNoEntry: false });
    if (!stat) {
      cached = null;
      return undefined;
    }
    if (cached && cached.path === configPath && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return cached.value;
    }
    const raw = fs.readFileSync(configPath, "utf-8");
    // JSON first: the config is written as JSON, and this runs once per config
    // change on the first log line after it.
    const parsed = parseJsonWithJson5Fallback(raw) as { logging?: unknown } | null;
    const logging = parsed?.logging;
    const value =
      !logging || typeof logging !== "object" || Array.isArray(logging) ? undefined : (logging as LoggingConfig);
    cached = { path: configPath, mtimeMs: stat.mtimeMs, size: stat.size, value };
    return value;
  } catch {
    cached = null;
    return undefined;
  }
}
