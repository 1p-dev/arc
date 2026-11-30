import { existsSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { KNOWN_PROVIDERS, USER_ADDRESS_PROVIDER_CARDS } from "../../runtime/src/agents/providers/known-providers.js";
import { PROVIDER_LOGOS, PROVIDERS_WITHOUT_LOGO } from "../../ui/src/lib/providerLogos.js";

/**
 * Every real connect card names its provider's logo, and the file is in the UI.
 *
 * The cards are declared in the runtime (KNOWN_PROVIDERS and
 * USER_ADDRESS_PROVIDER_CARDS) and drawn by the UI from ui/public. The UI's
 * own logo test cannot import the runtime, because the UI image carries none,
 * so the check across the two lives here.
 */

const PUBLIC_DIR = path.resolve(__dirname, "..", "..", "ui", "public");

const allCards: Array<readonly [string, string | undefined]> = [
  ...Object.values(KNOWN_PROVIDERS)
    .filter((known) => known.card)
    .map((known) => [known.id, known.card?.logo] as const),
  ...Object.entries(USER_ADDRESS_PROVIDER_CARDS).map(([id, card]) => [id, card.logo] as const),
];

const cards = allCards.filter(([id]) => !(id in PROVIDERS_WITHOUT_LOGO));
const logoless = allCards.filter(([id]) => id in PROVIDERS_WITHOUT_LOGO);

describe("the runtime's connect cards", () => {
  it("include some cards", () => {
    expect(cards.length).toBeGreaterThan(0);
  });

  // Amazon Bedrock: AWS's terms do not cover its marks in a product interface.
  // CLIProxyAPI: the operator's own router, with no bundled brand mark.
  it.each(logoless)("%s shows initials on purpose, so its card names no logo and the UI has none", (provider, logo) => {
    expect(logo, `${provider} is listed as logo-less but its card names one`).toBeUndefined();
    expect(PROVIDER_LOGOS[provider], `${provider} is listed as logo-less but the UI has a logo`).toBeUndefined();
  });

  it.each(cards)("%s names its provider's logo, and the file exists", (provider, logo) => {
    const uiLogo = PROVIDER_LOGOS[provider]?.src;
    expect(uiLogo, `${provider} has no entry in PROVIDER_LOGOS`).toBeDefined();
    if (uiLogo?.startsWith("/provider-logos/")) {
      expect(logo, `${provider}'s card names no logo`).toBeDefined();
      const src = `/provider-logos/${logo}`;
      expect(src).toBe(uiLogo);
      expect(existsSync(path.join(PUBLIC_DIR, src)), `${src} does not exist`).toBe(true);
    } else {
      // Root-level platform assets (such as Player One's own `/icon-192.png`) are
      // resolved from PROVIDER_LOGOS directly rather than under `/provider-logos/`.
      expect(logo, `${provider}'s UI logo ${uiLogo} is not under /provider-logos/`).toBeUndefined();
      expect(existsSync(path.join(PUBLIC_DIR, uiLogo as string)), `${uiLogo} does not exist`).toBe(true);
    }
  });
});
