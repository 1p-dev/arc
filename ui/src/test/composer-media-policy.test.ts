import { describe, expect, it } from "vitest";
import { agentSupportsComposerMedia } from "@/lib/agent-detail-policy";

/**
 * The composer's attachment, voice-message, speak-back and call controls all
 * produce something only a tool call can answer. Three kinds of agent have no
 * tool to answer with, and offering the controls there produces a message that
 * goes nowhere.
 */
describe("composer media policy", () => {
  it("withholds the media controls from passthrough", () => {
    // A bare relay to the model: no tools at all.
    expect(agentSupportsComposerMedia({ id: "passthrough" })).toBe(false);
  });

  it("withholds them from a sandboxed agent whatever its id", () => {
    // Locked to the tools its sandbox block allows, which never include these.
    expect(agentSupportsComposerMedia({ id: "support", sandbox: true })).toBe(false);
  });

  it("withholds them from an agent on another installation", () => {
    // It has nothing of this installation's: it cannot open a file here, hear a
    // recording or speak, and its chat carries words only.
    expect(agentSupportsComposerMedia({ id: "acme-researcher", executionKind: "a2a" })).toBe(false);
    // Control: a described LOCAL agent keeps them.
    expect(agentSupportsComposerMedia({ id: "main", executionKind: "embedded" })).toBe(true);
  });

  it("leaves an ordinary agent alone", () => {
    expect(agentSupportsComposerMedia({ id: "main" })).toBe(true);
    expect(agentSupportsComposerMedia({ id: "main", sandbox: false })).toBe(true);
  });

  it("assumes support when there is no agent yet", () => {
    // The landing renders before the agent list resolves; hiding the controls
    // on the way through would flash them out and back in.
    expect(agentSupportsComposerMedia(null)).toBe(true);
    expect(agentSupportsComposerMedia(undefined)).toBe(true);
  });
});
