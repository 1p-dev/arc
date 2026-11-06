/**
 * Chunk 14 (site admin / platform) pin: what a `site.settings.set` patch does
 * to the stored settings, and in particular the three-way difference between a
 * value, an explicit `null` and an absent key.
 *
 * This is the T1 hand-in's contract. `writeSiteSettings` decides each optional
 * key with `if ("<key>" in raw)`, so:
 *
 *   - a value writes it (after that key's validator),
 *   - an explicit `null` DELETES it -- the operator clearing an image or the
 *     branding-completed stamp -- because the validator returns undefined and
 *     the `else` branch deletes,
 *   - an absent key leaves the stored value alone.
 *
 * The runtime has always done this. The TYPE could not say so: the patch
 * parameter intersected `Partial<SiteSettings>` with a `| null` widening, and
 * an intersection of `string | undefined` with `string | null | undefined` is
 * `string | undefined` again, so `null` was not assignable and every caller
 * that clears had to go through `any`. The fix is type-only and lands in its
 * own commit; these cases are what it has to keep true, and they are written
 * against the code as it stands so they are green on both sides of it.
 *
 * Only the non-image keys are exercised for the clear. The image keys take the
 * identical `in raw` / validator / delete shape, and driving them would mean
 * transcoding a real logo through sharp for no extra coverage of the rule.
 * These pins used Branding's colours until they were retired on 2026-10-13
 * (private-repo/1p/plans/ui-shell/ B66); what a patch naming them does now is pinned at the
 * end of this file.
 */
import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { siteSettingsHandlers } from "../../runtime/src/gateway/server-methods/site-settings.js";
import { readSiteSettings, toClientSettings, writeSiteSettings } from "../../runtime/src/platform/site-settings.js";

let stateDir: string;

/** What is actually on disk, not what the writer returned. */
function storedFile(): Record<string, unknown> {
  return JSON.parse(nodeFs.readFileSync(nodePath.join(stateDir, "site-settings.json"), "utf-8"));
}

beforeEach(() => {
  stateDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "site-settings-patch-"));
});

afterEach(() => {
  nodeFs.rmSync(stateDir, { recursive: true, force: true });
});

describe("site settings defaults", () => {
  it("answers the built-in defaults before anything is written", async () => {
    const settings = await readSiteSettings(stateDir);
    expect(settings).toEqual({
      siteName: "Player One",
      siteDescription: "AI agent orchestration platform",
    });
  });
});

