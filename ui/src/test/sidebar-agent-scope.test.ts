import { describe, expect, it } from "vitest";
import { resolveSidebarAgentId } from "@/lib/sidebar-agent-scope";

describe("resolveSidebarAgentId", () => {
  const projectAgents = [{ id: "main" }, { id: "project-worker" }];

  it("keeps an agent that belongs to the selected project", () => {
    expect(resolveSidebarAgentId(projectAgents, "project-worker", true)).toBe("project-worker");
  });

  it("rejects an agent from another project", () => {
    expect(resolveSidebarAgentId(projectAgents, "other-project-worker", true)).toBeNull();
  });

  it("does not expose the fail-open agent list before membership is ready", () => {
    expect(resolveSidebarAgentId(projectAgents, "project-worker", false)).toBeNull();
  });
});
