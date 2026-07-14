import { describe, expect, it, vi } from "vitest";

import { listAgentSkills } from "@/monitors/hooks";

describe("listAgentSkills", () => {
  it("sends the selected project when resolving an agent's effective skills", async () => {
    const gateway = {
      request: vi.fn().mockResolvedValue({
        ok: true,
        payload: { skills: [{ name: "project-guide", projectId: "project-a" }] },
      }),
    };

    const skills = await listAgentSkills(
      gateway as never,
      "writer",
      "project-a",
    );

    expect(gateway.request).toHaveBeenCalledWith("skills.status", {
      agentId: "writer",
      projectId: "project-a",
    });
    expect(skills[0]).toMatchObject({
      name: "project-guide",
      projectId: "project-a",
    });
  });

  it("omits projectId when projects are unavailable", async () => {
    const gateway = {
      request: vi.fn().mockResolvedValue({ ok: true, payload: { skills: [] } }),
    };

    await listAgentSkills(gateway as never, "writer");

    expect(gateway.request).toHaveBeenCalledWith("skills.status", {
      agentId: "writer",
    });
  });
});
