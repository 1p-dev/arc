import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { SESSION_KEY_HEADER } from "../canon/wire-headers.js";
import { createApiKey, mintApiKeyId, resolveApiKeyByToken, revokeApiKey } from "../gateway/api-keys-store.js";
import { setJournalDbPathForTests } from "../journal/database.js";
import { appendJournalEntry } from "../journal/service.js";
import { releaseLock } from "../locks/service.js";
import { resetHarnessSessionKeysForTests } from "../seat-keys/harness-session-registry.js";
import { ensureHarnessSessionKey } from "../seat-keys/harness-session.js";
import {
  expectMade,
  holderOf,
  seatKeyWorld,
  sessionOf,
  settle,
  setUpSeatKeyWorld,
  takeSeat,
  tearDownSeatKeyWorld,
  tokenOf,
} from "../seat-keys/seat-keys.test-helpers.js";
import { makeSeatKey } from "../seat-keys/service.js";
import { readSeatKeyRow } from "../seat-keys/store.js";
import { MCP_BUDGET } from "./budget.js";
import {
  ensureHarnessSessionCredential,
  readHarnessSessionMcpAccess,
  resetHarnessSessionCredentialsForTests,
} from "./harness-session/credential.js";
import { mcpHttpHandler, resetMcpRateLimitsForTests } from "./http-route.js";
import { seatInstructions } from "./instructions.js";
import { seatActor, seatTaskTag } from "./seat-actor.js";
import { seatPrincipalOf } from "./seat-principal.js";
import { runMcpSessionTool } from "./tool-runner.js";
import { SESSION_JOURNAL_TOOL } from "./tools/session-arc.js";
import { SESSION_CONTEXT_SEARCH_TOOL } from "./tools/session-search.js";

/**
 * `/mcp` on a machine seat's key (`seat-actor.ts`, `seat-principal.ts`), over
 * real HTTP with the real MCP client. The seat keys are real: the key store,
 * the lock pool, `seat_keys` and the gate, wired as the gateway wires them
 * (`seat-keys.test-helpers.ts`); so are the journal and the lock tool. What is
 * doubled is the session rows (a small arc, read where the journal's identity
 * and the lock's holder read them) and the report's delivery, which has its
 * own test (`gateway/server-methods/chat.harness-session-report.test.ts`).
 */

const rows = vi.hoisted(
  (): Record<string, Record<string, unknown>> => ({
    "agent:main:lead": { sessionId: "s-lead", label: "lead" },
    "agent:main:other": { sessionId: "s-other", label: "other" },
  }),
);
vi.mock("../gateway/session-utils.lookup.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../gateway/session-utils.lookup.js")>()),
  loadSessionEntry: (sessionKey: string) => {
    const canonicalKey = sessionKey.trim().toLowerCase();
    return { canonicalKey, entry: rows[canonicalKey] };
  },
}));
vi.mock("../sessions/arc-team-store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../sessions/arc-team-store.js")>()),
  readArcTeamEntryFromStore: (sessionKey: string) => rows[sessionKey.trim().toLowerCase()] ?? null,
}));
const dispatch = vi.hoisted(() => vi.fn());
vi.mock("../gateway/server-plugins.js", () => ({ dispatchGatewayMethodAs: dispatch }));
const report = vi.hoisted(() =>
  vi.fn(async (params: { speaker: { starterSessionKey: string } }) => ({
    ok: true as const,
    payload: { status: "started" as const, sessionKey: params.speaker.starterSessionKey, cursor: 0 },
  })),
);
vi.mock("../gateway/server-methods/chat-send-harness.js", () => ({ sendHarnessSessionReport: report }));

