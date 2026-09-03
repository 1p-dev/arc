import { describe, expect, it } from "vitest";
// @ts-expect-error -- plain .mjs guard script, no declarations; this is its self-test.
import { findViolations } from "../../scripts/check-wire-header-names.mjs";

/**
 * Self-test for the wire-header centralisation guard.
 *
 * A lint's failure mode is failing to fail. This one exists because two
 * readers were paired by hand and two were not, so it has to catch a header
 * literal wherever it is written -- and it has to stay quiet on the prose that
 * mentions a header name in a sentence, which is how a guard gets switched off.
 */

const at = (source: string) =>
  findViolations(source, "probe.ts").map((v: { name: string }) => v.name);

describe("what the guard must catch", () => {
  it("catches a header literal at a reader", () => {
    expect(at('const key = getHeader(req, "x-openclaw-session-key");')).toEqual([
      "x-openclaw-session-key",
    ]);
    expect(at('const key = req.headers["x-easy-agent-id"];')).toEqual(["x-easy-agent-id"]);
  });

  it("catches one at an emitter, in an object key or a set() call", () => {
    expect(at('headers.set("x-easy-password", secret);')).toEqual(["x-easy-password"]);
    expect(at('const headers = { "x-openclaw-transport": "voice" };')).toEqual([
      "x-openclaw-transport",
    ]);
  });

  it("catches a name assembled in a template or held in a constant", () => {
    expect(at("const name = `x-easy-${suffix}`;")).toEqual(["x-easy-"]);
    expect(at('const HEADER = "x-openclaw-token";')).toEqual(["x-openclaw-token"]);
  });

  it("catches a prefix filter written by hand", () => {
    expect(at('const found = keys.find((n) => n.startsWith("x-openclaw-"));')).toEqual([
      "x-openclaw-",
    ]);
  });

  it("is case-insensitive, as HTTP header names are", () => {
    expect(at('res.setHeader("X-Easy-Post-Token", token);')).toEqual(["X-Easy-Post-Token"]);
  });
});

describe("what the guard must NOT catch (the cry-wolf controls)", () => {
  it("ignores prose that mentions a header mid-sentence", () => {
    // The security audit's own report text, which is not a wire literal.
    expect(at("const line = `${endpoints} accept x-openclaw-session-key for routing.`;")).toEqual(
      [],
    );
    expect(at('const help = "send x-easy-agent-id to pick an agent";')).toEqual([]);
  });

  it("ignores unrelated names that merely contain the substring", () => {
    expect(at('e.dataTransfer.setData("application/x-easy-sidebar-folder", "1");')).toEqual([]);
    expect(at('const t = "x-synology-token";')).toEqual([]);
    expect(at('const t = "x-webhook-token";')).toEqual([]);
  });

  it("respects an allow marker on the line and in the block above it", () => {
    expect(at('const a = "x-easy-token"; // wire-header-allow: no import path')).toEqual([]);
    expect(
      at('// wire-header-allow: no import path from an extension\nconst a = "x-easy-token";'),
    ).toEqual([]);
    expect(
      at(
        '/**\n * Reason enough words to read.\n *\n * wire-header-allow: no import path\n */\nconst a = "x-easy-token";',
      ),
    ).toEqual([]);
  });

  it("does not take a bare marker with no reason as an allowance", () => {
    expect(at('const a = "x-easy-token"; // wire-header-allow:')).toEqual(["x-easy-token"]);
  });
});
