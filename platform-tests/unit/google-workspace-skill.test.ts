import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";

const repoRoot = path.resolve(import.meta.dirname, "../..");

describe("Google Workspace skill contract", () => {
  it("drives setup through the gateway connection tool and secure same-chat capture", async () => {
    const skill = await readFile(
      path.join(repoRoot, "runtime", "assets", "skills", "google-workspace", "SKILL.md"),
      "utf8",
    );

    expect(skill).toContain('action:"requirements"');
    expect(skill).toContain('adapter:"google-workspace"');
    expect(skill).toContain(
      "stage is `options` with `ui_show`, passing the step's `card` as it is (its `title`, `components`, `data` and `finalActions`), without rebuilding its fields",
    );
    expect(skill).toContain("stage is `credentials` unchanged");
    expect(skill).toContain("native Vault reference");
    expect(skill).toContain("never ordinary chat");
    expect(skill).toContain('action:"start"');
    expect(skill).toContain("connection-status");
    expect(skill).toContain("this originating chat");
    expect(skill).toContain("canonical setup item identity");
    expect(skill).toContain("Do not rediscover it by metadata search");
    expect(skill).toContain("conversation TODO");
    expect(skill).toContain("human context future agents need");
    expect(skill).toContain("what the user plans to use this Workspace connection for");
    expect(skill).toContain("Do not save Vault refs, connection IDs, OAuth details");
    expect(skill).not.toContain("If setup may continue after `/new`");
    expect(skill).toContain("The setup unit is one Arc tenant instance");
    expect(skill).toContain("Individual employees do not each create an app");
    expect(skill).toContain("Never select every service by default");
    expect(skill).toContain("also select Drive when the user wants Arc to find those files");
    expect(skill).toContain("read/write lets Arc carry out actions");
    expect(skill).toContain("read-only prevents those changes");
    expect(skill).toContain("never choose it silently");
    expect(skill).toContain("pass `readwrite` or `readonly` unchanged");
    expect(skill).toContain("this flow configures only the current instance");
    expect(skill).toContain("must be repeated from each instance");
    expect(skill).toContain("Arc - <organisation> - <instance>");
    expect(skill).toContain("Arc web - <instance hostname>");
    expect(skill).toContain("separate Web OAuth client named for each Arc instance");
    expect(skill).toContain("central company callback router is a separate custom architecture");
    expect(skill).toContain("Guide one Google page at a time");
    expect(skill).toContain("https://console.cloud.google.com/cloud-resource-manager");
    expect(skill).toContain("https://console.cloud.google.com/apis/library");
    expect(skill).toContain("apiid=calendar-json.googleapis.com");
    expect(skill).toContain("apiid=gmail.googleapis.com");
    expect(skill).toContain("apiid=drive.googleapis.com");
    expect(skill).toContain("apiid=tasks.googleapis.com");
    expect(skill).toContain("apiid=docs.googleapis.com");
    expect(skill).toContain("apiid=sheets.googleapis.com");
    expect(skill).toContain("apiid=slides.googleapis.com");
    expect(skill).toContain("Google Workspace API enablement guide");
    expect(skill).toContain("https://console.cloud.google.com/auth/branding");
    expect(skill).toContain("https://console.cloud.google.com/auth/audience");
    expect(skill).toContain("https://console.cloud.google.com/auth/scopes");
    expect(skill).toContain("https://console.cloud.google.com/auth/clients");
    expect(skill).toContain("ask for a cropped screenshot");
    expect(skill).toContain("give one precise next click");
    expect(skill).toContain("never include the downloaded client JSON");
    expect(skill).toContain("There is no separate Arc settings page");
    expect(skill).toContain("reuses the same Drive read/write connection for folder sync");
    expect(skill).toContain("`workspace-add-drive`");
    expect(skill).toContain("Never start the legacy rclone OAuth flow");
    expect(skill).toContain("same canonical Vault ref");
    expect(skill).toContain("do not prove that every selected API is enabled");
    expect(skill).toContain("Docs, Sheets and Slides need a concrete resource");
    expect(skill).toContain("`SERVICE_DISABLED`, `accessNotConfigured`");
    expect(skill).toContain("Do not restart OAuth, replace the Vault item");
    expect(skill).not.toContain("gws auth login");
  });

  it("routes Gmail filter changes to the opt-in Gmail settings option instead of a retry", async () => {
    const [router, gmail, shared] = await Promise.all([
      readFile(path.join(repoRoot, "runtime", "assets", "skills", "google-workspace", "SKILL.md"), "utf8"),
      readFile(path.join(repoRoot, "runtime", "assets", "skill-data", "gws-gmail", "SKILL.md"), "utf8"),
      readFile(path.join(repoRoot, "runtime", "assets", "skill-data", "gws-shared", "SKILL.md"), "utf8"),
    ]);

    // Setup: a separate opt-in, passed with services and access, off unless chosen.
    expect(router).toContain("**Gmail settings: filters and vacation reply** is a separate opt-in");
    expect(router).toContain("filters can archive, delete or relabel incoming mail");
    expect(router).toContain("stays off unless the user turns it on");
    expect(router).toContain("`options:{services,access,gmailSettings}`");
    expect(router).not.toContain("`options:{services,access}`");
    // Existing connections: read what is granted, then re-consent with the same reference.
    expect(router).toContain("lists `capabilities`");
    expect(router).toContain('`options:{services:["gmail"],access:"readwrite",gmailSettings:true}`');
    expect(router).toContain("Google keeps the access the connection already has");
    expect(router).toContain("never fixed by repeating the same choices");
    // Internal apps list no scopes on Data Access (Google's consent-screen guide).
    expect(router).toContain("an Internal app needs no scopes listed here");

    expect(gmail).toContain("## Filters and the vacation reply");
    expect(gmail).toContain("opt-in **Gmail settings** option");
    expect(gmail).toContain("`gmail-settings` row");
    expect(gmail).toContain("do not run or retry it");
    expect(gmail).toContain("filters can archive, delete or relabel incoming mail");
    expect(gmail).toContain("Gmail has no filter update");
    expect(gmail).toContain("An error for one of those is final");

    expect(shared).toContain("fails the same way on every retry");
    expect(shared).toContain("opt-in Gmail settings option");
    expect(shared).toContain("any other agent reports what is missing to the operator");
  });

  it("keeps gws on demand and its maintenance check monthly", async () => {
    const shared = await readFile(
      path.join(repoRoot, "runtime", "assets", "skill-data", "gws-shared", "SKILL.md"),
      "utf8",
    );

    expect(shared).toContain("gws` is not pre-installed");
    expect(shared).toContain("Do not bake `gws` or `gcloud` into the tenant image");
    expect(shared).toContain("## Monthly maintenance");
    expect(shared).toContain("at most once per calendar month");
    expect(shared).toContain("same-chat guided setup");
    expect(shared).toContain("Reuse the exact stable `connectionRef`");
    expect(shared).toContain("Search is discovery, not validation");
    // The shared skill carries a version; pinning the number here only breaks
    // this suite on every bump without testing anything about the contract.
    expect(shared).toMatch(/^version: \d+\.\d+\.\d+$/m);
    expect(shared).toContain("Follow the selected-service enablement and verification flow");
  });

  it("keeps per-connection GWS state inside the connected-tool runtime", async () => {
    const [shared, agenda] = await Promise.all([
      readFile(path.join(repoRoot, "runtime", "assets", "skill-data", "gws-shared", "SKILL.md"), "utf8"),
      readFile(
        path.join(repoRoot, "runtime", "assets", "skill-data", "gws-calendar-agenda", "SKILL.md"),
        "utf8",
      ),
    ]);

    expect(shared).toContain('"connectionRef"');
    expect(shared).toContain('"source": "connection"');
    expect(shared).toContain('"adapter": "google-workspace"');
    expect(shared).toContain('"id": "<connected-account-id>"');
    expect(shared).toContain("same reference in `exec.connectionRef`");
    expect(shared).toContain("selects the connection's private GWS state");
    expect(shared).toContain("closes its internal session when the process ends");
    expect(shared).toContain("Do not call `oc_vault request` or `release`");
    expect(shared).not.toContain("playerOneVaultPolicyHint");
    expect(shared).not.toContain('"vaultBinding"');
    expect(shared).toContain("one opaque subdirectory per Vault connection");
    expect(shared).toContain("Kubernetes discards this state with the pod");
    expect(shared).toContain("bare metal retains it in the isolated runtime home");
    expect(shared).toContain("account-specific helper state such as `account_timezone`");
    expect(shared).toContain("Do not inspect or delete platform state");
    expect(shared).toContain("retry in a loop");
    expect(shared).not.toContain("PLAYER_ONE_AGENT_CACHE_DIR");
    expect(shared).not.toContain('GOOGLE_WORKSPACE_CLI_CONFIG_DIR="');
    expect(shared).not.toContain("$PWD/.1p");
    // No GWS state in a temporary folder: the one mktemp is the install block's download folder.
    expect(shared.split("\n").filter((line) => line.includes("mktemp"))).toEqual(['  cd "$(mktemp -d)" &&']);
    expect(agenda).toContain("/calendar/v3/users/me/settings/timezone");
    expect(agenda).toContain("/calendar/v3/users/me/calendarList");
    expect(agenda).toContain("/calendar/v3/calendars/");
    expect(agenda).toContain("--timezone");
    expect(agenda).toContain("platform-managed state for the selected connection");
    expect(agenda).toContain("must not select or reuse that state itself");
  });

  it("presents Workspace admin as optional, and the APIs gws cannot reach as a separate sign-in", async () => {
    const read = (...parts: string[]) =>
      readFile(path.join(repoRoot, "runtime", "assets", ...parts, "SKILL.md"), "utf8");
    const [router, admin, reports, groupsSettings, ...unreachable] = await Promise.all([
      read("skills", "google-workspace"),
      read("skill-data", "gws-admin"),
      read("skill-data", "gws-admin-reports"),
      read("skill-data", "gws-groupssettings"),
      read("skill-data", "gws-cloudidentity"),
      read("skill-data", "gws-licensing"),
      read("skill-data", "gws-alertcenter"),
      read("skill-data", "gws-vault"),
    ]);

    expect(router).toContain("**Workspace admin (optional, admin accounts only)**");
    expect(router).toContain("Never suggest it unless the user explicitly asks");
    expect(router).toContain("only when the connected account has a Google Workspace admin role");
    expect(router).toContain("apiid=admin.googleapis.com");
    expect(router).toContain("consent expansion cannot fix that");
    expect(admin).toContain("**Optional on Arc.**");
    expect(reports).toContain("**Optional on Arc.**");
    // gws 0.22 has no `admin` service (seen live on mai, 2026-10-21).
    expect(router).toContain("gws admin-reports:directory_v1 users list");
    expect(router).not.toContain("`gws admin users list");
    expect(admin).toContain("gws admin-reports:directory_v1 <resource> <method>");
    expect(reports).toContain("gws admin-reports:datatransfer_v1 transfers list");
    // The APIs gws cannot reach: the connection does not claim them, and the
    // separate sign-in is documented once, in gws-admin, with the operator's agreement.
    expect(router).not.toContain("groupssettings.googleapis.com");
    expect(admin).toContain("## Admin APIs the connection cannot reach: a separate sign-in");
    expect(admin).toContain("only with their agreement");
    expect(admin).toContain("**Trusted**");
    expect(admin).toContain("access_not_configured");
    expect(admin).toContain("lives outside Vault");
    for (const skill of [groupsSettings, ...unreachable]) {
      expect(skill).toContain("**Not reachable through the Arc connection.**");
      expect(skill).toContain("Admin APIs the connection cannot reach");
    }
  });

  it("documents YouTube as read-only and routes calls through connections request/use rather than gws", async () => {
    const router = await readFile(
      path.join(repoRoot, "runtime", "assets", "skills", "google-workspace", "SKILL.md"),
      "utf8",
    );

    expect(router).toContain("**YouTube (read-only)**");
    expect(router).toContain("https://www.googleapis.com/auth/youtube.readonly");
    expect(router).toContain("apiid=youtube.googleapis.com");
    expect(router).toContain("does not support the YouTube Data API");
    expect(router).toContain('capability:"youtube"');
    expect(router).toContain("/youtube/v3/");
  });
});
