import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { resolveChatAgent } from "@/lib/agent-detail-policy";
import { composerPlaceholder } from "@/lib/composer-placeholder";

/**
 * The placeholder names the agent the open chat talks to. On the dev instance a
 * chat with agent-test-1 read "Write to Coordinator...": the project-scoped
 * list did not hold agent-test-1, so the selection fell back to the list's
 * first entry, the Coordinator (#790).
 */
describe("composer placeholder", () => {
  const coordinator = { id: "coordinator", name: "Coordinator" };
  const testAgent = { id: "agent-test-1" };
  const roster = [coordinator, testAgent, { id: "passthrough" }];

  it("names the chat's own agent when the project selection holds another (#790)", () => {
    const agent = resolveChatAgent(roster, "agent-test-1", coordinator);
    expect(composerPlaceholder({ forge: false, flowEdit: false, agent })).toBe("Write to agent-test-1...");
  });

  it("keeps the other wordings", () => {
    const agent = resolveChatAgent(roster, "coordinator", coordinator);
    expect(composerPlaceholder({ forge: false, flowEdit: false, agent })).toBe("Write to Coordinator...");
    expect(composerPlaceholder({ forge: true, flowEdit: false, agent })).toBe("Write to the forge...");
    expect(composerPlaceholder({ forge: false, flowEdit: true, agent })).toBe("Edit this flow...");
    expect(composerPlaceholder({ forge: false, flowEdit: false, acpHarnessName: "Codex", agent })).toBe(
      "Message Codex...",
    );
    expect(
      composerPlaceholder({ forge: false, flowEdit: false, agent: resolveChatAgent(roster, "passthrough", coordinator) }),
    ).toBe("Write here...");
    expect(composerPlaceholder({ forge: false, flowEdit: false, agent: undefined })).toBe("Write to Agent...");
  });

  it("is what the chat page shows, fed the chat's own agent", () => {
    const index = readFileSync("src/pages/Index.tsx", "utf8");
    expect(index).toContain("placeholder={composerPlaceholder({");
    expect(index).toContain("agent: chatAgent,");
    expect(index).toContain("const chatAgent = resolveChatAgent(allAgents, effectiveAgentId, selected);");
    expect(index).not.toContain("`Write to ${name}...`");
  });
});
