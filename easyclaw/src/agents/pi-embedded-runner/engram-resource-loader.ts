import type { AgentSession } from "@earendil-works/pi-coding-agent/core/agent-session";
import { createExtensionRuntime } from "@earendil-works/pi-coding-agent/core/extensions/loader";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent/core/extensions/types";
import type { PathMetadata } from "@earendil-works/pi-coding-agent/core/package-manager";
import {
  DefaultResourceLoader,
  type ResourceLoader,
} from "@earendil-works/pi-coding-agent/core/resource-loader";
import type { SettingsManager } from "@earendil-works/pi-coding-agent/core/settings-manager";
import { isEngramAgentId } from "../../engram/runtime-policy.js";

class EngramResourceLoader implements ResourceLoader {
  private readonly extensions = {
    extensions: [],
    errors: [],
    runtime: createExtensionRuntime(),
  };
  private readonly emptyDiagnostics = { diagnostics: [] };
  private readonly pathMetadata = new Map();

  constructor(private readonly systemPrompt: string) {}

  getExtensions(): ReturnType<ResourceLoader["getExtensions"]> {
    return this.extensions;
  }

  getSkills(): ReturnType<ResourceLoader["getSkills"]> {
    return { ...this.emptyDiagnostics, skills: [] };
  }

  getPrompts(): ReturnType<ResourceLoader["getPrompts"]> {
    return { ...this.emptyDiagnostics, prompts: [] };
  }

  getThemes(): ReturnType<ResourceLoader["getThemes"]> {
    return { ...this.emptyDiagnostics, themes: [] };
  }

  getAgentsFiles(): ReturnType<ResourceLoader["getAgentsFiles"]> {
    return { agentsFiles: [] };
  }

  getSystemPrompt(): string {
    return this.systemPrompt;
  }

  getAppendSystemPrompt(): string[] {
    return [];
  }

  getPathMetadata(): Map<string, PathMetadata> {
    return this.pathMetadata;
  }

  extendResources(_paths: Parameters<ResourceLoader["extendResources"]>[0]): void {
    throw new Error("engram_resource_extension_forbidden");
  }

  async reload(): Promise<void> {}
}

export async function createEmbeddedResourceLoader(params: {
  agentId: string | undefined;
  cwd: string;
  agentDir: string;
  settingsManager: SettingsManager;
  extensionFactories: ExtensionFactory[];
  systemPrompt: string;
}): Promise<ResourceLoader | undefined> {
  const isEngram = isEngramAgentId(params.agentId);
  if (!isEngram && params.extensionFactories.length === 0) {
    return undefined;
  }
  if (isEngram && !params.systemPrompt.trim()) {
    throw new Error("engram_resource_loader_prompt_required");
  }

  if (isEngram) {
    return new EngramResourceLoader(params.systemPrompt);
  }

  const loader = new DefaultResourceLoader({
    cwd: params.cwd,
    agentDir: params.agentDir,
    settingsManager: params.settingsManager,
    extensionFactories: params.extensionFactories,
    noThemes: true,
  });
  await loader.reload();
  return loader;
}

export function assertEngramSessionIsolation(params: {
  agentId: string | undefined;
  session: AgentSession;
  expectedToolNames: readonly string[];
  expectedSystemPrompt: string;
}): void {
  if (!isEngramAgentId(params.agentId)) return;

  const actualToolNames = params.session.getActiveToolNames();
  if (
    actualToolNames.length !== params.expectedToolNames.length ||
    actualToolNames.some((name, index) => name !== params.expectedToolNames[index])
  ) {
    throw new Error(
      `engram_session_tool_surface_violation:expected=${JSON.stringify(params.expectedToolNames)}:actual=${JSON.stringify(actualToolNames)}`,
    );
  }

  const loader = params.session.resourceLoader;
  const leakedResources = [
    loader.getExtensions().extensions.length > 0 ? "extensions" : null,
    loader.getSkills().skills.length > 0 ? "skills" : null,
    loader.getPrompts().prompts.length > 0 ? "prompts" : null,
    loader.getThemes().themes.length > 0 ? "themes" : null,
    loader.getAgentsFiles().agentsFiles.length > 0 ? "agent_files" : null,
    loader.getAppendSystemPrompt().length > 0 ? "append_system_prompt" : null,
    loader.getSystemPrompt() !== params.expectedSystemPrompt ? "system_prompt" : null,
    params.session.systemPrompt !== params.expectedSystemPrompt ? "session_system_prompt" : null,
  ].filter((name): name is string => name !== null);
  if (leakedResources.length > 0) {
    throw new Error(`engram_session_resource_surface_violation:${leakedResources.join(",")}`);
  }
}
