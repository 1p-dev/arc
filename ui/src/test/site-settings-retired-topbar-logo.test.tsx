import { act, render, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Branding's topbar wordmark was retired on 2026-10-13 (private-repo/1p/plans/ui-shell/
 * B69): there is no top bar to show it. A runtime that has not upgraded yet
 * still sends `hasTopbarLogo`, and an older one the `topbarLogoDataUrl`
 * itself. Neither may reach the UI's settings, and the context offers no
 * `topbarLogoUrl`, so nothing can request `/__branding__/topbar-logo.png`.
 */

const gateway = vi.hoisted(() => ({
  request: vi.fn(),
  httpBaseUrl: "https://acme.example",
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => gateway,
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));
vi.mock("@/lib/generate-icon", () => ({ updateAppIcons: vi.fn() }));

import { SiteSettingsProvider, useSiteSettings } from "@/contexts/SiteSettingsContext";

const RETIRED = ["topbarLogoDataUrl", "hasTopbarLogo"] as const;

const OLD_RUNTIME_SETTINGS = {
  siteName: "Acme",
  siteDescription: "Example",
  topbarLogoDataUrl: "data:image/png;base64,iVBORw0KGgo=",
  hasSiteLogo: true,
  hasSiteIcon: false,
  hasTopbarLogo: true,
  updatedAt: 5,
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
    payload: { settings: method === "site.settings.get" ? OLD_RUNTIME_SETTINGS : { ...OLD_RUNTIME_SETTINGS, updatedAt: 6 } },
  }));
});

function expectNoWordmark(): void {
  const settings = latest?.settings as unknown as Record<string, unknown>;
  for (const key of RETIRED) {
    expect(settings, key).not.toHaveProperty(key);
  }
  expect(latest).not.toHaveProperty("topbarLogoUrl");
  expect(JSON.stringify(latest)).not.toContain("topbar-logo");
}

describe("the retired topbar wordmark in the UI's site settings", () => {
  it("drops the wordmark an older runtime still sends, and offers no URL for it", async () => {
    render(
      <SiteSettingsProvider>
        <Probe />
      </SiteSettingsProvider>,
    );

    await waitFor(() => expect(latest?.ready).toBe(true));
    expect(latest?.settings.siteName).toBe("Acme");
    // The display logo beside it still resolves, so the URLs are being built.
    expect(latest?.siteLogoUrl).toBe("https://acme.example/__branding__/logo.png?v=5");
    expectNoWordmark();
  });

  it("keeps the wordmark out of the optimistic settings and the saved echo", async () => {
    render(
      <SiteSettingsProvider>
        <Probe />
      </SiteSettingsProvider>,
    );
    await waitFor(() => expect(latest?.ready).toBe(true));

    // Hold the save's reply, so the optimistic copy can be read first.
    let release: (() => void) | undefined;
    gateway.request.mockImplementation(async (method: string) => {
      if (method === "site.settings.set") {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      }
      return { ok: true, payload: { settings: { ...OLD_RUNTIME_SETTINGS, siteName: "Acme Two", updatedAt: 6 } } };
    });

    // An older caller that still names it: the runtime ignores the key, and
    // the UI's own copy never holds it, before or after the reply.
    let pending: Promise<void> | undefined;
    act(() => {
      pending = latest?.update({ siteName: "Acme Two", topbarLogoDataUrl: "data:image/png;base64,AA==" } as never);
    });
    expect(latest?.settings.siteName).toBe("Acme Two");
    expect(latest?.settings.updatedAt).toBe(5);
    expectNoWordmark();

    await waitFor(() => expect(release).toBeDefined());
    await act(async () => {
      release?.();
      await pending;
    });
    expect(latest?.settings.updatedAt).toBe(6);
    expectNoWordmark();
  });
});
