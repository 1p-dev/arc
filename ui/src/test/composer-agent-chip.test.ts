import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { composerAgentChip, resolveChatAgent } from "@/lib/agent-detail-policy";

/**
 * The composer's agent chip names the agent the open chat talks to. Its list is
 * the project-scoped selection, and a chat whose agent is not in that list fell
 * back to a list position, usually the Coordinator (#826; the placeholder had
 * the same cause in #790, the voice controls in #747).
 */
describe("composer agent chip", () => {
  const coordinator = { id: "coordinator", name: "Coordinator" };
  const main = { id: "main", name: "Main" };
  const testAgent = { id: "agent-test-1" };
  const roster = [coordinator, main, testAgent];
  const scoped = [coordinator, main];

  it("shows the chat's own agent when the project selection holds another (#826)", () => {
    const chatAgent = resolveChatAgent(roster, "agent-test-1", scoped[0]);
    expect(composerAgentChip({ scoped, selectedIndex: 0, chatAgent })).toEqual({
      shown: testAgent,
      currentId: "agent-test-1",
    });
  });

  it("marks the chat's agent as current by id, not by the selection's position", () => {
    const chatAgent = resolveChatAgent(roster, "main", scoped[0]);
    expect(composerAgentChip({ scoped, selectedIndex: 0, chatAgent }).currentId).toBe("main");
  });

  it("shows the selection when there is no chat agent, as a blank chat's picker does", () => {
    expect(composerAgentChip({ scoped, selectedIndex: 1, chatAgent: undefined })).toEqual({
      shown: main,
      currentId: "main",
    });
  });

  it("is what the chat page's chip shows, fed the chat's own agent", () => {
    const index = readFileSync("src/pages/Index.tsx", "utf8");
    expect(index).toContain("composerAgentChip({ scoped: agents, selectedIndex, chatAgent })");
    expect(index).toContain("const isSelected = agent.id === currentId;");
    expect(index).toMatch(/<AgentSelector agents=\{agents\} selectedIndex=\{pickerIndex\} chatAgent=\{chatAgent\}/);
    expect(index).not.toContain("const selected = agents[selectedIndex];");
  });
});
