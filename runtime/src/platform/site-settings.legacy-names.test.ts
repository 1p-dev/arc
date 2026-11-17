import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_SITE_NAME, isDefaultSiteName } from "../branding/defaults.js";
import { LEGACY_DEFAULT_SITE_NAMES } from "../canon/legacy-names.js";
import { readSiteSettings, writeSiteSettings } from "./site-settings.js";

const newStateDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "site-settings-legacy-"));

/** What the settings file holds, as written (not as read: reading fills the default in). */
const storedFile = (stateDir: string) =>
  JSON.parse(fs.readFileSync(path.join(stateDir, "site-settings.json"), "utf8")) as Record<string, unknown>;

describe("a site name saved as an older build's default", () => {
  it("reads as this build's default, while an operator's own name is kept", async () => {
    const stateDir = newStateDir();
    await writeSiteSettings(stateDir, { siteName: LEGACY_DEFAULT_SITE_NAMES[0] });
    expect((await readSiteSettings(stateDir)).siteName).toBe("Arc");
    await writeSiteSettings(stateDir, { siteName: "Acme Desk" });
    expect((await readSiteSettings(stateDir)).siteName).toBe("Acme Desk");
  });

  it("reads a stored Player One as Arc and counts it as the default, not a custom name", async () => {
    const stateDir = newStateDir();
    // The file an install wrote when Player One was the product's name.
    fs.writeFileSync(
      path.join(stateDir, "site-settings.json"),
      JSON.stringify({ siteName: "Player One", siteDescription: "AI agent orchestration platform" }),
    );
    const settings = await readSiteSettings(stateDir);
    expect(settings.siteName).toBe("Arc");
    expect(isDefaultSiteName("Player One")).toBe(true);
    expect(isDefaultSiteName(settings.siteName)).toBe(true);
  });
});

describe("the default site name", () => {
  it("is Arc on a site that has never saved a name", async () => {
    expect(DEFAULT_SITE_NAME).toBe("Arc");
    expect((await readSiteSettings(newStateDir())).siteName).toBe("Arc");
  });

  it("is never stored by a save, whatever way it is sent", async () => {
    for (const sent of ["", "  ", "Arc", "Player One", "Easy"]) {
      const stateDir = newStateDir();
      await writeSiteSettings(stateDir, { siteName: sent, siteDescription: "Ours" });
      expect(storedFile(stateDir), JSON.stringify(sent)).not.toHaveProperty("siteName");
      expect(storedFile(stateDir).siteDescription).toBe("Ours");
      expect((await readSiteSettings(stateDir)).siteName, JSON.stringify(sent)).toBe("Arc");
    }
  });

  it("is dropped from the file when the operator saves it over a name of their own, and kept when they have one", async () => {
    const stateDir = newStateDir();
    await writeSiteSettings(stateDir, { siteName: "Acme Desk" });
    expect(storedFile(stateDir).siteName).toBe("Acme Desk");
    await writeSiteSettings(stateDir, { siteName: "" });
    expect(storedFile(stateDir)).not.toHaveProperty("siteName");
    expect((await readSiteSettings(stateDir)).siteName).toBe("Arc");
  });

  it("clears a stored Player One from the file the next time anything is saved", async () => {
    const stateDir = newStateDir();
    fs.writeFileSync(path.join(stateDir, "site-settings.json"), JSON.stringify({ siteName: "Player One" }));
    await writeSiteSettings(stateDir, { siteDescription: "Ours" });
    expect(storedFile(stateDir)).not.toHaveProperty("siteName");
    expect((await readSiteSettings(stateDir)).siteName).toBe("Arc");
  });
});
