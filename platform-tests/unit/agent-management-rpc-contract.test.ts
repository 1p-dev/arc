import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const rpc = vi.hoisted(() => ({
  configPath: "",
  workspacesDir: "",
  // Typed from the real report: an untyped `steps: []` infers as `never[]`,
  // so every mockResolvedValue carrying an actual step fails to type-check
  // while vitest still runs it green (vitest does not type-check).
  teardown: vi.fn(
    async (): Promise<{
      steps: Array<{ step: string; ok: boolean; note?: string }>;
      registrationRemoved: boolean;
      softConfigWarning?: string;
    }> => ({ steps: [], registrationRemoved: true }),
  ),
  registerAgentToolsRpc: vi.fn(),
}));

// Doubles follow the code into the runtime.
vi.mock("../../runtime/src/canon/paths.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolvePlayerOneConfigPath: () => rpc.configPath,
  resolvePlayerOneWorkspacesDir: () => rpc.workspacesDir,
}));
vi.mock("../../runtime/src/agents/tools/rpc.js", () => ({
  registerAgentToolsRpc: rpc.registerAgentToolsRpc,
}));
vi.mock("../../runtime/src/agents/registry/delete.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  teardownAgentRegistration: rpc.teardown,
}));

import { buildAgentManagementHandlers } from "../../runtime/src/agents/registry/management-rpc.js";

/**
 * CHUNK 13 PIN -- the agent-management RPC surface and its refusals, written
 * before the module moves to the runtime and is split.
 *
 * The registration list is the export surface of a registrar: this module's
 * only export registers FOURTEEN methods, and a move or a split that drops one
 * fails nowhere -- the method simply stops existing, and the UI panel that
 * calls it starts erroring at the client. Nothing in the runtime advertises
 * these (they are plugin-registered, so the hello frame's pinned array does
 * not list them), so this test is the only thing that knows the set.
 *
 * The refusals pinned here are the destructive ones. Engram's protection is a
 * cross-handler invariant -- three separate handlers refuse it -- and
 * `agent.delete` guards the default agent, which is the difference between
 * deleting a spare and deleting the operator's main.
 */

const METHODS = [
  "agent.avatar.upload",
  "agent.createFromTemplate",
  "agent.delete",
  "agent.forge.commit",
  "agent.harness.get",
  "agent.harness.models",
  "agent.harness.set",
  "agent.harnessComputerConsent.list",
  "agent.harnessComputerConsent.revoke",
  "agent.outsideRelayTargets.get",
  "agent.outsideRelayTargets.set",
  "agent.profile.update",
  "agent.sandbox.list",
  "agent.templates.get",
  "agent.templates.list",
  "agents.profiles",
  "flowEditor.session.activate",
  "forge.session.activate",
  "forge.session.deactivate",
] as const;

type Handler = (ctx: { params: unknown; respond: (ok: boolean, body?: unknown) => void }) => unknown;

let dir: string;
let handlers: Map<string, Handler>;

function register() {
  // Core handlers since chunk 23's cutover: the builder exists so this test
  // can inject its fakes; production takes the exported map.
  handlers = new Map(
    Object.entries(
      buildAgentManagementHandlers({
        logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        createAgentFromSpec: vi.fn(),
      } as never),
    ),
  ) as Map<string, Handler>;
}

async function call(method: string, params: unknown) {
  const handler = handlers.get(method);
  if (!handler) throw new Error(`no handler for ${method}`);
  let outcome: { ok: boolean; body?: unknown } | null = null;
  await handler({ params, respond: (ok, body) => { outcome = { ok, body }; } });
  return outcome as unknown as { ok: boolean; body: Record<string, unknown> };
}

