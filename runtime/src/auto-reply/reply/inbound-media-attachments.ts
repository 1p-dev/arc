import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { PlayerOneConfig } from "../../config/config.js";
import { logVerbose } from "../../globals.js";
import { copyFileWithinRoot } from "../../infra/fs-safe.js";
import { detectMime, normalizeMimeType } from "../../media/mime.js";
import { extractOriginalFilename, MEDIA_MAX_BYTES, mediaAdmissionLimit } from "../../media/store.js";
import type { ChatAttachmentManifestRef } from "../../sessions/chat-attachment-manifest-codec.js";
import {
  type GeneratedMediaDestination,
  type GeneratedMediaParams,
  resolveInboundMediaDestination,
} from "../../sessions/generated-media-destination.js";
import { resolveInboundMediaNoteEntries } from "../media-note.js";
import type { MsgContext } from "../templating.js";
import { isMediaStoreSourcePath, resolveInboundMediaAbsolutePath } from "./stage-sandbox-media.js";

/**
 * Put the files a person sent over a channel into the chat's workspace, and
 * return them as `<chat-attachments>` manifest references.
 *
 * A channel saves an inbound file into the media store, which no workspace owns,
 * so nothing could name it in a way the web chat can open: the sender's bubble
 * showed the runtime's note about the file instead of the picture. A web upload
 * has always landed in the workspace and travelled as a manifest; this gives a
 * channel's files the same home (`<workspace>/media/inbound/`, the resolver
 * generated media uses) and the same reference, so the message carries its
 * files the way every other message does and the UI draws them with the code
 * it already has.
 *
 * The files are the ones the note names (`resolveInboundMediaNoteEntries`).
 * Runs before sandbox staging rewrites the message's paths, so it always sees
 * the media store's own absolute paths. Only a regular file inside the media
 * store is copied (`isMediaStoreSourcePath`, the rule sandbox staging uses);
 * a remote attachment or a path from anywhere else keeps its old treatment and
 * gets no reference. A file is copied only within the limit it was admitted
 * under (`resolveInboundMediaCopyMaxBytes`), so any file the channel accepted
 * shows in the bubble and nothing larger is ever copied. A file already
 * copied is not copied again, so a retried turn does no extra work; a different
 * file that already holds the name gets a fresh name beside it, never reuse.
 * Never throws: a file that cannot be copied is left out, and the message is no
 * worse than it was.
 */
export async function importInboundMediaAttachments(
  params: ImportInboundMediaParams,
): Promise<ChatAttachmentManifestRef[]> {
  return (await importInboundMedia(params)).files.map((file) => file.ref);
}

type ImportInboundMediaParams = {
  ctx: MsgContext;
  cfg: PlayerOneConfig;
  agentId: string;
  sessionKey?: string;
  workspaceDir: string;
  /** Tests substitute the destination; production resolves the chat's workspace. */
  resolveDestination?: (params: GeneratedMediaParams) => GeneratedMediaDestination | null;
};

/** The message's files in the chat's workspace, each with its position in `MediaPaths`. */
export type ImportedInboundMedia = {
  /** The workspace root the refs' paths are relative to, when one resolved. */
  workspaceDir?: string;
  files: Array<{ ref: ChatAttachmentManifestRef; index: number }>;
};

