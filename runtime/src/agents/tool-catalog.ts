export type ToolProfileId = "minimal" | "coding" | "messaging" | "full";

type ToolProfilePolicy = {
  allow?: string[];
  deny?: string[];
};

export type CoreToolSection = {
  id: string;
  label: string;
  tools: Array<{
    id: string;
    label: string;
    description: string;
  }>;
};

type CoreToolDefinition = {
  id: string;
  label: string;
  description: string;
  sectionId: string;
  profiles: ToolProfileId[];
  includeInPlayerOneGroup?: boolean;
};

const CORE_TOOL_SECTION_ORDER: Array<{ id: string; label: string }> = [
  { id: "fs", label: "Files" },
  { id: "runtime", label: "Runtime" },
  { id: "web", label: "Web" },
  { id: "memory", label: "Memory" },
  { id: "sessions", label: "Sessions" },
  { id: "ui", label: "UI" },
  { id: "messaging", label: "Messaging" },
  { id: "automation", label: "Automation" },
  { id: "nodes", label: "Nodes" },
  { id: "agents", label: "Agents" },
  { id: "media", label: "Media" },
];

const CORE_TOOL_DEFINITIONS: CoreToolDefinition[] = [
  {
    id: "read",
    label: "read",
    description: "Read file contents",
    sectionId: "fs",
    profiles: ["coding"],
  },
  {
    id: "summarise_file",
    label: "summarise_file",
    description:
      "Summarise large readable files from their original path using disk-backed document conversion and bounded reads",
    sectionId: "fs",
    profiles: ["minimal", "coding", "messaging"],
    includeInPlayerOneGroup: true,
  },
  {
    id: "write",
    label: "write",
    description: "Create or overwrite files",
    sectionId: "fs",
    profiles: ["coding"],
  },
  {
    id: "edit",
    label: "edit",
    description: "Make precise edits",
    sectionId: "fs",
    profiles: ["coding"],
  },
  {
    id: "apply_patch",
    label: "apply_patch",
    description: "Patch files (OpenAI)",
    sectionId: "fs",
    profiles: ["coding"],
  },
  {
    id: "exec",
    label: "exec",
    description: "Run shell commands",
    sectionId: "runtime",
    profiles: ["coding"],
  },
  {
    id: "process",
    label: "process",
    description: "Manage background processes",
    sectionId: "runtime",
    profiles: ["coding"],
  },
  {
    id: "web_search",
    label: "web_search",
    description: "Search the web",
    sectionId: "web",
    profiles: ["coding"],
    includeInPlayerOneGroup: true,
  },
  {
    id: "web_fetch",
    label: "web_fetch",
    description: "Fetch web content",
    sectionId: "web",
    profiles: ["coding"],
    includeInPlayerOneGroup: true,
  },
  {
    id: "memory_search",
    label: "memory_search",
    description: "Semantic search",
    sectionId: "memory",
    profiles: ["coding"],
    includeInPlayerOneGroup: true,
  },
  {
    id: "memory_get",
    label: "memory_get",
    description: "Read memory files",
    sectionId: "memory",
    profiles: ["coding"],
    includeInPlayerOneGroup: true,
  },
  {
    id: "sessions_list",
    label: "sessions_list",
    description: "List sessions",
    sectionId: "sessions",
    profiles: ["coding", "messaging"],
    includeInPlayerOneGroup: true,
  },
  {
    id: "sessions_history",
    label: "sessions_history",
    description: "Session history",
    sectionId: "sessions",
    profiles: ["coding", "messaging"],
    includeInPlayerOneGroup: true,
  },
  {
    id: "session_reports",
    label: "session_reports",
    description: "Compaction reports for a session",
    sectionId: "sessions",
    profiles: ["coding", "messaging"],
    includeInPlayerOneGroup: true,
  },
  {
    id: "sessions_send",
    label: "sessions_send",
    description: "Send to session",
    sectionId: "sessions",
    profiles: ["coding", "messaging"],
    includeInPlayerOneGroup: true,
  },
  {
    id: "agent_chat",
    label: "agent_chat",
    description: "Persistent typed agent chat",
    sectionId: "sessions",
    profiles: ["coding", "messaging"],
    includeInPlayerOneGroup: true,
  },
  {
    id: "sessions_spawn",
    label: "sessions_spawn",
    description: "Spawn sub-agent",
    sectionId: "sessions",
    profiles: ["coding"],
    includeInPlayerOneGroup: true,
  },
  {
    id: "sessions_yield",
    label: "sessions_yield",
    description: "End turn to receive sub-agent results",
    sectionId: "sessions",
    profiles: ["coding"],
    includeInPlayerOneGroup: true,
  },
  {
    id: "subagents",
    label: "subagents",
    description: "Manage sub-agents",
    sectionId: "sessions",
    profiles: ["coding"],
    includeInPlayerOneGroup: true,
  },
  {
    id: "session_status",
    label: "session_status",
    description: "Session status",
    sectionId: "sessions",
    profiles: ["minimal", "coding", "messaging"],
    includeInPlayerOneGroup: true,
  },
  {
    id: "browser",
    label: "browser",
    description: "Control web browser",
    sectionId: "ui",
    profiles: [],
    includeInPlayerOneGroup: true,
  },
  {
    id: "chat_folders",
    label: "chat_folders",
    description: "Organise Project chats into nested sidebar folders",
    sectionId: "ui",
    profiles: [],
    includeInPlayerOneGroup: true,
  },
  {
    id: "phone_line",
    label: "phone_line",
    description: "Register phone lines and control live telephone calls",
    sectionId: "messaging",
    profiles: [],
    includeInPlayerOneGroup: true,
  },
  {
    id: "message",
    label: "message",
    description: "Send messages",
    sectionId: "messaging",
    profiles: ["messaging"],
    includeInPlayerOneGroup: true,
  },
  {
    id: "cron",
    label: "cron",
    description: "Schedule tasks",
    sectionId: "automation",
    profiles: ["coding"],
    includeInPlayerOneGroup: true,
  },
  {
    id: "timer",
    label: "timer",
    description: "Schedule a callback into the current chat",
    sectionId: "automation",
    profiles: ["minimal", "coding", "messaging"],
    includeInPlayerOneGroup: true,
  },
  {
    id: "webhook",
    label: "webhook",
    description: "Create + manage inbound webhooks (Plan 04)",
    sectionId: "automation",
    profiles: ["coding"],
    includeInPlayerOneGroup: true,
  },
  {
    id: "gateway",
    label: "gateway",
    description: "Gateway control",
    sectionId: "automation",
    profiles: [],
    includeInPlayerOneGroup: true,
  },
  {
    id: "nodes",
    label: "nodes",
    description: "Nodes + devices",
    sectionId: "nodes",
    profiles: [],
    includeInPlayerOneGroup: true,
  },
  {
    id: "agents_list",
    label: "agents_list",
    description: "List agents",
    sectionId: "agents",
    profiles: [],
    includeInPlayerOneGroup: true,
  },
  {
    id: "image",
    label: "image",
    description: "Image understanding",
    sectionId: "media",
    profiles: ["coding"],
    includeInPlayerOneGroup: true,
  },
  {
    id: "image_generate",
    label: "image_generate",
    description: "Image generation",
    sectionId: "media",
    profiles: ["coding"],
    includeInPlayerOneGroup: true,
  },
  {
    id: "decide",
    label: "decide",
    description: "Typed judgments with probabilities from a judgment model",
    sectionId: "automation",
    profiles: ["coding", "messaging"],
    includeInPlayerOneGroup: true,
  },
  {
    id: "tts",
    label: "tts",
    description: "Text-to-speech conversion",
    sectionId: "media",
    profiles: [],
    includeInPlayerOneGroup: true,
  },
];

