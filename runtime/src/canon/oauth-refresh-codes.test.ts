import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { __failureCodeAllowlist } from "../agents/auth-profiles/oauth-debug-log.js";
import {
  OAUTH_REFRESH_RECOGNIZED_CODES,
  OAUTH_REFRESH_TERMINAL_CODES,
  PI_OAUTH_REFRESH_RECOGNIZED_CODES,
  PI_OAUTH_REFRESH_TERMINAL_CODES,
} from "./oauth-refresh-codes.js";

function readPatchSource(): string {
  return fs.readFileSync(
    fileURLToPath(new URL("../../scripts/patch-pi-ai-oauth-urls.mjs", import.meta.url)),
    "utf8",
  );
}

function codesInBlock(block: string): string[] {
  return [...block.matchAll(/"([a-z_]+)"/g)].map((m) => m[1]).sort();
}

describe("canon oauth refresh code vocabulary", () => {
  it("keeps the pi recognition set a subset of the gateway recognition set", () => {
    for (const code of PI_OAUTH_REFRESH_RECOGNIZED_CODES) {
      expect(OAUTH_REFRESH_RECOGNIZED_CODES.has(code), `pi code not recognized: ${code}`).toBe(
        true,
      );
    }
  });

  it("keeps the terminal set a subset of the recognition set", () => {
    for (const code of OAUTH_REFRESH_TERMINAL_CODES) {
      expect(OAUTH_REFRESH_RECOGNIZED_CODES.has(code), `terminal code not recognized: ${code}`).toBe(
        true,
      );
    }
  });

  it("derives the pi terminal set as terminal ∩ pi-recognized", () => {
    const expected = [...OAUTH_REFRESH_TERMINAL_CODES]
      .filter((code) => PI_OAUTH_REFRESH_RECOGNIZED_CODES.has(code))
      .sort();
    expect([...PI_OAUTH_REFRESH_TERMINAL_CODES].sort()).toEqual(expected);
  });

  // The per-adapter terminal sets embedded in the pi dist patch (Radius, Kimi)
  // decide credential_rejected inside the patched provider modules and cannot
  // import this module. The mai live sim for #480 proved what a drifted copy
  // costs; when this test failed on 2026-08-20 both adapter sets were missing
  // invalid_refresh_token AND token_expired -- the exact two codes #480 added.
  it("pins every terminal set embedded in the pi dist patch to the canon pi terminal set", () => {
    const patchSource = readPatchSource();
    const blocks = [
      ...patchSource.matchAll(/TERMINAL_REFRESH_ERROR_CODES = new Set\(\[([\s\S]*?)\]\);/g),
    ];
    expect(blocks.length, "expected the Radius and Kimi terminal blocks in the patch").toBe(2);
    const canonical = [...PI_OAUTH_REFRESH_TERMINAL_CODES].sort();
    for (const block of blocks) {
      expect(codesInBlock(block[1])).toEqual(canonical);
    }
  });

  // The diagnostic log's allowlist silently DROPS any code it does not know
  // (oauth-debug-log.ts writeFailure), so a code missing there is a diagnosis
  // blind spot -- #480 was diagnosed from exactly this log. When this test
  // failed on 2026-08-20 the allowlist was missing token_expired.
  it("keeps every recognized refresh code visible to the oauth diagnostic log", () => {
    for (const code of OAUTH_REFRESH_RECOGNIZED_CODES) {
      expect(__failureCodeAllowlist.has(code), `diagnostic log would drop code: ${code}`).toBe(
        true,
      );
    }
  });
});
