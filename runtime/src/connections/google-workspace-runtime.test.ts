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

  it("classes Workspace admin and Groups settings commands by their own capability", () => {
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
      [
        `gws groupssettings groups get --params '{"groupUniqueId":"g"}'`,
        { capability: "groupssettings", access: "readonly" },
      ],
      [
        `gws groupssettings groups patch --params '{"groupUniqueId":"g"}' --json '{}'`,
        { capability: "groupssettings", access: "readwrite" },
      ],
    ] as const) {
      expect(parseGoogleWorkspaceApiCommand(command), command).toEqual(expected);
    }
    // Reports and Data Transfer are separate Admin SDK APIs this connection does not cover.
    expect(parseGoogleWorkspaceApiCommand("gws admin-reports activities list")).toBeUndefined();
    expect(parseGoogleWorkspaceApiCommand("gws datatransfer transfers list")).toBeUndefined();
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
