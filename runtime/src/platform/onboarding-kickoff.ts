/**
 * The onboarding kick-off: idempotently start or recover the fixed onboarding
 * chat with a durable typed system-entry turn, deciding from the transcript
 * whether to deliver, retry after a terminal failure, or leave a pending or
 * answered kick-off alone. Moved verbatim from the plugin by plugin-migration
 * chunk 23; the only host it needs is the session-input delivery, which is the
 * runtime's own.
 */
import { createReadStream } from "node:fs";
import * as readline from "node:readline";
import {
  deliverSystemSessionInput,
  getSystemSessionInputDeliveryStatus,
} from "../agents/session-input/system-delivery.js";
import type {
  DeliverSessionInputParams,
  DeliverSessionInputResult,
  SessionInputDeliveryStatusParams,
  SessionInputDeliveryStatusResult,
  SessionInputReceiptStatus,
} from "../agents/session-input/types.js";
import { ensureAppendableSession } from "../sessions/chat-append-session.js";

export const ONBOARDING_SESSION_KEY = "agent:main:aa:onboarding";
export const ONBOARDING_KICKOFF_TYPE = "onboarding-kickoff";

/**
 * Stable idempotency key for the single initial kickoff of an onboarding
 * session. Independent of transcript leaf / mtime so concurrent loads or
 * pre-append system entries (e.g. `sidekick-mode-changed`) never mint a second
 * initial delivery.
 */
export function initialOnboardingKickoffKey(sessionId: string): string {
  return `onboarding-kickoff:${sessionId}:initial`;
}

/**
 * The main agent's first words to a new operator, right after the kickoff
 * card (operator ruling, 2026-10-16): it has no name yet, and naming it is the
 * first thing onboarding asks. The model sends it, not the runtime, because
 * the first-run playbook (`ops/deploy/templates/BOOTSTRAP.md`, pinned to this
 * text by `platform-tests/unit/onboarding-kickoff.test.ts`) quietly loads its
 * tools before it, and renders it in the browser's language when that is not
 * English.
 */
export const ONBOARDING_OPENING_LINE = "Hey, I've got no name right now. What would you like to call me?";

export const ONBOARDING_KICKOFF_TEXT = `The operator has arrived. Start or resume onboarding now by following BOOTSTRAP.md. If you have not said anything in this chat yet, your first message is its opening line: "${ONBOARDING_OPENING_LINE}"`;

const TERMINAL_ONBOARDING_TYPES = new Set([
  "api-error",
  "rate-limit",
  "usage-limit",
  "overloaded",
  "billing",
  "auth",
  "timeout",
  "context-overflow",
  "transport",
  "run-incomplete",
  "abort",
  "tool-guard",
  "disk-safeguard",
  "session-input-failed",
]);

export type OnboardingTranscriptEntry = {
  id: string;
  parentId: string | null;
  role: string | null;
  systemType: string | null;
  hasVisibleAssistantText: boolean;
};

export type OnboardingKickoffSkipReason = "pending" | "responded" | "failed";

export type OnboardingKickoffDecision =
  | {
      action: "deliver";
      attempt: number;
      idempotencyKey: string;
      reason: "initial" | "retry";
    }
  | { action: "skip"; reason: OnboardingKickoffSkipReason };

function readSystemType(message: Record<string, unknown>): string | null {
  const direct = message.playerOneSystem;
  if (direct && typeof direct === "object" && !Array.isArray(direct)) {
    const type = (direct as Record<string, unknown>).type;
    if (typeof type === "string") {
      return type;
    }
  }
  const envelope = message.__playerOne;
  if (envelope && typeof envelope === "object" && !Array.isArray(envelope)) {
    const system = (envelope as Record<string, unknown>).system;
    if (system && typeof system === "object" && !Array.isArray(system)) {
      const type = (system as Record<string, unknown>).type;
      if (typeof type === "string") {
        return type;
      }
    }
  }
  return null;
}

function hasVisibleAssistantText(message: Record<string, unknown>): boolean {
  if (message.role !== "assistant") {
    return false;
  }
  if (typeof message.content === "string") {
    return message.content.trim().length > 0;
  }
  if (!Array.isArray(message.content)) {
    return false;
  }
  return message.content.some((part) => {
    if (!part || typeof part !== "object" || Array.isArray(part)) {
      return false;
    }
    const record = part as Record<string, unknown>;
    return record.type === "text" && typeof record.text === "string" && record.text.trim().length > 0;
  });
}

function currentTranscriptPath(entries: readonly OnboardingTranscriptEntry[]): OnboardingTranscriptEntry[] {
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const path: OnboardingTranscriptEntry[] = [];
  const seen = new Set<string>();
  let cursor = entries.at(-1);
  while (cursor && !seen.has(cursor.id)) {
    path.push(cursor);
    seen.add(cursor.id);
    cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined;
  }
  return path.toReversed();
}

