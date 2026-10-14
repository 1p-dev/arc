import { buildSystemEntryMessage, type SystemEntryType } from "../sessions/system-entry.js";

/**
 * A chat that mixes the operator's own messages with each kind of typed system
 * entry a transcript carries, for the readers that must tell the two apart
 * (`isTypedSystemEntry` in `sessions/system-entry-reader.ts`).
 *
 * Each entry is built by the real `buildSystemEntryMessage`, so it has exactly
 * the stored shape: a `role: "user"` row with `internal_system` provenance and
 * `playerOneSystem`, its text prefixed `[system]`. That shape is why the readers
 * took them for the operator.
 *
 * The chat opens with two entries before the operator says anything, the way
 * a Sidekick line and a mode change land in a fresh chat, so a reader that
 * takes the first user row as the operator's first words is caught.
 */

export const OPERATOR_FIRST = "Can you draft the Q3 plan?";
export const OPERATOR_SECOND = "Thanks, send it to the team.";
export const AGENT_FIRST = "Here is a first draft.";
export const AGENT_SECOND = "Sent.";

/** The text of each entry, by the kind the readers mislabelled. */
export const TYPED_ENTRY_TEXT = {
  sidekick: "Sidekick on Studio PC switched to Full access.",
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
 * everything else is an entry: a Sidekick line, a conversation-mode change,
 * a notice, the trailing context (`agent-turn-context`) after each operator
 * message, a job completion, and a platform continuation with no type.
 */
export function typedEntryChatMessages(): Array<Record<string, unknown>> {
  return [
    entry("sidekick-mode-changed", TYPED_ENTRY_TEXT.sidekick, 0),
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

/**
 * Words that are not the operator's, though each is a `role: "user"` row: a
 * teammate's reply, the agent's own teammate send, another agent's brief with
 * no team-chat record, a person on a connected instance, a coding harness over
 * MCP, and an app on the API. Each with the name every reader gives it
 * (`sessions/message-speaker.ts`).
 */
export const OTHER_SPEAKERS = [
  {
    text: "bat, hat, mat",
    label: 'Team chat: message from agent "general", not the operator',
    message: {
      role: "user",
      content: "bat, hat, mat",
      teamChat: {
        threadId: "thread-rhymes",
        fromAgentId: "general",
        fromSessionKey: "agent:general:subagent:rhymes",
        toAgentId: "main",
        toSessionKey: "agent:main:main",
        deliveryMode: "wake",
        direction: "incoming",
      },
      provenance: { kind: "inter_session", sourceSessionKey: "agent:general:subagent:rhymes", sourceTool: "teammate" },
    },
  },
  {
    text: "Three rhymes with cat, please.",
    label: 'Agent, sent to agent "general"',
    message: {
      role: "user",
      content: "Three rhymes with cat, please.",
      teamChat: {
        threadId: "thread-rhymes",
        fromAgentId: "main",
        fromSessionKey: "agent:main:main",
        toAgentId: "general",
        toSessionKey: "agent:general:subagent:rhymes",
        deliveryMode: "wake",
        direction: "outgoing",
      },
      provenance: { kind: "inter_session", sourceSessionKey: "agent:main:main", sourceTool: "teammate" },
    },
  },
  {
    text: "Write gamma.txt and report back.",
    label: "another agent, not the operator",
    message: {
      role: "user",
      content: "Write gamma.txt and report back.",
      provenance: { kind: "inter_session", sourceSessionKey: "agent:coordinator:job", sourceTool: "task_spawn_worker" },
    },
  },
  {
    text: "Hello from the other side.",
    label: 'remote person "Dana"',
    message: {
      role: "user",
      content: "Hello from the other side.",
      provenance: {
        kind: "remote_peer",
        sourceChannel: "a2a",
        remoteAuthor: { kind: "human", displayName: "Dana", peerId: "peer-1" },
      },
    },
  },
  {
    text: "The build is green.",
    label: 'agent "Claude Code (laptop)" via MCP, not the operator',
    message: {
      role: "user",
      content: "The build is green.",
      provenance: {
        kind: "remote_peer",
        sourceChannel: "mcp",
        remoteAuthor: { kind: "agent", displayName: "Claude Code (laptop)", peerId: "mcp:ak_laptop" },
      },
    },
  },
  {
    text: "Deploy finished.",
    label: "an app via the API, not typed by the operator",
    message: {
      role: "user",
      content: "Deploy finished.",
      provenance: { kind: "external_user", sourceChannel: "openai-http" },
    },
  },
] as const;

/**
 * The operator's first message and the agent's answer, a row from every other
 * speaker, then the operator's second message and the answer, so a reader that
 * takes a user row for the operator's words is caught on each.
 */
export function otherSpeakerChatMessages(): Array<Record<string, unknown>> {
  const messages: Array<Record<string, unknown>> = [
    { role: "user", content: OPERATOR_FIRST, timestamp: BASE_TS },
    { role: "assistant", content: [{ type: "text", text: AGENT_FIRST }], timestamp: BASE_TS + 1_000 },
  ];
  OTHER_SPEAKERS.forEach((speaker, index) => {
    messages.push({ ...speaker.message, timestamp: BASE_TS + 2_000 + index * 1_000 });
  });
  messages.push(
    { role: "user", content: OPERATOR_SECOND, timestamp: BASE_TS + 20_000 },
    { role: "assistant", content: [{ type: "text", text: AGENT_SECOND }], timestamp: BASE_TS + 21_000 },
  );
  return messages;
}

/** The same chat as a transcript file. */
export function otherSpeakerChatJsonl(sessionId = "other-speaker-chat"): string {
  const header = {
    type: "session",
    version: 3,
    id: sessionId,
    timestamp: new Date(BASE_TS).toISOString(),
    cwd: "/app",
  };
  const records = otherSpeakerChatMessages().map((message, index) => ({
    type: "message",
    id: `m${index + 1}`,
    timestamp: new Date(message.timestamp as number).toISOString(),
    message,
  }));
  return `${[header, ...records].map((record) => JSON.stringify(record)).join("\n")}\n`;
}
