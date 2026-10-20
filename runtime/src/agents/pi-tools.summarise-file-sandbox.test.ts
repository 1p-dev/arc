/**
 * A jailed run's summarise_file converts through the run's own sandbox: the
 * backend reaches it from the run's sandbox context through
 * `createPlayerOneCodingTools`, as the run's fs bridge does (public sandbox
 * audit A5). Without it the tool refuses every document.
 */
import { describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import { createPlayerOneCodingTools } from "./pi-tools.js";
import { resolveAgentTools } from "./registry/provision-tool-policy.js";
import type {
  SandboxBackendCommandParams,
  SandboxBackendCommandResult,
  SandboxBackendHandle,
} from "./sandbox/backend.js";
import { inMemorySandboxBridge } from "./sandbox/in-memory-fs-bridge.test-helpers.js";
import type { SandboxContext } from "./sandbox/types.js";

const AGENT_ID = "jailbot";
const SESSION_KEY = `agent:${AGENT_ID}:telegram:direct:4711`;

vi.mock("../plugins/tools.js", () => ({ resolvePluginTools: () => [], getPluginToolMeta: () => undefined }));
vi.mock("./tools/image-tool.js", () => ({ createImageTool: () => null }));
vi.mock("./tools/web-tools.js", () => ({ createWebSearchTool: () => null, createWebFetchTool: () => null }));
vi.mock("./policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  isAgentJailed: (agentId: string | null | undefined) => agentId === "jailbot",
  readAgentJailStatus: (agentId: string | null | undefined) => (agentId === "jailbot" ? "jailed" : "not_jailed"),
}));

describe("summarise_file in a jailed run built from its sandbox context", () => {
  it("converts through the sandbox backend the run carries", async () => {
    const runShellCommand = vi.fn(
      async (_command: SandboxBackendCommandParams): Promise<SandboxBackendCommandResult> => ({
        code: 0,
        stdout: Buffer.from("# Price list"),
        stderr: Buffer.alloc(0),
      }),
    );
    const backend = {
      id: "ssh",
      runtimeId: "jailbot-test",
      runtimeLabel: "jailbot-test",
      workdir: "/jail/workspace",
      buildExecSpec: async () => {
        throw new Error("no exec in a jail");
      },
      runShellCommand,
    } satisfies SandboxBackendHandle;
    const tools = resolveAgentTools(AGENT_ID, "worker", false, true);
    const config = { agents: { list: [{ id: AGENT_ID, sandbox: { mode: "all", scope: "agent" }, tools }] } };
    const sandbox: SandboxContext = {
      enabled: true,
      backendId: "ssh",
      sessionKey: SESSION_KEY,
      workspaceDir: "/tmp/jailbot-workspace",
      agentWorkspaceDir: "/tmp/jailbot-workspace",
      workspaceAccess: "rw",
      runtimeId: "jailbot-test",
      runtimeLabel: "jailbot-test",
      containerName: "jailbot-test",
      containerWorkdir: "/jail/workspace",
      docker: {
        image: "unused",
        containerPrefix: "unused-",
        workdir: "/workspace",
        readOnlyRoot: true,
        tmpfs: [],
        network: "none",
        capDrop: [],
      },
      tools: { allow: tools.sandbox?.tools?.allow ?? [], deny: tools.sandbox?.tools?.deny ?? [] },
      fsBridge: inMemorySandboxBridge({ "prices.pdf": Buffer.from("%PDF-1.7") }),
      backend,
      browserAllowHostControl: false,
    };

    const summarise = createPlayerOneCodingTools({
      config: config as PlayerOneConfig,
      sessionKey: SESSION_KEY,
      workspaceDir: "/tmp/jailbot-workspace",
      agentDir: "/tmp/jailbot-agent",
      senderIsOwner: false,
      sandbox,
    }).find((tool) => tool.name === "summarise_file");
    const result = await summarise!.execute("preview", { path: "prices.pdf" });

    expect(runShellCommand).toHaveBeenCalledTimes(1);
    expect(result.details).toMatchObject({ status: "ready", format: "document" });
  });
});