export function resolveOnboardingKickoffDecision(params: {
  entries: readonly OnboardingTranscriptEntry[];
  sessionId: string;
  transcriptRevision?: string;
  retry?: boolean;
}): OnboardingKickoffDecision {
  const path = currentTranscriptPath(params.entries);
  // Once the assistant has produced any visible reply on the active transcript
  // path, onboarding is underway and a later turn failure must never re-fire a
  // kickoff -- neither on page reload nor on explicit retry.
  if (path.some((entry) => entry.hasVisibleAssistantText)) {
    return { action: "skip", reason: "responded" };
  }

  const kickoffIndexes = path.flatMap((entry, index) => (entry.systemType === ONBOARDING_KICKOFF_TYPE ? [index] : []));
  const latestKickoffIndex = kickoffIndexes.at(-1);

  if (latestKickoffIndex === undefined) {
    return {
      action: "deliver",
      attempt: 1,
      idempotencyKey: initialOnboardingKickoffKey(params.sessionId),
      reason: "initial",
    };
  }

  let latestFailureIndex = -1;
  for (let index = latestKickoffIndex + 1; index < path.length; index += 1) {
    const entry = path[index];
    if (entry.systemType && TERMINAL_ONBOARDING_TYPES.has(entry.systemType)) {
      latestFailureIndex = index;
    }
  }

  if (latestFailureIndex < 0) {
    return { action: "skip", reason: "pending" };
  }

  // Page loads must never auto-retry a failed kickoff: only an explicit
  // operator "Try again" action (`retry: true`) may queue another attempt.
  if (params.retry !== true) {
    return { action: "skip", reason: "failed" };
  }

  const failure = path[latestFailureIndex];
  return {
    action: "deliver",
    attempt: kickoffIndexes.length + 1,
    idempotencyKey: `onboarding-kickoff:${params.sessionId}:retry:${failure.id}`,
    reason: "retry",
  };
}

export async function inspectOnboardingTranscript(params: {
  filePath: string;
  sessionId: string;
  retry?: boolean;
}): Promise<OnboardingKickoffDecision> {
  const entries: OnboardingTranscriptEntry[] = [];
  const input = createReadStream(params.filePath, { encoding: "utf8" });
  const lines = readline.createInterface({ input, crlfDelay: Infinity });

  for await (const line of lines) {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (parsed.type === "session" || typeof parsed.id !== "string") {
      continue;
    }
    const message =
      parsed.message && typeof parsed.message === "object" && !Array.isArray(parsed.message)
        ? (parsed.message as Record<string, unknown>)
        : {};
    entries.push({
      id: parsed.id,
      parentId: typeof parsed.parentId === "string" ? parsed.parentId : null,
      role: typeof message.role === "string" ? message.role : null,
      systemType: readSystemType(message),
      hasVisibleAssistantText: hasVisibleAssistantText(message),
    });
  }

  return resolveOnboardingKickoffDecision({
    entries,
    sessionId: params.sessionId,
    retry: params.retry,
  });
}

type EnsureSession = (sessionKey: string) => Promise<{
  agentId: string;
  sessionId: string;
  filePath: string;
  created: boolean;
  playerOneSessionVersion?: number;
}>;

const defaultEnsureSession: EnsureSession = async (sessionKey) => ensureAppendableSession(sessionKey);

type DeliverSessionInput = (params: DeliverSessionInputParams) => Promise<DeliverSessionInputResult>;
type CheckSessionInputDeliveryStatus = (
  params: SessionInputDeliveryStatusParams,
) => Promise<SessionInputDeliveryStatusResult>;

type EnsureOnboardingKickoffDependencies = {
  /** Explicit operator "Try again" click; mount-time calls must leave this false. */
  retry?: boolean;
  ensureSession?: EnsureSession;
  inspectTranscript?: typeof inspectOnboardingTranscript;
  /**
   * Queue check against `session_input_queue` so a concurrent reload before the
   * transcript append sees the pending delivery and skips without re-delivering.
   */
  deliveryStatus?: CheckSessionInputDeliveryStatus;
  /**
   * The session-input host. The default is the runtime's durable typed
   * system-entry delivery, the same service the plugin runtime bound as its
   * session-input deliver (coordinator ruling R3, 2026-08-30).
   */
  deliver?: DeliverSessionInput;
};

export async function ensureOnboardingKickoff(
  dependencies: EnsureOnboardingKickoffDependencies = {},
): Promise<
  { ensured: true; status: SessionInputReceiptStatus } | { ensured: false; reason: OnboardingKickoffSkipReason }
> {
  const retry = dependencies.retry === true;
  const ensureSession = dependencies.ensureSession ?? defaultEnsureSession;
  const inspectTranscript = dependencies.inspectTranscript ?? inspectOnboardingTranscript;
  const deliveryStatus = dependencies.deliveryStatus ?? getSystemSessionInputDeliveryStatus;
  const deliver = dependencies.deliver ?? deliverSystemSessionInput;
  const session = await ensureSession(ONBOARDING_SESSION_KEY);
  const decision = await inspectTranscript({
    filePath: session.filePath,
    sessionId: session.sessionId,
    retry,
  });
  if (decision.action === "skip") {
    return { ensured: false, reason: decision.reason };
  }

  let idempotencyKey = decision.idempotencyKey;
  let attempt = decision.attempt;
  const queued = await deliveryStatus({
    sessionKey: ONBOARDING_SESSION_KEY,
    idempotencyKey,
  });
  if (queued.status === "queued" || queued.status === "processing" || queued.status === "processed") {
    return { ensured: false, reason: "pending" };
  }
  if (queued.status === "dropped") {
    if (!retry) {
      return { ensured: false, reason: "failed" };
    }
    idempotencyKey = `onboarding-kickoff:${session.sessionId}:retry:dropped:${queued.deliveryId}`;
    attempt += 1;
  }

  const receipt = await deliver({
    sessionKey: ONBOARDING_SESSION_KEY,
    idempotencyKey,
    input: {
      kind: "system",
      type: ONBOARDING_KICKOFF_TYPE,
      text: ONBOARDING_KICKOFF_TEXT,
      severity: "info",
      rollupKey: "onboarding:kickoff",
      modelContextLimit: 1,
      data: {
        source: "onboarding",
        event: "kickoff",
        attempt,
      },
    },
    steerMode: "defer",
  });

  return { ensured: true, status: receipt.status };
}