describe("a site settings patch", () => {
  it("merges the keys it carries and leaves the rest of the record standing", async () => {
    await writeSiteSettings(stateDir, { siteName: "Acme" });
    const next = await writeSiteSettings(stateDir, { brandingCompletedAt: "2026-08-29T00:00:00.000Z" });

    expect(next.siteName).toBe("Acme");
    expect(next.brandingCompletedAt).toBe("2026-08-29T00:00:00.000Z");
    // The description was never patched, so it is still the default.
    expect(next.siteDescription).toBe("AI agent orchestration platform");
  });

  it("clears a stored key when the patch carries an explicit null", async () => {
    await writeSiteSettings(stateDir, { brandingCompletedAt: "2026-08-29T00:00:00.000Z" });
    expect(storedFile()).toMatchObject({ brandingCompletedAt: "2026-08-29T00:00:00.000Z" });

    const cleared = await writeSiteSettings(stateDir, { brandingCompletedAt: null });

    expect(cleared).not.toHaveProperty("brandingCompletedAt");
    expect(storedFile()).not.toHaveProperty("brandingCompletedAt");
    // And a re-read does not resurrect it from anywhere.
    expect(await readSiteSettings(stateDir)).toEqual(cleared);
  });

  it("treats an empty string as a clear for a clearable key", async () => {
    await writeSiteSettings(stateDir, { brandingCompletedAt: "2026-08-29T00:00:00.000Z" });
    const cleared = await writeSiteSettings(stateDir, { brandingCompletedAt: "   " });
    expect(cleared).not.toHaveProperty("brandingCompletedAt");
  });

  it("leaves a stored key alone when the patch omits it -- the inversion", async () => {
    // Without this, "null clears" would be indistinguishable from "every write
    // is a full replacement", and the pin above would prove nothing.
    await writeSiteSettings(stateDir, {
      siteDescription: "Acme's agents",
      brandingCompletedAt: "2026-08-29T00:00:00.000Z",
    });
    const next = await writeSiteSettings(stateDir, { siteName: "Acme" });
    expect(next.siteDescription).toBe("Acme's agents");
    expect(next.brandingCompletedAt).toBe("2026-08-29T00:00:00.000Z");
    expect(storedFile()).toMatchObject({
      siteDescription: "Acme's agents",
      brandingCompletedAt: "2026-08-29T00:00:00.000Z",
    });
  });

  it("neither writes nor answers the operator's own name, role or picture, and carries what an older install stored", async () => {
    // Those moved onto the operator's contact card (2026-09-23). A patch naming
    // them changes nothing and a read does not answer them; what an older
    // install stored is carried through the write, exactly as it was, for the
    // one-time move to read, and goes with the cleanup that follows it.
    nodeFs.writeFileSync(
      nodePath.join(stateDir, "site-settings.json"),
      JSON.stringify({ siteName: "Acme", siteDescription: "d", userName: "Ada Example", userRole: "Head of AI" }),
    );
    const next = await writeSiteSettings(stateDir, {
      userName: "Somebody Else",
      userRole: null,
      userAvatarDataUrl: null,
    } as never);
    for (const key of ["userName", "userRole", "userAvatarDataUrl"]) {
      expect(next, key).not.toHaveProperty(key);
      expect(await readSiteSettings(stateDir), key).not.toHaveProperty(key);
    }
    expect(storedFile()).toMatchObject({ userName: "Ada Example", userRole: "Head of AI" });
    expect(storedFile()).not.toHaveProperty("userAvatarDataUrl");

    // A fresh install's file never gains them.
    nodeFs.rmSync(nodePath.join(stateDir, "site-settings.json"));
    await writeSiteSettings(stateDir, { siteName: "Fresh" });
    for (const key of ["userName", "userRole", "userAvatarDataUrl"]) {
      expect(storedFile(), key).not.toHaveProperty(key);
    }
  });

  it("stamps updatedAt on every write, which is what cache-busts the hosted assets", async () => {
    const first = await writeSiteSettings(stateDir, { siteName: "Acme" });
    expect(typeof first.updatedAt).toBe("number");
    const second = await writeSiteSettings(stateDir, { siteName: "Acme Ltd" });
    expect(second.updatedAt).toBeGreaterThanOrEqual(first.updatedAt!);
  });

  it("falls back to the default rather than storing a blank required field", async () => {
    await writeSiteSettings(stateDir, { siteName: "Acme" });
    const blanked = await writeSiteSettings(stateDir, { siteName: "   " });
    expect(blanked.siteName).toBe("Player One");
  });
});

/**
 * Branding's three colours, retired on 2026-10-13 (operator ruling,
 * private-repo/1p/plans/ui-shell/ B66). A patch that still names them, from an old cached
 * Branding page or an agent following an old skill, must be answered ok and
 * change nothing; a value an older install stored is never read, never sent
 * (the settings RPC and the pre-auth `/__branding__/settings.json` both send
 * `toClientSettings`), and leaves the file on the next write. No migration.
 */
