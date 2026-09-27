import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The boot's prompt-mode pass (`prompt-mode:enforce`) over every agent's
 * prompt-config.json.
 *
 * It read the files one after another, and at boot every read waits its turn
 * on a loop the rest of the boot is holding: 17 to 25 s of wall on
 * ai.host.example.com for 22 agents and nothing rewritten, in one of the two
 * boot-task slots, ahead of core agent provisioning (#878's boot). The reads
 * now overlap. The count of reads in flight at once is the pin: one is the
 * serial loop.
 */

const reads = vi.hoisted(() => ({ inFlight: 0, max: 0 }));

vi.mock("fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const readFile = (async (...args: Parameters<typeof actual.readFile>) => {
    const counted = typeof args[0] === "string" && args[0].endsWith("prompt-config.json");
    if (counted) {
      reads.inFlight += 1;
      reads.max = Math.max(reads.max, reads.inFlight);
    }
    try {
      return await actual.readFile(...args);
    } finally {
      if (counted) {
        reads.inFlight -= 1;
      }
    }
  }) as typeof actual.readFile;
  return { ...actual, readFile, default: { ...actual, readFile } };
});

const { enforceCustomModeOnDisk } = await import("./config.js");

let root: string;

function workspace(id: string, mode: string | null): { id: string; workspace: string } {
  const dir = path.join(root, id);
  fs.mkdirSync(dir, { recursive: true });
  if (mode !== null) {
    fs.writeFileSync(path.join(dir, "prompt-config.json"), JSON.stringify({ version: 2, basePrompt: { mode } }));
  }
  return { id, workspace: dir };
}

function modeOf(dir: string): unknown {
  return JSON.parse(fs.readFileSync(path.join(dir, "prompt-config.json"), "utf-8")).basePrompt.mode;
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "prompt-mode-enforce-"));
  reads.inFlight = 0;
  reads.max = 0;
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("enforceCustomModeOnDisk", () => {
  it("reads several agents' files at once, not one after another", async () => {
    const targets = Array.from({ length: 12 }, (_, i) => workspace(`agent-${i}`, "custom"));

    await expect(enforceCustomModeOnDisk(targets)).resolves.toEqual([]);

    expect(reads.max).toBe(8);
  });

  it("rewrites only what is not custom, names those agents in input order, and skips a missing file", async () => {
    const targets = [
      workspace("a-full", "full"),
      workspace("b-custom", "custom"),
      workspace("c-missing", null),
      workspace("d-minimal", "minimal"),
      workspace("e-none", "none"),
    ];

    await expect(enforceCustomModeOnDisk(targets)).resolves.toEqual(["a-full", "d-minimal"]);

    expect(modeOf(targets[0].workspace)).toBe("custom");
    expect(modeOf(targets[3].workspace)).toBe("custom");
    // The controls: what was already right is left alone.
    expect(modeOf(targets[1].workspace)).toBe("custom");
    expect(modeOf(targets[4].workspace)).toBe("none");
    expect(fs.existsSync(path.join(targets[2].workspace, "prompt-config.json"))).toBe(false);
  });
});
