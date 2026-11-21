// A harness agent's session on a computer paired through Sidekick (plan `harness-agents`, decisions 10, 11, 14 and
// 17), run through Arc's client against the stand-in adapter, with a transport that stands in for the Sidekick
// stream: it starts the adapter here and holds its key files in a folder of the test's.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HarnessComputerFacts } from "../../agents/harness-permissions/index.js";
import {
  CLAUDE_HARNESS,
  CODEX_HARNESS,
  type HarnessDefinition,
  KIMI_HARNESS,
  OPENCODE_HARNESS,
  PI_HARNESS,
} from "../../canon/harnesses/index.js";
import {
  ensureHarnessSessionCredential,
  resetHarnessSessionCredentialsForTests,
} from "../../mcp-server/harness-session/credential.js";
import {
  holdHarnessSessionKey,
  recordHarnessSessionRoute,
  resetHarnessSessionKeysForTests,
} from "../../seat-keys/harness-session-registry.js";
import { hasHarnessKeyFileSink, resetHarnessKeyFileSinksForTests } from "../../vault/harness-key-files-remote.js";
import type { AcpRuntimeComputer, AcpRuntimeEvent, AcpRuntimeHandle } from "../runtime/types.js";
import { ArcHarnessRuntime } from "./runtime.js";
import { LocalProcessTransport } from "./transport-local.js";
import type { AcpLaunch, AcpTransport } from "./transport.js";

const FAKE_AGENT = path.join(path.dirname(fileURLToPath(import.meta.url)), "test-fixtures", "fake-acp-agent.mjs");
const ENDPOINT_KEY = "ehk-computer-endpoint-key-fixture"; // secret-scan-ok: a fixture, no real key
const PUBLIC = {
  anthropic: "https://arc.example.com/proxy/anthropic",
  openai: "https://arc.example.com/proxy/openai/v1",
};

let dir: string;
let logPath: string;
let home: string;
let runtime: ArcHarnessRuntime;
let facts: HarnessComputerFacts;
const launches: Array<{ where: "computer" | "here"; launch: AcpLaunch }> = [];
const relay = vi.fn(async (_params: { sessionKey: string }) => ({ result: { tools: [{ name: "manager_respond" }] } }));

type Logged = { pid: number; method: string; params: Record<string, unknown> };

function logged(method: string): Logged[] {
  const lines = fs.existsSync(logPath) ? fs.readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean) : [];
  return lines.map((line) => JSON.parse(line) as Logged).filter((entry) => entry.method === method);
}

function recording(where: "computer" | "here", inner: AcpTransport, keys?: string): AcpTransport {
  return {
    open: async (launch) => {
      launches.push({ where, launch });
      const channel = await inner.open(launch);
      return keys
        ? {
            ...channel,
            keyFiles: {
              putKey: async (name, data) => {
                fs.writeFileSync(path.join(keys, name), data, { mode: 0o600 });
                return path.join(keys, name);
              },
              removeKey: async (name) => {
                fs.rmSync(path.join(keys, name), { force: true });
                return true;
              },
            },
          }
        : channel;
    },
  };
}

function fake(definition: HarnessDefinition): HarnessDefinition {
  return { ...definition, acp: { ...definition.acp, command: `${process.execPath} ${FAKE_AGENT} --log ${logPath}` } };
}

async function collect(events: AsyncIterable<AcpRuntimeEvent>): Promise<AcpRuntimeEvent[]> {
  const out: AcpRuntimeEvent[] = [];
  for await (const event of events) {
    out.push(event);
  }
  return out;
}

async function turn(handle: AcpRuntimeHandle, text: string): Promise<AcpRuntimeEvent[]> {
  return await collect(runtime.runTurn({ handle, text, mode: "prompt", requestId: "r" }));
}

const SAMS: AcpRuntimeComputer = { name: "sams-server", nodeId: "node-1", reach: "folder" };

async function onComputer(sessionKey: string, computer: AcpRuntimeComputer = SAMS, agent = "claude") {
  return await runtime.ensureSession({ sessionKey, agent, mode: "persistent", computer });
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "p1-arc-computer-"));
  logPath = path.join(dir, "agent.jsonl");
  home = path.join(dir, "computer-home", ".player-one", "agents", "robin");
  fs.mkdirSync(home, { recursive: true });
  const keys = path.join(dir, "computer-keys");
  fs.mkdirSync(keys);
  launches.length = 0;
  relay.mockClear();
  facts = { connected: true, platform: "linux", displayName: "Sam's server" };
  resetHarnessSessionKeysForTests();
  resetHarnessSessionCredentialsForTests();
  resetHarnessKeyFileSinksForTests();
  const local = new LocalProcessTransport();
  runtime = new ArcHarnessRuntime({
    definitionOf: (agent) => {
      const definition = {
        claude: CLAUDE_HARNESS,
        codex: CODEX_HARNESS,
        kimi: KIMI_HARNESS,
        opencode: OPENCODE_HARNESS,
        pi: PI_HARNESS,
      }[agent ?? ""];
      return definition ? fake(definition) : undefined;
    },
    transport: recording("here", local),
    prepareOwnLogin: async () => {},
    sharedProcessCwd: () => dir,
    idleMs: 50,
    computer: {
      transport: () => recording("computer", local, keys),
      facts: () => facts,
      publicEndpoints: () => PUBLIC,
      ensureHome: async () => home,
    },
    relayMcp: relay,
  });
});

