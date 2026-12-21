import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ProviderDetailModal } from "@/components/ProviderDetailModal";
import { RouterPanelSection } from "@/components/provider-detail/RouterPanelSection";
import { RoutersConnectionBlock } from "@/components/settings/pools/RoutersConnectionBlock";
import { pauseAccountInRouter } from "@/gateway/accountUseApi";
import { GatewayContext } from "@/gateway/store";
import type { AccountTrainingInfo, AccountUsesView } from "@/lib/accountUse";
import { MemoryRouter } from "react-router-dom";

const MOCK_GW = {
  status: "connected",
  request: vi.fn().mockImplementation(async (method: string) => {
    if (method === "usage.status") {
      return { ok: true, payload: { updatedAt: Date.now(), providers: [] } };
    }
    return { ok: true, payload: {} };
  }),
  on: vi.fn(() => () => {}),
  onStatus: vi.fn(() => () => {}),
} as never;

function renderModal(props: Partial<Parameters<typeof ProviderDetailModal>[0]> = {}) {
  const onSetAccountUse = vi.fn();
  const utils = render(
    <MemoryRouter>
      <GatewayContext.Provider value={MOCK_GW}>
        <ProviderDetailModal
          open
          onOpenChange={() => {}}
          providerId="anthropic"
          profileId="anthropic:d1"
          title="Claude"
          defaultName="D1"
          customName="D1"
          accountKind="subscription"
          onSetAccountUse={onSetAccountUse}
          {...props}
        />
      </GatewayContext.Provider>
    </MemoryRouter>,
  );
  return { ...utils, onSetAccountUse };
}

