import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PLAYER_ONE_CONFIG_PATH_ENV } from "../../runtime/src/canon/env-names.js";

import { resetFoldClientStateForTests } from "../../runtime/src/knowledge/fold-client.js";

/**
 * How the Fold client decides WHICH endpoint it is talking to, pinned before it
 * moves.
 *
 * The URL is non-secret routing metadata, and it is resolved in one place:
 * `FOLD_URL` first, then `fold.url` in the config file, then nothing. Every
 * caller downstream trusts that answer -- `isFoldConfigured()` gates whether a
 * memory system can be attached at all, and `getFoldBaseUrl()` is compared
 * against a binding's stored `fold_endpoint_url` before healing it, because
 * healing a binding against the WRONG endpoint on a multi-endpoint install
 * corrupts it. A resolution that silently answers null looks exactly like "Fold
 * is not set up", which is the failure this file exists to catch.
 *
 * The config path is never a literal: it comes from the canon, which these
 * tests steer with the canonical override rather than by writing to a guessed
 * location, because k8s and bare metal put it in different places.
 *
 * The module caches its config read once and never invalidates it, so the cache
 * itself is pinned: it is observable, and a change that quietly made the read
 * repeat would change when a running runtime notices an endpoint change.
 *
 * That cache lives on the PROCESS, not in module scope, so the plugin loader's
 * second graph cannot disagree with the runtime about whether Fold is
 * configured. `vi.resetModules()` therefore does not clear it -- it re-evaluates
 * the module and hands it back the same record -- and each case calls
 * `resetFoldClientStateForTests()` as well.
 */

type FoldClientModule = typeof import("../../runtime/src/knowledge/fold-client.js");

let stateDir: string;
let configPath: string;
const ENV_KEYS = ["FOLD_URL", PLAYER_ONE_CONFIG_PATH_ENV.easy, PLAYER_ONE_CONFIG_PATH_ENV.legacy] as const;
const saved: Record<string, string | undefined> = {};

beforeEach(async () => {
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  stateDir = await mkdtemp(path.join(os.tmpdir(), "fold-client-endpoint-"));
  configPath = path.join(stateDir, "1p.json");
  process.env.PLAYER_ONE_CONFIG_PATH = configPath;
  resetFoldClientStateForTests();
  vi.resetModules();
});

afterEach(async () => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  resetFoldClientStateForTests();
  vi.resetModules();
  vi.doUnmock("../../runtime/src/knowledge/fold-endpoint-credentials.js");
  await rm(stateDir, { recursive: true, force: true });
});

async function writeConfig(contents: unknown): Promise<void> {
  await writeFile(
    configPath,
    typeof contents === "string" ? contents : JSON.stringify(contents),
    "utf8",
  );
}

async function loadClientModule(): Promise<FoldClientModule> {
  return (await import("../../runtime/src/knowledge/fold-client.js")) as FoldClientModule;
}

