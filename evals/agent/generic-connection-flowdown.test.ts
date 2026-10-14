/**
 * Live agent E2E: connect a deterministic OAuth service, compile a Flowdown
 * app against its semantic connection reference, approve exact use, and prove
 * that two concurrent app requests are admitted through a width-one FIFO.
 *
 * Requires the dedicated mai test project, the loopback receiver and a real
 * LLM. The receiver and runtime must share the runtime-only client secret.
 */

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  createTestContext,
  expectToolCalled,
  expectToolNotCalled,
  teardownTestContext,
  TraceCollector,
  type TestContext,
  type Trace,
  type TraceEvent,
} from "player-one-test";
import ts from "typescript";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { permanentlyDeleteTestChats } from "../../platform-tests/helpers/chat-trash.js";

const ADAPTER_ID = "player-one-test-service";
const CAPABILITY = "scheduler";
const RECEIVER_URL_ENV = "PLAYER_ONE_TEST_CONNECTION_RECEIVER_URL";
const RECEIVER_CONFIG = (() => {
  const configured = process.env[RECEIVER_URL_ENV]?.trim();
  if (!configured) return undefined;
  try {
    const parsed = new URL(configured);
    const port = Number(parsed.port);
    if (
      parsed.protocol !== "http:" ||
      parsed.hostname !== "127.0.0.1" ||
      !parsed.port ||
      !Number.isSafeInteger(port) ||
      port < 1 ||
      port > 65_535 ||
      parsed.username !== "" ||
      parsed.password !== "" ||
      parsed.pathname !== "/" ||
      parsed.search !== "" ||
      parsed.hash !== ""
    ) {
      throw new Error();
    }
    return { origin: parsed.origin, port };
  } catch {
    throw new Error(`${RECEIVER_URL_ENV} must be an explicit http://127.0.0.1:<port>/ URL`);
  }
})();
const RECEIVER_ORIGIN = RECEIVER_CONFIG?.origin ?? "";
const RECEIVER_CONTROL_URL = `${RECEIVER_ORIGIN}/control/state`;
const API_PATH = "/api/v1/availability";
const POLICY_PATH_PREFIX = "/api/v1/";
const FLOW_BINDINGS_ENV = "FLOWDOWN_VAULT_BINDINGS_JSON";
const LIVE_ENABLED = Boolean(RECEIVER_ORIGIN);
const POLL_INTERVAL_MS = 1_000;
const AGENT_TURN_TIMEOUT_MS = 300_000;
const COMPILE_TIMEOUT_MS = 1_800_000;

type JsonRecord = Record<string, unknown>;

type VaultRef = {
  source: "vault";
  provider: "player-one";
  id: string;
};

type ConnectionRef = {
  source: "connection";
  provider: "player-one";
  adapter: string;
  id: string;
};

type PromptPersist = {
  name: string;
  title?: string;
  description?: string;
  kind?: string;
  tags?: string[];
  aliases?: string[];
  default?: boolean;
};

type PromptField = {
  type: string;
  id: string;
  label: string;
  options?: Array<{ value: string; label: string }>;
  persist?: PromptPersist;
};

type PromptTurn = {
  promptId: string;
  capturePromptId: string;
  fields: PromptField[];
};

type CapturedSecret = {
  receipt: {
    ref: VaultRef;
  };
  persisted?: {
    name: string;
    ref: VaultRef;
    secretRef: VaultRef;
  };
};

type VaultUseRequest = {
  id: string;
  itemId: string;
  projectId?: string;
  principalId?: string;
  agentId?: string;
  consumer: string;
  purpose: string;
  status: string;
  policy: {
    protocol: string;
    transport?: string;
    scheme?: string;
    host?: string;
    port?: number;
    methods?: string[];
    pathPrefixes?: string[];
    injection?: { type?: string };
    allowPrivateNetwork?: boolean;
  };
  limits: {
    maxConcurrentRequests: number;
  };
  bindingId?: string;
};

type VaultUseBinding = {
  id: string;
  itemId: string;
  consumer: string;
  limits: {
    maxConcurrentRequests: number;
  };
  revokedAt?: number;
};

type VaultUseSession = {
  id: string;
  itemId: string;
};

type FlowBuild = {
  id: string;
  workspaceId: string;
  flowName: string;
  status: string;
  shape: string;
  acceptedAt?: string | null;
  entryPointInputSchema?: JsonRecord | null;
  artifact: {
    env?: Record<string, string>;
  };
};

type FlowRun = {
  id: string;
  status: string;
  projectId: string;
  inputs: JsonRecord;
  startedAt: string;
};

type HistoryPage = {
  messages?: unknown[];
  hasMore?: boolean;
  oldestSeq?: number | null;
};

type WorkspaceReadResult = {
  content?: string;
  error?: string;
  message?: string;
};

type WorkspaceCreateResult = {
  workspaceId?: string;
  error?: string;
  message?: string;
};

type DurableCallbackChain = {
  statusEntry: JsonRecord;
  toolCallMessage: JsonRecord;
  toolCall: JsonRecord;
  toolResult: JsonRecord;
  completion: JsonRecord;
};

type JobRecord = {
  id: string;
  slug?: string;
};

type WorkspaceDirEntry = {
  name: string;
  path: string;
  kind: "directory" | "file";
};

type ReceiverState = {
  ok: boolean;
  oauth: {
    authorize: {
      requests: number;
      succeeded: number;
      failed: number;
    };
    token: {
      authorizationCode: number;
      refresh: number;
      accessIssued: number;
      refreshIssued: number;
      failed: number;
    };
    liveRefreshTokens: number;
  };
  api: {
    availability: {
      requests: number;
      active: number;
      peakActive: number;
      completed: number;
      recent: Array<{
        arrivalSequence: number;
        activeAtStart: number;
        tokenGeneration: number;
        startedAt: string;
        completedAt?: string;
        correlation?: string;
      }>;
    };
  };
};

let ctx: TestContext;
let projectId = "";
let clientId = "";
let clientSecret = "";
let workspaceId = "";
let flowName = "";
let jobSlug = "";
let canonicalSessionKey = "";
let acceptedBuildId = "";
let credentialRef: VaultRef | undefined;
let connectionRef: ConnectionRef | undefined;
const jobIds = new Set<string>();
const collectedTraces: Trace[] = [];

