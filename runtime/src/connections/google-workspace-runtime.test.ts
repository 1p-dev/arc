import { describe, expect, it } from "vitest";
import {
  GOOGLE_WORKSPACE_CONFIG_DIR_ENV,
  applyGoogleWorkspaceConnectionEnvironment,
  parseGoogleWorkspaceApiCommand,
  parseGoogleWorkspaceSchemaCommand,
  resolveGoogleWorkspaceConfigDir,
} from "./google-workspace-runtime.js";

describe("Google Workspace exec runtime", () => {
  it("accepts only one direct public method-schema command", () => {
    const parsed = parseGoogleWorkspaceSchemaCommand("gws schema calendar.events.list --resolve-refs");

    expect(parsed).toEqual({ target: "calendar.events.list", resolveRefs: true });
    expect(parseGoogleWorkspaceSchemaCommand("gws schema calendar.events.list; env")).toBeUndefined();
    expect(parseGoogleWorkspaceSchemaCommand("gws schema calendar.Event")).toBeUndefined();
  });

  it("derives a conservative Google service and access class from a direct API command", () => {
    expect(parseGoogleWorkspaceApiCommand(`gws calendar events list --params '{"calendarId":"primary"}'`)).toEqual({
      capability: "calendar",
      access: "readonly",
    });
    expect(parseGoogleWorkspaceApiCommand("gws gmail users messages send --json '{}'")).toEqual({
      capability: "gmail",
      access: "readwrite",
    });
    expect(parseGoogleWorkspaceApiCommand("gws calendar +agenda")).toEqual({
      capability: "calendar",
      access: "readonly",
    });
    expect(parseGoogleWorkspaceApiCommand("gws sheets +append --json '{}'")).toEqual({
      capability: "sheets",
      access: "readwrite",
    });
    expect(parseGoogleWorkspaceApiCommand("gws unknown resources list")).toBeUndefined();
    expect(parseGoogleWorkspaceApiCommand("gws constructor resources list")).toBeUndefined();
    expect(parseGoogleWorkspaceApiCommand("gws drive files list | env")).toBeUndefined();
    // The exec parse reads these shapes now; a direct command still has none of them.
    for (const command of [
      "gws drive files list > files.json",
      "gws drive files list < params.json",
      'gws drive files list --params "$(cat p.json)"',
      "for i in 1; do gws drive files list; done",
      "gws drive files list\nenv",
    ]) {
      expect(parseGoogleWorkspaceApiCommand(command), command).toBeUndefined();
    }
  });

  it("gives a Gmail settings write its own capability and leaves settings reads on Gmail", () => {
    // Writes under users.settings need the opt-in scope, so they are checked as Gmail settings.
    for (const command of [
      `gws gmail users settings filters create --params '{"userId":"me"}' --json '{}'`,
      `gws gmail users settings filters delete --params '{"userId":"me","id":"f1"}'`,
      `gws gmail users settings updateVacation --params '{"userId":"me"}' --json '{}'`,
      `gws Gmail Users Settings filters create --json '{}'`,
    ]) {
      expect(parseGoogleWorkspaceApiCommand(command), command).toEqual({
        capability: "gmail-settings",
        access: "readwrite",
      });
    }
    // Reads stay ordinary Gmail reads, which the existing Gmail scopes allow.
    for (const command of [
      `gws gmail users settings filters list --params '{"userId":"me"}'`,
      `gws gmail users settings filters get --params '{"userId":"me","id":"f1"}'`,
      `gws gmail users settings getVacation --params '{"userId":"me"}'`,
      `gws gmail users settings getImap --params '{"userId":"me"}'`,
    ]) {
      expect(parseGoogleWorkspaceApiCommand(command), command).toEqual({ capability: "gmail", access: "readonly" });
    }
    // Other Gmail writes are unchanged, and so is a "settings" word elsewhere.
    expect(parseGoogleWorkspaceApiCommand("gws gmail users messages modify --json '{}'")).toEqual({
      capability: "gmail",
      access: "readwrite",
    });
    expect(parseGoogleWorkspaceApiCommand('gws gmail users labels create --json \'{"name":"settings"}\'')).toEqual({
      capability: "gmail",
      access: "readwrite",
    });
    expect(parseGoogleWorkspaceApiCommand("gws calendar settings watch --json '{}'")).toEqual({
      capability: "calendar",
      access: "readwrite",
    });
  });

  it("classes Workspace admin commands by their own capability", () => {
    for (const [command, expected] of [
      [`gws admin users list --params '{"customer":"my_customer"}'`, { capability: "admin", access: "readonly" }],
      [`gws admin groups get --params '{"groupKey":"team@example.com"}'`, { capability: "admin", access: "readonly" }],
      [
        `gws admin members hasMember --params '{"groupKey":"g","memberKey":"m"}'`,
        { capability: "admin", access: "readonly" },
      ],
      [
        `gws admin members insert --params '{"groupKey":"g"}' --json '{}'`,
        { capability: "admin", access: "readwrite" },
      ],
      [`gws admin users delete --params '{"userKey":"u"}'`, { capability: "admin", access: "readwrite" }],
      [
        `gws admin users makeAdmin --params '{"userKey":"u"}' --json '{}'`,
        { capability: "admin", access: "readwrite" },
      ],
    ] as const) {
      expect(parseGoogleWorkspaceApiCommand(command), command).toEqual(expected);
    }
    // Reports and Data Transfer are their own capabilities, in the spellings gws 0.22 accepts.
    for (const [command, expected] of [
      [
        `gws admin-reports activities list --params '{"userKey":"all"}'`,
        { capability: "admin-reports", access: "readonly" },
      ],
      [`gws reports activities list`, { capability: "admin-reports", access: "readonly" }],
      [`gws admin-reports:reports_v1 userUsageReport get`, { capability: "admin-reports", access: "readonly" }],
      [`gws admin-reports activities watch --json '{}'`, { capability: "admin-reports", access: "readwrite" }],
      [`gws admin-reports:datatransfer_v1 transfers list`, { capability: "admin-datatransfer", access: "readonly" }],
      [
        `gws admin-reports --api-version datatransfer_v1 transfers insert --json '{}'`,
        { capability: "admin-datatransfer", access: "readwrite" },
      ],
    ] as const) {
      expect(parseGoogleWorkspaceApiCommand(command), command).toEqual(expected);
    }
    expect(parseGoogleWorkspaceApiCommand("gws datatransfer transfers list")).toBeUndefined();
    expect(parseGoogleWorkspaceApiCommand("gws admin-reports:alertcenter_v1beta1 alerts list")).toBeUndefined();
    // Groups settings is not part of the connection: gws 0.22 cannot call its API.
    expect(
      parseGoogleWorkspaceApiCommand(`gws groupssettings groups get --params '{"groupUniqueId":"g"}'`),
    ).toBeUndefined();
    // YouTube is on the connection for `connections request` / `use`, not gws (gws 0.22.5 has no youtube service).
    expect(parseGoogleWorkspaceApiCommand(`gws youtube subscriptions list --params '{"mine":true}'`)).toBeUndefined();
    expect(parseGoogleWorkspaceApiCommand(`gws youtube:v3 playlists list --params '{"mine":true}'`)).toBeUndefined();
  });

  it("reaches Workspace admin through the spellings gws 0.22 accepts, and no other override", () => {
    // gws 0.22 has no `admin` service; the Directory API is the Reports alias
    // with a version override (googleworkspace/cli#473). Seen live on mai,
    // 2026-10-21: `gws admin groups list` failed with "Unknown service 'admin'".
    for (const [command, expected] of [
      [
        `gws admin-reports:directory_v1 groups list --params '{"customer":"my_customer"}'`,
        { capability: "admin", access: "readonly" },
      ],
      [
        `gws admin-reports --api-version directory_v1 groups list --params '{"customer":"my_customer"}'`,
        { capability: "admin", access: "readonly" },
      ],
      [
        `gws admin-reports groups list --api-version directory_v1 --params '{"customer":"my_customer"}'`,
        { capability: "admin", access: "readonly" },
      ],
      [
        `gws reports:directory_v1 members insert --params '{"groupKey":"g"}' --json '{}'`,
        { capability: "admin", access: "readwrite" },
      ],
      [`gws admin-reports:directory_v1 groups patch --json '{}'`, { capability: "admin", access: "readwrite" }],
    ] as const) {
      expect(parseGoogleWorkspaceApiCommand(command), command).toEqual(expected);
    }
    for (const command of [
      // An override on any other service would point its grant at another API.
      "gws drive:v2 files list",
      "gws drive --api-version v2 files list",
      "gws gmail:directory_v1 users list",
      "gws admin-reports:Directory_V1 groups list",
      // Ambiguous or malformed overrides are refused rather than guessed at.
      "gws admin-reports:directory_v1 --api-version directory_v1 groups list",
      "gws admin-reports --api-version directory_v1 --api-version reports_v1 groups list",
      "gws admin-reports --api-version=directory_v1 groups list",
      "gws admin-reports groups list --api-version",
      "gws admin-reports: groups list",
      "gws admin-reports:directory_v1:extra groups list",
      "gws constructor:directory_v1 groups list",
      "gws admin-reports:constructor groups list",
    ]) {
      expect(parseGoogleWorkspaceApiCommand(command), command).toBeUndefined();
    }
  });

  it("derives stable opaque per-connection state inside the isolated home", () => {
    const first = resolveGoogleWorkspaceConfigDir({
      homeDir: "/home/ocr-secure",
      itemId: "vault-item-1",
    });
    const second = resolveGoogleWorkspaceConfigDir({
      homeDir: "/home/ocr-secure",
      itemId: "vault-item-1",
    });
    const other = resolveGoogleWorkspaceConfigDir({
      homeDir: "/home/ocr-secure",
      itemId: "vault-item-2",
    });

    expect(first).toBe(second);
    expect(first).toMatch(/^\/home\/ocr-secure\/\.cache\/player-one\/gws\/[a-f0-9]{64}$/u);
    expect(first).not.toContain("vault-item-1");
    expect(other).not.toBe(first);
  });

  it("injects only the GWS config directory for a Google Workspace connection", () => {
    const env = applyGoogleWorkspaceConnectionEnvironment({
      env: { PATH: "/usr/bin" },
      homeDir: "/home/ocr-secure",
      connection: { itemId: "vault-item-1", consumer: "google-workspace" },
    });

    expect(env.PATH).toBe("/usr/bin");
    expect(env[GOOGLE_WORKSPACE_CONFIG_DIR_ENV]).toContain("/.cache/player-one/gws/");
    expect(env).not.toHaveProperty("PLAYER_ONE_AGENT_CACHE_DIR");
  });

  it("does not alter another connected tool's environment", () => {
    expect(
      applyGoogleWorkspaceConnectionEnvironment({
        env: { PATH: "/usr/bin" },
        homeDir: "/home/ocr-secure",
        connection: { itemId: "vault-item-1", consumer: "another-tool" },
      }),
    ).toEqual({ PATH: "/usr/bin" });
  });

  it("rejects a home outside the isolated runtime namespace", () => {
    expect(() => resolveGoogleWorkspaceConfigDir({ homeDir: "/data/state", itemId: "vault-item-1" })).toThrow(
      /runtime home is invalid/u,
    );
  });
});
