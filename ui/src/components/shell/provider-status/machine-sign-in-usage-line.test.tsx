import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { MachineSignInFooter } from "@/components/settings/machine-sign-in/MachineSignInFooter";
import type { ProviderUsageSnapshot } from "@/gateway/providerUsage";
import { MACHINE_SIGN_IN_NO_QUOTA_LINE } from "@/lib/machineSignIn";
import { ProviderUsagePanel } from "./AccountUsagePanels";

vi.mock("@/hooks/useStartChat", () => ({ useStartChat: () => async () => undefined }));

/**
 * A Google Antigravity sign-in has no usage reading: Google shares none with apps like Arc (the lead, 27 Nov 2026). Where
 * its bars would be, the status panel and the Accounts row say so in one fixed line, never empty bars or a wait.
 */

const LINE =
  "Google doesn't share how much is left with apps like Arc. Arc shows what each turn used, and pauses this sign-in when Google says the limit is reached.";

const signIn: ProviderUsageSnapshot = {
  provider: "antigravity",
  displayName: "Google · pc",
  windows: [],
  plan: "Google AI Ultra",
  signIn: { harness: "antigravity", nodeId: "node-pc", computerName: "pc", agentIds: ["agy-pc"] },
};

describe("a sign-in held on a computer, with no usage reading", () => {
  it("is the lead's line, word for word", () => {
    expect(MACHINE_SIGN_IN_NO_QUOTA_LINE).toBe(LINE);
  });

  it("says the line in the status panel, not Waiting for the first usage reading", () => {
    const html = renderToStaticMarkup(<ProviderUsagePanel provider={signIn} />);
    expect(html).toContain("data-machine-usage-unshared");
    expect(html).toContain("Google doesn&#x27;t share how much is left");
    expect(html).not.toContain("Waiting for the first usage reading");
  });

  it("leaves every other account's empty panel as it was", () => {
    const html = renderToStaticMarkup(
      <ProviderUsagePanel provider={{ provider: "anthropic", displayName: "Claude", windows: [] }} />,
    );
    expect(html).toContain("Waiting for the first usage reading");
    expect(html).not.toContain("data-machine-usage-unshared");
  });

  it("says the line under the Accounts row in place of bars", () => {
    const html = renderToStaticMarkup(
      <MachineSignInFooter profileId="google-antigravity:node-pc" accountName="pc" status="signed-in" computer="pc" windows={[]} />,
    );
    expect(html).toContain("data-machine-usage-unshared");
    expect(html).not.toContain("data-machine-usage=");
  });
});
