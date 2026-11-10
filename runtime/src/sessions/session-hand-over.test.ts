import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";

const rootMock = vi.hoisted(() => vi.fn());
vi.mock("./pinned-files-root.js", () => ({ resolvePinnedFilesRoot: rootMock }));

const { checkPinnedFilesAtCreation, isEmptyHandOver, readSessionHandOver } = await import("./session-hand-over.js");
const { MAX_PINNED_TOTAL_BYTES } = await import("./pinned-files.js");

const cfg = {} as PlayerOneConfig;
const sessionKey = "agent:worker:subagent:new";
let workspace: string;

beforeAll(async () => {
  workspace = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "session-hand-over-")));
  await fs.writeFile(join(workspace, "DIRECTIVE.md"), "Own job.\n");
  await fs.writeFile(join(workspace, "BIG.md"), "x".repeat(64 * 1024));
  await fs.writeFile(join(workspace, "HALF-A.md"), "a".repeat(20 * 1024));
  await fs.writeFile(join(workspace, "HALF-B.md"), "b".repeat(20 * 1024));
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
  it("both absent is an empty hand-over", () => {
    const read = readSessionHandOver({});
    expect(read).toEqual({ ok: true, value: {} });
    expect(read.ok && isEmptyHandOver(read.value)).toBe(true);
  });

  it("keeps validated pins and skills", () => {
    expect(readSessionHandOver({ pinnedFiles: ["DIRECTIVE.md"], skills: ["delegate", "delegate"] })).toEqual({
      ok: true,
      value: { pinnedFiles: ["DIRECTIVE.md"], skills: ["delegate"] },
    });
  });

  it("names the creating tool's own field when a skill is refused", () => {
    expect(readSessionHandOver({ skills: "delegate" })).toEqual({
      ok: false,
      message: "skills must be an array of skill names",
    });
  });
});

describe("checkPinnedFilesAtCreation: a pin that cannot be read fails the start visibly", () => {
  const check = (pins: string[]) => checkPinnedFilesAtCreation({ cfg, sessionKey, pins });

  it("passes when every pin reads from the new session's workspace", async () => {
    expect(await check(["DIRECTIVE.md"])).toEqual({ ok: true });
  });

  it.each([
    ["missing", "NOPE.md", "is not in the session's workspace"],
    [
      "a link",
      "LINK.md",
      "cannot be pinned: it must be a regular file inside the session's workspace, not a link, and not a protected file",
    ],
    ["too large", "BIG.md", "is too large to pin"],
  ])("refuses a file that is %s, naming it", async (_case, pin, words) => {
    const checked = await check(["DIRECTIVE.md", pin]);
    expect(checked.ok).toBe(false);
    expect(!checked.ok && checked.message).toBe(
      `pinnedFiles: ${JSON.stringify(pin)} ${words}. No session was created.`,
    );
  });

  it("refuses pins for a session that runs in a sandbox", async () => {
    rootMock.mockReturnValue({ ok: false, reason: "sandboxed" });
    expect(await check(["DIRECTIVE.md"])).toEqual({
      ok: false,
      message: "pinnedFiles cannot be used for a session that runs in a sandbox.",
    });
  });

  it("refuses pins for a session with no workspace", async () => {
    rootMock.mockReturnValue({ ok: false, reason: "no-workspace" });
    expect(await check(["DIRECTIVE.md"])).toMatchObject({ ok: false });
  });

  // Review finding 5: the files together are capped, refused at creation.
  it("refuses pins that each fit but together pass the total, naming the one that does not fit", async () => {
    const checked = await check(["HALF-A.md", "HALF-B.md"]);
    expect(checked).toEqual({
      ok: false,
      message: `pinnedFiles: "HALF-B.md" would take the pinned files past ${MAX_PINNED_TOTAL_BYTES} bytes together. No session was created.`,
    });
  });
});

// Arc lane D: `teammate` pin replaces a live session's list through the same
// check, in the workspace delivery reads, and says what it left undone.
describe("checkPinnedFilesAtCreation for a pin on a live session", () => {
  it("resolves the root with the entry's inherited workspace", async () => {
    await checkPinnedFilesAtCreation({ cfg, sessionKey, pins: ["DIRECTIVE.md"], spawnedWorkspaceDir: "/inherited" });
    expect(rootMock).toHaveBeenCalledWith(expect.objectContaining({ sessionKey, spawnedWorkspaceDir: "/inherited" }));
  });

  it("a refusal says nothing was pinned, not that no session was created", async () => {
    const checked = await checkPinnedFilesAtCreation({ cfg, sessionKey, pins: ["NOPE.md"], act: "pin" });
    expect(checked).toEqual({
      ok: false,
      message: `pinnedFiles: "NOPE.md" is not in the session's workspace. Nothing was pinned: the session keeps the files it had.`,
    });
  });
});
