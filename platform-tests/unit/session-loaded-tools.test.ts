import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { SessionStore, resolveStorePath } from "player-one/plugin-sdk/config-runtime";
import { resolvePlayerOneStateDir as getStateDir } from "../../runtime/src/canon/paths.js";
// The player-one-tool-visibility seam died with chunk 23's tool move (23n); the
// store under test is the runtime's own module.
import { getLoadedTools, loadTools } from "../../runtime/src/agents/tools/policy/session-loaded-tools.js";

/**
 * Chunk 07 stage two characterisation: the per-session loaded-tools accessors
 * over the runtime's session store (`SessionEntry.loadedTools`), pinned
 * against a REAL store in a temp state dir before they move. The store key is
 * part of the contract: it must be the runtime's own agent session store path,
 * or a load lands in a namespace the runtime's post-run merge never sees.
 */

let directory: string;
let previousStateDir: string | undefined;
let n = 0;

function agent(): string {
  n += 1;
  return `zz-slt-agent-${n}`;
}

async function seedSession(agentId: string, sessionKey: string): Promise<void> {
  await SessionStore.mutate(resolveStorePath(undefined, { agentId }), sessionKey, () => ({
    sessionId: `${agentId}-session`,
    updatedAt: Date.now(),
  }));
}

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "session-loaded-tools-"));
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = directory;
});

afterEach(() => {
  if (previousStateDir === undefined) delete process.env.PLAYER_ONE_STATE_DIR;
  else process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  fs.rmSync(directory, { recursive: true, force: true });
});

describe("getLoadedTools", () => {
  it("answers [] without an agent, without a session, and for a session with no entry", async () => {
    const id = agent();
    expect(getLoadedTools("", "agent:x:main")).toEqual([]);
    expect(getLoadedTools(id, "")).toEqual([]);
    expect(getLoadedTools(id, `agent:${id}:main`)).toEqual([]);
  });

  it("hands out a copy, never the store's array", async () => {
    const id = agent();
    const key = `agent:${id}:copy`;
    await seedSession(id, key);
    await loadTools(id, key, ["web_search"]);
    const first = getLoadedTools(id, key);
    first.push("tampered");
    expect(getLoadedTools(id, key)).toEqual(["web_search"]);
  });
});

describe("loadTools", () => {
  it("is a no-op for a session that has no entry yet, and reports nothing added", async () => {
    const id = agent();
    const key = `agent:${id}:no-entry`;
    expect(await loadTools(id, key, ["web_search"])).toEqual({ added: [], alreadyPresent: [] });
    expect(SessionStore.get(resolveStorePath(undefined, { agentId: id }), key)).toBeUndefined();
  });

  it("is a no-op for an empty request, an empty agent or an empty session key", async () => {
    const id = agent();
    const key = `agent:${id}:empty`;
    await seedSession(id, key);
    const before = SessionStore.get(resolveStorePath(undefined, { agentId: id }), key)?.updatedAt;
    expect(await loadTools(id, key, [])).toEqual({ added: [], alreadyPresent: [] });
    expect(await loadTools("", key, ["web_search"])).toEqual({ added: [], alreadyPresent: [] });
    expect(await loadTools(id, "", ["web_search"])).toEqual({ added: [], alreadyPresent: [] });
    expect(SessionStore.get(resolveStorePath(undefined, { agentId: id }), key)?.updatedAt).toBe(before);
  });

  it("appends in request order, reports added versus alreadyPresent, and dedupes within a call", async () => {
    const id = agent();
    const key = `agent:${id}:order`;
    await seedSession(id, key);

    expect(await loadTools(id, key, ["site_admin", "web_search", "site_admin"])).toEqual({
      added: ["site_admin", "web_search"],
      alreadyPresent: ["site_admin"],
    });
    expect(getLoadedTools(id, key)).toEqual(["site_admin", "web_search"]);

    expect(await loadTools(id, key, ["web_search", "oc_browser"])).toEqual({
      added: ["oc_browser"],
      alreadyPresent: ["web_search"],
    });
    expect(getLoadedTools(id, key)).toEqual(["site_admin", "web_search", "oc_browser"]);
  });

  it("stamps updatedAt on a real load and leaves it alone on a pure re-load", async () => {
    const id = agent();
    const key = `agent:${id}:stamp`;
    const storePath = resolveStorePath(undefined, { agentId: id });
    await seedSession(id, key);
    const seeded = SessionStore.get(storePath, key)!.updatedAt;

    await new Promise((resolve) => setTimeout(resolve, 5));
    await loadTools(id, key, ["web_search"]);
    const stamped = SessionStore.get(storePath, key)!.updatedAt;
    expect(stamped).toBeGreaterThan(seeded);

    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(await loadTools(id, key, ["web_search"])).toEqual({ added: [], alreadyPresent: ["web_search"] });
    expect(SessionStore.get(storePath, key)!.updatedAt).toBe(stamped);
  });

  it("keeps the rest of the entry intact", async () => {
    const id = agent();
    const key = `agent:${id}:intact`;
    const storePath = resolveStorePath(undefined, { agentId: id });
    await SessionStore.mutate(storePath, key, () => ({
      sessionId: "keep-me",
      updatedAt: 1,
      label: "pinned label",
    }));
    await loadTools(id, key, ["web_search"]);
    expect(SessionStore.get(storePath, key)).toMatchObject({
      sessionId: "keep-me",
      label: "pinned label",
      loadedTools: ["web_search"],
    });
  });
});

describe("the store key", () => {
  it("is the gateway's agent session store path under the state dir", async () => {
    const id = agent();
    const key = `agent:${id}:key`;
    // What the runtime resolves for this agent...
    const gatewayPath = resolveStorePath(undefined, { agentId: id });
    expect(gatewayPath).toBe(path.join(getStateDir(), "agents", id, "sessions", "sessions.json"));
    expect(gatewayPath.startsWith(directory)).toBe(true);
    // ...is where a load lands and where a read looks.
    await seedSession(id, key);
    await loadTools(id, key, ["web_search"]);
    expect(SessionStore.get(gatewayPath, key)?.loadedTools).toEqual(["web_search"]);
    expect(getLoadedTools(id, key)).toEqual(["web_search"]);
  });
});
