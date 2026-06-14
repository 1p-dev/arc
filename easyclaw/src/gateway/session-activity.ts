import type { AutoContinuationPending } from "./auto-continuation.js";

export type SessionActivityState =
  | "running"
  | "queued"
  | "tool_continuation"
  | "waiting_for_user"
  | "failed"
  | "stopped"
  | "idle";

export type SessionActivitySource =
  | "active_run"
  | "queue"
  | "auto_continuation"
  | "user_prompt"
  | "session_status"
  | "idle";

export interface SessionActivityPrompt {
  toolName: "user_prompt";
  toolCallId?: string;
  promptId?: string;
  status?: string;
}

export interface SessionActivity {
  sessionKey: string;
  state: SessionActivityState;
  active: boolean;
  awaitingUser: boolean;
  source: SessionActivitySource;
  activeRunId?: string;
  queuedRunPending?: boolean;
  autoContinuationPending?: AutoContinuationPending;
  prompt?: SessionActivityPrompt;
  status?: string | null;
  updatedAt: number;
}

export interface ResolveSessionActivityParams {
  sessionKey: string;
  activeRunId?: string | null;
  queuedRunPending?: boolean;
  /**
   * Run id of a turn that has been ACCEPTED but whose run has not yet
   * registered (the accept->lifecycle:start spin-up window). Treated as active
   * "queued" work so the indicator stays up during spin-up instead of briefly
   * resolving to the previous turn's persisted status. See accept-pending.ts.
   */
  acceptPending?: string | null;
  autoContinuationPending?: AutoContinuationPending | null;
  status?: string | null;
  messages?: readonly unknown[];
  now?: number;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{")) {
    return null;
  }
  try {
    const parsed = JSON.parse(trimmed);
    return asRecord(parsed);
  } catch {
    return null;
  }
}

function contentText(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  return content
    .map((block) => {
      const record = asRecord(block);
      return typeof record?.text === "string" ? record.text : "";
    })
    .filter(Boolean)
    .join("\n");
}

function contentObject(content: unknown): Record<string, unknown> | null {
  const direct = asRecord(content);
  if (direct) {
    return direct;
  }
  const text = contentText(content);
  return text ? parseJsonObject(text) : null;
}

function promptFromWaitingToolResult(message: Record<string, unknown>): SessionActivityPrompt | null {
  if (message.role !== "toolResult") {
    return null;
  }
  const toolName = asString(message.toolName) ?? asString(message.name);
  if (toolName !== "user_prompt") {
    return null;
  }

  const details = asRecord(message.details);
  const result = asRecord(message.result) ?? contentObject(message.content);
  const status = asString(details?.status) ?? asString(result?.status);
  if (status !== "waiting") {
    return null;
  }

  const toolCallId =
    asString(message.toolCallId) ??
    asString(message.id) ??
    asString(details?.toolCallId) ??
    asString(result?.toolCallId);
  const promptId = asString(details?.promptId) ?? asString(result?.promptId);

  return {
    toolName: "user_prompt",
    ...(toolCallId ? { toolCallId } : {}),
    ...(promptId ? { promptId } : {}),
    status,
  };
}

export function deriveWaitingUserPrompt(messages: readonly unknown[] = []): SessionActivityPrompt | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = asRecord(messages[i]);
    if (!message) {
      continue;
    }

    if (message.role === "user") {
      return null;
    }

    const prompt = promptFromWaitingToolResult(message);
    if (prompt) {
      return prompt;
    }

    if (message.role === "toolResult") {
      return null;
    }
  }
  return null;
}

function baseActivity(params: ResolveSessionActivityParams): Pick<SessionActivity, "sessionKey" | "status" | "updatedAt"> {
  return {
    sessionKey: params.sessionKey,
    status: params.status ?? null,
    updatedAt: params.now ?? Date.now(),
  };
}

export function resolveSessionActivity(params: ResolveSessionActivityParams): SessionActivity {
  const activeRunId = asString(params.activeRunId);
  const queuedRunPending = params.queuedRunPending === true;
  const autoContinuationPending = params.autoContinuationPending ?? null;
  const base = baseActivity(params);

  if (activeRunId) {
    return {
      ...base,
      state: "running",
      active: true,
      awaitingUser: false,
      source: "active_run",
      activeRunId,
      queuedRunPending,
    };
  }

  if (queuedRunPending) {
    return {
      ...base,
      state: "queued",
      active: true,
      awaitingUser: false,
      source: "queue",
      queuedRunPending: true,
    };
  }

  // A turn was accepted but its run has not registered yet. Report it as active
  // "queued" work -- the same state a lane-queued run uses, which the UI already
  // treats as active -- so the run indicator stays up across the spin-up window
  // instead of dropping to the previous turn's persisted "stopped". Ordered
  // below a real active/queued run (those always win) and above the persisted
  // status checks. The runId is carried through so the UI can adopt it early and
  // recognise the matching lifecycle:start as the same run.
  const acceptPending = asString(params.acceptPending);
  if (acceptPending) {
    return {
      ...base,
      state: "queued",
      active: true,
      awaitingUser: false,
      source: "queue",
      queuedRunPending: true,
      activeRunId: acceptPending,
    };
  }

  if (autoContinuationPending) {
    return {
      ...base,
      state: "tool_continuation",
      active: true,
      awaitingUser: false,
      source: "auto_continuation",
      autoContinuationPending,
    };
  }

  const prompt = deriveWaitingUserPrompt(params.messages);
  if (prompt) {
    return {
      ...base,
      state: "waiting_for_user",
      active: false,
      awaitingUser: true,
      source: "user_prompt",
      prompt,
    };
  }

  const status = (params.status ?? "").trim().toLowerCase();
  if (status === "failed") {
    return {
      ...base,
      state: "failed",
      active: false,
      awaitingUser: false,
      source: "session_status",
    };
  }
  if (status === "done" || status === "killed" || status === "timeout" || status === "stopped") {
    return {
      ...base,
      state: "stopped",
      active: false,
      awaitingUser: false,
      source: "session_status",
    };
  }

  return {
    ...base,
    state: "idle",
    active: false,
    awaitingUser: false,
    source: "idle",
  };
}
