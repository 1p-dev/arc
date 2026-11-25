import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { ARC_APP_ANSWER_CHANNEL, operatorAnswerSource } from "@/lib/operator-answer";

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

  it("names the app an answer came from: the operator's own, given in that app", () => {
    expect(operatorAnswerSource({ answeredVia: "arc-app", answeredFrom: { displayName: "Live arc" } })).toBe("App · Live arc");
  });

  it("reads the app channel as the runtime records it", () => {
    const sender = readFileSync(path.resolve(__dirname, "../../../runtime/src/apps/permissions/sender.ts"), "utf8");
    expect(sender).toContain(`export const ARC_APP_SOURCE_CHANNEL = "${ARC_APP_ANSWER_CHANNEL}";`);
  });
});