describe("Account Detail modal — Use in Arc, capabilities, training, and router controls", () => {
  it("says under Other people's use what an outsider loses, in the account's own Used for labels, only on an account that can bill", () => {
    const uses: AccountUsesView = {
      arc: { allowed: true, default: "on" },
      unattended: { allowed: true, default: "on" },
      others: { allowed: false, default: "off" },
    };
    type Kind = "chat" | "web-search" | "judgement" | "spoken-replies" | "live-voice";
    const usedForWith = (phrase: "pay_per_use" | "plan_can_cost_extra" | "in_your_plan", kinds: Kind[]) => ({
      accountName: "D1",
      answer: {
        profileId: "anthropic:d1",
        stepOpen: false,
        rows: kinds.map((kind, index) => ({
          kind,
          place: "routable" as const,
          routable: true,
          phrase,
          canBill: phrase !== "in_your_plan",
          position: index + 1,
        })),
      },
      biller: "Claude",
      nameOf: () => undefined,
    });
    const captionOf = () => document.querySelector('[data-account-capability-caption="others"]')?.textContent;

    for (const phrase of ["pay_per_use", "plan_can_cost_extra"] as const) {
      const { unmount } = renderModal({
        accountUses: uses,
        usedFor: usedForWith(phrase, ["spoken-replies", "chat", "web-search", "judgement"]),
      });
      const row = document.querySelector('[data-account-capability="others"]') as HTMLElement;
      expect(row.textContent).toContain("Contacts, callers and public agents may use it.");
      // In the canon's order, whatever order the Used for rows come in.
      expect(captionOf()).toBe(
        "When off, this account does nothing in contacts', callers' and public agents' chats: no chat, decisions, web search or spoken replies.",
      );
      // Only Other people's use carries it.
      expect(document.querySelector('[data-account-capability-caption="unattended"]')).toBeNull();
      unmount();
    }

    // A search-only account says only web search; each kind in its own Used for label.
    let view = renderModal({ accountUses: uses, usedFor: usedForWith("pay_per_use", ["web-search"]) });
    expect(captionOf()).toBe(
      "When off, this account does nothing in contacts', callers' and public agents' chats: no web search.",
    );
    view.unmount();
    view = renderModal({ accountUses: uses, usedFor: usedForWith("pay_per_use", ["live-voice", "spoken-replies"]) });
    expect(captionOf()).toBe(
      "When off, this account does nothing in contacts', callers' and public agents' chats: no spoken replies or live calls.",
    );
    view.unmount();

    renderModal({ accountUses: uses, usedFor: usedForWith("in_your_plan", ["chat"]) });
    expect(document.querySelector('[data-account-capability="others"]')).toBeTruthy();
    expect(captionOf()).toBeUndefined();
    expect(document.body.textContent).not.toContain("does nothing in contacts'");
  });

  it("orders Use in Arc, four capabilities, and Trains on your data top-to-bottom in the left column when Use in Arc is on", () => {
    const uses: AccountUsesView = {
      arc: { allowed: true, default: "on" },
      agents: { allowed: true, default: "on" },
      unattended: { allowed: true, default: "on" },
      others: { allowed: false, default: "off" },
    };
    const training: AccountTrainingInfo = {
      trains: "if_on",
      setting: "Settings > Privacy > Help improve Claude",
      steps: ["Open Privacy settings", "Turn off 'Help improve Claude'"],
      link: "https://example.com/privacy",
      checkedAt: "2026-12",
    };

    renderModal({
      accountUses: uses,
      training,
      usedFor: {
        accountName: "D1",
        answer: {
          profileId: "anthropic:d1",
          stepOpen: false,
          rows: [
            {
              kind: "chat",
              place: "routable",
              routable: true,
              phrase: "in_your_plan",
              canBill: false,
              position: 1,
            },
          ],
        },
        biller: "Claude",
        nameOf: () => undefined,
      },
    });

    const column = document.querySelector('[data-provider-detail-column="use"]') as HTMLElement;
    const text = column.textContent ?? "";
    const idxUseInArc = text.indexOf("Use in Arc");
    const idxUsedAutomatically = text.indexOf("Used automatically for");
    const idxAgents = text.indexOf("Let my agents use it");
    const idxUnattended = text.indexOf("Unattended work");
    const idxOthers = text.indexOf("Other people's use");
    const idxTraining = text.indexOf("Trains on your data");

    expect(idxUseInArc).toBeGreaterThanOrEqual(0);
    expect(idxUsedAutomatically).toBeGreaterThan(idxUseInArc);
    expect(idxAgents).toBeGreaterThan(idxUsedAutomatically);
    expect(idxUnattended).toBeGreaterThan(idxAgents);
    expect(idxOthers).toBeGreaterThan(idxUnattended);
    expect(idxTraining).toBeGreaterThan(idxOthers);

    // "How to turn it off" popup shows setting, steps, link, and disclaimer.
    fireEvent.click(screen.getByRole("button", { name: "How to turn it off" }));
    const popup = document.querySelector("[data-training-popup]") as HTMLElement;
    expect(popup).toBeTruthy();
    expect(popup.textContent).toContain("Settings > Privacy > Help improve Claude");
    expect(popup.textContent).toContain("Open Privacy settings");
    expect(popup.textContent).toContain("Arc can't change this for you.");
  });

  it("hides the four capabilities, disables Test, and shows 'Usage not read: not used in Arc' when off", () => {
    const uses: AccountUsesView = {
      arc: {
        allowed: false,
        default: "off",
        warning: "Vendor terms restrict automated use of this sign-in outside its own app.",
        warningLinks: { label: "Vendor policy", urls: ["https://example.com/faq"] },
        checkedAt: "2026-12",
      },
      agents: { allowed: false, default: "off" },
      unattended: { allowed: false, default: "off" },
      others: { allowed: false, default: "off" },
    };

    const { onSetAccountUse } = renderModal({
      accountUses: uses,
      machineOverlapLine:
        "This account is also signed in on Work PC. Using it here too can trigger a suspension.",
      actions: {
        profileId: "anthropic:d1",
        providerName: "Claude",
        accountName: "D1",
        notUsedInArc: true,
        onTest: vi.fn(),
      },
      usedFor: {
        accountName: "D1",
        answer: {
          profileId: "anthropic:d1",
          stepOpen: false,
          rows: [
            { kind: "chat", place: "not_routable", routable: false, phrase: "in_your_plan", canBill: false },
          ],
        },
        biller: "Claude",
        nameOf: () => undefined,
      },
    });

    // Capabilities are hidden while Use in Arc is off.
    expect(screen.queryByText("Used automatically for")).toBeNull();
    expect(screen.queryByText("Let my agents use it")).toBeNull();
    expect(screen.queryByText("Unattended work")).toBeNull();
    expect(screen.queryByText("Other people's use")).toBeNull();

    // Test button is disabled with clear copy; usage card sits at the top of the right column above Billing.
    const testBtn = document.querySelector("[data-test-disabled-not-in-arc]") as HTMLButtonElement;
    expect(testBtn).toBeTruthy();
    expect(testBtn.disabled).toBe(true);
    expect(testBtn.textContent).toContain("Turn on Use in Arc to test");
    const rightCol = document.querySelector('[data-provider-detail-column="facts"]') as HTMLElement;
    expect(rightCol.querySelector("[data-usage-not-used-in-arc]")?.textContent).toContain(
      "Usage not read: not used in Arc",
    );
    expect(Array.from(rightCol.querySelectorAll("h3")).map((h) => h.textContent)).toEqual(["Usage", "Billing"]);

    // Clicking the switch opens the confirm dialog with warning, overlap, links, and Last checked.
    const arcSwitch = document.querySelector("[data-use-in-arc-switch]") as HTMLButtonElement;
    fireEvent.click(arcSwitch);
    expect(onSetAccountUse).not.toHaveBeenCalled();

    const confirm = document.querySelector("[data-use-in-arc-confirm]") as HTMLElement;
    expect(confirm).toBeTruthy();
    expect(confirm.textContent).toContain("Use D1 in Arc?");
    expect(confirm.textContent).toContain("Vendor terms restrict automated use");
    expect(confirm.textContent).toContain("also signed in on Work PC");
    expect(confirm.textContent).toContain("Last checked: December 2026");

    fireEvent.click(within(confirm).getByRole("button", { name: "Use in Arc" }));
    expect(onSetAccountUse).toHaveBeenCalledWith("arc", true);
  });

  it("shows an inline warning without confirm when default is 'on' and warning is present, plus short form beside Let my agents use it", () => {
    const uses: AccountUsesView = {
      arc: {
        allowed: true,
        default: "on",
        warning: "Consumer sign-ins carry extra terms limits for automated access. Prefer an API key for heavy jobs.",
        warningLinks: { label: "Terms", urls: ["https://example.com/terms"] },
        checkedAt: "2026-12",
      },
      agents: { allowed: true, default: "on" },
    };

    const { onSetAccountUse } = renderModal({ accountUses: uses });

    const warningBox = document.querySelector("[data-use-in-arc-warning]") as HTMLElement;
    expect(warningBox).toBeTruthy();
    expect(warningBox.textContent).toContain("Consumer sign-ins carry extra terms limits");
    expect(warningBox.textContent).toContain("Last checked December 2026");
    expect(warningBox.querySelector('a[href="https://example.com/terms"]')).toBeTruthy();

    // Short warning appears beside Let my agents use it.
    const agentWarn = document.querySelector("[data-agent-use-warning]") as HTMLElement;
    expect(agentWarn?.textContent).toBe("Consumer sign-ins carry extra terms limits for automated access.");

    // Toggling off then back on when default is "on" triggers no confirm dialog.
    const arcSwitch = document.querySelector("[data-use-in-arc-switch]") as HTMLButtonElement;
    fireEvent.click(arcSwitch);
    expect(document.querySelector("[data-use-in-arc-confirm]")).toBeNull();
    expect(onSetAccountUse).toHaveBeenCalledWith("arc", false);
  });

  it("shows a read-only line for machine sign-ins with no Use in Arc switch", () => {
    renderModal({
      machineOnlyLine: "Used only by Antigravity on workstation-1-wsl, never by Arc.",
    });
    expect(document.querySelector("[data-use-in-arc-machine]")?.textContent).toContain(
      "Used only by Antigravity on workstation-1-wsl, never by Arc.",
    );
    expect(document.querySelector("[data-use-in-arc-switch]")).toBeNull();
  });

  it("shows router-copy Pause in the router too and Paused in CLIProxyAPI + Resume with confirms", () => {
    const onSetRouterPaused = vi.fn();
    const { rerender } = render(
      <MemoryRouter>
        <GatewayContext.Provider value={MOCK_GW}>
          <ProviderDetailModal
            open
            onOpenChange={() => {}}
            providerId="anthropic"
            profileId="anthropic:via:cliproxy:d1"
            title="Claude"
            defaultName="D1"
            customName="D1"
            viaLabel="CLIProxyAPI"
            accountUses={{ arc: { allowed: false, default: "off" } }}
            routerCopy={{
              routerLabel: "CLIProxyAPI",
              managementHref: "https://router.example.com/mgmt",
              routerPaused: false,
              onSetRouterPaused,
            }}
          />
        </GatewayContext.Provider>
      </MemoryRouter>,
    );

    expect(document.querySelector("[data-router-copy-open-management]")?.getAttribute("href")).toBe(
      "https://router.example.com/mgmt",
    );
    fireEvent.click(document.querySelector("[data-router-pause-btn]") as HTMLButtonElement);
    const pauseConfirm = document.querySelector("[data-router-pause-confirm]") as HTMLElement;
    expect(pauseConfirm.textContent).toContain("every app that uses this router");
    expect(pauseConfirm.textContent).toContain("only removing it in CLIProxyAPI stops all contact");
    fireEvent.click(within(pauseConfirm).getByRole("button", { name: "Pause in router" }));
    expect(onSetRouterPaused).toHaveBeenCalledWith(true);

    rerender(
      <MemoryRouter>
        <GatewayContext.Provider value={MOCK_GW}>
          <ProviderDetailModal
            open
            onOpenChange={() => {}}
            providerId="anthropic"
            profileId="anthropic:via:cliproxy:d1"
            title="Claude"
            defaultName="D1"
            customName="D1"
            viaLabel="CLIProxyAPI"
            accountUses={{ arc: { allowed: false, default: "off" } }}
            routerCopy={{
              routerLabel: "CLIProxyAPI",
              managementHref: "https://router.example.com/mgmt",
              routerPaused: true,
              onSetRouterPaused,
            }}
          />
        </GatewayContext.Provider>
      </MemoryRouter>,
    );

    expect(document.querySelector("[data-paused-in-router-label]")?.textContent).toContain("Paused in CLIProxyAPI");
    fireEvent.click(document.querySelector("[data-router-resume-btn]") as HTMLButtonElement);
    const resumeConfirm = document.querySelector("[data-router-pause-confirm]") as HTMLElement;
    fireEvent.click(within(resumeConfirm).getByRole("button", { name: "Resume in router" }));
    expect(onSetRouterPaused).toHaveBeenCalledWith(false);
  });

  it("hides Pause in the router too while Use in Arc is on, keeps Resume in router visible when paused, and reads routerPaused from RPC", async () => {
    const onSetRouterPaused = vi.fn();
    const { rerender } = render(
      <MemoryRouter>
        <GatewayContext.Provider value={MOCK_GW}>
          <ProviderDetailModal
            open
            onOpenChange={() => {}}
            providerId="anthropic"
            profileId="anthropic:via:cliproxy:d1"
            title="Claude"
            defaultName="D1"
            customName="D1"
            viaLabel="CLIProxyAPI"
            accountUses={{ arc: { allowed: true, default: "on" } }}
            routerCopy={{
              routerLabel: "CLIProxyAPI",
              managementHref: "https://router.example.com/mgmt",
              routerPaused: false,
              onSetRouterPaused,
            }}
          />
        </GatewayContext.Provider>
      </MemoryRouter>,
    );

    expect(document.querySelector("[data-router-pause-btn]")).toBeNull();
    expect(document.querySelector("[data-router-resume-btn]")).toBeNull();
    // The router-copy note and its Open Management link stay while Use in Arc is on.
    expect(document.querySelector("[data-router-copy-use-note]")?.textContent).toContain(
      "The router can still use this account for other apps.",
    );
    expect(document.querySelector("[data-router-copy-open-management]")).toBeTruthy();

    // When paused in the router while Use in Arc is on, Resume in router stays visible.
    rerender(
      <MemoryRouter>
        <GatewayContext.Provider value={MOCK_GW}>
          <ProviderDetailModal
            open
            onOpenChange={() => {}}
            providerId="anthropic"
            profileId="anthropic:via:cliproxy:d1"
            title="Claude"
            defaultName="D1"
            customName="D1"
            viaLabel="CLIProxyAPI"
            accountUses={{ arc: { allowed: true, default: "on" } }}
            routerCopy={{
              routerLabel: "CLIProxyAPI",
              managementHref: "https://router.example.com/mgmt",
              routerPaused: true,
              onSetRouterPaused,
            }}
          />
        </GatewayContext.Provider>
      </MemoryRouter>,
    );

    expect(document.querySelector("[data-router-pause-btn]")).toBeNull();
    expect(document.querySelector("[data-paused-in-router-label]")?.textContent).toContain("Paused in CLIProxyAPI");
    expect(document.querySelector("[data-router-resume-btn]")).toBeTruthy();

    // pauseAccountInRouter reads payload.routerPaused from providers.pauseInRouter.
    const pauseGw = {
      request: vi.fn().mockResolvedValue({
        ok: true,
        payload: { ok: true, profileId: "anthropic:via:cliproxy:d1", routerPaused: false },
      }),
    } as never;
    await expect(
      pauseAccountInRouter(pauseGw, { profileId: "anthropic:via:cliproxy:d1", paused: true }),
    ).resolves.toEqual({ paused: false });
  });

  it("shows no Use in Arc switch on a router connection row without arc use, while a router copy still shows its switch", () => {
    const { rerender } = render(
      <MemoryRouter>
        <GatewayContext.Provider value={MOCK_GW}>
          <ProviderDetailModal
            open
            onOpenChange={() => {}}
            providerId="cliproxy"
            profileId="cliproxy:default"
            title="CLIProxyAPI"
            defaultName="CLIProxyAPI"
            routerType="cliproxy"
            showRouterPanelControls
            accountUses={undefined}
          />
        </GatewayContext.Provider>
      </MemoryRouter>,
    );

    expect(document.querySelector("[data-use-in-arc-switch]")).toBeNull();
    expect(document.querySelector("[data-use-in-arc-router-connection]")?.textContent).toBe(
      "This is the router connection. Each account it brings in has its own Use in Arc switch.",
    );

    // A synced copy brought in by the router keeps its own Use in Arc switch.
    rerender(
      <MemoryRouter>
        <GatewayContext.Provider value={MOCK_GW}>
          <ProviderDetailModal
            open
            onOpenChange={() => {}}
            providerId="anthropic"
            profileId="anthropic:via:cliproxy:d1"
            title="Claude"
            defaultName="D1"
            customName="D1"
            viaLabel="CLIProxyAPI"
            accountUses={{ arc: { allowed: true, default: "on" } }}
          />
        </GatewayContext.Provider>
      </MemoryRouter>,
    );

    expect(document.querySelector("[data-use-in-arc-router-connection]")).toBeNull();
    expect(document.querySelector("[data-use-in-arc-switch]")).toBeTruthy();
  });

  it("shows the linked off-accounts note in RouterPanelSection and greys plain router pool card when notUsedInArc", async () => {
    const routerGw = {
      status: "connected",
      request: vi.fn().mockResolvedValue({
        ok: true,
        payload: {
          supported: true,
          ready: true,
          managementKeyLinked: true,
          links: { management: "http://127.0.0.1:8317/management.html" },
        },
      }),
      on: vi.fn(() => () => {}),
    } as never;

    render(
      <MemoryRouter>
        <GatewayContext.Provider value={routerGw}>
          <RouterPanelSection instanceId="cliproxy" />
          <RoutersConnectionBlock
            routers={[
              {
                id: "cliproxy:default",
                provider: "cliproxy",
                name: "CLIProxyAPI",
                baseUrl: "http://127.0.0.1:8317",
                syncedCount: 3,
                notUsedInArc: true,
              },
            ]}
            onSync={() => {}}
            onOpenSettings={() => {}}
          />
        </GatewayContext.Provider>
      </MemoryRouter>,
    );

    await waitFor(() => {
      const note = document.querySelector("[data-router-off-accounts-note]") as HTMLElement;
      expect(note).toBeTruthy();
      expect(note.textContent).toContain(
        "Accounts you've turned off in Arc can still be chosen by the router for plain requests from other apps.",
      );
      expect(note.querySelector("[data-router-off-accounts-link]")?.getAttribute("href")).toBe(
        "/admin/routers/cliproxy",
      );
    });

    const card = document.querySelector('[data-router-connection-card="cliproxy:default"]') as HTMLElement;
    expect(card.textContent).toContain("Not used in Arc");
    expect(card.querySelector('[data-router-status="not-used-in-arc"]')).toBeTruthy();
  });

  it("always shows Trains on your data with 'Not known' and unpublished line when an outside provider has no training entry", () => {
    // Empty case: neither training nor fallback dataUse link.
    const empty = renderModal({
      providerId: "custom-api",
      profileId: "custom-api:default",
      title: "Custom API",
      defaultName: "Custom API",
      customName: undefined,
      accountKind: "api",
      training: undefined,
      catalogueLinks: undefined,
    });
    const emptyCard = document.querySelector("[data-account-training]") as HTMLElement;
    expect(emptyCard).toBeTruthy();
    expect(emptyCard.querySelector("[data-account-training-value]")?.textContent).toBe("Not known");
    expect(emptyCard.querySelector("[data-account-training-note]")?.textContent).toBe(
      "This provider hasn't published whether it trains on your data.",
    );
    expect(emptyCard.querySelector("[data-training-data-page]")).toBeNull();
    empty.unmount();

    // Outside catalogue provider with a dataUse link but no account.training entry.
    renderModal({
      providerId: "firecrawl",
      profileId: "firecrawl:default",
      title: "Firecrawl",
      defaultName: "Firecrawl",
      customName: undefined,
      accountKind: "api",
      training: undefined,
      catalogueLinks: { dataUse: "https://docs.firecrawl.dev/security" },
    });
    const firecrawlCard = document.querySelector("[data-account-training]") as HTMLElement;
    expect(firecrawlCard).toBeTruthy();
    expect(firecrawlCard.querySelector("[data-account-training-value]")?.textContent).toBe("Not known");
    expect(firecrawlCard.querySelector("[data-account-training-note]")?.textContent).toBe(
      "This provider hasn't published whether it trains on your data.",
    );
    const link = firecrawlCard.querySelector("[data-training-data-page]") as HTMLAnchorElement;
    expect(link).toBeTruthy();
    expect(link.textContent).toBe("docs.firecrawl.dev/security");
    expect(link.getAttribute("href")).toBe("https://docs.firecrawl.dev/security");
  });

  it("shows the Player One AI Trial Terms fallback on both player-one-provider and player-one-trial, and lets catalogue training override it", () => {
    for (const [providerId, profileId, title] of [
      ["player-one-provider", "player-one-provider:default", "Player One Provider"],
      ["player-one-trial", "player-one-trial:default", "Player One AI"],
    ] as const) {
      const view = renderModal({
        providerId,
        profileId,
        title,
        defaultName: title,
        customName: undefined,
        accountKind: "included",
        training: undefined,
        catalogueLinks: undefined,
      });
      const card = document.querySelector("[data-account-training]") as HTMLElement;
      expect(card, providerId).toBeTruthy();
      expect(card.querySelector("[data-account-training-value]")?.textContent).toBe("Not known");
      expect(card.querySelector("[data-account-training-note]")?.textContent).toBe(
        "Player One doesn't train on your chats. The trial's AI company isn't named, so whether it does is not known.",
      );
      const link = card.querySelector("[data-training-data-page]") as HTMLAnchorElement;
      expect(link).toBeTruthy();
      expect(link.textContent).toBe("AI Trial Terms");
      expect(link.getAttribute("href")).toBe("https://1p.dev/terms/ai-trial/#section-4");
      view.unmount();
    }

    // A future catalogue entry overrides the UI fallback cleanly.
    renderModal({
      providerId: "player-one-provider",
      profileId: "player-one-provider:default",
      title: "Player One Provider",
      defaultName: "Player One Provider",
      customName: undefined,
      accountKind: "included",
      training: {
        trains: "no",
        link: "https://1p.dev/terms/ai-trial/#section-4",
        checkedAt: "2026-12",
      },
    });
    const overridden = document.querySelector("[data-account-training]") as HTMLElement;
    expect(overridden.querySelector("[data-account-training-value]")?.textContent).toBe("No");
    expect(overridden.querySelector("[data-account-training-note]")).toBeNull();
  });

  it("does not show Trains on your data on a router connection or retired extension", () => {
    const routerView = renderModal({
      providerId: "cliproxy",
      profileId: "cliproxy:default",
      title: "CLIProxyAPI",
      routerType: "cliproxy",
      training: undefined,
      catalogueLinks: undefined,
    });
    expect(document.querySelector("[data-account-training]")).toBeNull();
    routerView.unmount();

    renderModal({
      providerId: "google-gemini-cli",
      profileId: "google-gemini-cli:default",
      title: "Gemini CLI",
      actions: {
        profileId: "google-gemini-cli:default",
        providerName: "Gemini CLI",
        accountName: "Gemini CLI",
        extensionRetired: true,
      },
      training: undefined,
      catalogueLinks: undefined,
    });
    expect(document.querySelector("[data-account-training]")).toBeNull();
  });
});
