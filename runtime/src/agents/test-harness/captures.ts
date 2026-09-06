/**
 * Reading the harness's recording from inside the process.
 *
 * The captures themselves live in `TestHarnessState`, written by the loopback
 * server on every wire request. Until now the only way to read them was an HTTP
 * call to that server, which means a suite has to know the port and an operator
 * cannot look at all. This module is the in-process face of the same store, and
 * the projection it returns is `sessions.modelCopy`'s: the shared
 * `projectModelCopyMessages` for the message array and `sanitizeDiagnosticPayload`
 * over the whole record, so a credential-named field is dropped and a base64
 * image becomes a digest and a byte count. Never a raw secret, never binary.
 *
 * The `authorization` header a provider request carries is the inert loopback
 * fixture key, but it is still a Bearer token in a diagnostic payload, so it
 * goes through the same redaction as everything else.
 */

import { type ModelCopyMessage, projectModelCopyMessages } from "../../sessions/model-copy-capture.js";
import { sanitizeDiagnosticPayload } from "../payload-redaction.js";
import { testHarnessServerState } from "./registry.js";
import type { TestHarnessCapture, TestHarnessState } from "./scenario.js";

/** Requests returned when the caller does not ask for a count. Matches `sessions.modelCopy`. */
export const HARNESS_REQUESTS_DEFAULT_LIMIT = 20;

/** The store's own per-key cap; asking for more cannot return more. */
export const HARNESS_REQUESTS_MAX_LIMIT = 100;

/** One row of the listing: everything but the payload. */
export interface HarnessRequestListing {
  id: string;
  receivedAt: string;
  protocol: TestHarnessCapture["protocol"];
  path: string;
  modelId?: string;
  scenarioId?: string;
  scenarioStep?: number;
  estimatedInputTokens: number;
  contextWindow?: number;
  outputCap?: number;
  compactionRequest?: boolean;
  responseStatus?: number;
  responseCode?: string;
  outputTruncated?: boolean;
  messageCount: number;
  /** Raw request body size. The body itself is not in the listing. */
  bytes: number;
}

/** One request whole: the listing plus the projected, redacted payload. */
export interface HarnessRequestRecord extends HarnessRequestListing {
  sessionId?: string;
  runId?: string;
  headers: Record<string, string | string[]>;
  messages: ModelCopyMessage[];
  /** Tool names the request offered, in order. The schemas are not reproduced. */
  toolNames: string[];
  /** The request's own parameters, minus the message array and the tools. */
  params: Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The message array a request carries, in the one shape the shared projection
 * reads. Responses names its text blocks `input_text` / `output_text`, which
 * `projectModelCopyMessage` would summarise as a nameless part rather than
 * read as text, so those are normalised here and nothing else is touched.
 */
function wireMessages(capture: TestHarnessCapture): unknown[] {
  if (!isRecord(capture.body)) {
    return [];
  }
  const items = capture.protocol === "openai-responses" ? capture.body.input : capture.body.messages;
  if (typeof items === "string") {
    return [{ role: "user", content: items }];
  }
  if (!Array.isArray(items)) {
    return [];
  }
  return items.map((item) => {
    if (!isRecord(item) || !Array.isArray(item.content)) {
      return item;
    }
    return {
      ...item,
      content: item.content.map((block) => {
        if (!isRecord(block) || typeof block.text !== "string") {
          return block;
        }
        return block.type === "input_text" || block.type === "output_text" ? { ...block, type: "text" } : block;
      }),
    };
  });
}

function toolNamesOf(capture: TestHarnessCapture): string[] {
  if (!isRecord(capture.body) || !Array.isArray(capture.body.tools)) {
    return [];
  }
  return capture.body.tools
    .map((tool) => {
      if (!isRecord(tool)) {
        return undefined;
      }
      if (typeof tool.name === "string") {
        return tool.name;
      }
      return isRecord(tool.function) && typeof tool.function.name === "string" ? tool.function.name : undefined;
    })
    .filter((name): name is string => Boolean(name));
}

/** The request body minus the two big arrays: the model, the caps, the flags. */
function requestParams(capture: TestHarnessCapture): Record<string, unknown> {
  if (!isRecord(capture.body)) {
    return {};
  }
  const { messages: _messages, input: _input, tools: _tools, ...rest } = capture.body;
  return rest;
}

function listingOf(capture: TestHarnessCapture): HarnessRequestListing {
  const modelId = isRecord(capture.body) && typeof capture.body.model === "string" ? capture.body.model : undefined;
  return {
    id: capture.id,
    receivedAt: capture.receivedAt,
    protocol: capture.protocol,
    path: capture.path,
    ...(modelId ? { modelId } : {}),
    ...(capture.scenarioId ? { scenarioId: capture.scenarioId } : {}),
    ...(capture.scenarioStep === undefined ? {} : { scenarioStep: capture.scenarioStep }),
    estimatedInputTokens: capture.estimatedInputTokens,
    ...(capture.contextWindow === undefined ? {} : { contextWindow: capture.contextWindow }),
    ...(capture.outputCap === undefined ? {} : { outputCap: capture.outputCap }),
    ...(capture.compactionRequest === undefined ? {} : { compactionRequest: capture.compactionRequest }),
    ...(capture.responseStatus === undefined ? {} : { responseStatus: capture.responseStatus }),
    ...(capture.responseCode === undefined ? {} : { responseCode: capture.responseCode }),
    ...(capture.outputTruncated === undefined ? {} : { outputTruncated: capture.outputTruncated }),
    messageCount: wireMessages(capture).length,
    bytes: Buffer.byteLength(capture.rawBody),
  };
}

/**
 * The running harness's capture store, or `undefined` when the provider is not
 * enabled in this process. A caller that gets `undefined` must say the harness
 * is off rather than that the session has no requests: they are different
 * answers and only one of them is a defect.
 */
export function resolveHarnessCaptureState(state?: TestHarnessState): TestHarnessState | undefined {
  return state ?? testHarnessServerState();
}

/** The newest `limit` requests for a session key, newest last, listing only. */
export function listTestHarnessRequests(params: { key: string; limit?: number; state?: TestHarnessState }): {
  enabled: boolean;
  entries: HarnessRequestListing[];
} {
  const state = resolveHarnessCaptureState(params.state);
  if (!state) {
    return { enabled: false, entries: [] };
  }
  const limit = Math.max(1, Math.min(params.limit ?? HARNESS_REQUESTS_DEFAULT_LIMIT, HARNESS_REQUESTS_MAX_LIMIT));
  const captures = state.getCaptures(params.key);
  return { enabled: true, entries: captures.slice(-limit).map(listingOf) };
}

/**
 * One request whole, by the id a listing row carries. Projected and redacted
 * exactly as `sessions.modelCopy.read` projects and redacts.
 */
export function readTestHarnessRequest(params: { key: string; id: string; state?: TestHarnessState }): {
  enabled: boolean;
  request?: unknown;
} {
  const state = resolveHarnessCaptureState(params.state);
  if (!state) {
    return { enabled: false };
  }
  const capture = state.getCaptures(params.key).find((entry) => entry.id === params.id);
  if (!capture) {
    return { enabled: true };
  }
  const record: HarnessRequestRecord = {
    ...listingOf(capture),
    ...(capture.sessionId ? { sessionId: capture.sessionId } : {}),
    ...(capture.runId ? { runId: capture.runId } : {}),
    headers: capture.headers,
    messages: projectModelCopyMessages(wireMessages(capture)),
    toolNames: toolNamesOf(capture),
    params: requestParams(capture),
  };
  return { enabled: true, request: sanitizeDiagnosticPayload(record) };
}
