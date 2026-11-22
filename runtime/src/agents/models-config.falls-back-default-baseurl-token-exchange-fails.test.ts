// The auth single-store auto-detects ON from the dev box's real
// ~/.1p auth-profiles.json, so a test using a temp agentDir silently
// reads and writes the canonical HOME store: seeded profiles never resolve and
// the real store accumulates leaks. The decision is memoised per process, so
// this must run before the first path resolution -- module scope, above the
// imports.
process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";

import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { saveAuthProfileStore } from "./auth-profiles.js";
import {
  installModelsConfigTestHooks,
  COPILOT_TEST_API_BASE_URL,
  mockCopilotAccountRead,
  withUnsetCopilotTokenEnv,
  withModelsTempHome as withTempHome,
} from "./models-config.e2e-harness.js";
import { ensurePlayerOneModelsJson } from "./models-config.js";
import { COPILOT_DEFAULT_API_BASE_URL as DEFAULT_COPILOT_API_BASE_URL } from "./providers/github-copilot-api.js";

installModelsConfigTestHooks({ restoreFetch: true });

const PROFILE_TOKEN = "gh-token"; // secret-scan-ok: inert fixture

async function readCopilotBaseUrl(agentDir: string) {
  const raw = await fs.readFile(path.join(agentDir, "models.json"), "utf8");
  const parsed = JSON.parse(raw) as {
    providers: Record<string, { baseUrl?: string }>;
  };
  return parsed.providers["github-copilot"]?.baseUrl;
}

describe("models-config", () => {
  it("falls back to default baseUrl when token exchange fails", async () => {
    await withTempHome(async (home) => {
      await withUnsetCopilotTokenEnv(async () => {
        const fetchMock = vi.fn().mockResolvedValue({
          ok: false,
          status: 500,
          json: async () => ({ message: "boom" }),
        });
        globalThis.fetch = fetchMock as unknown as typeof fetch;
        // The catalog's GitHub token is the stored token profile's, never one in
        // the environment (plan one-provider-connection, phase 7).
        const agentDir = path.join(home, "agent-exchange-fails");
        await fs.mkdir(agentDir, { recursive: true });
        saveAuthProfileStore(
          {
            version: 1,
            profiles: { "github-copilot:default": { type: "token", provider: "github-copilot", token: PROFILE_TOKEN } }, // secret-scan-ok: inert fixture
          },
          agentDir,
        );

        await ensurePlayerOneModelsJson({ models: { providers: {} } }, agentDir);
        expect(fetchMock).toHaveBeenCalled();
        expect(await readCopilotBaseUrl(agentDir)).toBe(DEFAULT_COPILOT_API_BASE_URL);
      });
    });
  });

  it("uses agentDir override auth profiles for copilot injection", async () => {
    await withTempHome(async (home) => {
      await withUnsetCopilotTokenEnv(async () => {
        mockCopilotAccountRead();
        const agentDir = path.join(home, "agent-override");
        await fs.mkdir(agentDir, { recursive: true });
        await fs.writeFile(
          path.join(agentDir, "auth-profiles.json"),
          JSON.stringify(
            {
              version: 1,
              profiles: {
                "github-copilot:github": {
                  type: "token",
                  provider: "github-copilot",
                  token: "gh-profile-token",
                },
              },
            },
            null,
            2,
          ),
        );

        await ensurePlayerOneModelsJson({ models: { providers: {} } }, agentDir);

        expect(await readCopilotBaseUrl(agentDir)).toBe(COPILOT_TEST_API_BASE_URL);
      });
    });
  });
});
