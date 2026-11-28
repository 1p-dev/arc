import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The boot's one pass over every agent's prompt-config.json
 * (`reconcilePromptConfigsAtBoot`, run by core agent provisioning).
 *
 * It was two boot steps and four reads per agent: `prompt-mode:enforce` read
 * every file for the mode in a boot-task slot, then provisioning, which had
 * queued behind it for that slot, read every file three more times, one strip
 * at a time and one agent after another. On tenant-1a2b3c4e at 0.3.269 that was
 * 3.6 s and then 12.1 s, provisioning the last step to close before readiness
 * (#878's wait). The pins: one read per agent, several agents at once, at most
 * one write, and the same rules the separate steps applied.
 */

const reads = vi.hoisted(() => ({ inFlight: 0, max: 0, total: 0 }));
const writes = vi.hoisted(() => ({ files: [] as string[] }));
const wrapFsPromises = vi.hoisted(() => (actual: typeof import("node:fs/promises")) => {
  const readFile = (async (...args: Parameters<typeof actual.readFile>) => {
    const counted = typeof args[0] === "string" && args[0].endsWith("prompt-config.json");
    if (counted) {
      reads.total += 1;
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
  const writeFile = (async (...args: Parameters<typeof actual.writeFile>) => {
    if (typeof args[0] === "string" && args[0].endsWith("prompt-config.json")) {
      writes.files.push(args[0]);
    }
    return actual.writeFile(...args);
  }) as typeof actual.writeFile;
  const rename = (async (...args: Parameters<typeof actual.rename>) => {
    if (typeof args[1] === "string" && args[1].endsWith("prompt-config.json")) {
      writes.files.push(args[1]);
    }
    return actual.rename(...args);
  }) as typeof actual.rename;
  return { ...actual, readFile, writeFile, rename, default: { ...actual, readFile, writeFile, rename } };
});

vi.mock("fs/promises", async (importOriginal) =>
  wrapFsPromises(await importOriginal<typeof import("node:fs/promises")>()),
);
vi.mock("node:fs/promises", async (importOriginal) =>
  wrapFsPromises(await importOriginal<typeof import("node:fs/promises")>()),
);

const {
  DEPRECATED_FORCE_LOADED_SKILLS,
  DEPRECATED_FORCE_LOADED_TOOLS,
  DEPRECATED_HINTED_SKILLS,
  RETIRED_HINTED_SKILLS,
  reconcilePromptConfigsAtBoot,
} = await import("./config.js");

let root: string;

type Target = { id: string; workspace: string; stripWorkerHints: boolean };

function workspace(
  id: string,
  mode: string | null,
  extra: Record<string, unknown> = {},
  stripWorkerHints = true,
): Target {
  const dir = path.join(root, id);
  fs.mkdirSync(dir, { recursive: true });
  if (mode !== null) {
    fs.writeFileSync(
      path.join(dir, "prompt-config.json"),
      JSON.stringify({ version: 2, basePrompt: { mode }, ...extra }),
    );
  }
  return { id, workspace: dir, stripWorkerHints };
}

function stored(dir: string): {
  basePrompt: { mode: string };
  skills?: { forceLoaded: string[]; hinted: string[] };
  tools?: { forceLoaded: string[]; hinted: string[] };
} {
  return JSON.parse(fs.readFileSync(path.join(dir, "prompt-config.json"), "utf-8"));
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "prompt-config-boot-pass-"));
  reads.inFlight = 0;
  reads.max = 0;
  reads.total = 0;
  writes.files.length = 0;
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("reconcilePromptConfigsAtBoot", () => {
  it("reads each agent's file once, several agents at once, and writes nothing when nothing is due", async () => {
    const targets = Array.from({ length: 12 }, (_, i) => workspace(`agent-${i}`, "custom"));

    const outcomes = await reconcilePromptConfigsAtBoot(targets);

    expect(reads.max).toBe(8);
    expect(reads.total).toBe(12);
    expect(writes.files).toEqual([]);
    expect(outcomes.map((o) => o.id)).toEqual(targets.map((t) => t.id));
    expect(outcomes.every((o) => !o.changed && !o.modeCoerced)).toBe(true);
  });

  it("coerces only what is not custom, in input order, and skips a missing file", async () => {
    const targets = [
      workspace("a-full", "full"),
      workspace("b-custom", "custom"),
      workspace("c-missing", null),
      workspace("d-minimal", "minimal"),
      workspace("e-none", "none"),
    ];

    const outcomes = await reconcilePromptConfigsAtBoot(targets);

    expect(outcomes.filter((o) => o.modeCoerced).map((o) => o.id)).toEqual(["a-full", "d-minimal"]);
    expect(stored(targets[0].workspace).basePrompt.mode).toBe("custom");
    expect(stored(targets[3].workspace).basePrompt.mode).toBe("custom");
    // The controls: what was already right is left alone.
    expect(stored(targets[1].workspace).basePrompt.mode).toBe("custom");
    expect(stored(targets[4].workspace).basePrompt.mode).toBe("none");
    expect(fs.existsSync(path.join(targets[2].workspace, "prompt-config.json"))).toBe(false);
    expect(writes.files).toHaveLength(2);
  });

  it("applies the mode and all three strips in ONE write, keeping every other name", async () => {
    const deprecatedSkill = DEPRECATED_FORCE_LOADED_SKILLS[0];
    const deprecatedTool = DEPRECATED_FORCE_LOADED_TOOLS[0];
    const retiredHint = RETIRED_HINTED_SKILLS[0];
    const workerOnlyHint = DEPRECATED_HINTED_SKILLS[0];
    const target = workspace("worker", "full", {
      skills: { forceLoaded: [deprecatedSkill, "keep-skill"], hinted: [retiredHint, workerOnlyHint, "keep-hint"] },
      tools: { forceLoaded: [deprecatedTool, "read"], hinted: [] },
    });

    const [outcome] = await reconcilePromptConfigsAtBoot([target]);

    expect(outcome).toMatchObject({
      id: "worker",
      changed: true,
      modeCoerced: true,
      removedForceLoadedSkills: [deprecatedSkill],
      removedForceLoadedTools: [deprecatedTool],
      removedHintedSkills: [retiredHint, workerOnlyHint],
    });
    expect(writes.files).toHaveLength(1);
    const after = stored(target.workspace);
    expect(after.basePrompt.mode).toBe("custom");
    expect(after.skills).toEqual({ forceLoaded: ["keep-skill"], hinted: ["keep-hint"] });
    expect(after.tools?.forceLoaded).toEqual(["read"]);

    // A second boot finds nothing to do and leaves the bytes alone.
    const bytes = fs.readFileSync(path.join(target.workspace, "prompt-config.json"), "utf-8");
    const [again] = await reconcilePromptConfigsAtBoot([target]);
    expect(again).toMatchObject({ changed: false, modeCoerced: false });
    expect(fs.readFileSync(path.join(target.workspace, "prompt-config.json"), "utf-8")).toBe(bytes);
  });

  it("keeps the worker-only hints for a reserved role, and still strips the retired ones", async () => {
    const retiredHint = RETIRED_HINTED_SKILLS[0];
    const workerOnlyHint = DEPRECATED_HINTED_SKILLS[0];
    const target = workspace(
      "coordinator",
      "custom",
      { skills: { forceLoaded: [], hinted: [retiredHint, workerOnlyHint] } },
      false,
    );

    const [outcome] = await reconcilePromptConfigsAtBoot([target]);

    expect(outcome.removedHintedSkills).toEqual([retiredHint]);
    expect(stored(target.workspace).skills?.hinted).toEqual([workerOnlyHint]);
  });
});
