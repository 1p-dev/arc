/** @vitest-environment jsdom */

/**
 * The provider status control's `readout` variant (planning/ui-shell B16,
 * B31): the segment the status corner's pill shows. The plug glyph, the
 * account count and a muted "ok"; the red alert state with its count; nothing
 * until the accounts have been read; and the same panel opening below it.
 * The data hooks are stubbed; the chip builder and the popover are real.
 */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProviderAccountsMap } from "@/gateway/providerAccounts";
import type { ProviderAccountIssue } from "@/gateway/providerUsage";

// Every stubbed hook hands back the SAME objects on every render: the
// indicator keys effects on the gateway, the routing api and the usage data,
// and a fresh object per render would re-run them without end.
const state = vi.hoisted(() => {
  const noop = vi.fn();
  return {
    gateway: {
      request: vi.fn(async () => ({ ok: true, payload: { windows: [] } })),
      on: () => () => undefined,
    },
    gatewayStatus: { status: "connected" },
    routing: { getTable: vi.fn(async () => ({ providerOrder: [] })) },
    usage: { data: { updatedAt: 1, providers: [] }, refreshing: false, refetch: noop },
    cooldowns: { data: {}, refetch: noop },
    health: { data: { updatedAt: 1, issues: [] as unknown[] }, loading: false, refetch: noop },
    accountsHook: { data: null as unknown, loading: false, refetch: noop },
  };
});

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => state.gatewayStatus,
}));
vi.mock("@/gateway/routing", () => ({
  useRoutingApi: () => state.routing,
}));
vi.mock("@/gateway/jobsApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/jobsApi")>()),
  useProviderUsage: () => state.usage,
  useProviderAccounts: () => state.accountsHook,
  useProviderCooldownState: () => state.cooldowns,
  useProviderHealth: () => state.health,
  clearAccountCooldown: vi.fn(async () => undefined),
}));
vi.mock("@/gateway/useVisiblePolling", () => ({ useVisiblePolling: () => undefined }));
vi.mock("@/components/PassthroughIndicator", () => ({
  useGatewayClients: () => null,
  PassthroughIndicatorView: () => null,
  PassthroughTabLabel: () => <span>Background</span>,
}));
vi.mock("@/components/ProviderDetailModal", () => ({
  ProviderDetailModal: () => null,
  providerStatusUrl: () => undefined,
}));

import { ProviderStatusIndicator } from "@/components/shell/provider-status/ProviderStatusIndicator";

function account(provider: string, profileId: string): ProviderAccountsMap["byProfile"][string] {
  return { provider, profileId, profileSource: "oauth", email: `${profileId}@example.test`, fetchedAt: Date.now() };
}

function accounts(): ProviderAccountsMap {
  const claude = account("anthropic", "anthropic:default");
  const chatgpt = account("openai-codex", "openai-codex:default");
  return {
    byProvider: { anthropic: claude, "openai-codex": chatgpt },
    byProfile: { "anthropic:default": claude, "openai-codex:default": chatgpt },
    providerIds: ["anthropic", "openai-codex"],
  };
}

function signedOut(): ProviderAccountIssue {
  return {
    profileId: "anthropic:default",
    provider: "anthropic",
    label: "default",
    reason: "auth",
    severity: "error",
    title: "Signed out",
    message: "This account's sign-in has expired.",
    action: "reconnect",
    actionLabel: "Reconnect",
    attention: true,
    credentialType: "oauth",
    source: "oauth_refresh",
  };
}

function renderReadout() {
  return render(
    <MemoryRouter>
      <div data-pill>
        <ProviderStatusIndicator variant="readout" />
      </div>
    </MemoryRouter>,
  );
}

const segment = () => document.querySelector<HTMLButtonElement>("[data-shell-corner-readout='providers']");

beforeEach(() => {
  localStorage.clear();
});

/** Hand the hooks their fixtures as stable objects for this test. */
function arrange({ accounts: map = null, issues = [] as ProviderAccountIssue[] }: { accounts?: ProviderAccountsMap | null; issues?: ProviderAccountIssue[] } = {}) {
  state.accountsHook = { data: map, loading: false, refetch: vi.fn() };
  state.health = { data: { updatedAt: 1, issues }, loading: false, refetch: vi.fn() };
}

afterEach(() => {
  cleanup();
});

