/**
 * Chunk 14 (site admin / platform) pin: the `todo.get` runtime method and the
 * store path the conversation TODO service resolves.
 *
 * `platform-tests/unit/todos.test.ts` already covers the service's semantics -- parse,
 * normalise, render, revision conflict, the unknown-item refusal -- through a
 * doubled store. What had no coverage:
 *
 *   - the RPC contract: the missing-key refusal string, and the exact envelope
 *     the read-only web card reads (`todoResult("view", ...)`);
 *   - the store path. The plugin restated it literally as
 *     `<stateDir>/agents/<agentId>/sessions/sessions.json`; the move collapsed
 *     it onto `resolveStorePath`, the one resolver every other reader of that
 *     file uses. The literal and the resolver have to answer the same path for
 *     all three routes into it -- an explicit agentId, an agent parsed out of
 *     the session key, and the `main` fallback -- or a tenant's TODOs move.
 */
import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { resolveStorePath, SessionStore } from "../../runtime/src/config/sessions.js";
import { todoHandlers } from "../../runtime/src/gateway/server-methods/todo.js";
import { todoService } from "../../runtime/src/sessions/todos.js";

type Response = { ok: boolean; payload: unknown };

let root: string;
const previousEnv: Record<string, string | undefined> = {};

async function call(params?: Record<string, unknown>): Promise<Response> {
  let response: Response | undefined;
  await todoHandlers["todo.get"]!({
    params,
    respond: (ok: boolean, payload: unknown) => {
      response = { ok, payload };
    },
  } as never);
  if (!response) throw new Error("todo.get did not respond");
  return response;
}

/** The path the plugin's `defaultStorePath` computed, restated. */
function literalStorePath(stateDir: string, agentId: string): string {
  return nodePath.join(stateDir, "agents", agentId, "sessions", "sessions.json");
}

beforeAll(() => {
  root = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "platform-todo-rpc-"));
  for (const name of ["PLAYER_ONE_STATE_DIR"]) {
    previousEnv[name] = process.env[name];
  }
  process.env.PLAYER_ONE_STATE_DIR = nodePath.join(root, "state");
  nodeFs.mkdirSync(process.env.PLAYER_ONE_STATE_DIR, { recursive: true });
});

afterAll(() => {
  for (const [name, value] of Object.entries(previousEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  nodeFs.rmSync(root, { recursive: true, force: true });
});

describe("the conversation TODO store path", () => {
  it("resolves what the plugin's literal resolved, for all three routes into it", () => {
    const stateDir = process.env.PLAYER_ONE_STATE_DIR!;
    // An explicit agentId.
    expect(resolveStorePath(undefined, { agentId: "support" })).toBe(
      literalStorePath(stateDir, "support"),
    );
    // The agent parsed out of the session key.
    expect(resolveStorePath(undefined, { agentId: "coordinator" })).toBe(
      literalStorePath(stateDir, "coordinator"),
    );
    // The `main` fallback for a key with no agent in it.
    expect(resolveStorePath(undefined, { agentId: "main" })).toBe(
      literalStorePath(stateDir, "main"),
    );
  });

  it("follows the canon state dir rather than a captured one", () => {
    // The point of the resolver: the path is answered from the environment the
    // instance actually has, not from a literal baked at import time. Instances
    // lay their filesystems out differently, so a path that works on one host
    // proves nothing about another.
    expect(resolveStorePath(undefined, { agentId: "main" })).toContain(
      process.env.PLAYER_ONE_STATE_DIR!,
    );
  });
});

describe("todo.get", () => {
  it("registers exactly two methods", () => {
    expect(Object.keys(todoHandlers)).toEqual(["todo.get", "todo.summary"]);
  });

  // verify-44: the code is the caller's to branch on and is unchanged; the
  // sentence is what an operator now reads, because a refusal's message
  // reaches CLI callers and plugin subagents rather than being swallowed.
  it("refuses a missing session key with a stable code and a readable sentence", async () => {
    const refusal = {
      ok: false,
      payload: { error: "missing_session_key", message: "sessionKey is required." },
    };
    expect(await call({})).toEqual(refusal);
    expect(await call()).toEqual(refusal);
    expect(await call({ sessionKey: 42 })).toEqual(refusal);
  });

  it("answers the empty state for a session with no row, rather than failing", async () => {
    // The card is opened on every chat, including ones that never made a TODO.
    expect(await call({ sessionKey: "agent:main:web:no-such-session" })).toEqual({
      ok: true,
      payload: {
        status: "ok",
        action: "view",
        revision: 0,
        updatedAt: null,
        items: [],
        markdown: "No TODOs.",
      },
    });
  });

  it("returns the stored list with its rendered Markdown", async () => {
    const sessionKey = "agent:main:web:todo-rpc";
    const storePath = resolveStorePath(undefined, { agentId: "main" });
    await SessionStore.upsert(storePath, sessionKey, {
      sessionId: "sid-todo-rpc",
      updatedAt: 1_787_000_000_000,
    } as never);
    const state = await todoService.edit(sessionKey, [
      { text: "Draft the brief", status: "completed" },
      { text: "Send it", status: "in_progress" },
      { text: "Chase the reply", status: "failed", reason: "no answer yet" },
    ]);

    const response = await call({ sessionKey });
    expect(response.ok).toBe(true);
    expect(response.payload).toEqual({
      status: "ok",
      action: "view",
      revision: state.revision,
      updatedAt: state.updatedAt,
      items: state.items,
      // The channel-safe checklist the text surfaces render.
      markdown:
        "[x] Draft the brief\n[>] Send it\n[!] Chase the reply\n    Reason: no answer yet",
    });
  });

  it("gives a shown named list by name, and answers for a hidden one as for one that is not there", async () => {
    const sessionKey = "agent:main:web:todo-rpc-named";
    await SessionStore.upsert(resolveStorePath(undefined, { agentId: "main" }), sessionKey, {
      sessionId: "sid-todo-rpc-named",
      updatedAt: 1_787_000_000_000,
    } as never);
    await todoService.editList(sessionKey, "Market stall", [{ text: "Book the stall" }]);
    await todoService.editList(sessionKey, "Stall checks", [{ text: "Compare prices" }], { hidden: true });

    expect(await call({ sessionKey, list: "market stall" })).toMatchObject({
      ok: true,
      payload: { list: "Market stall", revision: 1, items: [{ text: "Book the stall" }] },
    });
    const missing = await call({ sessionKey, list: "No such list" });
    expect(missing).toMatchObject({ ok: false, payload: { error: "todo_list_not_found" } });
    expect(await call({ sessionKey, list: "Stall checks" })).toEqual(missing);
    expect(await call({ sessionKey, list: 42 })).toEqual(missing);

    // The unnamed list's answer has no index, so the web never learns a hidden list's name from it.
    expect(JSON.stringify(await call({ sessionKey }))).not.toContain("Stall checks");
  });
});
