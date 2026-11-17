/**
 * Every refusal a `memory_accounts.*` or `fold_sources.*` method answers is
 * logged once, here, with its code: these methods answer a refusal in the
 * payload, so the handler is where it is handled. On mai (17 Nov 2026) four
 * Fold account adds failed after 13.5 s each on Fold's `identity-unavailable`,
 * and the log said only `res ✗ memory_accounts.add 13437ms`.
 *
 * The line carries the code, the provider's own code and status, how long the
 * call took, the provider, the host of an address being added and the id the
 * call names. Never a key, a credential reference, the refusal's sentence or
 * the request's other fields: a value is logged only in the shape it should
 * have. A refusal is a warning; the fallback for a failure nothing named is
 * an error, with its sentence redacted.
 */

import { redactSensitiveText } from "../../logging/redact.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { createTaggedLogger, type LogFields, type TaggedLogger } from "../../logging/tagged-log.js";
import type { GatewayRequestHandlers, RespondFn } from "./types.js";

export type RefusalLog = {
  /** The line's `[component]` and the subsystem's last part. */
  component: string;
  /** The `evt=` name: never renamed once shipped. */
  event: string;
  /** The code `rpcError` gives a failure that carried none of its own. */
  faultCode: string;
  /** The parameter holding an address, whose host alone is logged. */
  addressParam: string;
  /** The log field for the id a call names, and the parameters it can come in. */
  id: { field: string; params: readonly string[] };
};

export const MEMORY_ACCOUNTS_REFUSALS: RefusalLog = {
  component: "memory-accounts",
  event: "memory-account-refused",
  faultCode: "memory_accounts_failed",
  addressParam: "url",
  id: { field: "account", params: ["id", "account"] },
};

export const FOLD_SOURCES_REFUSALS: RefusalLog = {
  component: "fold-sources",
  event: "fold-source-refused",
  faultCode: "fold_sources_failed",
  addressParam: "endpointUrl",
  id: { field: "source", params: ["id"] },
};

/** The refusal details worth a log line: codes, a status and a time, never text. */
const DETAIL_FIELDS = ["foldCode", "foldStatus", "cause", "elapsedMs"] as const;

const ID_SHAPE = /^[a-z0-9-]{1,40}:[A-Za-z0-9:-]{1,80}$/;
const PROVIDER_SHAPE = /^[a-z0-9-]{1,40}$/;

const loggers = new Map<string, TaggedLogger>();
function log(component: string): TaggedLogger {
  let logger = loggers.get(component);
  if (!logger) {
    logger = createTaggedLogger(createSubsystemLogger(`gateway/${component}`), component);
    loggers.set(component, logger);
  }
  return logger;
}

function recordOf(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function shortText(value: unknown, most: number): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim().slice(0, most) : undefined;
}

/** A value only in the shape it should have, so nothing pasted in its place is logged. */
function shaped(value: unknown, shape: RegExp): string | undefined {
  return typeof value === "string" && shape.test(value) ? value : undefined;
}

/** The host of an address, and nothing when it is not one: the raw text is never logged. */
function hostOf(url: unknown): string | undefined {
  if (typeof url !== "string") {
    return undefined;
  }
  try {
    return new URL(url.trim()).host || undefined;
  } catch {
    return undefined;
  }
}

function refusalFields(spec: RefusalLog, method: string, params: unknown, payload: unknown, ms: number): LogFields {
  const body = recordOf(payload);
  const details = recordOf(body.details);
  const asked = recordOf(params);
  const fields: LogFields = { evt: spec.event, method, code: shortText(body.error, 80) ?? "none" };
  for (const key of DETAIL_FIELDS) {
    const value = details[key];
    if (typeof value === "string" || typeof value === "number") {
      fields[key] = typeof value === "string" ? value.slice(0, 80) : value;
    }
  }
  const provider = shaped(asked.provider, PROVIDER_SHAPE);
  const host = hostOf(asked[spec.addressParam]);
  const id = spec.id.params.map((param) => shaped(asked[param], ID_SHAPE)).find(Boolean);
  return {
    ...fields,
    ...(provider ? { provider } : {}),
    ...(host ? { host } : {}),
    ...(id ? { [spec.id.field]: id } : {}),
    ms,
  };
}

/** The handlers, each logging the refusal it answers, after answering. */
export function withRefusalLog(
  handlers: GatewayRequestHandlers,
  spec: RefusalLog,
  now: () => number = Date.now,
): GatewayRequestHandlers {
  return Object.fromEntries(
    Object.entries(handlers).map(([method, handler]) => [
      method,
      async (options) => {
        const started = now();
        const respond: RespondFn = (ok, payload, error, meta) => {
          options.respond(ok, payload, error, meta);
          if (ok) {
            return;
          }
          try {
            const fields = refusalFields(spec, method, options.params, payload, now() - started);
            if (fields.code === spec.faultCode) {
              log(spec.component).error(fields, redactSensitiveText(shortText(recordOf(payload).message, 300) ?? ""));
            } else {
              log(spec.component).warn(fields);
            }
          } catch {
            // The answer has gone; a line that cannot be written never changes it.
          }
        };
        await handler({ ...options, respond });
      },
    ]),
  );
}
