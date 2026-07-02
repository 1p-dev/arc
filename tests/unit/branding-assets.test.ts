/**
 * Unit tests for the branding asset pipeline (plugin/src/branding/).
 *
 * sharp is provided by the gateway image at runtime and is not installed in the
 * tests workspace, so the transcode layer is mocked with a chainable stub. That
 * keeps these tests on the orchestration logic we own — materialise's atomic
 * writes, the clear-on-no-logo path, the reconcile hash skip, manifest shape,
 * dataURL decoding, and the traversal guard — without a native dependency.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as os from "os";
import * as path from "path";
import { promises as fs } from "fs";

// Mock sharp before importing anything that pulls in transcode.ts. The stub is
// chainable (resize().png().toBuffer()) and tags its output so we can assert a
// derivative was actually produced from the master.
vi.mock("sharp", () => {
  const make = () => {
    const api: Record<string, unknown> = {};
    api.resize = () => api;
    api.composite = () => api;
    api.png = () => api;
    api.webp = () => api;
    api.toBuffer = async () => Buffer.from("FAKEPNG");
    return api;
  };
  return { default: () => make() };
});

import { buildWebManifest } from "../../plugin/src/branding/manifest.js";
import { decodeDataUrl, brandSourceFromSettings } from "../../plugin/src/branding/source.js";
import { brandingFile } from "../../plugin/src/branding/paths.js";
import { materialiseBranding, readBrandingIndex, brandSourceHash } from "../../plugin/src/branding/materialise.js";
import { toClientSettings } from "../../plugin/src/site-settings.js";
import { reconcileBranding } from "../../plugin/src/branding/reconcile.js";
import { ICONS, MASTER_FILE, MANIFEST_FILE, INDEX_FILE, ICO_FILE, BRANDING_DIRNAME } from "../../plugin/src/branding/spec.js";

const PNG_DATA_URL = "data:image/png;base64,iVBORw0KGgo="; // tiny, contents irrelevant (sharp mocked)

async function makeTmpDir(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), "branding-test-"));
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

describe("branding/manifest", () => {
  it("emits raster icons + the chosen theme colour when a logo exists", () => {
    const m = buildWebManifest({
      siteName: "Meadow",
      siteDescription: "desc",
      themeColor: "#202451",
      version: 42,
      hasLogo: true,
    });
    expect(m.name).toBe("Meadow");
    expect(m.theme_color).toBe("#202451");
    const icons = m.icons as Array<{ src: string; type: string }>;
    expect(icons.map((i) => i.type)).toEqual(["image/png", "image/png", "image/png"]);
    expect(icons.every((i) => i.src.includes("?v=42"))).toBe(true);
  });

  it("falls back to the SVG initial + default theme when there is no logo", () => {
    const m = buildWebManifest({ siteName: "Easy", siteDescription: "d", version: 0, hasLogo: false });
    const icons = m.icons as Array<{ type: string }>;
    expect(icons).toHaveLength(1);
    expect(icons[0].type).toBe("image/svg+xml");
    expect(m.theme_color).toBe("#0099ff");
  });
});

describe("branding/source", () => {
  it("decodes a base64 dataURL into bytes", () => {
    expect(decodeDataUrl(PNG_DATA_URL)?.length).toBeGreaterThan(0);
  });

  it("returns null for non-dataURLs and empty input", () => {
    expect(decodeDataUrl(undefined)).toBeNull();
    expect(decodeDataUrl("https://example.com/x.png")).toBeNull();
    expect(decodeDataUrl("data:image/png;base64,")).toBeNull();
  });

  it("maps settings into a brand source, decoding the logo and stamping version", () => {
    const src = brandSourceFromSettings({
      siteName: "Meadow",
      siteDescription: "desc",
      accentColor: "#202451",
      siteLogoDataUrl: PNG_DATA_URL,
      updatedAt: 1234,
    });
    expect(src.siteName).toBe("Meadow");
    expect(src.accentColor).toBe("#202451");
    expect(src.version).toBe(1234);
    expect(src.logo).toBeInstanceOf(Buffer);
  });
});

describe("branding/materialise", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await makeTmpDir();
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("writes the master, every derivative, the manifest, and the index", async () => {
    const src = brandSourceFromSettings({
      siteName: "Meadow",
      siteDescription: "desc",
      accentColor: "#202451",
      siteLogoDataUrl: PNG_DATA_URL,
      updatedAt: 7,
    });
    const index = await materialiseBranding(dir, src);

    expect(await exists(brandingFile(dir, MASTER_FILE))).toBe(true);
    for (const icon of ICONS) {
      expect(await exists(brandingFile(dir, icon.file))).toBe(true);
    }
    expect(await exists(brandingFile(dir, ICO_FILE))).toBe(true);
    const manifest = JSON.parse(await fs.readFile(brandingFile(dir, MANIFEST_FILE), "utf-8"));
    expect(manifest.name).toBe("Meadow");
    expect(manifest.theme_color).toBe("#202451");

    expect(index.hasLogo).toBe(true);
    expect(index.sourceHash).toBe(brandSourceHash(src));
    const onDisk = await readBrandingIndex(dir);
    expect(onDisk?.sourceHash).toBe(index.sourceHash);
  });

  it("clears stale rasters and writes an SVG-icon manifest when no logo is set", async () => {
    // First materialise with a logo so derivatives exist...
    await materialiseBranding(
      dir,
      brandSourceFromSettings({ siteName: "X", siteDescription: "d", siteLogoDataUrl: PNG_DATA_URL, updatedAt: 1 }),
    );
    expect(await exists(brandingFile(dir, MASTER_FILE))).toBe(true);

    // ...then materialise without one: the rasters are removed.
    const index = await materialiseBranding(
      dir,
      brandSourceFromSettings({ siteName: "X", siteDescription: "d", updatedAt: 2 }),
    );
    expect(await exists(brandingFile(dir, MASTER_FILE))).toBe(false);
    for (const icon of ICONS) {
      expect(await exists(brandingFile(dir, icon.file))).toBe(false);
    }
    expect(await exists(brandingFile(dir, ICO_FILE))).toBe(false);
    expect(index.hasLogo).toBe(false);
    const manifest = JSON.parse(await fs.readFile(brandingFile(dir, MANIFEST_FILE), "utf-8"));
    expect(manifest.icons[0].type).toBe("image/svg+xml");
  });

  it("writes assets under the branding subdir, not the state root", async () => {
    await materialiseBranding(
      dir,
      brandSourceFromSettings({ siteName: "X", siteDescription: "d", siteLogoDataUrl: PNG_DATA_URL, updatedAt: 1 }),
    );
    expect(await exists(path.join(dir, BRANDING_DIRNAME, INDEX_FILE))).toBe(true);
  });
});

describe("branding/reconcile", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await makeTmpDir();
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("regenerates when stale and no-ops when the source hash matches", async () => {
    const src = brandSourceFromSettings({
      siteName: "Meadow",
      siteDescription: "desc",
      siteLogoDataUrl: PNG_DATA_URL,
      updatedAt: 9,
    });

    const first = await reconcileBranding(dir, src);
    expect(first.regenerated).toBe(true);

    const second = await reconcileBranding(dir, src);
    expect(second.regenerated).toBe(false);

    // A real change (different accent) forces regeneration again.
    const changed = brandSourceFromSettings({
      siteName: "Meadow",
      siteDescription: "desc",
      accentColor: "#ff0000",
      siteLogoDataUrl: PNG_DATA_URL,
      updatedAt: 10,
    });
    const third = await reconcileBranding(dir, changed);
    expect(third.regenerated).toBe(true);
  });
});

describe("branding/paths traversal guard", () => {
  it("collapses directory components in a requested filename", () => {
    const resolved = brandingFile("/state", "../../openclaw.json");
    expect(resolved.endsWith(path.join("/state", BRANDING_DIRNAME, "openclaw.json"))).toBe(true);
    expect(resolved).not.toContain("..");
  });
});

describe("site-settings/toClientSettings", () => {
  // Pins the wire/echo invariant: this shape goes over the settings RPC AND is
  // echoed at the unauthenticated /__branding__/settings.json (the login
  // screen brands itself from it pre-auth) — image dataURLs must never leave,
  // and the has* flags must reflect the materialised index when present.
  it("strips image dataURLs and derives has* flags from the dataURLs when no index exists", () => {
    const client = toClientSettings(
      {
        siteName: "Meadow",
        siteDescription: "desc",
        userName: "Op",
        siteLogoDataUrl: PNG_DATA_URL,
        topbarLogoDataUrl: PNG_DATA_URL,
        updatedAt: 7,
      },
      null,
    );
    expect(client.hasSiteLogo).toBe(true);
    expect(client.hasTopbarLogo).toBe(true);
    expect(client.hasUserAvatar).toBe(false);
    expect(client.siteLogoDataUrl).toBeUndefined();
    expect(client.topbarLogoDataUrl).toBeUndefined();
    expect(client.userAvatarDataUrl).toBeUndefined();
    expect(client.updatedAt).toBe(7);
  });

  it("prefers the materialised index over dataURL presence", () => {
    const client = toClientSettings(
      {
        siteName: "Meadow",
        siteDescription: "desc",
        userName: "Op",
        siteLogoDataUrl: PNG_DATA_URL,
      },
      { hasLogo: false, hasTopbarLogo: false, hasUserAvatar: true } as any,
    );
    expect(client.hasSiteLogo).toBe(false);
    expect(client.hasUserAvatar).toBe(true);
  });
});
