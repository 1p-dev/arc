import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";

const repoRoot = path.resolve(import.meta.dirname, "../..");

describe("Google Workspace skill contract", () => {
  it("drives setup through the gateway connection tool and secure same-chat capture", async () => {
    const skill = await readFile(
      path.join(repoRoot, "plugin", "skills", "google-workspace", "SKILL.md"),
      "utf8",
    );

    expect(skill).toContain('action:"requirements"');
    expect(skill).toContain('adapter:"google-workspace"');
    expect(skill).toContain('"type": "secret"');
    expect(skill).toContain('"kind": "credential-bundle"');
    expect(skill).toContain('action:"start"');
    expect(skill).toContain("connection-status");
    expect(skill).toContain("this originating chat");
    expect(skill).toContain("canonical item identity");
    expect(skill).toContain("Do not rediscover it by metadata search");
    expect(skill).toContain("conversation TODO");
    expect(skill).toContain("human context future agents need");
    expect(skill).toContain("what the user plans to use this Workspace connection for");
    expect(skill).toContain("Do not save Vault refs, connection IDs, OAuth details");
    expect(skill).not.toContain("If setup may continue after `/new`");
    expect(skill).toContain("The setup unit is one Easy tenant instance");
    expect(skill).toContain("Individual employees do not each create an app");
    expect(skill).toContain("Easy - <organisation> - <instance>");
    expect(skill).toContain("Easy web - <instance hostname>");
    expect(skill).toContain("separate Web client for each instance's exact callback");
    expect(skill).toContain("central company callback router is a separate custom architecture");
    expect(skill).toContain("There is no separate Easy settings page");
    expect(skill).toContain("This is separate from Drive folder sync and rclone");
    expect(skill).not.toContain("gws auth login");
  });

  it("keeps gws on demand and its maintenance check monthly", async () => {
    const shared = await readFile(
      path.join(repoRoot, "plugin", "skill-data", "gws-shared", "SKILL.md"),
      "utf8",
    );

    expect(shared).toContain("gws` is not pre-installed");
    expect(shared).toContain("Do not bake `gws` or `gcloud` into the tenant image");
    expect(shared).toContain("## Monthly maintenance");
    expect(shared).toContain("at most once per calendar month");
    expect(shared).toContain("same-chat guided setup");
    expect(shared).toContain("Reuse the exact connected `oauth-bundle` ref");
    expect(shared).toContain("Search is discovery, not validation");
  });
});
