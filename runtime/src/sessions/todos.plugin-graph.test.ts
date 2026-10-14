/**
 * The plugin loader aliases `player-one/plugin-sdk/*` onto `src/**` and compiles it
 * with its own jiti instance, so outside a dist runtime `sessions/todos.ts` is
 * evaluated a SECOND time in a registry of its own. That second graph is not
 * hypothetical: the `todo` agent tool reaches this module through the
 * `player-one-session-tools` seam (chunk 22 series 3; it rode `player-one-todos` until the
 * tool became runtime code), while the `todo.get` runtime method imports it
 * directly.
 * So in a live process the tool's edit runs in the plugin's graph and the web
 * card's read runs in core's.
 *
 * `todoService` is a module-level singleton, so there are two of it. Unlike the
 * session-index registries next door it holds NO state -- every call resolves a
 * path and goes to `SessionStore` -- which is exactly the claim that has to be
 * proven rather than assumed, because "it looks stateless" is how a cache gets
 * added later and nobody notices the split. What is asserted here: the two
 * copies are genuinely distinct objects, they resolve the same store path, and
 * an edit made in either graph is the state the other one reads back.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PLAYER_ONE_STATE_DIR_ENV } from "../canon/env-names.js";
import { resolveStorePath, SessionStore } from "../config/sessions.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../config/sessions/sessions-db.js";
import { buildPluginLoaderAliasMap, buildPluginLoaderJitiOptions } from "../plugins/sdk-alias.js";
import { todoResult, todoService } from "./todos.js";

type PluginSdkTodos = typeof import("./todos.js");
type SessionsDbModule = typeof import("../config/sessions/sessions-db.js");

const HERE = path.dirname(fileURLToPath(import.meta.url));
const AGENT_ID = "main";

let pluginGraph: PluginSdkTodos;
let pluginSessionsDb: SessionsDbModule;
let root: string;
const previousEnv: Record<string, string | undefined> = {};

async function seedSession(sessionKey: string, sessionId: string): Promise<void> {
  await SessionStore.upsert(resolveStorePath(undefined, { agentId: AGENT_ID }), sessionKey, {
    sessionId,
    updatedAt: 1_787_000_000_000,
  } as never);
}

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "todos-two-graphs-"));
  // Both spellings saved (legacy composed from the canon pair): the Player One
  // name carries the fixture, the legacy twin is cleared.
  for (const name of [PLAYER_ONE_STATE_DIR_ENV.easy, PLAYER_ONE_STATE_DIR_ENV.legacy]) {
    previousEnv[name] = process.env[name];
  }
  process.env.PLAYER_ONE_STATE_DIR = path.join(root, "state");
  delete process.env[PLAYER_ONE_STATE_DIR_ENV.legacy];
  fs.mkdirSync(process.env.PLAYER_ONE_STATE_DIR, { recursive: true });

  const aliasMap = buildPluginLoaderAliasMap(fileURLToPath(import.meta.url));
  // Guards the premise: outside a dist runtime the loader points the SDK at
  // source, which is what puts a second copy of this module in its graph.
  expect(aliasMap["player-one/plugin-sdk/config-runtime"]?.replace(/\\/g, "/")).toMatch(
    /\/src\/plugin-sdk\/config-runtime\.ts$/,
  );
  const jiti = createJiti(import.meta.url, {
    ...buildPluginLoaderJitiOptions(aliasMap),
    tryNative: false,
  });
  // The seam died with its last plugin consumer; the second copy is compiled
  // by path in the loader's jiti, exactly as sessions-db is below.
  pluginGraph = (await jiti.import(path.join(HERE, "todos.ts"))) as PluginSdkTodos;

  // Under vitest the sessions store defaults to `:memory:`, one per module
  // graph, so the two graphs would never see each other's rows and every case
  // below would fail for a reason that has nothing to do with the split. Point
  // both graphs at one file, the way one runtime process has one sessions.db.
  pluginSessionsDb = (await jiti.import(
    path.join(HERE, "..", "config", "sessions", "sessions-db.ts"),
  )) as SessionsDbModule;
  const sessionsDbPath = path.join(root, "sessions.db");
  setSessionsDbPathForTests(sessionsDbPath);
  pluginSessionsDb.setSessionsDbPathForTests(sessionsDbPath);
});

afterAll(() => {
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  pluginSessionsDb.closeSessionsDb();
  pluginSessionsDb.setSessionsDbPathForTests(null);
  for (const [name, value] of Object.entries(previousEnv)) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
  fs.rmSync(root, { recursive: true, force: true });
});

describe("conversation TODOs across the plugin loader's second graph", () => {
  it("really is a second copy, not the same module twice", () => {
    // If this ever becomes false the rest of the file proves nothing, so it is
    // asserted rather than assumed.
    expect(pluginGraph.todoService).not.toBe(todoService);
    expect(pluginGraph.todoResult).not.toBe(todoResult);
  });

  it("reads back, in core, the list the plugin graph's tool wrote", async () => {
    // Unique data per case: the store is process-global (LANE-KIT).
    const sessionKey = "agent:main:web:two-graphs-a";
    await seedSession(sessionKey, "sid-two-graphs-a");

    const written = await pluginGraph.todoService.edit(sessionKey, [
      { text: "Written by the tool", status: "in_progress" },
    ]);
    const read = todoService.view(sessionKey);
    expect(read.revision).toBe(written.revision);
    expect(read.items).toEqual([{ id: written.items[0].id, text: "Written by the tool", status: "in_progress" }]);
  });

  it("reads back, in the plugin graph, the list core wrote", async () => {
    const sessionKey = "agent:main:web:two-graphs-b";
    await seedSession(sessionKey, "sid-two-graphs-b");

    const written = await todoService.edit(sessionKey, [{ text: "Written by the gateway", status: "completed" }]);
    const read = pluginGraph.todoService.view(sessionKey);
    expect(read.revision).toBe(written.revision);
    expect(read.items[0]?.text).toBe("Written by the gateway");
  });

  it("carries one revision counter across the two graphs, not one each", () => {
    // The property a split would break most visibly: `expectedRevision` is how
    // the tool refuses an edit built against a stale view, so two counters
    // would make every cross-graph edit look either stale or fresh at random.
    return (async () => {
      const sessionKey = "agent:main:web:two-graphs-c";
      await seedSession(sessionKey, "sid-two-graphs-c");

      const first = await todoService.edit(sessionKey, [{ text: "one" }]);
      const second = await pluginGraph.todoService.edit(sessionKey, [{ text: "two" }], {
        expectedRevision: first.revision,
      });
      expect(second.revision).toBe(first.revision + 1);

      // And the stale case still refuses, from the other side.
      await expect(
        todoService.edit(sessionKey, [{ text: "three" }], { expectedRevision: first.revision }),
      ).rejects.toBeInstanceOf(Error);
      expect(todoService.view(sessionKey).items[0]?.text).toBe("two");
    })();
  });

  it("resolves one store path from both graphs", () => {
    // Both copies go through the canon resolver, so the second evaluation
    // cannot capture a different state dir.
    const sessionKey = "agent:main:web:two-graphs-d";
    expect(pluginGraph.todoService.view(sessionKey)).toEqual(todoService.view(sessionKey));
  });
});
