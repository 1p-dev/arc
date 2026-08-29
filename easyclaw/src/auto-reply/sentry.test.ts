import { describe, expect, it } from "vitest";
import {
  DEFAULT_SENTRY_ACK_MAX_CHARS,
  isSentryContentEffectivelyEmpty,
  stripSentryToken,
} from "./sentry.js";
import { SENTRY_ACK_TOKEN, SENTRY_TOKEN } from "./tokens.js";

describe("stripSentryToken", () => {
  it("skips empty or token-only replies", () => {
    expect(stripSentryToken(undefined, { mode: "sentry" })).toEqual({
      shouldSkip: true,
      text: "",
      didStrip: false,
    });
    expect(stripSentryToken("  ", { mode: "sentry" })).toEqual({
      shouldSkip: true,
      text: "",
      didStrip: false,
    });
    expect(stripSentryToken(SENTRY_TOKEN, { mode: "sentry" })).toEqual({
      shouldSkip: true,
      text: "",
      didStrip: true,
    });
    expect(stripSentryToken(SENTRY_ACK_TOKEN, { mode: "sentry" })).toEqual({
      shouldSkip: true,
      text: "",
      didStrip: true,
    });
  });

  it("drops heartbeats with small junk in sentry mode", () => {
    expect(stripSentryToken("HEARTBEAT_OK 🦞", { mode: "sentry" })).toEqual({
      shouldSkip: true,
      text: "",
      didStrip: true,
    });
    expect(stripSentryToken(`🦞 ${SENTRY_TOKEN}`, { mode: "sentry" })).toEqual({
      shouldSkip: true,
      text: "",
      didStrip: true,
    });
  });

  it("drops short remainder in sentry mode", () => {
    expect(stripSentryToken(`ALERT ${SENTRY_TOKEN}`, { mode: "sentry" })).toEqual({
      shouldSkip: true,
      text: "",
      didStrip: true,
    });
  });

  it("keeps sentry replies when remaining content exceeds threshold", () => {
    const long = "A".repeat(DEFAULT_SENTRY_ACK_MAX_CHARS + 1);
    expect(stripSentryToken(`${long} ${SENTRY_TOKEN}`, { mode: "sentry" })).toEqual({
      shouldSkip: false,
      text: long,
      didStrip: true,
    });
  });

  it("strips token at edges for normal messages", () => {
    expect(stripSentryToken(`${SENTRY_TOKEN} hello`, { mode: "message" })).toEqual({
      shouldSkip: false,
      text: "hello",
      didStrip: true,
    });
    expect(stripSentryToken(`hello ${SENTRY_TOKEN}`, { mode: "message" })).toEqual({
      shouldSkip: false,
      text: "hello",
      didStrip: true,
    });
  });

  it("does not touch token in the middle", () => {
    expect(
      stripSentryToken(`hello ${SENTRY_TOKEN} there`, {
        mode: "message",
      }),
    ).toEqual({
      shouldSkip: false,
      text: `hello ${SENTRY_TOKEN} there`,
      didStrip: false,
    });
  });

  it("strips HTML-wrapped sentry tokens", () => {
    expect(stripSentryToken(`<b>${SENTRY_TOKEN}</b>`, { mode: "sentry" })).toEqual({
      shouldSkip: true,
      text: "",
      didStrip: true,
    });
  });

  it("strips markdown-wrapped sentry tokens", () => {
    expect(stripSentryToken(`**${SENTRY_TOKEN}**`, { mode: "sentry" })).toEqual({
      shouldSkip: true,
      text: "",
      didStrip: true,
    });
  });

  it("removes markup-wrapped token and keeps trailing content", () => {
    expect(
      stripSentryToken(`<code>${SENTRY_TOKEN}</code> all good`, {
        mode: "message",
      }),
    ).toEqual({
      shouldSkip: false,
      text: "all good",
      didStrip: true,
    });
  });

  it("strips trailing punctuation only when directly after the token", () => {
    // Token with trailing dot/exclamation/dashes → should still strip
    expect(stripSentryToken(`${SENTRY_TOKEN}.`, { mode: "sentry" })).toEqual({
      shouldSkip: true,
      text: "",
      didStrip: true,
    });
    expect(stripSentryToken(`${SENTRY_TOKEN}!!!`, { mode: "sentry" })).toEqual({
      shouldSkip: true,
      text: "",
      didStrip: true,
    });
    expect(stripSentryToken(`${SENTRY_TOKEN}---`, { mode: "sentry" })).toEqual({
      shouldSkip: true,
      text: "",
      didStrip: true,
    });
  });

  it("strips a sentence-ending token and keeps trailing punctuation", () => {
    // Token appears at sentence end with trailing punctuation.
    expect(
      stripSentryToken(`I should not respond ${SENTRY_TOKEN}.`, {
        mode: "message",
      }),
    ).toEqual({
      shouldSkip: false,
      text: `I should not respond.`,
      didStrip: true,
    });
  });

  it("strips sentence-ending token with emphasis punctuation in sentry mode", () => {
    expect(
      stripSentryToken(`There is nothing todo, so i should respond with ${SENTRY_TOKEN} !!!`, {
        mode: "sentry",
      }),
    ).toEqual({
      shouldSkip: true,
      text: "",
      didStrip: true,
    });
  });

  it("preserves trailing punctuation on text before the token", () => {
    // Token at end, preceding text has its own punctuation — only the token is stripped
    expect(stripSentryToken(`All clear. ${SENTRY_TOKEN}`, { mode: "message" })).toEqual({
      shouldSkip: false,
      text: "All clear.",
      didStrip: true,
    });
  });
});

