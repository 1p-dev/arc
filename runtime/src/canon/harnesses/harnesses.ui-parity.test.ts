// A harness's name and mark are the canon's (`index.ts`), and the UI keeps copies it cannot import: the chat's
// harness identity (`ui/src/lib/acp-harness.ts`), the tabs Admin > Harnesses always has
// (`ui/src/pages/admin/harnesses/model.ts`) and the harnesses Admin > MCP sets up (`ui/src/lib/harnessConnect.ts`). This fails when a copy drifts. Read as text, so the runtime's type-check
// never follows it out of the package.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ENDPOINT_HARNESS_IDS, HARNESS_IDS, harnessHasOwnLogin, HARNESSES, isHarnessId } from "./index.js";

const ui = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "ui", "src");
const read = (...parts: string[]) => fs.readFileSync(path.join(ui, ...parts), "utf8");

describe("the chat's harness identity is the canon's", () => {
  const copy = read("lib", "acp-harness.ts");
  const table = /const ACP_HARNESS_INFO[^=]*=\s*\{([\s\S]*?)\n\};/u.exec(copy)?.[1] ?? "";

  it.each(HARNESS_IDS.map((id) => [id, HARNESSES[id]] as const))(
    "names %s and its mark as the canon does",
    (id, harness) => {
      const line = new RegExp(`^\\s*${id}: \\{([^}]*)\\},?$`, "mu").exec(table)?.[1] ?? "";
      expect(line).toContain(`displayName: "${harness.displayName}"`);
      if (harness.logo) {
        expect(line).toContain(`avatarUrl: "${harness.logo}"`);
      } else {
        expect(line).not.toContain("avatarUrl");
      }
    },
  );

  it("lists no harness the canon does not define", () => {
    const listed = [...table.matchAll(/^\s*([a-z0-9_-]+): \{/gmu)].map((match) => match[1]);
    expect(listed.toSorted()).toEqual([...HARNESS_IDS].toSorted());
  });
});

describe("Admin > Harnesses always has a tab for every harness routed through Arc's endpoint", () => {
  it("in the canon's order", () => {
    const copy = read("pages", "admin", "harnesses", "model.ts");
    const listed = /export const ALWAYS_HARNESSES = \[([^\]]*)\]/u.exec(copy)?.[1] ?? "";
    const names = [...listed.matchAll(/"([^"]+)"/gu)].map((match) => match[1]);
    expect(names).toEqual([...ENDPOINT_HARNESS_IDS]);
  });

  it("knows which harnesses have no sign-in of their own, so an empty list says they cannot run", () => {
    const copy = read("pages", "admin", "harnesses", "model.ts");
    const listed = /export const NO_OWN_LOGIN_HARNESSES: readonly string\[\] = \[([^\]]*)\]/u.exec(copy)?.[1] ?? "";
    const names = [...listed.matchAll(/"([^"]+)"/gu)].map((match) => match[1]);
    expect(names).toEqual(HARNESS_IDS.filter((id) => !harnessHasOwnLogin(id)));
  });
});

describe("Admin > MCP names a harness Arc runs by its routing name and its name", () => {
  const copy = read("lib", "harnessConnect.ts");
  const specs = [...copy.matchAll(/^\s*id: "([^"]+)",\s*\n\s*label: "([^"]+)",/gmu)].map((match) => [
    match[1],
    match[2],
  ]);

  it("offers Claude Code and Codex by the canon's ids", () => {
    expect(specs.map(([id]) => id)).toEqual(expect.arrayContaining(["claude", "codex"]));
  });

  it.each(specs.filter(([id]) => isHarnessId(id)))("labels %s as the canon names it", (id, label) => {
    expect(isHarnessId(id) && HARNESSES[id].displayName).toBe(label);
  });

  it("spells no harness Arc runs another way", () => {
    expect(copy).not.toMatch(/"claude-code"/u);
  });
});
