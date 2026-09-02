import AjvPkg from "ajv";
import { describe, expect, it, vi } from "vitest";
import { isSecretRef, type SecretRef } from "../config/types.secrets.js";
import { SecretRefSchema as ConfigSecretRefSchema } from "../config/zod-schema.core.js";
import { SecretRefSchema as ProtocolSecretRefSchema } from "../gateway/protocol/schema/primitives.js";
import { resolveSecretRefString, resolveSecretRefValues } from "./resolve.js";

const ref = { source: "vault" as const, provider: "easy", id: "opaque-item-id" };

describe("native Easy vault references", () => {
  it("uses one strict shape across runtime, config and protocol schemas", () => {
    const Ajv = AjvPkg as unknown as new (opts?: object) => import("ajv").default;
    const validateProtocol = new Ajv({ allErrors: true, strict: false }).compile(
      ProtocolSecretRefSchema,
    );

    expect(isSecretRef(ref)).toBe(true);
    expect(ConfigSecretRefSchema.safeParse(ref).success).toBe(true);
    expect(validateProtocol(ref)).toBe(true);
    expect(
      ConfigSecretRefSchema.safeParse({ ...ref, provider: "operator-selected-alias" }).success,
    ).toBe(false);
    expect(validateProtocol({ ...ref, provider: "operator-selected-alias" })).toBe(false);
  });

  it("resolves in-process through an explicitly supplied trusted resolver", async () => {
    const vaultResolver = vi.fn(async (candidate: SecretRef) => {
      expect(candidate).toEqual(ref);
      return "vault-secret-value";
    });

    await expect(resolveSecretRefString(ref, { config: {}, vaultResolver })).resolves.toBe(
      "vault-secret-value",
    );
    expect(vaultResolver).toHaveBeenCalledTimes(1);
  });

  it("deduplicates vault refs in a batch without configuring a shell provider", async () => {
    const vaultResolver = vi.fn(async () => "shared-value");
    const resolved = await resolveSecretRefValues([ref, ref], { config: {}, vaultResolver });

    expect(resolved.get("vault:easy:opaque-item-id")).toBe("shared-value");
    expect(vaultResolver).toHaveBeenCalledTimes(1);
  });

  it("fails closed when the trusted resolver is absent", async () => {
    await expect(resolveSecretRefString(ref, { config: {} })).rejects.toThrow(
      /vault resolver is unavailable/i,
    );
  });

  it("does not reuse a vault value across authorisation contexts", async () => {
    const cache = { resolvedByRefKey: new Map<string, Promise<unknown>>() };

    await expect(
      resolveSecretRefString(ref, {
        config: {},
        cache,
        vaultResolver: async () => "project-a-value",
      }),
    ).resolves.toBe("project-a-value");
    await expect(
      resolveSecretRefString(ref, {
        config: {},
        cache,
        vaultResolver: async () => "project-b-value",
      }),
    ).resolves.toBe("project-b-value");
  });
});
