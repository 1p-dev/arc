import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { readToolsLoadNameList } from "../canon/tools-load-call.js";
import { isOutputSpentOnThinking } from "./output-spent-on-thinking.js";
import { isGatewayRestartMessage } from "./system-message-context.js";
import { extractToolCallsFromAssistant, extractToolResultId } from "./tool-call-id.js";

const TOOL_CALL_NAME_MAX_CHARS = 64;
const TOOL_CALL_NAME_RE = /^[A-Za-z0-9_-]+$/;

type RawToolCallBlock = {
  type?: unknown;
  id?: unknown;
  name?: unknown;
  input?: unknown;
  arguments?: unknown;
};

function isRawToolCallBlock(block: unknown): block is RawToolCallBlock {
  if (!block || typeof block !== "object") {
    return false;
  }
  const type = (block as { type?: unknown }).type;
  return typeof type === "string" && (type === "toolCall" || type === "toolUse" || type === "functionCall");
}

function hasToolCallInput(block: RawToolCallBlock): boolean {
  const hasInput = "input" in block ? block.input !== undefined && block.input !== null : false;
  const hasArguments = "arguments" in block ? block.arguments !== undefined && block.arguments !== null : false;
  return hasInput || hasArguments;
}

function hasNonEmptyStringField(value: unknown): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

function hasToolCallId(block: RawToolCallBlock): boolean {
  return hasNonEmptyStringField(block.id);
}

// Structural validation only. Names that are well-formed but unknown to the
// current run's tool registry MUST be kept: the agent loop answers such calls
// with an error toolResult ("Tool X not found"), and dropping the call while
// the result persists orphans the result. Downstream pairing repair then drops
// the orphan, leaving the conversation ending on an assistant turn — which
// newer Anthropic models reject outright ("This model does not support
// assistant message prefill"). Providers accept unknown tool names in history;
// pairing is the invariant they enforce.
function hasToolCallName(block: RawToolCallBlock): boolean {
  if (typeof block.name !== "string") {
    return false;
  }
  const trimmed = block.name.trim();
  if (!trimmed) {
    return false;
  }
  return trimmed.length <= TOOL_CALL_NAME_MAX_CHARS && TOOL_CALL_NAME_RE.test(trimmed);
}

function redactSessionsSpawnAttachmentsArgs(value: unknown): unknown {
  if (!value || typeof value !== "object") {
    return value;
  }
  const rec = value as Record<string, unknown>;
  const raw = rec.attachments;
  if (!Array.isArray(raw)) {
    return value;
  }
  const next = raw.map((item) => {
    if (!item || typeof item !== "object") {
      return item;
    }
    const a = item as Record<string, unknown>;
    if (!Object.hasOwn(a, "content")) {
      return item;
    }
    const { content: _content, ...rest } = a;
    return { ...rest, content: "__PLAYER_ONE_REDACTED__" };
  });
  return { ...rec, attachments: next };
}

/**
 * A `tools_load` that carries a `sessions_spawn` call (#807): the guard's
 * rewrite of a spawn made before the tool was loaded, or a model's own
 * load-and-call. Its attachments sit one level down, in `call`.
 *
 * Beside several names the call does not run (`readToolsLoadCall` returns
 * nothing for it), but it is still persisted and resent every turn, so it is
 * redacted whenever `sessions_spawn` is among the names it was written beside.
 */
function carriesSessionsSpawnCall(block: RawToolCallBlock): boolean {
  const name = typeof block.name === "string" ? block.name.trim() : "";
  if (name !== "tools_load") {
    return false;
  }
  const args = block.arguments ?? block.input;
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return false;
  }
  const { call, tools } = args as Record<string, unknown>;
  if (!call || typeof call !== "object" || Array.isArray(call)) {
    return false;
  }
  return readToolsLoadNameList(tools).some((tool) => tool.toLowerCase() === "sessions_spawn");
}

