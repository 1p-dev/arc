/**
 * The event one logged argument records, for `logs_query`.
 *
 * Events reach the log in three shapes, and a filter by event has to find all
 * of them:
 *
 *   [orch] lvl=info evt=tick job=...     a tagged logger's line
 *   evt=compaction_idle_check outcome=.. a subsystem logger's line, with or
 *                                        without a bracketed name of its own
 *   { evt: "pins-inherited", ... }       the fields object of a subsystem logger
 */

import { textFromUnknown } from "../../shared/unknown-text.js";

const MAX_CUSTOM_FIELDS = 24;
const EVENT_LINE = /^(?:\[([^\]]+)\]\s+)?((?:lvl|evt)=.*)$/s;
const WELL_KNOWN = new Set(["lvl", "evt", "job", "run", "task", "session"]);

export type LogEvent = {
  evt: string;
  component?: string;
  level?: string;
  job?: string;
  run?: string;
  task?: string;
  session?: string;
  fields: Record<string, string>;
  /** The free text after the fields, when there is any. */
  text?: string;
  /** The line as it was logged; absent for a fields object. */
  line?: string;
};

/** Parse leading `key=value` pairs, quoted values included, and the free text after them. */
function parseKv(body: string): { kv: Record<string, string>; trailing: string } {
  const kv: Record<string, string> = {};
  let i = 0;
  while (i < body.length) {
    while (i < body.length && body[i] === " ") {
      i += 1;
    }
    const keyStart = i;
    while (i < body.length && body[i] !== "=" && body[i] !== " ") {
      i += 1;
    }
    if (i >= body.length || body[i] !== "=") {
      return { kv, trailing: body.slice(keyStart).trim() };
    }
    const key = body.slice(keyStart, i);
    i += 1;
    let value = "";
    if (body[i] === '"') {
      i += 1;
      while (i < body.length && body[i] !== '"') {
        if (body[i] === "\\" && i + 1 < body.length) {
          value += body[i + 1];
          i += 2;
        } else {
          value += body[i] ?? "";
          i += 1;
        }
      }
      if (body[i] === '"') {
        i += 1;
      }
    } else {
      const valueStart = i;
      while (i < body.length && body[i] !== " ") {
        i += 1;
      }
      value = body.slice(valueStart, i);
    }
    if (key) {
      kv[key] = value;
    }
  }
  return { kv, trailing: "" };
}

function eventFrom(values: Record<string, string>): LogEvent | undefined {
  if (!values.evt) {
    return undefined;
  }
  return {
    evt: values.evt,
    level: values.lvl,
    job: values.job,
    run: values.run,
    task: values.task,
    session: values.session,
    fields: Object.fromEntries(
      Object.entries(values)
        .filter(([key]) => !WELL_KNOWN.has(key))
        .slice(0, MAX_CUSTOM_FIELDS),
    ),
  };
}

function readEventLine(line: string): LogEvent | undefined {
  const match = EVENT_LINE.exec(line);
  if (!match) {
    return undefined;
  }
  const { kv, trailing } = parseKv(match[2] ?? "");
  const event = eventFrom(kv);
  return event ? { ...event, component: match[1], text: trailing || undefined, line } : undefined;
}

function readEventFields(value: object): LogEvent | undefined {
  if (typeof (value as { evt?: unknown }).evt !== "string") {
    return undefined;
  }
  const values = Object.entries(value).filter(([, entry]) => entry !== null && entry !== undefined);
  return eventFrom(Object.fromEntries(values.map(([key, entry]) => [key, textFromUnknown(entry)])));
}

/** The event this argument of a log record carries, or undefined when it carries none. */
export function readLogEvent(value: unknown): LogEvent | undefined {
  if (typeof value === "string") {
    return readEventLine(value);
  }
  return value && typeof value === "object" && !Array.isArray(value) ? readEventFields(value) : undefined;
}
