import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { HarnessAgentHomeFolder } from "./agent-home-folders.js";
import { harnessAgentHomes, removeAgentHomes, removeHarnessAgentHomes } from "./agent-homes.js";

// An agent's own harness home is deleted with the agent through the held walk, so a new agent of the id is handed
// nothing of it. The harness runs as the gateway's user and can write the home while it is deleted, so every case below
// attacks the walk: links in place of the home, of a folder in it and of a folder above it, a child swapped for a link
// mid-walk, a writer still at work, and homes of other agents beside it.

let root = "";
let state = "";
let outside = "";

const harnessRoot = () => path.join(state, "copilot", "arc-endpoint");
const folderFor = (agentId: string): readonly HarnessAgentHomeFolder[] => [{ harness: "copilot", folder: agentId }];
const homeOf = (agentId: string) => path.join(harnessRoot(), agentId);

/** A per-agent home as a harness session leaves it: its memory, settings and a saved session. */
function seedHome(agentId: string): string {
  const home = homeOf(agentId);
  fs.mkdirSync(path.join(home, ".state", "tmp", "chats"), { recursive: true });
  fs.writeFileSync(path.join(home, "arc-settings.json"), "{}");
  fs.writeFileSync(path.join(home, ".state", "MEMORY.md"), `- ${agentId}'s memory\n`);
  fs.writeFileSync(path.join(home, ".state", "tmp", "chats", "session-1.json"), "{}");
  return home;
}

