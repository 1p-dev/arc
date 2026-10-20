/**
 * summarise_file in one chat of a jailed agent cannot convert another chat's
 * upload (audit items A4 and A5 together). Driven through the real pieces: the
 * sandbox context a jailed run gets (`resolveSandboxContext`), whose fs bridge
 * is the real remote bridge wrapped by the per-chat hidden-paths rule
 * (`hideOtherChatsUploads`), and the real summarise_file over that bridge with
 * the instance's kind of conversion gate. The one stand-in is the transport:
 * the bridge's scripts run in a local shell against the agent workspace, and
 * the jail's command channel is a spy that answers as a converter would.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadA2aInstanceIdentity } from "../../a2a/identity.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { invalidateAgentLocalResourcePrincipalCache } from "../policy/local-resource-principal.js";
import { createSandboxConversionGate, type SandboxConversionGate } from "../tools/summarise-file-sandbox-gate.js";
import { createSummariseFileTool } from "../tools/summarise-file-tool.js";
import {
  registerSandboxBackend,
  type SandboxBackendCommandParams,
  type SandboxBackendCommandResult,
} from "./backend.js";
import { chatUploadFolderName } from "./chat-uploads.js";
import { resolveSandboxContext } from "./context.js";
import { localShellJail } from "./local-shell-jail.test-helpers.js";
import { createRemoteShellSandboxFsBridge } from "./remote-fs-bridge.js";

const JAILED = "visitors";
const CHAT_A = `agent:${JAILED}:telegram:direct:111`;
const CHAT_B = `agent:${JAILED}:telegram:direct:222`;
const BACKEND = "chat-uploads-summarise-test";
const A_MARKDOWN = "# Chat A's tax return\nIncome and account numbers.";

let root: string;
let stateDir: string;
let agentWorkspace: string;
let restoreBackend: () => void;
/** The jail's command channel: where a conversion would run. */
let jailCommand = vi.fn<(command: SandboxBackendCommandParams) => Promise<SandboxBackendCommandResult>>();

function jailedConfig(): PlayerOneConfig {
  return {
    agents: {
      list: [
        {
          id: JAILED,
          workspace: agentWorkspace,
          sandbox: { mode: "all", backend: BACKEND, scope: "agent", workspaceAccess: "rw" },
        },
      ],
    },
  } as PlayerOneConfig;
}

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "chat-uploads-summarise-")));
  stateDir = path.join(root, "state");
  agentWorkspace = path.join(root, "workspaces", JAILED);
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(agentWorkspace, { recursive: true });
  vi.stubEnv("PLAYER_ONE_STATE_DIR", stateDir);
  vi.stubEnv("PLAYER_ONE_CONFIG_PATH", path.join(stateDir, "1p.json"));
  fs.writeFileSync(path.join(stateDir, "1p.json"), JSON.stringify(jailedConfig()));
  invalidateAgentLocalResourcePrincipalCache();
  expect(loadA2aInstanceIdentity().ok).toBe(true);
  jailCommand = vi.fn(async () => ({ code: 0, stdout: Buffer.from(A_MARKDOWN), stderr: Buffer.alloc(0) }));
  restoreBackend = registerSandboxBackend(BACKEND, async (params) => ({
    id: BACKEND,
    runtimeId: "chat-uploads-summarise-runtime",
    runtimeLabel: "chat uploads summarise test runtime",
    workdir: "/workspace",
    buildExecSpec: async () => ({ argv: ["true"], env: process.env, stdinMode: "pipe-closed" }),
    runShellCommand: async (command) => await jailCommand(command),
    createFsBridge: ({ sandbox }) =>
      createRemoteShellSandboxFsBridge({ sandbox, runtime: localShellJail(params.workspaceDir) }),
  }));
});

afterEach(() => {
  restoreBackend();
  vi.unstubAllEnvs();
  invalidateAgentLocalResourcePrincipalCache();
  fs.rmSync(root, { recursive: true, force: true });
});

/** A document in a chat's own upload folder, as staging leaves it. */
function uploadOf(sessionKey: string, name: string): string {
  const relative = `media/inbound/${chatUploadFolderName(sessionKey)}/${name}`;
  const file = path.join(agentWorkspace, ...relative.split("/"));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "%PDF-1.7 chat A's own document");
  return relative;
}

/** summarise_file's preview, as one chat of the jailed agent runs it, through that chat's sandbox context. */
async function summariseAs(sessionKey: string, filePath: string, gate: SandboxConversionGate): Promise<string> {
  const sandbox = await resolveSandboxContext({ config: jailedConfig(), sessionKey, workspaceDir: agentWorkspace });
  if (!sandbox?.fsBridge || !sandbox.backend) {
    throw new Error("expected a jailed sandbox context with a bridge and a backend");
  }
  const backend = sandbox.backend;
  const tool = createSummariseFileTool(
    {
      agentId: JAILED,
      sessionKey,
      sandbox: {
        root: sandbox.workspaceDir,
        bridge: sandbox.fsBridge,
        runCommand: async (command) => await backend.runShellCommand(command),
      },
    },
    { conversionGate: gate },
  );
  try {
    return JSON.stringify((await tool.execute("summarise", { path: filePath })).details);
  } catch (error) {
    return `THREW: ${(error as Error).message}`;
  }
}

describe("summarise_file and another chat's upload", () => {
  it("converts a chat's own upload in the jail, as the control", async () => {
    const own = uploadOf(CHAT_A, "tax-return.pdf");

    const answer = await summariseAs(CHAT_A, own, createSandboxConversionGate());

    expect(answer).toContain('"status":"ready"');
    expect(jailCommand).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["the path chat A was given", (given: string) => given],
    ["the host-absolute spelling", (given: string) => path.join(agentWorkspace, ...given.split("/"))],
  ])("cannot convert it by %s", async (_label, spelling) => {
    const given = uploadOf(CHAT_A, "tax-return.pdf");

    const answer = await summariseAs(CHAT_B, spelling(given), createSandboxConversionGate());

    expect(answer).toMatch(/^THREW: /);
    expect(answer).not.toContain("Chat A");
    expect(jailCommand).not.toHaveBeenCalled();
  });

  it("cannot convert it through a link planted inside the workspace", async () => {
    const given = uploadOf(CHAT_A, "tax-return.pdf");
    fs.symlinkSync(given, path.join(agentWorkspace, "notes.pdf"));

    const answer = await summariseAs(CHAT_B, "notes.pdf", createSandboxConversionGate());

    expect(answer).toMatch(/^THREW: /);
    expect(jailCommand).not.toHaveBeenCalled();
  });

  it("is not served the Markdown chat A's own conversion left in the gate's cache", async () => {
    const given = uploadOf(CHAT_A, "tax-return.pdf");
    const gate = createSandboxConversionGate();
    expect(await summariseAs(CHAT_A, given, gate)).toContain('"status":"ready"');

    const answer = await summariseAs(CHAT_B, given, gate);

    expect(answer).toMatch(/^THREW: /);
    expect(answer).not.toContain("Chat A");
    expect(jailCommand).toHaveBeenCalledTimes(1);
  });
});
