/**
 * Wire served-model capture and plan-row responseModel masking (Player One AI
 * plan §8, PR A4).
 *
 * pi-ai 0.82 populates `AssistantMessage.responseModel` only on the
 * `openai-completions` wire; `anthropic-messages`, `openai-responses` and
 * `google-generative-ai` leave it empty. For `player-one-provider`, this seam
 * taps the HTTP response stream via a scoped `AsyncLocalStorage` fetch wrapper,
 * reads only the first served model name (bounded to 64 KiB, cancelling the
 * peek branch immediately once found), and:
 *
 * - For a Player One AI plan call (`isPlayerOnePlanAccount` or
 *   `isPlayerOneAiModel` — never keyed on a base URL or router kind): strips
 *   `responseModel` from every emitted `AssistantMessage` (including partials
 *   and `openai-completions`, where pi-ai sets it) so the real model id never
 *   reaches transcripts, `chat.history`, `sessions_history`, `debug_session_read`,
 *   `whoami`, `models.list`, `usage.log`, or `usage.summary`. The real served
 *   model name is kept only in a process-local internal map so
 *   `recordSessionTurn` can write it to the unshown `usage_events.served_model`
 *   column.
 * - For a non-plan `player-one-provider` call: attaches the captured wire model
 *   name to `AssistantMessage.responseModel` across all four wires.
 * - For any other provider (including a customer's own `cliproxy` router):
 *   leaves the stream and `AssistantMessage.responseModel` completely untouched.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { AssistantMessageEventStream } from "@earendil-works/pi-ai";
import {
  isPlayerOneAiModel,
  isPlayerOnePlanAccount,
  PLAYER_ONE_PLAN_PROVIDER_ID,
} from "../../canon/player-one-plans.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";

const MAX_SERVED_MODEL_LENGTH = 160;
const MAX_PEEK_BYTES = 64 * 1024;
const MAX_RESPONSE_ID_CACHE = 2_048;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

/** Reject empty strings, control characters, and oversized strings at the wire boundary. */
export function normaliseServedModelName(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_SERVED_MODEL_LENGTH || hasControlChar(trimmed)) {
    return undefined;
  }
  return trimmed;
}

/**
 * True when a turn's real served model must be masked out of every visible
 * surface. Keyed strictly on `isPlayerOnePlanAccount` or `isPlayerOneAiModel` —
 * never on a base URL, router kind, or response header.
 */
export function shouldMaskServedModel(params: {
  provider?: string | null;
  modelId?: string | null;
  authProfileId?: string | null;
}): boolean {
  return isPlayerOnePlanAccount(params.authProfileId) || isPlayerOneAiModel(params.provider, params.modelId);
}

type InternalServedModelStore = {
  byMessage: WeakMap<object, string>;
  byResponseId: Map<string, string>;
};

const internalStore = resolveGlobalSingleton<InternalServedModelStore>(
  Symbol.for("player-one.internalServedModelStore"),
  () => ({
    byMessage: new WeakMap(),
    byResponseId: new Map(),
  }),
);

function responseIdOf(message: unknown): string | undefined {
  if (!message || typeof message !== "object" || Array.isArray(message)) {
    return undefined;
  }
  const id = (message as { responseId?: unknown }).responseId;
  return typeof id === "string" && id.trim().length > 0 ? id.trim() : undefined;
}

/**
 * Record the real served model name for a plan-row `AssistantMessage` in
 * process-local memory only (never as a JSON-serializable property on the
 * message).
 */
export function rememberInternalServedModel(message: unknown, servedModel: string | undefined): void {
  const clean = normaliseServedModelName(servedModel);
  if (!clean || !message || typeof message !== "object" || Array.isArray(message)) {
    return;
  }
  internalStore.byMessage.set(message, clean);
  const responseId = responseIdOf(message);
  if (responseId) {
    internalStore.byResponseId.delete(responseId);
    internalStore.byResponseId.set(responseId, clean);
    if (internalStore.byResponseId.size > MAX_RESPONSE_ID_CACHE) {
      const oldest = internalStore.byResponseId.keys().next().value;
      if (oldest !== undefined) {
        internalStore.byResponseId.delete(oldest);
      }
    }
  }
}

/**
 * Preserve the internal served model link when a wrapper or persistence guard
 * clones an `AssistantMessage` into a new object.
 */
