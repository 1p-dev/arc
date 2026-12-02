import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../types.player-one.js";
import { dbUpsertEntry, setSessionsDbPathForTests } from "./sessions-db.js";
import { clearSessionStoreTargetsCache, resolveAllAgentSessionStoreTargetsSync } from "./targets.js";

/**
 * Store-target discovery walks every agent folder (a readdir plus an lstat and
 * a realpath each: about 750 filesystem calls at mai's 216 agent folders), and
 * the gateway asks for it on every group walk, listing and point lookup. The
 * answer is kept and reused while nothing it depends on can have moved; these
 * pin both halves: no walk when nothing moved, and every change seen at once.
 */

const PAST = new Date(Date.now() - 60 * 60_000);

let root: string;
let agentsRoot: string;
let env: NodeJS.ProcessEnv;
let cfg: PlayerOneConfig;

function agentIds(): string[] {
  return resolveAllAgentSessionStoreTargetsSync(cfg, { env })
    .map((target) => target.agentId)
    .toSorted((a, b) => a.localeCompare(b));
}

/** Backdates the agents folder, as on a live install where nothing changed in the last seconds. */
async function settle(): Promise<void> {
  await fs.utimes(agentsRoot, PAST, PAST);
}

async function makeAgent(agentId: string, withSessions = true): Promise<void> {
  // What agents.create does: the transcripts folder, made with its parents.
  await fs.mkdir(path.join(agentsRoot, agentId, withSessions ? "sessions" : "agent"), { recursive: true });
}

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "targets-cache-"));
  agentsRoot = path.join(root, "agents");
  env = { ...process.env, PLAYER_ONE_STATE_DIR: root };
  cfg = {
    session: { store: path.join(agentsRoot, "{agentId}", "sessions", "sessions.json") },
    agents: { list: [{ id: "main", default: true }] },
  };
  clearSessionStoreTargetsCache();
  await makeAgent("main");
  await makeAgent("alpha");
  await makeAgent("beta");
});

afterEach(async () => {
  vi.restoreAllMocks();
  setSessionsDbPathForTests(null);
  clearSessionStoreTargetsCache();
  await fs.rm(root, { recursive: true, force: true });
});

