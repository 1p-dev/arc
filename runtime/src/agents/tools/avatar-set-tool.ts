/**
 * Tool: avatar_set
 *
 * Lets an AI agent set or update an agent's avatar image.
 * Accepts a URL (http/https) or a base64 data URL.
 * Downloads the image if needed and writes it as avatar.webp to the agent's workspace.
 */

import * as fs from "fs/promises";
import * as path from "path";
import { resolveAvatarPoolDir } from "../../canon/avatar-assets.js";
import { resolvePlayerOneConfigPath, resolvePlayerOneWorkspacesDir } from "../../canon/paths.js";
import { composeAgentsIntoConfig, mutateConfigFile, SKIP_WRITE } from "../../config/mutate.js";
import { emitAgentsUpdated } from "../../infra/domain-events/publishers.js";
import { normaliseAvatarImage } from "../avatar-upload.js";

const AVATAR_FILENAME = "avatar.webp";

/** Matches a spare-pool avatar reference: `pool:<slug>` (slug is kebab-case). */
const POOL_SLUG_RE = /^pool:([a-z0-9][a-z0-9-]*)$/;

const AvatarSetInput = {
  type: "object",
  required: ["source"],
  properties: {
    agentId: {
      type: "string",
      description:
        "The agent ID to set the avatar for. Defaults to YOURSELF (the calling agent). Setting another agent's avatar is allowed only for the main agent.",
    },
    source: {
      type: "string",
      description:
        'Image source: "pool:<slug>" for a spare-pool avatar (get slugs from avatar_browse), an http/https URL to download, or a base64 data URL (data:image/...;base64,...). The picture must be PNG, JPEG, WebP, GIF, AVIF, TIFF or SVG; it is re-encoded and saved as avatar.webp in the agent\'s workspace, and any other format is refused.',
    },
  },
} as const;

async function readConfig(): Promise<Record<string, any> | null> {
  try {
    return composeAgentsIntoConfig(JSON.parse(await fs.readFile(resolvePlayerOneConfigPath(), "utf-8")));
  } catch {
    return null;
  }
}

function findAgent(config: Record<string, any>, agentId: string): Record<string, any> | null {
  const list = config?.agents?.list;
  if (!Array.isArray(list)) {
    return null;
  }
  return list.find((a: any) => a.id === agentId) ?? null;
}

function resolveWorkspace(agent: Record<string, any>, agentId: string): string {
  return typeof agent.workspace === "string" ? agent.workspace : path.join(resolvePlayerOneWorkspacesDir(), agentId);
}

async function downloadImage(url: string): Promise<Buffer> {
  const resp = await fetch(url, { redirect: "follow" });
  if (!resp.ok) {
    throw new Error(`HTTP ${resp.status}`);
  }
  const contentType = resp.headers.get("content-type") ?? "";
  if (!contentType.startsWith("image/")) {
    throw new Error(`Not an image: ${contentType}`);
  }
  const ab = await resp.arrayBuffer();
  return Buffer.from(ab);
}

function decodeDataUrl(dataUrl: string): Buffer | null {
  // Any image media type (`svg+xml` included); what the bytes are is decided
  // when they are decoded, not from this claim.
  const match = /^data:image\/[\w.+-]+;base64,(.+)$/.exec(dataUrl);
  if (!match) {
    return null;
  }
  return Buffer.from(match[1], "base64");
}

/** Read a spare-pool avatar image by slug. Returns null if absent or if the
 *  resolved path escapes the pool dir (guards against a malformed slug). */
async function readPoolAvatar(slug: string): Promise<Buffer | null> {
  const dir = path.resolve(resolveAvatarPoolDir());
  const filePath = path.resolve(dir, `${slug}.webp`);
  if (!filePath.startsWith(dir + path.sep)) {
    return null;
  }
  try {
    return await fs.readFile(filePath);
  } catch {
    return null;
  }
}

