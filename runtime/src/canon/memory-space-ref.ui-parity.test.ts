import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { LEGACY_MANUAL_FOLD_ID_PREFIX } from "./memory-space-ref-legacy.js";

/**
 * Parity pin for the one copy of a memory space form outside the runtime.
 *
 * The UI parses no memory ref. Its Vault page does spell the prefix of a
 * hand-added Fold source's id, `manual-fold:`, to cut it from an integration's
 * name (ui/src/components/settings/vault/vault-names.ts). That module imports
 * the UI's own aliases, so it is pinned by its source: change the prefix on
 * either side and this fails, rather than the Vault showing raw ids.
 */

const VAULT_NAMES = fileURLToPath(new URL("../../../ui/src/components/settings/vault/vault-names.ts", import.meta.url));

describe("the Vault page's copy of the manual Fold source prefix", () => {
  const source = readFileSync(VAULT_NAMES, "utf-8");

  it("spells the prefix the way the canon does", () => {
    expect(source).toContain(`const MANUAL_FOLD = "${LEGACY_MANUAL_FOLD_ID_PREFIX}";`);
  });

  it("cuts a source id by that prefix, rather than merely naming it", () => {
    // The control for the assertion above: a comment naming the prefix would
    // satisfy it while the page used none.
    expect(source).toContain("source.startsWith(MANUAL_FOLD)");
  });
});
