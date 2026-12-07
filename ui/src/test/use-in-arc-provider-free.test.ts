import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { disambiguateAccountNames } from "@/lib/accountNameDisambiguate";
import {
  ACCOUNT_USE_SWITCHES,
  formatCheckedAt,
  isAccountNotUsedInArc,
  isAccountUseSwitch,
  machineOverlapLine,
  matchingMachineComputers,
  parseAccountTraining,
  parseAccountUses,
  shortWarningText,
  trainingSummaryLabel,
} from "@/lib/accountUse";

const PROVIDER_WORDS =
  /\b(antigravity|kimi|google|gemini|claude|anthropic|codex|openai|chatgpt|copilot|github|grok|xai)\b/i;

const PROVIDER_FREE_UI_FILES = [
  "src/lib/accountUse.ts",
  "src/lib/accountNameDisambiguate.ts",
  "src/gateway/accountUseApi.ts",
  "src/components/provider-detail/UseInArcSection.tsx",
  "src/components/provider-detail/AccountCapabilitiesSection.tsx",
  "src/components/provider-detail/AccountTrainingSection.tsx",
] as const;

describe("Use in Arc UI helpers are provider-free and canonical", () => {
  it("keeps every new account-use UI module free of provider names", () => {
    const uiRoot = resolve(__dirname, "..", "..");
    for (const rel of PROVIDER_FREE_UI_FILES) {
      const content = readFileSync(resolve(uiRoot, rel), "utf8");
      const match = PROVIDER_WORDS.exec(content);
      expect(match, `${rel} must not contain provider word ${match?.[0] ?? ""}`).toBeNull();
    }
  });

  it("exports the canonical ACCOUNT_USE_SWITCHES list and type guard", () => {
    expect([...ACCOUNT_USE_SWITCHES]).toEqual(["arc", "agents", "unattended", "others"]);
    expect(isAccountUseSwitch("arc")).toBe(true);
    expect(isAccountUseSwitch("agents")).toBe(true);
    expect(isAccountUseSwitch("unattended")).toBe(true);
    expect(isAccountUseSwitch("others")).toBe(true);
    expect(isAccountUseSwitch("chat")).toBe(false);
    expect(isAccountUseSwitch(null)).toBe(false);
  });

  it("disambiguates duplicate account names with their service label only when two accounts share a name", () => {
    const names = disambiguateAccountNames([
      { id: "p1:d1", name: "D1", serviceLabel: "Service A" },
      { id: "p2:d1", name: "D1", serviceLabel: "Service B" },
      { id: "p1:frank", name: "Frank", serviceLabel: "Service A" },
    ]);
    expect(names["p1:d1"]).toBe("D1 (Service A)");
    expect(names["p2:d1"]).toBe("D1 (Service B)");
    expect(names["p1:frank"]).toBe("Frank");
  });

  it("computes machine email overlap using computer display name only (provider-free, no node ids)", () => {
    const computers = matchingMachineComputers({
      provider: "vendor-a",
      email: "User@Example.com",
      arcUseDefault: "off",
      machineRows: [
        { provider: "vendor-a", email: "user@example.com", computerName: "Work Laptop" },
        { provider: "vendor-b", email: "user@example.com", computerName: "Other Box" },
      ],
    });
    expect(computers).toEqual(["Work Laptop"]);
    const line = machineOverlapLine("Desktop App", computers);
    expect(line).toBe("This account is also used by Desktop App on Work Laptop. Using it here too raises the risk.");

    const none = matchingMachineComputers({
      provider: "vendor-a",
      email: "other@example.com",
      arcUseDefault: "off",
      machineRows: [{ provider: "vendor-a", email: "user@example.com", computerName: "Work Laptop" }],
    });
    expect(machineOverlapLine("Desktop App", none)).toBeUndefined();
  });

  it("parses wire uses, training facts, checked months, and short warnings cleanly", () => {
    const uses = parseAccountUses({
      arc: {
        allowed: false,
        default: "off",
        warning: "Using this account here may violate vendor terms. Read their policy before enabling.",
        warningLinks: { label: "Vendor terms", urls: ["https://example.com/terms"] },
        checkedAt: "2026-12",
      },
      unattended: { allowed: true, default: "on" },
    });
    expect(isAccountNotUsedInArc(uses)).toBe(true);
    expect(formatCheckedAt(uses?.arc?.checkedAt)).toBe("December 2026");
    expect(shortWarningText(uses?.arc?.warning)).toBe("Using this account here may violate vendor terms.");

    const training = parseAccountTraining({
      trains: "if_on",
      setting: "Privacy > Improve the model",
      steps: ["Open settings", "Turn off training"],
      link: "https://example.com/privacy",
      checkedAt: "2026-12",
    });
    expect(trainingSummaryLabel(training, "ExampleVendor")).toBe("Only if switched on in ExampleVendor");
    expect(trainingSummaryLabel({ trains: "yes" }, "ExampleVendor")).toBe("Yes");
    expect(trainingSummaryLabel({ trains: "no" }, "ExampleVendor")).toBe("No");
    expect(trainingSummaryLabel({ trains: "unknown" }, "ExampleVendor")).toBe("Not known");
  });
});
