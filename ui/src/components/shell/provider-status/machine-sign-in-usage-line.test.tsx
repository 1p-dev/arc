import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MachineSignInFooter } from "@/components/settings/machine-sign-in/MachineSignInFooter";
import type { ProviderUsageSnapshot } from "@/gateway/providerUsage";
import { MACHINE_SIGN_IN_NO_QUOTA_LINE } from "@/lib/machineSignIn";
import { AccountStatusDetail } from "./AccountStatusDetail";
import { ProviderUsagePanel } from "./AccountUsagePanels";
import { buildHeaderChips, buildHeaderStatusTabs, chipCooldown } from "./header-chips";
import { ProviderStatusTileFace } from "./StatusTileFace";
import { headerChipTileState } from "./tile-state";

vi.mock("@/hooks/useStartChat", () => ({ useStartChat: () => async () => undefined }));
vi.mock("@/gateway/hooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/hooks")>()),
  useGateway: () => ({ request: vi.fn() }),
}));

/**
 * A Google Antigravity sign-in in the header status panel:
 * - when no quota is reported (e.g. agy < 1.5.30, computer offline, or read failed): shows "Not reported" on the
 *   tile face and one plain line ("Quota not reported by this computer yet.") in place of bars;
 * - when quota is reported: shows remaining % with a meter on the tile face and grouped 5-hour/weekly bars with reset
 *   times in the detail panel, styled like the other provider chips and matching the Machines tab.
 */

const NOW = Date.parse("2026-12-15T00:05:00Z");

const ACCOUNTS_ROW_LINE =
  "Google doesn't share how much is left with apps like Arc. Arc shows what each turn used, and pauses this sign-in when Google says the limit is reached.";

const signIn: ProviderUsageSnapshot = {
  provider: "antigravity",
  displayName: "Google · pc",
  profileId: "google-antigravity:node-pc",
  windows: [],
  plan: "Google AI Ultra",
  signIn: {
    harness: "antigravity",
    nodeId: "node-pc",
    computerName: "pc",
    agentIds: ["agy-pc"],
    quotaStatus: "not_reported",
    quotaReason: "unsupported_version",
  },
};

const reportingSignIn: ProviderUsageSnapshot = {
  provider: "antigravity",
  displayName: "Google · work-linux",
  profileId: "google-antigravity:node-wsl",
  plan: "Google AI Ultra",
  observedAt: NOW - 2 * 60_000,
  lastSuccessAt: NOW - 2 * 60_000,
  windows: [
    { label: "Gemini Models · 5h", usedPercent: 17, resetAt: NOW + 40 * 60_000, accountWide: false },
    { label: "Gemini Models · Week", usedPercent: 45, resetAt: NOW + 5 * 86_400_000, accountWide: false },
    { label: "Claude and GPT models · 5h", usedPercent: 0, resetAt: NOW + 5 * 3_600_000, accountWide: false },
    { label: "Claude and GPT models · Week", usedPercent: 0, resetAt: NOW + 6 * 86_400_000, accountWide: false },
  ],
  signIn: {
    harness: "antigravity",
    nodeId: "node-wsl",
    computerName: "work-linux",
    agentIds: ["agy-pc"],
    projectIds: ["proj-1p"],
    email: "work@example.com",
    status: "signed-in",
    quotaStatus: "ok",
  },
};

describe("a sign-in held on a computer, with no usage reading", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps the Accounts row's line intact", () => {
    expect(MACHINE_SIGN_IN_NO_QUOTA_LINE).toBe(ACCOUNTS_ROW_LINE);
  });

  it("says one plain line in the header status panel, not Waiting for the first usage reading", () => {
    const html = renderToStaticMarkup(<ProviderUsagePanel provider={signIn} />);
    expect(html).toContain("data-machine-usage-unshared");
    expect(html).toContain("Quota not reported by this computer yet.");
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

  it("renders grouped 5-hour and weekly remaining bars with reset times and account email in header detail", () => {
    const [chip] = buildHeaderChips({ providers: [reportingSignIn], accounts: null, now: NOW });
    const [tab] = buildHeaderStatusTabs([chip]);
    const state = headerChipTileState(chip, chipCooldown({}, chip));

    const tileHtml = renderToStaticMarkup(
      <ProviderStatusTileFace
        tab={tab}
        state={state}
        now={NOW}
        selected
        alertStateKey={null}
        muteMode="none"
      />,
    );
    expect(tileHtml).toContain("55% left");
    expect(tileHtml).toContain("data-tile-meter");

    const detailHtml = renderToStaticMarkup(
      <AccountStatusDetail
        tab={tab}
        state={state}
        cooled={null}
        healthIssue={null}
        alertStateKey={null}
        muteMode="none"
        uses={undefined}
        now={NOW}
        onClose={() => {}}
        onOpenDetails={() => {}}
        onStatusRefresh={() => {}}
        onMuteForever={() => {}}
        onUnmute={() => {}}
      />,
    );
    expect(detailHtml).toContain("work-linux");
    expect(detailHtml).toContain("Google\u00a0· work@example.com");
    expect(detailHtml).toContain("Google AI Ultra");
    expect(detailHtml).toContain("data-machine-usage");
    expect(detailHtml).toContain("Gemini Models");
    expect(detailHtml).toContain("Claude and GPT models");
    expect(detailHtml).toContain("5 hours");
    expect(detailHtml).toContain("Week");
    expect(detailHtml).toContain("83% left");
    expect(detailHtml).toContain("55% left");
    expect(detailHtml).toContain("100% left");
    expect(detailHtml).toContain("Resets in");
  });

  it("renders Not reported without a meter bar on a non-reporting tile face", () => {
    const [chip] = buildHeaderChips({ providers: [signIn], accounts: null, now: NOW });
    const [tab] = buildHeaderStatusTabs([chip]);
    const state = headerChipTileState(chip, chipCooldown({}, chip));

    const tileHtml = renderToStaticMarkup(
      <ProviderStatusTileFace
        tab={tab}
        state={state}
        now={NOW}
        selected={false}
        alertStateKey={null}
        muteMode="none"
      />,
    );
    expect(tileHtml).toContain("Not reported");
    expect(tileHtml).not.toContain("data-tile-meter");
    expect(tileHtml).not.toContain("No limits");
  });
});
