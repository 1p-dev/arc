import type { IncomingMessage, ServerResponse } from "node:http";
import { AVATAR_NOSNIFF_HEADERS } from "../agents/avatar-cache.js";
import { readChatPictureFile } from "./chat-picture-files.js";

const PICTURE_PATH = /^\/__avatars__\/chats\/([^/]+)\.webp$/;

/**
 * `GET /__avatars__/chats/<name>.webp`: the image of a chat's picture, read
 * without sign-in like the rest of the prefix (`chat-picture-files.ts` says why
 * that is safe). A name no chat uses, a deleted chat's included, answers as one
 * that never was. False for any other path. Images come in through
 * `sidebar.chats.set_picture`, never here.
 */
export async function handleChatPictureRequest(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  const name = PICTURE_PATH.exec((req.url ?? "").split("?", 1)[0] ?? "")?.[1];
  if (!name) {
    return false;
  }
  const method = (req.method ?? "GET").toUpperCase();
  if (method !== "GET" && method !== "HEAD") {
    res.writeHead(405, { "Content-Type": "text/plain", Allow: "GET, HEAD" });
    res.end("method not allowed");
    return true;
  }
  const webp = await readChatPictureFile(name);
  if (!webp) {
    res.writeHead(404, { "Content-Type": "text/plain", "Cache-Control": "no-store" });
    res.end("not found");
    return true;
  }
  res.writeHead(200, {
    ...AVATAR_NOSNIFF_HEADERS,
    "Content-Type": "image/webp",
    "Content-Length": webp.length,
    // A name's bytes never change. Private: only the browser that was given the name keeps them.
    "Cache-Control": "private, max-age=31536000, immutable",
    "Cross-Origin-Resource-Policy": "cross-origin",
  });
  res.end(method === "HEAD" ? undefined : webp);
  return true;
}
