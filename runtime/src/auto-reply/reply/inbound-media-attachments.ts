import fs from "node:fs/promises";
import path from "node:path";
import type { EasyConfig } from "../../config/config.js";
import { logVerbose } from "../../globals.js";
import { copyFileWithinRoot } from "../../infra/fs-safe.js";
import { detectMime, normalizeMimeType } from "../../media/mime.js";
import { extractOriginalFilename } from "../../media/store.js";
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
 * gets no reference. A file already copied is not copied again, so a retried
 * turn does no extra work. Never throws: a file that cannot be copied is left
 * out, and the message is no worse than it was.
 */
export async function importInboundMediaAttachments(params: {
  ctx: MsgContext;
  cfg: EasyConfig;
  agentId: string;
  sessionKey?: string;
  workspaceDir: string;
  /** Tests substitute the destination; production resolves the chat's workspace. */
  resolveDestination?: (params: GeneratedMediaParams) => GeneratedMediaDestination | null;
}): Promise<ChatAttachmentManifestRef[]> {
  const { ctx } = params;
  if (ctx.MediaRemoteHost) {
    return [];
  }
  // The files the inbound media note names, and only those: a voice note
  // already transcribed, or a picture already described, reaches the model as
  // words, and a manifest entry would put the file back in front of it.
  const noted = resolveInboundMediaNoteEntries(ctx);
  if (noted.length === 0) {
    return [];
  }
  const destination = (params.resolveDestination ?? resolveInboundMediaDestination)({
    sessionKey: params.sessionKey,
    agentId: params.agentId,
    runtimeWorkspaceDir: params.workspaceDir,
    config: params.cfg,
  });
  if (!destination) {
    return [];
  }
  const refs: ChatAttachmentManifestRef[] = [];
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
      const fileName = path.basename(source);
      const relativePath = path.posix.join(destination.relativeDir, fileName);
      const target = path.join(destination.dir, fileName);
      const existing = await fs.stat(target).catch(() => null);
      if (!existing?.isFile()) {
        await copyFileWithinRoot({
          sourcePath: source,
          rootDir: destination.workspaceDir,
          relativePath,
          rejectSourceHardlinks: true,
        });
      }
      const stat = await fs.stat(target);
      const declared = normalizeMimeType(entry.type);
      const mimeType = declared ?? (await detectMime({ filePath: target })) ?? "application/octet-stream";
      refs.push({
        workspaceId: destination.workspaceId,
        path: relativePath,
        fileName: extractOriginalFilename(source),
        mimeType,
        size: stat.size,
      });
    } catch (error) {
      // The path names the sender's file, so only the failure's code is logged.
      const code =
        (error as NodeJS.ErrnoException | undefined)?.code ?? (error instanceof Error ? error.name : "error");
      logVerbose(`inbound media: could not add a file to the chat's workspace (${code})`);
    }
  }
  return refs;
}
