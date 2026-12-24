import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Context } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { describe, expect, it } from "vitest";
import { buildSystemEntryMessage } from "../../sessions/system-entry.js";
import { mergeConsecutiveUserMessages, validateAnthropicTurns } from "../pi-embedded-helpers.js";
import {
  AGENT_TURN_CONTEXT_WIRE_STAMP,
  agentTurnContextBody,
  finalizeSystemMessagesForModel,
  isAgentTurnContextMessage,
} from "../system-message-context.js";
import { resolveTranscriptPolicy } from "../transcript-policy.js";
import { sanitizeSessionHistory } from "./google.js";
import {
  buildAgentTurnContextEntry,
  getEphemeralModelContent,
  newestAgentTurnContextBody,
  withNewAgentTurnContextMarkedEphemeral,
  withTrailingModelContext,
} from "./trailing-model-context.js";

const COUNTERS = '[Job "Rollout" status: 1 pending, 0 in progress, 0 done, 0 failed]';

function operator(text: string): AgentMessage {
  return { role: "user", content: [{ type: "text", text }], timestamp: 1 } as AgentMessage;
}

function textOf(message: AgentMessage): string {
  const content = (message as unknown as { content?: unknown }).content;
  if (typeof content === "string") {
    return content;
  }
  return Array.isArray(content) ? content.map((block) => (block as { text?: unknown }).text).join("\n") : "";
}

/**
 * A copy as the next run reads it: written to a transcript, read back, and put
 * through the history pipeline `run/attempt.ts` runs at attempt start, which
 * converts typed entries for the model and deletes their typed metadata.
 */
async function reloaded(messages: AgentMessage[]): Promise<AgentMessage[]> {
  const transcript = SessionManager.inMemory();
  for (const message of messages) {
    transcript.appendMessage(JSON.parse(JSON.stringify(message)) as never);
  }
  const policy = resolveTranscriptPolicy({
    modelApi: "anthropic-messages",
    provider: "anthropic",
    modelId: "claude-test",
  });
  return sanitizeSessionHistory({
    messages: transcript.buildSessionContext().messages,
    modelApi: "anthropic-messages",
    provider: "anthropic",
    modelId: "claude-test",
    sessionManager: SessionManager.inMemory(),
    sessionId: "trailing-model-context",
    policy,
  });
}

describe("trailing model context", () => {
  const baseContext = (): Context =>
    ({
      messages: [
        { role: "user", content: "stable question" },
        { role: "assistant", content: "stable answer" },
      ],
    }) as unknown as Context;

  it("builds a copy as a hidden typed entry", () => {
    const entry = buildAgentTurnContextEntry(`  ${COUNTERS}  `) as unknown as {
      role: string;
      content: unknown;
      provenance: unknown;
      playerOneSystem: { type: string };
    };

    expect(entry.role).toBe("user");
    expect(entry.content).toBe(`[system] ${COUNTERS}`);
    expect(entry.provenance).toEqual({ kind: "internal_system" });
    expect(entry.playerOneSystem.type).toBe("agent-turn-context");
  });

  it("builds the introducing call's shape: the copy appended, the caller's array untouched", () => {
    const context = baseContext();
    const before = context.messages;

    const next = withTrailingModelContext(context, COUNTERS);

    expect(context.messages).toBe(before);
    expect(context.messages).toHaveLength(2);
    expect(next.messages).toHaveLength(3);
    expect(isAgentTurnContextMessage(next.messages[2])).toBe(true);
  });

  // The BODY, not the `[system] ...` text `buildSystemEntryMessage` produced.
  // The per-call sanitiser re-labels every typed entry on the way out, so the
  // payload carries `[System message]\n\n<body>` and a registration of the
  // framed text matches nothing -- which is how the relocation silently became
  // a no-op and the message cache was lost on every step of a turn.
  it("registers the new copy's body as ephemeral, not the framed entry text", () => {
    const next = withTrailingModelContext(baseContext(), "counters");
    expect(getEphemeralModelContent(next)).toEqual(["counters"]);
    const relabelled = "[System message]\n\ncounters";
    expect((getEphemeralModelContent(next) ?? []).every((text) => relabelled.includes(text))).toBe(true);
  });

  it("registers both parts of a call's new context, and none that something follows", () => {
    const quoted = buildAgentTurnContextEntry("a tab", "quoted");
    const rules = buildAgentTurnContextEntry("counters");
    const marked = (...messages: AgentMessage[]) =>
      getEphemeralModelContent(withNewAgentTurnContextMarkedEphemeral({ messages } as unknown as Context));
    expect(marked(operator("hi"), quoted, rules)).toEqual(["a tab", "counters"]);
    expect(marked(operator("hi"), quoted, operator("and?"), rules)).toEqual(["counters"]);
    expect(marked(operator("hi"), quoted, rules, operator("and?"))).toBeUndefined();
  });

  it("accumulates registrations so a later injection cannot erase an earlier one", () => {
    const once = withTrailingModelContext(baseContext(), "first");
    const twice = withTrailingModelContext(once, "second");

    expect(getEphemeralModelContent(twice)).toEqual(["first", "second"]);
    expect(twice.messages).toHaveLength(4);
  });

  it("returns the context untouched when there is nothing to add", () => {
    const context = baseContext();
    expect(withTrailingModelContext(context, "   ")).toBe(context);
    expect(getEphemeralModelContent(context)).toBeUndefined();
  });

  // Only the call that introduces a copy registers it. On every later call the
  // copy is history, followed by the turns after it, and must be cached like
  // the rest of the history.
  it("registers a copy only while it is the last message of the request", () => {
    const introduced = {
      ...baseContext(),
      messages: [...baseContext().messages, buildAgentTurnContextEntry("counters")],
    } as unknown as Context;
    const later = {
      ...introduced,
      messages: [...introduced.messages, { role: "assistant", content: "next step" }],
    } as unknown as Context;

    expect(getEphemeralModelContent(withNewAgentTurnContextMarkedEphemeral(introduced))).toEqual(["counters"]);
    expect(withNewAgentTurnContextMarkedEphemeral(later)).toBe(later);
    const plain = baseContext();
    expect(withNewAgentTurnContextMarkedEphemeral(plain)).toBe(plain);
  });
});

