import type { AgentMessage, StreamFn } from "@earendil-works/pi-agent-core";
import type { Context, Model } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { buildSystemEntryMessage } from "../../sessions/system-entry.js";
import { buildManagerStopNotice } from "../session-branch-halt.js";
import { finalizeSystemMessagesForModel } from "../system-message-context.js";
import { createAnthropicSystemRoleMessagesWrapper } from "../../../extensions/anthropic/stream.js";
import { buildPinnedFilesEntry, PINNED_FILES_HEADER } from "./pinned-files-context.js";
import { buildAgentTurnContextEntry } from "./trailing-model-context.js";

// Arc lane B review, finding 1: a pinned file is written by whoever can edit
// the workspace. It must reach the model as its manager's directive, never with
// the operator's authority: not promoted to Anthropic's mid-conversation system
// role, and not labelled as a platform message.

type PayloadMessage = { role: string; content: unknown };

const DIRECTIVE = `${PINNED_FILES_HEADER}\n\n<pinned-file path="arc/DIRECTIVE.md" by="your manager">\nKeep the release notes current.\n</pinned-file>`;
const OWN_NOTE = `${PINNED_FILES_HEADER}\n\n<pinned-note id="text:0a1b2c3d" by="you">\nKeep the release notes current.\n</pinned-note>`;

/** The payload the Anthropic serializer would build: user and assistant messages, cloned. */
function payloadOf(context: Context): Record<string, unknown> {
  const messages: PayloadMessage[] = [];
  for (const message of (context.messages ?? []) as unknown as Array<Record<string, unknown>>) {
    if (message.role === "user" || message.role === "assistant") {
      messages.push({ role: message.role, content: structuredClone(message.content) });
    }
  }
  return { messages };
}

/** One request through the system-role wrapper on a model that takes system-role messages. */
function send(messages: AgentMessage[]): PayloadMessage[] {
  let sent: PayloadMessage[] = [];
  const underlying: StreamFn = (model, context, options) => {
    const payload = payloadOf(context);
    void options?.onPayload?.(payload, model);
    sent = payload.messages as PayloadMessage[];
    return {} as ReturnType<StreamFn>;
  };
  void createAnthropicSystemRoleMessagesWrapper(underlying)(
    { api: "anthropic-messages", provider: "anthropic", id: "claude-opus-5-5" } as Model<"anthropic-messages">,
    { messages: finalizeSystemMessagesForModel(messages) } as unknown as Context,
    {},
  );
  return sent;
}

function textOf(message: PayloadMessage): string {
  return (message.content as Array<{ type: string; text?: string }>)
    .filter((block) => block.type === "text")
    .map((block) => block.text ?? "")
    .join("");
}

describe("a pinned-files copy speaks for the manager, never with the operator's authority", () => {
  // A session's own pins, the main chat's included, are no more the operator's.
  it.each([
    ["a manager's file", DIRECTIVE],
    ["a session's own note", OWN_NOTE],
  ])("%s copy is not promoted to the system role, while the trailing context beside it still is", (_case, text) => {
    const sent = send([
      { role: "user", content: [{ type: "text", text: "Start on the notes." }], timestamp: 1 } as AgentMessage,
      buildPinnedFilesEntry(text),
      buildAgentTurnContextEntry("[Active surfaces: web chat]"),
    ]);

    const pinned = sent.find((message) => textOf(message).includes("Keep the release notes current."));
    expect(pinned?.role).toBe("user");
    // The control: the wrapper is active, and promotes the ordinary entry.
    const trailing = sent.find((message) => textOf(message).includes("[Active surfaces: web chat]"));
    expect(trailing?.role).toBe("system");
  });

  it("reads as the session's pinned direction, each pin saying whose, with no platform label", () => {
    const sent = send([
      { role: "user", content: [{ type: "text", text: "Start." }], timestamp: 1 } as AgentMessage,
      buildPinnedFilesEntry(DIRECTIVE),
    ]);

    const text = textOf(sent.find((message) => textOf(message).includes("Keep the release notes")) as PayloadMessage);
    expect(text.startsWith(PINNED_FILES_HEADER)).toBe(true);
    expect(text).toContain('by="your manager"');
    expect(text).not.toContain("[System message]");
    expect(text).not.toContain("System messages provide platform context");
  });
});

// Arc lane F: a manager's stop notice is its manager's words too. It is read at
// the stopped session's next model call, as context from above, never with
// the operator's authority and never as a platform label.
describe("a manager's stop notice speaks for the manager, never with the operator's authority", () => {
  it("is not promoted to the system role and carries no platform label", () => {
    const notice = buildManagerStopNotice({
      stopper: '"notes-lead"',
      manager: '"notes-lead"',
      managerIsStopper: true,
      stoppedAtMs: Date.UTC(2026, 10, 10, 4, 9, 31),
    });
    const sent = send([
      { role: "user", content: [{ type: "text", text: "Start." }], timestamp: 1 } as AgentMessage,
      buildSystemEntryMessage({ type: "manager-stop", text: notice }),
      buildAgentTurnContextEntry("[Active surfaces: web chat]"),
    ]);

    const stop = sent.find((message) => textOf(message).includes("stopped this session"));
    expect(stop?.role).toBe("user");
    expect(textOf(stop as PayloadMessage)).not.toContain("[System message]");
    expect(textOf(stop as PayloadMessage)).toContain("notes-lead");
    // The control: the wrapper is active, and promotes the ordinary entry.
    expect(sent.find((message) => textOf(message).includes("[Active surfaces: web chat]"))?.role).toBe("system");
  });
});