function redactCarriedSessionsSpawnAttachments(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return value;
  }
  const rec = value as Record<string, unknown>;
  const call = redactSessionsSpawnAttachmentsArgs(rec.call);
  return call === rec.call ? value : { ...rec, call };
}

function sanitizeToolCallBlock(block: RawToolCallBlock): RawToolCallBlock {
  const rawName = typeof block.name === "string" ? block.name : undefined;
  const trimmedName = rawName?.trim();
  const hasTrimmedName = typeof trimmedName === "string" && trimmedName.length > 0;
  const normalizedName = hasTrimmedName ? trimmedName : undefined;
  const nameChanged = hasTrimmedName && rawName !== trimmedName;

  const isSessionsSpawn = normalizedName?.toLowerCase() === "sessions_spawn";
  const isCarriedSessionsSpawn = !isSessionsSpawn && carriesSessionsSpawnCall(block);

  if (!isSessionsSpawn && !isCarriedSessionsSpawn) {
    if (!nameChanged) {
      return block;
    }
    return { ...(block as Record<string, unknown>), name: normalizedName } as RawToolCallBlock;
  }

  // Redact large/sensitive inline attachment content from persisted transcripts.
  // Apply redaction to both `.arguments` and `.input` properties since block structures can vary
  const redact = isCarriedSessionsSpawn ? redactCarriedSessionsSpawnAttachments : redactSessionsSpawnAttachmentsArgs;
  const nextArgs = redact(block.arguments);
  const nextInput = redact(block.input);
  if (nextArgs === block.arguments && nextInput === block.input && !nameChanged) {
    return block;
  }

  const next = { ...(block as Record<string, unknown>) };
  if (nameChanged && normalizedName) {
    next.name = normalizedName;
  }
  if (nextArgs !== block.arguments || Object.hasOwn(block, "arguments")) {
    next.arguments = nextArgs;
  }
  if (nextInput !== block.input || Object.hasOwn(block, "input")) {
    next.input = nextInput;
  }
  return next as RawToolCallBlock;
}

const MISSING_TOOL_RESULT_TEXT =
  "[player-one] missing tool result in session history; inserted synthetic error result for transcript repair.";

/**
 * What a tool call that a gateway restart cut off reads as. The restart is what
 * the agent needs to hear about, not a damaged transcript, and the one thing it
 * cannot know is whether the call finished before the process went down.
 */
const GATEWAY_RESTART_TOOL_RESULT_TEXT =
  "[player-one] The gateway restarted while this tool call was running, so its result was lost. It may or may not have finished: check what it did before relying on it, or run it again.";

function makeMissingToolResult(params: {
  toolCallId: string;
  toolName?: string;
  /** A `gateway-restart` entry follows the call's turn: the restart is why there is no result. */
  interruptedByGatewayRestart?: boolean;
}): Extract<AgentMessage, { role: "toolResult" }> {
  return {
    role: "toolResult",
    toolCallId: params.toolCallId,
    toolName: params.toolName ?? "unknown",
    content: [
      {
        type: "text",
        text: params.interruptedByGatewayRestart ? GATEWAY_RESTART_TOOL_RESULT_TEXT : MISSING_TOOL_RESULT_TEXT,
      },
    ],
    isError: true,
    timestamp: Date.now(),
  } as Extract<AgentMessage, { role: "toolResult" }>;
}

function trimNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed || undefined;
}

function normalizeToolResultName(
  message: Extract<AgentMessage, { role: "toolResult" }>,
  fallbackName?: string,
): Extract<AgentMessage, { role: "toolResult" }> {
  const rawToolName = (message as { toolName?: unknown }).toolName;
  const normalizedToolName = trimNonEmptyString(rawToolName);
  if (normalizedToolName) {
    if (rawToolName === normalizedToolName) {
      return message;
    }
    return { ...message, toolName: normalizedToolName };
  }

  const normalizedFallback = trimNonEmptyString(fallbackName);
  if (normalizedFallback) {
    return { ...message, toolName: normalizedFallback };
  }

  if (typeof rawToolName === "string") {
    return { ...message, toolName: "unknown" };
  }
  return message;
}

