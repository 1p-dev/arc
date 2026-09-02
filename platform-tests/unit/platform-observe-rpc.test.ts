/**
 * Chunk 14 pin: the `observe.*` gateway methods at their RPC boundary. Written
 * against the plugin implementation (`plugin/src/rpc/observe.ts`) and repointed,
 * unchanged, at the core handler map it became.
 *
 * `platform-tests/unit/observe-workspaces.test.ts` covers workspace DISCOVERY -- custom
 * paths, shared workspaces, per-agent attribution. What had no coverage is the
 * contract the /observe page actually reads: the pagination envelope, the
 * agent-level "latest" row, the roster fallback, and all four failure strings.
 * Those are what a move has to preserve, so they are written down before it.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const workspaceMocks = vi.hoisted(() => ({ list: vi.fn(), resolve: vi.fn() }));
const pathMocks = vi.hoisted(() => ({ resolveEasyWorkspacesDir: vi.fn() }));

vi.mock("../../runtime/src/agents/registry/agent-workspace.js", () => ({
  listConfiguredAgentWorkspaces: workspaceMocks.list,
  resolveAgentWorkspaceDir: workspaceMocks.resolve,
}));

// The double names the module the code IMPORTS -- the canon resolver itself.
// Written first against the plugin, which reached the workspaces root through
// `easy/plugin-sdk/easy-paths`. That seam exposes `getWorkspacesDir` as a const
// arrow rather than a re-export, so it captures the resolver at load and a
// double of `canon/paths.js` was inert against it. The moved handler calls the
// resolver directly, so the double follows it: left on the old seam it would
// now be the inert one, and the fallback case below would pass for the wrong
// reason against the real filesystem.
vi.mock("../../runtime/src/canon/paths.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveEasyWorkspacesDir: pathMocks.resolveEasyWorkspacesDir,
}));

import { observeHandlers } from "../../runtime/src/gateway/server-methods/observe.js";

type RpcHandler = (req: { params?: Record<string, unknown>; respond: Function }) => Promise<void>;

let root: string;
let workspace: string;
let handlers: Record<string, RpcHandler>;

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
    ...over,
  };
}

function writeCapture(dir: string, name: string, body: Record<string, unknown>) {
  fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
  fs.writeFileSync(path.join(dir, name), JSON.stringify(body), "utf-8");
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
  root = fs.mkdtempSync(path.join(os.tmpdir(), "platform-observe-"));
  workspace = path.join(root, "main");
  fs.mkdirSync(workspace, { recursive: true });
  workspaceMocks.list.mockReset().mockResolvedValue([{ agentId: "main", workspaceDir: workspace }]);
  workspaceMocks.resolve.mockReset().mockResolvedValue(workspace);
  pathMocks.resolveEasyWorkspacesDir.mockReset().mockReturnValue(path.join(root, "workspaces"));
  handlers = {};
  // The plugin registered these through api.registerGatewayMethod; they are a
  // core handler map now, so the install keeps the registration shape.
  for (const [name, handler] of Object.entries(observeHandlers)) {
    handlers[name] = handler as RpcHandler;
  }
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("observe.sessions.list", () => {
  it("registers exactly the two observe methods", () => {
    expect(Object.keys(handlers).sort()).toEqual(["observe.session.get", "observe.sessions.list"]);
  });

  it("summarises a capture without putting the prompt on the wire", async () => {
    writeCapture(workspace, "captures/abc123.json", capture());
    const response = await call("observe.sessions.list");

    expect(response.ok).toBe(true);
    expect(response.payload.sessions).toEqual([
      {
        agentId: "main",
        fileHash: "abc123",
        sessionKey: "agent:main:web:one",
        capturedAt: 1000,
        provider: "anthropic",
        model: "claude-opus-4-8",
        inputTokens: 120,
        outputTokens: 30,
        // The tool ARRAY is counted, never sent -- the list is metadata only.
        toolCount: 2,
        historyCount: 4,
        isLatest: false,
      },
    ]);
  });

  it("answers newest first, with the pagination envelope the page reads", async () => {
    writeCapture(workspace, "captures/old.json", capture({ capturedAt: 10 }));
    writeCapture(workspace, "captures/mid.json", capture({ capturedAt: 20 }));
    writeCapture(workspace, "captures/new.json", capture({ capturedAt: 30 }));

    const page = await call("observe.sessions.list", { limit: 2, offset: 0 });
    expect(page.payload).toMatchObject({ total: 3, limit: 2, offset: 0 });
    expect(page.payload.sessions.map((s: any) => s.capturedAt)).toEqual([30, 20]);

    const second = await call("observe.sessions.list", { limit: 2, offset: 2 });
    expect(second.payload.sessions.map((s: any) => s.capturedAt)).toEqual([10]);
    // total is the whole population, not the page.
    expect(second.payload.total).toBe(3);
  });

  it("defaults to the first fifty when the caller says nothing", async () => {
    writeCapture(workspace, "captures/one.json", capture());
    const response = await call("observe.sessions.list");
    expect(response.payload).toMatchObject({ limit: 50, offset: 0, total: 1 });
  });

  it("adds the agent-level latest capture as its own row, tagged", async () => {
    writeCapture(workspace, "captures/abc.json", capture({ capturedAt: 5 }));
    writeCapture(workspace, ".prompt-capture.json", capture({ capturedAt: 9 }));

    const response = await call("observe.sessions.list");
    expect(response.payload.total).toBe(2);
    const latest = response.payload.sessions.find((s: any) => s.isLatest);
    // The sentinel hash is the contract observe.session.get takes back.
    expect(latest).toMatchObject({ fileHash: "__latest__", capturedAt: 9 });
  });

  it("skips a malformed or unparseable capture rather than failing the page", async () => {
    writeCapture(workspace, "captures/good.json", capture());
    fs.writeFileSync(path.join(workspace, "captures", "broken.json"), "{ not json", "utf-8");
    writeCapture(workspace, "captures/no-timestamp.json", capture({ capturedAt: "nope" }));
    fs.writeFileSync(path.join(workspace, "captures", "ignored.txt"), "x", "utf-8");

    const response = await call("observe.sessions.list");
    expect(response.ok).toBe(true);
    expect(response.payload.total).toBe(1);
  });

  it("falls back to enumerating the workspaces root when the roster is empty", async () => {
    // The recovery path: registrations unreadable, so directories are scanned.
    workspaceMocks.list.mockResolvedValue([]);
    const workspacesRoot = path.join(root, "workspaces");
    writeCapture(path.join(workspacesRoot, "main"), "captures/x.json", capture());

    const response = await call("observe.sessions.list");
    expect(response.ok).toBe(true);
    expect(response.payload.total).toBe(1);
  });

  it("answers an empty page, not an error, when there is nothing to enumerate", async () => {
    workspaceMocks.list.mockResolvedValue([]);
    const response = await call("observe.sessions.list");
    expect(response).toEqual({
      ok: true,
      payload: { sessions: [], total: 0, limit: 50, offset: 0 },
    });
  });

  it("reports a scan failure with its stable code", async () => {
    workspaceMocks.list.mockRejectedValue(new Error("roster unreadable"));
    pathMocks.resolveEasyWorkspacesDir.mockImplementation(() => {
      throw new Error("roster unreadable");
    });
    const response = await call("observe.sessions.list");
    expect(response.ok).toBe(false);
    expect(response.payload).toEqual({
      error: "observe_list_failed",
      message: "roster unreadable",
    });
  });
});

describe("observe.session.get", () => {
  it("returns the whole capture, which the list deliberately does not", async () => {
    const body = capture();
    writeCapture(workspace, "captures/abc123.json", body);
    const response = await call("observe.session.get", { agentId: "main", fileHash: "abc123" });
    expect(response).toEqual({
      ok: true,
      payload: { capture: body, agentId: "main", fileHash: "abc123" },
    });
  });

  it("resolves the __latest__ sentinel to the agent-level file", async () => {
    const body = capture({ capturedAt: 77 });
    writeCapture(workspace, ".prompt-capture.json", body);
    const response = await call("observe.session.get", {
      agentId: "main",
      fileHash: "__latest__",
    });
    expect(response.payload.capture).toEqual(body);
  });

  it("refuses a request missing either parameter with a stable string", async () => {
    const expected = {
      ok: false,
      payload: { error: "missing_params", message: "agentId and fileHash required" },
    };
    expect(await call("observe.session.get", {})).toEqual(expected);
    expect(await call("observe.session.get", { agentId: "main" })).toEqual(expected);
    expect(await call("observe.session.get", { fileHash: "abc" })).toEqual(expected);
  });

  it("names the pair it could not find", async () => {
    const response = await call("observe.session.get", { agentId: "main", fileHash: "nope" });
    expect(response).toEqual({
      ok: false,
      payload: { error: "not_found", message: "no capture for main/nope" },
    });
  });

  it("reports a resolver failure with its own code, distinct from not_found", async () => {
    workspaceMocks.resolve.mockRejectedValue(new Error("no such agent"));
    const response = await call("observe.session.get", { agentId: "ghost", fileHash: "abc" });
    expect(response).toEqual({
      ok: false,
      payload: { error: "observe_get_failed", message: "no such agent" },
    });
  });
});
