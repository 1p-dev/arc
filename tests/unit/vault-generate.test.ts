import { describe, expect, it } from "vitest";
import {
  InvalidVaultGenerateSpecError,
  VAULT_GENERATE_FORMATS,
  generateVaultSecretValue,
  parseVaultGenerateSpec,
} from "../../easyclaw/src/vault/generate.js";

const CHARSET_PATTERNS = {
  hex: /^[0-9a-f]+$/,
  base64url: /^[A-Za-z0-9_-]+$/,
  alphanumeric: /^[A-Za-z0-9]+$/,
  printable: /^[A-Za-z0-9!#$%&()*+,\-./:;<=>?@[\]^_{|}~]+$/,
} as const;

describe("vault generate spec", () => {
  it("defaults to 32 hex characters", () => {
    expect(parseVaultGenerateSpec({})).toEqual({ length: 32, format: "hex" });
    expect(generateVaultSecretValue(parseVaultGenerateSpec({}))).toMatch(/^[0-9a-f]{32}$/);
  });

  it("rejects out-of-range lengths, fractions and unknown formats", () => {
    expect(() => parseVaultGenerateSpec({ length: 8 })).toThrow(InvalidVaultGenerateSpecError);
    expect(() => parseVaultGenerateSpec({ length: 1000 })).toThrow(InvalidVaultGenerateSpecError);
    expect(() => parseVaultGenerateSpec({ length: 32.5 })).toThrow(InvalidVaultGenerateSpecError);
    expect(() => parseVaultGenerateSpec({ length: "32" })).toThrow(InvalidVaultGenerateSpecError);
    expect(() => parseVaultGenerateSpec({ format: "words" })).toThrow(InvalidVaultGenerateSpecError);
  });

  it("generates exactly the requested length within each documented charset", () => {
    for (const format of VAULT_GENERATE_FORMATS) {
      const value = generateVaultSecretValue(parseVaultGenerateSpec({ length: 64, format }));
      expect(value).toHaveLength(64);
      expect(value).toMatch(CHARSET_PATTERNS[format]);
    }
  });

  it("keeps printable output paste-safe: no quotes, backslash, backtick or whitespace", () => {
    const value = generateVaultSecretValue(parseVaultGenerateSpec({ length: 256, format: "printable" }));
    expect(value).not.toMatch(/['"`\\\s]/);
  });

  it("does not repeat values", () => {
    const spec = parseVaultGenerateSpec({ length: 64, format: "base64url" });
    expect(generateVaultSecretValue(spec)).not.toBe(generateVaultSecretValue(spec));
  });

  it("names the rule it enforced in the error message", () => {
    // chunk 18 pin: these strings reach the agent through oc_vault's error
    // path, so they are contract, not incidental wording.
    expect(() => parseVaultGenerateSpec({ length: 8 })).toThrow(
      "length must be an integer between 16 and 256.",
    );
    expect(() => parseVaultGenerateSpec({ format: "words" })).toThrow(
      "format must be one of: hex, base64url, alphanumeric, printable.",
    );
    let thrown: unknown;
    try {
      parseVaultGenerateSpec({ length: 8 });
    } catch (err) {
      thrown = err;
    }
    expect((thrown as Error).name).toBe("InvalidVaultGenerateSpecError");
  });
});
