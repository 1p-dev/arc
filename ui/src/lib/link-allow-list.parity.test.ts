import { describe, expect, it } from "vitest";
import { isAllowedLinkHref as canonAllows } from "@/components/ui-cards/host/canon";
import { isAllowedLinkHref, MAX_HREF_CHARS } from "./link-allow-list";

/**
 * The renderer's link allow-list (`link-allow-list.ts`, no imports) is a copy of the chat card canon's, so a page that
 * draws a link outside a card need not load the catalogue. It must answer as the canon does, trimmed and capped as the
 * renderer always held it.
 */
const canon = (value: unknown): boolean => {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= MAX_HREF_CHARS && canonAllows(trimmed);
};

const CASES: unknown[] = [
  "https://example.com",
  "https://example.com/a?b=1#c",
  "  https://example.com/padded  ",
  "HTTPS://EXAMPLE.COM",
  "https://user:pass@example.com/", // secret-scan-ok: a made-up address with credentials, which must be refused
  "https://例え.jp/パス",
  "https://",
  "https:",
  "https:example.com",
  "https:../../settings",
  "https:/settings",
  "https:\\\\example.com",
  "HTTPS:example.com",
  "http://example.com",
  "ftp://example.com",
  "javascript:alert(1)",
  "JavaScript:alert(1)",
  " javascript:alert(1)",
  "java\nscript:alert(1)",
  "data:text/html,<script>alert(1)</script>",
  "vbscript:msgbox(1)",
  "blob:https://example.com/uuid",
  "file:///etc/passwd",
  "mailto:sam@example.com",
  "mailto:",
  "tel:+356 2123 4567",
  "tel:(356) 21-23.45",
  "tel:12",
  "tel:call me",
  "tel:+",
  "/chat/agent/main/main",
  "/jobs/job_1?tab=runs#top",
  "/",
  "workspace://82b15f74-0491-4c60-b2b7-d8593d3bc6f9/arc/coding-setup.md",
  "workspace://82b15f74-0491-4c60-b2b7-d8593d3bc6f9/docs/My%20File%20%281%29.pdf?preview=wide",
  "workspace://ws-1/skills/router/",
  "workspace://ws-1",
  "workspace://ws-1/",
  "WORKSPACE://ws-1/README.md",
  "workspace://ws%207/inbox/a%20b/c%23d.md",
  "  workspace://ws-1/notes.md  ",
  "workspace://",
  "workspace:///etc/passwd",
  "workspace://../other/secret.md",
  "workspace://%2e%2e/other/secret.md",
  "workspace://ws-1/../secret.md",
  "workspace://ws-1/a/%2e%2e/secret.md",
  "workspace://ws-1/./file.md",
  "workspace://ws-1/a//b.md",
  "workspace://ws-1/a\\b.md",
  "workspace://ws-1/a%2fb.md",
  "workspace://ws%2f2/file.md",
  "workspace://ws-1/file%00.md",
  "workspace://ws-1/file%0a.md",
  "workspace://ws-1/bad%ZZ.md",
  "workspace://ws-1/has space.md",
  "workspace://ws-1/file.md#frag",
  "workspace://%20/file.md",
  `workspace://ws-1/${"a".repeat(MAX_HREF_CHARS)}`,
  "//evil.example.com",
  "/\\evil.example.com",
  "/..//evil.example.com",
  "/javascript:alert(1)",
  "/chat/a b",
  "/chat/\u0007",
  "chat/agent/main",
  "#fragment",
  "?query",
  "",
  "   ",
  "https://example.com/\u0000",
  "https://example.com/‮",
  `https://example.com/${"a".repeat(MAX_HREF_CHARS)}`,
  `https://example.com/${"a".repeat(MAX_HREF_CHARS - 20)}`,
  `/${"a".repeat(MAX_HREF_CHARS)}`,
  42,
  null,
  undefined,
  { href: "https://example.com" },
];

describe("the link allow-list answers as the canon's", () => {
  it.each(CASES.map((value) => [JSON.stringify(value)?.slice(0, 60) ?? String(value), value]))("%s", (_name, value) => {
    expect(isAllowedLinkHref(value)).toBe(canon(value));
  });

  it("opens what a card opens and refuses the rest, so the table is not all one answer", () => {
    const answers = CASES.map((value) => isAllowedLinkHref(value));
    expect(answers.filter(Boolean).length).toBeGreaterThan(5);
    expect(answers.filter((answer) => !answer).length).toBeGreaterThan(20);
  });

  it("refuses https schemes without double forward slashes", () => {
    for (const href of ["https:example.com", "https:../../settings", "https:/settings", "https:\\\\example.com", "HTTPS:example.com"]) {
      expect(isAllowedLinkHref(href), href).toBe(false);
      expect(canon(href), href).toBe(false);
    }
  });
});
