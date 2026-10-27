import { beforeEach, describe, expect, it, vi } from "vitest";
import { nameAgentsForTests, useAgentCardStoreForTests } from "../../../test/helpers/agent-cards.js";

// The operator reads these sentences in the notification bell, where there is
// no "current project": the project has to be named by its own name.
vi.mock("../../projects/store.js", () => ({
  getProject: (projectId: string) => (projectId === "project-voice" ? { id: projectId, name: "Voice line" } : null),
}));

const { accessRequestQuestion, useRequestQuestion } = await import("./oc-vault-tool.prompts.js");

const context = {
  agentId: "ze-coach",
  projectId: "project-voice",
  config: { agents: { list: [{ id: "ze-coach" }] } },
} as never;

const item = { title: "Managed voice key" } as never;

useAgentCardStoreForTests();
// The agent by its contact card's name.
beforeEach(() => nameAgentsForTests({ "ze-coach": "Ze" }));

describe("vault request notifications (#753)", () => {
  it("names the project a use request is for, not 'the current project'", () => {
    const question = useRequestQuestion({
      context,
      requesterAgentId: "ze-coach",
      projectId: "project-voice",
      item,
      itemId: "item-1",
      purpose: "transcribe the support line",
      requestId: "req-1",
    });
    expect(question).not.toContain("the current project");
    expect(question).toMatch(
      /^Ze is asking to use “Managed voice key” in “Voice line” for transcribe the support line\. Please approve or deny this request in Player One: /u,
    );
  });

  it("names the project of an access request even when it is the requester's own, and states the reason", () => {
    const question = accessRequestQuestion({
      context,
      requesterAgentId: "ze-coach",
      item,
      itemId: "item-1",
      target: { principalType: "agent", principalId: "ze-coach", projectId: "project-voice" },
      effect: "allow",
      actions: ["discover", "use"],
      reason: "answer calls on the support line",
      requestId: "req-2",
    });
    expect(question).not.toContain("the current project");
    expect(question).toMatch(
      /^Ze is asking to let Ze in “Voice line” use “Managed voice key” for answer calls on the support line\. /u,
    );
  });

  it("falls back to the project id when the project has no record, and says nothing about a project it was not given", () => {
    const unknown = useRequestQuestion({
      context,
      requesterAgentId: "ze-coach",
      projectId: "project-gone",
      item,
      itemId: "item-1",
      requestId: "req-3",
    });
    expect(unknown).toContain("in project project-gone.");
    const none = useRequestQuestion({
      context,
      requesterAgentId: "ze-coach",
      item,
      itemId: "item-1",
      requestId: "req-4",
    });
    expect(none).toMatch(/^Ze is asking to use “Managed voice key”\. Please approve/u);
  });
});
