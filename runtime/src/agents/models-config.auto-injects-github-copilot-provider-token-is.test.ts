// The auth single-store auto-detects ON from the dev box's real
// ~/.1p auth-profiles.json, so a test using a temp agentDir silently
// reads and writes the canonical HOME store: seeded profiles never resolve and
// the real store accumulates leaks. The decision is memoised per process, so
// this must run before the first path resolution -- module scope, above the
// imports.
process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";

import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { curatedRowsForProvider } from "../catalog/curated-models.js";
import { withEnvAsync } from "../test-utils/env.js";
import { saveAuthProfileStore } from "./auth-profiles.js";
import {
  installModelsConfigTestHooks,
  COPILOT_TEST_API_BASE_URL,
  mockCopilotAccountRead,
  withModelsTempHome as withTempHome,
  withUnsetCopilotTokenEnv,
} from "./models-config.e2e-harness.js";
import { ensurePlayerOneModelsJson } from "./models-config.js";

installModelsConfigTestHooks({ restoreFetch: true });

const PROFILE_TOKEN = "gh-profile-token"; // secret-scan-ok: inert fixture

// The catalog takes its GitHub token from the stored token profile only, never
// COPILOT_GITHUB_TOKEN, GH_TOKEN or GITHUB_TOKEN (plan one-provider-connection, phase 7).
// Each test stores its own token: the plugin remembers an account's host per token, in the plugin loader's own copy of
// the module, so a token another test read would answer from memory with no request to see.
async function storeCopilotTokenProfile(agentDir: string, fixture?: string): Promise<void> {
  const token = fixture ?? PROFILE_TOKEN; // secret-scan-ok: inert fixture
  await fs.mkdir(agentDir, { recursive: true });
  saveAuthProfileStore(
    {
      version: 1,
      profiles: { "github-copilot:default": { type: "token", provider: "github-copilot", token } }, // secret-scan-ok: inert fixture
    },
    agentDir,
  );
}

describe("models-config", () => {
  it("auto-injects github-copilot provider when a token profile is stored", async () => {
    await withTempHome(async (home) => {
      await withUnsetCopilotTokenEnv(async () => {
        mockCopilotAccountRead();
        const agentDir = path.join(home, "agent-default-base-url");
        await storeCopilotTokenProfile(agentDir);
        await ensurePlayerOneModelsJson({ models: { providers: {} } }, agentDir);

        const raw = await fs.readFile(path.join(agentDir, "models.json"), "utf8");
        const parsed = JSON.parse(raw) as {
          providers: Record<string, { baseUrl?: string; models?: Array<{ id: string }> }>;
        };

        expect(parsed.providers["github-copilot"]?.baseUrl).toBe(COPILOT_TEST_API_BASE_URL);
        // The models are the catalogue's github-copilot rows.
        const rowIds = curatedRowsForProvider("github-copilot").map((row) => row.id);
        expect(rowIds.length).toBeGreaterThan(0);
        expect(parsed.providers["github-copilot"]?.models?.map((model) => model.id)).toEqual(rowIds);
      });
    });
  });

  it("exchanges the stored profile's token, never COPILOT_GITHUB_TOKEN, GH_TOKEN or GITHUB_TOKEN", async () => {
    await withTempHome(async (home) => {
      await withEnvAsync(
        {
          COPILOT_GITHUB_TOKEN: "copilot-token", // secret-scan-ok: inert fixture
          GH_TOKEN: "gh-token", // secret-scan-ok: inert fixture
          GITHUB_TOKEN: "github-token", // secret-scan-ok: inert fixture
        },
        async () => {
          const fetchMock = mockCopilotAccountRead();
          const agentDir = path.join(home, "agent-profile-and-env");
          const token = `${PROFILE_TOKEN}-env-test`; // secret-scan-ok: inert fixture
          await storeCopilotTokenProfile(agentDir, token);

          await ensurePlayerOneModelsJson({ models: { providers: {} } }, agentDir);

          const [, opts] = fetchMock.mock.calls[0] as [string, { headers?: Record<string, string> }];
          expect(opts?.headers?.Authorization).toBe(`Bearer ${token}`);
        },
      );
    });
  });

  it("sends GitHub no token of an account off in Arc: the first account still used in Arc is asked (T-1206)", async () => {
    await withTempHome(async (home) => {
      await withUnsetCopilotTokenEnv(async () => {
        const fetchMock = mockCopilotAccountRead();
        const agentDir = path.join(home, "agent-off-in-arc");
        const offToken = `${PROFILE_TOKEN}-off-in-arc`; // secret-scan-ok: inert fixture
        const onToken = `${PROFILE_TOKEN}-on-in-arc`; // secret-scan-ok: inert fixture
        await fs.mkdir(agentDir, { recursive: true });
        saveAuthProfileStore(
          {
            version: 1,
            profiles: {
              "github-copilot:a-off": { type: "token", provider: "github-copilot", token: offToken }, // secret-scan-ok
              "github-copilot:b-on": { type: "token", provider: "github-copilot", token: onToken }, // secret-scan-ok
            },
            arcUse: { "github-copilot:a-off": { allowed: false, by: "operator", at: "2026-12-06T17:00:00.000Z" } },
          },
          agentDir,
        );

        await ensurePlayerOneModelsJson({ models: { providers: {} } }, agentDir);

        const sent = fetchMock.mock.calls.map(
          ([, opts]) => (opts as { headers?: Record<string, string> } | undefined)?.headers?.Authorization,
        );
        expect(sent).not.toContain(`Bearer ${offToken}`);
        expect(sent).toContain(`Bearer ${onToken}`);
      });
    });
  });

  it("does not inject github-copilot on env tokens alone: a token in the environment is no connection", async () => {
    await withTempHome(async (home) => {
      await withEnvAsync(
        {
          COPILOT_GITHUB_TOKEN: "copilot-token", // secret-scan-ok: inert fixture
          GH_TOKEN: "gh-token", // secret-scan-ok: inert fixture
          GITHUB_TOKEN: "github-token", // secret-scan-ok: inert fixture
        },
        async () => {
          const fetchMock = mockCopilotAccountRead();
          const agentDir = path.join(home, "agent-env-only");

          await ensurePlayerOneModelsJson({ models: { providers: {} } }, agentDir);

          expect(fetchMock).not.toHaveBeenCalled();
          const raw = await fs.readFile(path.join(agentDir, "models.json"), "utf8").catch(() => undefined);
          const parsed = raw === undefined ? undefined : (JSON.parse(raw) as { providers?: Record<string, unknown> });
          expect(parsed?.providers?.["github-copilot"]).toBeUndefined();
        },
      );
    });
  });
});
