import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { agentUsageHandlers } from "../../runtime/src/agents/usage/rpc.js";

/**
 * CHUNK 13 PIN -- the two `agent-usage.*` runtime methods.
 *
 * Core runtime handlers since plugin-migration chunk 23's cutover (advertised
 * and scope-classified like every core name). Their names were a wire
 * contract long before the hello frame carried them: the UI calls
 * both by name to order the agent selector, the agents page and the new-chat
 * row, and a rename would degrade that ordering to alphabetical with nothing
 * failing anywhere. Hence a contract pin here, per the shape used for the nine
 * `prompt-config.*` methods.
 *
 * Both halves are pinned: `get` reads and must tolerate an absent or corrupt
 * store, `record` writes and must refuse a blank id before touching disk.
 */

type Handler = (ctx: {
  params: unknown;
  respond: (ok: boolean, body?: unknown, error?: { code: string; message: string }) => void;
}) => unknown;

let stateDir: string;
let handlers: Map<string, Handler>;
const savedEnv = new Map<string, string | undefined>();

function statePath() {
  return path.join(stateDir, "plugin-state.json");
}

async function call(method: string, params: unknown = {}) {
  const handler = handlers.get(method);
  if (!handler) throw new Error(`no handler registered for ${method}`);
  let outcome: { ok: boolean; body?: unknown; error?: { code: string; message: string } } | null =
    null;
  await handler({
    params,
    respond: (ok, body, error) => {
      outcome = { ok, body, error };
    },
  });
  return outcome!;
}

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-usage-"));
  for (const key of ["PLAYER_ONE_STATE_DIR", "HOME"]) savedEnv.set(key, process.env[key]);
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  process.env.HOME = stateDir;
  // Core handlers since chunk 23's cutover: the map is the registration.
  handlers = new Map(Object.entries(agentUsageHandlers)) as Map<string, Handler>;
});

afterEach(() => {
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(stateDir, { recursive: true, force: true });
});

describe("the agent-usage RPC contract", () => {
  it("registers exactly the two agent-usage methods, by name", () => {
    expect([...handlers.keys()].sort()).toEqual(["agent-usage.get", "agent-usage.record"]);
  });

  it("get answers an empty map when nothing has been recorded", async () => {
    const result = await call("agent-usage.get");
    expect(result).toMatchObject({ ok: true, body: { usage: {} } });
  });

  it("record refuses a missing or blank agentId before writing anything", async () => {
    for (const params of [{}, { agentId: "" }, { agentId: "   " }, { agentId: 42 }]) {
      const result = await call("agent-usage.record", params);
      expect(result.ok, JSON.stringify(params)).toBe(false);
      expect(result.error?.code).toBe("agent_usage_bad_id");
    }
    expect(fs.existsSync(statePath())).toBe(false);
  });

  it("record counts a start and stamps the time, and get reads it back", async () => {
    const before = Date.now();
    const recorded = await call("agent-usage.record", { agentId: "ada" });
    expect(recorded.ok).toBe(true);

    const got = await call("agent-usage.get");
    const usage = (got.body as { usage: Record<string, { count: number; lastUsedAt: number }> })
      .usage;
    expect(usage.ada!.count).toBe(1);
    expect(usage.ada!.lastUsedAt).toBeGreaterThanOrEqual(before);
  });

  it("record accumulates rather than overwriting, and trims the id", async () => {
    await call("agent-usage.record", { agentId: "ada" });
    await call("agent-usage.record", { agentId: "  ada  " });
    await call("agent-usage.record", { agentId: "bob" });

    const got = await call("agent-usage.get");
    const usage = (got.body as { usage: Record<string, { count: number }> }).usage;
    expect(usage.ada!.count).toBe(2);
    expect(usage.bob!.count).toBe(1);
  });

  it("get survives a corrupt store rather than failing the UI's first paint", async () => {
    // The selector calls this on load. A throw here would leave the operator
    // with no agent ordering at all, so a bad file reads as no usage.
    fs.writeFileSync(statePath(), "{ not json");
    const result = await call("agent-usage.get");
    expect(result).toMatchObject({ ok: true, body: { usage: {} } });
  });

  it("drops entries that carry neither a count nor a timestamp", async () => {
    fs.writeFileSync(
      statePath(),
      JSON.stringify({
        agentUsage: {
          real: { count: 3, lastUsedAt: 1_700_000_000_000 },
          empty: { count: 0, lastUsedAt: 0 },
          rubbish: { count: "many", lastUsedAt: null },
        },
      }),
    );
    const got = await call("agent-usage.get");
    const usage = (got.body as { usage: Record<string, unknown> }).usage;
    expect(Object.keys(usage)).toEqual(["real"]);
  });
});
