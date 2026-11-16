import { describe, expect, it } from "vitest";
import { teammateNextStepLines } from "../../runtime/src/agents/tools/jobs/job-run.js";

// `job_run` ends by telling its caller which `teammate` call to make. A new
// run starts its coordinator chat; a reused or re-opened run sends to the chat
// it already has. `teammate` takes `agentId`, `title` and `description` on
// `start` only, so naming them for a send costs the caller a refused call
// (seen on mai, 2026-11-11).

const KEY = "agent:coordinator:subagent:job-j1-r1";

describe("job_run's next step names only what that teammate action takes", () => {
  it("a start names the agent, the chat's title and its description", () => {
    const text = teammateNextStepLines("start", "coordinator", KEY).join("\n");
    expect(text).toContain('action: "start"');
    expect(text).toContain('agentId: "coordinator"');
    expect(text).toContain(`sessionKey: "${KEY}"`);
    expect(text).toContain("message:");
    expect(text).toContain("title:");
    expect(text).toContain("description:");
  });

  it("a send names the session and the message, and no agent, title or description", () => {
    const text = teammateNextStepLines("send", "coordinator", KEY).join("\n");
    expect(text).toContain('action: "send"');
    expect(text).toContain(`sessionKey: "${KEY}"`);
    expect(text).toContain("message:");
    expect(text).not.toContain("agentId");
    expect(text).not.toContain("title");
    expect(text).not.toContain("description");
  });
});