export { makeMissingToolResult };

export type ToolCallInputRepairReport = {
  messages: AgentMessage[];
  droppedToolCalls: number;
  droppedAssistantMessages: number;
};

export type ToolUseResultPairingOptions = {
  preserveErroredAssistantResults?: boolean;
};

export function stripToolResultDetails(messages: AgentMessage[]): AgentMessage[] {
  let touched = false;
  const out: AgentMessage[] = [];
  for (const msg of messages) {
    if (!msg || typeof msg !== "object" || (msg as { role?: unknown }).role !== "toolResult") {
      out.push(msg);
      continue;
    }
    if (!("details" in msg)) {
      out.push(msg);
      continue;
    }
    const sanitized = { ...(msg as object) } as { details?: unknown };
    delete sanitized.details;
    touched = true;
    out.push(sanitized as unknown as AgentMessage);
  }
  return touched ? out : messages;
}

/**
 * Assistant content on pi's contract: an array of blocks, never a bare string.
 *
 * `chat.appendMessage` wrote an assistant row's text as a bare string, and pi
 * reads that shape without complaint until something iterates the blocks:
 * `serializeConversation` throws "msg.content.some is not a function", so a
 * chat with one appended assistant row could never compact (mai, 2026-09-16,
 * reproduced twice; the safeguard reported it as a failure with pi's
 * "Compaction cancelled" sentence). The run path repaired the shape before
 * replay and the compaction path did not. Both now call this one function, so
 * the rule has one home; `onRepair` lets a caller count and report what it
 * repaired, the repair itself is the same everywhere. Untouched input comes
 * back as the same array, so an identity-keyed caller can tell.
 */
export function canonicalizeAssistantContent(
  messages: AgentMessage[],
  onRepair?: (content: unknown) => void,
): AgentMessage[] {
  let touched = false;
  const out: AgentMessage[] = [];
  for (const msg of messages) {
    const record = msg as unknown as { role?: unknown; content?: unknown } | null;
    if (!record || typeof record !== "object" || record.role !== "assistant" || Array.isArray(record.content)) {
      out.push(msg);
      continue;
    }
    onRepair?.(record.content);
    out.push({
      ...(record as Record<string, unknown>),
      content: [{ type: "text", text: typeof record.content === "string" ? record.content : "" }],
    } as unknown as AgentMessage);
    touched = true;
  }
  return touched ? out : messages;
}

