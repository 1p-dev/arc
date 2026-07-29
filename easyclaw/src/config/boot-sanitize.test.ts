import { describe, expect, it } from "vitest";
import { sanitizeConfigForBoot } from "./boot-sanitize.js";

describe("sanitizeConfigForBoot", () => {
  it("drops an unknown top-level key and keeps the valid remainder", () => {
    const result = sanitizeConfigForBoot({
      agents: { list: [{ id: "main" }] },
      nope: true,
    });
    expect(result).not.toBeNull();
    expect(result?.droppedPaths).toContain("nope");
    expect(((result?.config ?? {}) as { nope?: unknown }).nope).toBeUndefined();
    expect(result?.config.agents?.list?.[0]?.id).toBe("main");
  });

  it("preserves valid security settings while dropping only the offending key", () => {
    // The fail-closed concern: an invalid config must never silently drop a
    // valid security field. Only `nope` is invalid here, so the WhatsApp
    // allowlist must survive untouched.
    const result = sanitizeConfigForBoot({
      agents: { list: [{ id: "main" }] },
      nope: true,
      channels: {
        whatsapp: {
          dmPolicy: "allowlist",
          allowFrom: ["+1234567890"],
        },
      },
    });
    expect(result).not.toBeNull();
    expect(result?.config.channels?.whatsapp?.dmPolicy).toBe("allowlist");
    expect(result?.config.channels?.whatsapp?.allowFrom).toEqual(["+1234567890"]);
    expect(result?.droppedPaths).toEqual(["nope"]);
  });

  it("drops a field whose value fails its own schema (reverts to default)", () => {
    const result = sanitizeConfigForBoot({
      agents: { list: [{ id: "main" }] },
      channels: {
        whatsapp: {
          dmPolicy: "definitely-not-a-valid-policy",
          allowFrom: ["+1234567890"],
        },
      },
    });
    expect(result).not.toBeNull();
    expect(result?.droppedPaths).toContain("channels.whatsapp.dmPolicy");
    expect(result?.config.channels?.whatsapp?.dmPolicy).not.toBe("definitely-not-a-valid-policy");
    // The sibling valid field is retained.
    expect(result?.config.channels?.whatsapp?.allowFrom).toEqual(["+1234567890"]);
  });

  it("drops an invalid array item when its required child is missing", () => {
    const validModel = {
      id: "gpt-5.5",
      name: "gpt-5.5",
      api: "openai-codex-responses",
      reasoning: true,
      input: ["text"],
      contextWindow: 240_000,
      maxTokens: 128_000,
    };
    const result = sanitizeConfigForBoot({
      models: {
        providers: {
          "openai-codex": {
            baseUrl: "https://chatgpt.com/backend-api/codex",
            models: [
              validModel,
              {
                api: "openai-codex-responses",
                reasoning: true,
                input: ["text"],
                contextWindow: 240_000,
                maxTokens: 128_000,
              },
            ],
          },
        },
      },
    });

    expect(result).not.toBeNull();
    expect(result?.droppedPaths).toEqual(["models.providers.openai-codex.models.1"]);
    expect(result?.config.models?.providers?.["openai-codex"]?.models).toHaveLength(1);
    expect(result?.config.models?.providers?.["openai-codex"]?.models?.[0]).toMatchObject(
      validModel,
    );
  });

  it("returns null for a non-object / empty input (nothing to preserve)", () => {
    expect(sanitizeConfigForBoot(undefined)).toBeNull();
    expect(sanitizeConfigForBoot("string")).toBeNull();
    expect(sanitizeConfigForBoot([])).toBeNull();
    expect(sanitizeConfigForBoot({})).toBeNull();
  });

  it("refuses to sanitize when it would drop an $include directive", () => {
    const result = sanitizeConfigForBoot({
      agents: { list: [{ id: "main" }] },
      $include: "./other.json",
      nope: true,
    });
    expect(result).toBeNull();
  });

  it("returns null when there is nothing invalid to strip", () => {
    // A fully valid config should not be reported as sanitized.
    expect(sanitizeConfigForBoot({ agents: { list: [{ id: "main" }] } })).toBeNull();
  });

  it("drops a nested unknown key without touching its valid siblings", () => {
    const result = sanitizeConfigForBoot({
      agents: { list: [{ id: "main" }] },
      channels: {
        telegram: {
          enabled: true,
          botToken: "tg-token",
          somethingRemoved: 123,
        },
      },
    });
    expect(result).not.toBeNull();
    expect(result?.droppedPaths).toContain("channels.telegram.somethingRemoved");
    expect(result?.config.channels?.telegram?.enabled).toBe(true);
    expect(((result?.config.channels?.telegram ?? {}) as { botToken?: string }).botToken).toBe(
      "tg-token",
    );
  });

  it("drops multiple unrelated offending keys in one pass", () => {
    const result = sanitizeConfigForBoot({
      agents: { list: [{ id: "main" }] },
      bogusOne: 1,
      bogusTwo: 2,
      channels: { whatsapp: { dmPolicy: "allowlist", allowFrom: ["+1"] } },
    });
    expect(result).not.toBeNull();
    expect(result?.droppedPaths).toEqual(expect.arrayContaining(["bogusOne", "bogusTwo"]));
    expect(result?.config.channels?.whatsapp?.dmPolicy).toBe("allowlist");
  });
});
