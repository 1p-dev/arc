/**
 * Chunk 14 pin: the `observe.*` runtime methods at their RPC boundary. Written
 * against the plugin implementation (`plugin/src/rpc/observe.ts`) and repointed,
 * unchanged, at the core handler map it became.
 *
 * Rewritten on 2026-09-14 for two operator rulings, and it absorbed
 * `observe-workspaces.test.ts` (workspace discovery) when the first of them
 * made that file's subject disappear:
 *
 *  - captures are read from the agent's own STATE directory
 *    (`<stateDir>/agents/<id>/prompt-capture/`), not from its workspace, so
 *    there is no workspace roster to walk, no shared workspace to de-duplicate
 *    and no directory fallback. What survived from the workspace file is what
 *    still means something: attribution by session key (a capture names the
 *    agent it belongs to), the agentId filter, and reading one agent's capture
 *    back by hash.
 *  - both methods are behind `diagnostics.promptCapture`, off by default, and
 *    refuse rather than report an empty instance.
 *
 * What is pinned beyond that is the contract the /observe page reads: the
 * pagination envelope, the agent-level "latest" row, and the failure strings.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { promptCaptureDir } from "../../runtime/src/agents/prompt-config/capture.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../../runtime/src/config/io.js";
import { observeHandlers } from "../../runtime/src/gateway/server-methods/observe.js";

type RpcHandler = (req: { params?: Record<string, unknown>; respond: Function }) => Promise<void>;

let stateDir: string;
let handlers: Record<string, RpcHandler>;
const savedEnv = new Map<string, string | undefined>();

/** A 32-hex capture file name, the only session shape the writer produces. */
function hash(seed: string): string {
  return crypto.createHash("sha256").update(seed).digest("hex").slice(0, 32);
}

function capture(over: Record<string, unknown> = {}) {
  return {
    capturedAt: 1000,
    historyCount: 4,
    model: "claude-opus-4-8",
    provider: "anthropic",
    sessionKey: "agent:main:web:one",
    inputTokens: 120,
    outputTokens: 30,
    tools: [{ name: "read" }, { name: "edit" }],
    systemPrompt: "you are Ada",
    ...over,
  };
}

function writeCapture(agentId: string, name: string, body: unknown) {
  const dir = promptCaptureDir(agentId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), typeof body === "string" ? body : JSON.stringify(body), "utf-8");
}

function setSwitch(enabled: boolean): void {
  setRuntimeConfigSnapshot({
    diagnostics: { promptCapture: enabled },
  } as never);
}

async function call(name: string, params: Record<string, unknown> = {}): Promise<any> {
  let response: any;
  await handlers[name]({
    params,
    respond: (ok: boolean, payload: unknown) => {
      response = { ok, payload };
    },
  });
  return response;
}

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "platform-observe-"));
  for (const key of ["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_CONFIG_PATH", "HOME", "USERPROFILE"]) {
    savedEnv.set(key, process.env[key]);
  }
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  process.env.PLAYER_ONE_CONFIG_PATH = path.join(stateDir, "1p.json");
  process.env.HOME = stateDir;
  process.env.USERPROFILE = stateDir;
  fs.writeFileSync(process.env.PLAYER_ONE_CONFIG_PATH, `${JSON.stringify({ agents: { list: [] } })}\n`, "utf-8");
  setSwitch(true);
  handlers = {};
  // The plugin registered these through api.registerGatewayMethod; they are a
  // core handler map now, so the install keeps the registration shape.
  for (const [name, handler] of Object.entries(observeHandlers)) {
    handlers[name] = handler as RpcHandler;
  }
});

afterEach(() => {
  clearRuntimeConfigSnapshot();
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv.clear();
  fs.rmSync(stateDir, { recursive: true, force: true });
});

