import { createRequire } from "node:module";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkOnboardStatus } from "../../plugin/src/onboard-auth.js";

// Issue #94: onboard.status read the raw openclaw.json only, so a provider whose
// CONNECTION the gateway moved into providers.db (model-system v2) and the plugin
// scrubbed out of the config read as "no credentials" -- wrongly re-triggering
// onboarding on a fully configured tenant. checkOnboardStatus now folds the
// enabled provider-store ids in (mirroring the runtime overlay), so a scrubbed
// runnable provider (e.g. a keyless-local ollama) is still recognised, while a
// keyless curated catalogue id (anthropic/openai/openai-codex) still must not
// count on its own. Exercised against a THROWAWAY state dir, never anything live.

const require = createRequire(import.meta.url);

/** Create a providers.db with the given rows. enabled defaults to 1. */
function makeProvidersDb(stateDir: string, rows: Array<{ id: string; enabled?: boolean }>): void {
  const sqlite = require("node:sqlite") as typeof import("node:sqlite");
  const db = new sqlite.DatabaseSync(path.join(stateDir, "providers.db"));
  db.exec(
    `CREATE TABLE IF NOT EXISTS providers (id TEXT PRIMARY KEY, type TEXT NOT NULL, base_url TEXT, api TEXT, enabled INTEGER NOT NULL DEFAULT 1, discovery INTEGER NOT NULL DEFAULT 0, meta_json TEXT, position INTEGER NOT NULL DEFAULT 0);`,
  );
  const insert = db.prepare(`INSERT INTO providers (id, type, enabled) VALUES (?, ?, ?)`);
  rows.forEach((r) => insert.run(r.id, r.id, r.enabled === false ? 0 : 1));
  db.close();
}

// The five env vars onboard-auth source #2 (LLM_ENV_VARS) recognises. Cleared per
// test so a credential in the developer's own shell can't satisfy onboarding and
// mask what the store overlay is (or is not) contributing.
const LLM_ENV_VARS = [
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "OPENROUTER_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
];

describe("checkOnboardStatus -- providers-store overlay (#94)", () => {
  let dir: string;
  const saved = new Map<string, string | undefined>();

  const stash = (k: string) => saved.set(k, process.env[k]);

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "onboard-store-"));
    saved.clear();
    for (const k of ["OPENCLAW_STATE_DIR", "OPENCLAW_CONFIG_PATH", "HOME", "USERPROFILE", ...LLM_ENV_VARS]) {
      stash(k);
    }
    process.env.OPENCLAW_STATE_DIR = dir;
    delete process.env.OPENCLAW_CONFIG_PATH; // resolve <dir>/openclaw.json
    process.env.HOME = dir;
    process.env.USERPROFILE = dir;
    for (const k of LLM_ENV_VARS) delete process.env[k];
  });

  afterEach(() => {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const writeConfig = (obj: unknown) =>
    fs.writeFileSync(path.join(dir, "openclaw.json"), JSON.stringify(obj, null, 2));

  it("counts a scrubbed keyless-local provider that now lives only in the store", () => {
    // ollama's connection was migrated to the store and removed from config.
    writeConfig({ models: {} });
    makeProvidersDb(dir, [{ id: "ollama" }]);

    const status = checkOnboardStatus(dir);
    expect(status.hasCredentials).toBe(true);
    expect(status.sources).toContain("config:ollama");
  });

  it("does NOT count a keyless curated catalogue id that only lives in the store", () => {
    // A bare anthropic/openai/openai-codex connection with no matching auth is a
    // catalogue entry, not a usable credential -- it must not suppress onboarding.
    writeConfig({ models: {} });
    makeProvidersDb(dir, [
      { id: "anthropic" },
      { id: "openai" },
      { id: "openai-codex" },
    ]);

    const status = checkOnboardStatus(dir);
    expect(status.hasCredentials).toBe(false);
    expect(status.sources).toEqual([]);
  });

  it("ignores disabled store providers", () => {
    writeConfig({ models: {} });
    makeProvidersDb(dir, [{ id: "ollama", enabled: false }]);

    const status = checkOnboardStatus(dir);
    expect(status.hasCredentials).toBe(false);
  });

  it("does not double-count a provider present in both config and store (config wins)", () => {
    writeConfig({ models: { providers: { ollama: { models: [] } } } });
    makeProvidersDb(dir, [{ id: "ollama" }]);

    const status = checkOnboardStatus(dir);
    const ollamaSources = status.sources.filter((s) => s === "config:ollama");
    expect(ollamaSources).toHaveLength(1);
  });

  it("fails open to the config view when no providers.db exists", () => {
    // No store file at all -- the read-only open throws and is swallowed; the
    // config-level provider with an inline key is still counted.
    writeConfig({ models: { providers: { openrouter: { apiKey: "sk-or-test-xxxxxxxx" } } } });

    const status = checkOnboardStatus(dir);
    expect(status.hasCredentials).toBe(true);
    expect(status.sources).toContain("config:openrouter");
  });

  it("still folds the store in when the config is unreadable (the regression-fix branch)", () => {
    // The headline restructure: a config-read failure must NOT skip the store
    // fold. Write a malformed openclaw.json so JSON.parse throws; the enabled
    // store provider must still be counted.
    fs.writeFileSync(path.join(dir, "openclaw.json"), "{ this is not valid json");
    makeProvidersDb(dir, [{ id: "ollama" }]);

    const status = checkOnboardStatus(dir);
    expect(status.hasCredentials).toBe(true);
    expect(status.sources).toContain("config:ollama");
  });

  it("fails open when providers.db exists but has no providers table", () => {
    // open succeeds, the SELECT throws (no such table) -- the inner finally
    // closes the handle and the catch returns [], reverting to the config view.
    writeConfig({ models: {} });
    const sqlite = require("node:sqlite") as typeof import("node:sqlite");
    const db = new sqlite.DatabaseSync(path.join(dir, "providers.db"));
    db.exec(`CREATE TABLE unrelated (k TEXT);`);
    db.close();

    const status = checkOnboardStatus(dir);
    expect(status.hasCredentials).toBe(false);
  });
});