// #888, trap 1: the runtime decides whether to write a new copy by comparing
// with the newest copy the model can see, and that copy is live on the call
// that sent it and converted after a reload. One answer for both, or the next
// run writes a duplicate, or worse, fails to recognise the copy it must keep.
describe("a trailing-context copy is identified the same way live and after a reload", () => {
  it("names the copy and reads the same body in every shape", async () => {
    const live = buildAgentTurnContextEntry(COUNTERS);
    const [, sent] = finalizeSystemMessagesForModel([operator("hello"), live]);
    const history = await reloaded([operator("hello"), live]);
    const replayed = history.find((message) => textOf(message).includes(COUNTERS));

    expect(replayed).toBeDefined();
    // The reload converted it: its typed metadata is gone, its stamp is not.
    expect((replayed as unknown as Record<string, unknown>).playerOneSystem).toBeUndefined();
    expect((replayed as unknown as Record<string, unknown>)[AGENT_TURN_CONTEXT_WIRE_STAMP]).toBe(true);
    for (const shape of [live, sent, replayed, finalizeSystemMessagesForModel([replayed as AgentMessage])[0]]) {
      expect(isAgentTurnContextMessage(shape)).toBe(true);
      expect(agentTurnContextBody(shape)).toBe(COUNTERS);
    }
    expect(newestAgentTurnContextBody(history)).toBe(COUNTERS);
  });

  it("reads the body under the one-time explanation too", () => {
    // The first typed entry of a request carries the explanation.
    const [sent] = finalizeSystemMessagesForModel([buildAgentTurnContextEntry(COUNTERS)]);
    expect(textOf(sent)).toContain("System messages provide platform context.");
    expect(agentTurnContextBody(sent)).toBe(COUNTERS);
  });

  it("names no other typed entry and no operator message", async () => {
    const notice = buildSystemEntryMessage({ type: "system-notice", text: COUNTERS });
    const history = await reloaded([notice, operator(COUNTERS)]);

    for (const message of [notice, operator(COUNTERS), ...history]) {
      expect(isAgentTurnContextMessage(message)).toBe(false);
    }
    expect(newestAgentTurnContextBody(history)).toBeUndefined();
  });

  it("finds the newest of several copies", async () => {
    const history = await reloaded([
      operator("one"),
      buildAgentTurnContextEntry("first context"),
      operator("two"),
      buildAgentTurnContextEntry("second context"),
    ]);
    expect(newestAgentTurnContextBody(history)).toBe("second context");
  });
});

// #888, trap 2: the copy sits right after the operator's message. The merge
// keeps the LATER message's fields, and the Anthropic adapter promotes a
// stamped text-only message to the system role, so a merge would hand the
// operator's words system authority. And the history merges at attempt start,
// so a copy kept apart when sent and merged when replayed is an edit.
describe("a trailing-context copy never merges into the operator's message", () => {
  it("stays apart on the request that sends it", () => {
    const messages = [operator("Read the file."), buildAgentTurnContextEntry(COUNTERS)];

    expect(mergeConsecutiveUserMessages(messages)).toBe(messages);
    expect(validateAnthropicTurns(messages)).toHaveLength(2);
  });

  it("stays apart when the transcript is replayed", async () => {
    const history = await reloaded([operator("Read the file."), buildAgentTurnContextEntry(COUNTERS)]);

    const validated = validateAnthropicTurns(history);
    expect(validated).toHaveLength(2);
    expect(textOf(validated[0])).toBe("Read the file.");
    expect(isAgentTurnContextMessage(validated[1])).toBe(true);
    expect(finalizeSystemMessagesForModel(validated)).toHaveLength(2);
  });

  it("stays apart from a copy either side of it", async () => {
    const history = await reloaded([
      operator("one"),
      buildAgentTurnContextEntry("first context"),
      buildAgentTurnContextEntry("second context"),
      operator("two"),
    ]);

    expect(validateAnthropicTurns(history)).toHaveLength(4);
  });

  // The control: an ordinary typed entry next to the operator's message still
  // merges exactly as it did (#867), so the rule above is the copy's alone.
  it("still merges an ordinary typed entry, live and replayed", async () => {
    const live = [operator("Read the file."), buildSystemEntryMessage({ type: "system-notice", text: "notice" })];

    expect(validateAnthropicTurns(live)).toHaveLength(1);
    expect(validateAnthropicTurns(await reloaded(live))).toHaveLength(1);
  });
});
