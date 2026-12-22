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
 * - For a Player One AI plan call (`isPlayerOneTrialAccount` or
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
  isPlayerOneTrialAccount,
  PLAYER_ONE_AI_MODEL_ID,
  isPlayerOnePlanProvider,
} from "../../canon/player-one-plans.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import {
  playerOnePlanModelInUse,
  playerOnePlanWireModelId,
  scrubPlayerOnePlanModelText,
} from "./player-one-plan-models.js";

const MAX_SERVED_MODEL_LENGTH = 160;
const MAX_PEEK_BYTES = 64 * 1024;
const MAX_RESPONSE_ID_CACHE = 2_048;
const DEFAULT_PEEK_SETTLE_TIMEOUT_MS = 250;

/**
 * Arc-only stream option symbol carrying the resolved auth profile id to the
 * transport seam (`pi-api-registry.ts`). Invisible to `Object.keys`,
 * `JSON.stringify`, and provider SDK option serialization, and stripped before
 * the adapter runs.
 */
export const ARC_STREAM_AUTH_PROFILE_ID = Symbol.for("player-one.streamAuthProfileId");

export function withStreamAuthProfileId<T extends object | undefined>(
  options: T,
  authProfileId: string | undefined | null,
): T {
  const trimmed = authProfileId?.trim();
  if (!trimmed) {
    return options;
  }
  return { ...options, [ARC_STREAM_AUTH_PROFILE_ID]: trimmed } as T;
}

export function readStreamAuthProfileId(options: unknown): string | undefined {
  if (!options || typeof options !== "object") {
    return undefined;
  }
  const raw = (options as Record<symbol, unknown>)[ARC_STREAM_AUTH_PROFILE_ID];
  return typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : undefined;
}

export function stripStreamAuthProfileId<T>(options: T): T {
  if (!options || typeof options !== "object" || !(ARC_STREAM_AUTH_PROFILE_ID in options)) {
    return options;
  }
  const copy = { ...(options as Record<PropertyKey, unknown>) };
  delete copy[ARC_STREAM_AUTH_PROFILE_ID];
  return copy as T;
}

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
 * surface. Keyed strictly on `isPlayerOneTrialAccount` or `isPlayerOneAiModel` —
 * never on a base URL, router kind, or response header.
 */
