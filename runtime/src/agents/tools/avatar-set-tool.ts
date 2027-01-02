/**
 * Tool: avatar_set
 *
 * Lets an AI agent set or update an agent's avatar image.
 * Accepts a spare-pool slug, a URL (http/https) or a base64 data URL.
 * Downloads the image if needed and puts it on the agent's contact card
 * (`flowdown/runtime/agent-card-picture.ts`), re-encoded, as a picture the
 * operator chose: the agent sets it at their request, and nothing the
 * platform ships replaces it.
 */

import * as fs from "fs/promises";
import * as path from "path";
import { resolveAvatarPoolDir } from "../../canon/avatar-assets.js";
import { resolvePlayerOneConfigPath } from "../../canon/paths.js";
import { composeAgentsIntoConfig } from "../../config/mutate.js";
import { agentPictureDigest } from "../../flowdown/runtime/agent-card-names.js";
import { setAgentCardPicture } from "../../flowdown/runtime/agent-card-picture.js";
import { emitAgentsUpdated } from "../../infra/domain-events/publishers.js";
import { fetchWithSsrFGuard, type GuardedFetchOptions } from "../../infra/net/fetch-guard.js";
import { everyPieceMatches } from "../../media/base64.js";
import { readResponseWithLimit } from "../../media/read-response-with-limit.js";
import { AVATAR_UPLOAD_MAX_BYTES, normaliseAvatarImage } from "../avatar-upload.js";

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
        'Image source: "pool:<slug>" for a spare-pool avatar (get slugs from avatar_browse), an http/https URL to download, or a base64 data URL (data:image/...;base64,...). The picture must be PNG, JPEG, WebP, GIF, AVIF, TIFF or SVG; it is re-encoded and put on the agent\'s contact card, and any other format is refused.',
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

/** How long a picture download may take, end to end. */
const AVATAR_DOWNLOAD_TIMEOUT_MS = 15_000;
/** Redirects a picture download may follow; each hop is checked again. */
const AVATAR_DOWNLOAD_MAX_REDIRECTS = 3;

/**
 * Download a picture an agent named by URL, through the SSRF guard: a private,
 * loopback or link-local address is refused, every redirect hop is checked
 * again, and the body stops at the upload limit. The bytes are untrusted
 * either way and are re-encoded on the way onto the card.
 */
export async function downloadAvatarImage(url: string, fetchImpl?: GuardedFetchOptions["fetchImpl"]): Promise<Buffer> {
  const { response, release } = await fetchWithSsrFGuard({
    url,
    ...(fetchImpl ? { fetchImpl } : {}),
    maxRedirects: AVATAR_DOWNLOAD_MAX_REDIRECTS,
    timeoutMs: AVATAR_DOWNLOAD_TIMEOUT_MS,
    auditContext: "avatar-set",
  });
  try {
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    const contentType = response.headers.get("content-type") ?? "";
    if (!contentType.startsWith("image/")) {
      throw new Error(`Not an image: ${contentType}`);
    }
    return await readResponseWithLimit(response, AVATAR_UPLOAD_MAX_BYTES);
  } finally {
    await release();
  }
}

export function decodeDataUrl(dataUrl: string): Buffer | null {
  // Any image media type (`svg+xml` included); what the bytes are is decided
  // when they are decoded, not from this claim.
  const marker = dataUrl.indexOf(";base64,");
  if (marker === -1 || !/^data:image\/[\w.+-]+$/.test(dataUrl.slice(0, marker))) {
    return null;
  }
  const body = dataUrl.slice(marker + ";base64,".length);
  // In pieces: one pattern over 4 million characters can end in "Maximum call stack size exceeded".
  if (!everyPieceMatches(body, /^[^\n\r\u2028\u2029]+$/)) {
    return null;
  }
  return Buffer.from(body, "base64");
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
          buffer = await downloadAvatarImage(source);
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

      // Decoded to a clean WebP first, so a GIF, AVIF, TIFF or SVG reaches the
      // card's re-encode as a raster; a picture the decoder cannot read is
      // refused, naming the formats that work.
      const image = await normaliseAvatarImage(buffer);
      if (!image.ok) {
        return { content: [{ type: "text", text: JSON.stringify({ error: image.error, message: image.message }) }] };
      }

      // On the agent's contact card, re-encoded, as the operator's choice. The
      // digest is of the source bytes, so a spare-pool face reads as worn
      // (`avatar_browse`).
      const result = await setAgentCardPicture({
        agentId,
        bytes: image.webp,
        source: "operator",
        digest: agentPictureDigest(buffer),
      });
      if (!result.ok) {
        return { content: [{ type: "text", text: JSON.stringify({ error: result.error, message: result.message }) }] };
      }

      // Live UI nudge: agents.updated makes every open UI refetch agent
      // identity; the card's picture path changes with the file, so the new
      // face appears without a reload.
      emitAgentsUpdated({ action: "avatar_set", agentId });

      return {
        content: [{ type: "text", text: JSON.stringify({ ok: true, agentId, avatarUrl: result.avatarRef }) }],
      };
    },
  };
}
