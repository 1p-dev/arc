import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * Operator ask, 2026-09-04, seen on mai: the Messaging and Webhooks titles sat
 * higher than the Phone lines title because each page overrode the shell's
 * padding. The three now open with the shell's own padding, so the header
 * spacing is the shell's one default rather than three copies of it; a page
 * may hand its header to the shell's `pageHeader` slot, which keeps it.
 */
const PAGES = ["src/pages/Messaging.tsx", "src/pages/Webhooks.tsx", "src/pages/admin/AdminPhoneLines.tsx"];

describe("admin page shell spacing", () => {
  for (const page of PAGES) {
    it(`${page} opens with the shell's default padding`, () => {
      const source = readFileSync(page, "utf8");
      expect(source).toMatch(/<PageShell[\s>]/);
      // No padding prop anywhere in the page, the shell's or a copy of it.
      expect(source).not.toMatch(/\spadding=/);
    });
  }
});