describe("resolveAllAgentSessionStoreTargetsSync cache", () => {
  it("walks the agents folder once while nothing in it moves", async () => {
    await settle();
    const readdir = vi.spyOn(fsSync, "readdirSync");
    const realpath = vi.spyOn(fsSync.realpathSync, "native");
    expect(agentIds()).toEqual(["alpha", "beta", "main"]);
    const walked = { readdir: readdir.mock.calls.length, realpath: realpath.mock.calls.length };
    expect(walked.readdir).toBeGreaterThan(0);
    for (let call = 0; call < 5; call += 1) {
      expect(agentIds()).toEqual(["alpha", "beta", "main"]);
    }
    expect(readdir.mock.calls.length).toBe(walked.readdir);
    expect(realpath.mock.calls.length).toBe(walked.realpath);
  });

  it("each caller gets its own array, so changing one cannot change the next answer", async () => {
    await settle();
    const first = resolveAllAgentSessionStoreTargetsSync(cfg, { env });
    first.length = 0;
    expect(agentIds()).toEqual(["alpha", "beta", "main"]);
  });

  it("sees an agent created or deleted on the very next call", async () => {
    await settle();
    expect(agentIds()).toEqual(["alpha", "beta", "main"]);

    await makeAgent("gamma");
    expect(agentIds()).toEqual(["alpha", "beta", "gamma", "main"]);

    // What agents.delete does with its files: the agent's folder goes into the trash.
    await settle();
    expect(agentIds()).toEqual(["alpha", "beta", "gamma", "main"]);
    await fs.mkdir(path.join(root, ".trash"), { recursive: true });
    await fs.rename(path.join(agentsRoot, "beta"), path.join(root, ".trash", "beta"));
    expect(agentIds()).toEqual(["alpha", "gamma", "main"]);
  });

  it("does not reuse an answer while the agents folder may still change inside one timestamp tick", async () => {
    // Fresh folder: its stamp is too young to trust, so each call walks again.
    const readdir = vi.spyOn(fsSync, "readdirSync");
    agentIds();
    const once = readdir.mock.calls.length;
    agentIds();
    expect(readdir.mock.calls.length).toBe(once * 2);
  });

  it("sees a sessions folder that appears in an existing agent folder once a session is written there", async () => {
    setSessionsDbPathForTests(path.join(root, "sessions.db"));
    await makeAgent("delta", false);
    await settle();
    expect(agentIds()).toEqual(["alpha", "beta", "main"]);

    // The folder alone moves nothing the cache watches...
    await makeAgent("delta");
    expect(agentIds()).toEqual(["alpha", "beta", "main"]);

    // ...and the agent's first session write drops the answer.
    dbUpsertEntry(path.join(agentsRoot, "delta", "sessions", "sessions.json"), "agent:delta:first", {
      sessionId: "first",
      updatedAt: 1,
    });
    expect(agentIds()).toEqual(["alpha", "beta", "delta", "main"]);
  });

  it("a session write for an agent it already lists keeps the answer", async () => {
    setSessionsDbPathForTests(path.join(root, "sessions.db"));
    await settle();
    agentIds();
    const readdir = vi.spyOn(fsSync, "readdirSync");
    dbUpsertEntry(path.join(agentsRoot, "alpha", "sessions", "sessions.json"), "agent:alpha:chat", {
      sessionId: "chat",
      updatedAt: 1,
    });
    agentIds();
    expect(readdir).not.toHaveBeenCalled();
  });

  it("never serves an answer older than a minute", async () => {
    await makeAgent("delta", false);
    await settle();
    const start = Date.now();
    const now = vi.spyOn(Date, "now").mockReturnValue(start);
    expect(agentIds()).toEqual(["alpha", "beta", "main"]);
    await makeAgent("delta");
    now.mockReturnValue(start + 59_000);
    expect(agentIds()).toEqual(["alpha", "beta", "main"]);
    now.mockReturnValue(start + 60_000);
    expect(agentIds()).toEqual(["alpha", "beta", "delta", "main"]);
  });

  it("a config naming a different store root is a new answer", async () => {
    const customAgents = path.join(root, "custom", "agents");
    await fs.mkdir(path.join(customAgents, "omega", "sessions"), { recursive: true });
    await fs.utimes(customAgents, PAST, PAST);
    await settle();
    expect(agentIds()).toEqual(["alpha", "beta", "main"]);
    // Nothing on disk moves; only the config now names the custom root.
    cfg = { ...cfg, session: { store: path.join(customAgents, "{agentId}", "sessions", "sessions.json") } };
    expect(agentIds()).toContain("omega");
  });

  it("reuses the cached targets across fresh config objects with identical target inputs", async () => {
    await settle();
    const readdir = vi.spyOn(fsSync, "readdirSync");
    const realpath = vi.spyOn(fsSync.realpathSync, "native");
    expect(agentIds()).toEqual(["alpha", "beta", "main"]);
    const walked = { readdir: readdir.mock.calls.length, realpath: realpath.mock.calls.length };
    expect(walked.readdir).toBeGreaterThan(0);

    // Simulate loadConfig() returning a fresh object every call (e.g. PLAYER_ONE_CONFIG_CACHE_MS=0)
    // and unrelated config sections changing.
    for (let call = 0; call < 5; call += 1) {
      cfg = {
        session: { store: path.join(agentsRoot, "{agentId}", "sessions", "sessions.json") },
        agents: { list: [{ id: "main", default: true }] },
        logging: { level: call % 2 === 0 ? "info" : "debug" },
      };
      expect(agentIds()).toEqual(["alpha", "beta", "main"]);
    }
    expect(readdir.mock.calls.length).toBe(walked.readdir);
    expect(realpath.mock.calls.length).toBe(walked.realpath);
  });

  it("invalidates when configured agents.list adds or removes an agent even if the agents folder did not move", async () => {
    // External (non-agents-root) store path so configured target changes show up without moving agentsRoot.
    const externalStore = path.join(root, "external-sessions.json");
    await fs.writeFile(externalStore, "{}", "utf-8");
    await settle();
    expect(agentIds()).toEqual(["alpha", "beta", "main"]);

    cfg = {
      session: { store: externalStore },
      agents: { list: [{ id: "main", default: true }, { id: "external-only" }] },
    };
    const withExternal = resolveAllAgentSessionStoreTargetsSync(cfg, { env });
    expect(withExternal.map((target) => target.storePath)).toContain(externalStore);

    // Adding/removing a configured agent under a per-agent store template invalidates too.
    const customAgents = path.join(root, "configured-only", "agents");
    await fs.mkdir(path.join(customAgents, "main", "sessions"), { recursive: true });
    await fs.mkdir(path.join(customAgents, "second", "sessions"), { recursive: true });
    await fs.utimes(customAgents, PAST, PAST);
    cfg = {
      session: { store: path.join(customAgents, "{agentId}", "sessions", "sessions.json") },
      agents: { list: [{ id: "main", default: true }] },
    };
    expect(agentIds()).toEqual(["alpha", "beta", "main", "main", "second"]);

    const readdir = vi.spyOn(fsSync, "readdirSync");
    cfg = {
      session: { store: path.join(customAgents, "{agentId}", "sessions", "sessions.json") },
      agents: { list: [{ id: "main", default: true }, { id: "second" }] },
    };
    expect(agentIds()).toEqual(["alpha", "beta", "main", "main", "second"]);
    expect(readdir.mock.calls.length).toBeGreaterThan(0);
  });

  it("reuses the cached targets across fresh env objects and unrelated env edits", async () => {
    await settle();
    const readdir = vi.spyOn(fsSync, "readdirSync");
    expect(agentIds()).toEqual(["alpha", "beta", "main"]);
    const walked = readdir.mock.calls.length;

    env.UNRELATED_TEST_FLAG = "changed";
    expect(agentIds()).toEqual(["alpha", "beta", "main"]);

    env = { ...env, ANOTHER_UNRELATED: "value" };
    expect(agentIds()).toEqual(["alpha", "beta", "main"]);
    expect(readdir.mock.calls.length).toBe(walked);
  });

  it("the same environment object pointed at another state folder is a new answer", async () => {
    const otherState = path.join(root, "other-state");
    await fs.mkdir(path.join(otherState, "agents", "zeta", "sessions"), { recursive: true });
    await fs.utimes(path.join(otherState, "agents"), PAST, PAST);
    await settle();
    expect(agentIds()).toEqual(["alpha", "beta", "main"]);
    // Changed in place, as tests and the CLI do with process.env.
    env.PLAYER_ONE_STATE_DIR = otherState;
    expect(agentIds()).toContain("zeta");
  });

  it("invalidates when home dir changes in place for a tilde-based store path", async () => {
    const homeA = path.join(root, "home-a");
    const homeB = path.join(root, "home-b");
    await fs.mkdir(path.join(homeA, "stores", "agents", "home-a-agent", "sessions"), { recursive: true });
    await fs.mkdir(path.join(homeB, "stores", "agents", "home-b-agent", "sessions"), { recursive: true });
    await fs.utimes(path.join(homeA, "stores", "agents"), PAST, PAST);
    await fs.utimes(path.join(homeB, "stores", "agents"), PAST, PAST);
    await settle();

    env.PLAYER_ONE_HOME = homeA;
    cfg = {
      session: { store: "~/stores/agents/{agentId}/sessions/sessions.json" },
      agents: { list: [{ id: "main", default: true }] },
    };
    expect(agentIds()).toContain("home-a-agent");

    env.PLAYER_ONE_HOME = homeB;
    expect(agentIds()).toContain("home-b-agent");
    expect(agentIds()).not.toContain("home-a-agent");
  });
});
