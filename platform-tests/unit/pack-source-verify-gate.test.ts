import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const paths = vi.hoisted(() => ({ configHome: "" }));

// The double follows the code: the moved module calls the canon resolver by
// its own name (`playerOneConfigHomePath`), so a double on the player-one-paths seam --
// or on the seam's alias `configHomePath` -- is inert, and the gate then looks
// for the scanner in the real config home.
vi.mock("../../runtime/src/canon/paths.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  playerOneConfigHomePath: (...parts: string[]) => path.join(paths.configHome, ...parts),
}));

import {
  materialisePack,
  PackVerifyError,
  specPackSource,
} from "../../runtime/src/agents/forge/pack-source.js";

/**
 * CHUNK 13 PIN -- the pack security gate, which had no test at all.
 *
 * `materialisePack` is the narrow waist between a forge draft and a workspace:
 * every pack's bytes pass through it. For a SYNTHESISED pack those bytes are
 * untrusted, and the only thing between them and an agent's workspace is
 * `scan_skill.py`. The gate is written FAIL-CLOSED -- a critical finding, a
 * missing scanner, a missing python3, an unreadable pack and an unparseable
 * report must all refuse -- and every one of those is a branch that, if it
 * ever silently returned the directory instead, would install unscanned code
 * with nothing in the logs to say so.
 *
 * The scanner is real here: a stub `scan_skill.py` that python3 actually runs,
 * so the exit-code contract (0 clean, 1 info, 2 warning, 3 critical) is
 * exercised rather than mocked.
 */

let home: string;
let packDir: string;
const logger = { warn: vi.fn(), info: vi.fn() };

/** A stub scanner that prints `report` and exits with `code`. */
async function installScanner(code: number, report: unknown) {
  const scriptDir = path.join(home, "skill-data", "skill-marketplace", "scripts");
  await fs.mkdir(scriptDir, { recursive: true });
  await fs.writeFile(
    path.join(scriptDir, "scan_skill.py"),
    `import sys\nsys.stdout.write(${JSON.stringify(JSON.stringify(report))})\nsys.exit(${code})\n`,
  );
}

async function withSkills(...slugs: string[]) {
  const skills = path.join(packDir, "skills");
  await fs.mkdir(skills, { recursive: true });
  for (const slug of slugs) await fs.mkdir(path.join(skills, slug), { recursive: true });
  return skills;
}

const synthesised = () => ({ kind: "synthesised", dir: packDir }) as const;

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), "pack-home-"));
  packDir = await fs.mkdtemp(path.join(os.tmpdir(), "pack-dir-"));
  paths.configHome = home;
  logger.warn.mockReset();
  logger.info.mockReset();
});

afterEach(async () => {
  await fs.rm(home, { recursive: true, force: true });
  await fs.rm(packDir, { recursive: true, force: true });
});

describe("specPackSource", () => {
  it("prefers the explicit source union", () => {
    expect(specPackSource({ source: { kind: "manual" }, sourceTemplateId: "t" } as never)).toEqual({
      kind: "manual",
    });
  });

  it("falls back to the legacy sourceTemplateId as a BUNDLED pack", () => {
    // The legacy field means a catalogue pack, which is trusted and skips the
    // scan -- so mapping it to any other kind would change its trust level.
    expect(specPackSource({ sourceTemplateId: "coder" } as never)).toEqual({
      kind: "bundled",
      id: "coder",
    });
  });

  it("is undefined when the spec carries no pack at all", () => {
    expect(specPackSource({} as never)).toBeUndefined();
  });
});

describe("the untrusted-pack verify gate", () => {
  it("refuses a pack with no skills/ directory", async () => {
    await expect(materialisePack(synthesised(), logger)).rejects.toBeInstanceOf(PackVerifyError);
  });

  it("refuses a pack that ships no skills", async () => {
    await withSkills();
    await expect(materialisePack(synthesised(), logger)).rejects.toThrow(/ships no skills/);
  });

  it("refuses when the security scanner is not installed", async () => {
    // The fail-closed case that matters most on a host that never synced
    // skill-data: no scanner must mean no install, not an unscanned one.
    await withSkills("alpha");
    await expect(materialisePack(synthesised(), logger)).rejects.toThrow(
      /security scanner not found/,
    );
  });

  it("refuses a critical finding, and carries the findings on the error", async () => {
    await withSkills("alpha");
    await installScanner(3, {
      summary: { critical: 2 },
      findings: [
        { severity: "critical", rule: "exec" },
        { severity: "warning", rule: "net" },
      ],
    });
    const error = await materialisePack(synthesised(), logger).catch((e) => e);
    expect(error).toBeInstanceOf(PackVerifyError);
    expect(error.message).toMatch(/refusing to install/);
    expect(error.detail).toEqual([{ severity: "critical", rule: "exec" }]);
  });

  it("refuses a critical count even when the scanner exits clean", async () => {
    // Belt and braces: the summary is trusted as well as the exit code, so a
    // scanner that reports criticals but exits 0 still refuses.
    await withSkills("alpha");
    await installScanner(0, { summary: { critical: 1 } });
    await expect(materialisePack(synthesised(), logger)).rejects.toThrow(/refusing to install/);
  });

  it("refuses an exit code outside the judged set, rather than installing", async () => {
    // 0/1/2 are "scan ran and judged". Anything else is a scanner failure.
    await withSkills("alpha");
    await installScanner(9, { summary: {} });
    await expect(materialisePack(synthesised(), logger)).rejects.toThrow(/exited 9/);
  });

  it("refuses an unparseable report", async () => {
    await withSkills("alpha");
    const scriptDir = path.join(home, "skill-data", "skill-marketplace", "scripts");
    await fs.mkdir(scriptDir, { recursive: true });
    await fs.writeFile(path.join(scriptDir, "scan_skill.py"), "import sys\nsys.exit(7)\n");
    await expect(materialisePack(synthesised(), logger)).rejects.toBeInstanceOf(PackVerifyError);
  });

  it("PASSES a clean scan and returns the skills directory", async () => {
    // CONTROL: without this every refusal above would hold just as well
    // against a gate that refused everything.
    const skills = await withSkills("alpha", "beta");
    await installScanner(0, { summary: { critical: 0, warning: 0 } });
    await expect(materialisePack(synthesised(), logger)).resolves.toBe(skills);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("PASSES a warning scan but says so", async () => {
    const skills = await withSkills("alpha");
    await installScanner(2, { summary: { warning: 3 } });
    await expect(materialisePack(synthesised(), logger)).resolves.toBe(skills);
    expect(logger.warn.mock.calls[0]?.[0]).toMatch(/3 warning/);
  });
});

describe("the trusted and no-op pack kinds", () => {
  it("returns undefined for no handle, manual, and remote", async () => {
    expect(await materialisePack(undefined, logger)).toBeUndefined();
    expect(await materialisePack({ kind: "manual" }, logger)).toBeUndefined();
    expect(await materialisePack({ kind: "remote", url: "https://x.test/p" }, logger)).toBeUndefined();
    expect(logger.warn.mock.calls.at(-1)?.[0]).toMatch(/remote pack source not implemented/);
  });

  it("does NOT scan a bundled pack -- it is shipped in the image", async () => {
    // No scanner is installed in this test; a bundled pack must still resolve.
    // If the gate ever ran for bundled packs, every catalogue forge would fail
    // on a host without skill-data.
    const resolved = await materialisePack({ kind: "bundled", id: "coder" }, logger);
    expect(resolved).toMatch(/packs[/\\]coder[/\\]skills$/);
  });
});