export function repairToolCallInputs(messages: AgentMessage[]): ToolCallInputRepairReport {
  let droppedToolCalls = 0;
  let droppedAssistantMessages = 0;
  let changed = false;
  const out: AgentMessage[] = [];

  for (const msg of messages) {
    if (!msg || typeof msg !== "object") {
      out.push(msg);
      continue;
    }

    if (msg.role !== "assistant" || !Array.isArray(msg.content)) {
      out.push(msg);
      continue;
    }

    const nextContent: typeof msg.content = [];
    let droppedInMessage = 0;
    let messageChanged = false;

    for (const block of msg.content) {
      if (isRawToolCallBlock(block) && (!hasToolCallInput(block) || !hasToolCallId(block) || !hasToolCallName(block))) {
        droppedToolCalls += 1;
        droppedInMessage += 1;
        changed = true;
        messageChanged = true;
        continue;
      }
      if (isRawToolCallBlock(block)) {
        if (
          (block as { type?: unknown }).type === "toolCall" ||
          (block as { type?: unknown }).type === "toolUse" ||
          (block as { type?: unknown }).type === "functionCall"
        ) {
          // Only sanitize (redact) sessions_spawn blocks; all others are passed through
          // unchanged to preserve provider-specific shapes (e.g. toolUse.input for Anthropic).
          const blockName =
            typeof (block as { name?: unknown }).name === "string"
              ? (block as { name: string }).name.trim()
              : undefined;
          if (blockName?.toLowerCase() === "sessions_spawn" || carriesSessionsSpawnCall(block)) {
            const sanitized = sanitizeToolCallBlock(block);
            if (sanitized !== block) {
              changed = true;
              messageChanged = true;
            }
            nextContent.push(sanitized as typeof block);
          } else {
            if (typeof (block as { name?: unknown }).name === "string") {
              const rawName = (block as { name: string }).name;
              const trimmedName = rawName.trim();
              if (rawName !== trimmedName && trimmedName) {
                const renamed = { ...(block as object), name: trimmedName } as typeof block;
                nextContent.push(renamed);
                changed = true;
                messageChanged = true;
              } else {
                nextContent.push(block);
              }
            } else {
              nextContent.push(block);
            }
          }
          continue;
        }
      } else {
        nextContent.push(block);
      }
    }

    if (droppedInMessage > 0) {
      if (nextContent.length === 0) {
        droppedAssistantMessages += 1;
        changed = true;
        continue;
      }
      out.push({ ...msg, content: nextContent });
      continue;
    }

    if (messageChanged) {
      out.push({ ...msg, content: nextContent });
      continue;
    }

    out.push(msg);
  }

  return {
    messages: changed ? out : messages,
    droppedToolCalls,
    droppedAssistantMessages,
  };
}

export function sanitizeToolCallInputs(messages: AgentMessage[]): AgentMessage[] {
  return repairToolCallInputs(messages).messages;
}

/**
 * Drop assistant turns left dangling at the end of a transcript.
 *
 * A conversation sent to Anthropic-format providers must end with a user-role
 * message; a trailing assistant message is treated as a prefill request, and
 * newer Anthropic models reject it ("This model does not support assistant
 * message prefill"). Trailing assistant turns arise when a toolCall block is
 * sanitized away while its toolResult is later dropped as an orphan, or from
 * aborted/errored turns in pre-existing transcripts. Assistant turns that
 * still carry a toolCall are left alone — pairing repair guarantees a
 * toolResult follows them.
 */
export function stripTrailingAssistantPrefillTurns(messages: AgentMessage[]): AgentMessage[] {
  let end = messages.length;
  while (end > 0) {
    const message = messages[end - 1] as { role?: unknown; content?: unknown } | undefined;
    if (!message || typeof message !== "object" || message.role !== "assistant") {
      break;
    }
    const content = message.content;
    if (Array.isArray(content) && content.some((block) => isRawToolCallBlock(block))) {
      break;
    }
    end -= 1;
  }
  return end === messages.length ? messages : messages.slice(0, end);
}

/**
 * The single owner of "this assistant turn failed". A provider error or an abort
 * leaves a partial generation in the transcript; both are marked on the message
 * itself, so no separate bookkeeping is needed to recognise one later. So does a
 * call cut off at the output limit with nothing but thinking in it (#87): no
 * reply to show, no tool call to run, and a continuation of it would be the
 * prefill the adaptive models refuse.
 */
export function isFailedAssistantMessage(message: Record<string, unknown> | undefined): boolean {
  return (
    message?.role === "assistant" &&
    (message.stopReason === "error" || message.stopReason === "aborted" || isOutputSpentOnThinking(message))
  );
}

/**
 * Remove failed assistant turns from an assembled provider payload, together with
 * the tool results belonging to their tool_use ids (#510).
 *
 * A failed partial is kept in the durable transcript on purpose, for diagnosis and
 * for the UI. It must not be replayed to the provider as the assistant's own prior
 * speech: the model then reads a truncated generation it never completed as
 * something it said, and continues from it. The trailing case was already handled;
 * a failed turn with a successful generation after it was not, so it survived into
 * every later request in the session.
 *
 * Removal walks the turn's span the same way the pairing repair does rather than
 * filtering messages one by one, because a tool result left behind by its own
 * tool_use is an orphan the provider rejects outright (#529).
 */
