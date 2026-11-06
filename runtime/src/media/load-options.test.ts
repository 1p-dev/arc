import { describe, expect, it } from "vitest";
import { buildOutboundMediaLoadOptions } from "./load-options.js";

describe("media load options", () => {
  it("leaves localRoots out when no mediaLocalRoots are given, for the default roots", () => {
    expect(buildOutboundMediaLoadOptions({ maxBytes: 1024 })).toEqual({ maxBytes: 1024 });
  });

  it("keeps an empty mediaLocalRoots empty: nothing allowed, never the defaults (#92 review)", () => {
    expect(buildOutboundMediaLoadOptions({ mediaLocalRoots: [] })).toEqual({ localRoots: [] });
  });

  it("builds loadWebMedia options from maxBytes and mediaLocalRoots", () => {
    expect(
      buildOutboundMediaLoadOptions({
        maxBytes: 1024,
        mediaLocalRoots: ["/tmp/workspace"],
      }),
    ).toEqual({
      maxBytes: 1024,
      localRoots: ["/tmp/workspace"],
    });
  });
});