describe("ProviderStatusIndicator readout", () => {
  it("renders nothing until the accounts have been read", () => {
    arrange();
    renderReadout();
    expect(segment()).toBeNull();
    expect(screen.queryByLabelText(/Provider status/)).toBeNull();
  });

  it("shows the plug glyph, the account count and a muted ok as a segment of the pill", () => {
    arrange({ accounts: accounts() });
    renderReadout();
    const trigger = segment()!;
    expect(trigger).not.toBeNull();
    expect(screen.getByLabelText("Provider status")).toBe(trigger);
    // A direct child of the pill: no wrapper, so the pill's edges reach it.
    expect(trigger.parentElement?.hasAttribute("data-pill")).toBe(true);
    expect(trigger.textContent).toBe("2ok");
    expect(trigger.querySelector("svg")).not.toBeNull();
    for (const cls of ["h-full", "gap-[7px]", "pl-[var(--seg-pl,11px)]", "pr-[var(--seg-pr,11px)]", "text-xs", "font-medium", "tabular-nums", "hover:bg-accent"]) {
      expect(trigger.className, cls).toContain(cls);
    }
    expect(trigger.className).not.toContain("rounded-full");
    expect(trigger.className).not.toContain("bg-destructive");
    expect(trigger.className).not.toContain("topbar-frost");
    const ok = screen.getByText("ok");
    expect(ok.className).toContain("text-muted-foreground");
    expect(ok.className).toContain("font-normal");
  });

  it("takes the red alert state with the alert count", () => {
    arrange({ accounts: accounts(), issues: [signedOut()] });
    renderReadout();
    const trigger = segment()!;
    expect(trigger.textContent).toBe("1alert");
    expect(trigger.className).toContain("bg-destructive");
    expect(trigger.className).toContain("text-destructive-foreground");
    expect(trigger.className).toContain("hover:bg-destructive/90");
    expect(trigger.className).not.toContain("hover:bg-accent");
    expect(screen.getByText("alert").className).toContain("text-destructive-foreground");
    expect(screen.getByLabelText("Provider status (1 alert)")).toBe(trigger);
    // The fill is the whole alert: no ripple, whose ring stood 2px outside a
    // middle segment as a square above and below the round pill.
    expect(trigger.querySelector("[data-alert-ripple]")).toBeNull();
    expect(trigger.className).not.toContain("alert-bell-flash");
  });

  it("is the round plug control in its corner variant, the form a phone shows, with a finger's reach", () => {
    arrange({ accounts: accounts() });
    render(
      <MemoryRouter>
        <ProviderStatusIndicator variant="corner" />
      </MemoryRouter>,
    );
    const trigger = screen.getByLabelText("Provider status");
    expect(trigger.className).toContain("shell-float");
    expect(trigger.className).toContain("w-8");
    // The plug the segment and the corner's menu show, at the row's stroke.
    const glyph = trigger.querySelector("svg")!;
    expect(glyph.getAttribute("class")).toContain("lucide-plug");
    expect(glyph.getAttribute("stroke-width")).toBe("1.75");
    expect(trigger.querySelector("[data-shell-touch-reach]")).not.toBeNull();
  });

  it("rings and shakes the round control for a new or changed alert, and stops when it is opened (B50)", () => {
    arrange({ accounts: accounts() });
    // A fresh element each time: React skips a rerender of the same one.
    const tree = () => (
      <MemoryRouter>
        <ProviderStatusIndicator variant="corner" />
      </MemoryRouter>
    );
    const { rerender } = render(tree());
    const ripple = () => document.querySelector<HTMLElement>("[data-alert-ripple]");
    const shake = () => document.querySelector<HTMLElement>(".alert-bell-icon-flash");
    expect(ripple()).toBeNull();

    // An alert appears: the ring and the shake, each a finite CSS animation
    // (index.css: three iterations), the ring its own span in the control.
    arrange({ accounts: accounts(), issues: [signedOut()] });
    rerender(tree());
    const trigger = screen.getByLabelText("Provider status (1 alert)");
    expect(trigger.className).toContain("bg-destructive");
    expect(trigger.className).not.toContain("alert-bell-flash");
    expect(ripple()).not.toBeNull();
    expect(ripple()!.className).toBe("alert-bell-ripple");
    expect(trigger.contains(ripple())).toBe(true);
    expect(shake()).not.toBeNull();
    const firstRipple = ripple();
    const firstShake = shake();

    // The alert changes: both are new elements, so the three beats replay.
    arrange({ accounts: accounts(), issues: [{ ...signedOut(), title: "Session revoked" }] });
    rerender(tree());
    expect(ripple()).not.toBeNull();
    expect(ripple()).not.toBe(firstRipple);
    expect(shake()).not.toBe(firstShake);

    // Between replays the control simply stays red: the motion is finite in
    // CSS (three iterations), the red fill is state. Opening the panel
    // acknowledges the alert, and nothing animates any more.
    expect(trigger.className).toContain("bg-destructive");
    fireEvent.click(trigger);
    expect(ripple()).toBeNull();
    expect(shake()).toBeNull();
  });

  it("opens the status panel below the segment, rounded, as the corner's round trigger does", async () => {
    arrange({ accounts: accounts() });
    renderReadout();
    fireEvent.click(segment()!);
    const tabs = await screen.findByRole("tablist", { name: "Provider status" });
    expect(tabs).toBeTruthy();
    const panel = document.querySelector<HTMLElement>("[data-header-popover]")!;
    expect(panel).not.toBeNull();
    expect(panel.hasAttribute("data-shell-corner")).toBe(true);
    expect(panel.className).not.toContain("rounded-t-none");
    expect(segment()!.getAttribute("data-state")).toBe("open");
    // The corner's nub (B45), which Radix draws just outside the content: the
    // content does not clip, the tabs inside clip at the panel's rounding.
    expect(panel.querySelector("[data-popup-arrow]")).not.toBeNull();
    expect(panel.className).not.toContain("overflow-hidden");
    expect(tabs.closest<HTMLElement>("[data-header-popover] > div")!.className).toContain("rounded-[inherit]");
  });
});
