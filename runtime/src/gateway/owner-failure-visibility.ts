/**
 * Owner-only visibility boundary for gateway transcript reads and live broadcasts: `cardOnly` system entries and
 * `modelFailure.noAnswer` details (account names, profile IDs, pool names, per-account reasons, and press state) are
 * served only to owner-authorized connections.
 */

import { appIsTheOperator } from "../apps/permissions/index.js";
import { CONTACT_FAILURE_TEXT } from "../canon/contact-failure.js";
import {
  filterTranscriptMessageForNonOwner,
  filterTranscriptMessagesForNonOwner,
  hasModelWalkErrorText,
  isAccountFailoverSystemEntry,
  isNonOwnerHiddenSystemEntry,
  redactModelFailureForNonOwner,
  sanitizeCronFailureAlertError,
} from "../sessions/owner-failure-redaction.js";
import { shortenOwnerFailureIn } from "../sessions/owner-failure-text.js";
import { isCardOnlySystemEntry } from "../sessions/system-entry-reader.js";
import { ADMIN_SCOPE } from "./method-scopes.js";
import type { GatewayClient } from "./server-methods/types.js";
import type { DedupeEntry } from "./server-shared.js";
import type { GatewayWsClient } from "./server/ws-types.js";

type VisibilityClient = GatewayClient | GatewayWsClient | null | undefined;

const ownerFailureChatErrorPayloads = new WeakSet<object>();
const ownerFailureAgentErrorPayloads = new WeakSet<object>();
const ownerFailureRunIds = new Set<string>();
const MAX_TRACKED_OWNER_FAILURE_RUN_IDS = 1_000;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/** Marks a `"chat"` `state: "error"` broadcast payload whose error text came from a structured model failure. */
export function markOwnerFailureChatErrorPayload(payload: object): void {
  ownerFailureChatErrorPayloads.add(payload);
}

/** Marks an `"agent"` `lifecycle` `phase: "error"` payload (or its `data`) whose error text is owner-only. */
export function markOwnerFailureAgentErrorPayload(payload: object): void {
  ownerFailureAgentErrorPayloads.add(payload);
}

/** Whether an `"agent"` `lifecycle` `phase: "error"` payload or its `data` was marked as owner-only failure detail. */
export function isMarkedOwnerFailureAgentErrorPayload(payload: unknown): boolean {
  const rec = asRecord(payload);
  if (!rec) {
    return false;
  }
  const data = asRecord(rec.data);
  return ownerFailureAgentErrorPayloads.has(rec) || (data !== undefined && ownerFailureAgentErrorPayloads.has(data));
}

/** Tracks an in-flight run (such as a gateway-restart resume) whose terminal error detail is owner-only. */
export function markOwnerFailureRunId(runId: string): void {
  const trimmed = runId.trim();
  if (!trimmed) {
    return;
  }
  if (ownerFailureRunIds.size >= MAX_TRACKED_OWNER_FAILURE_RUN_IDS) {
    const oldest = ownerFailureRunIds.values().next().value;
    if (oldest !== undefined) {
      ownerFailureRunIds.delete(oldest);
    }
  }
  ownerFailureRunIds.add(trimmed);
}

/** Stops tracking a run id once its terminal failure has been emitted and cached. */
export function clearOwnerFailureRunId(runId: string): void {
  const trimmed = runId.trim();
  if (trimmed) {
    ownerFailureRunIds.delete(trimmed);
  }
}

/** Whether a run id is tracked as carrying owner-only terminal failure detail. */
export function isMarkedOwnerFailureRunId(runId: string | undefined): boolean {
  const trimmed = runId?.trim();
  return Boolean(trimmed && ownerFailureRunIds.has(trimmed));
}

/**
 * Whether this gateway connection is owner-authorized to view `cardOnly` system entries and per-account failure cards.
 * Non-admin paired devices, downloaded/non-owner Arc apps, software platform callers, local runtime capabilities,
 * nodes, and API keys without `mcp.owner` return false.
 */
