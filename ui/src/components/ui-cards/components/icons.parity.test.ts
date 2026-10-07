/**
 * The canon catalogue owns the icon allow-list; this map must be a copy of it.
 * The canon is read by path when it is in the tree (the integration branch
 * and the merged tree); in a lane that does not carry it the pin is skipped
 * and says so, so the merge is where it bites.
 */
import { existsSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { ICON_NAMES } from "./icons";

const CANON = path.resolve(__dirname, "../../../../../runtime/src/canon/a2ui-chat-catalogue.mjs");

describe("icon allow-list parity", () => {
  it.skipIf(!existsSync(CANON))("matches the canon's ICONS exactly, in order", async () => {
    const canon = (await import(/* @vite-ignore */ pathToFileURL(CANON).href)) as { ICONS: readonly string[]; RESERVED_ICONS: readonly string[] };
    expect([...ICON_NAMES]).toEqual([...canon.ICONS]);
    for (const reserved of canon.RESERVED_ICONS) expect(ICON_NAMES).not.toContain(reserved);
  });

  it("holds 49 kebab-case lucide names with none of the reserved families", () => {
    expect(ICON_NAMES).toHaveLength(49);
    for (const name of ICON_NAMES) {
      expect(name).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
      expect(name).not.toMatch(/^(lock|unlock|key|shield|credit-card|wallet|banknote)/);
    }
  });
});
