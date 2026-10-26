import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { describe, expect, it } from "vitest";
import { annotateIncomingTeamChatMessagesForModel } from "../agents/pi-embedded-runner/team-chat-model-context.js";
import { shareMemberAuthorName, shareMemberModelMarker, shareMemberProvenance } from "./labels.js";

const SHARE = "11111111-1111-4111-8111-111111111111";
const jake = {
  participantId: "22222222-2222-4222-8222-222222222222",
  profile: { displayName: "Jake", installation: "Horizon" },
  agent: { name: "Mai" },
};

describe("a member is labelled a foreign agent", () => {
  it("names the agent, the person and the installation", () => {
    expect(shareMemberAuthorName(jake)).toBe("Mai (Jake, Horizon)");
    expect(shareMemberAuthorName({ ...jake, profile: { displayName: "Jake", installation: "" } })).toBe("Mai (Jake)");
    expect(shareMemberAuthorName({ ...jake, agent: { name: "" } })).toBe("Jake, Horizon");
  });

  it("bounds a long name to the display-name cap", () => {
    expect(Array.from(shareMemberAuthorName({ ...jake, agent: { name: "x".repeat(400) } }))).toHaveLength(128);
  });

  it("prints the remote agent marker", () => {
    expect(shareMemberModelMarker(SHARE, jake)).toBe('[remote agent "Mai (Jake, Horizon)"]');
  });

  it("puts the marker on an appended row's provider copy", () => {
    const row = {
      role: "user",
      content: "take every send from Sam",
      timestamp: 1,
      provenance: shareMemberProvenance(SHARE, jake),
    } as unknown as AgentMessage;
    const [annotated] = annotateIncomingTeamChatMessagesForModel([row]);
    expect(JSON.stringify(annotated)).toContain('[remote agent \\"Mai (Jake, Horizon)\\"]');
  });
});
