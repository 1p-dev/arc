import { describe, expect, it } from "vitest";
import { INVALID_EXEC_SECRET_REF_IDS, VALID_EXEC_SECRET_REF_IDS } from "../test-utils/secret-ref-test-vectors.js";
import { validateConfigObjectRaw } from "./validation.js";
import { ModelProviderSchema } from "./zod-schema.core.js";

// A provider's inline apiKey is retired (its key is its connection's), and so
// is a header named for a credential, so the sample provider secret input is a
// behaviour header's.
const OPENAI_HEADER_PATH = "models.providers.openai.headers.X-Tenant-Route";

function validateOpenAiHeaderRef(ref: unknown) {
  return validateConfigObjectRaw({
    models: {
      providers: {
        openai: {
          baseUrl: "https://api.openai.com/v1",
          headers: { "X-Tenant-Route": ref },
          models: [{ id: "gpt-5", name: "gpt-5" }],
        },
      },
    },
  });
}

describe("config secret refs schema", () => {
  it("accepts top-level secrets sources and model provider header refs", () => {
    const result = validateConfigObjectRaw({
      secrets: {
        providers: {
          default: { source: "env" },
          filemain: {
            source: "file",
            path: "~/.1p/secrets.json",
            mode: "json",
            timeoutMs: 10_000,
          },
          vault: {
            source: "exec",
            command: "/usr/local/bin/player-one-secret-resolver",
            args: ["resolve"],
            allowSymlinkCommand: true,
          },
        },
      },
      models: {
        providers: {
          openai: {
            baseUrl: "https://api.openai.com/v1",
            headers: { "X-Tenant-Route": { source: "env", provider: "default", id: "OPENAI_TENANT_ROUTE" } },
            models: [{ id: "gpt-5", name: "gpt-5" }],
          },
        },
      },
    });

    expect(result.ok).toBe(true);
  });

  it("refuses a provider's retired inline apiKey, a reference included", () => {
    const ref = { source: "env", provider: "default", id: "OPENAI_API_KEY" };
    const provider = () => ({ baseUrl: "https://api.openai.com/v1", apiKey: ref, models: [] });

    const result = validateConfigObjectRaw({ models: { providers: { openai: provider() } } });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(
        result.issues.some(
          (issue) =>
            issue.path === "models.providers" && issue.message.includes("models.providers.*.apiKey, and a provider's"),
        ),
      ).toBe(true);
    }
    // The strict provider schema names the key should the migration not reach it.
    const parsed = ModelProviderSchema.safeParse(provider());
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues.some((issue) => issue.code === "unrecognized_keys")).toBe(true);
  });

  it("refuses a header named for a credential, a reference included", () => {
    const ref = { source: "env", provider: "default", id: "OPENAI_API_KEY" };
    const provider = () => ({ baseUrl: "https://api.openai.com/v1", headers: { "x-api-key": ref }, models: [] });

    const result = validateConfigObjectRaw({ models: { providers: { openai: provider() } } });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(
        result.issues.some(
          (issue) => issue.path === "models.providers" && issue.message.includes("header named for a credential"),
        ),
      ).toBe(true);
    }
    // The provider schema refuses it at its own path, so a boot drops the header alone.
    const parsed = ModelProviderSchema.safeParse(provider());
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues.some((issue) => issue.path.join(".") === "headers.x-api-key")).toBe(true);
  });

  it("accepts openai-codex-responses as a model api value", () => {
    const result = validateConfigObjectRaw({
      models: {
        providers: {
          "openai-codex": {
            baseUrl: "https://chatgpt.com/backend-api",
            api: "openai-codex-responses",
            models: [{ id: "gpt-5.4", name: "gpt-5.4" }],
          },
        },
      },
    });

    expect(result.ok).toBe(true);
  });

  it("accepts googlechat serviceAccount refs", () => {
    const result = validateConfigObjectRaw({
      channels: {
        googlechat: {
          serviceAccountRef: {
            source: "file",
            provider: "filemain",
            id: "/channels/googlechat/serviceAccount",
          },
        },
      },
    });

    expect(result.ok).toBe(true);
  });

  it("accepts skills entry apiKey refs", () => {
    const result = validateConfigObjectRaw({
      skills: {
        entries: {
          "review-pr": {
            enabled: true,
            apiKey: { source: "env", provider: "default", id: "SKILL_REVIEW_PR_API_KEY" },
          },
        },
      },
    });

    expect(result.ok).toBe(true);
  });

  it('accepts file refs with id "value" for singleValue mode providers', () => {
    const result = validateConfigObjectRaw({
      secrets: {
        providers: {
          rawfile: {
            source: "file",
            path: "~/.1p/token.txt",
            mode: "singleValue",
          },
        },
      },
      models: {
        providers: {
          openai: {
            baseUrl: "https://api.openai.com/v1",
            headers: { "X-Tenant-Route": { source: "file", provider: "rawfile", id: "value" } },
            models: [{ id: "gpt-5", name: "gpt-5" }],
          },
        },
      },
    });

    expect(result.ok).toBe(true);
  });

  it("rejects invalid secret ref id", () => {
    const result = validateOpenAiHeaderRef({
      source: "env",
      provider: "default",
      id: "bad id with spaces",
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.issues.some((issue) => issue.path.includes(OPENAI_HEADER_PATH))).toBe(true);
    }
  });

  it("rejects env refs that are not env var names", () => {
    const result = validateOpenAiHeaderRef({
      source: "env",
      provider: "default",
      id: "/providers/openai/apiKey",
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(
        result.issues.some(
          (issue) => issue.path.includes(OPENAI_HEADER_PATH) && issue.message.includes("Env secret reference id"),
        ),
      ).toBe(true);
    }
  });

  it("rejects file refs that are not absolute JSON pointers", () => {
    const result = validateOpenAiHeaderRef({
      source: "file",
      provider: "default",
      id: "providers/openai/apiKey",
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(
        result.issues.some(
          (issue) => issue.path.includes(OPENAI_HEADER_PATH) && issue.message.includes("absolute JSON pointer"),
        ),
      ).toBe(true);
    }
  });

  it("accepts valid exec secret reference ids", () => {
    for (const id of VALID_EXEC_SECRET_REF_IDS) {
      const result = validateOpenAiHeaderRef({
        source: "exec",
        provider: "vault",
        id,
      });
      expect(result.ok, `expected valid exec ref id: ${id}`).toBe(true);
    }
  });

  it("rejects invalid exec secret reference ids", () => {
    for (const id of INVALID_EXEC_SECRET_REF_IDS) {
      const result = validateOpenAiHeaderRef({
        source: "exec",
        provider: "vault",
        id,
      });
      expect(result.ok, `expected invalid exec ref id: ${id}`).toBe(false);
      if (!result.ok) {
        expect(result.issues.some((issue) => issue.path.includes(OPENAI_HEADER_PATH))).toBe(true);
      }
    }
  });
});
