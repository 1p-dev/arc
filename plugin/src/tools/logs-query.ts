// logs_query -- read journald entries written by the plugin's structured
// logger and return them as JSON. The plugin emits each line through its
// PluginLogger; on bare-metal hosts (mai, host.example.com) those land in journald
// under `openclaw-gateway.service` and are readable via
// `journalctl --user -u openclaw-gateway -o json`.
//
// Filtering happens in two layers:
//   1. journalctl-side: --since narrows the time window so we don't
//      stream gigabytes of history into Node.
//   2. our-side: parse each MESSAGE field, extract the `[component]`
//      prefix and `key=value` tokens, and match the user's filters.
//
// The tool deliberately does not shell out with user-supplied strings as
// arguments to journalctl beyond the --since flag (an ISO timestamp).
// All other filters are applied in JS, so a malicious agent cannot inject
// journalctl flags via the `job=` parameter.

import { spawn } from "node:child_process";
import { LogsQueryInput } from "../tool-schemas.js";

const JOURNALCTL_UNIT = "openclaw-gateway";
const DEFAULT_SINCE = "1h";
const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 500;

interface ParsedLine {
  ts: string;
  level: "info" | "warn" | "error" | "unknown";
  component?: string;
  evt?: string;
  job?: string;
  run?: string;
  task?: string;
  session?: string;
  /** Any remaining key=value pairs not in the well-known set. */
  fields: Record<string, string>;
  /** Trailing free-form message after the kv pairs. */
  message?: string;
  /** The original MESSAGE line for completeness; truncated to 1 KB. */
  raw: string;
}

function normaliseSince(input: string | undefined): string {
  if (!input) return DEFAULT_SINCE;
  const trimmed = input.trim();
  // ISO 8601 with a Z or +HH:MM
  if (/^\d{4}-\d{2}-\d{2}T/.test(trimmed)) {
    return trimmed.replace("T", " ").replace(/(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})$/, "");
  }
  // Relative duration: 30m / 2h / 1d / 90s. journalctl understands "30 min ago", "2h ago".
  const m = trimmed.match(/^(\d+)\s*(s|sec|m|min|h|hour|d|day)s?$/i);
  if (m) {
    const n = m[1];
    const unit = m[2].toLowerCase();
    const word =
      unit.startsWith("s") ? (n === "1" ? "second" : "seconds")
      : unit.startsWith("m") && !unit.startsWith("min") ? (n === "1" ? "minute" : "minutes")
      : unit.startsWith("min") ? (n === "1" ? "minute" : "minutes")
      : unit.startsWith("h") ? (n === "1" ? "hour" : "hours")
      : (n === "1" ? "day" : "days");
    return `${n} ${word} ago`;
  }
  // Fallback: hand the raw value to journalctl; it accepts many formats.
  return trimmed;
}

/**
 * Split a key=value pair body. Values may be bare tokens (`job=474d0ec4`)
 * or quoted with backslash escapes (`detail="a quoted, value"`). Mirrors
 * the encoding emitted by `fmt()` in log.ts.
 */
function parseKv(body: string): { kv: Record<string, string>; trailing: string } {
  const kv: Record<string, string> = {};
  let i = 0;
  const len = body.length;
  while (i < len) {
    // skip spaces
    while (i < len && body[i] === " ") i++;
    // read key
    const keyStart = i;
    while (i < len && body[i] !== "=" && body[i] !== " ") i++;
    if (i >= len || body[i] !== "=") {
      // Reached a non-kv token -- treat the rest as the trailing message.
      return { kv, trailing: body.slice(keyStart).trim() };
    }
    const key = body.slice(keyStart, i);
    i++; // skip =
    // read value
    let value: string;
    if (body[i] === '"') {
      i++;
      let buf = "";
      while (i < len && body[i] !== '"') {
        if (body[i] === "\\" && i + 1 < len) {
          buf += body[i + 1];
          i += 2;
        } else {
          buf += body[i];
          i++;
        }
      }
      i++; // skip closing "
      value = buf;
    } else {
      const valStart = i;
      while (i < len && body[i] !== " ") i++;
      value = body.slice(valStart, i);
    }
    kv[key] = value;
  }
  return { kv, trailing: "" };
}

function parseLine(raw: string, ts: string, priority: string | undefined): ParsedLine | null {
  // Match the structured prefix: [<component>] lvl=<level> ...
  const m = raw.match(/^\[([^\]]+)\]\s+(.*)$/);
  if (!m) return null;
  const component = m[1];
  const body = m[2];
  const { kv, trailing } = parseKv(body);
  if (!kv.lvl || !kv.evt) return null; // Not one of ours; skip.

  // Derive level from kv.lvl, falling back to journald priority. journald
  // priority: 6=info, 4=warn, 3=err.
  const lvlFromKv = kv.lvl === "info" || kv.lvl === "warn" || kv.lvl === "error" ? kv.lvl : undefined;
  const lvlFromPrio =
    priority === "3" ? "error" : priority === "4" ? "warn" : priority === "6" ? "info" : undefined;
  const level = (lvlFromKv ?? lvlFromPrio ?? "unknown") as ParsedLine["level"];

  const wellKnown = new Set(["lvl", "evt", "job", "run", "task", "session"]);
  const fields: Record<string, string> = {};
  for (const k of Object.keys(kv)) {
    if (!wellKnown.has(k)) fields[k] = kv[k];
  }

  return {
    ts,
    level,
    component,
    evt: kv.evt,
    job: kv.job,
    run: kv.run,
    task: kv.task,
    session: kv.session,
    fields,
    message: trailing || undefined,
    raw: raw.length > 1024 ? raw.slice(0, 1024) + "…" : raw,
  };
}

