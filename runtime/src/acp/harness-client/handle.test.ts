import { describe, expect, it } from "vitest";
import { ARC_RUNTIME_HANDLE_PREFIX, decodeHarnessHandle, encodeHarnessHandle } from "./handle.js";

const STATE = {
  name: "agent:claude:acp:11111111-2222-3333-4444-555555555555",
  agent: "claude",
  cwd: "/home/node/.1p/workspaces/claude",
  mode: "persistent" as const,
  backendSessionId: "sid-1",
  agentSessionId: "sid-1",
};

function acpxHandle(payload: unknown): string {
  return `acpx:v1:${Buffer.from(JSON.stringify(payload), "utf8").toString("base64url")}`;
}

describe("harness runtime handles", () => {
  it("reads back what it wrote", () => {
    const encoded = encodeHarnessHandle(STATE);
    expect(encoded.startsWith(ARC_RUNTIME_HANDLE_PREFIX)).toBe(true);
    expect(decodeHarnessHandle(encoded)).toEqual(STATE);
  });

  it("reads a handle the acpx backend persisted, so a chat started there resumes by its ACP session id", () => {
    expect(
      decodeHarnessHandle(
        acpxHandle({
          name: STATE.name,
          agent: "claude",
          cwd: STATE.cwd,
          mode: "persistent",
          acpxRecordId: "rec-1",
          backendSessionId: "sid-1",
          agentSessionId: "sid-1",
        }),
      ),
    ).toEqual(STATE);
  });

  it.each([
    ["no prefix", "agent:claude:acp:x"],
    ["an empty payload", "arc:v1:"],
    ["a payload that is not JSON", "arc:v1:@@@"],
    ["a payload that is an array", `arc:v1:${Buffer.from("[1]").toString("base64url")}`],
    ["a payload with no folder", acpxHandle({ name: "n", agent: "claude", mode: "persistent" })],
    ["a payload with an unknown mode", acpxHandle({ name: "n", agent: "claude", cwd: "/w", mode: "forever" })],
  ])("reads %s as no handle", (_label, value) => {
    expect(decodeHarnessHandle(value)).toBeUndefined();
  });
});
