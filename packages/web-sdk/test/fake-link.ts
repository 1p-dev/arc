/**
 * A public link in a `fetch`: the card on GET, JSON-RPC on POST, SSE for the
 * streaming methods, answered by a script each test writes.
 *
 * The frames are the wire JSON the open route sends (proto JSON, the SDK's own
 * shape), so the SDK's transport parses exactly what it would parse live.
 */

export const LINK = "https://agents.example.com/__a2a__/open/tok_123";

export const CARD = {
  name: "Shop assistant",
  description: "Answers questions about orders.",
  supportedInterfaces: [{ url: LINK, protocolBinding: "JSONRPC", tenant: "", protocolVersion: "1.0" }],
  version: "1.0.0",
  capabilities: { streaming: true, pushNotifications: false, extensions: [] },
  defaultInputModes: ["text/plain"],
  defaultOutputModes: ["text/plain"],
  skills: [{ id: "conversation", name: "Conversation", description: "Talk.", tags: ["conversation"] }],
};

export type RpcCall = {
  method: string;
  params: Record<string, unknown>;
  id: number;
  accept: string | null;
  headers: Record<string, string>;
};

export type Answer = Response | ((call: RpcCall) => Response);

/** The message a call sent, as wire JSON. */
export function sentMessage(call: RpcCall): {
  contextId?: string;
  taskId?: string;
  metadata?: Record<string, unknown>;
  parts?: Array<{ text?: string }>;
} {
  return (call.params.message ?? {}) as never;
}

export function jsonRpc(id: number, result: unknown): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

export function rpcError(id: number, code: number, message: string, status = 200): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** The door's refusal: a status and one word. */
export function door(status: number, word: string): Response {
  return new Response(JSON.stringify({ error: word }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/**
 * An event stream of results, with a keep-alive comment between frames as the
 * route writes one. `dropAfter` ends the body with a network error instead of
 * closing it, which is a connection that died.
 */
export function sse(
  id: number,
  results: unknown[],
  options: { dropAfter?: boolean; errorAtEnd?: { code: number; message: string } } = {},
): Response {
  const encoder = new TextEncoder();
  const chunks: string[] = [];
  for (const result of results) {
    chunks.push(": keep-alive\n\n", `data: ${JSON.stringify({ jsonrpc: "2.0", id, result })}\n\n`);
  }
  if (options.errorAtEnd) {
    chunks.push(`data: ${JSON.stringify({ jsonrpc: "2.0", id, error: options.errorAtEnd })}\n\n`);
  }
  // One chunk per read, so a drop comes AFTER the frames were read, as a
  // connection that dies mid-answer does (an error in `start` would discard
  // everything still queued).
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const next = chunks.shift();
      if (next !== undefined) {
        controller.enqueue(encoder.encode(next));
      } else if (options.dropAfter) {
        controller.error(new TypeError("terminated"));
      } else {
        controller.close();
      }
    },
  });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

export const CONTEXT = "c".repeat(43);
export const TASK = `${CONTEXT}.${"t".repeat(43)}`;

export const task = (state: string, ids: { id?: string; contextId?: string } = {}) => ({
  id: ids.id ?? TASK,
  contextId: ids.contextId ?? CONTEXT,
  status: { state, timestamp: "2026-09-23T10:00:00.000Z" },
});

const authorMetadata = (name: string) => ({ "player-one.a2a": { v: 1, author: { kind: "agent", displayName: name } } });

/** A reply the agent wrote, on a `working` status frame. */
export const said = (text: string, name = "Shop assistant") => ({
  statusUpdate: {
    taskId: TASK,
    contextId: CONTEXT,
    status: {
      state: "TASK_STATE_WORKING",
      message: {
        messageId: `m-${text}`,
        role: "ROLE_AGENT",
        contextId: CONTEXT,
        taskId: TASK,
        parts: [{ text }],
        metadata: authorMetadata(name),
      },
    },
  },
});

export const settled = (state = "TASK_STATE_COMPLETED") => ({
  statusUpdate: { taskId: TASK, contextId: CONTEXT, status: { state } },
});

/** The blocking send's answer: an agent message. */
export const agentMessage = (text: string, name = "Shop assistant") => ({
  message: {
    messageId: "answer",
    role: "ROLE_AGENT",
    contextId: CONTEXT,
    taskId: TASK,
    parts: [{ text }],
    metadata: authorMetadata(name),
  },
});

/** A limit, said as the route says it: an agent message naming the reason. */
export const refusal = (reason: string, text: string, contextId?: string) => ({
  message: {
    messageId: "refusal",
    role: "ROLE_AGENT",
    ...(contextId ? { contextId } : {}),
    parts: [{ text }],
    metadata: { reason },
  },
});

/**
 * The link. `answers` is consumed in order, one per POST; the card is served on
 * every GET. Every request is recorded.
 */
export function fakeLink(answers: Answer[] = [], card: unknown = CARD) {
  const calls: RpcCall[] = [];
  const gets: Array<{ url: string; init?: RequestInit }> = [];
  const queue = [...answers];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (!init?.method || init.method === "GET") {
      gets.push({ url, ...(init ? { init } : {}) });
      return typeof card === "string"
        ? new Response(card, { status: 200 })
        : new Response(JSON.stringify(card), { status: 200, headers: { "content-type": "application/a2a+json" } });
    }
    const body = JSON.parse(String(init.body)) as { method: string; params: Record<string, unknown>; id: number };
    const headers = Object.fromEntries(new Headers(init.headers).entries());
    const call: RpcCall = { method: body.method, params: body.params, id: body.id, accept: headers.accept ?? null, headers };
    calls.push(call);
    const next = queue.shift();
    if (!next) throw new Error(`fake link: no answer scripted for ${body.method}`);
    return typeof next === "function" ? next(call) : next;
  };
  return { fetch: fetchImpl, calls, gets, queue };
}
