import { describe, expect, it } from "vitest";
import { diffUnretainedRequest } from "../../easyclaw/src/agents/tools/config-diff.js";

/**
 * The retention check answers one question: did the file fail to keep what the
 * caller asked for? A symmetric diff cannot, because the writer adds things the
 * candidate never held -- schema defaults on a newly created object -- and
 * calling that a failed write makes a correct change look lost (#455).
 */
describe("diffUnretainedRequest", () => {
  it("ignores a field the writer added that nobody had before", () => {
    const before = { channels: { telegram: { accounts: {} } } };
    const expected = { channels: { telegram: { accounts: { bot: { enabled: true } } } } };
    const actual = {
      channels: { telegram: { accounts: { bot: { enabled: true, streaming: "partial" } } } },
    };

    expect(diffUnretainedRequest({ before, expected, actual }).changeCount).toBe(0);
  });

  it("reports a requested value the file did not keep", () => {
    const before = { gateway: { mode: "local" } };
    const expected = { gateway: { mode: "remote" } };
    const actual = { gateway: { mode: "local" } };

    const diff = diffUnretainedRequest({ before, expected, actual });
    expect(diff.changeCount).toBe(1);
    expect(diff.changes[0]?.path).toBe("gateway.mode");
  });

  it("reports a requested deletion the file kept", () => {
    // Present before, dropped by the caller, still on disk: reads as "added"
    // from expected's side, but it is a failed deletion, not decoration.
    const before = { commands: { ownerDisplay: "hash" } };
    const expected = { commands: {} };
    const actual = { commands: { ownerDisplay: "hash" } };

    const diff = diffUnretainedRequest({ before, expected, actual });
    expect(diff.changeCount).toBe(1);
    expect(diff.changes[0]?.path).toBe("commands.ownerDisplay");
  });

  it("reports a requested key missing from the file", () => {
    const before = {};
    const expected = { mcp: { servers: { ctx: { command: "uvx" } } } };
    const actual = {};

    expect(diffUnretainedRequest({ before, expected, actual }).changeCount).toBeGreaterThan(0);
  });

  it("is clean when the file matches the request exactly", () => {
    const before = { gateway: { mode: "local" } };
    const expected = { gateway: { mode: "local" }, logging: { level: "info" } };
    const actual = { gateway: { mode: "local" }, logging: { level: "info" } };

    expect(diffUnretainedRequest({ before, expected, actual }).changeCount).toBe(0);
  });
});
