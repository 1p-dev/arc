import * as crypto from "crypto";
import { promises as fs } from "fs";
import * as os from "os";
import * as path from "path";
import { fileURLToPath } from "url";
/**
 * Unit tests for the branding asset pipeline (runtime/src/branding/).
 *
 * sharp is provided by the gateway image at runtime and is not installed in the
 * tests workspace, so the transcode layer is mocked with a chainable stub. That
 * keeps these tests on the orchestration logic we own — materialise's atomic
 * writes, the clear-on-no-logo path, the reconcile hash skip, manifest shape,
 * dataURL decoding, and the traversal guard — without a native dependency.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

const sharpControl = vi.hoisted(() => ({ fail: false }));

// Stub the TRANSCODE module, not `sharp` itself.
//
// This suite used to mock "sharp", and that mock was silently inert: while
// transcode.ts lived in the plugin it loaded sharp through
// `import("sharp" as string)`, and a cast specifier is an expression rather
// than a string literal, so Vitest could not rewrite it to the mock. The real
// import then failed to resolve from the plugin directory, `sharpAvailable()`
// came back false, and every case below passed through the un-resized fallback
// path -- green, and testing the degraded branch rather than the intended one.
// Moving the module into the runtime made `import("sharp")` an ordinary literal
// that resolves for real, which is what surfaced it: real sharp rejected the
// one-line stub PNG these fixtures carry.
//
// So the stub goes one level up, on the module that owns the sharp dependency,
// reached by a relative path this project definitely transforms. These cases
// are about `materialise` and `reconcile` -- which derivatives get written, and
// what happens when transcoding fails -- so the transcoder is exactly the right
// seam to hold still. `sharpControl.fail` keeps its meaning.
vi.mock("../../runtime/src/branding/transcode.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/branding/transcode.js")>()),
  sharpAvailable: async () => !sharpControl.fail,
  compressMaster: async () => {
    if (sharpControl.fail) throw new Error("sharp test failure");
    return Buffer.from("FAKEPNG");
  },
  renderIcon: async () => {
    if (sharpControl.fail) throw new Error("sharp test failure");
    return Buffer.from("FAKEPNG");
  },
  buildIco: async () => {
    if (sharpControl.fail) throw new Error("sharp test failure");
    return Buffer.from("FAKEICO");
  },
}));

import { ogSvg } from "../../runtime/src/branding/defaults.js";
import { createBrandingHttpHandler } from "../../runtime/src/branding/http-handler.js";
import { buildWebManifest } from "../../runtime/src/branding/manifest.js";
import { materialiseBranding, readBrandingIndex, brandSourceHash } from "../../runtime/src/branding/materialise.js";
import { brandingFile } from "../../runtime/src/branding/paths.js";
import { reconcileBranding } from "../../runtime/src/branding/reconcile.js";
import { decodeDataUrl, brandSourceFromSettings } from "../../runtime/src/branding/source.js";
import {
  ICONS,
  MASTER_FILE,
  MANIFEST_FILE,
  INDEX_FILE,
  ICO_FILE,
  BRANDING_DIRNAME,
  LEGACY_USER_AVATAR_FILE,
  LEGACY_TOPBAR_LOGO_FILE,
  DEFAULT_THEME_COLOR,
  PRODUCT_MANIFEST_ICONS,
} from "../../runtime/src/branding/spec.js";
import { LEGACY_DEFAULT_SITE_NAMES } from "../../runtime/src/canon/legacy-names.js";
import { readSiteSettings, toClientSettings, writeSiteSettings } from "../../runtime/src/platform/site-settings.js";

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
  it("emits raster icons + the page-neutral theme colour when icon assets exist", () => {
    const m = buildWebManifest({
      siteName: "Meadow",
      siteDescription: "desc",
      version: 42,
      hasIconAssets: true,
    });
    expect(m.name).toBe("Meadow");
    // Branding's colours were retired on 2026-10-13 (private-repo/1p/plans/ui-shell/ B66):
    // every tenant's manifest wears the light page neutral.
    expect(m.theme_color).toBe(DEFAULT_THEME_COLOR);
    const icons = m.icons as Array<{ src: string; type: string }>;
    expect(icons.map((i) => i.type)).toEqual(["image/png", "image/png", "image/png"]);
    expect(icons.every((i) => i.src.includes("?v=42"))).toBe(true);
  });

  it("falls back to the SVG initial + default theme for a named site with no icon assets", () => {
    const m = buildWebManifest({
      siteName: "Acme",
      siteDescription: "d",
      version: 0,
      hasIconAssets: false,
    });
    const icons = m.icons as Array<{ src: string; type: string }>;
    expect(icons).toHaveLength(1);
    expect(icons[0].type).toBe("image/svg+xml");
    expect(icons[0].src).toBe("/__branding__/icon.svg?v=0");
    // The light page neutral (#873, B66), for the launch screen as well. The
    // header's navy this used to expect was retired with the header.
    expect(DEFAULT_THEME_COLOR).toBe("#fcfcfa");
    expect(m.theme_color).toBe(DEFAULT_THEME_COLOR);
    expect(m.background_color).toBe(DEFAULT_THEME_COLOR);
  });

  it("lists the product's PNG icons from the UI for a default-named site with no icon of its own", () => {
    // The operator's approved red logomark, built into ui/public: the installed
    // app wears it, not the drawn /__branding__/icon.svg.
    for (const siteName of ["", "Arc", "  Arc  ", "Player One", "  Player One  ", ...LEGACY_DEFAULT_SITE_NAMES]) {
      const m = buildWebManifest({ siteName, siteDescription: "d", version: 7, hasIconAssets: false });
      expect(m.icons, siteName).toEqual([
        { src: "/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
        { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
        { src: "/icon-maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
      ]);
    }
  });

  it("keeps a default-named site's own uploaded icon ahead of the product's", () => {
    const m = buildWebManifest({ siteName: "Arc", siteDescription: "d", version: 8, hasIconAssets: true });
    const icons = m.icons as Array<{ src: string }>;
    expect(icons.map((i) => i.src)).toEqual(
      ICONS.filter((i) => i.purpose).map((i) => `/__branding__/${i.file}?v=8`),
    );
  });

  it("names product icons the UI ships, at the sizes it states", async () => {
    // A PNG's IHDR: width and height at bytes 16 and 20, colour type at 25
    // (6 carries alpha, 2 does not).
    for (const icon of PRODUCT_MANIFEST_ICONS) {
      const png = await fs.readFile(fileURLToPath(new URL(`../../ui/public${icon.src}`, import.meta.url)));
      expect(png.subarray(1, 4).toString("ascii"), icon.src).toBe("PNG");
      expect(`${png.readUInt32BE(16)}x${png.readUInt32BE(20)}`, icon.src).toBe(icon.sizes);
      // A maskable icon fills its square; the others are padded with transparency.
      expect(png[25], icon.src).toBe(icon.purpose === "maskable" ? 2 : 6);
    }
  });
});

describe("branding/http fallback manifest", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await makeTmpDir();
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("serves the page neutral before the first materialise, whatever colour a stale reader still passes", async () => {
    // No manifest on disk, so the handler builds one from the meta. The meta
    // carried the topbar colour until Branding's colours were retired (B66).
    const handler = createBrandingHttpHandler(
      dir,
      async () =>
        ({
          siteName: "Acme",
          siteDescription: "desc",
          topbarColor: "#202451",
          accentColor: "#5354d8",
          version: 3,
          hasLogo: false,
          hasIconAssets: false,
        }) as never,
    );
    let status = 0;
    let body = "";
    const res = {
      writeHead: (code: number) => {
        status = code;
      },
      end: (chunk?: string | Buffer) => {
        body = chunk === undefined ? "" : String(chunk);
      },
    };
    expect(await handler({ url: `/__branding__/${MANIFEST_FILE}`, method: "GET" }, res as never)).toBe(true);
    expect(status).toBe(200);
    const manifest = JSON.parse(body) as Record<string, unknown>;
    expect(manifest.name).toBe("Acme");
    expect(manifest.theme_color).toBe(DEFAULT_THEME_COLOR);
    expect(manifest.background_color).toBe(DEFAULT_THEME_COLOR);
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

  it("maps display-logo and app-icon settings into independent brand sources", () => {
    const src = brandSourceFromSettings({
      siteName: "Meadow",
      siteDescription: "desc",
      siteLogoDataUrl: PNG_DATA_URL,
      siteIconDataUrl: `data:image/png;base64,${Buffer.from("icon").toString("base64")}`,
      updatedAt: 1234,
    });
    expect(src.siteName).toBe("Meadow");
    expect(src.version).toBe(1234);
    expect(src.logo).toBeInstanceOf(Buffer);
    expect(src.icon).toEqual(Buffer.from("icon"));
  });

  it("carries no colour, and hashes alike with or without one, from settings that still hold the retired ones", () => {
    // An older settings object may still carry Branding's retired colours
    // (private-repo/1p/plans/ui-shell/ B66). They are not part of the brand any more.
    const plain = { siteName: "Meadow", siteDescription: "desc" };
    const coloured = {
      ...plain,
      topbarColor: "#202451",
      accentColor: "#5354d8",
      topbarIconColor: "#ffffff",
    };
    const src = brandSourceFromSettings(coloured);
    for (const key of ["topbarColor", "accentColor", "topbarIconColor"]) {
      expect(src, key).not.toHaveProperty(key);
    }
    expect(brandSourceHash(src)).toBe(brandSourceHash(brandSourceFromSettings(plain)));
  });

  it("changes the source hash when either independent image changes", () => {
    const base = brandSourceFromSettings({ siteName: "Meadow", siteDescription: "desc" });
    const display = brandSourceFromSettings({
      siteName: "Meadow",
      siteDescription: "desc",
      siteLogoDataUrl: PNG_DATA_URL,
    });
    const icon = brandSourceFromSettings({
      siteName: "Meadow",
      siteDescription: "desc",
      siteIconDataUrl: PNG_DATA_URL,
    });

    expect(brandSourceHash(display)).not.toBe(brandSourceHash(base));
    expect(brandSourceHash(icon)).not.toBe(brandSourceHash(base));
    expect(brandSourceHash(display)).not.toBe(brandSourceHash(icon));
  });
});

describe("branding/materialise", () => {
  let dir: string;
  beforeEach(async () => {
    sharpControl.fail = false;
    dir = await makeTmpDir();
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("materialises a display-only logo without square icon assets", async () => {
    const src = brandSourceFromSettings({
      siteName: "Meadow",
      siteDescription: "desc",
      siteLogoDataUrl: PNG_DATA_URL,
      updatedAt: 7,
    });
    const index = await materialiseBranding(dir, src);

    expect(await exists(brandingFile(dir, MASTER_FILE))).toBe(true);
    for (const icon of ICONS) expect(await exists(brandingFile(dir, icon.file))).toBe(false);
    expect(await exists(brandingFile(dir, ICO_FILE))).toBe(false);
    const manifest = JSON.parse(await fs.readFile(brandingFile(dir, MANIFEST_FILE), "utf-8"));
    expect(manifest.name).toBe("Meadow");
    // The page neutral on every tenant (#873, B66).
    expect(manifest.theme_color).toBe(DEFAULT_THEME_COLOR);
    expect(manifest.background_color).toBe(DEFAULT_THEME_COLOR);
    expect(manifest.icons[0].type).toBe("image/svg+xml");

    expect(index.hasLogo).toBe(true);
    expect(index.hasIconAssets).toBe(false);
    expect(index.sourceHash).toBe(brandSourceHash(src));
    const onDisk = await readBrandingIndex(dir);
    expect(onDisk?.sourceHash).toBe(index.sourceHash);
  });

  it("materialises an app-icon-only source into square derivatives and a raster manifest", async () => {
    const index = await materialiseBranding(
      dir,
      brandSourceFromSettings({
        siteName: "X",
        siteDescription: "d",
        siteIconDataUrl: PNG_DATA_URL,
        updatedAt: 1,
      }),
    );

    expect(await exists(brandingFile(dir, MASTER_FILE))).toBe(false);
    for (const icon of ICONS) expect(await exists(brandingFile(dir, icon.file))).toBe(true);
    expect(await exists(brandingFile(dir, ICO_FILE))).toBe(true);
    expect(index.hasLogo).toBe(false);
    expect(index.hasIconAssets).toBe(true);
    const manifest = JSON.parse(await fs.readFile(brandingFile(dir, MANIFEST_FILE), "utf-8"));
    expect(manifest.icons.every((icon: { type: string }) => icon.type === "image/png")).toBe(true);
  });

  it("materialises display and icon sources together", async () => {
    const index = await materialiseBranding(
      dir,
      brandSourceFromSettings({
        siteName: "X",
        siteDescription: "d",
        siteLogoDataUrl: PNG_DATA_URL,
        siteIconDataUrl: PNG_DATA_URL,
        updatedAt: 1,
      }),
    );

    expect(await exists(brandingFile(dir, MASTER_FILE))).toBe(true);
    for (const icon of ICONS) expect(await exists(brandingFile(dir, icon.file))).toBe(true);
    expect(await exists(brandingFile(dir, ICO_FILE))).toBe(true);
    expect(index.hasLogo).toBe(true);
    expect(index.hasIconAssets).toBe(true);
  });

  it("clears either source without removing the other source's assets", async () => {
    await materialiseBranding(
      dir,
      brandSourceFromSettings({
        siteName: "X",
        siteDescription: "d",
        siteLogoDataUrl: PNG_DATA_URL,
        siteIconDataUrl: PNG_DATA_URL,
        updatedAt: 1,
      }),
    );

    await materialiseBranding(
      dir,
      brandSourceFromSettings({
        siteName: "X",
        siteDescription: "d",
        siteIconDataUrl: PNG_DATA_URL,
        updatedAt: 2,
      }),
    );
    expect(await exists(brandingFile(dir, MASTER_FILE))).toBe(false);
    for (const icon of ICONS) expect(await exists(brandingFile(dir, icon.file))).toBe(true);

    await materialiseBranding(
      dir,
      brandSourceFromSettings({
        siteName: "X",
        siteDescription: "d",
        siteLogoDataUrl: PNG_DATA_URL,
        updatedAt: 3,
      }),
    );
    expect(await exists(brandingFile(dir, MASTER_FILE))).toBe(true);
    for (const icon of ICONS) expect(await exists(brandingFile(dir, icon.file))).toBe(false);
    expect(await exists(brandingFile(dir, ICO_FILE))).toBe(false);
  });

  it("writes assets under the branding subdir, not the state root", async () => {
    await materialiseBranding(
      dir,
      brandSourceFromSettings({
        siteName: "X",
        siteDescription: "d",
        siteIconDataUrl: PNG_DATA_URL,
        updatedAt: 1,
      }),
    );
    expect(await exists(path.join(dir, BRANDING_DIRNAME, INDEX_FILE))).toBe(true);
  });

  it("keeps the raw display master but clears app-icon derivatives when transcoding fails", async () => {
    const src = brandSourceFromSettings({
      siteName: "Wide",
      siteDescription: "desc",
      siteLogoDataUrl: PNG_DATA_URL,
      siteIconDataUrl: PNG_DATA_URL,
      updatedAt: 1,
    });

    // Seed stale derivatives, then prove the failure path removes them rather
    // than replacing them with the non-square source bytes.
    await materialiseBranding(dir, src);
    sharpControl.fail = true;
    const index = await materialiseBranding(dir, src);

    expect(await fs.readFile(brandingFile(dir, MASTER_FILE))).toEqual(src.logo);
    for (const icon of ICONS) {
      expect(await exists(brandingFile(dir, icon.file))).toBe(false);
    }
    expect(await exists(brandingFile(dir, ICO_FILE))).toBe(false);
    const manifest = JSON.parse(await fs.readFile(brandingFile(dir, MANIFEST_FILE), "utf-8"));
    expect(manifest.icons).toEqual([
      expect.objectContaining({ src: expect.stringContaining("/icon.svg"), type: "image/svg+xml" }),
    ]);
    expect(index.hasLogo).toBe(true);
    expect(index.hasIconAssets).toBe(false);
  });
});

describe("branding: the operator's old avatar", () => {
  let dir: string;
  beforeEach(async () => {
    sharpControl.fail = false;
    dir = await makeTmpDir();
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  async function get(url: string): Promise<{ status: number; body: string }> {
    const handler = createBrandingHttpHandler(dir, async () => ({
      siteName: "Acme",
      siteDescription: "desc",
      version: 1,
      hasLogo: false,
      hasIconAssets: false,
    }));
    let status = 0;
    let body = "";
    const res = {
      writeHead: (code: number) => {
        status = code;
      },
      end: (chunk?: string | Buffer) => {
        body = chunk === undefined ? "" : String(chunk);
      },
    };
    expect(await handler({ url, method: "GET" }, res as never)).toBe(true);
    return { status, body };
  }

  it("is a plain 404 at /__branding__/user-avatar.png, even with an older build's copy on disk, never a redirect", async () => {
    await fs.mkdir(path.join(dir, BRANDING_DIRNAME), { recursive: true });
    await fs.writeFile(brandingFile(dir, LEGACY_USER_AVATAR_FILE), "OLDFACE");
    await fs.writeFile(brandingFile(dir, MASTER_FILE), "LOGO");

    expect(await get(`/__branding__/${LEGACY_USER_AVATAR_FILE}`)).toEqual({
      status: 404,
      body: "not found",
    });
    // The display logo beside it is still served: the route itself works.
    expect(await get(`/__branding__/${MASTER_FILE}`)).toEqual({ status: 200, body: "LOGO" });
  });

  it("is no longer materialised, whatever an older settings file still holds", async () => {
    const src = brandSourceFromSettings({
      siteName: "Meadow",
      siteDescription: "desc",
      userAvatarDataUrl: PNG_DATA_URL,
    } as never);
    const index = await materialiseBranding(dir, src);
    expect(await exists(brandingFile(dir, LEGACY_USER_AVATAR_FILE))).toBe(false);
    expect(index).not.toHaveProperty("hasUserAvatar");
  });
});

/**
 * The topbar wordmark, retired on 2026-10-13 (operator ruling,
 * private-repo/1p/plans/ui-shell/ B69). Nothing materialises or serves `topbar-logo.png`
 * any more, and `materialiseBranding` deletes the copy an older build left.
 * The boot reconcile reaches that deletion with no migration, because
 * dropping the wordmark from the source hash makes every older index stale.
 */
