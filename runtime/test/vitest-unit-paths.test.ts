import { describe, expect, it } from "vitest";
import { isUnitConfigTestFile } from "../vitest.unit-paths.mjs";

describe("isUnitConfigTestFile", () => {
  it("accepts unit-config src, test, and whitelisted ui tests", () => {
    expect(isUnitConfigTestFile("src/infra/git-commit.test.ts")).toBe(true);
    expect(isUnitConfigTestFile("test/format-error.test.ts")).toBe(true);
    expect(isUnitConfigTestFile("ui/src/ui/views/chat.test.ts")).toBe(true);
    expect(isUnitConfigTestFile("src/agents/providers/model-declined-by-accounts.test.ts")).toBe(true);
  });

  it("rejects files excluded from the unit config", () => {
    expect(isUnitConfigTestFile("extensions/imessage/src/monitor.shutdown.unhandled-rejection.test.ts")).toBe(false);
    expect(isUnitConfigTestFile("src/agents/pi-embedded-runner.test.ts")).toBe(false);
    expect(isUnitConfigTestFile("src/agents/whole-flow/whole-flow.test.ts")).toBe(false);
    expect(isUnitConfigTestFile("src/agents/providers/outbound-transport.test.ts")).toBe(false);
    expect(isUnitConfigTestFile("src/agents/providers/sub/example.test.ts")).toBe(false);
    expect(isUnitConfigTestFile("src/commands/onboard.test.ts")).toBe(false);
    expect(isUnitConfigTestFile("ui/src/ui/views/other.test.ts")).toBe(false);
    expect(isUnitConfigTestFile("src/infra/git-commit.live.test.ts")).toBe(false);
    expect(isUnitConfigTestFile("src/infra/git-commit.e2e.test.ts")).toBe(false);
  });
});