describe("observe.sessions.list", () => {
  it("registers exactly the three observe methods", () => {
    // observe.enabled answers the prompt-capture flag so the UI stops
    // pulling the whole config for it (876cc079f).
    expect(Object.keys(handlers).sort()).toEqual(["observe.enabled", "observe.session.get", "observe.sessions.list"]);
  });

  it("summarises a capture without putting the prompt on the wire", async () => {
    writeCapture("main", `${hash("abc123")}.json`, capture());
    const response = await call("observe.sessions.list");

    expect(response.ok).toBe(true);
    expect(response.payload.sessions).toEqual([
      {
        agentId: "main",
        fileHash: hash("abc123"),
        sessionKey: "agent:main:web:one",
        capturedAt: 1000,
        provider: "anthropic",
        model: "claude-opus-4-8",
        inputTokens: 120,
        outputTokens: 30,
        // The tool ARRAY is counted, never sent -- the list is metadata only,
        // and the system prompt never leaves the disk on this call.
        toolCount: 2,
        historyCount: 4,
        isLatest: false,
      },
    ]);
  });

  it("answers newest first, with the pagination envelope the page reads", async () => {
    writeCapture("main", `${hash("old")}.json`, capture({ capturedAt: 10 }));
    writeCapture("main", `${hash("mid")}.json`, capture({ capturedAt: 20 }));
    writeCapture("main", `${hash("new")}.json`, capture({ capturedAt: 30 }));

    const page = await call("observe.sessions.list", { limit: 2, offset: 0 });
    expect(page.payload).toMatchObject({ total: 3, limit: 2, offset: 0 });
    expect(page.payload.sessions.map((s: any) => s.capturedAt)).toEqual([30, 20]);

    const second = await call("observe.sessions.list", { limit: 2, offset: 2 });
    expect(second.payload.sessions.map((s: any) => s.capturedAt)).toEqual([10]);
    // total is the whole population, not the page.
    expect(second.payload.total).toBe(3);
  });

  it("defaults to the first fifty when the caller says nothing", async () => {
    writeCapture("main", `${hash("one")}.json`, capture());
    const response = await call("observe.sessions.list");
    expect(response.payload).toMatchObject({ limit: 50, offset: 0, total: 1 });
  });

  it("adds the agent-level latest capture as its own row, tagged", async () => {
    writeCapture("main", `${hash("abc")}.json`, capture({ capturedAt: 5 }));
    writeCapture("main", "latest.json", capture({ capturedAt: 9 }));

    const response = await call("observe.sessions.list");
    expect(response.payload.total).toBe(2);
    const latest = response.payload.sessions.find((s: any) => s.isLatest);
    // The sentinel hash is the contract observe.session.get takes back.
    expect(latest).toMatchObject({ fileHash: "__latest__", capturedAt: 9 });
  });

  it("skips a malformed capture, and anything that is not one of our names", async () => {
    writeCapture("main", `${hash("good")}.json`, capture());
    writeCapture("main", `${hash("broken")}.json`, "{ not json");
    writeCapture("main", `${hash("nots")}.json`, capture({ capturedAt: "nope" }));
    writeCapture("main", "notes.md", "an operator's own note");
    writeCapture("main", "something-else.json", capture({ capturedAt: 4000 }));

    const response = await call("observe.sessions.list");
    expect(response.ok).toBe(true);
    expect(response.payload.total).toBe(1);
  });

  it("walks every agent that has a state directory, and attributes by session key", async () => {
    // A capture names the agent it belongs to in its session key; the
    // directory it sits in is only the fallback. This is what the shared
    // workspace case used to prove, and it still holds per agent directory.
    writeCapture(
      "coordinator",
      `${hash("c1")}.json`,
      capture({ capturedAt: 30, sessionKey: "agent:coordinator:main" }),
    );
    writeCapture("main", `${hash("m1")}.json`, capture({ capturedAt: 20, sessionKey: "agent:main:main" }));
    writeCapture("main", `${hash("v1")}.json`, capture({ capturedAt: 10, sessionKey: "agent:voice:main" }));

    const response = await call("observe.sessions.list");
    expect(response.payload.total).toBe(3);
    expect(response.payload.sessions.map((s: any) => s.agentId)).toEqual(["coordinator", "main", "voice"]);
  });

  it("filters to one agent by its session key, not by the file's directory", async () => {
    writeCapture("main", `${hash("m1")}.json`, capture({ capturedAt: 20, sessionKey: "agent:main:main" }));
    writeCapture("voice", `${hash("v1")}.json`, capture({ capturedAt: 10, sessionKey: "agent:voice:main" }));

    const response = await call("observe.sessions.list", { agentId: "voice" });
    expect(response.payload.total).toBe(1);
    expect(response.payload.sessions[0]).toMatchObject({
      agentId: "voice",
      fileHash: hash("v1"),
    });
  });

  it("answers an empty page, not an error, when there is nothing to enumerate", async () => {
    const response = await call("observe.sessions.list");
    expect(response).toEqual({
      ok: true,
      payload: { sessions: [], total: 0, limit: 50, offset: 0 },
    });
  });

  it("refuses an agentId that is not one, rather than joining it into a path", async () => {
    const response = await call("observe.sessions.list", {
      agentId: "../../etc",
    });
    expect(response).toEqual({
      ok: false,
      payload: {
        error: "invalid_agent_id",
        message: "agentId is not an agent id",
      },
    });
  });

  it("refuses while prompt capture is off, and answers once it is on", async () => {
    writeCapture("main", `${hash("one")}.json`, capture());
    setSwitch(false);
    expect(await call("observe.sessions.list")).toEqual({
      ok: false,
      payload: {
        error: "prompt_capture_disabled",
        message: "prompt capture is off (diagnostics.promptCapture)",
      },
    });
    // CONTROL: the same fixture answers with the switch on, so the refusal is
    // the switch and not an empty directory.
    setSwitch(true);
    expect((await call("observe.sessions.list")).payload.total).toBe(1);
  });
});