interface Filters {
  job?: string;
  run?: string;
  task?: string;
  component?: string;
  evt?: string;
  level?: "info" | "warn" | "error";
}

const LEVEL_ORDER: Record<string, number> = { error: 3, warn: 2, info: 1, unknown: 0 };

/** Match by exact value or 8-char prefix (the form the structured logger emits). */
function matchesId(filter: string | undefined, value: string | undefined): boolean {
  if (!filter) return true;
  if (!value) return false;
  if (filter === value) return true;
  const prefix = filter.slice(0, 8).toLowerCase();
  return value.toLowerCase().startsWith(prefix);
}

function applyFilters(line: ParsedLine, f: Filters): boolean {
  if (f.component && line.component !== f.component) return false;
  if (f.evt && line.evt !== f.evt) return false;
  if (!matchesId(f.job, line.job)) return false;
  if (!matchesId(f.run, line.run)) return false;
  if (!matchesId(f.task, line.task)) return false;
  if (f.level) {
    const min = LEVEL_ORDER[f.level] ?? 0;
    const got = LEVEL_ORDER[line.level] ?? 0;
    if (got < min) return false;
  }
  return true;
}

async function runJournalctl(since: string): Promise<{ stdout: string; stderr: string; code: number }> {
  return new Promise((resolve) => {
    // --user-unit + --user reads the per-user systemd journal where the
    // gateway runs on mai/host.example.com. On systems without journald (Docker, K8s
    // pods), spawn() will succeed but journalctl will error out with
    // "No journal files were opened" -- captured in stderr and surfaced.
    const proc = spawn(
      "journalctl",
      ["--user", "-u", JOURNALCTL_UNIT, "-o", "json", "--since", since, "--no-pager"],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    proc.stdout.on("data", (chunk) => { stdout += chunk.toString("utf-8"); });
    proc.stderr.on("data", (chunk) => { stderr += chunk.toString("utf-8"); });
    proc.on("error", (err) => {
      resolve({ stdout: "", stderr: err.message, code: -1 });
    });
    proc.on("close", (code) => {
      resolve({ stdout, stderr, code: code ?? -1 });
    });
  });
}

export function createLogsQueryTool() {
  return {
    name: "logs_query",
    label: "Query Plugin Logs",
    description:
      "Read structured plugin log lines from journald (gateway service). Filter by job, run, task, component, event, or level. Useful for diagnosing why a coordinator stalled, why a task was retried, or what the orchestrator decided on a given tick. Bare-metal hosts only -- containerised deploys log to stdout instead.",
    parameters: LogsQueryInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const p = params as {
        job?: string;
        run?: string;
        task?: string;
        component?: string;
        evt?: string;
        level?: "info" | "warn" | "error";
        since?: string;
        limit?: number;
      };

      const since = normaliseSince(p.since);
      const limit = Math.min(Math.max(p.limit ?? DEFAULT_LIMIT, 1), MAX_LIMIT);
      const { stdout, stderr, code } = await runJournalctl(since);

      if (code !== 0 && !stdout) {
        return {
          content: [{
            type: "text",
            text: JSON.stringify(
              {
                error: "journalctl unavailable",
                code,
                stderr: stderr.slice(0, 500),
                hint: "logs_query reads systemd journal entries; this host may be container-based. Use the host's container log surface instead (kubectl logs / docker logs).",
              },
              null,
              2,
            ),
          }],
        };
      }

      const filters: Filters = {
        job: p.job,
        run: p.run,
        task: p.task,
        component: p.component,
        evt: p.evt,
        level: p.level,
      };

      const matches: ParsedLine[] = [];
      // Walk newest-first: journalctl writes oldest-first to stdout, so we
      // collect everything then slice the tail. The since window keeps the
      // working set bounded.
      for (const raw of stdout.split("\n")) {
        if (!raw) continue;
        let entry: any;
        try { entry = JSON.parse(raw); } catch { continue; }
        const message = typeof entry.MESSAGE === "string" ? entry.MESSAGE : "";
        if (!message) continue;
        // realtime timestamp is in microseconds since epoch
        const tsMicro = entry.__REALTIME_TIMESTAMP;
        const ts = tsMicro ? new Date(Number(tsMicro) / 1000).toISOString() : "";
        const parsed = parseLine(message, ts, entry.PRIORITY);
        if (!parsed) continue;
        if (!applyFilters(parsed, filters)) continue;
        matches.push(parsed);
      }

      const tail = matches.slice(-limit);

      return {
        content: [{
          type: "text",
          text: JSON.stringify(
            {
              source: `journalctl --user -u ${JOURNALCTL_UNIT}`,
              since,
              filters,
              totalMatched: matches.length,
              returned: tail.length,
              entries: tail,
            },
            null,
            2,
          ),
        }],
      };
    },
  };
}
