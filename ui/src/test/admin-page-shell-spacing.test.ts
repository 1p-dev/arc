import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * Operator ask, 2026-09-04, seen on mai: the Messaging and Webhooks titles sat
 * higher than the Phone lines title because each page overrode the shell's
 * padding. The three now open with the bare shell, so the header spacing is
 * the shell's one default rather than three copies of it.
 */
const PAGES = ["src/pages/Messaging.tsx", "src/pages/Webhooks.tsx", "src/pages/admin/AdminPhoneLines.tsx"];

describe("admin page shell spacing", () => {
  for (const page of PAGES) {
    it(`${page} opens with the shell's default padding`, () => {
      const source = readFileSync(page, "utf8");
      expect(source).toContain("<PageShell>");
      expect(source).not.toMatch(/<PageShell\s+padding=/);
    });
  }
});