export function carryInternalServedModel(from: unknown, to: unknown): void {
  if (!from || !to || from === to || typeof from !== "object" || typeof to !== "object") {
    return;
  }
  const served = readInternalServedModel(from);
  if (served) {
    rememberInternalServedModel(to, served);
  }
}

/** Read the internal served model recorded for `message`, or undefined. */
export function readInternalServedModel(message: unknown): string | undefined {
  if (!message || typeof message !== "object" || Array.isArray(message)) {
    return undefined;
  }
  const direct = internalStore.byMessage.get(message);
  if (direct) {
    return direct;
  }
  const responseId = responseIdOf(message);
  return responseId ? internalStore.byResponseId.get(responseId) : undefined;
}

/** Extract the served model name from one parsed JSON payload on any of the four wires. */
export function extractServedModelFromPayload(api: string, payload: unknown): string | undefined {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return undefined;
  }
  const rec = payload as Record<string, unknown>;
  if (api === "anthropic-messages") {
    const nested = rec.message;
    if (nested && typeof nested === "object" && !Array.isArray(nested)) {
      const fromMessage = normaliseServedModelName((nested as Record<string, unknown>).model);
      if (fromMessage) {
        return fromMessage;
      }
    }
    return normaliseServedModelName(rec.model);
  }
  if (api === "openai-responses") {
    const nested = rec.response;
    if (nested && typeof nested === "object" && !Array.isArray(nested)) {
      const fromResponse = normaliseServedModelName((nested as Record<string, unknown>).model);
      if (fromResponse) {
        return fromResponse;
      }
    }
    return normaliseServedModelName(rec.model);
  }
  if (api === "google-generative-ai") {
    return normaliseServedModelName(rec.modelVersion) ?? normaliseServedModelName(rec.model);
  }
  // openai-completions and any OpenAI-compatible wire
  return normaliseServedModelName(rec.model);
}

function tryParseJsonModel(api: string, raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "[DONE]" || (!trimmed.startsWith("{") && !trimmed.startsWith("["))) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        const found = extractServedModelFromPayload(api, item);
        if (found) {
          return found;
        }
      }
      return undefined;
    }
    return extractServedModelFromPayload(api, parsed);
  } catch {
    return undefined;
  }
}

async function peekServedModelFromStream(
  body: ReadableStream<Uint8Array>,
  api: string,
  contentType: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const isSse = contentType.toLowerCase().includes("text/event-stream");
  let bytesRead = 0;
  let lineBuffer = "";
  let jsonBuffer = "";
  let dataLines: string[] = [];

  const onAbort = () => {
    void reader.cancel().catch(() => {});
  };
  if (signal) {
    if (signal.aborted) {
      await reader.cancel().catch(() => {});
      return undefined;
    }
    signal.addEventListener("abort", onAbort, { once: true });
  }

  const flushEvent = (): string | undefined => {
    if (dataLines.length === 0) {
      return undefined;
    }
    const payload = dataLines.join("\n");
    dataLines = [];
    return tryParseJsonModel(api, payload);
  };

  const processLine = (line: string): string | undefined => {
    if (line === "") {
      return flushEvent();
    }
    if (line.startsWith("data:")) {
      const rest = line.slice(5);
      dataLines.push(rest.startsWith(" ") ? rest.slice(1) : rest);
    }
    return undefined;
  };

  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      bytesRead += value.byteLength;
      const chunk = decoder.decode(value, { stream: true });
      if (isSse) {
        lineBuffer += chunk;
        let idx = lineBuffer.search(/\r?\n/u);
        while (idx !== -1) {
          const line = lineBuffer.slice(0, idx);
          lineBuffer = lineBuffer.slice(idx + (lineBuffer[idx] === "\r" && lineBuffer[idx + 1] === "\n" ? 2 : 1));
          const found = processLine(line);
          if (found) {
            await reader.cancel().catch(() => {});
            return found;
          }
          idx = lineBuffer.search(/\r?\n/u);
        }
      } else {
        jsonBuffer += chunk;
      }
      if (bytesRead >= MAX_PEEK_BYTES) {
        await reader.cancel().catch(() => {});
        break;
      }
    }
    const tail = decoder.decode();
    if (isSse) {
      lineBuffer += tail;
      if (lineBuffer.length > 0) {
        const found = processLine(lineBuffer.replace(/\r$/u, ""));
        if (found) {
          return found;
        }
      }
      return flushEvent();
    }
    jsonBuffer += tail;
    return tryParseJsonModel(api, jsonBuffer);
  } catch {
    return undefined;
  } finally {
    signal?.removeEventListener("abort", onAbort);
    try {
      reader.releaseLock();
    } catch {
      // Already released.
    }
  }
}