export function dropFailedAssistantTurns(messages: AgentMessage[]): AgentMessage[] {
  const out: AgentMessage[] = [];
  let changed = false;

  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i];
    if (!isFailedAssistantMessage(msg as unknown as Record<string, unknown> | undefined)) {
      out.push(msg);
      continue;
    }

    changed = true;
    const assistant = msg as Extract<AgentMessage, { role: "assistant" }>;
    const toolCallIds = new Set(extractToolCallsFromAssistant(assistant).map((call) => call.id));
    if (toolCallIds.size === 0) {
      continue;
    }

    // Everything up to the next assistant turn is this turn's span. Drop the tool
    // results answering its tool calls; anything else there belongs to the
    // conversation, not to the failed turn, and is kept.
    let j = i + 1;
    for (; j < messages.length; j += 1) {
      const next = messages[j];
      if (!next || typeof next !== "object") {
        out.push(next);
        continue;
      }
      const nextRole = (next as { role?: unknown }).role;
      if (nextRole === "assistant") {
        break;
      }
      if (nextRole === "toolResult") {
        const id = extractToolResultId(next as Extract<AgentMessage, { role: "toolResult" }>);
        if (id && toolCallIds.has(id)) {
          continue;
        }
      }
      out.push(next);
    }
    i = j - 1;
  }

  return changed ? out : messages;
}

export function sanitizeToolUseResultPairing(
  messages: AgentMessage[],
  options?: ToolUseResultPairingOptions,
): AgentMessage[] {
  return repairToolUseResultPairing(messages, options).messages;
}

export type ToolUseRepairReport = {
  messages: AgentMessage[];
  added: Array<Extract<AgentMessage, { role: "toolResult" }>>;
  droppedDuplicateCount: number;
  droppedOrphanCount: number;
  moved: boolean;
};

