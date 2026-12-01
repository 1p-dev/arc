import { describe, expect, it, vi } from "vitest";
import { heldHarnessTurnAudience, tellOfHeldHarnessTurn } from "./harness-held-notice.js";
import { arcMcpMissingMessage } from "./runtime/arc-mcp-missing.js";
import { resumeHeldMessage } from "./runtime/resume-held.js";

const HARNESS = "agent:arc-coder:acp:09c5c458";
const LEAD = "agent:main:aa:lead";
const PEER = "agent:main:aa:peer";
const HELD = resumeHeldMessage("host.example.com-wsl is not connected now");
const fromPeer = { kind: "inter_session" as const, sourceSessionKey: PEER, sourceTool: "teammate" };

/** 25 Nov 2026, Frank: a harness that cannot resume its own session fails "and lets you know". */
describe("who hears that a harness turn failed held", () => {
  it("is the message's sender and the harness's lead, each once, never the harness itself", () => {
    const base = { sessionKey: HARNESS, runId: "r1", entry: { spawnedBy: LEAD } as never, message: HELD };
    expect(heldHarnessTurnAudience({ ...base, inputProvenance: fromPeer })).toEqual([PEER, LEAD]);
    expect(heldHarnessTurnAudience({ ...base, inputProvenance: { ...fromPeer, sourceSessionKey: LEAD } })).toEqual([
      LEAD,
    ]);
    expect(heldHarnessTurnAudience({ ...base, entry: undefined, inputProvenance: fromPeer })).toEqual([PEER]);
  });

  it("is nobody for any other failure, or for a restart's resume, whose relay tells the lead", () => {
    const base = { sessionKey: HARNESS, runId: "r1", entry: { spawnedBy: LEAD } as never, inputProvenance: fromPeer };
    expect(heldHarnessTurnAudience({ ...base, message: "claude is not authenticated" })).toEqual([]);
    expect(heldHarnessTurnAudience({ ...base, message: HELD, systemEntryTypes: ["gateway-restart"] })).toEqual([]);
  });

  it("also notifies sender and lead when Player One's MCP did not attach, except on spawn or restart relay", () => {
    const missing = arcMcpMissingMessage({ harnessDisplayName: "Antigravity CLI", computerName: "host.example.com-wsl" });
    const base = { sessionKey: HARNESS, runId: "r1", entry: { spawnedBy: LEAD } as never, message: missing };
    expect(heldHarnessTurnAudience({ ...base, inputProvenance: fromPeer })).toEqual([PEER, LEAD]);
    expect(
      heldHarnessTurnAudience({
        ...base,
        inputProvenance: { kind: "inter_session", sourceSessionKey: LEAD, sourceTool: "sessions_spawn" },
      }),
    ).toEqual([]);
    expect(
      heldHarnessTurnAudience({ ...base, inputProvenance: fromPeer, systemEntryTypes: ["gateway-restart"] }),
    ).toEqual([]);
  });

  it("tells each with a notice naming the harness and why it is held, keyed to the run", async () => {
    const deliver = vi.fn(async () => ({ deliveryId: "d", status: "queued" as const }));
    const told = await tellOfHeldHarnessTurn(
      {
        sessionKey: HARNESS,
        runId: "r1",
        entry: { spawnedBy: LEAD, label: "footers" } as never,
        inputProvenance: fromPeer,
        message: HELD,
      },
      { deliver },
    );
    expect(told).toBe(2);
    expect(deliver).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: PEER,
        idempotencyKey: `harness-held:r1:${PEER}`,
        input: expect.objectContaining({
          kind: "system",
          type: "acp-progress",
          text: expect.stringContaining(
            "footers did not get the message: This chat's own harness session could not be resumed: host.example.com-wsl is not connected now. It is held",
          ),
        }),
      }),
    );
  });
});