describe("branding: the retired topbar wordmark", () => {
  let dir: string;
  beforeEach(async () => {
    sharpControl.fail = false;
    dir = await makeTmpDir();
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  async function staleWordmark(): Promise<string> {
    await fs.mkdir(path.join(dir, BRANDING_DIRNAME), { recursive: true });
    const file = brandingFile(dir, LEGACY_TOPBAR_LOGO_FILE);
    await fs.writeFile(file, "WORDMARK");
    return file;
  }

  it("is a plain 404 at /__branding__/topbar-logo.png, even with an older build's copy on disk", async () => {
    await staleWordmark();
    const handler = createBrandingHttpHandler(dir, async () => ({
      siteName: "Acme",
      siteDescription: "desc",
      version: 1,
      hasLogo: false,
      hasIconAssets: false,
    }));
    let status = 0;
    let body = "";
    const res = {
      writeHead: (code: number) => {
        status = code;
      },
      end: (chunk?: string | Buffer) => {
        body = chunk === undefined ? "" : String(chunk);
      },
    };
    expect(await handler({ url: `/__branding__/${LEGACY_TOPBAR_LOGO_FILE}?v=1`, method: "GET" }, res as never)).toBe(
      true,
    );
    expect({ status, body }).toEqual({ status: 404, body: "not found" });
  });

  it("is deleted by materialise, and not rewritten from settings that still hold it", async () => {
    const stale = await staleWordmark();
    const index = await materialiseBranding(
      dir,
      brandSourceFromSettings({
        siteName: "Meadow",
        siteDescription: "desc",
        siteLogoDataUrl: PNG_DATA_URL,
        topbarLogoDataUrl: PNG_DATA_URL,
        updatedAt: 3,
      } as never),
    );
    expect(await exists(stale)).toBe(false);
    expect(index).not.toHaveProperty("hasTopbarLogo");
    // The display logo beside it is untouched.
    expect(index.hasLogo).toBe(true);
    expect(await exists(brandingFile(dir, MASTER_FILE))).toBe(true);
    const onDisk = JSON.parse(await fs.readFile(brandingFile(dir, INDEX_FILE), "utf-8"));
    expect(onDisk).not.toHaveProperty("hasTopbarLogo");
  });

  it("is removed by the boot reconcile of an instance an older build materialised", async () => {
    const src = brandSourceFromSettings({
      siteName: "Meadow",
      siteDescription: "desc",
      updatedAt: 3,
    });
    const stale = await staleWordmark();
    // What an older build left: its own wordmark, and an index whose hash
    // covered it, so it cannot match the current one.
    await fs.writeFile(
      brandingFile(dir, INDEX_FILE),
      JSON.stringify({
        version: 3,
        hasLogo: false,
        hasIconAssets: false,
        hasTopbarLogo: true,
        sourceHash: "an older build's hash",
        generatedAt: 1,
      }),
    );

    const result = await reconcileBranding(dir, src);
    expect(result.regenerated).toBe(true);
    expect(await exists(stale)).toBe(false);
    expect(result.index).not.toHaveProperty("hasTopbarLogo");

    // Once it has gone the next boot is the usual no-op.
    expect((await reconcileBranding(dir, src)).regenerated).toBe(false);
  });
});

describe("branding/reconcile", () => {
  let dir: string;
  beforeEach(async () => {
    sharpControl.fail = false;
    dir = await makeTmpDir();
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("regenerates when stale and no-ops when both sources match", async () => {
    const src = brandSourceFromSettings({
      siteName: "Meadow",
      siteDescription: "desc",
      siteLogoDataUrl: PNG_DATA_URL,
      siteIconDataUrl: PNG_DATA_URL,
      updatedAt: 9,
    });

    const first = await reconcileBranding(dir, src);
    expect(first.regenerated).toBe(true);

    const second = await reconcileBranding(dir, src);
    expect(second.regenerated).toBe(false);

    // A real change (a new name) forces regeneration again.
    const changed = brandSourceFromSettings({
      siteName: "Meadow Ltd",
      siteDescription: "desc",
      siteLogoDataUrl: PNG_DATA_URL,
      siteIconDataUrl: PNG_DATA_URL,
      updatedAt: 10,
    });
    const third = await reconcileBranding(dir, changed);
    expect(third.regenerated).toBe(true);
  });

  it("retries an incomplete same-hash app icon and recovers its square derivatives", async () => {
    const src = brandSourceFromSettings({
      siteName: "Wide",
      siteDescription: "desc",
      siteIconDataUrl: PNG_DATA_URL,
      updatedAt: 9,
    });

    sharpControl.fail = true;
    const failed = await reconcileBranding(dir, src);
    expect(failed.regenerated).toBe(true);
    expect(failed.index?.hasIconAssets).toBe(false);

    sharpControl.fail = false;
    const recovered = await reconcileBranding(dir, src);
    expect(recovered.regenerated).toBe(true);
    expect(recovered.index?.hasIconAssets).toBe(true);
    for (const icon of ICONS) {
      expect(await exists(brandingFile(dir, icon.file))).toBe(true);
    }
    expect(await exists(brandingFile(dir, ICO_FILE))).toBe(true);

    const complete = await reconcileBranding(dir, src);
    expect(complete.regenerated).toBe(false);
  });

  it("does not require icon assets for a display-only brand", async () => {
    const src = brandSourceFromSettings({
      siteName: "Wide",
      siteDescription: "desc",
      siteLogoDataUrl: PNG_DATA_URL,
      updatedAt: 9,
    });

    const first = await reconcileBranding(dir, src);
    expect(first.regenerated).toBe(true);
    expect(first.index?.hasLogo).toBe(true);
    expect(first.index?.hasIconAssets).toBe(false);

    const second = await reconcileBranding(dir, src);
    expect(second.regenerated).toBe(false);
  });

  it("rewrites, once, the drawn-icon manifest an older build left for a default-named site", async () => {
    const src = brandSourceFromSettings({ siteName: "Player One", siteDescription: "desc", updatedAt: 4 });
    // What a build before the product's PNG icons left on disk: a manifest
    // naming the drawn icon, under the hash that build computed, which covered
    // the brand alone.
    const older = crypto.createHash("sha256");
    older.update("Player One").update("\0").update("desc").update("\0");
    older.update(Buffer.from("nologo")).update("\0icon\0").update(Buffer.from("noicon"));
    await fs.mkdir(path.join(dir, BRANDING_DIRNAME), { recursive: true });
    await fs.writeFile(
      brandingFile(dir, MANIFEST_FILE),
      JSON.stringify({ name: "Player One", icons: [{ src: "/__branding__/icon.svg?v=4", sizes: "any", type: "image/svg+xml" }] }),
    );
    await fs.writeFile(
      brandingFile(dir, INDEX_FILE),
      JSON.stringify({ version: 4, hasLogo: false, hasIconAssets: false, sourceHash: older.digest("hex"), generatedAt: 1 }),
    );

    const result = await reconcileBranding(dir, src);
    expect(result.regenerated).toBe(true);
    const manifest = JSON.parse(await fs.readFile(brandingFile(dir, MANIFEST_FILE), "utf-8"));
    expect(manifest.icons).toEqual(PRODUCT_MANIFEST_ICONS);

    // Once rewritten, the next boot is the usual no-op.
    expect((await reconcileBranding(dir, src)).regenerated).toBe(false);
  });

  it("rewrites, once, the manifest an install wrote while Player One was the product's name, as Arc", async () => {
    // The install's files as that build left them: a stored name and the hosted
    // manifest made from it.
    await materialiseBranding(
      dir,
      brandSourceFromSettings({ siteName: "Player One", siteDescription: "desc", updatedAt: 4 }),
    );
    const before = JSON.parse(await fs.readFile(brandingFile(dir, MANIFEST_FILE), "utf-8"));
    expect(before.name).toBe("Player One");
    await fs.writeFile(
      path.join(dir, "site-settings.json"),
      JSON.stringify({ siteName: "Player One", siteDescription: "desc", updatedAt: 4 }),
    );

    // This build reads that name as the default, which is Arc, and the boot
    // reconcile sees a different brand.
    const src = brandSourceFromSettings(await readSiteSettings(dir));
    expect(src.siteName).toBe("Arc");
    expect((await reconcileBranding(dir, src)).regenerated).toBe(true);
    const manifest = JSON.parse(await fs.readFile(brandingFile(dir, MANIFEST_FILE), "utf-8"));
    expect(manifest.name).toBe("Arc");
    expect(manifest.short_name).toBe("Arc");
    expect(manifest.icons).toEqual(PRODUCT_MANIFEST_ICONS);

    expect((await reconcileBranding(dir, src)).regenerated).toBe(false);
  });
});

describe("branding/defaults", () => {
  it("preserves a raw logo's aspect ratio in the generated share card", () => {
    const svg = ogSvg("Wide", "desc", "/__branding__/logo.png");
    expect(svg).toContain('preserveAspectRatio="xMidYMid meet"');
    expect(svg).not.toContain('preserveAspectRatio="xMidYMid slice"');
  });
});

describe("branding/paths traversal guard", () => {
  it("collapses directory components in a requested filename", () => {
    const resolved = brandingFile("/state", "../../1p.json");
    expect(resolved.endsWith(path.join("/state", BRANDING_DIRNAME, "1p.json"))).toBe(true);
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
        siteLogoDataUrl: PNG_DATA_URL,
        siteIconDataUrl: PNG_DATA_URL,
        updatedAt: 7,
      },
      null,
    );
    expect(client.hasSiteLogo).toBe(true);
    expect(client.hasSiteIcon).toBe(true);
    expect(client.siteLogoDataUrl).toBeUndefined();
    expect(client.siteIconDataUrl).toBeUndefined();
    // The topbar wordmark was retired on 2026-10-13 (private-repo/1p/plans/ui-shell/ B69):
    // the shape has no flag for it at all.
    expect(client).not.toHaveProperty("hasTopbarLogo");
    expect(client).not.toHaveProperty("topbarLogoDataUrl");
    // The operator's own fields are their contact card's now, and this shape is
    // echoed pre-auth: none of them leaves.
    for (const key of ["userName", "userRole", "userAvatarDataUrl", "hasUserAvatar"]) {
      expect(client, key).not.toHaveProperty(key);
    }
    expect(client.updatedAt).toBe(7);
  });

  it("prefers the materialised index over dataURL presence", () => {
    const client = toClientSettings(
      {
        siteName: "Meadow",
        siteDescription: "desc",
        siteLogoDataUrl: PNG_DATA_URL,
        siteIconDataUrl: PNG_DATA_URL,
      },
      // An index an older build wrote still says whether it had the operator's
      // avatar and the topbar wordmark (retired, B69).
      { hasLogo: false, hasIconAssets: true, hasTopbarLogo: true, hasUserAvatar: true } as any,
    );
    expect(client.hasSiteLogo).toBe(false);
    expect(client.hasSiteIcon).toBe(true);
    expect(client).not.toHaveProperty("hasUserAvatar");
    expect(client).not.toHaveProperty("hasTopbarLogo");
  });

  it("does not expose a stale indexed logo after its legacy source normalises away", () => {
    const client = toClientSettings(
      {
        siteName: "Meadow",
        siteDescription: "desc",
      },
      { hasLogo: true, hasIconAssets: true } as any,
    );
    expect(client.hasSiteLogo).toBe(false);
    expect(client.hasSiteIcon).toBe(false);
  });
});

describe("site-settings independent display logo and app icon", () => {
  let dir: string;

  beforeEach(async () => {
    sharpControl.fail = false;
    dir = await makeTmpDir();
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("clears the app icon without clearing the display logo", async () => {
    await writeSiteSettings(dir, {
      siteLogoDataUrl: PNG_DATA_URL,
      siteIconDataUrl: PNG_DATA_URL,
    });

    const saved = await writeSiteSettings(dir, { siteIconDataUrl: null });
    const persisted = JSON.parse(await fs.readFile(path.join(dir, "site-settings.json"), "utf-8"));
    expect(saved.siteLogoDataUrl).toBe(PNG_DATA_URL);
    expect(saved.siteIconDataUrl).toBeUndefined();
    expect(persisted.siteLogoDataUrl).toBe(PNG_DATA_URL);
    expect(persisted.siteIconDataUrl).toBeUndefined();
    expect(await exists(brandingFile(dir, MASTER_FILE))).toBe(true);
    for (const icon of ICONS) expect(await exists(brandingFile(dir, icon.file))).toBe(false);
    expect(await exists(brandingFile(dir, ICO_FILE))).toBe(false);

    const client = toClientSettings(saved, await readBrandingIndex(dir));
    expect(client.hasSiteLogo).toBe(true);
    expect(client.hasSiteIcon).toBe(false);
  });

  it("clears the display logo without clearing the app icon", async () => {
    await writeSiteSettings(dir, {
      siteLogoDataUrl: PNG_DATA_URL,
      siteIconDataUrl: PNG_DATA_URL,
    });

    const saved = await writeSiteSettings(dir, { siteLogoDataUrl: null });
    const persisted = JSON.parse(await fs.readFile(path.join(dir, "site-settings.json"), "utf-8"));
    expect(saved.siteLogoDataUrl).toBeUndefined();
    expect(saved.siteIconDataUrl).toBe(PNG_DATA_URL);
    expect(persisted.siteLogoDataUrl).toBeUndefined();
    expect(persisted.siteIconDataUrl).toBe(PNG_DATA_URL);
    expect(await exists(brandingFile(dir, MASTER_FILE))).toBe(false);
    for (const icon of ICONS) expect(await exists(brandingFile(dir, icon.file))).toBe(true);
    expect(await exists(brandingFile(dir, ICO_FILE))).toBe(true);

    const client = toClientSettings(saved, await readBrandingIndex(dir));
    expect(client.hasSiteLogo).toBe(false);
    expect(client.hasSiteIcon).toBe(true);
  });
});

describe("site-settings site-logo format migration", () => {
  let dir: string;

  beforeEach(async () => {
    sharpControl.fail = false;
    dir = await makeTmpDir();
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("drops an unmarked legacy site logo while preserving unrelated settings and clears hosted assets", async () => {
    await materialiseBranding(
      dir,
      brandSourceFromSettings({
        siteName: "Legacy",
        siteDescription: "legacy desc",
        siteLogoDataUrl: PNG_DATA_URL,
        updatedAt: 1,
      }),
    );
    expect(await exists(brandingFile(dir, MASTER_FILE))).toBe(true);

    await fs.writeFile(
      path.join(dir, "site-settings.json"),
      JSON.stringify({
        siteName: "Legacy",
        siteDescription: "legacy desc",
        userName: "Operator",
        siteLogoDataUrl: PNG_DATA_URL,
        topbarLogoDataUrl: PNG_DATA_URL,
        userAvatarDataUrl: PNG_DATA_URL,
        topbarColor: "#111111",
        accentColor: "#222222",
        topbarIconColor: "#eeeeee",
        userRole: "Owner",
        logoScale: 1.5,
        updatedAt: 2,
      }),
      "utf-8",
    );

    const settings = await readSiteSettings(dir);
    expect(settings.siteLogoDataUrl).toBeUndefined();
    expect(settings).not.toHaveProperty("siteLogoFormatVersion");
    expect(settings).toMatchObject({
      siteName: "Legacy",
      siteDescription: "legacy desc",
      updatedAt: 2,
    });
    expect(settings).not.toHaveProperty("logoScale");
    // Branding's colours and the topbar wordmark were retired on 2026-10-13
    // (private-repo/1p/plans/ui-shell/ B66 and B69): a stored value is not read, like
    // logoScale before them.
    for (const key of ["topbarColor", "accentColor", "topbarIconColor", "topbarLogoDataUrl"]) {
      expect(settings, key).not.toHaveProperty(key);
    }
    // The operator's own fields are not Branding's: read only by the move onto
    // their card, never as a setting.
    for (const key of ["userName", "userRole", "userAvatarDataUrl"]) {
      expect(settings, key).not.toHaveProperty(key);
    }

    await reconcileBranding(dir, brandSourceFromSettings(settings));
    expect(await exists(brandingFile(dir, MASTER_FILE))).toBe(false);
  });

  it("stamps a valid new site logo, hides the marker from clients, and removes it when cleared", async () => {
    const saved = await writeSiteSettings(dir, { siteLogoDataUrl: PNG_DATA_URL });
    const persisted = JSON.parse(await fs.readFile(path.join(dir, "site-settings.json"), "utf-8"));
    expect(persisted.siteLogoDataUrl).toBe(PNG_DATA_URL);
    expect(persisted.siteLogoFormatVersion).toBe(1);

    const client = toClientSettings(saved, await readBrandingIndex(dir));
    expect(client.hasSiteLogo).toBe(true);
    expect(client).not.toHaveProperty("siteLogoFormatVersion");

    await writeSiteSettings(dir, { siteLogoDataUrl: null });
    const cleared = JSON.parse(await fs.readFile(path.join(dir, "site-settings.json"), "utf-8"));
    expect(cleared.siteLogoDataUrl).toBeUndefined();
    expect(cleared.siteLogoFormatVersion).toBeUndefined();
    expect(await exists(brandingFile(dir, MASTER_FILE))).toBe(false);
  });
});

describe("site-settings/toClientSettings helpUrl (HELP_URL env)", () => {
  // The env-derived help URL rides the authenticated settings RPC but is
  // never persisted, and the pre-auth /__branding__/settings.json echo opts
  // out. The client hands it to window.open() behind a strict ^https?://
  // check, so only canonical http(s) hrefs may go on the wire.
  const base = { siteName: "Meadow", siteDescription: "desc" };
  const saved = process.env.HELP_URL;
  afterEach(() => {
    if (saved === undefined) delete process.env.HELP_URL;
    else process.env.HELP_URL = saved;
  });

  it("echoes a valid http(s) HELP_URL", () => {
    process.env.HELP_URL = "https://support.example.com/player-one/";
    expect(toClientSettings(base, null).helpUrl).toBe("https://support.example.com/player-one/");
  });

  it("trims surrounding whitespace", () => {
    process.env.HELP_URL = "  https://support.example.com/  ";
    expect(toClientSettings(base, null).helpUrl).toBe("https://support.example.com/");
  });

  it("canonicalises lenient WHATWG forms so the client's ^https?:// gate accepts them", () => {
    // `https:host` (missing //), backslashes, and internal tabs all parse as
    // https — echoing them raw would be silently dropped client-side and the
    // deployment's HELP_URL would vanish without trace.
    process.env.HELP_URL = "https:help.acme.com";
    expect(toClientSettings(base, null).helpUrl).toBe("https://help.acme.com/");
    process.env.HELP_URL = "https:\\\\help.acme.com\\docs";
    expect(toClientSettings(base, null).helpUrl).toBe("https://help.acme.com/docs");
  });

  it("omits helpUrl when the env var is unset", () => {
    delete process.env.HELP_URL;
    expect(toClientSettings(base, null).helpUrl).toBeUndefined();
  });

  it("omits helpUrl for the pre-auth echo even when the env var is set", () => {
    process.env.HELP_URL = "https://support.example.com/player-one/";
    const client = toClientSettings(base, null, { includeHelpUrl: false });
    expect(client.helpUrl).toBeUndefined();
    expect(client.siteName).toBe("Meadow");
  });

  it("rejects non-http(s), malformed, and oversized values", () => {
    const bad = [
      "javascript:alert(1)",
      "data:text/html,hi",
      "file:///etc/passwd",
      "not a url",
      "   ",
      `https://example.com/${"a".repeat(2100)}`,
    ];
    for (const value of bad) {
      process.env.HELP_URL = value;
      expect(toClientSettings(base, null).helpUrl, `should reject: ${value.slice(0, 40)}`).toBeUndefined();
    }
  });
});
