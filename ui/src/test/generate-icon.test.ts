import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { updateAppIcons } from "@/lib/generate-icon";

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