const CORE_TOOL_BY_ID = new Map<string, CoreToolDefinition>(CORE_TOOL_DEFINITIONS.map((tool) => [tool.id, tool]));

function listCoreToolIdsForProfile(profile: ToolProfileId): string[] {
  return CORE_TOOL_DEFINITIONS.filter((tool) => tool.profiles.includes(profile)).map((tool) => tool.id);
}

/**
 * Profiles grant CORE tools only. `listCoreToolIdsForProfile` reads
 * CORE_TOOL_DEFINITIONS, so a plugin-registered tool -- operator_notify,
 * teammate, tools_load, every oc_* surface -- can never be granted by naming a
 * profile, however broad the profile sounds. A policy of `{profile: "coding"}`
 * therefore yields NO plugin tools at all unless they are also listed in
 * `alsoAllow`, or guaranteed by the visibility floor in
 * plugin/src/tools-visibility.ts. This surprised #339 and is worth knowing
 * before reading a resolved policy as the whole story.
 */
const CORE_TOOL_PROFILES: Record<ToolProfileId, ToolProfilePolicy> = {
  minimal: {
    allow: listCoreToolIdsForProfile("minimal"),
  },
  coding: {
    allow: listCoreToolIdsForProfile("coding"),
  },
  messaging: {
    allow: listCoreToolIdsForProfile("messaging"),
  },
  full: {},
};

