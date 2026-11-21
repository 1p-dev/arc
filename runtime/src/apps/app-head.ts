/**
 * What the runtime puts first in the `<head>` of every page an Arc app serves (`app-serve.ts`), as the frame protocol
 * says (the design of 21 Nov 2026, "The frame protocol"): the instance id in
 * `<meta name="player-one-app-instance" content="<instanceId>">`, then `<script src="__sdk.js"></script>`, so the SDK
 * (`runtime/assets/apps/sdk.js`) exists before the app's own scripts run and knows which instance it is. A viewport
 * tag is added when the page has none, as hosting adds one.
 *
 * The script's address is relative, and the SDK is served under that name in every folder of the app, so a page in a
 * folder below the app's top loads it too. A page with no `<head>` tag is served unchanged, for the reason hosting's
 * page head gives: anything put before its first tag could land ahead of the doctype. Such a page has no SDK.
 */

import { DEVICE_VIEWPORT_TAG } from "../agents/tools/host-site-page-head.js";
import { APP_INSTANCE_ID_PATTERN } from "./app-credential.js";

/** The meta tag's name, which the SDK reads. Its copy in the SDK is pinned by the frame protocol's parity test. */
export const APP_INSTANCE_META_NAME = "player-one-app-instance";
/** The SDK's file name inside an app: virtual, never read from the app's folder, so an app cannot shadow it. */
export const APP_SDK_FILE = "__sdk.js";

const HEAD_OPEN = /<head(?:\s[^>]*)?>/i;
const VIEWPORT_TAG = /<meta\b[^>]*\bname\s*=\s*["']?viewport\b/i;

/** The two tags, exactly as the protocol states them. */
export function appHeadTags(instanceId: string): string {
  if (!APP_INSTANCE_ID_PATTERN.test(instanceId)) {
    throw new Error("not an app instance id");
  }
  return `<meta name="${APP_INSTANCE_META_NAME}" content="${instanceId}"><script src="${APP_SDK_FILE}"></script>`;
}

export function withAppHead(html: Buffer, instanceId: string): Buffer {
  const text = html.toString("utf8");
  const match = HEAD_OPEN.exec(text);
  if (!match) {
    return html;
  }
  const at = match.index + match[0].length;
  const viewport = VIEWPORT_TAG.test(text) ? "" : DEVICE_VIEWPORT_TAG;
  return Buffer.from(text.slice(0, at) + appHeadTags(instanceId) + viewport + text.slice(at), "utf8");
}
