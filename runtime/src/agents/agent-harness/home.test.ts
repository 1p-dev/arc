import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { playerOneWorkspaceDir, resolvePlayerOneWorkspacesDir } from "../../canon/paths.js";
import { __testing } from "../../workspaces/pinned-fs.js";
import {
  pinHarnessHomeSync,
  readHarnessHomeFileSync,
  removeHarnessHomeFileIfUnchangedSync,
  replaceHarnessHomeFileSync,
} from "./home-files.js";
import { DEFAULT_HARNESS_INSTRUCTIONS, seedHarnessHome } from "./home.js";

/**
 * A harness agent's home is written once, when the agent is made, and only
 * inside the workspaces folder: the folder is agent-writable, so a home or a
 * file swapped for a link must not carry the write anywhere else, and a file
 * somebody already has is never written over.
 */

let scratch = "";
let savedHome: string | undefined;

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "harness-home-"));
  savedHome = process.env.PLAYER_ONE_HOME;
  process.env.PLAYER_ONE_HOME = path.join(scratch, "home");
});

afterEach(() => {
  __testing.setPinByRealPath(false);
  if (savedHome === undefined) {
    delete process.env.PLAYER_ONE_HOME;
  } else {
    process.env.PLAYER_ONE_HOME = savedHome;
  }
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe("seeding a harness agent's home", () => {
  it("writes AGENTS.md, and ROLE.md only when there is a role", async () => {
    const home = playerOneWorkspaceDir("robin");
    expect(await seedHarnessHome({ home, instructions: DEFAULT_HARNESS_INSTRUCTIONS })).toEqual({
      written: ["AGENTS.md"],
    });
    // Frank, 21 Nov 2026: the one line, and nothing else.
    expect(fs.readFileSync(path.join(home, "AGENTS.md"), "utf8")).toBe(
      "You're working in Arc, which is in control of the orchestration above you.\n",
    );
    expect(fs.existsSync(path.join(home, "ROLE.md"))).toBe(false);

    const kit = playerOneWorkspaceDir("kit");
    await seedHarnessHome({ home: kit, instructions: "# Kit\n", role: "Reviews pull requests.\n" });
    expect(fs.readFileSync(path.join(kit, "ROLE.md"), "utf8")).toBe("Reviews pull requests.\n");
  });

  it("keeps a file that is already there, so an emptied AGENTS.md stays empty", async () => {
    const home = playerOneWorkspaceDir("robin");
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(path.join(home, "AGENTS.md"), "");
    expect(await seedHarnessHome({ home, instructions: "# Robin\n", role: "Role\n" })).toEqual({
      written: ["ROLE.md"],
    });
    expect(fs.readFileSync(path.join(home, "AGENTS.md"), "utf8")).toBe("");
  });

  it("never follows a link left where AGENTS.md would go", async () => {
    const home = playerOneWorkspaceDir("robin");
    fs.mkdirSync(home, { recursive: true });
    const outside = path.join(scratch, "outside.md");
    fs.symlinkSync(outside, path.join(home, "AGENTS.md"));
    expect(await seedHarnessHome({ home, instructions: "# Robin\n" })).toEqual({ written: [] });
    expect(fs.existsSync(outside)).toBe(false);
  });

  it.each([false, true])(
    "refuses a home swapped for a link out of the workspaces folder (held by its real path: %s)",
    async (byRealPath) => {
      __testing.setPinByRealPath(byRealPath);
      fs.mkdirSync(resolvePlayerOneWorkspacesDir(), { recursive: true });
      const elsewhere = path.join(scratch, "elsewhere");
      fs.mkdirSync(elsewhere);
      fs.symlinkSync(elsewhere, playerOneWorkspaceDir("robin"));
      await expect(
        seedHarnessHome({ home: playerOneWorkspaceDir("robin"), instructions: "# Robin\n" }),
      ).rejects.toThrow(/invalid_workspace_path/);
      expect(fs.readdirSync(elsewhere)).toEqual([]);
    },
  );

  it.each([
    ["outside the workspaces folder", () => path.join(scratch, "robin")],
    ["the workspaces folder itself", () => resolvePlayerOneWorkspacesDir()],
    ["a folder below another agent's home", () => path.join(playerOneWorkspaceDir("kit"), "robin")],
    ["a traversal back out", () => `${playerOneWorkspaceDir("kit")}/../../robin`],
  ])("refuses a home %s", async (_what, home) => {
    await expect(seedHarnessHome({ home: home(), instructions: "# Robin\n" })).rejects.toThrow(/folder of its own/);
  });
});

// Security review of lane H, L5 and L6.
describe("changing a file in a held home", () => {
  it("is not stopped by a file planted at a name a step once used, and leaves nothing beside it", async () => {
    const home = playerOneWorkspaceDir("robin");
    await seedHarnessHome({ home, instructions: "old\n" });
    fs.writeFileSync(path.join(home, `.AGENTS.md.${process.pid}.tmp`), "planted");
    const pinned = pinHarnessHomeSync(home);
    try {
      replaceHarnessHomeFileSync(pinned!, "AGENTS.md", "new\n");
      fs.writeFileSync(path.join(home, "SENTRY.md"), "seeded\n");
      expect(removeHarnessHomeFileIfUnchangedSync(pinned!, "SENTRY.md", "seeded\n")).toBe(true);
      expect(removeHarnessHomeFileIfUnchangedSync(pinned!, "AGENTS.md", "something else\n")).toBe(false);
    } finally {
      pinned?.close();
    }
    expect(fs.readFileSync(path.join(home, "AGENTS.md"), "utf8")).toBe("new\n");
    expect(fs.readdirSync(home).toSorted()).toEqual([`.AGENTS.md.${process.pid}.tmp`, "AGENTS.md"].toSorted());
  });

  it("refuses a home that is a link, even to another agent's folder in the workspaces folder", async () => {
    const scout = playerOneWorkspaceDir("scout");
    fs.mkdirSync(scout, { recursive: true });
    fs.mkdirSync(path.dirname(scout), { recursive: true });
    fs.symlinkSync(scout, playerOneWorkspaceDir("robin"));
    expect(() => pinHarnessHomeSync(playerOneWorkspaceDir("robin"))).toThrow();
    await expect(seedHarnessHome({ home: playerOneWorkspaceDir("robin"), instructions: "x\n" })).rejects.toThrow();
    expect(fs.existsSync(path.join(scout, "AGENTS.md"))).toBe(false);
  });

  // Security review of lane H item 6, L3: the boot steps compare a home file with a text of known length, so a
  // larger file is not that text and is never read whole.
  it("reads a home file no larger than the text it is compared with, and nothing of a larger one", () => {
    const home = playerOneWorkspaceDir("robin");
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(path.join(home, "SENTRY.md"), "seeded\n");
    fs.writeFileSync(path.join(home, "AGENTS.md"), "x".repeat(1024 * 1024));
    const pinned = pinHarnessHomeSync(home);
    try {
      expect(readHarnessHomeFileSync(pinned!, "SENTRY.md", 7)?.toString("utf8")).toBe("seeded\n");
      expect(readHarnessHomeFileSync(pinned!, "AGENTS.md", 7)).toBeUndefined();
      expect(removeHarnessHomeFileIfUnchangedSync(pinned!, "AGENTS.md", "seeded\n")).toBe(false);
    } finally {
      pinned?.close();
    }
    expect(fs.statSync(path.join(home, "AGENTS.md")).size).toBe(1024 * 1024);
  });
});
