import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";

const rootMock = vi.hoisted(() => vi.fn());
vi.mock("./pinned-files-root.js", () => ({ resolvePinnedFilesRoot: rootMock }));

const { checkPinnedFiles, isEmptyHandOver, readSessionHandOver } = await import("./session-hand-over.js");
const { MAX_PIN_BYTES, MAX_PINS } = await import("./pinned-files.js");

const cfg = {} as PlayerOneConfig;
const sessionKey = "agent:worker:subagent:new";
let workspace: string;

beforeAll(async () => {
  workspace = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "session-hand-over-")));
  await fs.writeFile(join(workspace, "DIRECTIVE.md"), "Own job.\n");
  await fs.writeFile(join(workspace, "BIG.md"), "x".repeat(MAX_PIN_BYTES + 1));
  await fs.writeFile(join(workspace, "HALF-A.md"), "a".repeat(40 * 1024));
  await fs.writeFile(join(workspace, "HALF-B.md"), "b".repeat(40 * 1024));
  await fs.symlink(join(workspace, "DIRECTIVE.md"), join(workspace, "LINK.md"));
});

afterAll(async () => {
  await fs.rm(workspace, { recursive: true, force: true });
});

beforeEach(() => {
  rootMock.mockReset();
  rootMock.mockReturnValue({ ok: true, root: workspace });
});

describe("readSessionHandOver", () => {
  it("all absent is an empty hand-over", () => {
    const read = readSessionHandOver({});
    expect(read).toEqual({ ok: true, value: {} });
    expect(read.ok && isEmptyHandOver(read.value)).toBe(true);
  });

  it("keeps validated files, texts, skills and tools", () => {
    expect(
      readSessionHandOver({
        pinnedFiles: ["DIRECTIVE.md"],
        pinnedText: ["My scope.", "Another note."],
        skills: ["delegate", "delegate"],
        tools: ["arc", " journal ", "arc"],
      }),
    ).toEqual({
      ok: true,
      value: {
        pinnedFiles: ["DIRECTIVE.md"],
        pinnedText: ["My scope.", "Another note."],
        skills: ["delegate"],
        tools: ["arc", "journal"],
      },
    });
  });

  it("names the creating tool's own field when something is refused", () => {
    expect(readSessionHandOver({ skills: "delegate" })).toEqual({
      ok: false,
      message: "skills must be an array of skill names",
    });
    expect(readSessionHandOver({ tools: [""] })).toMatchObject({
      ok: false,
      message: expect.stringContaining("tools"),
    });
    expect(readSessionHandOver({ pinnedText: [""] })).toMatchObject({
      ok: false,
      message: expect.stringContaining("pinnedText"),
    });
    expect(readSessionHandOver({ pinnedText: [{ text: "an object, as an older draft sent it" }] })).toMatchObject({
      ok: false,
    });
  });

  it(`files, texts and skills together stay within ${MAX_PINS}; tools do not count`, () => {
    const pinnedFiles = Array.from({ length: MAX_PINS - 1 }, (_, index) => `d/${index}.md`);
    expect(readSessionHandOver({ pinnedFiles, pinnedText: ["one more"], skills: ["delegate"] })).toMatchObject({
      ok: false,
    });
    expect(readSessionHandOver({ pinnedFiles, skills: ["delegate"], tools: ["journal", "timer"] }).ok).toBe(true);
  });

  it("validates preCompactionPins against pinnedFiles, pinnedText and skills, and refuses non-arrays or unmatched items", () => {
    expect(
      readSessionHandOver({
        pinnedFiles: ["DIRECTIVE.md"],
        pinnedText: ["Check journal before compacting."],
        skills: ["delegate"],
        tools: ["journal"],
        preCompactionPins: ["DIRECTIVE.md", "skill:delegate", "Check journal before compacting."],
      }),
    ).toEqual({
      ok: true,
      value: {
        pinnedFiles: ["DIRECTIVE.md"],
        pinnedText: ["Check journal before compacting."],
        skills: ["delegate"],
        tools: ["journal"],
        preCompactionPins: ["DIRECTIVE.md", "skill:delegate", "Check journal before compacting."],
      },
    });
    expect(
      readSessionHandOver({
        pinnedFiles: ["DIRECTIVE.md"],
        tools: ["journal"],
        preCompactionPins: ["journal"],
      }),
    ).toMatchObject({
      ok: false,
      message: expect.stringContaining("must match one of pinnedFiles, pinnedText or skills"),
    });
    expect(
      readSessionHandOver({
        pinnedFiles: ["DIRECTIVE.md"],
        preCompactionPins: "DIRECTIVE.md",
      }),
    ).toMatchObject({ ok: false, message: expect.stringContaining("preCompactionPins must be an array") });
  });

  it("validates postCompactionPins against pinnedFiles, pinnedText and skills, and refuses non-arrays or tools", () => {
    expect(
      readSessionHandOver({
        pinnedFiles: ["DIRECTIVE.md"],
        pinnedText: ["Check note after compacting."],
        skills: ["delegate"],
        tools: ["journal"],
        preCompactionPins: ["DIRECTIVE.md"],
        postCompactionPins: ["DIRECTIVE.md", "skill:delegate", "Check note after compacting."],
      }),
    ).toEqual({
      ok: true,
      value: {
        pinnedFiles: ["DIRECTIVE.md"],
        pinnedText: ["Check note after compacting."],
        skills: ["delegate"],
        tools: ["journal"],
        preCompactionPins: ["DIRECTIVE.md"],
        postCompactionPins: ["DIRECTIVE.md", "skill:delegate", "Check note after compacting."],
      },
    });
    expect(
      readSessionHandOver({
        pinnedFiles: ["DIRECTIVE.md"],
        tools: ["journal"],
        postCompactionPins: ["journal"],
      }),
    ).toMatchObject({
      ok: false,
      message: expect.stringContaining("postCompactionPins"),
    });
    expect(
      readSessionHandOver({
        pinnedFiles: ["DIRECTIVE.md"],
        postCompactionPins: "DIRECTIVE.md",
      }),
    ).toMatchObject({ ok: false, message: expect.stringContaining("postCompactionPins must be an array") });
  });
});

