/**
 * The harness's own conversation, as its request to Arc's endpoint names it: the second half of the pin that holds a
 * harness session to one account (account placement part 5). The key names the session (`caller.ts`); this names the
 * conversation inside it, where its harness's definition declares where to find one (`endpoint.sessionId`,
 * `canon/harnesses/types.ts`). A harness that declares none, and every harness whose id is not proven, is pinned by its
 * key alone (Frank, 24 Nov 2026, 00:28 and 00:33).
 *
 * What the harness sends is read here only to split the account its own key already holds; it never names another
 * session's pin, since the key is always the other half. So an odd value is not a threat, only noise: one that is not
 * a short plain id is no id at all, and the request is pinned by its key alone.
 */

import type { IncomingHttpHeaders } from "node:http";
import { harnessDefinitionOf, type HarnessSessionIdSource } from "../../canon/harnesses/index.js";

/** What the pool reads of a request: its headers and its parsed body. */
export type HarnessRequestView = {
  headers: IncomingHttpHeaders | Record<string, string | string[] | undefined>;
  body: unknown;
};

/**
 * A uuid or a ulid fits with room to spare, and so do the prefixed ids harnesses send (Kimi Code's `session_<uuid>`,
 * OpenCode's `ses_…`); anything longer, or with other characters, is not an id.
 */
const ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

function asId(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return ID.test(trimmed) ? trimmed : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function bodyField(body: unknown, field: readonly string[]): unknown {
  let value: unknown = body;
  for (const step of field) {
    if (!isRecord(value)) {
      return undefined;
    }
    value = value[step];
  }
  return value;
}

function fromBodyJson(body: unknown, field: readonly string[], key: string): string | undefined {
  const value = bodyField(body, field);
  if (typeof value !== "string") {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return undefined;
  }
  return isRecord(parsed) ? asId(parsed[key]) : undefined;
}

function fromSource(source: HarnessSessionIdSource, request: HarnessRequestView): string | undefined {
  if (source.from === "header") {
    // A header sent twice is two values, and neither is the one: no id.
    return asId(request.headers[source.name.toLowerCase()]);
  }
  if (source.from === "body") {
    return asId(bodyField(request.body, source.field));
  }
  return fromBodyJson(request.body, source.field, source.key);
}

/** The conversation the request names, by its harness's declared sources; undefined pins it by its key alone. */
export function harnessConversationOf(
  harness: string | undefined,
  request: HarnessRequestView | undefined,
): string | undefined {
  const sources = harnessDefinitionOf(harness)?.endpoint?.sessionId;
  if (!sources || !request) {
    return undefined;
  }
  for (const source of sources) {
    const id = fromSource(source, request);
    if (id) {
      return id;
    }
  }
  return undefined;
}