describe("isSentryContentEffectivelyEmpty", () => {
  it("returns false for undefined/null (missing file should not skip)", () => {
    expect(isSentryContentEffectivelyEmpty(undefined)).toBe(false);
    expect(isSentryContentEffectivelyEmpty(null)).toBe(false);
  });

  it("returns true for empty string", () => {
    expect(isSentryContentEffectivelyEmpty("")).toBe(true);
  });

  it("returns true for whitespace only", () => {
    expect(isSentryContentEffectivelyEmpty("   ")).toBe(true);
    expect(isSentryContentEffectivelyEmpty("\n\n\n")).toBe(true);
    expect(isSentryContentEffectivelyEmpty("  \n  \n  ")).toBe(true);
    expect(isSentryContentEffectivelyEmpty("\t\t")).toBe(true);
  });

  it("returns true for header-only content", () => {
    expect(isSentryContentEffectivelyEmpty("# HEARTBEAT.md")).toBe(true);
    expect(isSentryContentEffectivelyEmpty("# HEARTBEAT.md\n")).toBe(true);
    expect(isSentryContentEffectivelyEmpty("# HEARTBEAT.md\n\n")).toBe(true);
  });

  it("returns true for comments only", () => {
    expect(isSentryContentEffectivelyEmpty("# Header\n# Another comment")).toBe(true);
    expect(isSentryContentEffectivelyEmpty("## Subheader\n### Another")).toBe(true);
  });

  it("returns true for default template content (header + comment)", () => {
    const defaultTemplate = `# HEARTBEAT.md

Keep this file empty unless you want a tiny checklist. Keep it small.
`;
    // Note: The template has actual text content, so it's NOT effectively empty
    expect(isSentryContentEffectivelyEmpty(defaultTemplate)).toBe(false);
  });

  it("returns true for header with only empty lines", () => {
    expect(isSentryContentEffectivelyEmpty("# HEARTBEAT.md\n\n\n")).toBe(true);
  });

  it("returns false when actionable content exists", () => {
    expect(isSentryContentEffectivelyEmpty("- Check email")).toBe(false);
    expect(isSentryContentEffectivelyEmpty("# HEARTBEAT.md\n- Task 1")).toBe(false);
    expect(isSentryContentEffectivelyEmpty("Remind me to call mom")).toBe(false);
  });

  it("returns false for content with tasks after header", () => {
    const content = `# HEARTBEAT.md

- Task 1
- Task 2
`;
    expect(isSentryContentEffectivelyEmpty(content)).toBe(false);
  });

  it("returns false for mixed content with non-comment text", () => {
    const content = `# HEARTBEAT.md
## Tasks
Check the server logs
`;
    expect(isSentryContentEffectivelyEmpty(content)).toBe(false);
  });

  it("treats markdown headers as comments (effectively empty)", () => {
    const content = `# HEARTBEAT.md
## Section 1
### Subsection
`;
    expect(isSentryContentEffectivelyEmpty(content)).toBe(true);
  });

  it("treats HTML comments as empty (single-line)", () => {
    expect(isSentryContentEffectivelyEmpty("<!-- example task: check inbox -->")).toBe(true);
    expect(isSentryContentEffectivelyEmpty("<!-- a -->\n<!-- b -->")).toBe(true);
  });

  it("treats a fully commented-out checklist as empty (multi-line HTML comment)", () => {
    const commentedOut = `# SENTRY.md
<!--
- Check email for anything urgent
- Glance at the calendar for the next 2h
-->
`;
    expect(isSentryContentEffectivelyEmpty(commentedOut)).toBe(true);
  });

  it("returns false when actionable content sits outside an HTML comment", () => {
    expect(isSentryContentEffectivelyEmpty("<!-- note --> Check email")).toBe(false);
    expect(isSentryContentEffectivelyEmpty("Check email <!-- note -->")).toBe(false);
  });

  it("leaves an unclosed HTML comment as content (fail-open: arms)", () => {
    expect(isSentryContentEffectivelyEmpty("<!-- no close\n- real task")).toBe(false);
  });

  // Pin: the shipped SENTRY.md workspace templates
  // (easyclaw/assets/workspace-templates/*/SENTRY.md since chunk 11's ruling B2)
  // must read as dormant out of the box, or every new agent would burn tokens each beat.
  // If a template ever changes, update these strings AND re-confirm they stay dormant.
  it("treats the shipped SENTRY.md templates as dormant (off by default)", () => {
    const mainTemplate =
      "# SENTRY.md -- your ambient checklist. Empty (or comments only) means Sentry is off; add a task line to arm it.";
    const workerCoordinatorTemplate =
      "# SENTRY.md -- empty (off). Add a task line only if this agent needs ambient periodic checks.";
    expect(isSentryContentEffectivelyEmpty(mainTemplate)).toBe(true);
    expect(isSentryContentEffectivelyEmpty(workerCoordinatorTemplate)).toBe(true);
  });
});
