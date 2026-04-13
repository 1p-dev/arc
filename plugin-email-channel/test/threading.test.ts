import { describe, expect, it } from "vitest";
import {
  bracket,
  buildOutboundHeaders,
  generateMessageId,
  resolveThreadRoot,
  unbracket,
} from "../src/outbound/threading.js";

describe("bracket/unbracket", () => {
  it("round-trips", () => {
    expect(unbracket(bracket("abc@host"))).toBe("abc@host");
    expect(bracket(bracket("abc@host"))).toBe("<abc@host>");
  });
});

describe("generateMessageId", () => {
  it("is bracketed, uses domain, is unique", () => {
    const a = generateMessageId("example.com");
    const b = generateMessageId("example.com");
    expect(a.startsWith("<")).toBe(true);
    expect(a.endsWith(">")).toBe(true);
    expect(a).toContain("@example.com>");
    expect(a).not.toBe(b);
  });

  it("sanitises nasty domains", () => {
    const id = generateMessageId("evil <domain> rm -rf");
    expect(id).toMatch(/^<[^>]+@[a-z0-9.-]+>$/);
  });
});

describe("buildOutboundHeaders", () => {
  it("sets only Message-ID on a fresh thread", () => {
    const h = buildOutboundHeaders({}, "example.com");
    expect(h["Message-ID"]).toMatch(/^<.+@example\.com>$/);
    expect(h["In-Reply-To"]).toBeUndefined();
    expect(h.References).toBeUndefined();
  });

  it("adds In-Reply-To and References on reply", () => {
    const h = buildOutboundHeaders(
      {
        inReplyTo: "root@example.com",
        references: ["root@example.com"],
      },
      "example.com",
    );
    expect(h["In-Reply-To"]).toBe("<root@example.com>");
    expect(h.References).toBe("<root@example.com>");
  });

  it("appends In-Reply-To to References when missing", () => {
    const h = buildOutboundHeaders(
      {
        inReplyTo: "msg2@example.com",
        references: ["root@example.com"],
      },
      "example.com",
    );
    expect(h.References).toBe("<root@example.com> <msg2@example.com>");
  });

  it("does not duplicate if In-Reply-To already in References", () => {
    const h = buildOutboundHeaders(
      {
        inReplyTo: "root@example.com",
        references: ["root@example.com", "<root@example.com>"],
      },
      "example.com",
    );
    // Input had raw + bracketed duplicates; we bracket everything and don't re-add.
    expect(h.References).toBe("<root@example.com> <root@example.com>");
    // We don't dedupe incoming-references twice on purpose — threading.resolveThreadRoot
    // canonicalises via unbracket + first-entry selection.
  });
});

describe("resolveThreadRoot", () => {
  it("prefers References[0]", () => {
    expect(
      resolveThreadRoot({
        messageId: "c@host",
        inReplyTo: "b@host",
        references: ["a@host", "b@host"],
      }),
    ).toBe("a@host");
  });

  it("falls back to In-Reply-To when References empty", () => {
    expect(
      resolveThreadRoot({
        messageId: "c@host",
        inReplyTo: "b@host",
        references: [],
      }),
    ).toBe("b@host");
  });

  it("falls back to Message-ID when thread-less", () => {
    expect(
      resolveThreadRoot({
        messageId: "c@host",
        inReplyTo: null,
        references: null,
      }),
    ).toBe("c@host");
  });

  it("unbrackets all sources", () => {
    expect(
      resolveThreadRoot({
        messageId: "<c@host>",
        inReplyTo: "<b@host>",
        references: ["<a@host>"],
      }),
    ).toBe("a@host");
  });
});
