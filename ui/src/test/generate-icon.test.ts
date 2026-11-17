import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PRODUCT_APPLE_TOUCH_ICON_URL,
  PRODUCT_FAVICON_URL,
  updateAppIcons,
} from "@/lib/generate-icon";
import { DEFAULT_SITE_NAME, isDefaultSiteName } from "@/lib/default-site-name";

// Every Branding save on an older build stored the product's name of the day as
// the site name ("Easy" under ruling 45, then "Player One"). Such a site never
// chose a name, so it keeps the product's icon, as
// runtime/src/branding/defaults.ts decides on the server.
describe("the default site name", () => {
  it("is Arc, and the two names before it still count as the default, and nothing else", () => {
    expect(DEFAULT_SITE_NAME).toBe("Arc");
    for (const name of ["", "Arc", "  Arc  ", "Player One", "  Player One  ", "Easy", " Easy "]) {
      expect(isDefaultSiteName(name), name).toBe(true);
    }
    for (const name of ["Acme", "Easy Co", "easy", "Player Two", "Player One Co", "Arcade"]) {
      expect(isDefaultSiteName(name), name).toBe(false);
    }
  });
});

describe("updateAppIcons independent branding assets", () => {
  beforeEach(() => {
    document.head.innerHTML = [
      '<meta property="og:image" content="">',
      '<meta name="twitter:image" content="">',
      '<meta name="apple-mobile-web-app-title" content="">',
    ].join("");
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("uses hosted square icons and the hosted display-logo share image independently", async () => {
    await updateAppIcons(
      "Acme",
      "Description",
      true,
      "https://gateway.test/__branding__",
      "42",
      true,
    );

    expect(document.querySelector<HTMLLinkElement>('link[rel="icon"]')?.href)
      .toBe("https://gateway.test/__branding__/favicon.png?v=42");
    expect(document.querySelector<HTMLLinkElement>('link[rel="shortcut icon"]')?.href)
      .toBe("https://gateway.test/__branding__/favicon.ico?v=42");
    expect(document.querySelector<HTMLLinkElement>('link[rel="apple-touch-icon"]')?.href)
      .toBe("https://gateway.test/__branding__/apple-touch-icon.png?v=42");
    expect(document.querySelector<HTMLMetaElement>('meta[property="og:image"]')?.content)
      .toBe("https://gateway.test/__branding__/og.svg?v=42");
  });

  it("gives a default-named site with no icon of its own the product's PNG icons, on every icon link", async () => {
    // index.html links two icons; both must move, or the browser may keep the old one.
    document.head.insertAdjacentHTML(
      "beforeend",
      '<link rel="icon" href="/__branding__/favicon.ico" sizes="any"><link rel="icon" href="/__branding__/favicon.png" type="image/png">',
    );
    const getContext = vi.spyOn(HTMLCanvasElement.prototype, "getContext");

    for (const siteName of ["Arc", "Player One", "", "Easy"]) {
      await updateAppIcons(siteName, "Description", false, "https://gateway.test/__branding__", "44", true);

      const icons = [...document.querySelectorAll<HTMLLinkElement>('link[rel="icon"]')];
      expect(icons, siteName).toHaveLength(2);
      for (const icon of icons) {
        expect(icon.getAttribute("href"), siteName).toBe(PRODUCT_FAVICON_URL);
        expect(icon.type, siteName).toBe("image/png");
      }
      expect(document.querySelector<HTMLLinkElement>('link[rel="shortcut icon"]')?.getAttribute("href")).toBe(PRODUCT_FAVICON_URL);
      expect(document.querySelector<HTMLLinkElement>('link[rel="apple-touch-icon"]')?.getAttribute("href"))
        .toBe(PRODUCT_APPLE_TOUCH_ICON_URL);
    }
    // The product's icons are files, so nothing is drawn on a canvas for them.
    expect(getContext).not.toHaveBeenCalled();
    expect(PRODUCT_FAVICON_URL).toBe("/favicon.png");
    expect(PRODUCT_APPLE_TOUCH_ICON_URL).toBe("/apple-touch-icon.png");
  });

  it("keeps a default-named site's own uploaded icon ahead of the product's", async () => {
    await updateAppIcons("Arc", "Description", true, "https://gateway.test/__branding__", "45", true);

    expect(document.querySelector<HTMLLinkElement>('link[rel="icon"]')?.href)
      .toBe("https://gateway.test/__branding__/favicon.png?v=45");
    expect(document.querySelector<HTMLLinkElement>('link[rel="apple-touch-icon"]')?.href)
      .toBe("https://gateway.test/__branding__/apple-touch-icon.png?v=45");
  });

  it("keeps the hosted display logo for sharing when no custom app icon exists", async () => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage: vi.fn(),
    } as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue("data:image/png;base64,fallback");
    vi.stubGlobal("Image", class {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(_value: string) {
        queueMicrotask(() => this.onload?.());
      }
    });

    await updateAppIcons(
      "Acme",
      "Description",
      false,
      "https://gateway.test/__branding__",
      "43",
      true,
    );

    expect(document.querySelector<HTMLLinkElement>('link[rel="icon"]')?.type).toBe("image/svg+xml");
    expect(document.querySelector<HTMLLinkElement>('link[rel="icon"]')?.href).toContain("data:image/svg+xml");
    expect(document.querySelector<HTMLMetaElement>('meta[property="og:image"]')?.content)
      .toBe("https://gateway.test/__branding__/og.svg?v=43");
  });
});