export function isOwnerVisibilityClient(client: VisibilityClient): boolean {
  if (!client?.connect) {
    return false;
  }
  const internal = client.internal as
    | {
        platformCaller?: unknown;
        localRuntimeCapability?: unknown;
        apiKeyCaller?: { scopes?: readonly string[] };
      }
    | undefined;
  if (internal?.platformCaller || internal?.localRuntimeCapability) {
    return false;
  }
  if (internal?.apiKeyCaller) {
    return Array.isArray(internal.apiKeyCaller.scopes) && internal.apiKeyCaller.scopes.includes("mcp.owner");
  }
  const appAsOperator = appIsTheOperator(client as GatewayClient);
  if (appAsOperator !== undefined) {
    return appAsOperator;
  }
  const role = client.connect.role ?? "operator";
  if (role !== "operator") {
    return false;
  }
  const scopes = Array.isArray(client.connect.scopes) ? client.connect.scopes : [];
  return scopes.includes(ADMIN_SCOPE);
}

/** Whether an HTTP caller is owner-authorized. */
export function isOwnerVisibilityHttpAuth(auth: {
  method?: string;
  apiKey?: { scopes?: readonly string[] };
  localRuntimeCapability?: unknown;
  phoneLineKey?: unknown;
}): boolean {
  if (auth.method === "platform-caller" || auth.localRuntimeCapability || auth.phoneLineKey) {
    return false;
  }
  if (auth.method === "api-key") {
    return Array.isArray(auth.apiKey?.scopes) && auth.apiKey.scopes.includes("mcp.owner");
  }
  return true;
}

/** Redacts owner-only model-failure text from a cached gateway dedupe reply before returning it to a non-owner. */
export function redactDedupeEntryForClient(entry: DedupeEntry, client: VisibilityClient): DedupeEntry {
  if (isOwnerVisibilityClient(client) || entry.ok) {
    return entry;
  }
  const payload = asRecord(entry.payload);
  const payloadSummary = typeof payload?.summary === "string" ? payload.summary : undefined;
  const payloadError = typeof payload?.error === "string" ? payload.error : undefined;
  const shapeMessage = typeof entry.error?.message === "string" ? entry.error.message : undefined;
  const isOwnerFailure =
    entry.ownerFailure === true ||
    hasModelWalkErrorText(payloadSummary) ||
    hasModelWalkErrorText(payloadError) ||
    hasModelWalkErrorText(shapeMessage);
  if (!isOwnerFailure) {
    return entry;
  }
  const nextPayload = payload
    ? {
        ...payload,
        ...(payloadSummary !== undefined ? { summary: CONTACT_FAILURE_TEXT } : {}),
        ...(payloadError !== undefined ? { error: CONTACT_FAILURE_TEXT } : {}),
      }
    : entry.payload;
  const nextError = entry.error ? { ...entry.error, message: CONTACT_FAILURE_TEXT } : entry.error;
  return {
    ...entry,
    payload: nextPayload,
    error: nextError,
  };
}

/** Redacts owner-only model-failure error text from an `agent.wait` snapshot for non-owner callers. */
export function redactAgentWaitErrorForClient(
  snapshot: { status: string; error?: string; ownerFailure?: boolean },
  client: VisibilityClient,
): string | undefined {
  if (isOwnerVisibilityClient(client) || snapshot.status !== "error") {
    return snapshot.error;
  }
  if (snapshot.ownerFailure === true || hasModelWalkErrorText(snapshot.error)) {
    return CONTACT_FAILURE_TEXT;
  }
  return snapshot.error;
}

/** Filters transcript messages according to the caller's owner visibility. */
export function filterMessagesForClient<T>(messages: readonly T[], client: VisibilityClient): T[] {
  if (isOwnerVisibilityClient(client)) {
    return messages as T[];
  }
  return filterTranscriptMessagesForNonOwner(messages) as T[];
}

