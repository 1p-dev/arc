/**
 * The start of a forwarded Responses stream, read before any of it goes to the caller, so that a call the upstream
 * fails before its first output can still be moved to another account: once a byte of the reply is relayed, there is
 * no second attempt.
 *
 * The Responses wire opens a stream with lifecycle events (`response.created`, `response.in_progress`,
 * `response.queued`), and those are held. The first event after them decides: a failure (`response.failed`, `error`)
 * is handed back with the error it carries, and anything else lets the held bytes go and the stream run on. A stream
 * that ends inside its lead, or a lead past `LEAD_CAP_BYTES`, lets them go as well. What the failure means for the
 * account is not read here: it is the provider's reading (`harness-pool/limit-signal.ts`).
 */

import { isObject } from "./protocol-proxy-shared.js";

const LIFECYCLE_EVENTS = new Set(["response.created", "response.in_progress", "response.queued"]);
const FAILURE_EVENTS = new Set(["response.failed", "error"]);

/** The most of a stream's opening that is held back: lifecycle events are small, and a model's output is not held. */
export const LEAD_CAP_BYTES = 64 * 1024;

/**
 * The longest a stream's opening is held. A failure at a limit comes straight after `response.created`; a model that
 * takes long over its first output is not kept from its caller, whose first-byte timeout may be short.
 */
export const LEAD_HOLD_MS = 3_000;

const TIMED_OUT = Symbol("lead-timed-out");

/** The next chunk, or TIMED_OUT once `ms` pass; the read is left running and is handed back as `pending`. */
async function nextWithin(
  iterator: AsyncIterator<Uint8Array>,
  ms: number,
): Promise<{ next: IteratorResult<Uint8Array> } | { pending: Promise<IteratorResult<Uint8Array>> }> {
  const pending = iterator.next();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), Math.max(0, ms));
  });
  try {
    const won = await Promise.race([pending, timeout]);
    return won === TIMED_OUT ? { pending } : { next: won };
  } finally {
    clearTimeout(timer);
  }
}

/** The rest of a stream whose next read is already under way. */
function resumed(
  iterator: AsyncIterator<Uint8Array>,
  pending: Promise<IteratorResult<Uint8Array>>,
): AsyncIterator<Uint8Array> {
  let first: Promise<IteratorResult<Uint8Array>> | undefined = pending;
  const close = iterator.return?.bind(iterator);
  return {
    next: () => {
      const read = first ?? iterator.next();
      first = undefined;
      return read;
    },
    ...(close ? { return: () => close() } : {}),
  };
}

export type ResponsesLead = {
  /** The bytes read so far, in order, not yet relayed. */
  held: Uint8Array[];
  /** The failure the stream opened with, as the error object the wire carries; absent when the stream is relayed. */
  failure?: Record<string, unknown>;
  /** The rest of the stream, after `held`. */
  rest: AsyncIterator<Uint8Array>;
  /** The stream ended inside its lead: `held` is all of it. */
  ended: boolean;
};

type LeadEvent = { type?: string; data?: unknown };

function readEvent(block: string): LeadEvent {
  let type: string | undefined;
  const data: string[] = [];
  for (const line of block.split("\n")) {
    if (line.startsWith("event:")) {
      type = line.slice(6).trim();
    } else if (line.startsWith("data:")) {
      data.push(line.slice(5).trimStart());
    }
  }
  if (data.length === 0) {
    return type ? { type } : {};
  }
  try {
    const parsed = JSON.parse(data.join("\n")) as unknown;
    const named = isObject(parsed) && typeof parsed.type === "string" ? parsed.type : type;
    return { ...(named ? { type: named } : {}), data: parsed };
  } catch {
    return type ? { type } : {};
  }
}

/** The error a failure event carries: `response.error` on `response.failed`, the event itself on `error`. */
function failureOf(event: LeadEvent): Record<string, unknown> {
  const data = isObject(event.data) ? event.data : {};
  if (event.type === "response.failed") {
    const response = isObject(data.response) ? data.response : {};
    return isObject(response.error) ? response.error : {};
  }
  if (isObject(data.error)) {
    return data.error;
  }
  const { type: _type, sequence_number: _sequence, ...error } = data;
  return error;
}

export async function readResponsesLead(
  body: AsyncIterable<Uint8Array>,
  onChunk: () => void = () => {},
  holdMs: number = LEAD_HOLD_MS,
): Promise<ResponsesLead> {
  const rest = body[Symbol.asyncIterator]();
  const decoder = new TextDecoder();
  const held: Uint8Array[] = [];
  const until = Date.now() + holdMs;
  let bytes = 0;
  let pending = "";
  for (;;) {
    let next: IteratorResult<Uint8Array>;
    try {
      const read = await nextWithin(rest, until - Date.now());
      if ("pending" in read) {
        // Held long enough: what came goes out, and the read under way is the stream's next.
        void read.pending.catch(() => {});
        return { held, rest: resumed(rest, read.pending), ended: false };
      }
      next = read.next;
    } catch (error) {
      // A stream that breaks inside its lead is relayed as far as it came and then breaks for the caller too, as it
      // did before there was a lead: what was held goes out, and the rest fails where the upstream did.
      const broken = error instanceof Error ? error : new Error(String(error));
      return {
        held,
        rest: {
          next: async () => {
            throw broken;
          },
        },
        ended: false,
      };
    }
    if (next.done) {
      return { held, rest, ended: true };
    }
    onChunk();
    held.push(next.value);
    bytes += next.value.length;
    // SSE allows CRLF; a CR left at a chunk's end meets its LF once the next chunk is added.
    pending = (pending + decoder.decode(next.value, { stream: true })).replace(/\r\n/g, "\n");
    let boundary = pending.indexOf("\n\n");
    while (boundary >= 0) {
      const event = readEvent(pending.slice(0, boundary));
      pending = pending.slice(boundary + 2);
      boundary = pending.indexOf("\n\n");
      // A comment or a keep-alive names nothing, and a lifecycle event decides nothing: both are held.
      if (event.type === undefined || LIFECYCLE_EVENTS.has(event.type)) {
        continue;
      }
      return FAILURE_EVENTS.has(event.type)
        ? { held, failure: failureOf(event), rest, ended: false }
        : { held, rest, ended: false };
    }
    if (bytes > LEAD_CAP_BYTES) {
      return { held, rest, ended: false };
    }
  }
}