/** A file outside the state dir that no removal may reach. */
function sentinel(): string {
  const file = path.join(outside, "precious.txt");
  fs.writeFileSync(file, "keep me");
  return file;
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "harness-agent-homes-"));
  state = path.join(root, "state");
  outside = path.join(root, "outside");
  fs.mkdirSync(state, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("an agent's own harness homes", () => {
  it("has no built-in per-agent homes after Gemini CLI's removal", () => {
    expect(harnessAgentHomes("ada", state)).toEqual([]);
  });

  it("are deleted with everything in them, and nobody else's home, the root or another harness's folder is touched", async () => {
    seedHome("ada");
    const bob = seedHome("bob");
    const lookalike = seedHome("ada-2");
    fs.mkdirSync(path.join(state, "codex", "arc-endpoint"), { recursive: true });
    fs.writeFileSync(path.join(state, "codex", "arc-endpoint", "config.toml"), "");

    expect(await removeHarnessAgentHomes("ada", state, folderFor("ada"))).toBe("removed copilot");

    expect(fs.existsSync(homeOf("ada"))).toBe(false);
    expect(fs.existsSync(path.join(bob, ".state", "MEMORY.md"))).toBe(true);
    expect(fs.existsSync(path.join(lookalike, ".state", "MEMORY.md"))).toBe(true);
    expect(fs.existsSync(path.join(state, "codex", "arc-endpoint", "config.toml"))).toBe(true);
    expect(fs.statSync(harnessRoot()).isDirectory()).toBe(true);
    // Nothing there is not an error.
    expect(await removeHarnessAgentHomes("ada", state, folderFor("ada"))).toBe("no entry");
    expect(await removeHarnessAgentHomes("never-made", path.join(root, "no-state-yet"), folderFor("never-made"))).toBe(
      "no entry",
    );
  });

  it("removes a link put in the place of the home as a link, never what it points to", async () => {
    const precious = sentinel();
    fs.mkdirSync(harnessRoot(), { recursive: true });
    fs.symlinkSync(outside, homeOf("ada"));

    await removeHarnessAgentHomes("ada", state, folderFor("ada"));

    expect(fs.existsSync(homeOf("ada"))).toBe(false);
    expect(fs.readFileSync(precious, "utf8")).toBe("keep me");
  });

  it("removes a link inside the home as a link: a folder of it pointed out, and a hard link loses one name", async () => {
    const precious = sentinel();
    const home = seedHome("ada");
    fs.symlinkSync(outside, path.join(home, ".state", "extensions"));
    fs.linkSync(precious, path.join(home, "hard-link.txt"));

    expect(await removeHarnessAgentHomes("ada", state, folderFor("ada"))).toBe("removed copilot");

    expect(fs.existsSync(home)).toBe(false);
    expect(fs.readFileSync(precious, "utf8")).toBe("keep me");
  });

  it("refuses when a folder above the home is a link out of the state dir, and leaves what it points to", async () => {
    const precious = sentinel();
    fs.mkdirSync(path.join(outside, "arc-endpoint", "ada"), { recursive: true });
    fs.writeFileSync(path.join(outside, "arc-endpoint", "ada", "theirs.txt"), "theirs");
    fs.symlinkSync(outside, path.join(state, "copilot"));

    await expect(removeHarnessAgentHomes("ada", state, folderFor("ada"))).rejects.toThrow(/not removed: copilot/u);

    expect(fs.readFileSync(precious, "utf8")).toBe("keep me");
    expect(fs.readFileSync(path.join(outside, "arc-endpoint", "ada", "theirs.txt"), "utf8")).toBe("theirs");
  });

  // Review of ha-t2: proving the home's folder is inside the state dir is not enough. Arc's root of homes
  // swapped for a link to another folder of the state dir (the agents' own folders) stays inside it, and the delete
  // would have removed the agent's folder there instead of its home.
  it("refuses when Arc's root of homes is a link to another folder inside the state dir, and leaves that folder", async () => {
    const agents = path.join(state, "agents");
    fs.mkdirSync(path.join(agents, "ada", "sessions"), { recursive: true });
    fs.writeFileSync(path.join(agents, "ada", "sessions", "sessions.json"), "{}");
    fs.mkdirSync(path.join(state, "copilot"), { recursive: true });
    fs.symlinkSync(agents, harnessRoot());

    await expect(removeHarnessAgentHomes("ada", state, folderFor("ada"))).rejects.toThrow(/not removed: copilot/u);

    expect(fs.readFileSync(path.join(agents, "ada", "sessions", "sessions.json"), "utf8")).toBe("{}");
  });

  it("never follows a folder of the home swapped for a link while the walk is in it", async () => {
    const precious = sentinel();
    for (let round = 0; round < 40; round += 1) {
      const home = seedHome("ada");
      const child = path.join(home, ".state", "tmp");
      for (let i = 0; i < 20; i += 1) {
        fs.writeFileSync(path.join(child, `file-${i}.json`), "{}");
      }
      let swapping = true;
      const swapper = (async () => {
        while (swapping) {
          try {
            await fsp.rename(child, `${child}.moved`);
            await fsp.symlink(outside, child);
          } catch {
            // The walk got there first; try again while it runs.
          }
          await new Promise((resolve) => setImmediate(resolve));
        }
      })();
      // Removed, or refused because the tree changed under it: both are fine, following the link is not.
      await removeHarnessAgentHomes("ada", state, folderFor("ada")).catch((error: Error) => {
        expect(error.message).toMatch(/not removed: copilot/u);
      });
      swapping = false;
      await swapper;
      expect(fs.readFileSync(precious, "utf8"), `round ${round}`).toBe("keep me");
      fs.rmSync(path.join(harnessRoot(), "ada"), { recursive: true, force: true });
      fs.rmSync(`${child}.moved`, { recursive: true, force: true });
    }
  });

  it("with a session still writing into it, never reaches outside, and says so when the home could not go", async () => {
    const precious = sentinel();
    const home = seedHome("ada");
    let writing = true;
    const writer = (async () => {
      let n = 0;
      while (writing) {
        await fsp
          .mkdir(path.join(home, ".state", "tmp", `chat-${n}`), { recursive: true })
          .then(() => fsp.writeFile(path.join(home, ".state", "tmp", `chat-${n}`, "log.json"), "{}"))
          .catch(() => undefined);
        n += 1;
        await new Promise((resolve) => setImmediate(resolve));
      }
    })();
    const outcome = await removeHarnessAgentHomes("ada", state, folderFor("ada")).then(
      (note) => ({ ok: true as const, note }),
      (error: Error) => ({ ok: false as const, note: error.message }),
    );
    writing = false;
    await writer;
    expect(outcome.ok ? outcome.note : outcome.note).toMatch(/removed copilot|not removed: copilot/u);
    expect(fs.readFileSync(precious, "utf8")).toBe("keep me");
    // Once the writer has stopped, as the delete's own first step stops the agent's sessions, it goes.
    await removeHarnessAgentHomes("ada", state, folderFor("ada"));
    expect(fs.existsSync(home)).toBe(false);
  });
});

describe("an agent's own harness homes, here and on its paired computer", () => {
  const computer = { name: "runner-host", nodeId: "node-7" };

  it("go here, and on the computer its row names, through Arc's harness backend", async () => {
    seedHome("ada");
    const asked: unknown[] = [];
    const note = await removeAgentHomes("ada", {
      removeLocal: (id) => removeHarnessAgentHomes(id, state, folderFor(id)),
      computerOf: () => computer,
      foldersOf: folderFor,
      removeOnComputer: async (id, where) => {
        asked.push([id, where]);
        return ["copilot"];
      },
    });
    expect(note).toBe("removed copilot; removed copilot on runner-host");
    expect(asked).toEqual([["ada", computer]]);
    expect(fs.existsSync(homeOf("ada"))).toBe(false);
  });

  it("ask nothing of a computer for an agent that runs on this installation", async () => {
    let asked = false;
    expect(
      await removeAgentHomes("ada", {
        removeLocal: (id) => removeHarnessAgentHomes(id, state, folderFor(id)),
        computerOf: () => undefined,
        foldersOf: folderFor,
        removeOnComputer: async () => {
          asked = true;
          return [];
        },
      }),
    ).toBe("no entry");
    expect(asked).toBe(false);
  });

  it("say what is left on a computer that is not connected, or that no backend reaches, after removing what is here", async () => {
    seedHome("ada");
    await expect(
      removeAgentHomes("ada", {
        removeLocal: (id) => removeHarnessAgentHomes(id, state, folderFor(id)),
        computerOf: () => computer,
        foldersOf: folderFor,
        removeOnComputer: async () => {
          throw new Error("runner-host is not connected");
        },
      }),
    ).rejects.toThrow("left on runner-host: runner-host is not connected; removed copilot");
    expect(fs.existsSync(homeOf("ada"))).toBe(false);
    await expect(
      removeAgentHomes("ada", {
        removeLocal: async () => "no entry",
        computerOf: () => computer,
        foldersOf: folderFor,
      }),
    ).rejects.toThrow(/left on runner-host: this installation's harness backend reaches no paired computer/u);
  });
});