describe("observe.session.get", () => {
  it("returns the whole capture, which the list deliberately does not", async () => {
    const body = capture();
    writeCapture("main", `${hash("abc123")}.json`, body);
    const response = await call("observe.session.get", {
      agentId: "main",
      fileHash: hash("abc123"),
    });
    expect(response).toEqual({
      ok: true,
      payload: { capture: body, agentId: "main", fileHash: hash("abc123") },
    });
  });

  it("resolves the __latest__ sentinel to the agent-level file", async () => {
    const body = capture({ capturedAt: 77 });
    writeCapture("main", "latest.json", body);
    const response = await call("observe.session.get", {
      agentId: "main",
      fileHash: "__latest__",
    });
    expect(response.payload.capture).toEqual(body);
  });

  it("reads the requested agent's own directory", async () => {
    writeCapture("coordinator", `${hash("c1")}.json`, capture({ sessionKey: "agent:coordinator:main" }));
    const response = await call("observe.session.get", {
      agentId: "coordinator",
      fileHash: hash("c1"),
    });
    expect(response.ok).toBe(true);
    expect(response.payload.capture.sessionKey).toBe("agent:coordinator:main");
  });

  it("refuses a request missing either parameter with a stable string", async () => {
    const expected = {
      ok: false,
      payload: {
        error: "missing_params",
        message: "agentId and fileHash required",
      },
    };
    expect(await call("observe.session.get", {})).toEqual(expected);
    expect(await call("observe.session.get", { agentId: "main" })).toEqual(expected);
    expect(await call("observe.session.get", { fileHash: "abc" })).toEqual(expected);
  });

  it("names the pair it could not find", async () => {
    const missing = hash("nope");
    const response = await call("observe.session.get", {
      agentId: "main",
      fileHash: missing,
    });
    expect(response).toEqual({
      ok: false,
      payload: {
        error: "not_found",
        message: `no capture for main/${missing}`,
      },
    });
  });

  it("takes only the two file shapes this feature writes", async () => {
    // A path from the wire never reaches join unchecked.
    for (const fileHash of ["../../../etc/passwd", "nope", "ABC", `${hash("a")}x`.slice(0, 33)]) {
      const response = await call("observe.session.get", {
        agentId: "main",
        fileHash,
      });
      expect(response.payload.error).toBe("not_found");
    }
    const bad = await call("observe.session.get", {
      agentId: "../main",
      fileHash: "__latest__",
    });
    expect(bad.payload.error).toBe("invalid_agent_id");
  });

  it("refuses while prompt capture is off, and answers once it is on", async () => {
    const body = capture();
    writeCapture("main", `${hash("abc123")}.json`, body);
    setSwitch(false);
    expect(
      await call("observe.session.get", {
        agentId: "main",
        fileHash: hash("abc123"),
      }),
    ).toEqual({
      ok: false,
      payload: {
        error: "prompt_capture_disabled",
        message: "prompt capture is off (diagnostics.promptCapture)",
      },
    });
    setSwitch(true);
    expect(
      (
        await call("observe.session.get", {
          agentId: "main",
          fileHash: hash("abc123"),
        })
      ).payload.capture,
    ).toEqual(body);
  });
});
