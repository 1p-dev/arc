/**
 * The one test of whether a session is a coding harness's (`isHarnessSessionRow`). A-1125-15: the session-end notices
 * and the harness permissions each had their own copy; both now ask this.
 */
import { describe, expect, it } from "vitest";
import { isHarnessSessionRow } from "./session-meta.js";

const ACP_META = { agent: "claude", backend: "acpx", mode: "persistent", state: "running" };

describe("is this session a coding harness's", () => {
  it("is, by an ACP key, whatever its row says", () => {
    expect(isHarnessSessionRow("agent:claude:acp:abc", undefined)).toBe(true);
    expect(isHarnessSessionRow("agent:claude:acp:abc", {})).toBe(true);
  });

  it("is, by a row with ACP meta, whatever its key", () => {
    expect(isHarnessSessionRow("agent:main:subagent:abc", { acp: ACP_META })).toBe(true);
  });

  it("is not, for an ordinary key with no ACP meta or no row", () => {
    expect(isHarnessSessionRow("agent:main:main", {})).toBe(false);
    expect(isHarnessSessionRow("agent:main:main", undefined)).toBe(false);
    expect(isHarnessSessionRow("agent:main:main", null)).toBe(false);
  });
});
