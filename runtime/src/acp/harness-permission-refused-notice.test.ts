import { describe, expect, it, vi } from "vitest";
import type { SessionEntry } from "../config/sessions.js";
import {
  refusedPermissionLead,
  refusedPermissionText,
  tellLeadOfRefusedPermission,
} from "./harness-permission-refused-notice.js";

const HARNESS = "agent:arc-coder:acp:ops-worker";
const LEAD = "agent:ops-manager:subagent:lead";
const entry = (over: Partial<SessionEntry> = {}): SessionEntry => ({
  sessionId: "s",
  updatedAt: 1,
  label: "Ops worker",
  spawnedBy: LEAD,
  ...over,
});

// A-1125-27 (Ops, 25 Nov 2026): a refused prompt in a session nobody watches must reach the harness's lead.
describe("telling a harness's lead that Arc refused one of its approval prompts", () => {
  it("tells the lead once per call, with the call and the reason in plain words", async () => {
    const deliver = vi.fn(async (_params: unknown) => ({}) as never);
    const told = await tellLeadOfRefusedPermission(
      {
        sessionKey: HARNESS,
        entry: entry(),
        refusal: { toolCallId: "toolu_1", title: "rm -rf build", kind: "execute", reason: "read-only" },
      },
      { deliver },
    );
    expect(told).toBe(true);
    expect(deliver).toHaveBeenCalledTimes(1);
    const sent = deliver.mock.calls[0]?.[0] as {
      sessionKey: string;
      idempotencyKey: string;
      input: { text: string; data: { childSessionKey: string } };
    };
    expect(sent.sessionKey).toBe(LEAD);
    expect(sent.idempotencyKey).toBe(`harness-permission-refused:${HARNESS}:toolu_1`);
    expect(sent.input.data.childSessionKey).toBe(HARNESS);
    expect(sent.input.text).toBe(
      "Ops worker asked for permission to run an execute tool call, and Arc refused it: the session is read-only and " +
        "the call would change something. Arc's policy answered; nobody was asked. Ops worker read it as the user " +
        `refusing, and may have stopped to wait. Check its chat (${HARNESS}) for the tool call.`,
    );
    expect(sent.input.text).not.toContain("rm -rf build");
  });

  it("tells nobody for a harness with no lead, or one whose lead is itself", async () => {
    const deliver = vi.fn(async (_params: unknown) => ({}) as never);
    expect(refusedPermissionLead(HARNESS, entry({ spawnedBy: undefined }))).toBeUndefined();
    expect(refusedPermissionLead(HARNESS, entry({ spawnedBy: HARNESS }))).toBeUndefined();
    expect(
      await tellLeadOfRefusedPermission(
        { sessionKey: HARNESS, entry: undefined, refusal: { reason: "no-allow-option" } },
        { deliver },
      ),
    ).toBe(false);
    expect(deliver).not.toHaveBeenCalled();
  });

  it("names an unnamed call plainly", () => {
    expect(refusedPermissionText({ name: "W", refusal: { reason: "outside-folder" } })).toContain(
      "W asked for permission to run a tool call, and Arc refused it: the call would leave the folder",
    );
  });
});
