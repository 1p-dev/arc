import { describe, expect, it } from "vitest";

import { operatorAnswerSource } from "@/lib/operator-answer";

/**
 * Where an answer came from, as the Alerts history shows it. A coding harness
 * answers on the operator's behalf through `/mcp`, and the runtime records it
 * as `via: "mcp"` with the harness's name, so the operator can tell those
 * answers from their own.
 */
describe("who answered a request", () => {
  it("names the harness that answered", () => {
    expect(
      operatorAnswerSource({
        answeredVia: "mcp",
        answeredFrom: { displayName: "Claude Code (laptop)" },
      }),
    ).toBe("MCP · Claude Code (laptop)");
  });

  it("keeps the channel alone when nobody was named, and a dash when unanswered", () => {
    expect(operatorAnswerSource({ answeredVia: "in-app" })).toBe("in-app");
    expect(operatorAnswerSource({ answeredVia: "telegram", answeredFrom: {} })).toBe("telegram");
    expect(operatorAnswerSource({})).toBe("—");
  });
});