export function repairToolUseResultPairing(
  messages: AgentMessage[],
  options?: ToolUseResultPairingOptions,
): ToolUseRepairReport {
  // Anthropic (and Cloud Code Assist) reject transcripts where assistant tool calls are not
  // immediately followed by matching tool results. Session files can end up with results
  // displaced (e.g. after user turns) or duplicated. Repair by:
  // - moving matching toolResult messages directly after their assistant toolCall turn
  // - inserting synthetic error toolResults for missing ids
  // - dropping duplicate toolResults for the same id (anywhere in the transcript)
  const out: AgentMessage[] = [];
  const added: Array<Extract<AgentMessage, { role: "toolResult" }>> = [];
  const seenToolResultIds = new Set<string>();
  let droppedDuplicateCount = 0;
  let droppedOrphanCount = 0;
  let moved = false;
  let changed = false;

  const pushToolResult = (msg: Extract<AgentMessage, { role: "toolResult" }>) => {
    const id = extractToolResultId(msg);
    if (id && seenToolResultIds.has(id)) {
      droppedDuplicateCount += 1;
      changed = true;
      return;
    }
    if (id) {
      seenToolResultIds.add(id);
    }
    out.push(msg);
  };

  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i];
    if (!msg || typeof msg !== "object") {
      out.push(msg);
      continue;
    }

    const role = (msg as { role?: unknown }).role;
    if (role !== "assistant") {
      // Tool results must only appear directly after the matching assistant tool call turn.
      // Any "free-floating" toolResult entries in session history can make strict providers
      // (Anthropic-compatible APIs, MiniMax, Cloud Code Assist) reject the entire request.
      if (role !== "toolResult") {
        out.push(msg);
      } else {
        droppedOrphanCount += 1;
        changed = true;
      }
      continue;
    }

    const assistant = msg as Extract<AgentMessage, { role: "assistant" }>;

    const toolCalls = extractToolCallsFromAssistant(assistant);
    if (toolCalls.length === 0) {
      out.push(msg);
      continue;
    }

    const toolCallIds = new Set(toolCalls.map((t) => t.id));
    const toolCallNamesById = new Map(toolCalls.map((t) => [t.id, t.name] as const));

    const spanResultsById = new Map<string, Extract<AgentMessage, { role: "toolResult" }>>();
    const remainder: AgentMessage[] = [];

    let j = i + 1;
    for (; j < messages.length; j += 1) {
      const next = messages[j];
      if (!next || typeof next !== "object") {
        remainder.push(next);
        continue;
      }

      const nextRole = (next as { role?: unknown }).role;
      if (nextRole === "assistant") {
        break;
      }

      if (nextRole === "toolResult") {
        const toolResult = next as Extract<AgentMessage, { role: "toolResult" }>;
        const id = extractToolResultId(toolResult);
        if (id && toolCallIds.has(id)) {
          if (seenToolResultIds.has(id)) {
            droppedDuplicateCount += 1;
            changed = true;
            continue;
          }
          const normalizedToolResult = normalizeToolResultName(toolResult, toolCallNamesById.get(id));
          if (normalizedToolResult !== toolResult) {
            changed = true;
          }
          if (!spanResultsById.has(id)) {
            spanResultsById.set(id, normalizedToolResult);
          }
          continue;
        }
      }

      // Drop tool results that don't match the current assistant tool calls.
      if (nextRole !== "toolResult") {
        remainder.push(next);
      } else {
        droppedOrphanCount += 1;
        changed = true;
      }
    }

    // Aborted/errored assistant turns should never synthesize missing tool results, but
    // the replay sanitizer can still legitimately retain real tool results for surviving
    // tool calls in the same turn after malformed siblings are dropped.
    if (isFailedAssistantMessage(assistant as unknown as Record<string, unknown>)) {
      out.push(msg);
      if (options?.preserveErroredAssistantResults) {
        for (const toolCall of toolCalls) {
          const result = spanResultsById.get(toolCall.id);
          if (!result) {
            continue;
          }
          pushToolResult(result);
        }
      } else if (spanResultsById.size > 0) {
        // Dropping the captured results must both count them (compaction
        // reports dropped messages from this figure) and mark the transcript
        // changed -- without `changed` the function returns the ORIGINAL
        // messages and the orphans were never actually removed, which strict
        // providers reject with "unexpected tool_use_id".
        droppedOrphanCount += spanResultsById.size;
        changed = true;
      }
      for (const rem of remainder) {
        out.push(rem);
      }
      i = j - 1;
      continue;
    }

    out.push(msg);

    if (spanResultsById.size > 0 && remainder.length > 0) {
      moved = true;
      changed = true;
    }

    // The gateway writes a `gateway-restart` entry for a turn that a restart or a
    // stop cut short, and it lands after that turn, before the next assistant
    // message: so one in this turn's span is why a call has no result.
    const interruptedByGatewayRestart = remainder.some(isGatewayRestartMessage);

    for (const call of toolCalls) {
      const existing = spanResultsById.get(call.id);
      if (existing) {
        pushToolResult(existing);
      } else {
        const missing = makeMissingToolResult({
          toolCallId: call.id,
          toolName: call.name,
          interruptedByGatewayRestart,
        });
        added.push(missing);
        changed = true;
        pushToolResult(missing);
      }
    }

    for (const rem of remainder) {
      if (!rem || typeof rem !== "object") {
        out.push(rem);
        continue;
      }
      out.push(rem);
    }
    i = j - 1;
  }

  const changedOrMoved = changed || moved;
  return {
    messages: changedOrMoved ? out : messages,
    added,
    droppedDuplicateCount,
    droppedOrphanCount,
    moved: changedOrMoved,
  };
}
