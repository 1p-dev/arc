import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ownAppSetupInstruction } from "../../runtime/src/workspaces/cloud-drive-setup.js";

/**
 * The setup chat's fixed instruction tells the main agent to load the
 * cloud-drives skill and a provider child by name. These pin the other half of
 * that contract: each named child ships, sits under cloud-drives, and carries
 * the console specifics, while the parent no longer describes the relay's
 * consent link or a server-side "configured" switch.
 */

const ASSETS = join(__dirname, "../../runtime/assets");
const parent = readFileSync(join(ASSETS, "skills/cloud-drives/SKILL.md"), "utf-8");

function child(provider: string): string {
  return readFileSync(join(ASSETS, `skill-data/cloud-drive-app-${provider}/SKILL.md`), "utf-8");
}

describe("cloud drive app skills", () => {
  it.each(["dropbox", "onedrive", "box"] as const)(
    "ships the %s child the setup instruction names, under cloud-drives",
    (provider) => {
      expect(ownAppSetupInstruction(provider)).toContain(`cloud-drive-app-${provider}`);
      const skill = child(provider);
      expect(skill).toContain(`name: cloud-drive-app-${provider}`);
      expect(skill).toContain("parent: cloud-drives");
      expect(skill).toContain("disable-model-invocation: true");
      // The redirect URI always comes from the runtime, never from the skill.
      expect(skill).toContain("`callbackUrl` from `requirements` exactly");
      expect(skill).not.toMatch(/\/oauth\/[a-z-]+\/callback/u);
      expect(parent).toContain(`cloud-drive-app-${provider}`);
    },
  );

  it("names each provider's permissions as the adapter requests them", () => {
    for (const scope of ["account_info.read", "files.content.write"]) {
      expect(child("dropbox")).toContain(scope);
    }
    for (const scope of ["Files.ReadWrite.All", "Sites.Read.All", "offline_access"]) {
      expect(child("onedrive")).toContain(scope);
    }
    expect(child("box")).toContain("Write all files and folders stored in Box");
  });

  it("describes setup in chat through the connections tool, not a consent link the server owns", () => {
    expect(parent).toContain('`connections` `action:"requirements"`');
    expect(parent).toContain("secure field");
    expect(parent).not.toContain("workspace_cloud_connect_status");
    expect(parent).not.toContain("configured: false");
    expect(parent).not.toContain("stateToken");
  });
});
