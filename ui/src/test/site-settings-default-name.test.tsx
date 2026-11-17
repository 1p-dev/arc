import { render, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The product is Arc (17 Nov 2026). A site that never chose a name carries the
 * product's name of the day: "Easy" and then "Player One" were stored by older
 * Branding saves. The runtime now reads those as Arc, but an older runtime
 * still sends them, so the UI reads them as the default too: the sidebar, the
 * share metas and the sender label of a runtime message all say Arc, and a name
 * the operator chose is kept.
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

import { SiteSettingsProvider, useSiteName, useSiteSettings } from "@/contexts/SiteSettingsContext";

let latest: ReturnType<typeof useSiteSettings> | null = null;
let latestName = "";

function Probe() {
  latest = useSiteSettings();
  latestName = useSiteName();
  return null;
}

function serveSiteName(siteName: unknown) {
  gateway.request.mockImplementation(async () => ({
    ok: true,
    payload: { settings: { siteName, siteDescription: "Example", updatedAt: 1 } },
  }));
}

async function readSite() {
  render(
    <SiteSettingsProvider>
      <Probe />
    </SiteSettingsProvider>,
  );
  await waitFor(() => expect(latest?.ready).toBe(true));
}

beforeEach(() => {
  latest = null;
  latestName = "";
  gateway.request.mockReset();
});

describe("the site name the UI shows", () => {
  it("is Arc before the runtime has answered", () => {
    serveSiteName("Acme Desk");
    render(
      <SiteSettingsProvider>
        <Probe />
      </SiteSettingsProvider>,
    );
    expect(latest?.settings.siteName).toBe("Arc");
    expect(latestName).toBe("Arc");
  });

  it("is Arc for a site stored as Player One or Easy, and for a blank name", async () => {
    for (const stored of ["Player One", "  Player One  ", "Easy", "", "   ", undefined]) {
      serveSiteName(stored);
      await readSite();
      expect(latest?.settings.siteName, JSON.stringify(stored)).toBe("Arc");
      expect(latestName, JSON.stringify(stored)).toBe("Arc");
      document.body.innerHTML = "";
      latest = null;
    }
  });

  it("is the operator's own name when they chose one", async () => {
    serveSiteName("Acme Desk");
    await readSite();
    expect(latest?.settings.siteName).toBe("Acme Desk");
    expect(latestName).toBe("Acme Desk");
  });
});
