import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { routeAgentOutsideScope } from "@/lib/agent-detail-policy";
import { parseChatRoute } from "@/lib/chat-routes";

/**
 * A blank chat opened on /chat/<agent-id> belongs to the agent the URL names,
 * whatever the project scope holds. On the dev instance a script opened an
 * agent-test-1 chat with the project "Mai development testing" selected, which
 * does not list agent-test-1 (it lives in the Default project); the page's
 * selection fell back to a list position and the call started in main's chat.
 */
describe("the agent a chat URL names", () => {
  const main = { id: "main" };
  const coordinator = { id: "coordinator" };
  const testAgent = { id: "agent-test-1" };
  const roster = [main, coordinator, testAgent];

  it("wins over the project scope when the scope does not list it", () => {
    expect(routeAgentOutsideScope({ routeAgentId: "agent-test-1", scopedSelected: main, roster })).toBe(testAgent);
  });

  it("changes nothing when the scope already selected it, or when the URL names none", () => {
    expect(routeAgentOutsideScope({ routeAgentId: "main", scopedSelected: main, roster })).toBeUndefined();
    expect(routeAgentOutsideScope({ routeAgentId: null, scopedSelected: main, roster })).toBeUndefined();
  });

  it("does not invent an agent the roster does not have", () => {
    expect(routeAgentOutsideScope({ routeAgentId: "gone", scopedSelected: main, roster })).toBeUndefined();
  });

  it("is read from /chat/<agent-id>; /chat/agent/<agent-id> names no agent", () => {
    // The script's URL was the second form: two segments are neither a chat
    // session nor an agent, so it opens a blank chat for the current selection.
    expect(parseChatRoute("/chat/agent-test-1")).toEqual({ kind: "newChat", agentId: "agent-test-1" });
    expect(parseChatRoute("/chat/agent/agent-test-1")).toEqual({ kind: "newChat", agentId: null });
  });

  it("is what the chat page composes for", () => {
    const index = readFileSync("src/pages/Index.tsx", "utf8");
    expect(index).toContain("const selected = routeAgent ?? scopedSelected;");
    expect(index).toMatch(/routeAgentOutsideScope\(\{\s*routeAgentId: newChatAgentId,/);
    expect(index).toContain("const pickerIndex = routeAgent ? -1 : safeIndex;");
    expect(index).toContain("const effectiveAgentId = parseAgentIdFromKey(renderSessionKey ?? \"\") ?? selected?.id ?? \"none\";");
  });
});
