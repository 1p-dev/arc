import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveWorkspaceTemplateDir } from "../../agents/workspace-templates.js";
import { resolveDefaultAgentWorkspaceDir } from "../../agents/workspace.js";
import { handleReset } from "../../commands/onboard-helpers.js";
import { readAgentEntryFile } from "../../config/agent-files.js";
import { createConfigIO, type PlayerOneConfig, writeConfigFile } from "../../config/config.js";
import { ensureAgentCard } from "../../flowdown/runtime/agent-card.js";
import { DEFAULT_AGENT_ID } from "../../routing/session-key.js";
import { defaultRuntime } from "../../runtime.js";
import { resolveUserPath, shortenHomePath } from "../../utils.js";

const DEV_IDENTITY_NAME = "C3-PO";
const DEV_IDENTITY_THEME = "protocol droid";
const DEV_IDENTITY_EMOJI = "🤖";
const DEV_AGENT_WORKSPACE_SUFFIX = "dev";
/** The id an earlier build registered the dev agent under. */
const EARLIER_DEV_AGENT_ID = "dev";

async function loadDevTemplate(name: string, fallback: string): Promise<string> {
  try {
    const templateDir = await resolveWorkspaceTemplateDir();
    const raw = await fs.promises.readFile(path.join(templateDir, name), "utf-8");
    if (!raw.startsWith("---")) {
      return raw;
    }
    const endIndex = raw.indexOf("\n---", 3);
    if (endIndex === -1) {
      return raw;
    }
    return raw.slice(endIndex + "\n---".length).replace(/^\s+/, "");
  } catch {
    return fallback;
  }
}

const resolveDevWorkspaceDir = (env: NodeJS.ProcessEnv = process.env): string => {
  const baseDir = resolveDefaultAgentWorkspaceDir(env, os.homedir);
  const profile = env.PLAYER_ONE_PROFILE?.trim().toLowerCase();
  if (profile === "dev") {
    return baseDir;
  }
  return `${baseDir}-${DEV_AGENT_WORKSPACE_SUFFIX}`;
};

async function writeFileIfMissing(filePath: string, content: string) {
  try {
    await fs.promises.writeFile(filePath, content, {
      encoding: "utf-8",
      flag: "wx",
    });
  } catch (err) {
    const anyErr = err as { code?: string };
    if (anyErr.code !== "EEXIST") {
      throw err;
    }
  }
}

async function ensureDevWorkspace(dir: string) {
  const resolvedDir = resolveUserPath(dir);
  await fs.promises.mkdir(resolvedDir, { recursive: true });

  // Only AGENTS.md is seeded. SOUL/TOOLS/IDENTITY/USER are not read; the dev
  // agent's theme comes from config.identity below, its name and emoji from
  // its contact card, and what agents know about the operator from the
  // operator's contact card.
  const agents = await loadDevTemplate(
    "AGENTS.dev.md",
    `# AGENTS.md - Player One Dev Workspace\n\nDefault dev workspace for 1p gateway --dev.\n`,
  );

  await writeFileIfMissing(path.join(resolvedDir, "AGENTS.md"), agents);
}

export async function ensureDevGatewayConfig(opts: { reset?: boolean }) {
  const workspace = resolveDevWorkspaceDir();
  if (opts.reset) {
    await handleReset("full", workspace, defaultRuntime);
  }

  const io = createConfigIO();
  const configPath = io.configPath;
  const configExists = fs.existsSync(configPath);
  if (!opts.reset && configExists) {
    return;
  }

  // A reset keeps the files of the agents that were there, and the writer takes a config beside them only with the
  // baseline of a read.
  const { writeOptions } = await io.readConfigFileSnapshotForWrite();
  // The earlier dev agent stays with its chats, and is no longer the default: of two, the first by id would be.
  const earlier = readAgentEntryFile(EARLIER_DEV_AGENT_ID);
  const config: PlayerOneConfig = {
    gateway: {
      mode: "local",
      bind: "loopback",
    },
    agents: {
      defaults: {
        workspace,
        skipBootstrap: true,
      },
      list: [
        {
          // The web page opens a new chat with the agent of this id.
          id: DEFAULT_AGENT_ID,
          default: true,
          workspace,
          identity: {
            theme: DEV_IDENTITY_THEME,
          },
        },
        ...(earlier ? [{ ...earlier, default: false }] : []),
      ],
    },
  };
  await writeConfigFile(config, writeOptions);
  await ensureDevWorkspace(workspace);
  ensureAgentCard({ agentId: DEFAULT_AGENT_ID, name: DEV_IDENTITY_NAME, emoji: DEV_IDENTITY_EMOJI });
  defaultRuntime.log(`Dev config ready: ${shortenHomePath(configPath)}`);
  defaultRuntime.log(`Dev workspace ready: ${shortenHomePath(resolveUserPath(workspace))}`);
}
