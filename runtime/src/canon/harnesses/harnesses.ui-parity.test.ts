// A harness's name and mark are the canon's (`index.ts`), and the UI keeps copies it cannot import: the chat's
// harness identity (`ui/src/lib/acp-harness.ts`) and the tabs Admin > Harnesses always has
// (`ui/src/pages/admin/harnesses/model.ts`). This fails when a copy drifts. Read as text, so the runtime's type-check
// never follows it out of the package.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { HARNESS_IDS, HARNESSES } from "./index.js";

const ui = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "ui", "src");
const read = (...parts: string[]) => fs.readFileSync(path.join(ui, ...parts), "utf8");

describe("the chat's harness identity is the canon's", () => {
  const copy = read("lib", "acp-harness.ts");
  const table = /const ACP_HARNESS_INFO[^=]*=\s*\{([\s\S]*?)\n\};/u.exec(copy)?.[1] ?? "";

  it.each(HARNESS_IDS.map((id) => [id, HARNESSES[id]] as const))("names %s and its mark as the canon does", (id, harness) => {
    const line = new RegExp(`^\\s*${id}: \\{([^}]*)\\},?$`, "mu").exec(table)?.[1] ?? "";
    expect(line).toContain(`displayName: "${harness.displayName}"`);
    if (harness.logo) {
      expect(line).toContain(`avatarUrl: "${harness.logo}"`);
    } else {
      expect(line).not.toContain("avatarUrl");
    }
  });

  it("lists no harness the canon does not define", () => {
    const listed = [...table.matchAll(/^\s*([a-z0-9_-]+): \{/gmu)].map((match) => match[1]);
    expect([...listed].sort()).toEqual([...HARNESS_IDS].sort());
  });
});

describe("Admin > Harnesses always has a tab for every harness routed through Arc's endpoint", () => {
  it("in the canon's order", () => {
    const copy = read("pages", "admin", "harnesses", "model.ts");
    const listed = /export const ALWAYS_HARNESSES = \[([^\]]*)\]/u.exec(copy)?.[1] ?? "";
    const names = [...listed.matchAll(/"([^"]+)"/gu)].map((match) => match[1]);
    expect(names).toEqual(HARNESS_IDS.filter((id) => HARNESSES[id].endpoint));
  });
});