describe("Branding's retired colours", () => {
  const RETIRED = ["topbarColor", "accentColor", "topbarIconColor"] as const;
  const COLOURS = { topbarColor: "#0b1b3a", accentColor: "#5354D8", topbarIconColor: "#ffffff" };

  it("accepts a patch that still carries them, and stores and answers none of them", async () => {
    const next = await writeSiteSettings(stateDir, { siteName: "Acme", ...COLOURS } as never);

    expect(next.siteName).toBe("Acme");
    for (const key of RETIRED) {
      expect(next, key).not.toHaveProperty(key);
      expect(storedFile(), key).not.toHaveProperty(key);
      expect(await readSiteSettings(stateDir), key).not.toHaveProperty(key);
    }
    expect(storedFile()).toMatchObject({ siteName: "Acme" });
  });

  it("accepts a patch that clears them with null, the way an old Branding page saves", async () => {
    const next = await writeSiteSettings(stateDir, {
      siteName: "Acme",
      topbarColor: null,
      accentColor: null,
      topbarIconColor: null,
    } as never);
    expect(next.siteName).toBe("Acme");
    for (const key of RETIRED) {
      expect(storedFile(), key).not.toHaveProperty(key);
    }
  });

  it("answers ok through site.settings.set itself, with no colour in the reply", async () => {
    const previous = process.env.PLAYER_ONE_STATE_DIR;
    process.env.PLAYER_ONE_STATE_DIR = stateDir;
    try {
      let reply: { ok: boolean; payload: unknown; error: unknown } | undefined;
      await siteSettingsHandlers["site.settings.set"]({
        params: { settings: { siteName: "Acme", ...COLOURS } },
        respond: (ok: boolean, payload: unknown, error: unknown) => {
          reply = { ok, payload, error };
        },
      } as never);

      expect(reply?.ok).toBe(true);
      expect(reply?.error).toBeUndefined();
      const settings = (reply?.payload as { settings: Record<string, unknown> }).settings;
      expect(settings.siteName).toBe("Acme");
      for (const key of RETIRED) {
        expect(settings, key).not.toHaveProperty(key);
        expect(storedFile(), key).not.toHaveProperty(key);
      }
    } finally {
      if (previous === undefined) {
        delete process.env.PLAYER_ONE_STATE_DIR;
      } else {
        process.env.PLAYER_ONE_STATE_DIR = previous;
      }
    }
  });

  it("ignores a stored value on read, sends it nowhere, and drops it on the next write", async () => {
    nodeFs.writeFileSync(
      nodePath.join(stateDir, "site-settings.json"),
      JSON.stringify({ siteName: "Acme", siteDescription: "d", ...COLOURS }),
    );

    const read = await readSiteSettings(stateDir);
    const preAuth = toClientSettings(read, null, { includeHelpUrl: false });
    const rpc = toClientSettings(read, null);
    for (const key of RETIRED) {
      expect(read, key).not.toHaveProperty(key);
      expect(preAuth, key).not.toHaveProperty(key);
      expect(rpc, key).not.toHaveProperty(key);
    }
    // Reading changes nothing on disk: there is no migration, so a rollback
    // before the next save still finds them.
    expect(storedFile()).toMatchObject(COLOURS);

    await writeSiteSettings(stateDir, { siteDescription: "Acme's agents" });
    for (const key of RETIRED) {
      expect(storedFile(), key).not.toHaveProperty(key);
    }
    expect(storedFile()).toMatchObject({ siteName: "Acme", siteDescription: "Acme's agents" });
  });
});

/**
 * The topbar wordmark (`topbarLogoDataUrl`), the light-on-dark logo for the
 * old navy top bar, retired on 2026-10-13 (operator ruling, private-repo/1p/plans/ui-shell/
 * B69) under the same rules as the colours above: a patch naming it is
 * answered ok and stores nothing; a stored value is never read, never sent
 * (no `topbarLogoDataUrl`, and no `hasTopbarLogo` flag at all), and leaves the
 * file on the next write. No migration. The write's materialise also deletes
 * the hosted `topbar-logo.png` an older build left.
 */
