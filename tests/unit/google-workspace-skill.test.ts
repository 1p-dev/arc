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
    expect(skill).toContain("Are you a Google Workspace or Google Cloud administrator");
    expect(skill).toContain("several Easy instances in the same Workspace organisation");
    expect(skill).toContain("read/write access, which is recommended for most day-to-day use");
    expect(skill).toContain("read-only access for viewing and searching only");
    expect(skill).toContain("never choose it silently");
    expect(skill).toContain("pass `readwrite` or `readonly` unchanged");
    expect(skill).toContain("this flow configures only the current instance");
    expect(skill).toContain("must be repeated from each instance");
    expect(skill).toContain("Easy - <organisation> - <instance>");
    expect(skill).toContain("Easy web - <instance hostname>");
    expect(skill).toContain("separate Web OAuth client named for each Easy instance");
    expect(skill).toContain("central company callback router is a separate custom architecture");
    expect(skill).toContain("Guide one Google page at a time");
    expect(skill).toContain("https://console.cloud.google.com/cloud-resource-manager");
    expect(skill).toContain("https://console.cloud.google.com/apis/library");
    expect(skill).toContain("https://console.cloud.google.com/auth/branding");
    expect(skill).toContain("https://console.cloud.google.com/auth/audience");
    expect(skill).toContain("https://console.cloud.google.com/auth/scopes");
    expect(skill).toContain("https://console.cloud.google.com/auth/clients");
    expect(skill).toContain("ask for a cropped screenshot");
    expect(skill).toContain("give one precise next click");
    expect(skill).toContain("never include the downloaded client JSON");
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

  it("uses a disposable gws cache across the secure execution boundary", async () => {
    const [shared, agenda] = await Promise.all([
      readFile(path.join(repoRoot, "plugin", "skill-data", "gws-shared", "SKILL.md"), "utf8"),
      readFile(
        path.join(repoRoot, "plugin", "skill-data", "gws-calendar-agenda", "SKILL.md"),
        "utf8",
      ),
    ]);

    expect(shared).toContain('mktemp -d "$PWD/.easy/gws-cache.XXXXXX"');
    expect(shared).toContain('GOOGLE_WORKSPACE_CLI_CONFIG_DIR="$GWS_CONFIG_DIR"');
    expect(shared).toContain('GOOGLE_WORKSPACE_CLI_CONFIG_DIR="<returned-cache-path>"');
    expect(shared).toContain("different `HOME`");
    expect(shared).toContain("same working directory");
    expect(shared).toContain("unique per operation");
    expect(shared).toContain("account-specific helper state such as `account_timezone`");
    expect(shared).toContain("Do not add a Discovery host or wildcard host or path");
    expect(shared).toContain('"$PWD"/.easy/gws-cache.*) rm -rf -- "$GWS_CONFIG_DIR"');
    expect(shared).toContain("Never reuse the directory for another operation or account");
    expect(shared).toContain("retrying indefinitely");
    expect(agenda).toContain("/calendar/v3/users/me/settings/timezone");
    expect(agenda).toContain("/calendar/v3/users/me/calendarList");
    expect(agenda).toContain("/calendar/v3/calendars/");
    expect(agenda).toContain("--timezone");
    expect(agenda).toContain("Do not reuse its `account_timezone` cache between Google accounts");
  });
});
