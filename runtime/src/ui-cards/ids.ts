import { randomBytes } from "node:crypto";

/**
 * A card's id: `ui_` and 20 lowercase RFC 4648 base32 characters (seam S2).
 * Lowercase so it survives a case-folding channel, no padding, 100 bits.
 */
const BASE32_LOWER = "abcdefghijklmnopqrstuvwxyz234567";
const UI_ID_LENGTH = 20;

export const UI_ID_PATTERN = /^ui_[a-z2-7]{20}$/;

export function newUiId(random: (bytes: number) => Uint8Array = (n) => randomBytes(n)): string {
  const bytes = random(UI_ID_LENGTH);
  let out = "ui_";
  for (let i = 0; i < UI_ID_LENGTH; i += 1) {
    // 32 divides 256, so a byte masked to five bits is unbiased.
    out += BASE32_LOWER[(bytes[i] ?? 0) & 31];
  }
  return out;
}

export function isUiId(value: unknown): value is string {
  return typeof value === "string" && UI_ID_PATTERN.test(value);
}