function buildCoreToolGroupMap() {
  const sectionToolMap = new Map<string, string[]>();
  for (const tool of CORE_TOOL_DEFINITIONS) {
    const groupId = `group:${tool.sectionId}`;
    const list = sectionToolMap.get(groupId) ?? [];
    list.push(tool.id);
    sectionToolMap.set(groupId, list);
  }
  const playerOneTools = CORE_TOOL_DEFINITIONS.filter((tool) => tool.includeInPlayerOneGroup).map((tool) => tool.id);
  return {
    "group:player-one": playerOneTools,
    ...Object.fromEntries(sectionToolMap.entries()),
  };
}

export const CORE_TOOL_GROUPS = buildCoreToolGroupMap();

export const PROFILE_OPTIONS = [
  { id: "minimal", label: "Minimal" },
  { id: "coding", label: "Coding" },
  { id: "messaging", label: "Messaging" },
  { id: "full", label: "Full" },
] as const;

export function resolveCoreToolProfilePolicy(profile?: string): ToolProfilePolicy | undefined {
  if (!profile) {
    return undefined;
  }
  const resolved = CORE_TOOL_PROFILES[profile as ToolProfileId];
  if (!resolved) {
    return undefined;
  }
  if (!resolved.allow && !resolved.deny) {
    return undefined;
  }
  return {
    allow: resolved.allow ? [...resolved.allow] : undefined,
    deny: resolved.deny ? [...resolved.deny] : undefined,
  };
}

export function listCoreToolSections(): CoreToolSection[] {
  return CORE_TOOL_SECTION_ORDER.map((section) => ({
    id: section.id,
    label: section.label,
    tools: CORE_TOOL_DEFINITIONS.filter((tool) => tool.sectionId === section.id).map((tool) => ({
      id: tool.id,
      label: tool.label,
      description: tool.description,
    })),
  })).filter((section) => section.tools.length > 0);
}

/**
 * The core tool ids a profile actually grants an agent.
 *
 * `full` sets no ceiling at all (`CORE_TOOL_PROFILES.full` is `{}`, so
 * `resolveCoreToolProfilePolicy` returns undefined and the policy filter never
 * clamps the core surface), which is why its grant cannot be read off
 * `CORE_TOOL_DEFINITIONS`: no definition lists "full" in its `profiles`.
 * Reading it as "the empty list" is the mistake that made the operator UI
 * believe a `full` agent had no profile tools.
 *
 * Callers outside this module -- the `agent.tools.catalogue` RPC, and through
 * it the Tools tab -- need this to know which tools an agent can call but
 * cannot see in its group template. A profile-granted tool is deniable; before
 * #729 the picker had no way to learn it existed.
 */
export function listCoreToolIdsGrantedByProfile(profile: string): string[] {
  if (profile === "full") {
    return CORE_TOOL_DEFINITIONS.map((tool) => tool.id);
  }
  if (!(profile in CORE_TOOL_PROFILES)) {
    return [];
  }
  return listCoreToolIdsForProfile(profile as ToolProfileId);
}

/** Every shipped profile with the core tools it grants, for the operator UI. */
export function listToolProfileGrants(): Array<{ id: ToolProfileId; label: string; tools: string[] }> {
  return PROFILE_OPTIONS.map((option) => ({
    id: option.id,
    label: option.label,
    tools: listCoreToolIdsGrantedByProfile(option.id).toSorted(),
  }));
}

export function resolveCoreToolProfiles(toolId: string): ToolProfileId[] {
  const tool = CORE_TOOL_BY_ID.get(toolId);
  if (!tool) {
    return [];
  }
  return [...tool.profiles];
}

export function isKnownCoreToolId(toolId: string): boolean {
  return CORE_TOOL_BY_ID.has(toolId);
}
