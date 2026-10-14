import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { EMAIL_WEBHOOK_TOKEN_HEADER, HOOK_TOKEN_HEADER } from "./wire-headers.js";

/**
 * Parity pins for the copies of wire header names that cannot import the
 * canon table.
 *
 * An extension is a tenant-disableable package, and the plugin-SDK boundary
 * lints forbid it from importing `src/`. No seam re-exports
 * `canon/wire-headers.ts`, so these readers spell their header out. The canon
 * README's rule for exactly this case is a parity test beside the module,
 * which is what this is: rename a header and this fails, instead of a tenant's
 * webhook quietly failing auth.
 */

const HANDLER = fileURLToPath(new URL("../../extensions/synology-chat/src/webhook-handler.ts", import.meta.url));

describe("synology-chat webhook handler", () => {
  const source = readFileSync(HANDLER, "utf-8");

  it("spells the hook token header the way the canon does", () => {
    expect(source).toContain(`const HOOK_TOKEN_HEADER = "${HOOK_TOKEN_HEADER}";`);
  });

  it("reads it, rather than merely naming it", () => {
    expect(source).toContain("headerValue(req.headers[HOOK_TOKEN_HEADER])");
  });
});

const EMAIL_INGRESS = fileURLToPath(new URL("../../extensions/email/src/inbound/webhook-ingress.ts", import.meta.url));

describe("email webhook ingress", () => {
  const source = readFileSync(EMAIL_INGRESS, "utf-8");

  it("spells the token header the way the canon does", () => {
    expect(source).toContain(`export const EMAIL_WEBHOOK_TOKEN_HEADER = "${EMAIL_WEBHOOK_TOKEN_HEADER}";`);
  });

  it("reads it, rather than merely naming it", () => {
    expect(source).toContain("req.headers[EMAIL_WEBHOOK_TOKEN_HEADER]");
  });
});