afterEach(async () => {
  await runtime.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("a harness agent's session on its paired computer", () => {
  it("runs in the agent's folder there, in Claude Code's sandbox, reading only the project's settings", async () => {
    const handle = await onComputer("agent:robin:acp:a");
    expect(handle.cwd).toBeUndefined();
    expect((await turn(handle, "hello")).at(-1)).toEqual({ type: "done", stopReason: "end_turn" });
    const opened = logged("session/new")[0]?.params;
    expect(opened?.cwd).toBe(home);
    expect(opened).toMatchObject({
      _meta: { claudeCode: { options: { settings: { sandbox: { enabled: true } }, settingSources: ["project"] } } },
    });
    expect(opened?.additionalDirectories).toBeUndefined();
    // Started over the computer's transport, with nothing of this installation's environment.
    expect(launches.map((entry) => entry.where)).toEqual(["computer"]);
    expect(launches[0]?.launch.env.PATH).toBeUndefined();
    expect(launches[0]?.launch.cwd).toBe(path.join(dir, "computer-home", ".player-one"));
    expect((await runtime.getStatus({ handle })).backendSessionId).toBeDefined();
  });

  it("serves Arc's MCP inside the ACP connection, with no bridge and no credential sent to the computer", async () => {
    const sessionKey = "agent:robin:acp:mcp";
    ensureHarnessSessionCredential({ sessionKey, agent: "claude", url: "http://127.0.0.1:18789/mcp" });
    const handle = await onComputer(sessionKey);
    const events = await turn(handle, "#mcp");
    expect(events).toContainEqual(
      // The ACP answer is the inner MCP outcome itself (MCP-over-ACP's `{ result }`).
      expect.objectContaining({ type: "text_delta", text: 'mcp {"result":{"tools":[{"name":"manager_respond"}]}}' }),
    );
    const servers = logged("session/new")[0]?.params.mcpServers as Array<Record<string, unknown>>;
    expect(servers).toEqual([{ type: "acp", name: "player-one", serverId: expect.stringMatching(/^player-one:/u) }]);
    expect(relay).toHaveBeenCalledWith(expect.objectContaining({ sessionKey }));
    expect(fs.readFileSync(logPath, "utf8")).not.toMatch(/eh_[A-Za-z0-9_-]{20,}/u);
  });

  it("answers an MCP request for a server id the session was not given as unavailable", async () => {
    const sessionKey = "agent:robin:acp:forged";
    ensureHarnessSessionCredential({ sessionKey, agent: "claude", url: "http://127.0.0.1:18789/mcp" });
    const events = await turn(await onComputer(sessionKey), "#mcp-forged");
    const answer = events.find((event) => event.type === "text_delta" && event.text.startsWith("mcp "));
    expect((answer as { text: string }).text).toContain("-33001");
    expect(relay).not.toHaveBeenCalled();
  });

  // Decision 11: no key that opens Arc's tools may sit on a computer, so a harness that cannot take the MCP inside its
  // ACP connection gets none there, and its credential never leaves the gateway.
  it("gives Codex, Kimi Code, OpenCode and Pi no Arc MCP there, and sends no credential to the computer", async () => {
    for (const agent of ["codex", "kimi", "opencode", "pi"]) {
      const sessionKey = `agent:${agent}:acp:on-computer`;
      ensureHarnessSessionCredential({ sessionKey, agent, url: "http://127.0.0.1:18789/mcp" });
      const handle = await onComputer(sessionKey, { ...SAMS, reach: "computer" }, agent);
      expect((await turn(handle, "hello")).at(-1), agent).toEqual({ type: "done", stopReason: "end_turn" });
      expect(runtime.sessionHasPlayerOneMcp({ handle }), agent).toBe(false);
      const servers = logged("session/new").at(-1)?.params.mcpServers as Array<{ name: string }>;
      expect(
        servers.map((server) => server.name),
        agent,
      ).not.toContain("player-one");
    }
    expect(fs.readFileSync(logPath, "utf8")).not.toMatch(/eh_[A-Za-z0-9_-]{20,}/u);
    expect(JSON.stringify(launches)).not.toMatch(/eh_[A-Za-z0-9_-]{20,}|P1_ARC_MCP_AUTH_FILE|p1mcp-/u);
  });

  it("calls the models at this installation's public address, with the session's own key", async () => {
    const sessionKey = "agent:robin:acp:routed";
    holdHarnessSessionKey({
      keyId: "k1",
      sessionKey,
      harness: "claude",
      access: { token: ENDPOINT_KEY, endpoints: { anthropic: "http://127.0.0.1:9/proxy/anthropic" } }, // secret-scan-ok: the fixture above
    });
    await turn(await onComputer(sessionKey), "hello");
    const meta = logged("session/new")[0]?.params._meta as { claudeCode: { options: { env: Record<string, string> } } };
    expect(meta.claudeCode.options.env.ANTHROPIC_BASE_URL).toBe(PUBLIC.anthropic);
    expect(meta.claudeCode.options.env.ANTHROPIC_AUTH_TOKEN).toBe(ENDPOINT_KEY);
    expect(JSON.stringify(launches)).not.toContain(ENDPOINT_KEY);
  });

  it("registers its key files with the Vault at the ensure, before anything opens, and lets them go at the close", async () => {
    const sessionKey = "agent:robin:acp:keys";
    const handle = await onComputer(sessionKey);
    expect(hasHarnessKeyFileSink(sessionKey)).toBe(true);
    expect(launches).toEqual([]);
    await runtime.close({ handle, reason: "test" });
    expect(hasHarnessKeyFileSink(sessionKey)).toBe(false);
  });

  it("shares one adapter on the computer between two sessions there, and none with this installation", async () => {
    await turn(await onComputer("agent:robin:acp:s1"), "hello");
    await turn(await onComputer("agent:robin:acp:s2"), "hello");
    const here = await runtime.ensureSession({
      sessionKey: "agent:claude:acp:here",
      agent: "claude",
      mode: "persistent",
      cwd: dir,
    });
    await turn(here, "hello");
    expect(launches.map((entry) => entry.where)).toEqual(["computer", "here"]);
    expect(new Set(logged("session/new").map((entry) => entry.pid)).size).toBe(2);
  });

  it("refuses with a sentence, before starting anything there: Windows, and folder reach with no sandbox", async () => {
    facts = { ...facts, platform: "win32" };
    await expect(turn(await onComputer("agent:robin:acp:win"), "hello")).rejects.toThrow(/cmd\.exe/u);
    facts = { ...facts, platform: "freebsd" };
    await expect(turn(await onComputer("agent:robin:acp:bsd"), "hello")).rejects.toThrow(/change anything/u);
    facts = { connected: false };
    await expect(turn(await onComputer("agent:robin:acp:off"), "hello")).rejects.toThrow(/not connected/u);
    expect(launches).toEqual([]);
  });

  it("refuses a harness that reads Arc's endpoint from a home Arc writes on this installation", async () => {
    const sessionKey = "agent:robin:acp:codex";
    recordHarnessSessionRoute(sessionKey, true);
    holdHarnessSessionKey({
      keyId: "k2",
      sessionKey,
      harness: "codex",
      access: { token: ENDPOINT_KEY, endpoints: { openai: "http://127.0.0.1:9/proxy/openai/v1" } }, // secret-scan-ok: the fixture above
    });
    const handle = await onComputer(sessionKey, { ...SAMS, reach: "computer" }, "codex");
    await expect(turn(handle, "hello")).rejects.toThrow(/settings home/u);
    expect(launches.filter((entry) => entry.where === "computer").map((entry) => entry.launch.command)).toEqual([]);
  });

  // Security review of arc/ha-int 60122f12a3, H3: approve-all answered a folder session's way out of its folder.
  it("refuses a folder session's call that names no place in its folder, and approves it with computer reach", async () => {
    const picked = async (sessionKey: string, computer: AcpRuntimeComputer) => {
      const events = await turn(await onComputer(sessionKey, computer), "#permission");
      return (
        events.find((event) => event.type === "text_delta" && event.text.startsWith("picked ")) as { text: string }
      ).text;
    };
    expect(await picked("agent:robin:acp:folder", SAMS)).toContain('"optionId":"no"');
    expect(await picked("agent:robin:acp:whole", { ...SAMS, reach: "computer" })).toContain('"optionId":"once"');
  });

  // Security review M4: computer reach's ask-for-nothing mode kept the read-only rule from ever reading a prompt.
  it("keeps a read-only session on computer reach out of bypassPermissions", async () => {
    const handle = await runtime.ensureSession({
      sessionKey: "agent:robin:acp:ro",
      agent: "claude",
      mode: "persistent",
      computer: { ...SAMS, reach: "computer" },
      readOnly: true,
    });
    await turn(handle, "hello");
    expect(logged("session/set_mode").map((entry) => entry.params.modeId)).not.toContain("bypassPermissions");
  });
});

describe("a session the runtime no longer holds", () => {
  // Security review L14: opened from its handle alone it ran with read-only off, no MCP list and no hand-over.
  it("is refused rather than opened from its handle with the least safe defaults", async () => {
    const handle = await onComputer("agent:robin:acp:gone");
    await runtime.close({ handle, reason: "test" });
    await expect(turn(handle, "hello")).rejects.toMatchObject({ code: "ACP_SESSION_INIT_FAILED" });
    expect(launches).toEqual([]);
  });
});
