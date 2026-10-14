import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { truncateForModel } from "../../runtime/src/infra/truncate-for-model.js";
import { getRecentFailures, recordToolFailure } from "../../runtime/src/agents/memory/turn-failures.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

describe("truncateForModel", () => {
  it("passes text that already fits through byte-identical", () => {
    const short = "a short description paragraph";
    expect(truncateForModel(short, 300)).toBe(short);
  });

  it("clips and follows with a sentence naming the cap and the original length", () => {
    const out = truncateForModel("p".repeat(1000), 400);
    expect(out.startsWith("p".repeat(400))).toBe(true);
    expect(out).toContain("This text is truncated at 400 characters. The original is 1000.");
  });

  it("uses the caller's word for the thing", () => {
    const out = truncateForModel("q".repeat(1000), 400, { what: "excerpt" });
    expect(out).toContain("This excerpt is truncated at 400 characters");
  });

  it("names how to fetch the rest when the caller knows the route", () => {
    const out = truncateForModel("q".repeat(2000), 500, {
      what: "excerpt",
      howToGetTheRest: "`workspace_read_file` on `plan.md` returns the whole plan.",
    });
    expect(out).toContain("This excerpt is truncated at 500 characters. The original is 2000.");
    expect(out).toContain("`workspace_read_file` on `plan.md` returns the whole plan.");
  });

  // The operator's rule: "if the message with the truncation explanation is
  // longer than the text would have been, then just let the text through."
  describe("does not pay more for the marker than the text it replaces", () => {
    it("passes a text just over the limit through whole", () => {
      // 60-char cut, ~70-char marker: anything under roughly twice the limit is
      // cheaper sent whole, so this must come back untouched.
      const justOver = "t".repeat(75);
      const out = truncateForModel(justOver, 60, { what: "title" });
      expect(out).toBe(justOver);
      expect(out.length).toBe(75);
    });

    it("still clips when the marker genuinely saves length", () => {
      const wellOver = "t".repeat(400);
      const out = truncateForModel(wellOver, 60, { what: "title" });
      expect(out).not.toBe(wellOver);
      expect(out.length).toBeLessThan(wellOver.length);
      expect(out).toContain("This title is truncated at 60 characters. The original is 400.");
    });

    it("never returns something longer than its input", () => {
      for (const total of [61, 80, 100, 130, 131, 160, 400]) {
        const input = "u".repeat(total);
        const out = truncateForModel(input, 60, { what: "title" });
        expect(out.length).toBeLessThanOrEqual(input.length);
      }
    });

    it("counts a fetch hint against the saving too", () => {
      // A long hint makes the marker dearer, so the break-even point moves and
      // a mid-length text that would clip without it passes through with it.
      const input = "v".repeat(150);
      const hint = "Call `workspace_read_file` with the path shown above to read the whole thing.";
      expect(truncateForModel(input, 60, { what: "title" })).not.toBe(input);
      expect(truncateForModel(input, 60, { what: "title", howToGetTheRest: hint })).toBe(input);
    });
  });

  it("keeps a marker on one line, so a JSON field or table cell survives it", () => {
    const out = truncateForModel("w".repeat(1000), 60, { what: "title" });
    expect(out.slice(60)).not.toContain("\n");
  });

  // Two sites cut shorter than they test, so the old ellipsis landed the result
  // back on a round number. `when` keeps that exactly, rather than truncating a
  // 139-character string that used to pass through whole.
  it("honours a threshold that differs from the cut", () => {
    const between = "z".repeat(139);
    expect(truncateForModel(between, 137, { when: 140 })).toBe(between);
    const over = "z".repeat(600);
    expect(truncateForModel(over, 137, { when: 140 })).toContain("truncated at 137 characters");
  });
});

// One site driven end to end through its public API, so the routing is proven
// and not only the helper. Before #639 the record carried a bare "…" and a
// reader could not tell how much had gone.
describe("turn-failures records a truncated error as truncated", () => {
  it("carries the marker on a long error and nothing on a short one", () => {
    const longKey = `truncate-test-long-${Date.now()}`;
    recordToolFailure(longKey, "some_tool", new Error("E".repeat(900)));
    expect(getRecentFailures(longKey)[0]?.errorSummary).toContain(
      "This error is truncated at 240 characters. The original is 900.",
    );

    const shortKey = `truncate-test-short-${Date.now()}`;
    recordToolFailure(shortKey, "some_tool", new Error("a brief failure"));
    expect(getRecentFailures(shortKey)[0]?.errorSummary).toBe("a brief failure");
  });
});

// The thirteen sites from #639. A future edit that reverts one to a bare slice
// puts the silent cut back and nothing else would notice: these caps are not
// otherwise asserted anywhere.
describe("every #639 site still routes through the helper", () => {
  const sites: Array<{ file: string; caps: number[] }> = [
    { file: "runtime/src/flowdown/store/provider-manifest.ts", caps: [300] },
    { file: "runtime/src/knowledge/memory-systems.ts", caps: [280, 120] },
    { file: "runtime/src/agents/template-registry.ts", caps: [400] },
    { file: "runtime/src/knowledge/sandbox-memory-search.ts", caps: [60] },
    { file: "runtime/src/gateway/player-one-registrations/runtime/asks.ts", caps: [500] },
    { file: "runtime/src/agents/memory/turn-failures.ts", caps: [240] },
    { file: "runtime/src/agents/tools/policy/tools-load.ts", caps: [137] },
    { file: "runtime/src/workspaces/mounts.ts", caps: [140] },
    { file: "runtime/src/agents/tools/oc-vault-tool.results.ts", caps: [299] },
    { file: "runtime/src/workspaces/sync.ts", caps: [600] },
    { file: "runtime/src/jobs/model/prompt.ts", caps: [600, 200] },
    { file: "runtime/src/jobs/model/coordination-context.ts", caps: [800] },
  ];

  it("the gallery-index build resolves the helper for real, not as a stub", () => {
    // runtime/scripts/build-gallery-index.mjs bundles template-registry.ts outside any
    // runtime and stubs `player-one-paths` there, because no `player-one` package resolves
    // at build time. The truncation helper must NOT be stubbed the same way:
    // buildTemplateSearchText runs it over knowledge-file content, so the bytes
    // of the shipped index depend on the real implementation. Only the plugin
    // bundle catches a regression here, and only by failing to resolve.
    const script = fs.readFileSync(
      path.join(repoRoot, "runtime/scripts/build-gallery-index.mjs"),
      "utf8",
    );
    expect(script).toContain("runtime");
    expect(script).toMatch(/plugin-sdk\\\/player-one-infra\$\//);
    expect(script).toContain("realPlayerOneInfraPlugin");
  });

  for (const site of sites) {
    it(`${site.file} imports the helper and keeps its caps out of raw slices`, () => {
      const source = fs.readFileSync(path.join(repoRoot, site.file), "utf8");
      // The helper is the runtime's since chunk 07 stage two, so a plugin site
      // reaches it through the player-one-infra seam and a runtime site imports the
      // module directly. Either import counts; a raw slice does not.
      expect(source).toMatch(/from "(?:player-one\/plugin-sdk\/player-one-infra|[^"]*truncate-for-model\.js)"/);
      expect(source).toContain("truncateForModel(");
      for (const cap of site.caps) {
        expect(source).toContain(String(cap));
        // The exact shape the sweep found: a literal-length slice on prose.
        expect(source).not.toContain(`.slice(0, ${cap})`);
      }
    });
  }
});
