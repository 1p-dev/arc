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
  mockCopilotTokenExchangeSuccess,
  withModelsTempHome as withTempHome,
  withUnsetCopilotTokenEnv,
} from "./models-config.e2e-harness.js";
import { ensurePlayerOneModelsJson } from "./models-config.js";

installModelsConfigTestHooks({ restoreFetch: true });

const PROFILE_TOKEN = "gh-profile-token"; // secret-scan-ok: inert fixture

// The catalog takes its GitHub token from the stored token profile only, never
// COPILOT_GITHUB_TOKEN, GH_TOKEN or GITHUB_TOKEN (plan one-provider-connection, phase 7).
async function storeCopilotTokenProfile(agentDir: string): Promise<void> {
  await fs.mkdir(agentDir, { recursive: true });
  saveAuthProfileStore(
    {
      version: 1,
      profiles: { "github-copilot:default": { type: "token", provider: "github-copilot", token: PROFILE_TOKEN } }, // secret-scan-ok: inert fixture
    },
    agentDir,
  );
}

describe("models-config", () => {
  it("auto-injects github-copilot provider when a token profile is stored", async () => {
    await withTempHome(async (home) => {
      await withUnsetCopilotTokenEnv(async () => {
        mockCopilotTokenExchangeSuccess();
        const agentDir = path.join(home, "agent-default-base-url");
        await storeCopilotTokenProfile(agentDir);
        await ensurePlayerOneModelsJson({ models: { providers: {} } }, agentDir);

        const raw = await fs.readFile(path.join(agentDir, "models.json"), "utf8");
        const parsed = JSON.parse(raw) as {
          providers: Record<string, { baseUrl?: string; models?: Array<{ id: string }> }>;
        };

        expect(parsed.providers["github-copilot"]?.baseUrl).toBe("https://api.copilot.example");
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
          const fetchMock = mockCopilotTokenExchangeSuccess();
          const agentDir = path.join(home, "agent-profile-and-env");
          await storeCopilotTokenProfile(agentDir);

          await ensurePlayerOneModelsJson({ models: { providers: {} } }, agentDir);

          const [, opts] = fetchMock.mock.calls[0] as [string, { headers?: Record<string, string> }];
          expect(opts?.headers?.Authorization).toBe(`Bearer ${PROFILE_TOKEN}`);
        },
      );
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
          const fetchMock = mockCopilotTokenExchangeSuccess();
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
