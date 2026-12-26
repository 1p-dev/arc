import { resolveAgentName } from "../../agents/agent-name.js";
import { resolveAgentDir, resolveAgentWorkspaceDir } from "../../agents/agent-scope.js";
import { resolveAgentIdentity } from "../../agents/identity.js";
import { resolveConfiguredModelRef, resolveThinkingDefault } from "../../agents/model-selection.js";
import { resolveAgentTimeoutMs } from "../../agents/timeout.js";
import { ensureAgentWorkspace } from "../../agents/workspace.js";
import { resolveSessionFilePath, resolveStorePath } from "../../config/sessions/paths.js";
import {
  getSessionEntry,
  loadSessionStore,
  saveSessionStore,
  upsertSessionStoreEntry,
} from "../../config/sessions/store.js";
import { tellOperatorChatIsDamaged } from "../../sessions/damaged-chat-notice.js";
import { createLazyRuntimeMethod, createLazyRuntimeModule } from "../../shared/lazy-runtime.js";
import type { PluginRuntime } from "./types.js";

function defineCachedValue<T extends object, K extends PropertyKey>(target: T, key: K, create: () => unknown): void {
  let cached: unknown;
  let ready = false;
  Object.defineProperty(target, key, {
    configurable: true,
    enumerable: true,
    get() {
      if (!ready) {
        cached = create();
        ready = true;
      }
      return cached;
    },
  });
}

const loadEmbeddedPiRuntime = createLazyRuntimeModule(() => import("./runtime-embedded-pi.runtime.js"));

export function createRuntimeAgent(): PluginRuntime["agent"] {
  const agentRuntime = {
    resolveDefaultModelRef: (cfg) => resolveConfiguredModelRef({ cfg }),
    resolveAgentDir,
    resolveAgentWorkspaceDir,
    resolveAgentIdentity,
    resolveAgentName,
    resolveThinkingDefault,
    resolveAgentTimeoutMs,
    ensureAgentWorkspace,
  } satisfies Omit<PluginRuntime["agent"], "defaultModelAfterRefusal" | "runEmbeddedPiAgent" | "session"> &
    Partial<Pick<PluginRuntime["agent"], "defaultModelAfterRefusal" | "runEmbeddedPiAgent" | "session">>;

  defineCachedValue(agentRuntime, "runEmbeddedPiAgent", () =>
    createLazyRuntimeMethod(loadEmbeddedPiRuntime, (runtime) => runtime.runEmbeddedPiAgent),
  );
  defineCachedValue(agentRuntime, "defaultModelAfterRefusal", () =>
    createLazyRuntimeMethod(loadEmbeddedPiRuntime, (runtime) => runtime.defaultModelAfterRefusal),
  );
  defineCachedValue(agentRuntime, "session", () => ({
    resolveStorePath,
    loadSessionStore,
    saveSessionStore,
    getSessionEntry,
    upsertSessionStoreEntry,
    resolveSessionFilePath,
    tellOperatorChatIsDamaged,
  }));

  return agentRuntime as PluginRuntime["agent"];
}
