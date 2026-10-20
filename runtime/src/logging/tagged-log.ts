// Structured tagged logger. Wraps PluginLogger so every line emitted by
// orchestration, coordination and health-check code reaches the runtime log
// stream with a stable `key=value` shape that's grep-friendly and
// machine-parseable.
//
// Output shape:
//   [<component>] lvl=<level> evt=<event> job=<8-hex> run=<8-hex> task=<8-hex> session=<key> <free-form>
//
// Why this shape:
//   - One bracketed component prefix mirrors the existing `[plugins]`,
//     `[runtime]`, `[orch]`-style runtime log convention.
//   - key=value pairs are easy to grep (`grep ' job=474d0ec4'`), easy to
//     parse with awk/jq-after-split, and don't drown the line when fields
//     are missing.
//   - UUIDs are truncated to 8 chars so they fit on one screen line.
//     `logs_query` accepts either full ids or their emitted prefixes as filters.
//
// Dedup:
//   Each tick the orchestrator may detect the same condition for the same
//   job. `logDedup` keys on (component, evt, job, sig) and only emits a
//   line when the key changes or hasn't been logged in `repeatAfterMs`.
//   This stops the every-30s "idle coordinator" log spam
//   for hours in job 474d0ec4.

import type { PluginLogger } from "../plugins/types.js";
import { textFromUnknown } from "../shared/unknown-text.js";

export type LogLevel = "info" | "warn" | "error";

export interface LogFields {
  /** Short event slug, kebab-case. e.g. "idle-coordinator", "task-recovered". */
  evt: string;
  job?: string;
  run?: string;
  task?: string;
  session?: string;
  /** Any other key=value pairs to append. Values are coerced to string. */
  [key: string]: unknown;
}

/** Truncate a UUID to its leading 8 hex chars. Returns input as-is when not a UUID-shaped string. */
function shortId(value: unknown): string {
  if (typeof value !== "string") {
    return String(value);
  }
  // Accept hyphenated UUID or any string with at least 8 hex chars at the front.
  const m = value.match(/^([0-9a-fA-F]{8})[0-9a-fA-F-]*$/);
  return m ? m[1] : value;
}

/**
 * Escape a value for safe key=value rendering. Quotes when the value
 * contains spaces or =; collapses internal whitespace to single spaces so
 * a multi-line LLM message doesn't break journald line framing.
 */
function fmt(v: unknown): string {
  if (v === null || v === undefined) {
    return "";
  }
  const s = textFromUnknown(v).replace(/\s+/g, " ").trim();
  if (s.length === 0) {
    return '""';
  }
  if (/[\s="]/.test(s)) {
    return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  }
  return s;
}

function renderLine(component: string, level: LogLevel, fields: LogFields, msg?: string): string {
  const parts: string[] = [`[${component}]`, `lvl=${level}`, `evt=${fields.evt}`];
  if (fields.job !== undefined) {
    parts.push(`job=${shortId(fields.job)}`);
  }
  if (fields.run !== undefined) {
    parts.push(`run=${shortId(fields.run)}`);
  }
  if (fields.task !== undefined) {
    parts.push(`task=${shortId(fields.task)}`);
  }
  if (fields.session !== undefined) {
    parts.push(`session=${fmt(fields.session)}`);
  }
  // Custom kv (any keys beyond the well-known ones). Stable order by key
  // so two ticks of the same evt produce byte-identical prefixes -- this
  // is what makes dedup tractable.
  const wellKnown = new Set(["evt", "job", "run", "task", "session"]);
  for (const k of Object.keys(fields).toSorted()) {
    if (wellKnown.has(k)) {
      continue;
    }
    parts.push(`${k}=${fmt(fields[k])}`);
  }
  if (msg) {
    parts.push(fmt(msg));
  }
  return parts.join(" ");
}

export interface TaggedLogger {
  info(fields: LogFields, msg?: string): void;
  warn(fields: LogFields, msg?: string): void;
  error(fields: LogFields, msg?: string): void;
  /**
   * Emit only if the (evt, job, sig) tuple hasn't been logged within
   * `repeatAfterMs` (default 5min). Use for high-frequency tick detectors.
   * `sig` is an optional extra discriminator (e.g. pending task count) so
   * a transition (4 pending -> 3 pending) re-emits even within the window.
   */
  infoDedup(fields: LogFields & { sig?: string }, msg?: string, repeatAfterMs?: number): void;
}

// ---------------------------------------------------------------------------
// Global singleton for places that can't easily plumb api.logger
// ---------------------------------------------------------------------------

let globalBase: PluginLogger | null = null;

/**
 * Register the PluginLogger at init time so other modules (tools executed via
 * the tool registry, not via a service ctx) can grab a tagged logger without
 * threading `api` through every callsite.
 *
 * The sink is supplied rather than resolved here, and the supplier is currently
 * the plugin's entry, which hands back the very logger the runtime gave it.
 * That indirection exists only while the entry is still plugin-side; it is a
 * value passed in, never runtime code calling back into the plugin. Delete the
 * setter when the boot path moves and the sink can be resolved directly.
 */
export function setGlobalPluginLogger(logger: PluginLogger): void {
  globalBase = logger;
}

/** One logger per component while the sink stays the same, so `infoDedup` remembers across calls. */
const taggedLoggers = new Map<string, { base: PluginLogger | null; logger: TaggedLogger }>();

/**
 * Get a tagged logger bound to `component`. Falls back to console if the
 * global plugin logger hasn't been set yet (early-init paths, tests).
 *
 * The same component gets the same logger until the sink changes, so a
 * caller that asks at each event, `getTaggedLogger("x").infoDedup(...)`,
 * is deduplicated as one that holds its logger is. A fresh logger per call
 * had a fresh dedup memory per call, and so never deduplicated.
 */
export function getTaggedLogger(component: string): TaggedLogger {
  const cached = taggedLoggers.get(component);
  if (cached && cached.base === globalBase) {
    return cached.logger;
  }
  const base: PluginLogger = globalBase ?? {
    info: (m: string) => console.log(m),
    warn: (m: string) => console.warn(m),
    error: (m: string) => console.error(m),
  };
  const logger = createTaggedLogger(base, component);
  taggedLoggers.set(component, { base: globalBase, logger });
  return logger;
}

/**
 * Build a TaggedLogger bound to a component name. The underlying PluginLogger
 * is the same one the runtime passes to plugins; every configured log sink sees
 * the same provenance, just with structured content.
 */
export function createTaggedLogger(base: PluginLogger, component: string): TaggedLogger {
  const dedupCache = new Map<string, number>();
  const DEFAULT_REPEAT_MS = 5 * 60 * 1000;

  return {
    info(fields, msg) {
      base.info(renderLine(component, "info", fields, msg));
    },
    warn(fields, msg) {
      base.warn(renderLine(component, "warn", fields, msg));
    },
    error(fields, msg) {
      base.error(renderLine(component, "error", fields, msg));
    },
    infoDedup(fields, msg, repeatAfterMs = DEFAULT_REPEAT_MS) {
      const key = [fields.evt, fields.job ?? "-", fields.sig ?? "-"].join("|");
      const now = Date.now();
      const last = dedupCache.get(key);
      if (last && now - last < repeatAfterMs) {
        return;
      }
      dedupCache.set(key, now);
      // Strip `sig` from emitted line -- it's a dedup discriminator, not a real field.
      const { sig: _sig, ...rest } = fields;
      base.info(renderLine(component, "info", rest as LogFields, msg));
    },
  };
}
