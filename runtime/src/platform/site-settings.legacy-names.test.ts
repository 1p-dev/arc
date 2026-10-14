import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { LEGACY_DEFAULT_SITE_NAMES } from "../canon/legacy-names.js";
import { readSiteSettings, writeSiteSettings } from "./site-settings.js";

describe("a site name saved as an older build's default", () => {
  it("reads as this build's default, while an operator's own name is kept", async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "site-settings-legacy-"));
    await writeSiteSettings(stateDir, { siteName: LEGACY_DEFAULT_SITE_NAMES[0] });
    expect((await readSiteSettings(stateDir)).siteName).toBe("Player One");
    await writeSiteSettings(stateDir, { siteName: "Acme Desk" });
    expect((await readSiteSettings(stateDir)).siteName).toBe("Acme Desk");
  });
});