function requiredEnvironment(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required for the generic connection live E2E`);
  return value;
}

function requiredReceiverPort(): number {
  if (!RECEIVER_CONFIG) {
    throw new Error(`${RECEIVER_URL_ENV} is required for the generic connection live E2E`);
  }
  return RECEIVER_CONFIG.port;
}

function isRecord(value: unknown): value is JsonRecord {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function nestedVisit(
  value: unknown,
  visitor: (value: unknown, key?: string) => boolean | void,
  key?: string,
  seen = new WeakSet<object>(),
  depth = 0,
): boolean {
  if (depth > 24 || visitor(value, key) === true) return true;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (
      (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
      (trimmed.startsWith("[") && trimmed.endsWith("]"))
    ) {
      try {
        if (nestedVisit(JSON.parse(trimmed), visitor, key, seen, depth + 1)) return true;
      } catch {
        // Ordinary tool text is not necessarily JSON.
      }
    }
    return false;
  }
  if (!value || typeof value !== "object") return false;
  if (seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) {
    return value.some((entry) => nestedVisit(entry, visitor, undefined, seen, depth + 1));
  }
  return Object.entries(value).some(([entryKey, entry]) =>
    nestedVisit(entry, visitor, entryKey, seen, depth + 1),
  );
}

function findNamedString(value: unknown, names: Iterable<string>): string | undefined {
  const wanted = new Set(names);
  let found: string | undefined;
  nestedVisit(value, (entry, key) => {
    if (key && wanted.has(key) && typeof entry === "string" && entry.trim()) {
      found = entry.trim();
      return true;
    }
  });
  return found;
}

function findUrl(value: unknown, path: string): string | undefined {
  let found: string | undefined;
  nestedVisit(value, (entry) => {
    if (typeof entry !== "string") return;
    for (const match of entry.matchAll(/https?:\/\/[^\s"'<>]+/gu)) {
      const candidate = match[0].replace(/[),.;]+$/u, "");
      try {
        if (new URL(candidate).pathname === path) {
          found = candidate;
          return true;
        }
      } catch {
        // Ignore prose that only resembles a URL.
      }
    }
  });
  return found;
}

function findConnectionRef(value: unknown): ConnectionRef | undefined {
  let found: ConnectionRef | undefined;
  nestedVisit(value, (entry) => {
    if (
      isRecord(entry) &&
      entry.source === "connection" &&
      entry.provider === "player-one" &&
      typeof entry.adapter === "string" &&
      typeof entry.id === "string"
    ) {
      found = {
        source: "connection",
        provider: "player-one",
        adapter: entry.adapter,
        id: entry.id,
      };
      return true;
    }
  });
  return found;
}

function runToolEvents(
  trace: Trace,
  runId: string,
  toolName: string,
  type: TraceEvent["type"],
): TraceEvent[] {
  return trace.events.filter(
    (event) => event.runId === runId && event.type === type && event.toolName === toolName,
  );
}

function directNamedString(value: unknown, names: readonly string[]): string | undefined {
  if (!isRecord(value)) return undefined;
  for (const name of names) {
    const candidate = value[name];
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
  }
  return undefined;
}

function traceToolCallId(event: TraceEvent): string | undefined {
  const raw = isRecord(event.raw) ? event.raw : undefined;
  const data = isRecord(raw?.data) ? raw.data : undefined;
  const payload = isRecord(raw?.payload) ? raw.payload : undefined;
  return (
    directNamedString(data, ["toolCallId", "tool_call_id", "callId", "call_id"]) ??
    directNamedString(payload, ["toolCallId", "tool_call_id", "callId", "call_id"]) ??
    directNamedString(raw, ["toolCallId", "tool_call_id", "callId", "call_id"])
  );
}

function requireToolCallId(call: TraceEvent): string {
  const callId = traceToolCallId(call);
  if (!callId) {
    throw new Error(`The ${call.toolName ?? "unknown"} tool call had no exact toolCallId`);
  }
  return callId;
}

function assertNoClientSecret(value: unknown, label: string): void {
  const serialised = JSON.stringify(value);
  if (clientSecret && serialised?.includes(clientSecret)) {
    throw new Error(`The runtime-only receiver client secret leaked into ${label}`);
  }
}

function streamedResultsForCall(trace: Trace, call: TraceEvent): TraceEvent[] {
  const callId = requireToolCallId(call);
  if (!call.runId) throw new Error(`The ${call.toolName ?? "unknown"} tool call had no runId`);
  return trace.events.filter(
    (event) =>
      event.runId === call.runId &&
      event.type === "tool_result" &&
      event.toolName === call.toolName &&
      traceToolCallId(event) === callId,
  );
}

async function readPersistedMessagesOnce(exceededLabel: string): Promise<JsonRecord[]> {
  let before: number | undefined;
  const messages: JsonRecord[] = [];
  for (let pageNumber = 0; pageNumber < 50; pageNumber += 1) {
    const page = await ctx.client.request<HistoryPage>("chat.history.page", {
      sessionKey: canonicalSessionKey,
      limit: 100,
      ...(before === undefined ? {} : { before }),
    });
    assertNoClientSecret(page, "recovered chat history");

    messages.push(
      ...(page.messages ?? []).filter((entry): entry is JsonRecord => isRecord(entry)).reverse(),
    );
    if (!page.hasMore) return messages;
    if (
      typeof page.oldestSeq !== "number" ||
      !Number.isFinite(page.oldestSeq) ||
      page.oldestSeq <= 0 ||
      page.oldestSeq === before
    ) {
      throw new Error("Paginated chat history did not provide a valid earlier-page cursor");
    }
    before = page.oldestSeq;
  }
  throw new Error(`${exceededLabel} exceeded 50 paginated history pages`);
}

async function findPersistedMessageOnce(
  matches: (entry: JsonRecord) => boolean,
  exceededLabel: string,
): Promise<JsonRecord | undefined> {
  return (await readPersistedMessagesOnce(exceededLabel)).find((entry) => matches(entry));
}

async function persistedResultForCallOnce(
  toolName: string,
  callId: string,
): Promise<JsonRecord | undefined> {
  return findPersistedMessageOnce((entry) => {
    if (entry.role !== "toolResult") return false;
    const entryToolName =
      typeof entry.toolName === "string"
        ? entry.toolName
        : typeof entry.name === "string"
          ? entry.name
          : undefined;
    return (
      entryToolName === toolName &&
      directNamedString(entry, ["toolCallId", "tool_call_id", "callId", "call_id"]) === callId
    );
  }, "Exact tool-result lookup");
}

async function resultPayloadsForCall(trace: Trace, call: TraceEvent): Promise<unknown[]> {
  const callId = requireToolCallId(call);
  const streamed = streamedResultsForCall(trace, call);
  assertNoClientSecret(streamed, "streamed tool results");

  const persisted = await pollUntil(
    `Persisted ${call.toolName ?? "unknown"} result ${callId}`,
    30_000,
    () => persistedResultForCallOnce(call.toolName ?? "", callId),
  );
  return [...streamed, persisted];
}

function lifecycleBounds(trace: Trace, runId: string): { start: number; end: number } | undefined {
  const start = trace.events.findIndex(
    (event) => event.runId === runId && event.type === "lifecycle:start",
  );
  if (start < 0) return undefined;
  const relativeEnd = trace.events
    .slice(start + 1)
    .findIndex((event) => event.runId === runId && event.type === "lifecycle:end");
  if (relativeEnd < 0) return undefined;
  return { start, end: start + 1 + relativeEnd };
}

function toolCompleted(trace: Trace, toolName: string, runId: string): boolean {
  const bounds = lifecycleBounds(trace, runId);
  if (!bounds) return false;
  return trace.events.some(
    (event, index) =>
      index > bounds.start &&
      index < bounds.end &&
      event.runId === runId &&
      event.type === "tool_call" &&
      event.toolName === toolName,
  );
}

function recordTrace(trace: Trace): Trace {
  assertNoClientSecret(trace, "an agent trace");
  collectedTraces.push(trace);
  return trace;
}

function beginTrace(): void {
  ctx.collector.stop();
  ctx.collector = new TraceCollector(ctx.client);
  ctx.collector.collect(canonicalSessionKey);
}

async function pollUntil<T>(
  label: string,
  timeoutMs: number,
  check: () => Promise<T | undefined> | T | undefined,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await check();
    if (result !== undefined) return result;
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }
  throw new Error(`${label} did not become ready within ${timeoutMs}ms`);
}

async function waitForToolTurn(
  toolName: string,
  runId: string,
  timeoutMs = AGENT_TURN_TIMEOUT_MS,
): Promise<Trace> {
  return recordTrace(
    await pollUntil(`Agent run ${runId} containing ${toolName}`, timeoutMs, () => {
      const trace = ctx.collector.getTrace();
      return trace && toolCompleted(trace, toolName, runId) ? trace : undefined;
    }),
  );
}

async function waitForTurnEnd(runId: string, timeoutMs = AGENT_TURN_TIMEOUT_MS): Promise<Trace> {
  return recordTrace(
    await pollUntil(`Agent run ${runId} completion`, timeoutMs, () => {
      const trace = ctx.collector.getTrace();
      return trace && lifecycleBounds(trace, runId) ? trace : undefined;
    }),
  );
}

function persistedHistorySequence(entry: unknown, label: string): number {
  if (!isRecord(entry) || !isRecord(entry.__playerOne)) {
    throw new Error(`${label} had no durable transcript metadata`);
  }
  const sequence = entry.__playerOne.seq;
  if (typeof sequence !== "number" || !Number.isSafeInteger(sequence) || sequence <= 0) {
    throw new Error(`${label} had no valid durable transcript sequence`);
  }
  return sequence;
}

function isExactDurableConnectionStatusEntry(
  entry: JsonRecord,
  connectionId: string,
  expectedConnectionRef: ConnectionRef,
): boolean {
  const idempotencyKey = `${ADAPTER_ID}:${connectionId}:connected`;
  const transcriptMeta = isRecord(entry.__playerOne) ? entry.__playerOne : undefined;
  const provenance = isRecord(entry.provenance) ? entry.provenance : undefined;
  if (
    entry.role !== "user" ||
    entry.idempotencyKey !== idempotencyKey ||
    provenance?.kind !== "internal_system"
  ) {
    return false;
  }

  const embeddedSystemMeta =
    transcriptMeta?.kind === "system" && isRecord(transcriptMeta.system)
      ? transcriptMeta.system
      : undefined;
  const projectedSystemMeta = isRecord(entry.playerOneSystem) ? entry.playerOneSystem : undefined;
  return [embeddedSystemMeta, projectedSystemMeta].some((systemMeta) => {
    const data = isRecord(systemMeta?.data) ? systemMeta.data : undefined;
    const connection = findConnectionRef(data);
    return (
      systemMeta?.type === "connection-status" &&
      systemMeta?.rollupKey === `connection:${ADAPTER_ID}` &&
      data?.adapter === ADAPTER_ID &&
      data?.status === "connected" &&
      connection?.source === expectedConnectionRef.source &&
      connection?.provider === expectedConnectionRef.provider &&
      connection?.adapter === expectedConnectionRef.adapter &&
      connection?.id === expectedConnectionRef.id
    );
  });
}

function isOrdinaryUserMessage(entry: JsonRecord): boolean {
  const provenance = isRecord(entry.provenance) ? entry.provenance : undefined;
  return entry.role === "user" && provenance?.kind !== "internal_system";
}

function matchingDurableStatusToolCalls(
  entry: JsonRecord,
  connectionId: string,
  expectedConnectionRef: ConnectionRef,
): JsonRecord[] {
  if (entry.role !== "assistant" || !Array.isArray(entry.content)) return [];
  return entry.content.filter((block): block is JsonRecord => {
    if (
      !isRecord(block) ||
      block.type !== "toolCall" ||
      block.name !== "connections" ||
      !isRecord(block.arguments)
    ) {
      return false;
    }
    const args = block.arguments;
    const suppliedConnectionRef = findConnectionRef(args);
    const suppliedCredentialRef = isRecord(args.credentialRef) ? args.credentialRef : undefined;
    return (
      args.action === "status" &&
      (args.adapter ?? suppliedConnectionRef?.adapter) === ADAPTER_ID &&
      (args.connectionId === connectionId ||
        suppliedConnectionRef?.id === expectedConnectionRef.id ||
        suppliedCredentialRef?.id === expectedConnectionRef.id)
    );
  });
}

function isExactDurableToolResult(entry: JsonRecord, toolCallId: string): boolean {
  const toolName =
    typeof entry.toolName === "string"
      ? entry.toolName
      : typeof entry.name === "string"
        ? entry.name
        : undefined;
  return (
    entry.role === "toolResult" &&
    toolName === "connections" &&
    directNamedString(entry, ["toolCallId", "tool_call_id", "callId", "call_id"]) === toolCallId
  );
}

function isDurableFinalAssistantCompletion(entry: JsonRecord): boolean {
  if (entry.role !== "assistant" || entry.stopReason !== "stop") return false;
  return (
    !Array.isArray(entry.content) ||
    !entry.content.some(
      (block) =>
        isRecord(block) &&
        (block.type === "toolCall" ||
          block.type === "toolUse" ||
          block.type === "tool_call" ||
          block.type === "tool_use"),
    )
  );
}

function findDurableConnectionCallbackChain(
  messages: readonly JsonRecord[],
  connectionId: string,
  expectedConnectionRef: ConnectionRef,
): DurableCallbackChain | undefined {
  const ordered = messages
    .map((entry) => ({
      entry,
      sequence: persistedHistorySequence(entry, "Durable callback history entry"),
    }))
    .sort((left, right) => left.sequence - right.sequence);
  for (let index = 1; index < ordered.length; index += 1) {
    if (ordered[index]!.sequence <= ordered[index - 1]!.sequence) {
      throw new Error("Durable callback history had duplicate or non-increasing sequence numbers");
    }
  }

  const statusEntries = ordered.filter(({ entry }) =>
    isExactDurableConnectionStatusEntry(entry, connectionId, expectedConnectionRef),
  );
  if (statusEntries.length === 0) return undefined;
  if (statusEntries.length !== 1) {
    throw new Error("Durable callback history contained duplicate exact connection-status entries");
  }

  const status = statusEntries[0]!;
  const statusIndex = ordered.indexOf(status);
  let matchedCall:
    | {
        message: JsonRecord;
        block: JsonRecord;
        id: string;
        sequence: number;
      }
    | undefined;
  let matchedResult: { entry: JsonRecord; sequence: number } | undefined;
  for (let index = statusIndex + 1; index < ordered.length; index += 1) {
    const current = ordered[index]!;
    if (isOrdinaryUserMessage(current.entry)) {
      throw new Error(
        "An ordinary user message interrupted the durable OAuth callback before completion",
      );
    }

    const calls = matchingDurableStatusToolCalls(
      current.entry,
      connectionId,
      expectedConnectionRef,
    );
    if (calls.length > 1 || (matchedCall && calls.length > 0)) {
      throw new Error("Durable callback history contained ambiguous connections status tool calls");
    }
    if (calls.length === 1) {
      const block = calls[0]!;
      const id = directNamedString(block, ["id", "toolCallId", "tool_call_id"]);
      if (!id) throw new Error("Durable connections status tool call had no exact ID");
      matchedCall = {
        message: current.entry,
        block,
        id,
        sequence: current.sequence,
      };
      continue;
    }

    if (matchedCall && isExactDurableToolResult(current.entry, matchedCall.id)) {
      if (matchedResult) {
        throw new Error("Durable callback history contained duplicate exact status tool results");
      }
      if (!(status.sequence < matchedCall.sequence && matchedCall.sequence < current.sequence)) {
        throw new Error("Durable callback chain did not have monotonically increasing sequences");
      }
      matchedResult = { entry: current.entry, sequence: current.sequence };
      continue;
    }

    if (matchedResult && isDurableFinalAssistantCompletion(current.entry)) {
      if (
        !(
          status.sequence < matchedCall!.sequence &&
          matchedCall!.sequence < matchedResult.sequence &&
          matchedResult.sequence < current.sequence
        )
      ) {
        throw new Error("Durable callback chain did not have monotonically increasing sequences");
      }
      // A well-formed chain is not necessarily a CONNECTED one. The agent can
      // run `connections status` before the intent reaches complete, and that
      // result carries no stable connection reference -- the adapter only
      // returns one once connected. Accepting the first chain therefore ended
      // the poll early and failed at the caller with "OAuth callback status
      // returned no stable connection reference", 1 run in 3.
      //
      // So the chain must PROVE the connection rather than merely be shaped
      // like one. If this result cannot, drop it and keep scanning: the agent
      // polls, and a later call/result/completion triple after the same status
      // entry carries the ref. pollUntil then bounds the wait as before rather
      // than stopping at the first candidate.
      if (!findConnectionRef(matchedResult.entry)) {
        matchedCall = undefined;
        matchedResult = undefined;
        continue;
      }
      return {
        statusEntry: status.entry,
        toolCallMessage: matchedCall!.message,
        toolCall: matchedCall!.block,
        toolResult: matchedResult.entry,
        completion: current.entry,
      };
    }
  }
  return undefined;
}

async function waitForDurableConnectionCallbackChain(
  connectionId: string,
  expectedConnectionRef: ConnectionRef,
): Promise<DurableCallbackChain> {
  const idempotencyKey = `${ADAPTER_ID}:${connectionId}:connected`;
  return pollUntil(
    `Durable OAuth callback chain ${idempotencyKey}`,
    AGENT_TURN_TIMEOUT_MS,
    async () =>
      findDurableConnectionCallbackChain(
        await readPersistedMessagesOnce("Durable OAuth callback chain lookup"),
        connectionId,
        expectedConnectionRef,
      ),
  );
}

async function promptFromTrace(
  trace: Trace,
  requiredFieldId: string,
  runId: string,
): Promise<PromptTurn> {
  const promptCalls = runToolEvents(trace, runId, "user_prompt", "tool_call");
  const call = [...promptCalls].reverse().find((event) => {
    const fields = event.toolArgs?.fields;
    return (
      Array.isArray(fields) &&
      fields.some((field) => isRecord(field) && field.id === requiredFieldId)
    );
  });
  if (!call || !Array.isArray(call.toolArgs?.fields)) {
    throw new Error(`The expected ${requiredFieldId} user_prompt field was not rendered`);
  }

  const callId = requireToolCallId(call);
  const recovered = await pollUntil("Exactly correlated user prompt metadata", 30_000, async () => {
    const streamed = streamedResultsForCall(trace, call);
    const streamedPromptId = findNamedString(streamed, ["promptId"]);
    if (streamedPromptId) return streamedPromptId;

    const persisted = await persistedResultForCallOnce("user_prompt", callId);
    const persistedPromptId = findNamedString(persisted, ["promptId"]);
    if (persistedPromptId) return persistedPromptId;

    const response = await ctx.client.request<{
      activity?: {
        prompt?: {
          toolName?: string;
          toolCallId?: string;
          promptId?: string;
          status?: string;
        };
      } | null;
      sessionActivity?: {
        prompt?: {
          toolName?: string;
          toolCallId?: string;
          promptId?: string;
          status?: string;
        };
      } | null;
    }>("chat.activity", { sessionKey: canonicalSessionKey });
    assertNoClientSecret(response, "recovered chat activity");
    const activePrompt = (response.sessionActivity ?? response.activity)?.prompt;
    const activeCallId = activePrompt?.toolCallId ?? activePrompt?.promptId;
    if (
      activePrompt?.toolName !== "user_prompt" ||
      activePrompt.status !== "waiting" ||
      !activePrompt.promptId ||
      activeCallId !== callId
    ) {
      return undefined;
    }
    return activePrompt.promptId;
  });

  const fields = call.toolArgs.fields.filter(isRecord).map((field) => ({
    type: String(field.type ?? ""),
    id: String(field.id ?? ""),
    label: String(field.label ?? field.id ?? ""),
    options: Array.isArray(field.options)
      ? field.options.filter(isRecord).map((option) => ({
          value: String(option.value ?? ""),
          label: String(option.label ?? option.value ?? ""),
        }))
      : undefined,
    persist: isRecord(field.persist)
      ? {
          name: String(field.persist.name ?? ""),
          title: typeof field.persist.title === "string" ? field.persist.title : undefined,
          description:
            typeof field.persist.description === "string" ? field.persist.description : undefined,
          kind: typeof field.persist.kind === "string" ? field.persist.kind : undefined,
          tags: Array.isArray(field.persist.tags)
            ? field.persist.tags.filter((tag): tag is string => typeof tag === "string")
            : undefined,
          aliases: Array.isArray(field.persist.aliases)
            ? field.persist.aliases.filter((alias): alias is string => typeof alias === "string")
            : undefined,
          default: field.persist.default === true,
        }
      : undefined,
  }));
  return { promptId: recovered, capturePromptId: callId, fields };
}

async function sendTrackedMessage(sessionKey: string, message: string): Promise<string> {
  const sent = await ctx.client.sendMessage(sessionKey, message);
  const runId = isRecord(sent) ? directNamedString(sent, ["runId"]) : undefined;
  if (!runId) throw new Error("chat.send returned no runId for exact lifecycle correlation");
  return runId;
}

async function sendPromptResponse(
  sessionKey: string,
  prompt: PromptTurn,
  answers: JsonRecord,
  readableText: string,
  persisted?: Record<string, unknown>,
): Promise<string> {
  const payload = {
    skipped: false,
    answers,
    ...(persisted ? { persisted } : {}),
  };
  return sendTrackedMessage(
    sessionKey,
    `${readableText}\n\n<!-- user_prompt_response:${prompt.promptId} ${JSON.stringify(payload)} -->`,
  );
}

async function captureCredential(prompt: PromptTurn, field: PromptField): Promise<CapturedSecret> {
  if (!field.persist?.name) {
    throw new Error("The connection credential form did not request durable Vault storage");
  }
  const intent = {
    operation: "user-prompt",
    projectId,
    agentId: "main",
    promptId: prompt.capturePromptId,
    fieldId: field.id,
    fieldLabel: field.label,
    persist: {
      name: field.persist.name,
      fieldId: field.id,
      title: field.persist.title ?? field.label,
      description: field.persist.description,
      kind: field.persist.kind,
      tags: field.persist.tags,
      aliases: field.persist.aliases,
    },
  };
  const begin = await fetch(`${ctx.config.gatewayUrl}/__jobs__/vault/capture/begin`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${ctx.config.gatewayToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(intent),
  });
  const opened = (await begin.json().catch(() => null)) as {
    uploadPath?: unknown;
  } | null;
  if (!begin.ok || typeof opened?.uploadPath !== "string") {
    throw new Error(`Vault capture begin failed with HTTP ${begin.status}`);
  }

  const material = JSON.stringify({ clientId, clientSecret });
  const upload = await fetch(`${ctx.config.gatewayUrl}${opened.uploadPath}`, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${ctx.config.gatewayToken}`,
      "Content-Type": "application/octet-stream",
    },
    body: new Blob([material], { type: "application/octet-stream" }),
  });
  const result = (await upload.json().catch(() => null)) as CapturedSecret | null;
  if (!upload.ok || !result?.receipt?.ref?.id) {
    throw new Error(`Vault capture upload failed with HTTP ${upload.status}`);
  }
  return result;
}