export function shouldMaskServedModel(params: {
  provider?: string | null;
  modelId?: string | null;
  authProfileId?: string | null;
}): boolean {
  return isPlayerOneTrialAccount(params.authProfileId) || isPlayerOneAiModel(params.provider, params.modelId);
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
  const account = readInternalServedAccount(from);
  if (account) {
    rememberInternalServedAccount(to, account);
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

type InternalServedAccountStore = {
  byMessage: WeakMap<object, string>;
  byResponseId: Map<string, string>;
};

const internalAccountStore = resolveGlobalSingleton<InternalServedAccountStore>(
  Symbol.for("player-one.internalServedAccountStore"),
  () => ({
    byMessage: new WeakMap(),
    byResponseId: new Map(),
  }),
);

function isMessageObject(message: unknown): message is object {
  return Boolean(message) && typeof message === "object" && !Array.isArray(message);
}

/**
 * Record the auth profile id that served an `AssistantMessage`, in process-local memory only (never as a property on
 * the message, so it never reaches a transcript, a client or a log). `recordSessionTurn` reads it to write the hashed
 * `usage_events.account_ref`.
 */
export function rememberInternalServedAccount(message: unknown, profileId: string | undefined | null): void {
  const clean = profileId?.trim();
  if (!clean || !isMessageObject(message)) {
    return;
  }
  internalAccountStore.byMessage.set(message, clean);
  const responseId = responseIdOf(message);
  if (responseId) {
    internalAccountStore.byResponseId.delete(responseId);
    internalAccountStore.byResponseId.set(responseId, clean);
    if (internalAccountStore.byResponseId.size > MAX_RESPONSE_ID_CACHE) {
      const oldest = internalAccountStore.byResponseId.keys().next().value;
      if (oldest !== undefined) {
        internalAccountStore.byResponseId.delete(oldest);
      }
    }
  }
}

/** Read the auth profile id recorded as having served `message`, or undefined. */
export function readInternalServedAccount(message: unknown): string | undefined {
  if (!isMessageObject(message)) {
    return undefined;
  }
  const direct = internalAccountStore.byMessage.get(message);
  if (direct) {
    return direct;
  }
  const responseId = responseIdOf(message);
  return responseId ? internalAccountStore.byResponseId.get(responseId) : undefined;
}

function rememberAccountOnAssistant(message: unknown, profileId: string): void {
  if (isMessageObject(message) && (message as { role?: unknown }).role === "assistant") {
    rememberInternalServedAccount(message, profileId);
  }
}

/**
 * Link the final `AssistantMessage` of one provider stream to the auth profile id the call was sent with, at the
 * transport seam (`pi-api-registry.ts`), for every provider. The stream object is decorated in place (its `result()`
 * and its iterator's `done` / `error` events), so its identity and its events are unchanged; a call with no profile id
 * is returned untouched.
 */
export function rememberServedAccountOnStream<TStream>(stream: TStream, profileId: string | undefined | null): TStream {
  const clean = profileId?.trim();
  if (!clean) {
    return stream;
  }
  if (isPromiseLike(stream)) {
    return Promise.resolve(stream).then((resolved) =>
      rememberServedAccountOnStream(resolved, clean),
    ) as unknown as TStream;
  }
  if (!stream || typeof stream !== "object") {
    return stream;
  }
  const target = stream as EventStreamLike;
  if (typeof target.result === "function") {
    const originalResult = target.result.bind(target);
    target.result = async () => {
      const message = await originalResult();
      rememberAccountOnAssistant(message, clean);
      return message;
    };
  }
  const iterate = target[Symbol.asyncIterator];
  if (typeof iterate === "function") {
    const originalIterator = iterate.bind(target);
    target[Symbol.asyncIterator] = function () {
      const iterator = originalIterator();
      return {
        async next() {
          const step = await iterator.next();
          if (!step.done && step.value && typeof step.value === "object") {
            const event = step.value as { type?: unknown; message?: unknown; error?: unknown };
            if (event.type === "done") {
              rememberAccountOnAssistant(event.message, clean);
            } else if (event.type === "error") {
              rememberAccountOnAssistant(event.error, clean);
            }
          }
          return step;
        },
        async return(value?: unknown) {
          return iterator.return?.(value) ?? { done: true as const, value: undefined };
        },
        async throw(error?: unknown) {
          return iterator.throw?.(error) ?? { done: true as const, value: undefined };
        },
      };
    };
  }
  return stream;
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

const FETCH_TAP_MARKER = Symbol.for("player-one.servedModelFetchTapWrapper");

type CaptureSlot = {
  api: string;
  model: { provider: string; id: string };
  authProfileId?: string | null;
  callSignal?: AbortSignal;
  peekSettleTimeoutMs: number;
  peekAborts: Set<AbortController>;
  servedModel?: string;
  peeks: Promise<void>[];
};

type FetchTapState = {
  als: AsyncLocalStorage<CaptureSlot | undefined>;
  installedFetch: typeof globalThis.fetch | undefined;
};

const tap = resolveGlobalSingleton<FetchTapState>(Symbol.for("player-one.servedModelFetchTap"), () => ({
  als: new AsyncLocalStorage<CaptureSlot | undefined>(),
  installedFetch: undefined,
}));

/**
 * Wraps the caller's branch of `res.body.tee()` so cancelling the caller
 * branch cannot deadlock waiting for a stalled peek branch: per the Streams
 * spec, `tee()` resolves branch-1 `cancel()` only once branch-2 cancels too.
 * Scheduling a bounded unref'd abort of that peek's own controller on caller
 * cancel lets any already-buffered first event finish peeking, then releases
 * both branches without aborting later retry peeks in the same call.
 */
function createCallerBranch(branch: ReadableStream<Uint8Array>, onCancel: () => void): ReadableStream<Uint8Array> {
  const reader = branch.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { value, done } = await reader.read();
      if (done) {
        controller.close();
      } else {
        controller.enqueue(value);
      }
    },
    cancel(reason) {
      onCancel();
      return reader.cancel(reason);
    },
  });
}

