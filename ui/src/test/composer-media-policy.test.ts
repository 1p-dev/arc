import { describe, expect, it } from "vitest";
import {
  agentSupportsComposerAttachments,
  agentSupportsSpokenReplies,
  agentSupportsVoiceMessages,
  composerControlsForAgent,
  resolveChatAgent,
} from "@/lib/agent-detail-policy";

/**
 * What the composer offers depends on what each control needs from the agent.
 * A voice note needs nothing: the gateway transcribes it before the turn. Speak
 * Back and calls need the agent's own `audio_say` or call path. Attachments need
 * a tool that can open a file, or a way to travel to the agent.
 */
describe("composer media policy", () => {
  it("offers a sandboxed agent the microphone and withholds Speak Back and calls (#747)", () => {
    // The transcript reaches a sandboxed agent as plain text, so it needs no
    // tool for a voice note; it cannot speak, which is what the other two need.
    expect(composerControlsForAgent({ id: "support", sandbox: true })).toEqual({
      attachments: false,
      voiceMessage: true,
      speakBack: false,
      voiceCall: false,
    });
  });

  it("keeps the microphone from passthrough and from an agent on another installation", () => {
    // Neither path can deliver one today: the append that carries a voice note
    // refuses passthrough, and an imported agent has no workspace here for the
    // recording and its send path forwards text without transcribing.
    expect(agentSupportsVoiceMessages({ id: "passthrough" })).toBe(false);
    expect(agentSupportsVoiceMessages({ id: "acme-researcher", executionKind: "a2a" })).toBe(false);
    expect(agentSupportsVoiceMessages({ id: "main", executionKind: "embedded" })).toBe(true);
  });

  it("withholds Speak Back and calls from every kind that cannot speak", () => {
    expect(agentSupportsSpokenReplies({ id: "passthrough" })).toBe(false);
    expect(agentSupportsSpokenReplies({ id: "support", sandbox: true })).toBe(false);
    expect(agentSupportsSpokenReplies({ id: "acme-researcher", executionKind: "a2a" })).toBe(false);
    expect(agentSupportsSpokenReplies({ id: "main", executionKind: "embedded" })).toBe(true);
  });

  it("offers an agent on another installation attachments, and not the two kinds with no tool to open a file", () => {
    // A FILE travels to a remote agent: the gateway offers it to the other
    // instance and it arrives in an inbox folder there.
    expect(agentSupportsComposerAttachments({ id: "acme-researcher", executionKind: "a2a" })).toBe(true);
    expect(agentSupportsComposerAttachments({ id: "passthrough" })).toBe(false);
    expect(agentSupportsComposerAttachments({ id: "support", sandbox: true })).toBe(false);
    expect(agentSupportsComposerAttachments({ id: "main" })).toBe(true);
  });

  it("leaves an ordinary agent every control", () => {
    expect(composerControlsForAgent({ id: "main", sandbox: false })).toEqual({
      attachments: true,
      voiceMessage: true,
      speakBack: true,
      voiceCall: true,
    });
  });

  it("assumes support when there is no agent yet", () => {
    // The landing renders before the agent list resolves; hiding the controls
    // on the way through would flash them out and back in.
    for (const agent of [null, undefined]) {
      expect(composerControlsForAgent(agent)).toEqual({
        attachments: true,
        voiceMessage: true,
        speakBack: true,
        voiceCall: true,
      });
    }
  });
});

/**
 * The controls follow the agent the chat talks to, which its session key names,
 * looked up in the WHOLE roster. The project-scoped list the page selects from
 * can hold a different agent, and the scope is stored per browser: that is how
 * one browser showed an agent's controls and another hid them (#747).
 */
describe("the chat's own agent", () => {
  const roster = [
    { id: "main" },
    { id: "ze-coach", sandbox: true },
  ];

  it("decides for the chat's agent even when the project list's selection is another", () => {
    const projectSelection = roster[0];
    const chatAgent = resolveChatAgent(roster, "ze-coach", projectSelection);
    expect(chatAgent).toBe(roster[1]);
    expect(composerControlsForAgent(chatAgent)).toMatchObject({ speakBack: false, voiceCall: false });
  });

  it("falls back to the selection only when the roster does not hold the chat's agent", () => {
    // Before the roster arrives, and for a chat whose agent was removed.
    expect(resolveChatAgent([], "ze-coach", roster[0])).toBe(roster[0]);
    expect(resolveChatAgent(roster, "gone", roster[0])).toBe(roster[0]);
    expect(resolveChatAgent(roster, undefined, undefined)).toBeUndefined();
  });
});
