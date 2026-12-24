/** The dev start registers C3-PO as the main agent, which the web page opens a new chat with. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveAgentName } from "../../agents/agent-name.js";
import { resolveDefaultAgentId } from "../../agents/agent-scope.js";
import { AGENT_FILE_SCHEMA_VERSION, readAgentEntryFile } from "../../config/agent-files.js";
import { clearConfigCache, clearRuntimeConfigSnapshot, loadConfig } from "../../config/config.js";
import { clearConfigSnapshotCache } from "../../config/io.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../player-one-db/orchestration-store.js";
import { ensureDevGatewayConfig } from "./dev.js";

// The reset itself moves the config and the workspace to the trash; what it leaves is laid out by each case.
vi.mock("../../commands/onboard-helpers.js", () => ({ handleReset: async () => {} }));

let root = "";
const configPath = () => path.join(root, "1p.json");
const agentFile = (id: string) => path.join(root, "agents", id, "agent.json");
const read = (file: string) => fs.readFileSync(file, "utf8");

function forgetConfig(): void {
  clearRuntimeConfigSnapshot();
  clearConfigCache();
  clearConfigSnapshotCache();
}

function writeAgent(agent: { id: string } & Record<string, unknown>): void {
  fs.mkdirSync(path.dirname(agentFile(agent.id)), { recursive: true });
  fs.writeFileSync(agentFile(agent.id), JSON.stringify({ schemaVersion: AGENT_FILE_SCHEMA_VERSION, agent }));
}

/** The agents an earlier build's dev start left: its own, with a chat, and one every start adds. */
function earlierDevAgent(): { chat: string } {
  writeAgent({ id: "dev", default: true, workspace: path.join(root, "own"), skills: ["web-tools"] });
  writeAgent({ id: "claude", workspace: path.join(root, "claude") });
  const chat = path.join(root, "agents", "dev", "sessions", "chat.jsonl");
  fs.mkdirSync(path.dirname(chat), { recursive: true });
  fs.writeFileSync(chat, "a chat\n");
  return { chat };
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "dev-start-"));
  vi.stubEnv("PLAYER_ONE_HOME", root);
  vi.stubEnv("PLAYER_ONE_STATE_DIR", root);
  vi.stubEnv("PLAYER_ONE_CONFIG_PATH", configPath());
  vi.stubEnv("PLAYER_ONE_AGENT_FILES", "only");
  vi.stubEnv("PLAYER_ONE_PROFILE", "dev");
  setOrchestrationDbPathForTests(":memory:");
  forgetConfig();
});

afterEach(() => {
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  vi.unstubAllEnvs();
  forgetConfig();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("a dev start", () => {
  it("registers C3-PO as the main agent, and as the default", async () => {
    await ensureDevGatewayConfig({});
    forgetConfig();
    const cfg = loadConfig();
    expect(cfg.agents?.list?.map((agent) => agent.id)).toEqual(["main"]);
    expect(resolveDefaultAgentId(cfg)).toBe("main");
    expect(resolveAgentName(cfg, "main")).toBe("C3-PO");
  });

  it("changes nothing where a config is there, an agent of the earlier id included", async () => {
    const { chat } = earlierDevAgent();
    fs.writeFileSync(configPath(), JSON.stringify({ gateway: { mode: "local" } }));
    const before = [configPath(), agentFile("dev"), chat].map(read);
    await ensureDevGatewayConfig({});
    expect([configPath(), agentFile("dev"), chat].map(read)).toEqual(before);
    expect(fs.existsSync(agentFile("main"))).toBe(false);
  });

  it("keeps an agent of the earlier id and its chats at a reset, and makes main the default", async () => {
    const { chat } = earlierDevAgent();
    await ensureDevGatewayConfig({ reset: true });
    forgetConfig();
    const cfg = loadConfig();
    expect(cfg.agents?.list?.map((agent) => agent.id)).toEqual(["claude", "dev", "main"]);
    expect(resolveDefaultAgentId(cfg)).toBe("main");
    expect(resolveAgentName(cfg, "main")).toBe("C3-PO");
    expect(readAgentEntryFile("dev")).toMatchObject({
      default: false,
      workspace: path.join(root, "own"),
      skills: ["web-tools"],
    });
    expect(read(chat)).toBe("a chat\n");
  });
});
