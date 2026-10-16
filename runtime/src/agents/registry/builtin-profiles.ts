/**
 * The capability profile shape, and the built-in defaults a fresh install
 * ships with.
 *
 * A profile is what the coordinator reasons over when it picks an agent for a
 * task: capabilities, strengths and anti-patterns, read by an LLM rather than
 * matched algorithmically. Data only -- `profiles.ts` composes these with each
 * agent's card on disk.
 */

import { DEFAULT_MAIN_AGENT_NAME } from "../../canon/default-names.js";

export type AgentProfile = {
  agentId: string;
  name: string;
  domain: string;
  /** "worker" agents appear in the coordinator's selection block. Others are display-only. */
  role: "worker" | "coordinator" | "orchestrator" | "engram" | "passthrough";
  capabilities: string[];
  strengths: string;
  antiPatterns: string[];
  /** Index-time search aliases (operator-language synonyms) carried over from
   *  the source pack's template.yaml at forge time. Scored at weight 4 by the
   *  context_search `agents` provider -- same tier as the template scorer --
   *  so a forged agent is findable by the same words as its template. */
  searchKeywords?: string[];
  /** Skills to auto-load at session start. The agent receives a directive to read these before starting work. */
  preloadSkills?: string[];
  /** Model override for this agent (a `<provider>/<model>` ref). Undefined means site default. */
  model?: string;

  // --- Provisioning fields (consumed by agent-provision.ts) ---
  // Present only on agents that plugin-startup should auto-create workspace
  // + config entries for. `main` is provisioned by Player One itself so its
  // profile carries only the runtime/routing fields above.
  /** Free-text description seeded into the agent's bootstrap workspace. */
  description?: string;
  /** Filename inside plugin/assets/avatars/. Copied into the agent workspace. */
  avatarAsset?: string;
  /** Emoji shown in the agent's identity. */
  emoji?: string;
  /** Default voice config seeded into voice-config.json on first bootstrap. */
  voice?: { ttsVoiceId: string; ttsVoiceName: string };
};

/**
 * Default profile data for the four core agents a fresh install ships with.
 * Specialist profiles (coder / researcher / designer / writer / sysadmin /
 * debugger) moved to template packs under `runtime/assets/templates/packs/<id>/`
 * post-Forge-redesign -- operators pick them up from the gallery on demand.
 *
 * Legacy installs that already provisioned those specialists keep working
 * fine: their stored config + prompt-config.json supply strengths, and the
 * non-core agent sweep in agent-provision.ts resolves their tools/skills as
 * before. This list is only the default-profile fallback for the four core
 * ids a new install gets out of the box.
 */
export const BUILTIN_PROFILES: AgentProfile[] = [
  {
    agentId: "main",
    // The name a fresh install's main agent has until the operator names it,
    // the first thing onboarding asks. Seeded once into its profile.json, so
    // an install that already has one keeps the name it holds.
    name: DEFAULT_MAIN_AGENT_NAME,
    domain: "general",
    role: "worker",
    capabilities: ["conversation", "triage", "task-routing", "general-purpose", "multi-domain"],
    strengths:
      "Your main agent. First point of contact for all conversations, triage, and routing work to specialists.",
    antiPatterns: [],
    preloadSkills: [],
  },
  {
    agentId: "general",
    name: "General",
    domain: "general",
    role: "worker",
    capabilities: ["general-purpose", "multi-domain", "fallback", "delegation-target"],
    strengths:
      "Lightweight generic worker for routine tasks that do not need main's full context. Quick lookups, small file edits, throwaway research -- anything cheap that main would rather delegate to keep its own session short.",
    antiPatterns: [],
    preloadSkills: ["web-tools"],
    description:
      "Lightweight generic worker. Stand-in for basic tasks that don't need main's full context -- quick lookups, small file edits, throwaway research, anything that's routine and cheap. Main can delegate to keep its own session short.",
    avatarAsset: "general.webp",
    emoji: "🙂",
  },
  {
    agentId: "passthrough",
    name: "Passthrough",
    domain: "utility",
    role: "passthrough",
    capabilities: ["llm-relay", "endpoint"],
    strengths: "System-level passthrough that supplies a clear endpoint for other services. No system prompt or tools.",
    antiPatterns: [],
    preloadSkills: [],
    description:
      "System-level passthrough that supplies a clear endpoint for other services. No system prompt or tools.",
    avatarAsset: "passthrough.webp",
    emoji: "⚡",
  },
  {
    agentId: "flowdown-compiler",
    name: "Flowdown Compiler",
    domain: "flowdown",
    role: "worker",
    capabilities: [
      "flowdown-compilation",
      "mini-app-generation",
      "runtime-artifact-builds",
      "smoke-testing",
      "flowdown-tests",
    ],
    strengths:
      "Dedicated compiler for Flowdown. Turns readable FLOW.md specifications into maintainable mini-app artifacts with config, source files, smoke tests, persistence, runtime calls, and a single manifest. Smokes its own work and calls flow.build.",
    antiPatterns: [
      "operator conversation",
      "general task routing",
      "manual business process execution",
      "using LLM calls as API adapters",
    ],
    preloadSkills: ["flowdown-compiler-system"],
    description:
      "Dedicated Flowdown compiler. Converts FLOW.md source into runnable mini-app artifacts with maintainable source, JSON config, local smoke tests, app-owned persistence, and a single manifest. Smokes its own work via flow.build and returns the accepted build id.",
    avatarAsset: "content-auditor.webp",
    emoji: "🛠️",
  },
  {
    agentId: "engram",
    name: "Engram",
    domain: "memory",
    role: "engram",
    capabilities: ["memory-consolidation", "inbox-sort", "concept-merging", "memory-system-maintenance"],
    strengths:
      "Reserved system agent that consolidates one Memory Space per sleep run. Its complete prompt and fixed tools are isolated from ordinary worker configuration; the active run supplies and enforces the target.",
    antiPatterns: [
      "general task execution",
      "conversation with operator",
      "writing across multiple memory systems in a single run",
      "inventing content not present in the inbox",
    ],
    preloadSkills: [],
    description:
      "Maintains Memory Spaces by organising pending notes into durable, searchable memory during scheduled sleep cycles.",
    avatarAsset: "engram.png",
    emoji: "🧠",
  },
  {
    agentId: "coordinator",
    name: "Coordinator",
    domain: "orchestration",
    role: "coordinator",
    capabilities: ["planning", "task-decomposition", "agent-selection", "progress-monitoring", "failure-handling"],
    strengths:
      "Job orchestration: planning work, selecting agents, delegating tasks, monitoring progress, and driving jobs to completion.",
    antiPatterns: ["task-execution", "code-implementation", "document-writing"],
    preloadSkills: [],
    description:
      "Autonomous job orchestration process. Delegates all work to specialist agents, monitors progress, handles failures, and drives jobs to completion. Never performs task work directly.",
    avatarAsset: "coordinator.webp",
    emoji: "🎬",
    voice: { ttsVoiceId: "onwK4e9ZLuTAKqWW03F9", ttsVoiceName: "Daniel" },
  },
];
