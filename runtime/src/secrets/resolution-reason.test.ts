/**
 * The last thing a failing resolver said, made safe to print.
 *
 * This line reaches a boot warning, so three properties are load-bearing and
 * none of them was pinned: it is the LAST non-empty line (a chatty resolver
 * otherwise buries its failure behind its progress), a resolver cannot use
 * control characters to rewrite the log line around it, and a credential in the
 * resolver's own diagnostics is masked rather than quoted.
 */
import { describe, expect, it } from "vitest";
import {
  describeResolverStderrLine,
  describeSecretResolutionReason,
  SECRET_RESOLUTION_STDERR_LINE_MAX,
} from "./resolution-reason.js";

describe("describeResolverStderrLine", () => {
  it("says nothing for an empty stderr, and nothing for one that is all blank lines", () => {
    expect(describeResolverStderrLine("")).toBeUndefined();
    expect(describeResolverStderrLine("\n  \n\r\n")).toBeUndefined();
  });

  it("takes the last non-empty line, not the first", () => {
    expect(describeResolverStderrLine("fetching\nstill fetching\nvault: item not found\n\n")).toBe(
      "vault: item not found",
    );
  });

  it("splits on CRLF as well as LF", () => {
    expect(describeResolverStderrLine("one\r\ntwo\r\n")).toBe("two");
  });

  it("collapses control characters so a resolver cannot rewrite the line around it", () => {
    // C0 and DEL. A carriage return followed by a backspace is how a terminal
    // line gets erased and rewritten, and this line is going into a log.
    expect(describeResolverStderrLine("vault:\r\u0008 refused\u007f now")).toBe("vault:  refused  now");
    // A RUN collapses to one space, not one space per character.
    expect(describeResolverStderrLine("a\u0001\u0002\u0003b")).toBe("a b");
    // C1 (U+0080-U+009F) is control too, and just as invisible: U+009B is the
    // single-character CSI, an escape-sequence introducer with no ESC in front
    // of it. It is covered since the class became a Unicode property escape.
    expect(describeResolverStderrLine("vault:\u009b2K refused")).toBe("vault: 2K refused");
  });

  it("masks a credential the resolver printed itself", () => {
    const line = describeResolverStderrLine("provider refused sk-abcdefghijklmnop for the account");
    expect(line).not.toContain("sk-abcdefghijklmnop");
    expect(line).toContain("provider refused");
  });

  it("bounds the line and says it was cut", () => {
    const long = "y".repeat(SECRET_RESOLUTION_STDERR_LINE_MAX + 50);
    const line = describeResolverStderrLine(long);
    expect(line).toHaveLength(SECRET_RESOLUTION_STDERR_LINE_MAX + 3);
    expect(line?.endsWith("...")).toBe(true);
    // A line exactly at the bound is NOT cut: the control for the case above.
    const exact = "z".repeat(SECRET_RESOLUTION_STDERR_LINE_MAX);
    expect(describeResolverStderrLine(exact)).toBe(exact);
  });
});

describe("describeSecretResolutionReason", () => {
  it("appends the stderr line only for a non-zero exit that has one", () => {
    expect(
      describeSecretResolutionReason({
        kind: "nonzero-exit",
        detail: "resolver exited 1.",
        stderrLine: "no such item",
      }),
    ).toBe("resolver exited 1; last stderr line: no such item");
    expect(describeSecretResolutionReason({ kind: "nonzero-exit", detail: "resolver exited 1." })).toBe(
      "resolver exited 1",
    );
    expect(
      describeSecretResolutionReason({ kind: "timeout", detail: "resolver timed out.", stderrLine: "no such item" }),
    ).toBe("resolver timed out");
  });
});
