import { act, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Branding's three colours (Topbar, Topbar icons, Accent) were retired on
 * 2026-10-13 (private-repo/1p/plans/ui-shell/ B66). A runtime that has not upgraded yet
 * still returns them, and a device that once picked a Topbar icons colour
 * still has the old localStorage stopgap's key. Neither may reach the UI's
 * settings, and a save sends only what the caller passed.
 */

const gateway = vi.hoisted(() => ({
  request: vi.fn(),
  httpBaseUrl: "",
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => gateway,
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));
vi.mock("@/lib/generate-icon", () => ({ updateAppIcons: vi.fn() }));

import { SiteSettingsProvider, useSiteSettings, type SiteSettings } from "@/contexts/SiteSettingsContext";

const RETIRED = ["topbarColor", "accentColor", "topbarIconColor"] as const;

const OLD_RUNTIME_SETTINGS = {
  siteName: "Acme",
  siteDescription: "Example",
  topbarColor: "#0b1b3a",
  accentColor: "#5354D8",
  topbarIconColor: "#ffffff",
  hasSiteLogo: false,
  hasSiteIcon: false,
  hasTopbarLogo: false,
  updatedAt: 1,
};

let latest: ReturnType<typeof useSiteSettings> | null = null;

function Probe() {
  latest = useSiteSettings();
  return null;
}

beforeEach(() => {
  latest = null;
  gateway.request.mockReset();
  gateway.request.mockImplementation(async (method: string) => ({
    ok: true,
    payload: { settings: method === "site.settings.get" ? OLD_RUNTIME_SETTINGS : { ...OLD_RUNTIME_SETTINGS, updatedAt: 2 } },
  }));
  try {
    window.localStorage.setItem("player-one:topbar-icon-color", "#ff00ff");
  } catch {
    /* storage refused: the read side has nothing to pick up either */
  }
});

afterEach(() => {
  try {
    window.localStorage.removeItem("player-one:topbar-icon-color");
  } catch {
    /* nothing to clean */
  }
});

describe("the retired Branding colours in the UI's site settings", () => {
  it("drops colour keys an older runtime still returns, and ignores the old localStorage stopgap", async () => {
    render(
      <SiteSettingsProvider>
        <Probe />
      </SiteSettingsProvider>,
    );

    await waitFor(() => expect(latest?.ready).toBe(true));
    expect(latest?.settings.siteName).toBe("Acme");
    for (const key of RETIRED) {
      expect(latest?.settings as unknown as Record<string, unknown>).not.toHaveProperty(key);
    }
  });

  it("sends a save as given, and keeps colour keys out of the saved echo too", async () => {
    render(
      <SiteSettingsProvider>
        <Probe />
      </SiteSettingsProvider>,
    );
    await waitFor(() => expect(latest?.ready).toBe(true));

    await act(async () => {
      await latest?.update({ siteName: "Acme Two" } satisfies Partial<SiteSettings>);
    });

    const setCall = gateway.request.mock.calls.find(([method]) => method === "site.settings.set");
    expect(setCall?.[1]).toEqual({ settings: { siteName: "Acme Two" } });
    expect(latest?.settings.updatedAt).toBe(2);
    for (const key of RETIRED) {
      expect(latest?.settings as unknown as Record<string, unknown>).not.toHaveProperty(key);
    }
    // The stopgap no longer writes either: the key is exactly what this test left.
    expect(window.localStorage.getItem("player-one:topbar-icon-color")).toBe("#ff00ff");
  });
});