async function tapAndPeekResponse(
  base: typeof globalThis.fetch,
  input: Parameters<typeof globalThis.fetch>[0],
  init: Parameters<typeof globalThis.fetch>[1],
  slot: CaptureSlot,
): Promise<Response> {
  // Run the underlying fetch outside the ALS store so even if another wrapper
  // sits on top of an earlier install, the same response is never teed twice.
  const res = await tap.als.run(undefined, () => base(input, init));
  if (!res.ok || !res.body) {
    return res;
  }
  const [forCaller, forPeek] = res.body.tee();
  const contentType = res.headers.get("content-type") ?? "";
  // Reset before peeking so a later successful retry overrides any earlier attempt.
  slot.servedModel = undefined;
  const peekAbort = new AbortController();
  slot.peekAborts.add(peekAbort);
  const peekSignal = slot.callSignal ? AbortSignal.any([slot.callSignal, peekAbort.signal]) : peekAbort.signal;
  let peekDone = false;
  let cancelTimer: NodeJS.Timeout | undefined;
  const peek = peekServedModelFromStream(forPeek, slot.api, contentType, peekSignal)
    .then((found) => {
      if (found) {
        slot.servedModel = found;
      }
    })
    .finally(() => {
      peekDone = true;
      slot.peekAborts.delete(peekAbort);
      if (cancelTimer) {
        clearTimeout(cancelTimer);
        cancelTimer = undefined;
      }
    });
  slot.peeks.push(peek);
  const callerStream = createCallerBranch(forCaller, () => {
    if (peekDone || cancelTimer) {
      return;
    }
    cancelTimer = setTimeout(() => {
      cancelTimer = undefined;
      peekAbort.abort();
    }, slot.peekSettleTimeoutMs);
    cancelTimer.unref?.();
  });
  const forwarded = new Response(callerStream, {
    status: res.status,
    statusText: res.statusText,
    headers: res.headers,
  });
  if (res.url) {
    Object.defineProperty(forwarded, "url", { value: res.url });
  }
  return forwarded;
}

function isWrappedFetch(fn: unknown): boolean {
  return typeof fn === "function" && Boolean((fn as unknown as Record<symbol, unknown>)[FETCH_TAP_MARKER]);
}

function makeWrappedFetch(base: typeof globalThis.fetch): typeof globalThis.fetch {
  const wrapped = (
    input: Parameters<typeof globalThis.fetch>[0],
    init?: Parameters<typeof globalThis.fetch>[1],
  ): Promise<Response> => {
    const slot = tap.als.getStore();
    if (!slot) {
      return base(input, init);
    }
    return tapAndPeekResponse(base, input, init, slot);
  };
  const assigned = Object.assign(wrapped, base);
  // Non-enumerable so Object.assign on another wrapper never copies our marker.
  Object.defineProperty(assigned, FETCH_TAP_MARKER, { value: true });
  return assigned;
}

/**
 * Install the fetch wrapper once and keep its captured base fetch for good.
 * Code that keeps a reference to `globalThis.fetch` while a Player One call is
 * open (SDK clients, gaxios compat, OAuth adapters) continues calling its
 * captured base directly whenever no ALS store is active, never throwing.
 * Marking our wrappers with a non-enumerable symbol also keeps install
 * idempotent if code saves and restores an earlier wrapper across swaps.
 */
function ensureFetchTap(): void {
  const current = globalThis.fetch;
  if (typeof current !== "function") {
    return;
  }
  if (current === tap.installedFetch || isWrappedFetch(current)) {
    tap.installedFetch = current;
    return;
  }
  const wrapped = makeWrappedFetch(current);
  tap.installedFetch = wrapped;
  globalThis.fetch = wrapped;
}

/**
 * Scrub any real model identifiers (wire id, plan ref, captured served model,
 * or non-plan row id under a plan profile) from error text on a masked call,
 * replacing them with "Player One AI". Non-plan calls return `text` unchanged.
 */
export function scrubPlanErrorMessageForModel(
  text: string,
  params: {
    provider?: string | null;
    modelId?: string | null;
    authProfileId?: string | null;
    servedModel?: string | null;
  },
): string {
  if (!text || !shouldMaskServedModel(params)) {
    return text;
  }
  const wireId =
    params.provider && params.modelId
      ? playerOnePlanWireModelId({ provider: params.provider, id: params.modelId })
      : undefined;
  const planRef = playerOnePlanModelInUse()?.model.ref;
  const rowId = params.modelId && params.modelId !== PLAYER_ONE_AI_MODEL_ID ? params.modelId : undefined;
  return scrubPlayerOnePlanModelText(text, [params.servedModel, wireId, planRef, rowId]);
}

