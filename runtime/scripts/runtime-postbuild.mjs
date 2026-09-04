import { pathToFileURL } from "node:url";
import { copyBundledPluginMetadata } from "./copy-bundled-plugin-metadata.mjs";
import { copyPluginSdkRootAlias } from "./copy-plugin-sdk-root-alias.mjs";
import { stageBundledPluginRuntimeDeps } from "./stage-bundled-plugin-runtime-deps.mjs";
import { stageBundledPluginRuntime } from "./stage-bundled-plugin-runtime.mjs";
import { writeOfficialChannelCatalog } from "./write-official-channel-catalog.mjs";

// Async since 2026-09-04: staging the bundled extensions' runtime dependencies
// runs its installs concurrently, so this step and its callers await.
export async function runRuntimePostBuild(params = {}) {
  copyPluginSdkRootAlias(params);
  copyBundledPluginMetadata(params);
  writeOfficialChannelCatalog(params);
  await stageBundledPluginRuntimeDeps(params);
  stageBundledPluginRuntime(params);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  await runRuntimePostBuild();
}
