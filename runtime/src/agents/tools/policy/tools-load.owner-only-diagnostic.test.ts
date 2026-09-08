import { describe, expect, it } from "vitest";
import { buildOwnerOnlyLoadRefusalLog } from "./tools-load.js";

/**
 * The instrumentation for the 0.3.208 shakedown's first abnormality: `oc_cron`
 * served three calls and then answered `owner_only` in the same session, with
 * the same sender and no restart, and nothing in either log sink named the
 * gate's inputs. These pin the four facts a next occurrence needs.
 */
describe("owner-only tools_load refusal diagnostic", () => {
  it("names the blocked tools, the agent, the session and the run origin", () => {
    expect(
      buildOwnerOnlyLoadRefusalLog({
        blocked: ["oc_cron"],
        agentId: "main",
        sessionKey: "agent:main:shakedown-208",
        runOrigin: "webchat",
        registrationSenderIsOwner: false,
        ownerAuthoritySource: "none",
      }),
    ).toBe(
      "tools_load refused owner_only: tools=[oc_cron] agent=main session=agent:main:shakedown-208 " +
        "runOrigin=webchat registrationSenderIsOwner=false authoritySource=none",
    );
  });

  it("names the arm the one resolver used, so a stamp-only owner run is legible", () => {
    // The verdict is now one resolver's (agents/session-owner-authority.ts).
    // `authoritySource` is what tells a run that resolved nothing from a
    // registration site that resolved nothing -- the pair the flip needed.
    expect(
      buildOwnerOnlyLoadRefusalLog({
        blocked: ["oc_cron"],
        agentId: "main",
        sessionKey: "agent:main:shakedown-208",
        runOrigin: "webchat",
        registrationSenderIsOwner: false,
        ownerAuthoritySource: "connection",
      }),
    ).toContain("registrationSenderIsOwner=false authoritySource=connection");
    expect(
      buildOwnerOnlyLoadRefusalLog({
        blocked: ["oc_cron"],
        agentId: "main",
        sessionKey: "agent:main:shakedown-208",
        runOrigin: "webchat",
        registrationSenderIsOwner: undefined,
      }),
    ).toContain("registrationSenderIsOwner=absent authoritySource=absent");
  });

  it("distinguishes a resolved non-owner from a registration that supplied no authority", () => {
    const resolved = buildOwnerOnlyLoadRefusalLog({
      blocked: ["oc_cron", "webhook"],
      agentId: "main",
      sessionKey: "agent:main:x",
      runOrigin: "webchat",
      registrationSenderIsOwner: false,
    });
    const unsupplied = buildOwnerOnlyLoadRefusalLog({
      blocked: ["oc_cron", "webhook"],
      agentId: "main",
      sessionKey: "agent:main:x",
      runOrigin: "webchat",
      registrationSenderIsOwner: undefined,
    });
    expect(resolved).toContain("registrationSenderIsOwner=false");
    expect(unsupplied).toContain("registrationSenderIsOwner=absent");
    expect(resolved).toContain("tools=[oc_cron, webhook]");
  });

  it("says unknown rather than nothing when the run has no delivery channel", () => {
    expect(
      buildOwnerOnlyLoadRefusalLog({
        blocked: ["oc_cron"],
        agentId: "coder",
        sessionKey: "agent:coder:subagent:a1",
        runOrigin: "   ",
        registrationSenderIsOwner: false,
      }),
    ).toContain("runOrigin=unknown");
  });
});
