process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";

import { mkdtempSync, rmSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderPlugin } from "player-one/plugin-sdk/provider-models";
import { afterEach, describe, expect, it, vi } from "vitest";

const resolveCopilotApiBaseMock = vi.hoisted(() =>
  vi.fn(async ({ githubToken }: { githubToken: string }) => ({
    baseUrl: `https://copilot.invalid/${githubToken}`,
    token: githubToken,
  })),
);

vi.mock("player-one/plugin-sdk/provider-github-copilot", async (importOriginal) => {
  const actual = await importOriginal<typeof import("player-one/plugin-sdk/provider-github-copilot")>();
  return {
    ...actual,
    resolveCopilotApiBase: resolveCopilotApiBaseMock,
  };
});

const { default: githubCopilotPlugin } = await import("./index.js");

const OFF = { allowed: false, by: "operator", at: "2026-12-06T17:00:00.000Z" };
const TOKEN_A = "ghu_token_first_account"; // pragma: allowlist secret
const TOKEN_B = "ghu_token_second_account"; // pragma: allowlist secret

function getRegisteredProvider(): ProviderPlugin {
  let registered: ProviderPlugin | undefined;
  githubCopilotPlugin.register({
    registerProvider(provider: ProviderPlugin) {
      registered = provider;
    },
  } as Parameters<typeof githubCopilotPlugin.register>[0]);
  if (!registered) {
    throw new Error("github-copilot provider was not registered");
  }
  return registered;
}

const tempDirs: string[] = [];

async function makeStoreDir(extra: Record<string, unknown>): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "copilot-usable-test-"));
  tempDirs.push(dir);
  await writeFile(
    join(dir, "auth-profiles.json"),
    JSON.stringify({
      version: 1,
      profiles: {
        "github-copilot:first": { type: "token", provider: "github-copilot", token: TOKEN_A }, // pragma: allowlist secret
        "github-copilot:second": { type: "token", provider: "github-copilot", token: TOKEN_B }, // pragma: allowlist secret
      },
      ...extra,
    }),
    "utf8",
  );
  return dir;
}

describe("github-copilot catalog first-key shortcut uses account order and usable-now filter", () => {
  const provider = getRegisteredProvider();

  afterEach(() => {
    resolveCopilotApiBaseMock.mockClear();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  async function runCatalog(agentDir: string) {
    return await provider.catalog!.run({
      config: {},
      agentDir,
      env: {},
      resolveProviderApiKey: () => ({ apiKey: undefined }),
      resolveProviderAuth: () => ({ apiKey: undefined, mode: "none", source: "none" }),
    });
  }

  it("respects stored account order", async () => {
    const dir = await makeStoreDir({ order: { "github-copilot": ["github-copilot:second", "github-copilot:first"] } });
    await runCatalog(dir);
    expect(resolveCopilotApiBaseMock).toHaveBeenCalledWith({ githubToken: TOKEN_B });
  });

  it("skips off-in-Arc, operator-disabled, suspended, and cooled accounts", async () => {
    const now = Date.now();
    const future = now + 60 * 60_000;

    await runCatalog(await makeStoreDir({ arcUse: { "github-copilot:first": OFF } }));
    expect(resolveCopilotApiBaseMock).toHaveBeenLastCalledWith({ githubToken: TOKEN_B });

    await runCatalog(await makeStoreDir({ operatorDisabled: { "github-copilot:first": { setAt: now - 1_000 } } }));
    expect(resolveCopilotApiBaseMock).toHaveBeenLastCalledWith({ githubToken: TOKEN_B });

    await runCatalog(
      await makeStoreDir({
        usageStats: { "github-copilot:first": { disabledReason: "suspended", disabledUntil: future, errorCount: 1 } },
      }),
    );
    expect(resolveCopilotApiBaseMock).toHaveBeenLastCalledWith({ githubToken: TOKEN_B });

    await runCatalog(
      await makeStoreDir({
        usageStats: { "github-copilot:first": { cooldownUntil: future, errorCount: 2 } },
      }),
    );
    expect(resolveCopilotApiBaseMock).toHaveBeenLastCalledWith({ githubToken: TOKEN_B });
  });

  it("sends no token when every account is unusable", async () => {
    const now = Date.now();
    const future = now + 60 * 60_000;
    const dir = await makeStoreDir({
      operatorDisabled: { "github-copilot:first": { setAt: now - 1_000 } },
      usageStats: { "github-copilot:second": { disabledReason: "suspended", disabledUntil: future, errorCount: 1 } },
    });
    const result = await runCatalog(dir);
    expect(resolveCopilotApiBaseMock).not.toHaveBeenCalled();
    expect(result).not.toBeNull();
  });
});
