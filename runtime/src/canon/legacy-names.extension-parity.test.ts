import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { LEGACY_MATRIX_MANAGED_DEVICE_NAME_PREFIXES } from "./legacy-names.js";

/**
 * Parity pins for the copies of old spellings an extension keeps because it
 * cannot import this module and no plugin-SDK seam it already loads carries
 * them (the canon README's rule for that case). Rename or drop one here and
 * the copy fails this file, instead of an extension quietly losing an old
 * install's data (operator ruling 45).
 *
 * The wire header copies are pinned in `wire-headers.extension-parity.test.ts`
 * and the held Matrix crypto prefix in `held-stored-formats.test.ts`.
 */

const source = (relative: string) =>
  readFileSync(fileURLToPath(new URL(`../../extensions/${relative}`, import.meta.url)), "utf8");

describe("matrix managed device names", () => {
  const deviceHealth = source("matrix/src/matrix/device-health.ts");

  it("keeps the canon's old prefixes, byte for byte", () => {
    const listed = `[${LEGACY_MATRIX_MANAGED_DEVICE_NAME_PREFIXES.map((prefix) => `"${prefix}"`).join(", ")}] as const`;
    expect(deviceHealth).toContain(`const LEGACY_DEVICE_NAME_PREFIXES = ${listed};`);
  });

  it("reads them, rather than merely naming them", () => {
    expect(deviceHealth).toContain("[PLAYER_ONE_DEVICE_NAME_PREFIX, ...LEGACY_DEVICE_NAME_PREFIXES]");
  });
});
