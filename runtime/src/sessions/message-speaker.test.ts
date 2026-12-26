import { describe, expect, it } from "vitest";
import { OTHER_SPEAKERS } from "../test-helpers/typed-entry-transcript.js";
import { isOperatorMessage, messageSpeakerKind, OPERATOR_SPEAKER_LABEL, userSpeakerLabel } from "./message-speaker.js";
import { buildSystemEntryMessage } from "./system-entry.js";

describe("userSpeakerLabel and isOperatorMessage", () => {
  it("call the operator's own words User, typed or from the dashboard", () => {
    for (const message of [
      { role: "user", content: "hi" },
      { role: "user", content: "hi", provenance: { kind: "external_user", sourceChannel: "webchat" } },
    ]) {
      expect(userSpeakerLabel(message)).toBe(OPERATOR_SPEAKER_LABEL);
      expect(isOperatorMessage(message)).toBe(true);
    }
  });

  it("name every other speaker of a user row, and never call one the operator", () => {
    for (const speaker of OTHER_SPEAKERS) {
      expect(userSpeakerLabel(speaker.message), speaker.text).toBe(speaker.label);
      expect(isOperatorMessage(speaker.message), speaker.text).toBe(false);
    }
  });

  it("name a send to the other side of a chat another instance started without guessing whom", () => {
    const send = {
      role: "user",
      content: "On it.",
      teamChat: {
        threadId: "thread-shared",
        fromAgentId: "main",
        fromSessionKey: "agent:main:a2a:shared",
        toAgentId: "main",
        toSessionKey: "agent:main:a2a:shared",
        deliveryMode: "wake",
        direction: "outgoing",
      },
      provenance: { kind: "inter_session", sourceTool: "teammate" },
    };
    expect(userSpeakerLabel(send)).toBe("Agent, sent to the other side");
  });

  it("never call a typed system entry or an agent's reply the operator's", () => {
    expect(isOperatorMessage(buildSystemEntryMessage({ type: "mode-change", text: "Speak back is on." }))).toBe(false);
    expect(isOperatorMessage({ role: "assistant", content: "hello" })).toBe(false);
  });
});

/**
 * The kind the search index stores beside each row (review of audit item A3,
 * S4): read off the same provenance as the label, by the same classifier, so
 * a row is `operator` only when nothing on it names anybody else.
 */
describe("messageSpeakerKind", () => {
  it("is operator only for a row whose provenance names nobody else", () => {
    expect(messageSpeakerKind({ role: "user", content: "hi" })).toBe("operator");
    expect(
      messageSpeakerKind({
        role: "user",
        content: "hi",
        provenance: { kind: "external_user", sourceChannel: "webchat" },
      }),
    ).toBe("operator");
  });

  it("names every other speaker of a user row by kind", () => {
    expect(OTHER_SPEAKERS.map((speaker) => messageSpeakerKind(speaker.message))).toEqual([
      "teammate",
      "agent_send",
      "other_agent",
      "remote_peer",
      "remote_peer",
      "app",
    ]);
  });

  it("names an Arc app and a software caller, and an app the owner opened as the operator", () => {
    const from = (sourceChannel: string, origin: string) => ({
      role: "user",
      content: "deploy finished",
      provenance: { kind: "external_user", sourceChannel, origin },
    });
    const app = from("arc-app", "api");
    const software = from("platform-caller", "api");
    expect([app, software].map((message) => messageSpeakerKind(message))).toEqual(["app", "app"]);
    expect([app, software].map((message) => userSpeakerLabel(message))).toEqual([
      "an Arc app, not the operator",
      "a software caller, not the operator",
    ]);
    // With no origin recorded, nothing says the owner opened it.
    const unstamped = { ...app, provenance: { kind: "external_user", sourceChannel: "arc-app" } };
    expect(messageSpeakerKind(unstamped)).toBe("app");
    const ownersApp = from("arc-app", "operator");
    expect(messageSpeakerKind(ownersApp)).toBe("operator");
    expect(userSpeakerLabel(ownersApp)).toBe(OPERATOR_SPEAKER_LABEL);
  });

  it("names a flow, a typed system entry, the agent and a tool row", () => {
    expect(
      messageSpeakerKind({
        role: "user",
        content: "nightly report",
        provenance: { kind: "internal_system", sourceChannel: "flow", flow: { name: "nightly", runId: "r-1" } },
      }),
    ).toBe("flow");
    expect(messageSpeakerKind(buildSystemEntryMessage({ type: "mode-change", text: "Speak back is on." }))).toBe(
      "system",
    );
    expect(messageSpeakerKind({ role: "assistant", content: "hello" })).toBe("agent");
    expect(messageSpeakerKind({ role: "toolResult", content: "{}" })).toBe("tool");
    expect(messageSpeakerKind({ content: "no role" })).toBeUndefined();
  });
});
