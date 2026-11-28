import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { withEnvAsync } from "../test-utils/env.js";
import { __testing as oauthRefreshFailureTesting } from "./auth-profiles/oauth-refresh-failure.js";
import { resolveApiKeyForProfile } from "./auth-profiles/oauth.js";
import {
  __testing as runtimeCredentialUpdateTesting,
  subscribeToAuthProfileCredentialUpdates,
} from "./auth-profiles/runtime-credential-updates.js";
import { ensureAuthProfileStore, resolveAuthProfileStoreIdentity } from "./auth-profiles/store.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";

const CHUTES_TOKEN_ENDPOINT = "https://api.chutes.ai/idp/token";

describe("auth-profiles (chutes)", () => {
  let tempDir: string | null = null;

  afterEach(async () => {
    vi.unstubAllGlobals();
    oauthRefreshFailureTesting.clearTerminalBlocks();
    runtimeCredentialUpdateTesting.reset();
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true });
      tempDir = null;
    }
  });

  it("refreshes expired Chutes OAuth credentials", async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-chutes-"));
    const agentDir = path.join(tempDir, "agents", "main", "agent");
    await withEnvAsync(
      {
        PLAYER_ONE_STATE_DIR: tempDir,
        PLAYER_ONE_AGENT_DIR: agentDir,
        PI_CODING_AGENT_DIR: agentDir,
        PLAYER_ONE_AUTH_SINGLE_STORE: "0",
        CHUTES_CLIENT_ID: undefined,
      },
      async () => {
        const authProfilePath = path.join(agentDir, "auth-profiles.json");
        await fs.mkdir(path.dirname(authProfilePath), { recursive: true });

        const store: AuthProfileStore = {
          version: 1,
          profiles: {
            "chutes:default": {
              type: "oauth",
              provider: "chutes",
              access: "at_old",
              refresh: "rt_old",
              expires: Date.now() - 60_000,
              clientId: "cid_test",
            },
          },
        };
        await fs.writeFile(authProfilePath, `${JSON.stringify(store)}\n`);

        const fetchSpy = vi.fn(async (input: string | URL) => {
          const url = typeof input === "string" ? input : input.toString();
          if (url !== CHUTES_TOKEN_ENDPOINT) {
            return new Response("not found", { status: 404 });
          }
          return new Response(
            JSON.stringify({
              access_token: "at_new",
              expires_in: 3600,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        });
        vi.stubGlobal("fetch", fetchSpy);

        const publishedAccessTokens: string[] = [];
        const unsubscribe = subscribeToAuthProfileCredentialUpdates({
          storeIdentity: resolveAuthProfileStoreIdentity(agentDir),
          provider: "chutes",
          profileIds: ["chutes:default"],
          onUpdate: (update) => {
            publishedAccessTokens.push(update.credential.access);
          },
        });

        const loaded = ensureAuthProfileStore();
        const resolved = await resolveApiKeyForProfile({
          store: loaded,
          profileId: "chutes:default",
        });

        expect(resolved?.apiKey).toBe("at_new");
        expect(fetchSpy).toHaveBeenCalled();
        expect(publishedAccessTokens).toEqual(["at_new"]);
        unsubscribe();

        const persisted = JSON.parse(await fs.readFile(authProfilePath, "utf8")) as {
          profiles?: Record<string, { access?: string }>;
        };
        expect(persisted.profiles?.["chutes:default"]?.access).toBe("at_new");
      },
    );
  });

  it("never reuses a Chutes refresh token after a malformed 2xx response", async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-chutes-consumed-"));
    const agentDir = path.join(tempDir, "agents", "main", "agent");
    await withEnvAsync(
      {
        PLAYER_ONE_STATE_DIR: tempDir,
        PLAYER_ONE_AGENT_DIR: agentDir,
        PI_CODING_AGENT_DIR: agentDir,
        PLAYER_ONE_AUTH_SINGLE_STORE: "0",
        CHUTES_CLIENT_ID: undefined,
      },
      async () => {
        const authProfilePath = path.join(agentDir, "auth-profiles.json");
        await fs.mkdir(path.dirname(authProfilePath), { recursive: true });
        await fs.writeFile(
          authProfilePath,
          `${JSON.stringify({
            version: 1,
            profiles: {
              "chutes:default": {
                type: "oauth",
                provider: "chutes",
                access: "at_old",
                refresh: "rt_old",
                expires: Date.now() - 60_000,
                clientId: "cid_test",
              },
            },
          })}\n`,
        );

        const fetchSpy = vi.fn(async () =>
          Response.json({
            refresh_token: "rt_rotated",
            expires_in: 3600,
          }),
        );
        vi.stubGlobal("fetch", fetchSpy);

        const loaded = ensureAuthProfileStore();
        const resolve = () =>
          resolveApiKeyForProfile({
            store: loaded,
            profileId: "chutes:default",
          });

        await expect(resolve()).rejects.toMatchObject({
          reason: "auth_permanent",
          code: "oauth_refresh_reconnect_required",
        });
        await expect(resolve()).rejects.toMatchObject({
          reason: "auth_permanent",
          code: "oauth_refresh_reconnect_required",
        });
        expect(fetchSpy).toHaveBeenCalledTimes(1);

        const persisted = JSON.parse(await fs.readFile(authProfilePath, "utf8")) as AuthProfileStore;
        expect(persisted.profiles["chutes:default"]).toMatchObject({
          access: "at_old",
          refresh: "rt_old",
        });
        expect(persisted.usageStats?.["chutes:default"]?.oauthRefreshFailure).toMatchObject({
          kind: "terminal",
          attemptCount: 1,
        });
      },
    );
  });
});
