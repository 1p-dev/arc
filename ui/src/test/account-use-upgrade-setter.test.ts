import { describe, expect, it } from "vitest";
import { capabilityStatusLine } from "@/lib/accountUse";
import { agentUseStatusLine } from "@/lib/agentUse";

// A switch the upgrade recorded (`by: "upgrade"`, canon ACCOUNT_USE_BY_UPGRADE) names nobody: on mai G1's "Other
// people's use" read "Off since 7 Dec 2026, by Mai." when the runtime resolved "upgrade" as a session key.

const AT = "2026-12-07T03:20:32.782Z";

describe("who set a switch the upgrade recorded", () => {
  it("Other people's use and Unattended work say set by the upgrade, never an agent", () => {
    expect(
      capabilityStatusLine(
        { allowed: false, default: "on", setting: { allowed: false, by: "upgrade", at: AT } },
        "Contacts, callers and public agents may use it.",
      ),
    ).toBe("Off since 7 Dec 2026, set by the upgrade.");
    expect(
      capabilityStatusLine(
        { allowed: true, default: "off", setting: { allowed: true, by: "upgrade", at: AT } },
        "Scheduled jobs, flows and overnight runs may use it.",
      ),
    ).toBe("On since 7 Dec 2026, set by the upgrade.");
  });

  it("Let my agents use it says the same", () => {
    expect(agentUseStatusLine({ allowed: true, default: "off", setting: { allowed: true, by: "upgrade", at: AT } })).toBe(
      "On since 7 Dec 2026, set by the upgrade.",
    );
  });

  it("the operator and a named agent read as before", () => {
    expect(
      capabilityStatusLine({ allowed: false, default: "on", setting: { allowed: false, by: "operator", at: AT } }, "x"),
    ).toBe("Off since 7 Dec 2026, by you.");
    expect(
      capabilityStatusLine(
        {
          allowed: true,
          default: "off",
          setting: { allowed: true, by: "agent:main:aa:1: why", at: AT },
          setterName: "Mai",
        },
        "x",
      ),
    ).toBe("On since 7 Dec 2026, by Mai.");
  });
});