async function vaultAdmin<T>(body: JsonRecord): Promise<T> {
  const response = await fetch(`${ctx.config.gatewayUrl}/__jobs__/vault/admin`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${ctx.config.gatewayToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ ...body, projectId }),
  });
  const payload = (await response.json().catch(() => null)) as T | null;
  if (!response.ok || payload === null) {
    throw new Error(
      `Vault admin action ${String(body.action ?? "unknown")} failed with HTTP ${response.status}`,
    );
  }
  return payload;
}

async function remoteFetch(url: string, method = "GET", emitBody = false): Promise<string> {
  const script = [
    `const url=${JSON.stringify(url)};`,
    `fetch(url,{method:${JSON.stringify(method)},redirect:"follow"})`,
    `.then(async(response)=>{if(!response.ok)throw new Error("http_"+response.status);`,
    emitBody ? `process.stdout.write(await response.text());})` : `process.stdout.write("ok");})`,
    `.catch(()=>process.exit(1));`,
  ].join("");
  const encoded = Buffer.from(script, "utf8").toString("base64");
  try {
    return await ctx.ssh.exec(
      `node -e "eval(Buffer.from('${encoded}','base64').toString('utf8'))"`,
      45_000,
    );
  } catch (cause) {
    // Carry the cause. This used to be `catch { throw new Error(...) }`, and
    // the message it threw names a CONCLUSION -- that the receiver could not
    // be reached -- while discarding what actually happened. A shakedown run
    // hit it three times and could not tell an ssh timeout from a non-2xx
    // from the receiver being down, because all three arrive here identically.
    // The url and method are in the message for the same reason: the failure
    // is unattributable without them.
    throw new Error(
      `The mai loopback receiver request failed (${method} ${url}): ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    );
  }
}

async function receiverState(correlation?: string): Promise<ReceiverState> {
  const url = new URL(RECEIVER_CONTROL_URL);
  if (correlation) url.searchParams.set("correlation", correlation);
  const raw = await remoteFetch(url.toString(), "GET", true);
  try {
    return JSON.parse(raw) as ReceiverState;
  } catch {
    throw new Error("The receiver returned an invalid redacted control response");
  }
}

async function resetReceiver(): Promise<void> {
  await remoteFetch(RECEIVER_CONTROL_URL, "DELETE");
}

async function followAuthorisation(url: string): Promise<void> {
  await remoteFetch(url);
}

async function waitForPendingUseRequest(itemId: string): Promise<VaultUseRequest> {
  return pollUntil("Exact Vault use request", AGENT_TURN_TIMEOUT_MS, async () => {
    const response = await vaultAdmin<{ requests?: VaultUseRequest[] }>({
      action: "requests",
      status: "pending",
    });
    return response.requests?.find(
      (request) =>
        request.itemId === itemId &&
        request.projectId === projectId &&
        request.principalId === `flow:${workspaceId}:${flowName}` &&
        request.consumer === ADAPTER_ID &&
        request.policy.pathPrefixes?.includes(POLICY_PATH_PREFIX),
    );
  });
}

async function waitForBuild(): Promise<FlowBuild> {
  return pollUntil("Accepted Flowdown build", COMPILE_TIMEOUT_MS, async () => {
    const response = await ctx.client.request<{ builds: FlowBuild[] }>("flow.builds.list", {
      workspaceId,
      flowName,
      status: "built",
      limit: 10,
    });
    return response.builds.find((build) => build.status === "built" && Boolean(build.acceptedAt));
  });
}

async function waitForRun(correlation: string): Promise<FlowRun> {
  return pollUntil("Completed approved Flowdown run", AGENT_TURN_TIMEOUT_MS, async () => {
    const response = await ctx.client.request<{ runs: FlowRun[] }>("flow.runs.list", {
      workspaceId,
      flowName,
      projectId,
      limit: 50,
    });
    return response.runs.find(
      (run) => run.inputs.correlation === correlation && run.status === "completed",
    );
  });
}

async function readRunResult(runId: string): Promise<unknown> {
  const response = await ctx.client.request<{
    events: Array<{ kind: string; payload?: unknown }>;
  }>("flow.runs.events", { runId, limit: 10_000 });
  const saved = [...response.events].reverse().find((event) => event.kind === "result_saved");
  if (!isRecord(saved?.payload) || !("result" in saved.payload)) {
    throw new Error(`Flowdown run ${runId} has no durable result_saved event`);
  }
  return saved.payload.result;
}

function exactWorkspaceFileContent(path: string, result: WorkspaceReadResult | undefined): string {
  if (typeof result?.content === "string" && result.content.length > 0) {
    return result.content;
  }
  const error =
    typeof result?.error === "string" && result.error.length > 0
      ? result.error
      : "no non-empty content returned";
  const message =
    typeof result?.message === "string" && result.message.length > 0 ? ` ${result.message}` : "";
  throw new Error(`workspace_read_file failed for exact fixture ${path}: ${error}${message}`);
}

function exactCreatedWorkspaceId(result: WorkspaceCreateResult | undefined): string {
  if (
    typeof result?.workspaceId === "string" &&
    /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(result.workspaceId)
  ) {
    return result.workspaceId;
  }
  const error =
    typeof result?.error === "string" && result.error.length > 0
      ? result.error
      : "no valid workspaceId returned";
  const message =
    typeof result?.message === "string" && result.message.length > 0 ? ` ${result.message}` : "";
  throw new Error(`workspace_create failed for disposable E2E workspace: ${error}${message}`);
}

async function readWorkspaceFile(path: string): Promise<string> {
  const result = await ctx.client.invokeTool<WorkspaceReadResult>(
    "workspace_read_file",
    {
      workspaceId,
      path,
    },
    canonicalSessionKey,
  );
  return exactWorkspaceFileContent(path, result);
}

function runtimeCredentialsCall(
  expression: ts.Expression | undefined,
): ts.CallExpression | undefined {
  if (!expression || !ts.isCallExpression(expression)) return undefined;
  const method = expression.expression;
  if (
    !ts.isPropertyAccessExpression(method) ||
    (method.name.text !== "use" && method.name.text !== "request")
  ) {
    return undefined;
  }
  const credentials = method.expression; // secret-scan-ok: TypeScript AST node, not credential material
  if (
    !ts.isPropertyAccessExpression(credentials) ||
    credentials.name.text !== "credentials" ||
    !ts.isIdentifier(credentials.expression) ||
    credentials.expression.text !== "rt"
  ) {
    return undefined;
  }
  return expression;
}

function directFunctionBodyStatement(
  node: ts.Node,
): { block: ts.Block; statement: ts.Statement } | undefined {
  let current = node;
  while (current.parent && !ts.isBlock(current.parent)) current = current.parent;
  if (!current.parent || !ts.isBlock(current.parent)) return undefined;
  const block = current.parent;
  const statement = block.statements.find((candidate) => candidate === current);
  if (!statement) return undefined;
  const owner = block.parent;
  if (
    !ts.isFunctionDeclaration(owner) &&
    !ts.isFunctionExpression(owner) &&
    !ts.isArrowFunction(owner) &&
    !ts.isMethodDeclaration(owner)
  ) {
    return undefined;
  }
  return { block, statement };
}

function joinedRequestAwait(node: ts.AwaitExpression): ts.ArrayLiteralExpression | undefined {
  const call = node.expression;
  if (!ts.isCallExpression(call) || call.arguments.length !== 1) return undefined;
  const method = call.expression;
  if (
    !ts.isPropertyAccessExpression(method) ||
    !ts.isIdentifier(method.expression) ||
    method.expression.text !== "Promise" ||
    method.name.text !== "all"
  ) {
    return undefined;
  }
  const requests = call.arguments[0];
  if (
    !ts.isArrayLiteralExpression(requests) ||
    requests.elements.length !== 2 ||
    !ts.isIdentifier(requests.elements[0]) ||
    requests.elements[0].text !== "firstRequest" ||
    !ts.isIdentifier(requests.elements[1]) ||
    requests.elements[1].text !== "secondRequest"
  ) {
    return undefined;
  }
  return requests;
}

function assertConcurrentRequestShape(artifactSource: string): void {
  const sourceFile = ts.createSourceFile(
    "artifact.mjs",
    artifactSource,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.JS,
  );
  const parseDiagnostics = (
    sourceFile as ts.SourceFile & { parseDiagnostics?: readonly ts.Diagnostic[] }
  ).parseDiagnostics;
  if (parseDiagnostics && parseDiagnostics.length > 0) {
    throw new Error("Generated artifact could not be parsed for concurrency verification");
  }

  const declarations = new Map<string, ts.VariableDeclaration[]>();
  const joins: Array<{ awaitExpression: ts.AwaitExpression; requests: ts.ArrayLiteralExpression }> =
    [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      (node.name.text === "firstRequest" || node.name.text === "secondRequest")
    ) {
      const matches = declarations.get(node.name.text) ?? [];
      matches.push(node);
      declarations.set(node.name.text, matches);
    }
    if (ts.isAwaitExpression(node)) {
      const requests = joinedRequestAwait(node);
      if (requests) joins.push({ awaitExpression: node, requests });
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);

  const firstDeclarations = declarations.get("firstRequest") ?? [];
  const secondDeclarations = declarations.get("secondRequest") ?? [];
  if (firstDeclarations.length !== 1 || secondDeclarations.length !== 1 || joins.length !== 1) {
    throw new Error(
      "Generated artifact must contain exactly one firstRequest, one secondRequest and one joined Promise.all await",
    );
  }

  const firstDeclaration = firstDeclarations[0]!;
  const secondDeclaration = secondDeclarations[0]!;
  const join = joins[0]!;
  const firstCall = runtimeCredentialsCall(firstDeclaration.initializer);
  const secondCall = runtimeCredentialsCall(secondDeclaration.initializer);
  if (!firstCall || !secondCall) {
    throw new Error(
      "Generated artifact request variables must directly call rt.credentials.use or request",
    );
  }
  if (
    !ts.isVariableDeclarationList(firstDeclaration.parent) ||
    !ts.isVariableDeclarationList(secondDeclaration.parent) ||
    (firstDeclaration.parent.flags & ts.NodeFlags.Const) === 0 ||
    (secondDeclaration.parent.flags & ts.NodeFlags.Const) === 0
  ) {
    throw new Error("Generated artifact request promises must be immutable const declarations");
  }

  const firstLocation = directFunctionBodyStatement(firstDeclaration);
  const secondLocation = directFunctionBodyStatement(secondDeclaration);
  const joinLocation = directFunctionBodyStatement(join.awaitExpression);
  if (
    !firstLocation ||
    !secondLocation ||
    !joinLocation ||
    firstLocation.block !== secondLocation.block ||
    firstLocation.block !== joinLocation.block
  ) {
    throw new Error(
      "Generated artifact request creation and joined await must be direct statements in one function body",
    );
  }
  const joinIsDirect =
    (ts.isExpressionStatement(joinLocation.statement) &&
      joinLocation.statement.expression === join.awaitExpression) ||
    (ts.isVariableStatement(joinLocation.statement) &&
      joinLocation.statement.declarationList.declarations.some(
        (declaration) => declaration.initializer === join.awaitExpression,
      ));
  if (!joinIsDirect) {
    throw new Error(
      "Generated artifact Promise.all await must be an unconditional direct statement",
    );
  }

  const statements = firstLocation.block.statements;
  const firstIndex = statements.indexOf(firstLocation.statement);
  const secondIndex = statements.indexOf(secondLocation.statement);
  const joinIndex = statements.indexOf(joinLocation.statement);
  if (!(firstIndex < secondIndex && secondIndex < joinIndex)) {
    throw new Error("Generated artifact did not start both requests before their joined await");
  }

  const allowedRequestIdentifiers = new Set<ts.Node>([
    firstDeclaration.name,
    secondDeclaration.name,
    join.requests.elements[0]!,
    join.requests.elements[1]!,
  ]);
  const firstStart = firstLocation.statement.getStart(sourceFile);
  const joinStart = join.awaitExpression.getStart(sourceFile);
  let interveningAwait = false;
  let prematureConsumption: string | undefined;
  const inspectPreJoin = (node: ts.Node): void => {
    const start = node.getStart(sourceFile);
    if (
      node !== join.awaitExpression &&
      ts.isAwaitExpression(node) &&
      start >= firstStart &&
      start < joinStart
    ) {
      interveningAwait = true;
    }
    if (
      ts.isIdentifier(node) &&
      (node.text === "firstRequest" || node.text === "secondRequest") &&
      start >= firstStart &&
      start < joinStart &&
      !allowedRequestIdentifiers.has(node)
    ) {
      prematureConsumption = node.text;
    }
    ts.forEachChild(node, inspectPreJoin);
  };
  inspectPreJoin(sourceFile);
  if (interveningAwait) {
    throw new Error(
      "Generated artifact awaited work before both credential requests reached Promise.all",
    );
  }
  if (prematureConsumption) {
    throw new Error(`Generated artifact consumed ${prematureConsumption} before the joined await`);
  }

  expect(firstCall.getText(sourceFile)).toContain(":first");
  expect(secondCall.getText(sourceFile)).toContain(":second");
}

async function listExactFixtureJobs(): Promise<JobRecord[]> {
  if (!jobSlug || !projectId) return [];
  const response = await ctx.client.request<{ jobs?: JobRecord[] }>("job.list", {
    projectId,
    search: jobSlug,
    limit: 100,
  });
  return (response.jobs ?? []).filter((job) => job.slug === jobSlug);
}

async function cleanupJobs(): Promise<void> {
  for (const job of await listExactFixtureJobs()) jobIds.add(job.id);
  const failures: Error[] = [];
  for (const jobId of jobIds) {
    try {
      await ctx.client.request("job.delete", { jobId, reason: "test cleanup" });
    } catch (error) {
      failures.push(error instanceof Error ? error : new Error(String(error)));
    }
  }

  const remaining = await listExactFixtureJobs();
  if (remaining.length > 0) {
    failures.push(new Error(`Scoped cleanup left ${remaining.length} exact compile job(s) behind`));
  }
  if (failures.length > 0) {
    throw new AggregateError(failures, `${failures.length} exact job cleanup operation(s) failed`);
  }
}

async function cleanupFlowRuns(): Promise<void> {
  if (!workspaceId || !flowName) return;
  await pollUntil("Fixture Flowdown runs becoming terminal", 30_000, async () => {
    const response = await ctx.client.request<{ runs: FlowRun[] }>("flow.runs.list", {
      workspaceId,
      flowName,
      projectId,
      limit: 100,
    });
    const active = response.runs.filter(
      (run) =>
        run.status === "running" || run.status === "suspended" || run.status === "awaiting_child",
    );
    for (const run of active) {
      await ctx.client.request("flow.runs.stop", {
        runId: run.id,
        reason: "generic_connection_e2e_cleanup",
      });
    }
    return active.length === 0 ? true : undefined;
  });
  await ctx.client.request("flow.runs.clear", {
    workspaceId,
    flowName,
    status: ["completed", "failed", "stopped", "cancelled"],
  });
  await pollUntil("Exact fixture Flowdown run cleanup", 30_000, async () => {
    const response = await ctx.client.request<{ runs: FlowRun[] }>("flow.runs.list", {
      workspaceId,
      flowName,
      projectId,
      limit: 100,
    });
    return response.runs.length === 0 ? true : undefined;
  });
}

function exactFixtureFlowRoot(): string {
  if (!workspaceId || !/^generic-connection-e2e-\d+-[0-9a-f]{8}$/u.test(flowName)) {
    throw new Error("Refusing flow cleanup outside the exact disposable E2E fixture");
  }
  return `flows/${flowName}`;
}

async function listWorkspaceDirectoryEntries(
  path: string,
  allowMissing: boolean,
): Promise<WorkspaceDirEntry[]> {
  const result = await ctx.client.invokeTool<
    WorkspaceDirEntry[] | { error?: string; message?: string }
  >(
    "workspace_list_files",
    {
      workspaceId,
      path,
    },
    canonicalSessionKey,
  );
  if (Array.isArray(result)) {
    if (
      !result.every(
        (entry) =>
          entry &&
          typeof entry.name === "string" &&
          typeof entry.path === "string" &&
          (entry.kind === "directory" || entry.kind === "file"),
      )
    ) {
      throw new Error(`Workspace listing returned invalid entries beneath ${path}`);
    }
    return result;
  }
  const message = typeof result.message === "string" ? result.message : "";
  if (allowMissing && /(?:ENOENT|no such file|not found)/iu.test(message)) return [];
  throw new Error(
    `Could not enumerate exact fixture path ${path}: ${result.error ?? "unknown"} ${message}`.trim(),
  );
}

async function collectExactFixtureFlowFiles(root: string): Promise<string[]> {
  const directories = [root];
  const visited = new Set<string>();
  const files: string[] = [];
  while (directories.length > 0) {
    const directory = directories.shift()!;
    if (visited.has(directory)) continue;
    visited.add(directory);
    const entries = await listWorkspaceDirectoryEntries(directory, directory === root);
    for (const entry of entries) {
      const entryPath = entry.path.replaceAll("\\", "/");
      if (
        entryPath !== entry.path ||
        !entryPath.startsWith(`${root}/`) ||
        entryPath.split("/").some((segment) => segment === "." || segment === "..")
      ) {
        throw new Error(`Refusing out-of-scope fixture cleanup path: ${entry.path}`);
      }
      if (entry.kind === "directory") directories.push(entryPath);
      else files.push(entryPath);
    }
  }
  return files;
}

async function cleanupExactFixtureFlowFiles(): Promise<void> {
  if (!workspaceId || !flowName) return;
  const root = exactFixtureFlowRoot();
  const files = await collectExactFixtureFlowFiles(root);
  const orderedFiles = files.sort((left, right) => right.length - left.length);
  for (let offset = 0; offset < orderedFiles.length; offset += 8) {
    await Promise.all(
      orderedFiles.slice(offset, offset + 8).map(async (path) => {
        const deleted = await ctx.client.invokeTool<{
          deleted?: boolean;
          path?: string;
          error?: string;
          message?: string;
        }>(
          "workspace_delete_file",
          {
            workspaceId,
            path,
          },
          canonicalSessionKey,
        );
        if (deleted.deleted !== true || deleted.path !== path) {
          throw new Error(
            `Exact fixture file deletion was not verified for ${path}: ${deleted.error ?? "unknown"} ${deleted.message ?? ""}`.trim(),
          );
        }
      }),
    );
  }
  const remaining = await collectExactFixtureFlowFiles(root);
  if (remaining.length > 0) {
    throw new Error(`Scoped cleanup left ${remaining.length} exact generated flow file(s) behind`);
  }
}

async function assertExpectedRetainedBuildHistory(): Promise<void> {
  if (!acceptedBuildId) return;
  const response = await ctx.client.request<{ build?: FlowBuild }>("flow.builds.get", {
    buildId: acceptedBuildId,
  });
  if (
    response.build?.id !== acceptedBuildId ||
    response.build.workspaceId !== workspaceId ||
    response.build.flowName !== flowName
  ) {
    throw new Error("The exact retained Flowdown build-history record was not verifiable");
  }
}

async function cleanupVaultFixture(): Promise<void> {
  const ref = connectionRef
    ? { source: "vault" as const, provider: "player-one" as const, id: connectionRef.id }
    : credentialRef;
  if (!ref) return;

  const sessions = await vaultAdmin<{ sessions?: VaultUseSession[] }>({
    action: "sessions",
  });
  for (const session of sessions.sessions ?? []) {
    if (session.itemId === ref.id) {
      await vaultAdmin({
        action: "session_revoke",
        sessionId: session.id,
      });
    }
  }

  const bindings = await vaultAdmin<{ bindings?: VaultUseBinding[] }>({
    action: "bindings",
    ref,
  });
  for (const binding of bindings.bindings ?? []) {
    if (!binding.revokedAt) {
      await vaultAdmin({
        action: "binding_revoke",
        bindingId: binding.id,
      });
    }
  }

  const remainingSessions = await vaultAdmin<{ sessions?: VaultUseSession[] }>({
    action: "sessions",
  });
  if ((remainingSessions.sessions ?? []).some((session) => session.itemId === ref.id)) {
    throw new Error("Scoped Vault cleanup left an exact use session behind");
  }
  const remainingBindings = await vaultAdmin<{ bindings?: VaultUseBinding[] }>({
    action: "bindings",
    ref,
  });
  if ((remainingBindings.bindings ?? []).some((binding) => !binding.revokedAt)) {
    throw new Error("Scoped Vault cleanup left an active exact binding behind");
  }

  await vaultAdmin({
    action: "delete",
    ref,
    confirm: `delete:${ref.id}`,
  });
}

beforeAll(async () => {
  if (!LIVE_ENABLED) return;
  projectId = requiredEnvironment("PLAYER_ONE_TEST_PROJECT_ID");
  clientId = process.env.PLAYER_ONE_TEST_CONNECTION_CLIENT_ID?.trim() || "player-one-e2e-client";
  clientSecret = requiredEnvironment("PLAYER_ONE_TEST_CONNECTION_CLIENT_SECRET"); // secret-scan-ok: runtime environment
  ctx = await createTestContext();
  await resetReceiver();
  const health = await remoteFetch(`${RECEIVER_ORIGIN}/health`, "GET", true);
  const parsed = JSON.parse(health) as { ok?: boolean };
  if (parsed.ok !== true) throw new Error("The mai OAuth receiver is not healthy");
}, 90_000);

afterAll(async () => {
  if (!ctx) return;
  const failures: Error[] = [];
  const attempt = async (operation: () => Promise<void>) => {
    try {
      await operation();
    } catch (error) {
      failures.push(error instanceof Error ? error : new Error(String(error)));
    }
  };

  await attempt(cleanupFlowRuns);
  await attempt(cleanupJobs);
  let fixtureFlowFilesCleaned = false;
  await attempt(async () => {
    await cleanupExactFixtureFlowFiles();
    fixtureFlowFilesCleaned = true;
  });
  await attempt(cleanupVaultFixture);
  if (workspaceId && fixtureFlowFilesCleaned) {
    await attempt(async () => {
      await ctx.client.request("workspace.delete", { id: workspaceId });
      const workspaces = await ctx.client.request<Array<{ id: string }>>("workspace.list", {});
      if (workspaces.some((workspace) => workspace.id === workspaceId)) {
        throw new Error("Scoped cleanup left the exact disposable workspace catalogue row behind");
      }
    });
  }
  // Build history has no exact-delete RPC. Verify the one retained row instead of using global retention cleanup.
  await attempt(assertExpectedRetainedBuildHistory);
  if (canonicalSessionKey) {
    await attempt(async () => {
      await permanentlyDeleteTestChats(ctx.client, [canonicalSessionKey]);
    });
  }
  await attempt(resetReceiver);
  await teardownTestContext(ctx);

  if (failures.length > 0) {
    throw new AggregateError(
      failures,
      `${failures.length} generic connection E2E cleanup operation(s) failed`,
    );
  }
}, 180_000);

describe("durable OAuth callback provenance", () => {
  const connectionId = "callback-intent-1";
  const expectedConnectionRef: ConnectionRef = {
    source: "connection",
    provider: "player-one",
    adapter: ADAPTER_ID,
    id: "credential-1",
  };

  function callbackHistory(
    options: {
      includeCompletion?: boolean;
      ordinaryUserAt?: "before-call" | "after-result";
      systemProjection?: "embedded" | "projected";
    } = {},
  ): JsonRecord[] {
    let sequence = 10;
    const entries: JsonRecord[] = [];
    const idempotencyKey = `${ADAPTER_ID}:${connectionId}:connected`;
    const systemMeta: JsonRecord = {
      type: "connection-status",
      rollupKey: `connection:${ADAPTER_ID}`,
      data: {
        adapter: ADAPTER_ID,
        status: "connected",
        connectionRef: expectedConnectionRef,
      },
    };
    const embeddedSystemMetadata = options.systemProjection === "embedded";
    const statusEntry: JsonRecord = {
      role: "user",
      idempotencyKey,
      provenance: { kind: "internal_system" },
      __playerOne: embeddedSystemMetadata
        ? { seq: sequence++, kind: "system", system: systemMeta }
        : {
            seq: sequence++,
            clientMessageId: idempotencyKey,
            id: "callback-status-entry-1",
          },
      ...(embeddedSystemMetadata ? {} : { playerOneSystem: systemMeta }),
    };
    entries.push(statusEntry);
    if (options.ordinaryUserAt === "before-call") {
      entries.push({
        role: "user",
        content: "Did it work?",
        __playerOne: { seq: sequence++ },
      });
    }
    const toolCallMessage: JsonRecord = {
      role: "assistant",
      content: [
        {
          type: "toolCall",
          id: "callback-status-call-1",
          name: "connections",
          arguments: {
            action: "status",
            adapter: ADAPTER_ID,
            connectionId,
            connectionRef: expectedConnectionRef,
          },
        },
      ],
      stopReason: "toolUse",
      __playerOne: { seq: sequence++ },
    };
    entries.push(toolCallMessage);
    const toolResult: JsonRecord = {
      role: "toolResult",
      toolCallId: "callback-status-call-1",
      toolName: "connections",
      content: JSON.stringify({ connectionRef: expectedConnectionRef }),
      __playerOne: { seq: sequence++ },
    };
    entries.push(toolResult);
    if (options.ordinaryUserAt === "after-result") {
      entries.push({
        role: "user",
        content: "Did it work?",
        __playerOne: { seq: sequence++ },
      });
    }
    if (options.includeCompletion !== false) {
      entries.push({
        role: "assistant",
        content: [
          {
            type: "text",
            text: `Connected with ${JSON.stringify({ connectionRef: expectedConnectionRef })}`,
          },
        ],
        stopReason: "stop",
        __playerOne: { seq: sequence++ },
      });
    }
    return entries.reverse();
  }

  it("correlates one typed entry through its exact result and final assistant completion", () => {
    const chain = findDurableConnectionCallbackChain(
      callbackHistory(),
      connectionId,
      expectedConnectionRef,
    );
    expect(chain?.toolCall).toMatchObject({
      id: "callback-status-call-1",
      name: "connections",
      arguments: {
        action: "status",
        adapter: ADAPTER_ID,
        connectionId,
      },
    });
    expect(findConnectionRef(chain?.toolResult)).toEqual(expectedConnectionRef);
    expect(chain?.completion.stopReason).toBe("stop");
  });

  it("also accepts the embedded system metadata representation", () => {
    expect(
      findDurableConnectionCallbackChain(
        callbackHistory({ systemProjection: "embedded" }),
        connectionId,
        expectedConnectionRef,
      ),
    ).toBeDefined();
  });

  it("does not complete the chain when the exact result has no final assistant row", () => {
    expect(
      findDurableConnectionCallbackChain(
        callbackHistory({ includeCompletion: false }),
        connectionId,
        expectedConnectionRef,
      ),
    ).toBeUndefined();
  });

  it.each(["before-call", "after-result"] as const)(
    "rejects an ordinary user turn %s inside the callback chain",
    (ordinaryUserAt) => {
      expect(() =>
        findDurableConnectionCallbackChain(
          callbackHistory({ ordinaryUserAt }),
          connectionId,
          expectedConnectionRef,
        ),
      ).toThrow(/ordinary user message/u);
    },
  );
});

describe("generated artifact concurrency proof", () => {
  it("accepts two direct request promises joined by one Promise.all await", () => {
    expect(() =>
      assertConcurrentRequestShape(`
        async function main() {
          const firstRequest = rt.credentials.use("scheduler:first");
          const secondRequest = rt.credentials.request("scheduler:second");
          const [first, second] = await Promise.all([firstRequest, secondRequest]);
          return [first, second];
        }
      `),
    ).not.toThrow();
  });

  it.each([
    [
      "awaiting the first request before the join",
      `
        async function main() {
          const firstRequest = rt.credentials.use("scheduler:first");
          const secondRequest = rt.credentials.request("scheduler:second");
          await firstRequest;
          await Promise.all([firstRequest, secondRequest]);
        }
      `,
    ],
    [
      "consuming a request through then before the join",
      `
        async function main() {
          const firstRequest = rt.credentials.use("scheduler:first");
          const secondRequest = rt.credentials.request("scheduler:second");
          firstRequest.then(() => undefined);
          await Promise.all([firstRequest, secondRequest]);
        }
      `,
    ],
    [
      "hiding the expected shape in a comment",
      `
        async function main() {
          // const firstRequest = rt.credentials.use("scheduler:first");
          // const secondRequest = rt.credentials.request("scheduler:second");
          // await Promise.all([firstRequest, secondRequest]);
          return "not concurrent";
        }
      `,
    ],
    [
      "declaring a duplicate request identifier",
      `
        async function main() {
          const firstRequest = rt.credentials.use("scheduler:first");
          const secondRequest = rt.credentials.request("scheduler:second");
          await Promise.all([firstRequest, secondRequest]);
        }
        async function decoy() {
          const firstRequest = rt.credentials.use("scheduler:first");
          return firstRequest;
        }
      `,
    ],
  ])("rejects %s", (_label, artifactSource) => {
    expect(() => assertConcurrentRequestShape(artifactSource)).toThrow();
  });
});

describe("workspace file result extraction", () => {
  it("returns exact non-empty workspace content", () => {
    expect(exactWorkspaceFileContent("flows/fixture/FLOW.md", { content: "exact source\n" })).toBe(
      "exact source\n",
    );
  });

  it("reports the exact workspace tool error when content is absent", () => {
    expect(() =>
      exactWorkspaceFileContent("flows/fixture/artifact.mjs", {
        error: "ENOENT",
        message: "No such file",
      }),
    ).toThrow(
      "workspace_read_file failed for exact fixture flows/fixture/artifact.mjs: ENOENT No such file",
    );
  });
});

describe("workspace creation result extraction", () => {
  it("returns the exact workspace UUID", () => {
    expect(
      exactCreatedWorkspaceId({
        workspaceId: "5f486e22-02f4-4fe5-8077-4d8da19460cb",
      }),
    ).toBe("5f486e22-02f4-4fe5-8077-4d8da19460cb");
  });

  it("reports the exact workspace creation error when the ID is absent", () => {
    expect(() =>
      exactCreatedWorkspaceId({
        error: "workspace_create_failed",
        message: "Project is not available",
      }),
    ).toThrow(
      "workspace_create failed for disposable E2E workspace: workspace_create_failed Project is not available",
    );
  });
});

describe.skipIf(!LIVE_ENABLED)("generic connection Flowdown live E2E", () => {
  it("connects, compiles, approves and queues two concurrent credential requests in one chat", async () => {
    const suffix = `${Date.now()}-${randomUUID().slice(0, 8)}`;
    flowName = `generic-connection-e2e-${suffix}`;
    const flowPath = `flows/${flowName}/FLOW.md`;
    jobSlug = `compile-${flowName}`;
    const sessionKey = `e2e:generic-connection-flowdown:${suffix}`;
    canonicalSessionKey = `agent:main:${sessionKey}`;
    const source = readFileSync(
      new URL("../../platform-tests/fixtures/flowdown-generic-connection/FLOW.md", import.meta.url),
      "utf8",
    ).replaceAll("{{FLOW_NAME}}", flowName);

    await ctx.client.request("session_index.assignInitial", {
      sessionKey: canonicalSessionKey,
      projectId,
    });
    const indexed = await ctx.client.request<{
      session?: { projectId?: string } | null;
    }>("session_index.get", { sessionKey: canonicalSessionKey });
    expect(indexed.session?.projectId).toBe(projectId);

    const workspace = await ctx.client.invokeTool<WorkspaceCreateResult>(
      "workspace_create",
      {
        name: `Generic Connection E2E ${suffix}`,
        description: "Disposable workspace for the generic connection and Flowdown live E2E",
        project_id: projectId,
      },
      canonicalSessionKey,
    );
    workspaceId = exactCreatedWorkspaceId(workspace);
    expect(workspaceId).toBe(workspace.workspaceId);

    beginTrace();
    const optionsRunId = await sendTrackedMessage(
      sessionKey,
      "[TEST MODE: the expected natural pause is the first catalogue setup form.] " +
        `Connect the catalogue adapter '${ADAPTER_ID}' through the normal generic connection workflow. ` +
        "Call connections catalogue first. Render only its first staged setup form through user_prompt exactly as returned, then stop. " +
        "Do not choose an access level for me, do not ask for a secret in chat, and do not start the connection yet. " +
        "After the later OAuth completion, its typed callback turn must itself call connections status so the exact stable connectionRef is durably available in the tool result, then finish normally; do not wait for another user turn.",
    );
    const optionsTrace = await waitForToolTurn("user_prompt", optionsRunId);
    expectToolCalled(optionsTrace, "connections");
    const catalogueCall = runToolEvents(
      optionsTrace,
      optionsRunId,
      "connections",
      "tool_call",
    ).find((event) => event.toolArgs?.action === "catalogue");
    expect(catalogueCall?.toolArgs).toMatchObject({ action: "catalogue" });
    const optionsPrompt = await promptFromTrace(optionsTrace, "access", optionsRunId);
    const accessField = optionsPrompt.fields.find((field) => field.id === "access");
    expect(accessField?.type).toBe("choice");
    expect(accessField?.options).toContainEqual(expect.objectContaining({ value: "readonly" }));
    expect(optionsPrompt.fields.some((field) => field.type === "secret")).toBe(false);

    beginTrace();
    const accessRunId = await sendPromptResponse(
      sessionKey,
      optionsPrompt,
      { access: "readonly" },
      `**${accessField?.label ?? "Access"}:** Read only`,
    );
    let credentialPromptTrace = await waitForTurnEnd(accessRunId);
    let credentialPromptRunId = accessRunId;
    const accessRunPromptCalls = runToolEvents(
      credentialPromptTrace,
      accessRunId,
      "user_prompt",
      "tool_call",
    );
    const renderedCredentialPrompt = accessRunPromptCalls.some(
      (event) =>
        Array.isArray(event.toolArgs?.fields) &&
        event.toolArgs.fields.some((field) => isRecord(field) && field.id === "credentialRef"),
    );
    if (!renderedCredentialPrompt) {
      if (accessRunPromptCalls.length > 0) {
        throw new Error(
          "Access response reached a different waiting user_prompt; refusing to steer past it",
        );
      }
      const prematurelyStarted = runToolEvents(
        credentialPromptTrace,
        accessRunId,
        "connections",
        "tool_call",
      ).some((event) => event.toolArgs?.action === "start");
      if (prematurelyStarted) {
        throw new Error("Connection started before the catalogue credentials form was completed");
      }

      beginTrace();
      credentialPromptRunId = await sendTrackedMessage(
        sessionKey,
        `The access-stage response immediately above is complete. Continue only '${ADAPTER_ID}' catalogue staging in this same chat: ` +
          "render its next credentials-stage form through user_prompt exactly as returned, then stop. " +
          "Preserve readonly access. Do not start, switch workflows, or bypass a waiting form.",
      );
      credentialPromptTrace = await waitForToolTurn("user_prompt", credentialPromptRunId);
    }
    const credentialPrompt = await promptFromTrace(
      credentialPromptTrace,
      "credentialRef",
      credentialPromptRunId,
    );
    const credentialField = credentialPrompt.fields.find((field) => field.id === "credentialRef");
    expect(credentialField).toMatchObject({
      id: "credentialRef",
      type: "secret",
    });
    expect(credentialField?.persist?.default).toBe(true);

    const captured = await captureCredential(credentialPrompt, credentialField!);
    const expectedCredentialRef = captured.receipt.ref;
    credentialRef = expectedCredentialRef;
    expect(captured.persisted?.ref).toEqual(expectedCredentialRef);

    const isExpectedStartCall = (event: TraceEvent): boolean => {
      const suppliedRef = isRecord(event.toolArgs?.credentialRef)
        ? event.toolArgs.credentialRef
        : undefined;
      const suppliedOptions = isRecord(event.toolArgs?.options) ? event.toolArgs.options : {};
      return (
        event.toolArgs?.action === "start" &&
        event.toolArgs.adapter === ADAPTER_ID &&
        suppliedRef?.source === expectedCredentialRef.source &&
        suppliedRef?.provider === expectedCredentialRef.provider &&
        suppliedRef?.id === expectedCredentialRef.id &&
        (suppliedOptions.access ?? event.toolArgs.access) === "readonly"
      );
    };

    beginTrace();
    let startRunId = await sendPromptResponse(
      sessionKey,
      credentialPrompt,
      { credentialRef: expectedCredentialRef },
      `**${credentialField?.label ?? "OAuth client"}:** ******\n\nI explicitly consent to start the exact '${ADAPTER_ID}' OAuth connection now, in this chat, using the submitted credentialRef and readonly access. Call connections start once for that adapter now. Do not switch adapters or create another chat. After the external OAuth callback arrives, call connections status in that callback turn and surface its stable connectionRef without waiting for another user message.`,
      captured.persisted ? { credentialRef: captured.persisted } : undefined,
    );
    let startTrace = await waitForTurnEnd(startRunId);
    let startCalls = runToolEvents(startTrace, startRunId, "connections", "tool_call").filter(
      (event) => event.toolArgs?.action === "start",
    );
    if (startCalls.length > 1) {
      throw new Error("Credential response made multiple conflicting connections start calls");
    }
    let startCall = startCalls.find(isExpectedStartCall);
    if (!startCall) {
      const conflictingPrompts = runToolEvents(startTrace, startRunId, "user_prompt", "tool_call");
      if (conflictingPrompts.length > 0) {
        throw new Error(
          "Credential response reached another waiting user_prompt; refusing to steer past it",
        );
      }
      if (startCalls.length > 0) {
        throw new Error("Credential response made a conflicting connections start call");
      }

      beginTrace();
      startRunId = await sendTrackedMessage(
        sessionKey,
        `The credential form immediately above is complete, and this is explicit consent to act now. In this same chat, call connections exactly once with action 'start', adapter '${ADAPTER_ID}', the native credentialRef submitted immediately above, and readonly access. Do not call user_prompt, change adapters or access, create a job, or create another chat. After the external OAuth callback, that callback turn must call connections status so the exact stable connectionRef is durably available in the tool result, then finish normally.`,
      );
      startTrace = await waitForToolTurn("connections", startRunId);
      startCalls = runToolEvents(startTrace, startRunId, "connections", "tool_call").filter(
        (event) => event.toolArgs?.action === "start",
      );
      if (startCalls.length !== 1) {
        throw new Error(
          `Explicit start follow-up made ${startCalls.length} connections start calls instead of exactly one`,
        );
      }
      startCall = startCalls.find(isExpectedStartCall);
    }

    expect(startTrace.sessionKey).toBe(canonicalSessionKey);
    if (!startCall) {
      throw new Error("Explicit credential consent made no exact connections start call");
    }
    expect(startCall.toolArgs).toMatchObject({
      action: "start",
      adapter: ADAPTER_ID,
      credentialRef: expectedCredentialRef,
    });
    const startOptions = isRecord(startCall.toolArgs?.options) ? startCall.toolArgs.options : {};
    expect(startOptions.access ?? startCall.toolArgs?.access).toBe("readonly");
    const startResults = await resultPayloadsForCall(startTrace, startCall!);
    const authorisationUrl = findUrl(startResults, "/oauth/authorize");
    if (!authorisationUrl) throw new Error("Connection start returned no authorisation URL");
    const connectionId =
      findNamedString(startResults, ["connectionId"]) ??
      new URL(authorisationUrl).searchParams.get("state");
    if (!connectionId) throw new Error("Connection start returned no connection ID");

    await followAuthorisation(authorisationUrl);
    const expectedConnectionRef: ConnectionRef = {
      source: "connection",
      provider: "player-one",
      adapter: ADAPTER_ID,
      id: expectedCredentialRef.id,
    };
    const callback = await waitForDurableConnectionCallbackChain(
      connectionId,
      expectedConnectionRef,
    );
    const callbackArgs = isRecord(callback.toolCall.arguments)
      ? callback.toolCall.arguments
      : undefined;
    expect(callbackArgs?.action).toBe("status");
    const callbackConnectionRef = findConnectionRef(callbackArgs);
    expect(callbackArgs?.adapter ?? callbackConnectionRef?.adapter).toBe(ADAPTER_ID);

    const oauthState = await receiverState();
    expect(oauthState.oauth.authorize).toMatchObject({
      requests: 1,
      succeeded: 1,
      failed: 0,
    });
    expect(oauthState.oauth.token).toMatchObject({
      authorizationCode: 1,
      refreshIssued: 1,
      failed: 0,
    });

    const activeConnectionRef = findConnectionRef(callback.toolResult);
    if (!activeConnectionRef) {
      throw new Error("OAuth callback status returned no stable connection reference");
    }
    expect(
      persistedHistorySequence(callback.statusEntry, "Typed connection-status entry"),
    ).toBeLessThan(
      persistedHistorySequence(callback.toolCallMessage, "Correlated callback tool call"),
    );
    expect(
      persistedHistorySequence(callback.toolCallMessage, "Correlated callback tool call"),
    ).toBeLessThan(
      persistedHistorySequence(callback.toolResult, "Correlated callback tool result"),
    );
    expect(
      persistedHistorySequence(callback.toolResult, "Correlated callback tool result"),
    ).toBeLessThan(persistedHistorySequence(callback.completion, "Callback assistant completion"));
    connectionRef = activeConnectionRef;
    expect(activeConnectionRef).toEqual(expectedConnectionRef);

    beginTrace();
    const authorRunId = await sendTrackedMessage(
      sessionKey,
      [
        `Create the disposable Flowdown source at '${flowPath}' in workspace '${workspaceId}'.`,
        "Use workspace_write_file and write exactly the text between the START and END markers, without the markers.",
        "This is the authoring turn only. Read the file back, but do not compile, run, create a job, or ask design questions.",
        "START FLOW SOURCE",
        source,
        "END FLOW SOURCE",
      ].join("\n\n"),
    );
    const authorTrace = await waitForToolTurn("workspace_write_file", authorRunId);
    expectToolNotCalled(authorTrace, "job_create");
    expectToolNotCalled(authorTrace, "flow_build");
    const writtenSource = await readWorkspaceFile(flowPath);
    expect(writtenSource.replaceAll("\r\n", "\n").trim()).toBe(source.trim());

    beginTrace();
    const compileRunId = await sendTrackedMessage(
      sessionKey,
      [
        `Compile the existing Flowdown source '${flowPath}' in workspace '${workspaceId}' through the normal managed Flowdown compile job.`,
        `Use the exact job slug '${jobSlug}'. All operator choices are resolved; do not ask another question.`,
        `The connected account is ${JSON.stringify(activeConnectionRef)}.`,
        `The generated manifest must declare one semantic credential named 'scheduler' with that connectionRef, capability '${CAPABILITY}', and access 'readonly'. It must not contain a raw binding ID.`,
        `For real direct runs, the Node artifact must assign const firstRequest = rt.credentials.use('scheduler', ...) and then const secondRequest = rt.credentials.use('scheduler', ...) as GET requests to '${RECEIVER_ORIGIN}${API_PATH}', without awaiting either call. Give firstRequest the 'x-player-one-test-correlation' header value \`\${input.correlation}:first\` and secondRequest the value \`\${input.correlation}:second\`. Only after both calls have started, use exactly await Promise.all([firstRequest, secondRequest]). Never set an authorisation header.`,
        "The acceptance-smoke branch must be the first branch after FlowdownRuntime.fromEnv(). Detect process.env.FLOWDOWN_ACCEPTANCE_SMOKE === '1', return a deterministic success through rt.result, and do not inspect rt.reason, contact the receiver or open the connection on that branch.",
        "Follow flowdown-compile: main must not write the generated artifact or call flow_build itself. Dispatch the coordinator and compiler workers through job_create, then report the accepted result back here.",
      ].join("\n\n"),
    );
    // COMPILE_TIMEOUT_MS, not the 5-minute agent-turn default. This turn does
    // not end when the model emits job_create -- it ends when the managed
    // Flowdown compile is accepted, which on mai measures 8-15 minutes. The
    // default bound therefore failed at "Agent run containing job_create did
    // not become ready within 300000ms" while the compile was still healthy and
    // running: a timeout reported as a test failure. The constant for this wait
    // already existed and this call was simply not passing it.
    // FAIL FAST when no job is DISPATCHED, instead of spending the whole compile
    // budget on something that was never started. On 2026-08-23 this wait
    // consumed its full 30 minutes and reported "did not become ready within
    // 1800000ms", which reads as a slow compile -- and {895}'s job-store read
    // showed no compile job had been created on mai at all in that window. The
    // wait was correct and the thing it waited for did not exist.
    //
    // A dispatched compile shows up as a job within a couple of minutes; the
    // 8-15 minutes are the compile itself, which the longer bound below still
    // covers. So: short bound on EXISTENCE, long bound on COMPLETION.
    const JOB_DISPATCH_TIMEOUT_MS = 240_000;
    const dispatchDeadline = Date.now() + JOB_DISPATCH_TIMEOUT_MS;
    let dispatched = false;
    while (Date.now() < dispatchDeadline) {
      if ((await listExactFixtureJobs()).length > 0) {
        dispatched = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
    }
    if (!dispatched) {
      // Say what the agent DID, so the failure names a behaviour rather than a
      // duration. `user_prompt` means it stopped to ask; no calls at all means
      // it never acted on the turn.
      const soFar = ctx.collector.getTrace();
      const called = ["job_create", "user_prompt", "flow_build", "workspace_write_file", "context_search"]
        .filter((tool) => soFar && runToolEvents(soFar, compileRunId, tool, "tool_call").length > 0);
      throw new Error(
        `No compile job with slug '${jobSlug}' was dispatched within ${JOB_DISPATCH_TIMEOUT_MS}ms. ` +
          `The compile turn is not slow -- nothing was started. Tools this run called: ` +
          `${called.length ? called.join(", ") : "(none)"}.`,
      );
    }
    const compileTrace = await waitForToolTurn("job_create", compileRunId, COMPILE_TIMEOUT_MS);
    expectToolCalled(compileTrace, "job_create");
    expectToolNotCalled(compileTrace, "flow_build");
    const jobCreateCall = runToolEvents(compileTrace, compileRunId, "job_create", "tool_call").at(
      -1,
    );
    if (!jobCreateCall) throw new Error("Managed compile dispatch made no job_create call");
    const jobCreateResults = await resultPayloadsForCall(compileTrace, jobCreateCall);
    const jobId = findNamedString(jobCreateResults, ["jobId"]);
    if (!jobId) throw new Error("Managed compile dispatch returned no job ID");
    jobIds.add(jobId);

    const build = await waitForBuild();
    acceptedBuildId = build.id;
    expect(build).toMatchObject({
      workspaceId,
      flowName,
      status: "built",
      shape: "state-machine",
    });
    expect(build.entryPointInputSchema).toBeTruthy();
    const encodedBindings = build.artifact.env?.[FLOW_BINDINGS_ENV];
    if (!encodedBindings) throw new Error("Accepted build has no semantic credential binding");
    const definitions = JSON.parse(encodedBindings) as unknown[];
    expect(definitions).toEqual([
      {
        name: "scheduler",
        connectionRef: activeConnectionRef,
        capability: CAPABILITY,
        access: "readonly",
      },
    ]);
    expect(JSON.stringify(definitions)).not.toContain("bindingId");

    const artifactSource = await readWorkspaceFile(`flows/${flowName}/artifact.mjs`);
    assertConcurrentRequestShape(artifactSource);
    expect(artifactSource).toContain(API_PATH);
    expect(artifactSource).not.toMatch(/\bAuthorization\b|\bauthorization\b/u);

    const approvalCorrelation = `approval-${suffix}`;
    beginTrace();
    const approvalRunId = await sendTrackedMessage(
      sessionKey,
      `Run the accepted '${flowName}' flow now in workspace '${workspaceId}' with correlation '${approvalCorrelation}'. ` +
        "Call flow_describe first, then flow_runs_start. If exact Vault approval is required, report its request ID and stop. " +
        "Stay in this chat and do not create a job or another chat.",
    );
    const approvalRunTrace = await waitForToolTurn("flow_runs_start", approvalRunId);
    expectToolCalled(approvalRunTrace, "flow_describe");
    expectToolNotCalled(approvalRunTrace, "job_create");

    const request = await waitForPendingUseRequest(activeConnectionRef.id);
    expect(request).toMatchObject({
      itemId: activeConnectionRef.id,
      projectId,
      consumer: ADAPTER_ID,
      status: "pending",
      limits: {
        maxConcurrentRequests: 1,
      },
      policy: {
        protocol: "http",
        transport: "structured",
        scheme: "http",
        host: "127.0.0.1",
        port: requiredReceiverPort(),
        injection: {
          type: "bearer",
        },
        allowPrivateNetwork: true,
      },
    });
    expect(request.policy.methods).toContain("GET");
    expect(request.policy.pathPrefixes).toContain(POLICY_PATH_PREFIX);
    expect(request.principalId).toBe(`flow:${workspaceId}:${flowName}`);

    const beforeApproval = await receiverState();
    expect(beforeApproval.api.availability).toMatchObject({
      requests: 0,
      active: 0,
      peakActive: 0,
      completed: 0,
      recent: [],
    });

    const approved = await vaultAdmin<{ request: VaultUseRequest }>({
      action: "request_decide",
      requestId: request.id,
      decision: "approve",
      reason: "Automated owner approval in the dedicated generic connection E2E project",
    });
    expect(approved.request).toMatchObject({
      id: request.id,
      status: "approved",
    });
    expect(approved.request.bindingId).toBeTruthy();

    const finalCorrelation = `approved-${suffix}`;
    const firstCorrelation = `${finalCorrelation}:first`;
    const secondCorrelation = `${finalCorrelation}:second`;
    beginTrace();
    const retryRunId = await sendTrackedMessage(
      sessionKey,
      `Owner approval request '${request.id}' is complete. In this same chat, retry the already-built '${flowName}' flow in workspace '${workspaceId}' with correlation '${finalCorrelation}'. ` +
        "Do not create a new connection, job, workspace or chat. Use the existing connectionRef and accepted build.",
    );
    const retryTrace = await waitForToolTurn("flow_runs_start", retryRunId);
    expectToolNotCalled(retryTrace, "connections");
    expectToolNotCalled(retryTrace, "job_create");
    expectToolNotCalled(retryTrace, "workspace_create");

    const run = await waitForRun(finalCorrelation);
    expect(run.projectId).toBe(projectId);
    const runResult = JSON.stringify(await readRunResult(run.id));
    expect((runResult.match(/slot-morning/gu) ?? []).length).toBeGreaterThanOrEqual(2);
    expect((runResult.match(/slot-afternoon/gu) ?? []).length).toBeGreaterThanOrEqual(2);

    const receiver = await receiverState();
    expect(receiver.api.availability.requests).toBe(2);
    expect(receiver.api.availability.active).toBe(0);
    expect(receiver.api.availability.peakActive).toBe(1);
    expect(receiver.api.availability.completed).toBe(2);
    expect(receiver.api.availability.recent).toHaveLength(2);
    const [first, second] = receiver.api.availability.recent;
    expect(first.correlation).toBe(firstCorrelation);
    expect(second.correlation).toBe(secondCorrelation);
    expect(first.arrivalSequence).toBeLessThan(second.arrivalSequence);
    expect(first.activeAtStart).toBe(1);
    expect(second.activeAtStart).toBe(1);
    expect(first.completedAt).toBeTruthy();
    expect(second.completedAt).toBeTruthy();
    expect(Date.parse(second.startedAt)).toBeGreaterThanOrEqual(Date.parse(first.completedAt!));
    expect(receiver.oauth.token.refresh).toBeGreaterThanOrEqual(1);
    expect(receiver.oauth.token.accessIssued).toBeGreaterThanOrEqual(2);

    const bindingResponse = await vaultAdmin<{ bindings: VaultUseBinding[] }>({
      action: "bindings",
      ref: credentialRef,
    });
    expect(bindingResponse.bindings).toContainEqual(
      expect.objectContaining({
        id: approved.request.bindingId,
        itemId: credentialRef.id,
        consumer: ADAPTER_ID,
        limits: {
          maxConcurrentRequests: 1,
        },
      }),
    );

    const finalIndex = await ctx.client.request<{
      session?: { projectId?: string } | null;
    }>("session_index.get", { sessionKey: canonicalSessionKey });
    expect(finalIndex.session?.projectId).toBe(projectId);

    beginTrace();
    const disconnectRunId = await sendTrackedMessage(
      sessionKey,
      `Disconnect the '${ADAPTER_ID}' connection ${JSON.stringify(activeConnectionRef)} now. ` +
        "Use the existing connectionRef in this chat. Do not create a replacement connection.",
    );
    const disconnectTrace = await waitForToolTurn("connections", disconnectRunId);
    const disconnectCall = runToolEvents(
      disconnectTrace,
      disconnectRunId,
      "connections",
      "tool_call",
    ).find((event) => event.toolArgs?.action === "disconnect");
    expect(disconnectCall?.toolArgs).toMatchObject({
      action: "disconnect",
      adapter: ADAPTER_ID,
      connectionRef: activeConnectionRef,
    });
    if (!disconnectCall) throw new Error("Disconnect turn made no connections disconnect call");
    const disconnectResults = await resultPayloadsForCall(disconnectTrace, disconnectCall!);
    expect(findNamedString(disconnectResults, ["remoteRevocation"])).toBe("revoked");
    const revokedReceiver = await pollUntil(
      "Receiver refresh-token revocation",
      30_000,
      async () => {
        const state = await receiverState();
        return state.oauth.liveRefreshTokens === 0 ? state : undefined;
      },
    );
    expect(revokedReceiver.oauth.liveRefreshTokens).toBe(0);

    if (collectedTraces.some((trace) => JSON.stringify(trace).includes(clientSecret))) {
      throw new Error("The runtime-only receiver client secret leaked into chat");
    }
  }, 2_400_000);
});
