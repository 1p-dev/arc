/**
 * Chunk 14 (site admin / platform) pin: what a `site.settings.set` patch does
 * to the stored settings, and in particular the three-way difference between a
 * value, an explicit `null` and an absent key.
 *
 * This is the T1 hand-in's contract. `writeSiteSettings` decides each optional
 * key with `if ("<key>" in raw)`, so:
 *
 *   - a value writes it (after that key's validator),
 *   - an explicit `null` DELETES it -- the operator clearing a brand colour,
 *     an avatar, a role -- because the validator returns undefined and the
 *     `else` branch deletes,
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
 */
import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readSiteSettings, writeSiteSettings } from "../../runtime/src/platform/site-settings.js";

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
      siteName: "Easy",
      siteDescription: "AI agent orchestration platform",
    });
  });
});

describe("a site settings patch", () => {
  it("merges the keys it carries and leaves the rest of the record standing", async () => {
    await writeSiteSettings(stateDir, { siteName: "Acme", accentColor: "#5354D8" });
    const next = await writeSiteSettings(stateDir, { topbarColor: "#0b1b3a" });

    expect(next.siteName).toBe("Acme");
    expect(next.topbarColor).toBe("#0b1b3a");
    expect(next.accentColor).toBe("#5354D8");
    // The description was never patched, so it is still the default.
    expect(next.siteDescription).toBe("AI agent orchestration platform");
  });

  it("clears a stored key when the patch carries an explicit null", async () => {
    await writeSiteSettings(stateDir, {
      topbarColor: "#0b1b3a",
      accentColor: "#5354D8",
      topbarIconColor: "#ffffff",
      brandingCompletedAt: "2026-08-29T00:00:00.000Z",
    });
    expect(storedFile()).toMatchObject({
      topbarColor: "#0b1b3a",
      accentColor: "#5354D8",
      topbarIconColor: "#ffffff",
      brandingCompletedAt: "2026-08-29T00:00:00.000Z",
    });

    const cleared = await writeSiteSettings(stateDir, {
      topbarColor: null,
      accentColor: null,
      topbarIconColor: null,
      brandingCompletedAt: null,
    });

    for (const key of ["topbarColor", "accentColor", "topbarIconColor", "brandingCompletedAt"] as const) {
      expect(cleared, key).not.toHaveProperty(key);
      expect(storedFile(), key).not.toHaveProperty(key);
    }
    // And a re-read does not resurrect them from anywhere.
    expect(await readSiteSettings(stateDir)).toEqual(cleared);
  });

  it("treats an empty string as a clear, the way the UI's cleared input arrives", async () => {
    await writeSiteSettings(stateDir, { topbarColor: "#0b1b3a" });
    const cleared = await writeSiteSettings(stateDir, { topbarColor: "   " });
    expect(cleared).not.toHaveProperty("topbarColor");
  });

  it("leaves a stored key alone when the patch omits it -- the inversion", async () => {
    // Without this, "null clears" would be indistinguishable from "every write
    // is a full replacement", and the pin above would prove nothing.
    await writeSiteSettings(stateDir, { topbarColor: "#0b1b3a", accentColor: "#5354D8" });
    const next = await writeSiteSettings(stateDir, { siteName: "Acme" });
    expect(next.topbarColor).toBe("#0b1b3a");
    expect(next.accentColor).toBe("#5354D8");
    expect(storedFile()).toMatchObject({ topbarColor: "#0b1b3a", accentColor: "#5354D8" });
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
    expect(blanked.siteName).toBe("Easy");
  });
});
