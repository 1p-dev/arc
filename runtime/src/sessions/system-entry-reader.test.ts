import { describe, expect, it } from "vitest";
import { prepareSystemMessagesForModel } from "../agents/system-message-context.js";
import {
  isSystemEntryKeptInMemory,
  isTypedSystemEntry,
  readSystemEntryType,
  systemEntryLabel,
} from "./system-entry-reader.js";
import { buildSystemEntryMessage, type SystemEntryType } from "./system-entry.js";

describe("isTypedSystemEntry", () => {
  const stored = buildSystemEntryMessage({
    type: "sidekick-mode-changed",
    text: "Sidekick on Studio PC switched to Full access.",
  });

  it("recognises an entry as stored, as the gateway reader surfaces it, and as converted for the model", () => {
    // As stored: a user row carrying playerOneSystem.
    expect(isTypedSystemEntry(stored)).toBe(true);
    // As chat.history surfaces it: the meta under __playerOne.system, whatever else was dropped.
    expect(
      isTypedSystemEntry({
        role: "user",
        content: "[system] x",
        __playerOne: { seq: 3, kind: "system", system: { type: "mode-change" } },
      }),
    ).toBe(true);
    // As converted for the model, live or after a reload: playerOneSystem is gone,
    // the provenance says internal_system.
    const [converted] = prepareSystemMessagesForModel([stored]) as unknown as Array<Record<string, unknown>>;
    expect(converted.playerOneSystem).toBeUndefined();
    expect(isTypedSystemEntry(converted)).toBe(true);
  });

  it("recognises a type the catalogue no longer knows, and a platform row with no type", () => {
    expect(
      isTypedSystemEntry({ role: "user", content: "[system] old", playerOneSystem: { type: "retired-kind" } }),
    ).toBe(true);
    expect(
      isTypedSystemEntry({
        role: "user",
        content: "Continue.",
        provenance: { kind: "internal_system", sourceTool: "tools_load" },
      }),
    ).toBe(true);
  });

  it("leaves the conversation alone: the operator, an assistant reply, a teammate, and a flow's message", () => {
    expect(isTypedSystemEntry({ role: "user", content: "Hello" })).toBe(false);
    expect(isTypedSystemEntry({ role: "user", content: "Hi", provenance: { kind: "external_user" } })).toBe(false);
    expect(isTypedSystemEntry({ role: "assistant", content: "Hello back" })).toBe(false);
    expect(isTypedSystemEntry({ role: "user", content: "From bay", provenance: { kind: "inter_session" } })).toBe(
      false,
    );
    expect(
      isTypedSystemEntry({
        role: "user",
        content: "Daily summary",
        provenance: { kind: "internal_system", sourceChannel: "flow", flow: { name: "Daily", runId: "run-1" } },
      }),
    ).toBe(false);
    expect(isTypedSystemEntry(undefined)).toBe(false);
    expect(isTypedSystemEntry("text")).toBe(false);
  });
});

describe("systemEntryLabel", () => {
  it("names the type the way sessions_history does, and says System when there is none", () => {
    expect(readSystemEntryType(buildSystemEntryMessage({ type: "mode-change", text: "Speak back is on." }))).toBe(
      "mode-change",
    );
    expect(systemEntryLabel(buildSystemEntryMessage({ type: "mode-change", text: "Speak back is on." }))).toBe(
      "System:mode-change",
    );
    expect(systemEntryLabel({ role: "user", __playerOne: { system: { type: "abort" } } })).toBe("System:abort");
    expect(systemEntryLabel({ role: "user", provenance: { kind: "internal_system" } })).toBe("System");
  });
});

describe("isSystemEntryKeptInMemory", () => {
  it("keeps durable facts and leaves out the trailing context, a run's errors, and rows without a known type", () => {
    const keep = (type: SystemEntryType) => isSystemEntryKeptInMemory(buildSystemEntryMessage({ type, text: "x" }));
    expect(keep("sidekick-mode-changed")).toBe(true);
    expect(keep("mode-change")).toBe(true);
    expect(keep("job-completion")).toBe(true);
    expect(keep("agent-turn-context")).toBe(false);
    expect(keep("team-chat-guidance")).toBe(false);
    expect(keep("system-notice")).toBe(false);
    expect(keep("rate-limit")).toBe(false);
    expect(isSystemEntryKeptInMemory({ role: "user", playerOneSystem: { type: "retired-kind" } })).toBe(false);
    expect(isSystemEntryKeptInMemory({ role: "user", provenance: { kind: "internal_system" } })).toBe(false);
    expect(isSystemEntryKeptInMemory({ role: "user", content: "Hello" })).toBe(false);
  });
});