/** `importInboundMediaAttachments`, keeping where each file came from and where it went. */
export async function importInboundMedia(params: ImportInboundMediaParams): Promise<ImportedInboundMedia> {
  const { ctx } = params;
  if (ctx.MediaRemoteHost) {
    return { files: [] };
  }
  // The files the inbound media note names, and only those: a voice note
  // already transcribed, or a picture already described, reaches the model as
  // words, and a manifest entry would put the file back in front of it.
  const noted = resolveInboundMediaNoteEntries(ctx);
  if (noted.length === 0) {
    return { files: [] };
  }
  const destination = (params.resolveDestination ?? resolveInboundMediaDestination)({
    sessionKey: params.sessionKey,
    agentId: params.agentId,
    runtimeWorkspaceDir: params.workspaceDir,
    config: params.cfg,
  });
  if (!destination) {
    return { files: [] };
  }
  const files: ImportedInboundMedia["files"] = [];
  const seen = new Set<string>();
  for (const entry of noted) {
    const source = resolveInboundMediaAbsolutePath(entry.path);
    if (!source || seen.has(source)) {
      continue;
    }
    seen.add(source);
    try {
      if (!(await isMediaStoreSourcePath(source))) {
        continue;
      }
      const maxBytes = resolveInboundMediaCopyMaxBytes(source);
      if ((await fs.stat(source)).size > maxBytes) {
        logVerbose(`inbound media: a file over ${maxBytes} bytes stays out of the chat's workspace`);
        continue;
      }
      const relativePath = await placeInWorkspace({ source, destination, maxBytes });
      const stat = await fs.stat(path.join(destination.workspaceDir, ...relativePath.split("/")));
      const declared = normalizeMimeType(entry.type);
      const mimeType = declared ?? (await detectMime({ filePath: relativePath })) ?? "application/octet-stream";
      files.push({
        ref: {
          workspaceId: destination.workspaceId,
          path: relativePath,
          fileName: extractOriginalFilename(source),
          mimeType,
          size: stat.size,
        },
        index: entry.index,
      });
    } catch (error) {
      // The path names the sender's file, so only the failure's code is logged.
      const code =
        (error as NodeJS.ErrnoException | undefined)?.code ?? (error instanceof Error ? error.name : "error");
      logVerbose(`inbound media: could not add a file to the chat's workspace (${code})`);
    }
  }
  return { workspaceDir: destination.workspaceDir, files };
}

/**
 * The most a channel file may weigh to be copied into the workspace: the limit
 * the channel itself applied when it admitted the file (`mediaAdmissionLimit`,
 * recorded by the media store from the channel's own resolver: Telegram's
 * 100 MB default or a configured `mediaMaxMb`, each channel's own otherwise).
 * A file the store has no record of in this process (saved before a restart)
 * gets the store's own default, `MEDIA_MAX_BYTES`, the limit a save that names
 * none is held to. No channel default is restated here.
 */
export function resolveInboundMediaCopyMaxBytes(source: string): number {
  return mediaAdmissionLimit(source) ?? MEDIA_MAX_BYTES;
}

/** How many `<name>-<n>` alternatives to try before giving a file up. */
const MAX_NAME_ATTEMPTS = 50;

/**
 * Put `source` under the destination and return its workspace-relative path.
 * The media store's own name is used when it is free, or when the file already
 * there is this same file (a retried turn). Any other file already holding the
 * name keeps it, and this one takes the next free `<name>-<n>`, so a manifest
 * can never point at somebody else's file.
 */
async function placeInWorkspace(params: {
  source: string;
  destination: GeneratedMediaDestination;
  maxBytes: number;
}): Promise<string> {
  const parsed = path.parse(path.basename(params.source));
  for (let attempt = 0; attempt < MAX_NAME_ATTEMPTS; attempt++) {
    const name = attempt === 0 ? parsed.base : `${parsed.name}-${attempt}${parsed.ext}`;
    const relativePath = path.posix.join(params.destination.relativeDir, name);
    const target = path.join(params.destination.dir, name);
    const existing = await fs.lstat(target).catch(() => null);
    if (!existing) {
      await copyFileWithinRoot({
        sourcePath: params.source,
        rootDir: params.destination.workspaceDir,
        relativePath,
        maxBytes: params.maxBytes,
        rejectSourceHardlinks: true,
      });
      return relativePath;
    }
    if (existing.isFile() && (await isSameContent(params.source, target, existing.size))) {
      return relativePath;
    }
  }
  throw Object.assign(new Error("no free name in the inbound media folder"), { code: "ENAMECLASH" });
}

async function isSameContent(source: string, target: string, targetSize: number): Promise<boolean> {
  if ((await fs.stat(source)).size !== targetSize) {
    return false;
  }
  const [left, right] = await Promise.all([sha256(source), sha256(target)]);
  return left === right;
}

async function sha256(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) {
    hash.update(chunk as Buffer);
  }
  return hash.digest("hex");
}