type CaptureSlot = {
  api: string;
  signal?: AbortSignal;
  servedModel?: string;
  peeks: Promise<void>[];
};

type FetchTapState = {
  als: AsyncLocalStorage<CaptureSlot>;
  activeCount: number;
  baseFetch: typeof globalThis.fetch | undefined;
  installedFetch: typeof globalThis.fetch | undefined;
};

const tap = resolveGlobalSingleton<FetchTapState>(Symbol.for("player-one.servedModelFetchTap"), () => ({
  als: new AsyncLocalStorage<CaptureSlot>(),
  activeCount: 0,
  baseFetch: undefined,
  installedFetch: undefined,
}));

function makeWrappedFetch(): typeof globalThis.fetch {
  const wrapped = async (
    input: Parameters<typeof globalThis.fetch>[0],
    init?: Parameters<typeof globalThis.fetch>[1],
  ): Promise<Response> => {
    const underlying = tap.baseFetch;
    if (!underlying) {
      throw new Error("fetch unavailable");
    }
    const res = await underlying(input, init);
    const slot = tap.als.getStore();
    if (!slot || !res.ok || !res.body) {
      return res;
    }
    const [forCaller, forPeek] = res.body.tee();
    const contentType = res.headers.get("content-type") ?? "";
    // Reset before peeking so a later successful retry overrides any earlier attempt.
    slot.servedModel = undefined;
    const peek = peekServedModelFromStream(forPeek, slot.api, contentType, slot.signal).then((found) => {
      if (found) {
        slot.servedModel = found;
      }
    });
    slot.peeks.push(peek);
    const forwarded = new Response(forCaller, {
      status: res.status,
      statusText: res.statusText,
      headers: res.headers,
    });
    if (res.url) {
      Object.defineProperty(forwarded, "url", { value: res.url });
    }
    return forwarded;
  };
  return Object.assign(wrapped, globalThis.fetch);
}

function acquireFetchTap(): () => void {
  if (!tap.installedFetch) {
    tap.installedFetch = makeWrappedFetch();
  }
  if (globalThis.fetch !== tap.installedFetch) {
    tap.baseFetch = globalThis.fetch;
    globalThis.fetch = tap.installedFetch;
  }
  tap.activeCount += 1;
  let released = false;
  return () => {
    if (released) {
      return;
    }
    released = true;
    tap.activeCount = Math.max(0, tap.activeCount - 1);
    if (tap.activeCount === 0 && globalThis.fetch === tap.installedFetch && tap.baseFetch) {
      globalThis.fetch = tap.baseFetch;
      tap.baseFetch = undefined;
    }
  };
}

function applyServedModelToMessage(message: unknown, slot: CaptureSlot, mask: boolean): void {
  if (!message || typeof message !== "object" || Array.isArray(message)) {
    return;
  }
  const typed = message as { role?: unknown; responseModel?: unknown };
  if (typed.role !== "assistant") {
    return;
  }
  const existing = normaliseServedModelName(typed.responseModel);
  const served = slot.servedModel ?? existing ?? readInternalServedModel(typed);
  if (mask) {
    if ("responseModel" in typed) {
      delete typed.responseModel;
    }
    if (served) {
      rememberInternalServedModel(typed, served);
    }
  } else if (served && !existing) {
    typed.responseModel = served;
  }
}

/**
 * Seal `responseModel` on a plan-row `AssistantMessage` while streaming so
 * pi-ai's in-place `output.responseModel ||= chunk.model` mutation (on the
 * `openai-completions` wire) redirects into the internal store instead of ever
 * becoming an enumerable or readable property on any streamed partial.
 */
