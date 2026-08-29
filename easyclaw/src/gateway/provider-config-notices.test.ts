import { describe, expect, it, vi } from "vitest";
import {
  findProviderConfigIssues,
  formatCloudOllamaConfigKeyNotice,
  formatInjectedCuratedRowsNotice,
  reportProviderConfigNotices,
} from "./provider-config-notices.js";

/**
 * The notice these tests cover exists because the boot config scrubs were
 * deleted (2026-08-29): nothing rewrites `openclaw.json` to retire a provider
 * key or an injector-written model row any more, so the gateway has to say what
 * it sees instead. Two things are load-bearing and both are pinned below:
 *
 *  - it is SILENT on a config with nothing to report, which is nearly every
 *    instance. A notice that always fires is a notice nobody reads.
 *  - it never throws. A diagnostic that can crash-loop the gateway on the way up
 *    is worse than the key it was complaining about.
 */

const CONFIG_KEY_FIXTURE = "cloud-ollama-key-fixture-not-a-real-value";

function harness(parsed: unknown) {
  const append = vi.fn().mockResolvedValue({ ok: true });
  const run = () =>
    reportProviderConfigNotices({
      append: append as never,
      resolveSessionKey: () => "agent:main:main",
      readParsedConfig: async () => parsed,
      now: () => 1_700_000_000_000,
    });
  return { append, run };
}

describe("findProviderConfigIssues", () => {
  it("finds nothing in a config that carries no providers at all", () => {
    expect(findProviderConfigIssues({ models: {} })).toEqual({
      cloudOllamaConfigKey: false,
      injectedCuratedRows: [],
    });
  });

  it("survives a config that is not an object, or is half-written", () => {
    // The raw parse can be anything on disk. Total, not lenient-by-accident.
    for (const parsed of [
      undefined,
      null,
      "{}",
      7,
      [],
      { models: 3 },
      { models: { providers: 3 } },
    ]) {
      expect(findProviderConfigIssues(parsed)).toEqual({
        cloudOllamaConfigKey: false,
        injectedCuratedRows: [],
      });
    }
  });

  it("reports a literal cloud-ollama key in the config file", () => {
    const found = findProviderConfigIssues({
      models: { providers: { "cloud-ollama": { apiKey: CONFIG_KEY_FIXTURE } } },
    });
    expect(found.cloudOllamaConfigKey).toBe(true);
  });

  it("does NOT report an env reference or an env-var name as a config key", () => {
    // Reading an environment credential source is supported and stays supported
    // (operator ruling, 2026-08-26). `${VAR}` is resolved at config load, and an
    // ALL_CAPS token is the env var's NAME, which the self-hosted wizard writes
    // there. Neither is a secret sitting in the file, so telling the operator to
    // move it would be telling them to move nothing. Paired with the case above:
    // same shape, only the value differs.
    for (const apiKey of ["${CLOUD_OLLAMA_API_KEY}", "CLOUD_OLLAMA_API_KEY", "   ", ""]) {
      const found = findProviderConfigIssues({
        models: { providers: { "cloud-ollama": { apiKey } } },
      });
      expect(found.cloudOllamaConfigKey, apiKey).toBe(false);
    }
  });

  it("reports injector-shaped curated rows, by provider and id", () => {
    const found = findProviderConfigIssues({
      models: {
        providers: {
          anthropic: { models: [{ id: "claude-opus-4-8", api: "anthropic-messages" }] },
          "openai-codex": { models: [{ id: "gpt-5.5-codex", api: "openai-codex-responses" }] },
        },
      },
    });
    expect(found.injectedCuratedRows).toEqual([
      "anthropic/claude-opus-4-8",
      "openai-codex/gpt-5.5-codex",
    ]);
  });

  it("leaves an operator's own rows alone: no dispatch api, or not a curated provider", () => {
    // The fingerprint is `api` WITHIN the curated provider set, and both halves
    // matter. A curated provider's row without `api` is an operator override of
    // display metadata; an api-bearing row under a custom provider id is how a
    // self-hosted endpoint is configured, and how zai/xai/moonshot/kimi are
    // meant to be pinned. Reporting either would be wrong.
    const found = findProviderConfigIssues({
      models: {
        providers: {
          anthropic: { models: [{ id: "claude-opus-4-8", contextWindow: 200000 }] },
          "my-vllm": { models: [{ id: "llama-3", api: "openai-completions" }] },
          zai: { models: [{ id: "glm-4.6", api: "openai-completions" }] },
        },
      },
    });
    expect(found.injectedCuratedRows).toEqual([]);
  });

  it("names a row with no id rather than dropping it", () => {
    const found = findProviderConfigIssues({
      models: { providers: { google: { models: [{ api: "google-generative-ai" }] } } },
    });
    expect(found.injectedCuratedRows).toEqual(["google/<unknown>"]);
  });
});