describe("resolving the Fold endpoint URL", () => {
  it("prefers FOLD_URL over the config file", async () => {
    await writeConfig({ fold: { url: "https://config.example/fold" } });
    process.env.FOLD_URL = "https://env.example/fold";

    const fold = await loadClientModule();

    expect(fold.isFoldConfigured()).toBe(true);
    expect(fold.getFoldBaseUrl()).toBe("https://env.example/fold");
  });

  it("falls back to fold.url in the config when there is no environment override", async () => {
    await writeConfig({ fold: { url: "https://config.example/fold" } });

    const fold = await loadClientModule();

    expect(fold.isFoldConfigured()).toBe(true);
    expect(fold.getFoldBaseUrl()).toBe("https://config.example/fold");
  });

  it("treats a blank FOLD_URL as absent rather than as an empty endpoint", async () => {
    await writeConfig({ fold: { url: "https://config.example/fold" } });
    process.env.FOLD_URL = "   ";

    const fold = await loadClientModule();

    expect(fold.getFoldBaseUrl()).toBe("https://config.example/fold");
  });

  it("trims whitespace around a configured URL", async () => {
    await writeConfig({ fold: { url: "  https://config.example/fold  " } });

    const fold = await loadClientModule();

    expect(fold.getFoldBaseUrl()).toBe("https://config.example/fold");
  });

  it("strips trailing slashes, so a stored endpoint compares equal to the live one", async () => {
    process.env.FOLD_URL = "https://env.example/fold///";

    const fold = await loadClientModule();

    // `isFoldConfigured` reads the raw value and `getFoldBaseUrl` the
    // normalised one: a binding check compares against the normalised form.
    expect(fold.isFoldConfigured()).toBe(true);
    expect(fold.getFoldBaseUrl()).toBe("https://env.example/fold");
  });

  it("reports unconfigured when neither the environment nor the config names one", async () => {
    await writeConfig({ fold: {} });

    const fold = await loadClientModule();

    expect(fold.isFoldConfigured()).toBe(false);
    expect(fold.getFoldBaseUrl()).toBeNull();
  });

  it("reports unconfigured when there is no config file at all", async () => {
    const fold = await loadClientModule();

    expect(fold.isFoldConfigured()).toBe(false);
    expect(fold.getFoldBaseUrl()).toBeNull();
  });

  it("survives a malformed config rather than throwing at the call site", async () => {
    // The callers are tool handlers and prompt builders; a parse error thrown
    // from `isFoldConfigured()` would surface as a broken tool, not as
    // "Fold is not configured".
    await writeConfig("{ this is not json");

    const fold = await loadClientModule();

    expect(fold.isFoldConfigured()).toBe(false);
    expect(fold.getFoldBaseUrl()).toBeNull();
  });

  it("ignores a fold.url that is not a non-empty string", async () => {
    for (const url of [42, null, "", "   ", { href: "https://x" }]) {
      resetFoldClientStateForTests();
      vi.resetModules();
      await writeConfig({ fold: { url } });

      const fold = await loadClientModule();

      expect(fold.isFoldConfigured(), JSON.stringify(url) ?? "undefined").toBe(false);
    }
  });

  it("reads the config once and keeps the answer for the life of the module", async () => {
    await writeConfig({ fold: { url: "https://first.example/fold" } });
    const fold = await loadClientModule();
    expect(fold.getFoldBaseUrl()).toBe("https://first.example/fold");

    await writeConfig({ fold: { url: "https://second.example/fold" } });

    // No invalidation: an operator editing the config needs a restart. Pinned
    // as it stands, because a relocation that started re-reading would change
    // when a running runtime notices an endpoint change.
    expect(fold.getFoldBaseUrl()).toBe("https://first.example/fold");
  });
});

describe("the cached Fold client", () => {
  async function loadWithCredential(
    resolve: () => Promise<{ url: string; credentialId: string; token: string } | null>,
  ): Promise<FoldClientModule> {
    vi.doMock("../../runtime/src/knowledge/fold-endpoint-credentials.js", () => ({
      resolveDefaultFoldEndpointCredential: resolve,
    }));
    return await loadClientModule();
  }

  it("returns null when no endpoint credential resolves", async () => {
    const fold = await loadWithCredential(async () => null);

    expect(await fold.getFoldClient()).toBeNull();
  });

  it("reuses one client while the credential id is unchanged", async () => {
    let calls = 0;
    const fold = await loadWithCredential(async () => {
      calls += 1;
      return { url: "https://fold.example", credentialId: "endpoint:abc", token: "t" };
    });

    const first = await fold.getFoldClient();
    const second = await fold.getFoldClient();

    expect(first).not.toBeNull();
    expect(second).toBe(first);
    // The credential is still resolved every time -- that is where rotation is
    // noticed -- but the client itself is not rebuilt.
    expect(calls).toBe(2);
  });

  it("builds a new client when the credential id changes, which is how a rotation lands", async () => {
    let credentialId = "endpoint:first";
    const fold = await loadWithCredential(async () => ({
      url: "https://fold.example",
      credentialId,
      token: "t",
    }));

    const first = await fold.getFoldClient();
    credentialId = "endpoint:second";
    const second = await fold.getFoldClient();

    expect(second).not.toBe(first);
  });
});