function writeConfig(config: unknown) {
  fs.writeFileSync(rpc.configPath, JSON.stringify(config));
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-mgmt-rpc-"));
  rpc.configPath = path.join(dir, "1p.json");
  rpc.workspacesDir = path.join(dir, "workspaces");
  fs.mkdirSync(rpc.workspacesDir, { recursive: true });
  writeConfig({ agents: { list: [{ id: "main" }, { id: "ada" }], default: "main" } });
  rpc.teardown.mockReset().mockResolvedValue({ steps: [], registrationRemoved: true });
  rpc.registerAgentToolsRpc.mockReset();
  register();
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("the agent-management RPC surface", () => {
  it("registers exactly these fourteen methods, by name (the three agent.tools.* ride the same map in production; their registrar is mocked away here, and the hello-frame pin proves them served)", () => {
    expect([...handlers.keys()].sort()).toEqual([...METHODS].sort());
  });

  it("also hands the per-agent tool RPCs their registrar", () => {
    // `agent.tools.*` is registered by a delegate from inside this function.
    // Lose the call and three more methods vanish, silently.
    expect(rpc.registerAgentToolsRpc).toHaveBeenCalledTimes(1);
  });
});

describe("the Engram protection, which three handlers share", () => {
  it("refuses to update Engram's profile", async () => {
    const result = await call("agent.profile.update", { agentId: "engram", name: "x" });
    expect(result.ok).toBe(false);
    expect(result.body).toMatchObject({ error: "protected_system_agent" });
  });

  it("refuses to change Engram's avatar", async () => {
    const result = await call("agent.avatar.upload", {
      agentId: "engram",
      dataUrl: "data:image/webp;base64,UklGRgQAAABXRUJQ",
    });
    expect(result.ok).toBe(false);
    expect(result.body).toMatchObject({ error: "protected_system_agent" });
  });

  it("refuses to delete Engram, and never reaches the teardown", async () => {
    const result = await call("agent.delete", { agentId: "engram" });
    expect(result.ok).toBe(false);
    expect(result.body).toMatchObject({ error: "protected_system_agent" });
    expect(rpc.teardown).not.toHaveBeenCalled();
  });

  it("refuses to delete any system agent, and never reaches the teardown", async () => {
    // Registered, so the refusal is the system rule and not "not found".
    writeConfig({
      agents: {
        list: [{ id: "main" }, { id: "passthrough" }, { id: "coordinator" }, { id: "flowdown-compiler" }],
        default: "main",
      },
    });
    for (const agentId of ["passthrough", "coordinator", "flowdown-compiler"]) {
      const result = await call("agent.delete", { agentId });
      expect(result.ok, agentId).toBe(false);
      expect(result.body, agentId).toMatchObject({ error: "protected_system_agent" });
    }
    expect(rpc.teardown).not.toHaveBeenCalled();
  });
});

describe("agent.delete's guards", () => {
  it("refuses a missing agentId before touching the config", async () => {
    const result = await call("agent.delete", {});
    expect(result.body).toMatchObject({ error: "missing agentId" });
    expect(rpc.teardown).not.toHaveBeenCalled();
  });

  it("refuses an agent that is not in the config", async () => {
    const result = await call("agent.delete", { agentId: "ghost" });
    expect(result.body).toMatchObject({ error: "agent_not_found" });
    expect(rpc.teardown).not.toHaveBeenCalled();
  });

  it("refuses the DEFAULT agent, by config and by the name main", async () => {
    // Two separate conditions on purpose: an install whose default is named
    // something else must still not lose `main`, and vice versa.
    writeConfig({ agents: { list: [{ id: "main" }, { id: "ada" }], default: "ada" } });
    expect((await call("agent.delete", { agentId: "ada" })).body).toMatchObject({
      error: "cannot_delete_default",
    });
    expect((await call("agent.delete", { agentId: "main" })).body).toMatchObject({
      error: "cannot_delete_default",
    });
    expect(rpc.teardown).not.toHaveBeenCalled();
  });

  it("CONTROL: an ordinary agent IS deleted, through the shared teardown", async () => {
    // Without this the refusals above would pass against a handler that had
    // stopped deleting anything at all.
    const result = await call("agent.delete", { agentId: "ada" });
    expect(result.ok).toBe(true);
    expect(result.body).toMatchObject({ deleted: true, agentId: "ada" });
    expect(rpc.teardown).toHaveBeenCalledWith(
      expect.objectContaining({ agentId: "ada", trashData: true }),
    );
  });

  it("reports a failed registration prune rather than claiming success", async () => {
    rpc.teardown.mockResolvedValue({
      steps: [{ step: "registration_prune", ok: false, note: "lock timeout" }],
      registrationRemoved: false,
    });
    const result = await call("agent.delete", { agentId: "ada" });
    expect(result.ok).toBe(false);
    expect(result.body).toMatchObject({ error: "registration_prune_failed", message: "lock timeout" });
  });
});

describe("agent.avatar.upload's input guards", () => {
  it("refuses a missing agentId or dataUrl", async () => {
    expect((await call("agent.avatar.upload", { agentId: "ada" })).body).toMatchObject({
      error: "missing agentId or dataUrl",
    });
    expect((await call("agent.avatar.upload", { dataUrl: "x" })).body).toMatchObject({
      error: "missing agentId or dataUrl",
    });
  });

  it("refuses anything that is not a base64 image data URL", async () => {
    for (const dataUrl of ["not-a-data-url", "https://example.test/a.webp", "data:text/plain;base64,aGk="]) {
      const result = await call("agent.avatar.upload", { agentId: "ada", dataUrl });
      expect(result.ok, dataUrl).toBe(false);
    }
  });

  it("refuses an avatar over 2 MB", async () => {
    const huge = `data:image/webp;base64,${"A".repeat(3 * 1024 * 1024)}`;
    const result = await call("agent.avatar.upload", { agentId: "ada", dataUrl: huge });
    expect(result.body).toMatchObject({ error: "avatar too large (max 2 MB)" });
  });
});
