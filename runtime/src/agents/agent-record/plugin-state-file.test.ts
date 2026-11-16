/**
 * plugin-state.json has one reader and writer. What it has to hold, each of
 * them something the five private read-modify-writes it replaced did not:
 * writers of different sections that overlap all land, a file that cannot be
 * parsed is never written over, a write that fails leaves the file it found,
 * and a writer in another process is waited for.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const logged = vi.hoisted(() => ({ warn: vi.fn() }));

vi.mock("../../logging/subsystem.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createSubsystemLogger: (subsystem: string) => ({
    subsystem,
    isEnabled: () => true,
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: logged.warn,
    error: vi.fn(),
    fatal: vi.fn(),
    raw: vi.fn(),
    child: vi.fn(),
  }),
}));

import { acquireFileLock } from "../../infra/file-lock.js";
import { persistPreloadSkills } from "../registry/preload-skills.js";
import { getAgentTitle, loadAgentTitleCache, setAgentTitle } from "../registry/title.js";
import { getAgentOwner, loadAgentOwnershipCache, setAgentOwner } from "../sandbox/ownership.js";
import { getAgentToolConfig, loadToolConfigCache, setAgentToolConfig } from "../tools/registry/agent-tool-config.js";
import {
  PLUGIN_STATE_BASENAME,
  PLUGIN_STATE_UNREADABLE_EVENT,
  PluginStateUnreadableError,
  pluginStateFilePath,
  readPluginStateFile,
  readPluginStateFileSync,
  updatePluginStateFile,
  updatePluginStateFileSync,
} from "./plugin-state-file.js";

let stateDir = "";
let savedStateDir: string | undefined;

function onDisk(): Record<string, Record<string, unknown>> {
  return JSON.parse(fs.readFileSync(path.join(stateDir, PLUGIN_STATE_BASENAME), "utf8"));
}

function seed(text: string): void {
  fs.writeFileSync(path.join(stateDir, PLUGIN_STATE_BASENAME), text);
}

/** Every file beside the state file that a write could leave behind. */
function leftovers(): string[] {
  return fs.readdirSync(stateDir).filter((name) => name !== PLUGIN_STATE_BASENAME);
}

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "plugin-state-file-"));
  savedStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  logged.warn.mockClear();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  // A readable (absent) file, so the once-only latch starts open in each case.
  readPluginStateFileSync();
});

afterEach(() => {
  vi.restoreAllMocks();
  if (savedStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = savedStateDir;
  }
  fs.rmSync(stateDir, { recursive: true, force: true });
});