describe("notice text", () => {
  it("names the key and the remedy an operator can actually follow", () => {
    const text = formatCloudOllamaConfigKeyNotice();
    expect(text).toContain("models.providers.cloud-ollama.apiKey");
    expect(text).toContain("Settings > Providers");
    expect(text).toContain("providers.connect");
    // The credentials file is NOT the remedy any more: nothing writes it, so
    // sending an operator there would send them somewhere that does nothing.
    expect(text).not.toContain("credentials file");
  });

  it("says an inline row WINS over the registry, because it does", () => {
    // register-curated-providers.ts: resolution consults the inline config row
    // first (resolveExplicitModelWithRegistry), so the draft wording "they are
    // ignored" was exactly backwards and would have told operators a stale row
    // was harmless.
    const text = formatInjectedCuratedRowsNotice(["anthropic/claude-opus-4-8"]);
    expect(text).toContain("WINS");
    expect(text).toContain("anthropic/claude-opus-4-8");
    expect(text).not.toMatch(/ignored/i);
  });

  it("counts the rows it does not list rather than printing all of them", () => {
    const rows = Array.from({ length: 9 }, (_, i) => `anthropic/model-${i}`);
    const text = formatInjectedCuratedRowsNotice(rows);
    expect(text).toContain("9 model row(s)");
    expect(text).toContain("and 3 more");
    expect(text).not.toContain("anthropic/model-8");
  });
});

describe("reportProviderConfigNotices", () => {
  it("writes NOTHING for a config with neither finding", async () => {
    const { append, run } = harness({
      models: { providers: { anthropic: { models: [] }, "my-vllm": { baseUrl: "http://x" } } },
    });
    await expect(run()).resolves.toEqual({ reported: [] });
    expect(append).not.toHaveBeenCalled();
  });

  it("writes one boot notice per finding, on the main session, and never the value", async () => {
    const { append, run } = harness({
      models: {
        providers: {
          "cloud-ollama": {
            apiKey: CONFIG_KEY_FIXTURE,
            models: [{ id: "kimi-k2", api: "ollama" }],
          },
        },
      },
    });
    await expect(run()).resolves.toEqual({
      reported: ["cloud-ollama-config-key", "curated-config-rows"],
    });
    expect(append).toHaveBeenCalledTimes(2);
    const [key, rows] = append.mock.calls.map(([params]) => params);
    expect(key.sessionKey).toBe("agent:main:main");
    expect(key.type).toBe("system-notice");
    expect(key.severity).toBe("warn");
    expect(key.data).toMatchObject({
      source: "provider-config",
      key: "models.providers.cloud-ollama.apiKey",
    });
    expect(rows.data).toMatchObject({ source: "provider-config", rows: 1 });
    // The entry is durable and reaches the model: the path may travel, the
    // secret may not.
    expect(JSON.stringify(append.mock.calls)).not.toContain(CONFIG_KEY_FIXTURE);
  });

  it("keys each notice to the process, so a boot speaks once and a restart speaks again", async () => {
    const { append, run } = harness({
      models: { providers: { "cloud-ollama": { apiKey: CONFIG_KEY_FIXTURE } } },
    });
    await run();
    await run();
    const keys = append.mock.calls.map(([params]) => params.idempotencyKey);
    // Identical within the process, so appendSystemEntry's transcript dedupe
    // discards the second write rather than repeating the notice mid-boot.
    expect(keys).toEqual([
      "provider-config:cloud-ollama-config-key:1700000000000",
      "provider-config:cloud-ollama-config-key:1700000000000",
    ]);
  });

  it("does not throw when the config cannot be read", async () => {
    const append = vi.fn().mockResolvedValue({ ok: true });
    await expect(
      reportProviderConfigNotices({
        append: append as never,
        resolveSessionKey: () => "agent:main:main",
        readParsedConfig: async () => {
          throw new Error("EACCES");
        },
      }),
    ).resolves.toEqual({ reported: [] });
    expect(append).not.toHaveBeenCalled();
  });

  it("does not throw when the notice itself cannot be written", async () => {
    // Two ways to fail, both survivable: the writer refuses, and the writer
    // throws. Neither may reach the boot path that called this.
    const refused = vi.fn().mockResolvedValue({ ok: false, error: "session id not resolved" });
    const threw = vi.fn().mockRejectedValue(new Error("transcript locked"));
    const parsed = { models: { providers: { "cloud-ollama": { apiKey: CONFIG_KEY_FIXTURE } } } };
    for (const append of [refused, threw]) {
      await expect(
        reportProviderConfigNotices({
          append: append as never,
          resolveSessionKey: () => "agent:main:main",
          readParsedConfig: async () => parsed,
        }),
      ).resolves.toEqual({ reported: [] });
      expect(append).toHaveBeenCalledTimes(1);
    }
  });

  it("does not throw when the main session key cannot be resolved", async () => {
    const append = vi.fn().mockResolvedValue({ ok: true });
    await expect(
      reportProviderConfigNotices({
        append: append as never,
        resolveSessionKey: () => {
          throw new Error("no main session");
        },
        readParsedConfig: async () => ({
          models: { providers: { "cloud-ollama": { apiKey: CONFIG_KEY_FIXTURE } } },
        }),
      }),
    ).resolves.toEqual({ reported: [] });
    expect(append).not.toHaveBeenCalled();
  });
});
