import { createRequire } from "node:module";
import type * as Lark from "@larksuiteoapi/node-sdk";

export type LarkSdk = typeof Lark;

const LARK_SDK_PACKAGE = "@larksuiteoapi/node-sdk";

let cachedLarkSdk: LarkSdk | null = null;

/**
 * The Lark SDK, loaded on first use.
 *
 * Synchronous, and never awaited at module level: the plugin loader requires
 * plugin modules synchronously, and a top-level await here made the whole
 * feishu graph unloadable (ERR_REQUIRE_ASYNC_MODULE, #833). The client helpers
 * that use the SDK are synchronous too.
 *
 * Two places to resolve it from. The SDK stays external to the build and its
 * only installed copy is this extension's own node_modules (staged into
 * dist/extensions/feishu/node_modules). In source, and wherever this file stays
 * inside the extension, a require anchored on this file finds it. The build
 * moves this module into a shared chunk at the dist root, where that require
 * finds nothing, so the second anchor is the extension's directory as seen
 * from the dist root.
 */
export function loadLarkSdk(): LarkSdk {
  if (cachedLarkSdk) {
    return cachedLarkSdk;
  }
  const anchors = [import.meta.url, new URL("./extensions/feishu/index.js", import.meta.url).href];
  let notFound: unknown;
  for (const anchor of anchors) {
    try {
      cachedLarkSdk = createRequire(anchor)(LARK_SDK_PACKAGE) as LarkSdk;
      return cachedLarkSdk;
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code !== "MODULE_NOT_FOUND") {
        throw error;
      }
      notFound ??= error;
    }
  }
  throw notFound;
}