describe("writers of plugin-state.json that overlap", () => {
  it("all land: twenty writes to four sections for five agents, started together", async () => {
    loadToolConfigCache();
    const agents = ["ada", "bay", "cy", "dee", "eve"];

    await Promise.all(
      agents.flatMap((agentId) => [
        setAgentToolConfig(agentId, { group: "worker", deny: [`deny-${agentId}`] }),
        setAgentOwner(agentId, "main"),
        setAgentTitle(agentId, `Title ${agentId}`),
        persistPreloadSkills(agentId, [`skill-${agentId}`]),
      ]),
    );

    const stored = onDisk();
    for (const agentId of agents) {
      expect(stored.toolConfig?.[agentId]).toMatchObject({ group: "worker", deny: [`deny-${agentId}`] });
      expect(stored.ownerAgent?.[agentId]).toBe("main");
      expect(stored.agentTitle?.[agentId]).toBe(`Title ${agentId}`);
      expect(stored.preloadSkills?.[agentId]).toEqual([`skill-${agentId}`]);
    }
    expect(leftovers()).toEqual([]);
  });

  it("lose nothing when one of them is the synchronous form", async () => {
    const first = updatePluginStateFile((state) => {
      state.first = true;
    });
    updatePluginStateFileSync((state) => {
      state.second = true;
    });
    const third = updatePluginStateFile((state) => {
      state.third = true;
    });
    await Promise.all([first, third]);

    expect(onDisk()).toEqual({ first: true, second: true, third: true });
  });

  it("wait for a holder of the file's lock, which is what another process's writer is", async () => {
    seed(`${JSON.stringify({ ownerAgent: { bay: "main" } })}\n`);
    const held = await acquireFileLock(pluginStateFilePath(), {
      retries: { retries: 0, factor: 1, minTimeout: 1, maxTimeout: 1 },
      stale: 30_000,
    });
    let landed = false;
    const update = setAgentOwner("cy", "main").then(() => {
      landed = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(landed).toBe(false);
    expect(onDisk()).toEqual({ ownerAgent: { bay: "main" } });

    await held.release();
    await update;
    expect(onDisk()).toEqual({ ownerAgent: { bay: "main", cy: "main" } });
  });

  it("land in the order they were asked, after another process's writer has finished, and its entry stays with theirs", async () => {
    // Two rules in one case, because each alone leaves the other untested.
    // THE FILE LOCK: another process holds it across its own read and write.
    // A writer here that did not wait would write inside that window, and the
    // other process's write, made from what it read before, would undo it.
    // THE QUEUE: the writers in this process line up behind the first, which
    // alone waits for the lock. Without it each of them retries the lock by
    // itself on a randomized delay, and they land in whatever order those
    // delays fall: the last value asked for is then not the one stored. Six
    // writers, so that order is right by chance once in 720.
    seed(`${JSON.stringify({ ownerAgent: { bay: "main" } })}\n`);
    const held = await acquireFileLock(pluginStateFilePath(), {
      retries: { retries: 0, factor: 1, minTimeout: 1, maxTimeout: 1 },
      stale: 30_000,
    });
    const readByTheOtherProcess = onDisk();
    const asked = ["one", "two", "three", "four", "five", "six"];
    const landed: string[] = [];
    const writers = asked.map((title) =>
      updatePluginStateFile((state) => {
        landed.push(title);
        state.agentTitle = { cy: title };
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 80));
    // None of them wrote inside the other process's window.
    expect(landed).toEqual([]);
    expect(onDisk()).toEqual({ ownerAgent: { bay: "main" } });

    seed(`${JSON.stringify({ ...readByTheOtherProcess, agentUsage: { dee: { count: 1 } } })}\n`);
    await held.release();
    await Promise.all(writers);

    expect(landed).toEqual(asked);
    expect(onDisk()).toEqual({
      ownerAgent: { bay: "main" },
      agentUsage: { dee: { count: 1 } },
      agentTitle: { cy: "six" },
    });
    expect(leftovers()).toEqual([]);
  });
});

describe("a plugin-state.json that cannot be parsed", () => {
  const broken = '{"toolConfig":{"ada":{"group":"worker","alsoAllow":[],"deny":["exec"]}},"ownerAgent":{"bay":"ma';

  it("is never written over: every writer is refused and the bytes stay", async () => {
    seed(broken);

    await expect(setAgentOwner("cy", "main")).rejects.toBeInstanceOf(PluginStateUnreadableError);
    await expect(setAgentTitle("cy", "Coder")).rejects.toBeInstanceOf(PluginStateUnreadableError);
    await expect(persistPreloadSkills("cy", [])).rejects.toBeInstanceOf(PluginStateUnreadableError);
    await expect(setAgentToolConfig("cy", { group: "worker" })).rejects.toBeInstanceOf(PluginStateUnreadableError);
    expect(() => updatePluginStateFileSync((state) => void (state.x = 1))).toThrow(PluginStateUnreadableError);
    // The version migration is a writer too, and it used to stamp an empty map.
    loadToolConfigCache();

    expect(fs.readFileSync(path.join(stateDir, PLUGIN_STATE_BASENAME), "utf8")).toBe(broken);
    expect(leftovers()).toEqual([]);
  });

  it("is said once, by name, however many writers and readers meet it, and again after it has read", async () => {
    seed(broken);
    await expect(setAgentOwner("cy", "main")).rejects.toThrow(/cannot be parsed/);
    await expect(setAgentOwner("dee", "main")).rejects.toThrow(/cannot be parsed/);
    expect(await readPluginStateFile()).toEqual({});
    expect(readPluginStateFileSync()).toEqual({});

    expect(logged.warn).toHaveBeenCalledTimes(1);
    expect(logged.warn.mock.calls[0]?.[0]).toContain(`evt=${PLUGIN_STATE_UNREADABLE_EVENT}`);

    seed("{}\n");
    await setAgentOwner("cy", "main");
    seed(broken);
    expect(readPluginStateFileSync()).toEqual({});
    expect(logged.warn).toHaveBeenCalledTimes(2);
  });

  it("leaves the sections answering from what they loaded", async () => {
    seed(`${JSON.stringify({ ownerAgent: { bay: "main" }, agentTitle: { bay: "Coder" } })}\n`);
    loadAgentOwnershipCache();
    loadAgentTitleCache();
    seed(broken);

    await expect(setAgentOwner("cy", "main")).rejects.toBeInstanceOf(PluginStateUnreadableError);
    await expect(setAgentTitle("bay", "Writer")).rejects.toBeInstanceOf(PluginStateUnreadableError);

    expect(getAgentOwner("bay")).toBe("main");
    expect(getAgentOwner("cy")).toBeNull();
    expect(getAgentTitle("bay")).toBe("Coder");
  });

  it.each([
    ["an array", "[1,2]"],
    ["a string", '"toolConfig"'],
    ["null", "null"],
  ])("includes %s: valid JSON that is not the document", async (_name, text) => {
    seed(text);
    await expect(setAgentOwner("cy", "main")).rejects.toBeInstanceOf(PluginStateUnreadableError);
    expect(fs.readFileSync(path.join(stateDir, PLUGIN_STATE_BASENAME), "utf8")).toBe(text);
  });

  it("does not include an empty file, which holds nothing to lose", async () => {
    seed("");
    await setAgentOwner("cy", "main");
    expect(onDisk()).toEqual({ ownerAgent: { cy: "main" } });
    expect(logged.warn).not.toHaveBeenCalled();
  });
});

describe("a write of plugin-state.json", () => {
  it("that fails at the rename leaves the file it found and no temp file", async () => {
    const before = `${JSON.stringify({ ownerAgent: { bay: "main" } }, null, 2)}\n`;
    seed(before);
    const rename = vi.spyOn(fs, "renameSync").mockImplementationOnce(() => {
      throw Object.assign(new Error("injected rename failure"), { code: "EIO" });
    });

    await expect(setAgentOwner("cy", "main")).rejects.toThrow(/injected rename failure/);

    expect(rename).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(path.join(stateDir, PLUGIN_STATE_BASENAME), "utf8")).toBe(before);
    expect(leftovers()).toEqual([]);
    // The queue and the lock were released: the next writer is not stuck behind it.
    await setAgentOwner("cy", "main");
    expect(onDisk()).toEqual({ ownerAgent: { bay: "main", cy: "main" } });
  });

  it("is skipped when the change leaves the document as it was", async () => {
    seed('{"ownerAgent":{"bay":"main"}}');
    const rename = vi.spyOn(fs, "renameSync");

    await setAgentOwner("bay", "main");
    expect(await updatePluginStateFile((state) => Object.keys(state))).toEqual(["ownerAgent"]);

    expect(rename).not.toHaveBeenCalled();
    // Not even reformatted.
    expect(fs.readFileSync(path.join(stateDir, PLUGIN_STATE_BASENAME), "utf8")).toBe('{"ownerAgent":{"bay":"main"}}');
  });

  it("keeps the keys it does not know, the two-space layout and the file's mode", async () => {
    seed(`${JSON.stringify({ siteSettings: { siteName: "Acme" }, futureSection: [1] })}\n`);
    fs.chmodSync(path.join(stateDir, PLUGIN_STATE_BASENAME), 0o644);

    await setAgentOwner("cy", "main");

    const text = fs.readFileSync(path.join(stateDir, PLUGIN_STATE_BASENAME), "utf8");
    expect(text).toBe(
      `${JSON.stringify({ siteSettings: { siteName: "Acme" }, futureSection: [1], ownerAgent: { cy: "main" } }, null, 2)}\n`,
    );
    if (process.platform !== "win32") {
      expect(fs.statSync(path.join(stateDir, PLUGIN_STATE_BASENAME)).mode & 0o777).toBe(0o644);
    }
  });

  it("is not made when the change throws, and the caller hears the throw", async () => {
    seed('{"ownerAgent":{"bay":"main"}}');
    await expect(
      updatePluginStateFile((state) => {
        state.ownerAgent = {};
        throw new Error("injected change failure");
      }),
    ).rejects.toThrow(/injected change failure/);
    expect(onDisk()).toEqual({ ownerAgent: { bay: "main" } });
    expect(getAgentToolConfig("nobody")).toBeNull();
  });
});
