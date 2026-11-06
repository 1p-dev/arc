import { basename, isAbsolute, resolve } from "node:path";
import { loadWebMediaRaw, resolveSessionMediaLocalRoots } from "player-one/plugin-sdk/media-runtime";
import type { PlayerOneConfig } from "../runtime-api.js";

/**
 * A local file `feishu_doc` uploads into a document (#94). It is read the way a message send reads an attachment
 * (#92): only from what the requesting session may read (the media roots, the agent's workspace, the chat's
 * project workspace), through the protected-path reader, so the live config, auth and device stores, links out of a
 * root and another project's files are refused. A relative path is the chat's workspace's. The roots are checked
 * before anything about the file is looked at, so a refusal never says whether a file exists.
 */

export interface DocUploadSession {
  config?: PlayerOneConfig;
  agentId?: string;
  sessionKey?: string;
  workspaceDir?: string;
}

/** A path, not inline data: `~`, `./`, `../` or an absolute path. Anything else is base64 or a data URI. */
export function looksLikeLocalPath(input: string): boolean {
  return input.startsWith("~") || input.startsWith("./") || input.startsWith("../") || isAbsolute(input);
}

export async function readDocUploadFile(
  input: string,
  session: DocUploadSession,
  maxBytes: number,
  explicitFileName?: string,
): Promise<{ buffer: Buffer; fileName: string }> {
  const { roots, workspaceDir } = resolveSessionMediaLocalRoots({
    cfg: session.config,
    agentId: session.agentId,
    sessionKey: session.sessionKey,
    runtimeWorkspaceDir: session.workspaceDir,
  });
  if (input.startsWith("~")) {
    throw new Error(`Give the file's path in the chat's workspace, not under "~": "${input}".`);
  }
  if (!isAbsolute(input) && !workspaceDir) {
    throw new Error(`"${input}" is relative, and this chat has no workspace to resolve it in: give an absolute path.`);
  }
  const absolute = isAbsolute(input) ? input : resolve(workspaceDir as string, input);
  const loaded = await loadWebMediaRaw(absolute, { maxBytes, localRoots: roots });
  return { buffer: loaded.buffer, fileName: explicitFileName || loaded.fileName || basename(absolute) };
}
