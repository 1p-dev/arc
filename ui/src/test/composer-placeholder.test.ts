import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { harnessChatAddressee } from "@/lib/acp-harness";
import { resolveChatAgent } from "@/lib/agent-detail-policy";
import { composerPlaceholder } from "@/lib/composer-placeholder";
import { rememberHarnessAgents, type AgentHarness } from "@/lib/harness-agents";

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
    expect(composerPlaceholder({ forge: false, flowEdit: false, harnessChatName: "Codex", agent })).toBe(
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

// Lane I gap 1 (21 Nov 2026): a harness agent's chat had no agent chip and read "Message Claude Code...".
describe("who a harness chat's composer speaks to", () => {
  const harness: AgentHarness = {
    id: "claude",
    displayName: "Claude Code",
    seeded: false,
    machine: null,
    mayChange: "folder",
    reach: "folder",
    readOnly: false,
    model: null,
    models: [],
    mcpServers: [],
  };

  afterEach(() => {
    rememberHarnessAgents([]);
  });

  it("is the harness agent itself, by its own name and chip, with no harness badge", () => {
    rememberHarnessAgents([{ id: "robin", harness }]);
    expect(harnessChatAddressee("agent:robin:acp:4f1c", { id: "robin", name: "Robin" })).toEqual({ name: "Robin" });
    expect(
      composerPlaceholder({ forge: false, flowEdit: false, harnessChatName: "Robin", agent: { id: "robin" } }),
    ).toBe("Message Robin...");
  });

  it("is the ordinary agent itself, with its own name and chip, in an :acp: chat", () => {
    rememberHarnessAgents([{ id: "scout" }]);
    expect(harnessChatAddressee("agent:scout:acp:4f1c", { id: "scout", name: "Scout" })).toEqual({ name: "Scout" });
    expect(
      composerPlaceholder({ forge: false, flowEdit: false, harnessChatName: "Scout", agent: { id: "scout", name: "Scout" } }),
    ).toBe("Message Scout...");
    // Still resolves to the agent even before the roster cache is primed when chatAgent matches the key.
    rememberHarnessAgents([]);
    expect(harnessChatAddressee("agent:scout:acp:4f1c", { id: "scout", name: "Scout" })).toEqual({ name: "Scout" });
  });

  it("is the harness, by its mark and name, for a chat of no roster agent", () => {
    rememberHarnessAgents([{ id: "main" }]);
    expect(harnessChatAddressee("agent:codex:acp:4f1c", undefined)).toEqual({
      name: "Codex",
      badge: { id: "codex", name: "Codex" },
    });
    // When chatAgent fell back to the selected agent rather than matching the key, keep the harness badge.
    expect(harnessChatAddressee("agent:codex:acp:4f1c", { id: "main", name: "Main" })).toEqual({
      name: "Codex",
      badge: { id: "codex", name: "Codex" },
    });
  });

  it("is nothing for a chat that runs on no harness", () => {
    expect(harnessChatAddressee("agent:robin:aa:4f1c", { id: "robin" })).toBeNull();
  });
});
