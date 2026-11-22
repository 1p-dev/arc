import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Security re-read of lane H (22 Nov 2026): the hand-over's held read of a home
 * file checked its size against the 64 KB cap, then read the descriptor to its
 * end, so a file that grew in between was read past the cap. It now reads no
 * further than the size it checked. The file grows here between the open (where
 * the size is taken) and the read, as a harness writing it at that moment would.
 */

const growth = vi.hoisted(() => ({ by: "" }));
vi.mock("../../workspaces/pinned-fs.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../workspaces/pinned-fs.js")>();
  return {
    ...actual,
    openContainedFileSync: (...args: Parameters<typeof actual.openContainedFileSync>) => {
      const held = actual.openContainedFileSync(...args);
      if (growth.by) {
        fs.appendFileSync(`/proc/self/fd/${held.fd}`, growth.by);
      }
      return held;
    },
  };
});

const { playerOneWorkspaceDir } = await import("../../canon/paths.js");
const { readHarnessHomeHeldSync } = await import("./home-files.js");

let scratch = "";
let savedHome: string | undefined;

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "harness-home-growing-"));
  savedHome = process.env.PLAYER_ONE_HOME;
  process.env.PLAYER_ONE_HOME = path.join(scratch, "home");
  growth.by = "";
});

afterEach(() => {
  growth.by = "";
  if (savedHome === undefined) {
    delete process.env.PLAYER_ONE_HOME;
  } else {
    process.env.PLAYER_ONE_HOME = savedHome;
  }
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe.runIf(process.platform === "linux")("a home file that grows while it is read", () => {
  it("is read only as far as the size checked against the cap", () => {
    const home = playerOneWorkspaceDir("robin");
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(path.join(home, "ROLE.md"), "Review every pull request.\n");
    growth.by = "x".repeat(200 * 1024);

    const read = readHarnessHomeHeldSync(home, "ROLE.md", 64 * 1024);

    expect(read).toEqual({ kind: "text", text: "Review every pull request.\n" });
    // The file did grow past the cap: only the read stopped short of it.
    expect(fs.statSync(path.join(home, "ROLE.md")).size).toBeGreaterThan(64 * 1024);
  });
});
