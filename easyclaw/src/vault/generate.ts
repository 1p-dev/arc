import { randomInt } from "node:crypto";

export const VAULT_GENERATE_FORMATS = ["hex", "base64url", "alphanumeric", "printable"] as const;
export type VaultGenerateFormat = (typeof VAULT_GENERATE_FORMATS)[number];

export const VAULT_GENERATE_MIN_LENGTH = 16;
export const VAULT_GENERATE_MAX_LENGTH = 256;
export const VAULT_GENERATE_DEFAULT_LENGTH = 32;

const ALPHANUMERIC = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

// "printable" stays shell-paste and HTTP-header safe: no quotes, backslash,
// backtick or whitespace, so a revealed value survives copy into a command
// line or an Authorization header unescaped.
const CHARSETS: Record<VaultGenerateFormat, string> = {
  hex: "0123456789abcdef",
  base64url: `${ALPHANUMERIC}-_`,
  alphanumeric: ALPHANUMERIC,
  printable: `${ALPHANUMERIC}!#$%&()*+,-./:;<=>?@[]^_{|}~`,
};

export interface VaultGenerateSpec {
  length: number;
  format: VaultGenerateFormat;
}

export class InvalidVaultGenerateSpecError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidVaultGenerateSpecError";
  }
}

export function parseVaultGenerateSpec(input: {
  length?: unknown;
  format?: unknown;
}): VaultGenerateSpec {
  let length = VAULT_GENERATE_DEFAULT_LENGTH;
  if (input.length !== undefined) {
    if (
      typeof input.length !== "number" ||
      !Number.isSafeInteger(input.length) ||
      input.length < VAULT_GENERATE_MIN_LENGTH ||
      input.length > VAULT_GENERATE_MAX_LENGTH
    ) {
      throw new InvalidVaultGenerateSpecError(
        `length must be an integer between ${VAULT_GENERATE_MIN_LENGTH} and ${VAULT_GENERATE_MAX_LENGTH}.`,
      );
    }
    length = input.length;
  }
  let format: VaultGenerateFormat = "hex";
  if (input.format !== undefined) {
    if (
      typeof input.format !== "string" ||
      !VAULT_GENERATE_FORMATS.includes(input.format as VaultGenerateFormat)
    ) {
      throw new InvalidVaultGenerateSpecError(
        `format must be one of: ${VAULT_GENERATE_FORMATS.join(", ")}.`,
      );
    }
    format = input.format as VaultGenerateFormat;
  }
  return { length, format };
}

export function generateVaultSecretValue(spec: VaultGenerateSpec): string {
  const charset = CHARSETS[spec.format];
  let value = "";
  for (let index = 0; index < spec.length; index += 1) {
    value += charset[randomInt(charset.length)];
  }
  return value;
}
