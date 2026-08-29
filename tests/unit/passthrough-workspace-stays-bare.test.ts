import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ensureAgentWorkspace } from "../../easyclaw/src/agents/workspace.js";

/**
 * CHUNK 13 PIN -- the passthrough workspace stays bare across a turn, with no
 * sweep cleaning up after it.
 *
 * The boot sweep used to call `cleanPassthroughWorkspace` on every start, and it
 * had to: `ensureAgentWorkspace`'s passthrough guard read an OPTIONAL `agentId`
 * that no call site passed, so every passthrough turn re-seeded AGENTS.md,
 * USER.md and SENTRY.md and the sweep was the only thing removing them (82
 * cleans on mai between 2026-08-23 and 2026-08-29). The guard's input is
 * required now, so nothing seeds it and the sweep is gone.
 *
 * Why it matters beyond tidiness: a seeded AGENTS.md reaches the wire prompt,
 * and on the Anthropic OAuth path a large one trips the third-party-usage
 * classifier into a misleading "plan limits" 400.
 *
 * This asserts the property the sweep used to provide, at the layer that now
 * provides it: repeated turns, no seeding, nothing to clean.
 */

const PASSTHROUGH = "passthrough";
const SEEDED_FILES = ["AGENTS.md", "USER.md", "SENTRY.md", "BOOTSTRAP.md"];

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "lane13-passthrough-"));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function present(): string[] {
  return fs.readdirSync(dir).filter((name) => SEEDED_FILES.includes(name)).sort();
}

describe("the passthrough workspace", () => {
  it("stays bare across repeated turns, with bootstrap seeding requested every time", async () => {
    // Ten turns with `ensureBootstrapFiles: true` -- the value every real turn
    // passes unless the operator set skipBootstrap. Nothing accumulates, so
    // there is nothing for a boot sweep to undo.
    for (let turn = 0; turn < 10; turn += 1) {
      const result = await ensureAgentWorkspace({
        dir,
        ensureBootstrapFiles: true,
        agentId: PASSTHROUGH,
      });
      expect(result.agentsPath, `turn ${turn} reported a seeded AGENTS.md`).toBeUndefined();
    }
    expect(present()).toEqual([]);
  });

  it("is not re-seeded even after something else puts a file there", async () => {
    // The recovery path is the one that used to fight the sweep: a workspace
    // with a stray AGENTS.md looks "partially initialised" to the seeding
    // branch, which is exactly the state the old sweep left behind each boot.
    fs.writeFileSync(path.join(dir, "AGENTS.md"), "left over from an older build", "utf-8");

    await ensureAgentWorkspace({ dir, ensureBootstrapFiles: true, agentId: PASSTHROUGH });

    // The stray file is not removed -- removing operator files is not this
    // function's job -- but nothing is ADDED alongside it.
    expect(present()).toEqual(["AGENTS.md"]);
    expect(fs.readFileSync(path.join(dir, "AGENTS.md"), "utf-8")).toBe(
      "left over from an older build",
    );
  });

  it("CONTROL: an ordinary agent in the same directory IS seeded", async () => {
    // Without this, "stayed bare" would pass just as well against a function
    // that seeds nothing for anyone, and the guard would be untested.
    const result = await ensureAgentWorkspace({
      dir,
      ensureBootstrapFiles: true,
      agentId: "ada",
    });

    expect(result.agentsPath).toBeDefined();
    expect(present()).not.toEqual([]);
  });
});
