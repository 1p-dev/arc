import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { EMAIL_WEBHOOK_TOKEN_HEADER, HOOK_TOKEN_HEADER } from "./wire-headers.js";

/**
 * Parity pin for the one copy of a wire header pair that cannot import the
 * canon table.
 *
 * `extensions/synology-chat` is a tenant-disableable package, and the
 * plugin-SDK boundary lints forbid it from importing `src/`. No seam
 * re-exports `canon/wire-headers.ts`, so its webhook handler spells the
 * hook-token pair out. The canon README's rule for exactly this case is a
 * parity test beside the module, which is what this is: rename the pair and
 * this fails, instead of a tenant's Synology webhook quietly failing auth.
 */

const HANDLER = fileURLToPath(new URL("../../extensions/synology-chat/src/webhook-handler.ts", import.meta.url));

describe("synology-chat webhook handler", () => {
  const source = readFileSync(HANDLER, "utf-8");

  it("accepts both spellings of the hook token", () => {
    expect(source).toContain(`"${HOOK_TOKEN_HEADER.easy}"`);
    expect(source).toContain(`"${HOOK_TOKEN_HEADER.legacy}"`);
  });

  it("still reads them, rather than merely mentioning them", () => {
    // The control for the assertion above: a comment naming both names would
    // satisfy `toContain` while the reader took neither.
    expect(source).toMatch(/const HOOK_TOKEN_HEADERS = \[[^\]]*\] as const;/);
    expect(source).toContain("headerValue(req.headers[HOOK_TOKEN_HEADERS[0]])");
    expect(source).toContain("headerValue(req.headers[HOOK_TOKEN_HEADERS[1]])");
  });
});

const EMAIL_INGRESS = fileURLToPath(new URL("../../extensions/email/src/inbound/webhook-ingress.ts", import.meta.url));

describe("email webhook ingress", () => {
  const source = readFileSync(EMAIL_INGRESS, "utf-8");

  it("spells the born-Player-One token header the way the canon does", () => {
    expect(source).toContain(`export const EMAIL_WEBHOOK_TOKEN_HEADER = "${EMAIL_WEBHOOK_TOKEN_HEADER}";`);
  });

  it("reads it, rather than merely naming it", () => {
    expect(source).toContain("req.headers[EMAIL_WEBHOOK_TOKEN_HEADER]");
  });
});
