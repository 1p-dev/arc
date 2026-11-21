import { describe, expect, it } from "vitest";
import { MCP_BUDGET } from "./budget.js";

/**
 * Every number `/mcp` enforces, pinned. A change here is a decision about
 * what one harness may cost the instance (private-repo/1p/plans/easy-mcp/PLAN.md, "Load
 * and overhead"), so it has to be made in this file on purpose.
 */
describe("the /mcp budget", () => {
  it("holds exactly these numbers", () => {
    expect(MCP_BUDGET).toEqual({
      maxBodyBytes: 1_048_576,
      failedAuthPerAddress: 10,
      failedAuthWindowMs: 60_000,
      failedAuthLockoutMs: 60_000,
      requestsPerKey: 120,
      requestWindowMs: 60_000,
      toolCallsPerKey: {
        chat_start: 20,
        chat_send: 20,
        notify_operator: 10,
        memory_search: 30,
        manager_respond: 10,
        teammate_send: 20,
        context_search: 30,
        teammate: 20,
        operator_notify: 10,
        oc_vault: 20,
        mcp_servers: 10,
      },
      managerRespondPerStarter: 20,
      chatsListRows: 50,
      chatReadRows: 100,
      chatReadMaxBytes: 65_536,
      decisionsListRows: 50,
      inboxRows: 50,
      inboxMaxBytes: 65_536,
      textChars: 4_000,
    });
  });

  it("caps every spending tool tighter than the key's whole request budget", () => {
    for (const [tool, cap] of Object.entries(MCP_BUDGET.toolCallsPerKey)) {
      expect(cap, tool).toBeGreaterThan(0);
      expect(cap, tool).toBeLessThan(MCP_BUDGET.requestsPerKey);
    }
  });
});
