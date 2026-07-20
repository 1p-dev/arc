import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  GOOGLE_WORKSPACE_CONFIG_DIR_ENV,
  applyGoogleWorkspaceConnectionEnvironment,
  buildConnectedGoogleWorkspaceSchemaCommand,
  parseGoogleWorkspaceSchemaCommand,
  resolveGoogleWorkspaceConfigDir,
} from "./google-workspace-runtime.js";

describe("Google Workspace exec runtime", () => {
  it("accepts only one direct method-schema command and builds a trusted wrapper", () => {
    const parsed = parseGoogleWorkspaceSchemaCommand(
      "gws schema calendar.events.list --resolve-refs",
    );

    expect(parsed).toEqual({ target: "calendar.events.list", resolveRefs: true });
    const command = buildConnectedGoogleWorkspaceSchemaCommand(
      parsed!,
      "/usr/local/bin/gws schema calendar.events.list --resolve-refs",
    );
    expect(command).toMatch(
      /^\/usr\/local\/bin\/gws schema calendar\.events\.list --resolve-refs && node -e /u,
    );
    expect(command).toContain("calendar.events.list");
    expect(command).not.toContain("GOOGLE_WORKSPACE_CLI_CONFIG_DIR");
    expect(
      parseGoogleWorkspaceSchemaCommand("gws schema calendar.events.list; env"),
    ).toBeUndefined();
    expect(parseGoogleWorkspaceSchemaCommand("gws schema calendar.Event")).toBeUndefined();
  });

  it("returns the exact public API destination from private Discovery state", async () => {
    const configDir = await mkdtemp(path.join(os.tmpdir(), "easy-gws-runtime-"));
    try {
      const cacheDir = path.join(configDir, "cache");
      await mkdir(cacheDir);
      await writeFile(path.join(cacheDir, "broken.json"), "not-json", "utf8");
      await writeFile(
        path.join(cacheDir, "calendar_v3.json"),
        JSON.stringify({
          id: "calendar:v3",
          name: "calendar",
          rootUrl: "https://www.googleapis.com/",
          servicePath: "calendar/v3/",
          resources: {
            events: {
              methods: {
                list: {
                  httpMethod: "GET",
                  path: "calendars/{calendarId}/events",
                },
              },
            },
          },
        }),
        "utf8",
      );
      const parsed = parseGoogleWorkspaceSchemaCommand("gws schema calendar.events.list")!;
      const command = buildConnectedGoogleWorkspaceSchemaCommand(
        parsed,
        "gws schema calendar.events.list",
      );
      const encoded = command.match(/Buffer\.from\('([^']+)'/u)?.[1];
      expect(encoded).toBeTruthy();
      const script = Buffer.from(encoded!, "base64").toString("utf8");
      const output = execFileSync(process.execPath, ["-e", script, "--", parsed.target], {
        encoding: "utf8",
        env: { ...process.env, GOOGLE_WORKSPACE_CLI_CONFIG_DIR: configDir },
      });

      expect(JSON.parse(output)).toEqual({
        easyVaultPolicyHint: {
          scheme: "https",
          host: "www.googleapis.com",
          port: 443,
          method: "GET",
          pathTemplate: "/calendar/v3/calendars/{calendarId}/events",
        },
      });
    } finally {
      await rm(configDir, { recursive: true, force: true });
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
    expect(first).toMatch(/^\/home\/ocr-secure\/\.cache\/easy\/gws\/[a-f0-9]{64}$/u);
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
    expect(env[GOOGLE_WORKSPACE_CONFIG_DIR_ENV]).toContain("/.cache/easy/gws/");
    expect(env).not.toHaveProperty("EASY_AGENT_CACHE_DIR");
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
    expect(() =>
      resolveGoogleWorkspaceConfigDir({ homeDir: "/data/state", itemId: "vault-item-1" }),
    ).toThrow(/runtime home is invalid/u);
  });
});