/** Every context_search the session tool runs: whom it was made for, and what it was asked. */
type ContextSearchRun = {
  agentId: string;
  workspaceDir?: string;
  sessionKey?: string;
  options?: { config?: unknown; senderIsOwner?: boolean };
  params: Record<string, unknown>;
};
const searches = vi.hoisted((): ContextSearchRun[] => []);
/** When set, the agent tool runs for real after it is recorded (the read refusals). */
const realSearch = vi.hoisted(() => ({ on: false }));
// The agent tool's own schema and description stay real; only what it runs is recorded.
vi.mock("../search/context-search.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../search/context-search.js")>();
  return {
    ...actual,
    createContextSearchTool: (...made: Parameters<typeof actual.createContextSearchTool>) => {
      const [agentId, workspaceDir, sessionKey, options] = made;
      const real = actual.createContextSearchTool(...made);
      return {
        ...real,
        execute: async (id: string, params: Record<string, unknown>) => {
          searches.push({ agentId, workspaceDir, sessionKey, options, params });
          return realSearch.on ? real.execute(id, params) : "context_search: one pointer";
        },
      };
    },
  };
});

const LEAD = sessionOf("lead");
const OTHER = sessionOf("other");
const SEAT = "machine:box";
const SESSION_TOOLS = ["manager_respond", "journal", "lock", "teammate_send", "context_search"];
/** Every operator-key tool name a seat key must not reach (`tools/index.ts`). */
const KEY_TOOLS = ["setup", "agents_list", "chats_list", "chat_read", "chat_start", "chat_send", "notify_operator"];
/** What a request from another machine, through the instance's reverse proxy, carries. */
const FROM_ELSEWHERE = { "X-Forwarded-For": "203.0.113.7", "X-Forwarded-Proto": "https" };

let server: http.Server;
let origin = "";

