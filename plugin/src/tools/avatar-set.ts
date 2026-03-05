/**
 * Tool: avatar_set
 *
 * Lets an AI agent set or update an agent's avatar image.
 * Accepts a URL (http/https) or a base64 data URL.
 * Downloads the image if needed and writes it as avatar.webp to the agent's workspace.
 */

import * as fs from "fs/promises";
import * as path from "path";
import * as os from "os";

const OPENCLAW_DIR = path.join(os.homedir(), ".openclaw");
const CONFIG_PATH = path.join(OPENCLAW_DIR, "openclaw.json");
const AVATAR_FILENAME = "avatar.webp";

const AvatarSetInput = {
  type: "object",
  required: ["agentId", "source"],
  properties: {
    agentId: {
      type: "string",
      description: "The agent ID to set the avatar for.",
    },
    source: {
      type: "string",
      description:
        "Image source: an http/https URL to download, or a base64 data URL (data:image/...;base64,...). The image will be saved as avatar.webp in the agent's workspace.",
    },
  },
} as const;

async function readConfig(): Promise<Record<string, any> | null> {
  try {
    return JSON.parse(await fs.readFile(CONFIG_PATH, "utf-8"));
  } catch {
    return null;
  }
}

function findAgent(config: Record<string, any>, agentId: string): Record<string, any> | null {
  const list = config?.agents?.list;
  if (!Array.isArray(list)) return null;
  return list.find((a: any) => a.id === agentId) ?? null;
}

function resolveWorkspace(agent: Record<string, any>, agentId: string): string {
  return typeof agent.workspace === "string"
    ? agent.workspace
    : path.join(OPENCLAW_DIR, "workspaces", agentId);
}

async function downloadImage(url: string): Promise<Buffer> {
  const resp = await fetch(url, { redirect: "follow" });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  const contentType = resp.headers.get("content-type") ?? "";
  if (!contentType.startsWith("image/")) throw new Error(`Not an image: ${contentType}`);
  const ab = await resp.arrayBuffer();
  return Buffer.from(ab);
}

function decodeDataUrl(dataUrl: string): Buffer | null {
  const match = /^data:image\/\w+;base64,(.+)$/.exec(dataUrl);
  if (!match) return null;
  return Buffer.from(match[1], "base64");
}

export function createAvatarSetTool() {
  return {
    name: "avatar_set",
    label: "Set Agent Avatar",
    description:
      "Set or update an agent's avatar image. Provide an image URL or base64 data URL. The image is saved as avatar.webp in the agent's workspace.",
    parameters: AvatarSetInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const { agentId, source } = params as { agentId: string; source: string };

      if (!agentId || !source) {
        return { content: [{ type: "text", text: JSON.stringify({ error: "missing_params", message: "agentId and source are required" }) }] };
      }

      const config = await readConfig();
      if (!config) {
        return { content: [{ type: "text", text: JSON.stringify({ error: "config_not_found" }) }] };
      }

      const agent = findAgent(config, agentId);
      if (!agent) {
        return { content: [{ type: "text", text: JSON.stringify({ error: "agent_not_found", message: `No agent with id '${agentId}'` }) }] };
      }

      let buffer: Buffer;

      if (source.startsWith("data:")) {
        const decoded = decodeDataUrl(source);
        if (!decoded) {
          return { content: [{ type: "text", text: JSON.stringify({ error: "invalid_data_url" }) }] };
        }
        buffer = decoded;
      } else if (source.startsWith("http://") || source.startsWith("https://")) {
        try {
          buffer = await downloadImage(source);
        } catch (err: any) {
          return { content: [{ type: "text", text: JSON.stringify({ error: "download_failed", message: err.message }) }] };
        }
      } else {
        return { content: [{ type: "text", text: JSON.stringify({ error: "invalid_source", message: "source must be an http(s) URL or data: URL" }) }] };
      }

      if (buffer.length > 5 * 1024 * 1024) {
        return { content: [{ type: "text", text: JSON.stringify({ error: "too_large", message: "Image exceeds 5 MB limit" }) }] };
      }

      const workspace = resolveWorkspace(agent, agentId);
      const avatarPath = path.join(workspace, AVATAR_FILENAME);

      try {
        await fs.mkdir(workspace, { recursive: true });
        await fs.writeFile(avatarPath, buffer);
      } catch (err: any) {
        return { content: [{ type: "text", text: JSON.stringify({ error: "write_failed", message: err.message }) }] };
      }

      // Ensure identity.avatar is set in config
      if (!agent.identity) agent.identity = {};
      if (agent.identity.avatar !== AVATAR_FILENAME) {
        agent.identity.avatar = AVATAR_FILENAME;
        try {
          await fs.writeFile(CONFIG_PATH, JSON.stringify(config, null, 2) + "\n", "utf-8");
        } catch {
          // Non-fatal
        }
      }

      return {
        content: [{ type: "text", text: JSON.stringify({ ok: true, agentId, path: avatarPath }) }],
      };
    },
  };
}
