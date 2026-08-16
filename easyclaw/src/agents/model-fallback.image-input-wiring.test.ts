import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * The admission gate for agency-agent#242 lives in `runWithModelFallback`, and
 * its own tests pass a `requiresImageInput` the caller had to supply. So every
 * one of those tests still passes if the three production call sites stop
 * supplying it -- the gate goes inert, the text-only candidate is dispatched
 * again, and nothing anywhere goes red. That is the same shape as the
 * 2026-08-15 incident behind `fallbackContinuationEntryMissing`: a predicate's
 * tests cannot see what a call site does with it.
 *
 * It is also the near-miss this fix actually had. Wiring the flag to
 * `opts.images` alone would have shipped a gate that passed every unit test and
 * answered "no image" for the ordinary webchat upload, whose bytes never cross
 * the RPC.
 *
 * So this guard is about the CALL SITES, not the predicate: every run that can
 * carry an image must tell the chain, and a new call site has to make that
 * decision deliberately rather than inherit silence.
 */

const srcRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

/**
 * Every production caller of `runWithModelFallback`, and whether its run can
 * put an image in front of the model. A new call site lands here first: the
 * point is that adding one is a decision about image input, not an import.
 */
const KNOWN_CALL_SITES: Record<string, { carriesImages: boolean; why: string }> = {
  "commands/agent.ts": {
    carriesImages: true,
    why: "The main chat turn. Passes opts.images into runAgentAttempt, and its prompt carries webchat workspace references.",
  },
  "agents/agent-command.ts": {
    carriesImages: true,
    why: "The agent-command turn. Same opts.images and the same prompt-borne references.",
  },
  "auto-reply/reply/agent-runner-execution.ts": {
    carriesImages: true,
    why: "The channel reply turn. Passes params.opts.images, and drops them on a resume precisely because the persisted turn already carries them.",
  },
  "auto-reply/reply/followup-runner.ts": {
    carriesImages: false,
    why: "A follow-up continuation. Builds no prompt images and never touches opts.images.",
  },
  "cron/isolated-agent/run.ts": {
    carriesImages: false,
    why: "A scheduled isolated run. Its payload is text; no image input reaches it.",
  },
};

function collectCallSites(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectCallSites(full, out);
      continue;
    }
    if (!entry.name.endsWith(".ts")) continue;
    // Skip tests, harnesses and the deliberate test double, plus the module
    // that DEFINES the function -- none of them is a production caller.
    if (/\.test\.ts$|test-harness|test-utils|\.mock\.ts$/.test(full)) continue;
    const rel = path.relative(srcRoot, full).split(path.sep).join("/");
    if (rel === "agents/model-fallback.ts") continue;
    if (/\brunWithModelFallback\s*\(/.test(fs.readFileSync(full, "utf8"))) {
      out.push(rel);
    }
  }
  return out;
}

function readCallSite(rel: string): string {
  return fs.readFileSync(path.join(srcRoot, rel), "utf8");
}

describe("model fallback image-input wiring", () => {
  it("classifies every production call site of runWithModelFallback", () => {
    // A new caller fails here until someone decides whether it carries images.
    // Without this the guard below passes vacuously for anything unlisted.
    const found = collectCallSites(srcRoot).toSorted();
    expect(found).toEqual(Object.keys(KNOWN_CALL_SITES).toSorted());
  });

  it("makes every image-carrying call site tell the chain", () => {
    for (const [rel, site] of Object.entries(KNOWN_CALL_SITES)) {
      if (!site.carriesImages) continue;
      const source = readCallSite(rel);
      expect({ rel, wired: /requiresImageInput\s*:/.test(source) }).toEqual({ rel, wired: true });
      // From the shared resolver, not a hand-rolled condition: `opts.images` is
      // empty for a webchat upload, so an inline `images?.length` check reads
      // as a text turn and silently disarms the gate.
      expect({ rel, viaResolver: /turnCarriesImageInput\s*\(/.test(source) }).toEqual({
        rel,
        viaResolver: true,
      });
    }
  });

  it("keeps the not-carrying classification honest", () => {
    // If one of these ever starts passing images, its `carriesImages: false`
    // becomes a silent lie and the gate never applies to it.
    for (const [rel, site] of Object.entries(KNOWN_CALL_SITES)) {
      if (site.carriesImages) continue;
      expect({ rel, mentionsImages: /\bimages\b/.test(readCallSite(rel)) }).toEqual({
        rel,
        mentionsImages: false,
      });
    }
  });
});
