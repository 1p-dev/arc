import type * as Lark from "@larksuiteoapi/node-sdk";
import { requireExtensionDependency } from "player-one/plugin-sdk/infra-runtime";

export type LarkSdk = typeof Lark;

let cachedLarkSdk: LarkSdk | null = null;

/**
 * The Lark SDK, loaded on first use.
 *
 * Synchronous, and never awaited at module level: the plugin loader requires
 * plugin modules synchronously, and a top-level await here made the whole
 * feishu graph unloadable (ERR_REQUIRE_ASYNC_MODULE, #833). The client helpers
 * that use the SDK are synchronous too. The SDK is only installed in this
 * extension's own node_modules; requireExtensionDependency finds it from
 * source and from the dist-root chunk the build moves this module into.
 */
export function loadLarkSdk(): LarkSdk {
  cachedLarkSdk ??= requireExtensionDependency(import.meta.url, "feishu", "@larksuiteoapi/node-sdk") as LarkSdk;
  return cachedLarkSdk;
}
