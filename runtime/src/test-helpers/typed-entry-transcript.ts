import { buildSystemEntryMessage, type SystemEntryType } from "../sessions/system-entry.js";

/**
 * A chat that mixes the operator's own messages with each kind of typed system
 * entry a transcript carries, for the readers that must tell the two apart
 * (`isTypedSystemEntry` in `sessions/system-entry-reader.ts`).
 *
 * Each entry is built by the real `buildSystemEntryMessage`, so it has exactly
 * the stored shape: a `role: "user"` row with `internal_system` provenance and
 * `openclawSystem`, its text prefixed `[system]`. That shape is why the readers
 * took them for the operator.
 *
 * The chat opens with two entries before the operator says anything, the way
 * an Easy Rider line and a mode change land in a fresh chat, so a reader that
 * takes the first user row as the operator's first words is caught.
 */

export const OPERATOR_FIRST = "Can you draft the Q3 plan?";
export const OPERATOR_SECOND = "Thanks, send it to the team.";
export const AGENT_FIRST = "Here is a first draft.";
export const AGENT_SECOND = "Sent.";

/** The text of each entry, by the kind the readers mislabelled. */
export const TYPED_ENTRY_TEXT = {
  rider: "Easy Rider on Studio PC switched to Full access.",
  mode: "Speak back is on.",
  notice: "The voice call ended.",
  turnContext: "[Active surfaces: web chat]",
  jobCompletion: 'The delegated job "Q3 plan" has finished.',
  continuation: "Continue with the tools you just loaded.",
} as const;

/** Entries a memory leaves out (SYSTEM_ENTRY_MEMORY_POLICY "omit", or no type at all). */
export const OMITTED_ENTRY_TEXTS = [
  TYPED_ENTRY_TEXT.notice,
  TYPED_ENTRY_TEXT.turnContext,
  TYPED_ENTRY_TEXT.continuation,
] as const;

const BASE_TS = Date.parse("2026-09-28T10:00:00.000Z");

function entry(type: SystemEntryType, text: string, at: number): Record<string, unknown> {
  return buildSystemEntryMessage({ type, text, now: BASE_TS + at }) as unknown as Record<string, unknown>;
}

/**
 * The chat's messages in order. The operator speaks twice and the agent twice;
 * everything else is an entry: an Easy Rider line, a conversation-mode change,
 * a notice, the trailing context (`agent-turn-context`) after each operator
 * message, a job completion, and a platform continuation with no type.
 */
export function typedEntryChatMessages(): Array<Record<string, unknown>> {
  return [
    entry("rider-mode-changed", TYPED_ENTRY_TEXT.rider, 0),
    entry("mode-change", TYPED_ENTRY_TEXT.mode, 1_000),
    { role: "user", content: OPERATOR_FIRST, timestamp: BASE_TS + 2_000 },
    entry("agent-turn-context", TYPED_ENTRY_TEXT.turnContext, 2_001),
    {
      role: "assistant",
      content: [{ type: "text", text: AGENT_FIRST }],
      provider: "anthropic",
      model: "claude-opus-5-5",
      timestamp: BASE_TS + 5_000,
    },
    entry("system-notice", TYPED_ENTRY_TEXT.notice, 6_000),
    {
      role: "user",
      content: TYPED_ENTRY_TEXT.continuation,
      timestamp: BASE_TS + 7_000,
      provenance: { kind: "internal_system", sourceTool: "tools_load" },
    },
    entry("job-completion", TYPED_ENTRY_TEXT.jobCompletion, 8_000),
    { role: "user", content: OPERATOR_SECOND, timestamp: BASE_TS + 9_000 },
    entry("agent-turn-context", TYPED_ENTRY_TEXT.turnContext, 9_001),
    {
      role: "assistant",
      content: [{ type: "text", text: AGENT_SECOND }],
      provider: "anthropic",
      model: "claude-opus-5-5",
      timestamp: BASE_TS + 12_000,
    },
  ];
}

/** The same chat as a transcript file: a session header, then one `message` record per line. */
export function typedEntryChatJsonl(sessionId = "typed-entry-chat"): string {
  const header = {
    type: "session",
    version: 3,
    id: sessionId,
    timestamp: new Date(BASE_TS).toISOString(),
    cwd: "/app",
  };
  const records = typedEntryChatMessages().map((message, index) => ({
    type: "message",
    id: `m${index + 1}`,
    timestamp: new Date(message.timestamp as number).toISOString(),
    message,
  }));
  return `${[header, ...records].map((record) => JSON.stringify(record)).join("\n")}\n`;
}
