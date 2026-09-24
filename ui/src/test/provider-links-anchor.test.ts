import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { PROVIDER_PAGE_LINK_KEYS } from "@/lib/provider-links";

/**
 * Which page links a provider file can declare is the catalogue schema's fact
 * (`PROVIDER_PAGE_LINKS` in runtime/src/catalog/catalogue-format.ts). The UI
 * cannot import the schema, so it keeps a copy, and this pins the copy to the
 * runtime's own source so a link the catalogue gains is not silently dropped
 * by the UI's reader.
 */
describe("the UI's provider page links, anchored to the catalogue schema", () => {
  it("lists exactly the schema's page links, in its order", () => {
    const path = resolve(process.cwd(), "..", "runtime/src/catalog/catalogue-format.ts");
    expect(existsSync(path), "runtime/src/catalog/catalogue-format.ts has moved: re-point this anchor").toBe(true);
    const source = readFileSync(path, "utf8");
    const declared = source.match(/export const PROVIDER_PAGE_LINKS = \[([^\]]*)\] as const;/);
    expect(declared, "the schema no longer declares PROVIDER_PAGE_LINKS as a literal list").not.toBeNull();
    const schema = [...declared![1].matchAll(/"([^"]+)"/g)].map((match) => match[1]);
    expect([...PROVIDER_PAGE_LINK_KEYS]).toEqual(schema);
  });
});