export function createAvatarSetTool(callerAgentId?: string) {
  return {
    name: "avatar_set",
    label: "Set Agent Avatar",
    description:
      'Set an avatar -- your OWN by default (omit agentId) -- from the spare pool (source: "pool:<slug>" -- browse with avatar_browse), a URL, or a base64 data URL of a PNG, JPEG, WebP, GIF, AVIF, TIFF or SVG picture (BMP, ICO and HEIC are refused). Only the main agent may set another agent\'s avatar.',
    parameters: AvatarSetInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const { agentId: targetParam, source } = params as { agentId?: string; source: string };

      if (!source) {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: "missing_params", message: "source is required" }) }],
        };
      }
      // Self-serve default: no agentId means "me".
      const agentId = typeof targetParam === "string" && targetParam.trim() ? targetParam.trim() : callerAgentId;
      if (!agentId) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: "missing_params",
                message: "agentId is required (caller identity unavailable)",
              }),
            },
          ],
        };
      }
      if (agentId === "engram") {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ error: "protected_system_agent", message: "Engram's system avatar is fixed." }),
            },
          ],
        };
      }

      const config = await readConfig();
      if (!config) {
        return { content: [{ type: "text", text: JSON.stringify({ error: "config_not_found" }) }] };
      }

      // Cross-agent changes are an operator power: only the main/default
      // agent may retarget. Everyone else changes their own avatar only.
      if (callerAgentId && agentId !== callerAgentId) {
        const caller = findAgent(config, callerAgentId);
        const callerIsMain = callerAgentId === "main" || caller?.default === true;
        if (!callerIsMain) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  error: "not_permitted",
                  message: `You can only change your own avatar (call avatar_set without agentId). Changing '${agentId}' requires the main agent.`,
                }),
              },
            ],
          };
        }
      }

      const agent = findAgent(config, agentId);
      if (!agent) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ error: "agent_not_found", message: `No agent with id '${agentId}'` }),
            },
          ],
        };
      }

      let buffer: Buffer;

      const poolMatch = POOL_SLUG_RE.exec(source);
      if (poolMatch) {
        const decoded = await readPoolAvatar(poolMatch[1]);
        if (!decoded) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  error: "pool_slug_not_found",
                  message: `No pool avatar for slug '${poolMatch[1]}' (browse with avatar_browse)`,
                }),
              },
            ],
          };
        }
        buffer = decoded;
      } else if (source.startsWith("data:")) {
        const decoded = decodeDataUrl(source);
        if (!decoded) {
          return { content: [{ type: "text", text: JSON.stringify({ error: "invalid_data_url" }) }] };
        }
        buffer = decoded;
      } else if (source.startsWith("http://") || source.startsWith("https://")) {
        try {
          buffer = await downloadImage(source);
        } catch (err: any) {
          return {
            content: [{ type: "text", text: JSON.stringify({ error: "download_failed", message: err.message }) }],
          };
        }
      } else {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: "invalid_source",
                message: "source must be pool:<slug>, an http(s) URL, or a data: URL",
              }),
            },
          ],
        };
      }

      if (buffer.length > 5 * 1024 * 1024) {
        return {
          content: [
            { type: "text", text: JSON.stringify({ error: "too_large", message: "Image exceeds 5 MB limit" }) },
          ],
        };
      }

      // Saved as a clean WebP the avatar route can always serve; a picture
      // the decoder cannot read is refused, naming the formats that work.
      const image = await normaliseAvatarImage(buffer);
      if (!image.ok) {
        return { content: [{ type: "text", text: JSON.stringify({ error: image.error, message: image.message }) }] };
      }

      const workspace = resolveWorkspace(agent, agentId);
      const avatarPath = path.join(workspace, AVATAR_FILENAME);

      try {
        await fs.mkdir(workspace, { recursive: true });
        await fs.writeFile(avatarPath, image.webp);
      } catch (err: any) {
        return { content: [{ type: "text", text: JSON.stringify({ error: "write_failed", message: err.message }) }] };
      }

      // Ensure identity.avatar is set in config -- under the shared lock with
      // a fresh read and a runtime snapshot refresh (#139). The old raw write
      // persisted a config object read before the file write above (lost-update
      // risk against concurrent writers) and was invisible to the running
      // runtime, whose next own write could revert it via the stale-snapshot
      // mirror.
      try {
        await mutateConfigFile(
          (fresh) => {
            const entry = (fresh?.agents?.list ?? []).find((a: any) => a?.id === agentId);
            if (!entry) {
              return SKIP_WRITE;
            }
            if (!entry.identity) {
              entry.identity = {};
            }
            if (entry.identity.avatar === AVATAR_FILENAME) {
              return SKIP_WRITE;
            }
            entry.identity.avatar = AVATAR_FILENAME;
            return true;
          },
          { label: "agent-avatar-set-tool" },
        );
      } catch {
        // Non-fatal -- the avatar file itself was written
      }

      // Live UI nudge: agents.updated makes every open UI refetch agent
      // identity; combined with the mtime-versioned avatarUrl the runtime
      // now builds, the new face appears without a reload.
      emitAgentsUpdated({ action: "avatar_set", agentId });

      return {
        content: [{ type: "text", text: JSON.stringify({ ok: true, agentId, path: avatarPath }) }],
      };
    },
  };
}
