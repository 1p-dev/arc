/**
 * The backup re-check by a fresh platform sign-in (#88), and the UI's copy of
 * its wire words.
 *
 * The runtime owns them (`runtime/src/gateway/platform-reauth.ts`): the start
 * route's `purpose`, the query names the sign-in window comes back with, and
 * the error codes it can carry. The UI cannot import runtime source, so
 * `ui/src/lib/platform-reauth.ts` keeps the same three, the "UI copy across the
 * wire" case the root AGENTS.md names. A drift here fails no other test: the
 * window would come back with a code the page never reads, and the dialog
 * would wait for ever.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  PLATFORM_REAUTH_ERRORS,
  PLATFORM_REAUTH_PURPOSE,
  PLATFORM_REAUTH_QUERY,
} from "../../runtime/src/gateway/platform-reauth.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const uiSource = fs.readFileSync(path.join(repoRoot, "ui/src/lib/platform-reauth.ts"), "utf8");

function uiConstant(name: string): string {
  const start = uiSource.indexOf(`export const ${name} = `);
  expect(start, `${name} not found in the UI's platform-reauth.ts`).toBeGreaterThan(-1);
  const end = uiSource.indexOf(";", start);
  return uiSource.slice(start, end);
}

function quoted(text: string): string[] {
  return [...text.matchAll(/"([^"]+)"/gu)].map((match) => match[1]);
}

describe("platform re-check wire words", () => {
  it("has the UI send the purpose the runtime reads", () => {
    expect(quoted(uiConstant("PLATFORM_REAUTH_PURPOSE"))).toEqual([PLATFORM_REAUTH_PURPOSE]);
  });

  it("has the UI read the query names the runtime sends", () => {
    const text = uiConstant("PLATFORM_REAUTH_QUERY");
    for (const [key, value] of Object.entries(PLATFORM_REAUTH_QUERY)) {
      expect(text, `the UI reads "${key}" under another name`).toContain(`${key}: "${value}"`);
    }
  });

  it("has the UI know exactly the error codes the runtime can send", () => {
    expect(quoted(uiConstant("PLATFORM_REAUTH_ERRORS"))).toEqual([...PLATFORM_REAUTH_ERRORS]);
  });
});