/** Whether a live broadcast event carries an owner-only entry that must not be sent to non-owner clients. */
export function isCardOnlyBroadcastEvent(event: string, payload: unknown): boolean {
  if (event === "permission.request.changed") {
    return true;
  }
  const rec = asRecord(payload);
  if (!rec) {
    return false;
  }
  if (event === "session.message") {
    return (
      isCardOnlySystemEntry(rec.message) ||
      isNonOwnerHiddenSystemEntry(rec.message) ||
      isAccountFailoverSystemEntry(rec.message)
    );
  }
  if (event === "agent" && rec.stream === "lifecycle") {
    const phase = asRecord(rec.data)?.phase;
    return phase === "provider_wait" || phase === "account_failover";
  }
  return false;
}

/** A live event as a client without the owner's rights reads it: its known fields, then any text that holds a led reason. */
export function redactBroadcastEventForNonOwner(
  event: string,
  payload: unknown,
): { changed: boolean; payload: unknown } {
  const known = redactKnownEventForNonOwner(event, payload);
  const short = shortenOwnerFailureIn(known.payload);
  return short === known.payload ? known : { changed: true, payload: short };
}

/** Redacts owner-only model-failure fields from live broadcast payloads for non-owner clients. */
function redactKnownEventForNonOwner(event: string, payload: unknown): { changed: boolean; payload: unknown } {
  const rec = asRecord(payload);
  if (!rec) {
    return { changed: false, payload };
  }
  if (event === "session.message") {
    const filtered = filterTranscriptMessageForNonOwner(rec.message);
    if (!filtered.drop && filtered.changed) {
      return { changed: true, payload: { ...rec, message: filtered.message } };
    }
    return { changed: false, payload };
  }
  if (event === "agent") {
    const data = asRecord(rec.data);
    const hasStructuredModelFailure = data !== undefined && asRecord(data.modelFailure) !== undefined;
    const hasMarkedOwnerFailure =
      data !== undefined &&
      data.phase === "error" &&
      (ownerFailureAgentErrorPayloads.has(rec) ||
        ownerFailureAgentErrorPayloads.has(data) ||
        isMarkedOwnerFailureRunId(typeof rec.runId === "string" ? rec.runId : undefined));
    const hasUnmarkedWalkError =
      data !== undefined &&
      data.phase === "error" &&
      (hasModelWalkErrorText(typeof data.error === "string" ? data.error : undefined) ||
        hasModelWalkErrorText(typeof data.rawError === "string" ? data.rawError : undefined));
    if (
      rec.stream === "lifecycle" &&
      data &&
      (hasStructuredModelFailure || hasMarkedOwnerFailure || hasUnmarkedWalkError)
    ) {
      const nextData: Record<string, unknown> = {
        ...data,
        ...(hasStructuredModelFailure ? { modelFailure: redactModelFailureForNonOwner() } : {}),
      };
      if ("error" in nextData) {
        nextData.error = CONTACT_FAILURE_TEXT;
      }
      if ("rawError" in nextData) {
        delete nextData.rawError;
      }
      return { changed: true, payload: { ...rec, data: nextData } };
    }
    return { changed: false, payload };
  }
  if (
    event === "chat" &&
    rec.state === "error" &&
    (ownerFailureChatErrorPayloads.has(rec) ||
      (typeof rec.errorMessage === "string" && sanitizeCronFailureAlertError(rec.errorMessage) !== rec.errorMessage))
  ) {
    return { changed: true, payload: { ...rec, errorMessage: CONTACT_FAILURE_TEXT } };
  }
  if (event === "cron" && typeof rec.error === "string") {
    const safeError = sanitizeCronFailureAlertError(rec.error);
    if (safeError !== rec.error) {
      return { changed: true, payload: { ...rec, error: safeError } };
    }
    return { changed: false, payload };
  }
  return { changed: false, payload };
}
