/**
 * The three things the route has to know about a JSON-RPC body BEFORE the SDK
 * parses it, and nothing else.
 *
 * WHY PEEK AT ALL. `transport/types.ts`'s order puts the envelope version check
 * and the hop bound before the ingress, and "before" has to mean before
 * anything durable happens. Inside the SDK's request handler a task row can
 * already have been written by the time a refusal is decided, so the two checks
 * that can stop a message dead are made on the raw body, and they answer with
 * the same `{"error":"<token>"}` shape and the same HTTP status as every other
 * refusal on this instance's A2A surface.
 *
 * WHAT THIS IS NOT. It is not a second JSON-RPC implementation. It reads the
 * method name, the message's metadata bag and the message's text length, and it
 * has no opinion about anything else; the SDK owns validation, dispatch,
 * parameter parsing and serialisation. `rpc-peek.test.ts` builds a real request
 * with the SDK's own client and asserts this reader finds the envelope in it,
 * so the two cannot drift apart silently.
 *
 * DEFAULT-DENY ON THE METHOD. Only the two methods that carry a message are
 * named; anything else is reported as carrying none, so it is passed to the SDK
 * and refused there as an unknown method rather than being treated as a message
 * this reader failed to understand.
 */

/** The JSON-RPC methods that carry a `Message` this instance must vet. */
export const A2A_MESSAGE_BEARING_METHODS: ReadonlySet<string> = new Set(["SendMessage", "SendStreamingMessage"]);

export type A2aRpcPeek =
  | { ok: false }
  | {
      ok: true;
      method: string;
      /** True for a method whose params carry a message. */
      carriesMessage: boolean;
      /** The message's metadata bag, exactly as sent. */
      metadata: unknown;
      /**
       * The peer's own context id, EXACTLY AS SENT, when the message carries
       * one. Not trimmed and not filtered: the route has to be able to refuse
       * an id that is empty, all whitespace, over the key bound or holding a
       * control character, and a reader that tidied it first would hand the
       * route a clean value and the SDK the dirty one.
       */
      contextId?: string;
      /** The peer's task id, exactly as sent, when it is continuing one. */
      taskId?: string;
      /** How many bytes of text the message carries, summed over its text parts. */
      textBytes: number;
    };

function textBytesOf(parts: unknown): number {
  if (!Array.isArray(parts)) {
    return 0;
  }
  let total = 0;
  for (const part of parts) {
    if (!part || typeof part !== "object") {
      continue;
    }
    // A JSON part spells text as `text`; the SDK's own typed shape spells it
    // `content: { $case: "text", value }`. Both are read, because a peer may
    // send either and a reader that knew only one would under-count.
    const row = part as { text?: unknown; content?: { $case?: unknown; value?: unknown } };
    if (typeof row.text === "string") {
      total += Buffer.byteLength(row.text, "utf8");
      continue;
    }
    if (row.content?.$case === "text" && typeof row.content.value === "string") {
      total += Buffer.byteLength(row.content.value, "utf8");
    }
  }
  return total;
}

function rawId(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/** Read one raw request body. `ok: false` means it is not a JSON-RPC object at all. */
export function peekA2aRpcRequest(raw: string): A2aRpcPeek {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false };
  }
  const body = parsed as { method?: unknown; params?: unknown };
  if (typeof body.method !== "string" || !body.method) {
    return { ok: false };
  }
  const carriesMessage = A2A_MESSAGE_BEARING_METHODS.has(body.method);
  const params = body.params && typeof body.params === "object" ? (body.params as { message?: unknown }) : undefined;
  const message =
    params?.message && typeof params.message === "object" ? (params.message as Record<string, unknown>) : undefined;
  return {
    ok: true,
    method: body.method,
    carriesMessage,
    metadata: message?.metadata,
    ...(rawId(message?.contextId) === undefined ? {} : { contextId: rawId(message?.contextId) }),
    ...(rawId(message?.taskId) === undefined ? {} : { taskId: rawId(message?.taskId) }),
    textBytes: textBytesOf(message?.parts),
  };
}