function sealResponseModel(message: unknown): void {
  if (!message || typeof message !== "object" || Array.isArray(message)) {
    return;
  }
  const typed = message as { role?: unknown; responseModel?: unknown };
  if (typed.role !== "assistant") {
    return;
  }
  const desc = Object.getOwnPropertyDescriptor(typed, "responseModel");
  if (desc && desc.get && !desc.enumerable) {
    return;
  }
  const existing = normaliseServedModelName(typed.responseModel);
  if (existing) {
    rememberInternalServedModel(typed, existing);
  }
  Object.defineProperty(typed, "responseModel", {
    configurable: true,
    enumerable: false,
    get: () => undefined,
    set: (value: unknown) => {
      const clean = normaliseServedModelName(value);
      if (clean) {
        rememberInternalServedModel(typed, clean);
      }
    },
  });
}

type EventStreamLike = {
  result?: () => Promise<unknown>;
  [Symbol.asyncIterator]?: () => AsyncIterator<unknown>;
};

function decorateStream<TStream>(stream: TStream, slot: CaptureSlot, mask: boolean, release: () => void): TStream {
  if (!stream || typeof stream !== "object") {
    release();
    return stream;
  }
  const target = stream as EventStreamLike;
  const settlePeeks = async () => {
    if (slot.peeks.length > 0) {
      await Promise.allSettled(slot.peeks);
    }
  };

  if (typeof target.result === "function") {
    const originalResult = target.result.bind(target);
    // Release the fetch tap once the stream settles even if the caller never calls result().
    const settled = originalResult().then(
      async (message) => {
        await settlePeeks();
        applyServedModelToMessage(message, slot, mask);
        release();
        return message;
      },
      async (error) => {
        await settlePeeks();
        release();
        throw error;
      },
    );
    // Avoid unhandled rejection if the caller consumes only the async iterator.
    settled.catch(() => {});
    target.result = () => settled;
  }

  const iterate = target[Symbol.asyncIterator];
  if (typeof iterate === "function") {
    const originalIterator = iterate.bind(target);
    target[Symbol.asyncIterator] = function () {
      const iterator = originalIterator();
      return {
        async next() {
          const step = await iterator.next();
          if (step.done) {
            await settlePeeks();
            release();
            return step;
          }
          if (step.value && typeof step.value === "object") {
            const event = step.value as {
              type?: unknown;
              partial?: unknown;
              message?: unknown;
              error?: unknown;
            };
            if (event.type === "done") {
              await settlePeeks();
              applyServedModelToMessage(event.message, slot, mask);
              release();
            } else if (event.type === "error") {
              await settlePeeks();
              applyServedModelToMessage(event.error, slot, mask);
              release();
            } else if (mask && event.partial !== undefined) {
              // On openai-completions pi-ai mutates output.responseModel across chunks; seal the shared partial once.
              sealResponseModel(event.partial);
            }
          }
          return step;
        },
        async return(value?: unknown) {
          release();
          return iterator.return?.(value) ?? { done: true as const, value: undefined };
        },
        async throw(error?: unknown) {
          release();
          return iterator.throw?.(error) ?? { done: true as const, value: undefined };
        },
      };
    };
  }

  return stream;
}

/**
 * Wrap one provider stream invocation at the transport seam (`pi-api-registry.ts`):
 * - For `player-one-provider` models (all four wires): taps the HTTP response
 *   stream to capture the served model name. On the plan row (`player-one-ai`)
 *   or a plan account (`isPlayerOnePlanAccount`), strips `responseModel` from
 *   every emitted `AssistantMessage` and records the real served model only in
 *   the internal in-memory map for `recordSessionTurn`. On non-plan
 *   `player-one-provider` rows, fills `AssistantMessage.responseModel`.
 * - For any other provider (including a customer's `cliproxy` router): invokes
 *   `invoke()` directly with zero interception and no masking.
 */
export function wrapPlayerOneServedModel<TStream extends AssistantMessageEventStream>(
  model: { provider: string; id: string; api: string },
  invoke: () => TStream,
  opts?: { signal?: AbortSignal; authProfileId?: string | null },
): TStream {
  const mask = shouldMaskServedModel({
    provider: model.provider,
    modelId: model.id,
    authProfileId: opts?.authProfileId,
  });
  const capture = mask || model.provider.trim() === PLAYER_ONE_PLAN_PROVIDER_ID;
  if (!capture) {
    return invoke();
  }
  const slot: CaptureSlot = { api: model.api, signal: opts?.signal, peeks: [] };
  const release = acquireFetchTap();
  let stream: TStream;
  try {
    stream = tap.als.run(slot, invoke);
  } catch (error) {
    release();
    throw error;
  }
  return decorateStream(stream, slot, mask, release);
}
