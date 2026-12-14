import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { MachineSignInFooter } from "@/components/settings/machine-sign-in/MachineSignInFooter";
import type { ProviderUsageSnapshot } from "@/gateway/providerUsage";
import { MACHINE_SIGN_IN_NO_QUOTA_LINE } from "@/lib/machineSignIn";
import { ProviderUsagePanel } from "./AccountUsagePanels";

vi.mock("@/hooks/useStartChat", () => ({ useStartChat: () => async () => undefined }));

/**
 * A Google Antigravity sign-in with no quota reading (e.g. agy < 1.5.30, computer offline, or read failed):
 * shows one fixed "not reported" line in place of bars, never empty bars or a wait.
 */

const LINE =
  "Quota not reported by this computer yet (requires Antigravity CLI 1.5.30 or newer). Arc still shows what each turn used, and pauses this sign-in when Google says the limit is reached.";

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
    expect(html).toContain("Quota not reported by this computer yet");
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