describe("checkPinnedFiles: a file that cannot be read is refused visibly", () => {
  const check = (pins: string[]) => checkPinnedFiles({ cfg, sessionKey, pins });

  it("passes when every file reads from the session's workspace", async () => {
    expect(await check(["DIRECTIVE.md"])).toMatchObject({ ok: true, bytes: new Map([["DIRECTIVE.md", 9]]) });
  });

  it.each([
    ["missing", "NOPE.md", "is not in the session's workspace or its project's workspace"],
    [
      "a link",
      "LINK.md",
      "cannot be pinned: it must be a regular file inside the session's workspace or its project's workspace, not a link, and not a protected file",
    ],
    ["past the process bound", "BIG.md", `is larger than ${MAX_PIN_BYTES} bytes, more than a pin can hold`],
  ])("refuses a file that is %s, naming it", async (_case, pin, words) => {
    const checked = await check(["DIRECTIVE.md", pin]);
    expect(checked).toEqual({ ok: false, message: `${JSON.stringify(pin)} ${words}.` });
  });

  it("refuses files for a session that runs in a sandbox", async () => {
    rootMock.mockReturnValue({ ok: false, reason: "sandboxed" });
    expect(await check(["DIRECTIVE.md"])).toEqual({
      ok: false,
      message: "Files cannot be pinned to a session that runs in a sandbox.",
    });
  });

  it("refuses files for a session with no workspace", async () => {
    rootMock.mockReturnValue({ ok: false, reason: "no-workspace" });
    expect(await check(["DIRECTIVE.md"])).toMatchObject({ ok: false });
  });

  // Operator, 2026-11-10: no refusal on size; past 64 KB together is a warning.
  it("passes files that each fit, however large they are together", async () => {
    expect(await check(["HALF-A.md", "HALF-B.md"])).toMatchObject({ ok: true });
  });

  it("reads a file from the session's project's workspace when its own has none", async () => {
    const project = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "session-hand-over-project-")));
    try {
      await fs.writeFile(join(project, "ARC.md"), "The arc.\n");
      rootMock.mockReturnValue({ ok: true, root: workspace, also: [project] });

      expect(await check(["DIRECTIVE.md", "ARC.md"])).toMatchObject({
        ok: true,
        bytes: new Map([
          ["DIRECTIVE.md", 9],
          ["ARC.md", 9],
        ]),
      });
      expect(await check(["NOPE.md"])).toEqual({
        ok: false,
        message: `"NOPE.md" is not in the session's workspace or its project's workspace.`,
      });
    } finally {
      await fs.rm(project, { recursive: true, force: true });
    }
  });

  it("resolves the root with the entry's inherited workspace", async () => {
    await checkPinnedFiles({ cfg, sessionKey, pins: ["DIRECTIVE.md"], spawnedWorkspaceDir: "/inherited" });
    expect(rootMock).toHaveBeenCalledWith(expect.objectContaining({ sessionKey, spawnedWorkspaceDir: "/inherited" }));
  });
});