describe("Branding's retired topbar wordmark", () => {
  const WORDMARK = "data:image/png;base64,iVBORw0KGgo=";
  const wordmarkFile = () => nodePath.join(stateDir, "branding", "topbar-logo.png");

  it("accepts a patch that still carries it, and stores, answers and hosts nothing", async () => {
    const next = await writeSiteSettings(stateDir, { siteName: "Acme", topbarLogoDataUrl: WORDMARK } as never);

    expect(next.siteName).toBe("Acme");
    expect(next).not.toHaveProperty("topbarLogoDataUrl");
    expect(storedFile()).not.toHaveProperty("topbarLogoDataUrl");
    expect(await readSiteSettings(stateDir)).not.toHaveProperty("topbarLogoDataUrl");
    expect(storedFile()).toMatchObject({ siteName: "Acme" });
    expect(nodeFs.existsSync(wordmarkFile())).toBe(false);
  });

  it("accepts a patch that clears it with null, the way an old Branding page removed it", async () => {
    const next = await writeSiteSettings(stateDir, { siteName: "Acme", topbarLogoDataUrl: null } as never);
    expect(next.siteName).toBe("Acme");
    expect(storedFile()).not.toHaveProperty("topbarLogoDataUrl");
  });

  it("answers ok through site.settings.set itself, with neither the image nor a flag for it in the reply", async () => {
    const previous = process.env.PLAYER_ONE_STATE_DIR;
    process.env.PLAYER_ONE_STATE_DIR = stateDir;
    try {
      let reply: { ok: boolean; payload: unknown; error: unknown } | undefined;
      await siteSettingsHandlers["site.settings.set"]({
        params: { settings: { siteName: "Acme", topbarLogoDataUrl: WORDMARK } },
        respond: (ok: boolean, payload: unknown, error: unknown) => {
          reply = { ok, payload, error };
        },
      } as never);

      expect(reply?.ok).toBe(true);
      expect(reply?.error).toBeUndefined();
      const settings = (reply?.payload as { settings: Record<string, unknown> }).settings;
      expect(settings.siteName).toBe("Acme");
      expect(settings).not.toHaveProperty("topbarLogoDataUrl");
      expect(settings).not.toHaveProperty("hasTopbarLogo");
      expect(storedFile()).not.toHaveProperty("topbarLogoDataUrl");
    } finally {
      if (previous === undefined) {
        delete process.env.PLAYER_ONE_STATE_DIR;
      } else {
        process.env.PLAYER_ONE_STATE_DIR = previous;
      }
    }
  });

  it("ignores a stored value on read, sends it nowhere, and the next write drops it and its hosted file", async () => {
    nodeFs.writeFileSync(
      nodePath.join(stateDir, "site-settings.json"),
      JSON.stringify({ siteName: "Acme", siteDescription: "d", topbarLogoDataUrl: WORDMARK }),
    );
    nodeFs.mkdirSync(nodePath.dirname(wordmarkFile()), { recursive: true });
    nodeFs.writeFileSync(wordmarkFile(), "WORDMARK");

    const read = await readSiteSettings(stateDir);
    // An older build's index still says it had one: the flag is gone either way.
    const olderIndex = { hasLogo: false, hasIconAssets: false, hasTopbarLogo: true } as never;
    const preAuth = toClientSettings(read, olderIndex, { includeHelpUrl: false });
    const rpc = toClientSettings(read, null);
    for (const shape of [read, preAuth, rpc]) {
      expect(shape).not.toHaveProperty("topbarLogoDataUrl");
      expect(shape).not.toHaveProperty("hasTopbarLogo");
    }
    // Reading changes nothing on disk: there is no migration, so a rollback
    // before the next save still finds the source.
    expect(storedFile()).toMatchObject({ topbarLogoDataUrl: WORDMARK });

    await writeSiteSettings(stateDir, { siteDescription: "Acme's agents" });
    expect(storedFile()).not.toHaveProperty("topbarLogoDataUrl");
    expect(storedFile()).toMatchObject({ siteName: "Acme", siteDescription: "Acme's agents" });
    expect(nodeFs.existsSync(wordmarkFile())).toBe(false);
  });
});
