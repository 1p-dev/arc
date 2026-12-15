import { describe, expect, it } from "vitest";
import { decodeHarnessHandle, encodeHarnessHandle } from "./handle.js";

/**
 * A session handle on a paired computer keeps the sign-in home its CLI runs in (T-1215), so a resumed session starts in
 * the same home. A home that is no folder name drops the computer, rather than running in the account's own home.
 */

const STATE = {
  name: "agent:agy-pc:acp:11111111-2222-3333-4444-555555555555",
  agent: "antigravity",
  cwd: "/home/user/agents/agy-pc",
  mode: "persistent" as const,
  backendSessionId: "sid-1",
};
const COMPUTER = { name: "workstation1", nodeId: "node-7", reach: "folder" as const };

function arcHandle(payload: unknown): string {
  return `arc:v1:${Buffer.from(JSON.stringify(payload), "utf8").toString("base64url")}`;
}

describe("sign-in homes in harness runtime handles", () => {
  it("keeps the computer's home through an encode and a decode", () => {
    const state = { ...STATE, computer: { ...COMPUTER, home: "agy2-home" } };
    expect(decodeHarnessHandle(encodeHarnessHandle(state))).toEqual(state);
  });

  it("decodes a handle with no home as before", () => {
    const state = { ...STATE, computer: COMPUTER };
    const decoded = decodeHarnessHandle(encodeHarnessHandle(state));
    expect(decoded).toEqual(state);
    expect(decoded?.computer).not.toHaveProperty("home");
  });

  it("drops the computer of a handle whose home is not a folder name", () => {
    for (const home of ["../x", ".gemini", "a/b", "", 7, null]) {
      const decoded = decodeHarnessHandle(arcHandle({ ...STATE, computer: { ...COMPUTER, home } }));
      expect(decoded).toEqual(STATE);
      expect(decoded).not.toHaveProperty("computer");
    }
  });

  it("reads no handle at all when a bad home leaves it with neither a folder nor a computer", () => {
    expect(
      decodeHarnessHandle(arcHandle({ ...STATE, cwd: "", computer: { ...COMPUTER, home: "../x" } })),
    ).toBeUndefined();
  });
});