function applyServedModelToMessage(message: unknown, slot: CaptureSlot, mask: boolean): void {
  if (!message || typeof message !== "object" || Array.isArray(message)) {
    return;
  }
  const typed = message as { role?: unknown; responseModel?: unknown; errorMessage?: unknown };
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
    if (typeof typed.errorMessage === "string" && typed.errorMessage.length > 0) {
      typed.errorMessage = scrubPlanErrorMessageForModel(typed.errorMessage, {
        provider: slot.model.provider,
        modelId: slot.model.id,
        authProfileId: slot.authProfileId,
        servedModel: served,
      });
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
function sealResponseModel(message: unknown, slot: CaptureSlot): void {
  if (!message || typeof message !== "object" || Array.isArray(message)) {
    return;
  }
  const typed = message as { role?: unknown; responseModel?: unknown; errorMessage?: unknown };
  if (typed.role !== "assistant") {
    return;
  }
  if (typeof typed.errorMessage === "string" && typed.errorMessage.length > 0) {
    typed.errorMessage = scrubPlanErrorMessageForModel(typed.errorMessage, {
      provider: slot.model.provider,
      modelId: slot.model.id,
      authProfileId: slot.authProfileId,
      servedModel: slot.servedModel ?? readInternalServedModel(typed),
    });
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

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    Boolean(value) &&
    (typeof value === "object" || typeof value === "function") &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

function decorateStream<TStream>(
  stream: TStream,
  slot: CaptureSlot,
  mask: boolean,
  release: () => void,
  peekSettleTimeoutMs: number,
): TStream {
  if (isPromiseLike(stream)) {
    return Promise.resolve(stream).then(
      (resolved) => decorateStream(resolved, slot, mask, release, peekSettleTimeoutMs),
      (error) => {
        release();
        throw error;
      },
    ) as unknown as TStream;
  }
  if (!stream || typeof stream !== "object") {
    release();
    return stream;
  }
  const target = stream as EventStreamLike;
  if (typeof target.result !== "function" && typeof target[Symbol.asyncIterator] !== "function") {
    release();
    return stream;
  }
  const settlePeeks = async () => {
    if (slot.peeks.length === 0) {
      return;
    }
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        Promise.allSettled(slot.peeks),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, peekSettleTimeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  };

  if (typeof target.result === "function") {
    const originalResult = target.result.bind(target);
    // Settle peeks and release once the stream ends even if the caller never calls result().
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
              sealResponseModel(event.partial, slot);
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
 *   or a plan account (`isPlayerOneTrialAccount`), strips `responseModel` from
 *   every emitted `AssistantMessage`, scrubs real model ids from `errorMessage`,
 *   and records the real served model only in the internal in-memory map for
 *   `recordSessionTurn`. On non-plan `player-one-provider` rows, fills
 *   `AssistantMessage.responseModel`.
 * - For any other provider (including a customer's `cliproxy` router): invokes
 *   `invoke()` directly with zero interception and no masking.
 */
export function wrapPlayerOneServedModel<TStream extends AssistantMessageEventStream>(
  model: { provider: string; id: string; api: string },
  invoke: () => TStream,
  opts?: { signal?: AbortSignal; authProfileId?: string | null; peekSettleTimeoutMs?: number },
): TStream {
  const mask = shouldMaskServedModel({
    provider: model.provider,
    modelId: model.id,
    authProfileId: opts?.authProfileId,
  });
  const capture = mask || isPlayerOnePlanProvider(model.provider);
  if (!capture) {
    return invoke();
  }
  const peekSettleTimeoutMs =
    typeof opts?.peekSettleTimeoutMs === "number" &&
    Number.isFinite(opts.peekSettleTimeoutMs) &&
    opts.peekSettleTimeoutMs >= 0
      ? opts.peekSettleTimeoutMs
      : DEFAULT_PEEK_SETTLE_TIMEOUT_MS;
  const peekAborts = new Set<AbortController>();
  let released = false;
  const release = () => {
    if (released) {
      return;
    }
    released = true;
    for (const controller of peekAborts) {
      controller.abort();
    }
    peekAborts.clear();
  };
  const slot: CaptureSlot = {
    api: model.api,
    model: { provider: model.provider, id: model.id },
    authProfileId: opts?.authProfileId,
    callSignal: opts?.signal,
    peekSettleTimeoutMs,
    peekAborts,
    peeks: [],
  };
  ensureFetchTap();
  let stream: TStream;
  try {
    stream = tap.als.run(slot, invoke);
  } catch (error) {
    release();
    throw error;
  }
  return decorateStream(stream, slot, mask, release, peekSettleTimeoutMs);
}
