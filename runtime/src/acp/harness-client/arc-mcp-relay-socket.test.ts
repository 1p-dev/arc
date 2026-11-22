import fs from "node:fs";
import { connect, type Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ensureHarnessSessionCredential,
  readHarnessSessionMcpAccess,
  resetHarnessSessionCredentialsForTests,
  revokeHarnessSessionCredential,
} from "../../mcp-server/harness-session/credential.js";
import type { HarnessMcpAnswer } from "../../mcp-server/harness-session/in-process.js";
import { ARC_MCP_RELAY_MAX_CONNECTIONS, ArcMcpRelaySockets } from "./arc-mcp-relay-socket.js";
import { ArcMcpRelay, type ArcMcpRelayDeps } from "./arc-mcp-relay.js";

/**
 * The gateway's own relay socket for a bridged session on this installation (`arc-mcp-relay-socket.ts`): owner-only,
 * one per session, greeting each bridge before anything else, bounded, and gone with its session.
 */

const SESSION = "agent:kimi:acp:socket-test";
let tmp = "";
const open: Array<{ sockets: ArcMcpRelaySockets; clients: Socket[] }> = [];

afterEach(async () => {
  for (const { sockets, clients } of open.splice(0)) {
    for (const client of clients) {
      client.destroy();
    }
    await sockets.closeAll();
  }
  if (tmp) {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

function setUp() {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "relay-socket-test-"));
  const sockets = new ArcMcpRelaySockets({ tmpDir: () => tmp });
  const relay = new ArcMcpRelay(SESSION, {
    answer: (async (params: { message: { id?: unknown } }): Promise<HarnessMcpAnswer> => ({
      kind: "answer",
      message: { jsonrpc: "2.0", id: params.message.id as number, result: { as: SESSION } },
    })) as ArcMcpRelayDeps["answer"],
    token: () => "eh_socket-fixture", // secret-scan-ok: a fixture, minted nowhere
    run: () => "hr_socket-fixture",
    catalogue: async () => undefined,
  });
  const clients: Socket[] = [];
  open.push({ sockets, clients });
  return { sockets, relay, clients };
}

function lines(socket: Socket): { all: () => string[]; next: (count: number) => Promise<string[]> } {
  let text = "";
  socket.on("data", (chunk) => {
    text += String(chunk);
  });
  const all = () => text.split("\n").filter(Boolean);
  return {
    all,
    next: async (count) => {
      for (let wait = 0; wait < 200 && all().length < count; wait += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      return all();
    },
  };
}

describe("the gateway's relay socket for a bridged session", () => {
  it("is a socket in a folder only this user can enter, and holds no secret on disk", async () => {
    const { sockets, relay } = setUp();
    const socketPath = await sockets.socketPath(relay);
    expect(socketPath).toBeDefined();
    const folder = path.dirname(socketPath ?? "");
    expect(fs.statSync(folder).mode & 0o777).toBe(0o700);
    expect(fs.statSync(socketPath ?? "").isSocket()).toBe(true);
    expect(fs.readdirSync(folder)).toEqual(["s"]);
    // One per session: asked again, the same socket.
    expect(await sockets.socketPath(relay)).toBe(socketPath);
  });

  it("greets each bridge first, then answers its lines as the session", async () => {
    const { sockets, relay, clients } = setUp();
    const client = connect((await sockets.socketPath(relay)) ?? "");
    clients.push(client);
    const read = lines(client);
    client.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })}\n`);
    const got = await read.next(2);
    expect(JSON.parse(got[0] ?? "null")).toEqual({});
    expect(JSON.parse(got[1] ?? "null")).toEqual({ jsonrpc: "2.0", id: 1, result: { as: SESSION } });
    expect(got.join("\n")).not.toContain("eh_");
  });

  it("serves at most its bound of bridges at once and closes any more at once", async () => {
    const { sockets, relay, clients } = setUp();
    const socketPath = (await sockets.socketPath(relay)) ?? "";
    const reads = [];
    for (let i = 0; i <= ARC_MCP_RELAY_MAX_CONNECTIONS; i += 1) {
      const client = connect(socketPath);
      client.on("error", () => {});
      clients.push(client);
      reads.push(lines(client));
      await new Promise((resolve) => client.once("connect", resolve));
    }
    const extra = clients[ARC_MCP_RELAY_MAX_CONNECTIONS];
    await new Promise((resolve) => extra?.once("close", resolve));
    expect(reads[ARC_MCP_RELAY_MAX_CONNECTIONS]?.all()).toEqual([]);
    expect(await reads[0]?.next(1)).toEqual(["{}"]);
  });

  it("goes with its session: the socket and its folder are removed, and a bridge connected to it is ended", async () => {
    const { sockets, relay, clients } = setUp();
    const socketPath = (await sockets.socketPath(relay)) ?? "";
    const client = connect(socketPath);
    clients.push(client);
    await lines(client).next(1);
    const ended = new Promise((resolve) => client.once("close", resolve));
    await sockets.close(SESSION);
    await ended;
    expect(fs.existsSync(socketPath)).toBe(false);
    expect(fs.existsSync(path.dirname(socketPath))).toBe(false);
    await expect(
      new Promise((resolve, reject) => {
        const late = connect(socketPath);
        late.once("connect", resolve);
        late.once("error", reject);
      }),
    ).rejects.toThrow();
  });

  it("removes only its own socket when a link was put beside it, and never follows one", async () => {
    const { sockets, relay } = setUp();
    const socketPath = (await sockets.socketPath(relay)) ?? "";
    const decoy = fs.mkdtempSync(path.join(tmp, "decoy-"));
    fs.writeFileSync(path.join(decoy, "keep"), "x");
    fs.symlinkSync(decoy, path.join(path.dirname(socketPath), "planted"));
    await sockets.close(SESSION);
    expect(fs.existsSync(socketPath)).toBe(false);
    expect(fs.readFileSync(path.join(decoy, "keep"), "utf8")).toBe("x");
  });
});

/**
 * Each socket is one run's (security review of lane L, M1): a harness process Arc lost track of can neither stay
 * connected after a later launch nor connect again and be answered under the later run.
 */
describe("the relay socket of a session's run", () => {
  const KEY = "agent:codex:acp:socket-run";

  afterEach(() => {
    resetHarnessSessionCredentialsForTests();
  });

  function setUpOnRegistry() {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "relay-socket-run-"));
    const sockets = new ArcMcpRelaySockets({ tmpDir: () => tmp });
    const asked: string[] = [];
    const relay = new ArcMcpRelay(KEY, {
      answer: (async (params: {
        sessionKey: string;
        message: { id?: unknown };
        harnessRun?: string;
      }): Promise<HarnessMcpAnswer> => {
        asked.push(params.harnessRun ?? "");
        return readHarnessSessionMcpAccess(params.sessionKey)?.harnessRun === params.harnessRun
          ? { kind: "answer", message: { jsonrpc: "2.0", id: params.message.id as number, result: {} } }
          : { kind: "none" };
      }) as ArcMcpRelayDeps["answer"],
      catalogue: async () => undefined,
    });
    const clients: Socket[] = [];
    open.push({ sockets, clients });
    return { sockets, relay, clients, asked };
  }

  const ping = (id: number) => `${JSON.stringify({ jsonrpc: "2.0", id, method: "ping" })}\n`;

  it("gives a stale bridge that connects again after a new run nothing, and closes the earlier socket at the next launch", async () => {
    ensureHarnessSessionCredential({ sessionKey: KEY, starterSessionKey: "agent:main:main", agent: "codex" });
    const { sockets, relay, clients, asked } = setUpOnRegistry();
    const first = (await sockets.socketPath(relay)) ?? "";
    const earlier = connect(first);
    clients.push(earlier);
    const earlierRead = lines(earlier);
    earlier.write(ping(1));
    expect(await earlierRead.next(2)).toHaveLength(2);

    // The manager let the runtime go, and the next start minted again: another run.
    revokeHarnessSessionCredential(KEY);
    ensureHarnessSessionCredential({ sessionKey: KEY, starterSessionKey: "agent:main:main", agent: "codex" });

    // Before the next launch, the lost process's bridge connects again: greeted, then ended at its first line.
    const stale = connect(first);
    stale.on("error", () => {});
    clients.push(stale);
    const staleRead = lines(stale);
    const staleClosed = new Promise((resolve) => stale.once("close", resolve));
    stale.write(ping(2));
    await staleClosed;
    expect(staleRead.all()).toEqual(["{}"]);
    expect(asked).toHaveLength(1);

    // The next launch gets a socket of its own, and the earlier one closes with what is still connected to it.
    const earlierClosed = new Promise((resolve) => earlier.once("close", resolve));
    const second = (await sockets.socketPath(relay)) ?? "";
    expect(second).not.toBe(first);
    await earlierClosed;
    expect(fs.existsSync(first)).toBe(false);
    await expect(
      new Promise((resolve, reject) => {
        const late = connect(first);
        late.once("connect", resolve);
        late.once("error", reject);
      }),
    ).rejects.toThrow();
    const fresh = connect(second);
    clients.push(fresh);
    const freshRead = lines(fresh);
    fresh.write(ping(3));
    expect((await freshRead.next(2)).map((text) => JSON.parse(text))).toEqual([
      {},
      { jsonrpc: "2.0", id: 3, result: {} },
    ]);
    // The same run asks for the same socket.
    expect(await sockets.socketPath(relay)).toBe(second);
  });
});