beforeAll(async () => {
  server = http.createServer((req, res) => {
    void mcpHttpHandler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  resetMcpRateLimitsForTests();
});

beforeEach(async () => {
  const world = await setUpSeatKeyWorld();
  setJournalDbPathForTests(path.join(world.scratch, "journal.db"));
  resetMcpRateLimitsForTests();
  resetHarnessSessionCredentialsForTests();
  dispatch.mockReset();
  report.mockClear();
  searches.length = 0;
});

afterEach(async () => {
  resetHarnessSessionCredentialsForTests();
  resetHarnessSessionKeysForTests();
  setJournalDbPathForTests(null);
  await tearDownSeatKeyWorld();
});

/** A seat on the machine for the lead, and the key it had made for a Claude Code there: its token and id. */
async function seatKey(): Promise<{ token: string; keyId: string }> {
  await takeSeat(holderOf("lead"), SEAT);
  const made = expectMade(await makeSeatKey({ sessionKey: LEAD, sandboxed: false }, SEAT, { harness: "claude" }));
  return { token: tokenOf(made), keyId: made.keyId }; // secret-scan-ok: minted in a temp database
}

async function connect(token: string, headers: Record<string, string> = FROM_ELSEWHERE): Promise<Client> {
  const client = new Client({ name: "seat-key-test", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${token}`, ...headers } },
    }),
  );
  return client;
}

/** One `initialize` POST, through node:http so a case can set any header, `Host` included. */
async function initialize(token: string | undefined, headers: Record<string, string> = {}): Promise<number> {
  const body = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "raw", version: "1" } },
  });
  const { port } = new URL(origin);
  return await new Promise<number>((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: Number(port),
        path: "/mcp",
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          "content-length": Buffer.byteLength(body),
          ...headers,
        },
      },
      (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode ?? 0));
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

const ROUTINE_WRITE = { action: "write", kind: "event", scale: "task", urgency: "routine", status: "active" };

describe("a machine seat's key on /mcp", () => {
  it("is taken from another machine, and opens the five session tools and no operator-key tool", async () => {
    const { token } = await seatKey();
    expect(await initialize(token, { host: "player-one.example.com", "x-forwarded-for": "203.0.113.7" })).toBe(200);

    const client = await connect(token);
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).toEqual(SESSION_TOOLS);
    for (const name of KEY_TOOLS) {
      expect(tools.map((tool) => tool.name)).not.toContain(name);
    }
    expect(client.getInstructions()).toBe(seatInstructions());
    await client.close();
  });

  it("cannot call an operator-key tool by its name", async () => {
    const { token } = await seatKey();
    const client = await connect(token);
    for (const name of ["chat_send", "setup", "notify_operator"]) {
      const result = await client.callTool({ name, arguments: { chat: LEAD, message: "hi" } });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain(`${name} not found`);
    }
    await client.close();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("writes the journal as its holder, in the holder's session, with who naming the harness and its machine", async () => {
    const { token, keyId } = await seatKey();
    const who = `claude on box (seat of lead, key ${keyId})`;
    const client = await connect(token);
    const written = await client.callTool({ name: "journal", arguments: { ...ROUTINE_WRITE, note: "Started" } });
    expect(written.isError, JSON.stringify(written)).toBeFalsy();
    expect(written.structuredContent).toMatchObject({ written: true, who });

    const read = await client.callTool({ name: "journal", arguments: { action: "read", scope: "all" } });
    const entries = (read.structuredContent as { entries: Array<Record<string, unknown>> }).entries;
    expect(entries).toHaveLength(1);
    // The note keeps all of its words: the mark is in who, not in the note.
    expect(entries[0]).toMatchObject({ session: LEAD, who, note: "Started" });
    await client.close();
  });

  it("files its entries under its own task, so its END does not close the holder's task (T-dd36c09cff3d)", async () => {
    const { token, keyId } = await seatKey();
    const held = await appendJournalEntry({
      sessionKey: LEAD,
      raw: { ...ROUTINE_WRITE, status: "active", taskId: "T-x", note: "Holder working" },
      idemKey: null,
    });
    expect(held.ok, JSON.stringify(held)).toBe(true);

    const client = await connect(token);
    const own = `T-x:seat:${seatTaskTag(keyId)}`;
    const ended = await client.callTool({
      name: "journal",
      arguments: { ...ROUTINE_WRITE, status: "completed", taskId: "T-x", note: "Harness done" },
    });
    expect(ended.isError, JSON.stringify(ended)).toBeFalsy();
    // The answer names the id it was filed under, so the harness can read and close its own task.
    expect(ended.structuredContent).toMatchObject({ written: true, taskId: own });

    const holders = await client.callTool({
      name: "journal",
      arguments: { action: "read", scope: "all", taskId: "T-x" },
    });
    const onTask = (holders.structuredContent as { entries: Array<Record<string, unknown>> }).entries;
    expect(onTask).toHaveLength(1);
    expect(onTask[0]).toMatchObject({ note: "Holder working", status: "active", taskId: "T-x" });
    expect(onTask[0]?.currentStatus).toBeUndefined();

    const seats = await client.callTool({ name: "journal", arguments: { action: "read", scope: "all", taskId: own } });
    const onSeat = (seats.structuredContent as { entries: Array<Record<string, unknown>> }).entries;
    expect(onSeat).toEqual([expect.objectContaining({ note: "Harness done", status: "completed", taskId: own })]);

    // A write with no task id keeps none: an entry with no task has its own status.
    const loose = await client.callTool({ name: "journal", arguments: { ...ROUTINE_WRITE, note: "No task" } });
    expect(loose.isError, JSON.stringify(loose)).toBeFalsy();
    expect(loose.structuredContent).not.toHaveProperty("taskId");
    const read = await client.callTool({
      name: "journal",
      arguments: { action: "read", scope: "all", text: "No task" },
    });
    const noTask = (read.structuredContent as { entries: Array<Record<string, unknown>> }).entries;
    expect(noTask).toHaveLength(1);
    expect(noTask[0]?.taskId).toBeUndefined();
    await client.close();
  });

  it("reports to the seat's holder, spoken as the seat and never as the holder itself", async () => {
    const { token, keyId } = await seatKey();
    const client = await connect(token);
    const result = await client.callTool({
      name: "manager_respond",
      arguments: { message: "done", chat: OTHER, sessionKey: OTHER },
    });

    expect(result.isError, JSON.stringify(result)).toBeFalsy();
    expect(report).toHaveBeenCalledTimes(1);
    expect(report.mock.calls[0]?.[0]).toMatchObject({
      speaker: { speakerKey: `seat:${keyId}`, starterSessionKey: LEAD },
      displayName: "claude on box (seat of lead)",
      message: "done",
    });
    await client.close();
  });

  it("names its holder from its own seat row, whatever the request says about sessions", async () => {
    const { token } = await seatKey();
    const client = await connect(token, { ...FROM_ELSEWHERE, [SESSION_KEY_HEADER]: OTHER, "x-session-key": OTHER });
    const written = await client.callTool({
      name: "journal",
      arguments: { ...ROUTINE_WRITE, note: "forged", sessionKey: OTHER, who: "other" },
    });
    // `who` is a read filter, so a write that names it is refused; without it the write is the holder's.
    expect(written.isError).toBe(true);
    const plain = await client.callTool({
      name: "journal",
      arguments: { ...ROUTINE_WRITE, note: "forged", sessionKey: OTHER },
    });
    expect(plain.isError, JSON.stringify(plain)).toBeFalsy();
    const read = await client.callTool({ name: "journal", arguments: { action: "read", scope: "all" } });
    const entries = (read.structuredContent as { entries: Array<Record<string, unknown>> }).entries;
    expect(entries.map((entry) => entry.session)).toEqual([LEAD]);
    await client.close();
  });

  it("cannot release or break another session's lock", async () => {
    const { token } = await seatKey();
    await takeSeat(holderOf("other"), "test-runner");
    const client = await connect(token);

    const released = await client.callTool({ name: "lock", arguments: { action: "release", resource: "test-runner" } });
    expect(released.structuredContent).toMatchObject({ status: "not-held" });
    // `break` is not in the schema: refused as a bad argument, whichever way the SDK answers that.
    const broken = await client
      .callTool({ name: "lock", arguments: { action: "break", resource: "test-runner", reason: "mine now" } })
      .catch(() => ({ isError: true }));
    expect(broken.isError).toBe(true);
    await client.close();
    // The other session's claim stood through both.
    expect((await releaseLock(OTHER, "test-runner")).status).toBe("released");
  });

  it("stops at the next request once its seat is released, and a call already authenticated is refused", async () => {
    const { token, keyId } = await seatKey();
    expect(await initialize(token, FROM_ELSEWHERE)).toBe(200);
    // Authenticated as the route does it, before the seat ends.
    const row = readSeatKeyRow(keyId);
    const principal = row ? seatPrincipalOf(row) : undefined;
    if (!principal) {
      throw new Error("the key is not a machine seat's");
    }

    await releaseLock(LEAD, SEAT);
    await settle();

    expect(await initialize(token, FROM_ELSEWHERE)).toBe(401);
    const inFlight = await runMcpSessionTool({
      tool: SESSION_JOURNAL_TOOL,
      actor: seatActor(principal),
      args: { ...ROUTINE_WRITE, note: "after the seat ended" },
    });
    expect(inFlight.isError).toBe(true);
    expect(inFlight.structuredContent).toMatchObject({ code: "unavailable" });
    const refusal = String((inFlight.structuredContent as { message?: unknown }).message);
    expect(refusal).toContain("seat key no longer stands");
  });

  it("refuses a key whose seat ended without counting it as a guess, while a wrong key still counts", async () => {
    const { token } = await seatKey();
    await releaseLock(LEAD, SEAT);
    await settle();

    for (let attempt = 0; attempt <= MCP_BUDGET.failedAuthPerAddress + 2; attempt += 1) {
      expect(await initialize(token)).toBe(401);
    }
    for (let attempt = 0; attempt < MCP_BUDGET.failedAuthPerAddress; attempt += 1) {
      expect(await initialize("ek_not-a-key-anyone-made")).toBe(401);
    }
    expect(await initialize("ek_not-a-key-anyone-made")).toBe(429);
  });

  it("is refused once the operator revokes it", async () => {
    const { token, keyId } = await seatKey();
    expect(revokeApiKey(keyId)).toBe(true);
    expect(await initialize(token, FROM_ELSEWHERE)).toBe(401);
  });
});

/** The seat principal of a key, built as the route builds it. */
function principalOf(keyId: string) {
  const row = readSeatKeyRow(keyId);
  const principal = row ? seatPrincipalOf(row) : undefined;
  if (!principal) {
    throw new Error("the key is not a machine seat's");
  }
  return principal;
}

// Frank, D-4c33c7141a18: a harness searches what its agent can search, through the agent's own context_search.
describe("context_search on a seat key", () => {
  it("runs as the seat row's agent in the holder's session, whatever the request names", async () => {
    const { token } = await seatKey();
    const client = await connect(token, { ...FROM_ELSEWHERE, [SESSION_KEY_HEADER]: OTHER, "x-session-key": OTHER });
    const result = await client.callTool({
      name: "context_search",
      arguments: { query: "how the seat key reaches /mcp", sessionKey: OTHER, agentId: "other" },
    });

    expect(result.isError, JSON.stringify(result)).toBeFalsy();
    expect(JSON.stringify(result.content)).toContain("context_search: one pointer");
    expect(searches).toHaveLength(1);
    expect(searches[0]).toMatchObject({ agentId: "main", sessionKey: LEAD, options: { senderIsOwner: false } });
    expect(searches[0]?.options?.config).toBeDefined();
    await client.close();
  });

  it("forces pointers only: attach is always []", async () => {
    const { token, keyId } = await seatKey();
    const client = await connect(token);
    await client.callTool({
      name: "context_search",
      arguments: { brief: "the seat key", query: "seat key", attach: ["skills", "tools", "memory"] },
    });
    expect(searches.map((run) => run.params.attach)).toEqual([[]]);

    // Past the schema too: an attach that reaches the tool is replaced.
    const direct = await runMcpSessionTool({
      tool: SESSION_CONTEXT_SEARCH_TOOL,
      actor: seatActor(principalOf(keyId)),
      args: { query: "seat key", attach: ["tools"], raw: true },
    });
    expect(direct.isError, JSON.stringify(direct)).toBeFalsy();
    expect(searches[1]?.params).toMatchObject({ attach: [], raw: true });
    await client.close();
  });

  it("refuses the actions that change the project's search defaults, and publicChats, without running the tool", async () => {
    const { token, keyId } = await seatKey();
    const client = await connect(token);
    for (const action of ["sync", "set_defaults", "add_defaults", "remove_defaults", "sources"]) {
      const result = await client
        .callTool({ name: "context_search", arguments: { action, sourceIds: ["fold:1p"] } })
        .catch(() => ({ isError: true }));
      expect(result.isError, action).toBe(true);
    }
    await client.close();

    // Past the schema too: the tool refuses them itself.
    const actor = seatActor(principalOf(keyId));
    for (const args of [
      { action: "set_defaults", sourceIds: ["fold:1p"] },
      { query: "x", publicChats: true },
    ]) {
      const refused = await runMcpSessionTool({ tool: SESSION_CONTEXT_SEARCH_TOOL, actor, args });
      expect(refused.isError, JSON.stringify(args)).toBe(true);
      expect(refused.structuredContent).toMatchObject({ code: "invalid_argument" });
    }
    expect(searches).toHaveLength(0);
  });

  it("lets action read open a hit", async () => {
    const { token } = await seatKey();
    const client = await connect(token);
    const result = await client.callTool({
      name: "context_search",
      arguments: { action: "read", source: "fold:1p", path: "runtime/src/mcp-server/seat-actor.ts", lines: "1-20" },
    });
    expect(result.isError, JSON.stringify(result)).toBeFalsy();
    expect(searches[0]?.params).toMatchObject({ action: "read", source: "fold:1p", lines: "1-20" });
    await client.close();
  });

  it("refuses a read with `..`, an absolute path outside the source, or a source the agent cannot reach, through the real tool", async () => {
    const { token } = await seatKey();
    const client = await connect(token);
    realSearch.on = true;
    try {
      for (const args of [
        { source: "fold:1p", path: "../../etc/passwd" },
        { source: "fold:1p", path: "/etc/passwd" },
        { source: "fold:someone-elses-space", path: "READ.md" },
      ]) {
        const result = await client.callTool({ name: "context_search", arguments: { action: "read", ...args } });
        const text = JSON.stringify(result.content);
        expect(text, JSON.stringify(args)).toContain("context_search: error");
        expect(text).not.toContain("root:");
      }
    } finally {
      realSearch.on = false;
    }
    await client.close();
  });

  it("is refused once the seat is released: the next request is 401 and a call already authenticated searches nothing", async () => {
    const { token, keyId } = await seatKey();
    const principal = principalOf(keyId);
    await releaseLock(LEAD, SEAT);
    await settle();

    expect(await initialize(token, FROM_ELSEWHERE)).toBe(401);
    const inFlight = await runMcpSessionTool({
      tool: SESSION_CONTEXT_SEARCH_TOOL,
      actor: seatActor(principal),
      args: { query: "after the seat ended" },
    });
    expect(inFlight.isError).toBe(true);
    expect(inFlight.structuredContent).toMatchObject({ code: "unavailable" });
    expect(searches).toHaveLength(0);
  });
});

describe("keys that are not a live machine seat's", () => {
  it("refuses a gateway-made harness session's seat key: its session has the eh_ credential", async () => {
    const harnessSession = "agent:claude:acp:22222222-2222-4222-8222-222222222222";
    seatKeyWorld().acpAgents.set(harnessSession, "claude");
    const access = await ensureHarnessSessionKey({
      sessionKey: harnessSession,
      harness: "claude",
      deps: { listenerPort: async () => 4321, inGateway: () => true },
    });
    if (!access) {
      throw new Error("no harness session key was made");
    }
    // Live for the endpoint, refused here.
    expect(resolveApiKeyByToken(access.token)).not.toBeNull();
    expect(await initialize(access.token)).toBe(401);
  });

  it("refuses an ordinary completions key, a revoked MCP key and no key, all with the same 401", async () => {
    const completions = createApiKey({ id: mintApiKeyId(), name: "an app", scopes: ["completions"] });
    const revoked = createApiKey({
      id: mintApiKeyId(),
      name: "Claude Code (laptop)",
      scopes: ["mcp.read"],
      contactId: "contact_laptop",
    });
    revokeApiKey(revoked.record.id);

    expect([await initialize(completions.token), await initialize(revoked.token), await initialize(undefined)]).toEqual(
      [401, 401, 401],
    );
  });

  it("still takes a harness session's eh_ credential only from this machine, directly", async () => {
    const harnessSession = "agent:claude:acp:route";
    ensureHarnessSessionCredential({
      sessionKey: harnessSession,
      starterSessionKey: LEAD,
      agent: "claude",
      url: origin,
    });
    const credential = readHarnessSessionMcpAccess(harnessSession)?.token ?? ""; // secret-scan-ok: a test credential

    expect(await initialize(credential)).toBe(200);
    expect(await initialize(credential, { "x-forwarded-for": "203.0.113.7" })).toBe(401);
    expect(await initialize(credential, { host: "player-one.example.com" })).toBe(401);
  });
});
