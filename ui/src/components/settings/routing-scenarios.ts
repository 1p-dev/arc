import type { RoutingPredicate, RoutingTestContext } from "@/gateway/routing";

// Human-meaning layer over the Model Router's raw predicates. Operators pick
// a SCENARIO ("Voice calls", "Job workers", "Coordinator"); the scenario
// compiles to the engine's predicate(s). The raw predicate builder stays
// available behind "Advanced conditions" -- scenarios are sugar, not a new
// rule model, so everything the runtime resolves/simulates is unchanged.

export interface RuleScenario {
  id: string;
  /** Operator-facing name, e.g. "Voice calls". */
  label: string;
  /** One-liner shown under the name. */
  description: string;
  when: RoutingPredicate[];
  /** Suggested chain role (pre-filled when the rule has none yet). */
  role?: string;
  /** Complete context for one-click simulation, when the scenario is previewable. */
  previewContext?: RoutingTestContext;
}

export const RULE_SCENARIOS: RuleScenario[] = [
  {
    id: "engram",
    label: "Engram memory maintenance",
    description:
      "Long, autonomous, tool-using memory maintenance. Choose a strong agentic model, such as a provider's recommended one.",
    when: [{ provider: "agent", value: "engram" }],
    role: "agentic",
  },
  {
    id: "coordinator",
    label: "Coordinator",
    description: "Everything the coordinator agent runs",
    when: [{ provider: "agent", value: "coordinator" }],
    role: "reasoning",
  },
  {
    id: "job-workers",
    label: "Job workers",
    description: "All job worker runs",
    when: [{ provider: "task", value: "job" }],
    role: "tool-use",
  },
  {
    // Every fire of a scheduled job routes as scope "cron" with its agent
    // (runtime cron/isolated-agent/model-selection.ts, cronRoutingContext), so
    // this rule serves scheduled jobs before their agents' own models. A
    // model named on the job, or a pin on the chat it runs in, still wins.
    id: "scheduled-jobs",
    label: "Scheduled jobs",
    description: "Every scheduled job without a model of its own",
    when: [{ provider: "scope", value: "cron" }],
  },
  {
    id: "flowdown-planner",
    label: "Flowdown planning",
    description: "Flowdown planner reasoning runs",
    when: [
      { provider: "agent", value: "flowdown-compiler" },
      { provider: "task", value: "job" },
      { provider: "scope", value: "reasoning" },
    ],
    role: "reasoning",
    previewContext: {
      agentId: "flowdown-compiler",
      taskKind: "job",
      scope: "reasoning",
    },
  },
  {
    id: "flowdown-compiler",
    label: "Flowdown compilation",
    description: "Flowdown compiler coding runs",
    when: [
      { provider: "agent", value: "flowdown-compiler" },
      { provider: "task", value: "job" },
      { provider: "scope", value: "coding" },
    ],
    role: "coding",
    previewContext: {
      agentId: "flowdown-compiler",
      taskKind: "job",
      scope: "coding",
    },
  },
  {
    id: "flowdown-coordinator",
    label: "Flowdown coordinator",
    description: "Verified Flowdown coordinator reasoning runs",
    when: [
      { provider: "agent", value: "coordinator" },
      { provider: "task", value: "job" },
      { provider: "scope", value: "reasoning" },
    ],
    role: "reasoning",
    previewContext: {
      agentId: "coordinator",
      taskKind: "job",
      scope: "reasoning",
    },
  },
  {
    id: "flows",
    label: "Flows",
    description: "All flow runtime runs",
    when: [{ provider: "task", value: "flow" }],
  },
  {
    id: "subagents",
    label: "Subagent runs",
    description: "Spawned subagent (sessions_spawn) runs",
    when: [{ provider: "task", value: "run" }],
  },
  {
    // Coding workers/runs declare routingScope "coding": the coordinator tags
    // its code workers, and the coding-router spawns inline coding workers with
    // it. Even with NO rule here the platform already routes a coding-scoped run
    // to a coding-capable, agentic model (built-in capability fallback) -- this
    // scenario lets an operator pin their own coding chain on top.
    id: "coding",
    label: "Coding",
    description: "Coding workers and inline coding runs",
    when: [{ provider: "scope", value: "coding" }],
    role: "coding",
  },
  {
    // Research/analysis workers declare routingScope "reasoning" (the role name
    // == the scope value). Same built-in capability fallback applies; this
    // scenario lets an operator pin a reasoning-strong chain.
    id: "research",
    label: "Research",
    description: "Research / analysis / reasoning runs",
    when: [{ provider: "scope", value: "reasoning" }],
    role: "reasoning",
  },
  {
    id: "voice",
    label: "Voice calls",
    description: "All voice-mode calls",
    when: [{ provider: "surface", value: "voice" }],
    role: "chat",
  },
  {
    id: "web",
    label: "Web chat",
    description: "Chats on the web UI",
    when: [{ provider: "surface", value: "ui" }],
    role: "chat",
  },
  {
    id: "fold",
    label: "Fold search",
    description: "Fold passthrough completions",
    when: [{ provider: "surface", value: "fold" }],
    role: "passthrough",
  },
  {
    // The auto-titler declares routingScope "auto-title" on its agent RPC
    // (and its session key carries the same scope segment), so this targets
    // ONLY title generation -- the passthrough agent's other duties
    // (provider tests, Fold work) are untouched. A cheap chat-capable model
    // is ideal here.
    id: "chat-titles",
    label: "Chat titles",
    description: "The automatic chat-title generator (a one-line task — a cheap model is perfect)",
    when: [{ provider: "scope", value: "auto-title" }],
    role: "passthrough",
  },
  {
    // context_search's ranker resolves its model under routingScope
    // "search-ranking" (runtime: SEARCH_RANKING_ROUTING_SCOPE). A rule here
    // picks that model; a decision model runs the judgement route.
    id: "search-ranking",
    label: "Search ranking",
    description: "The model that ranks context_search results against an agent's brief (a fast or decision model)",
    when: [{ provider: "scope", value: "search-ranking" }],
  },
  {
    // The browser tool's locate step (find and steps on act) resolves its
    // model under routingScope "browser-locate" (runtime:
    // BROWSER_LOCATE_ROUTING_SCOPE). A rule here picks that model; a decision
    // model runs the judgement route.
    id: "browser-locate",
    label: "Browser locate",
    description: "The model that picks which element on a web page an agent meant to click or type into (a fast or decision model)",
    when: [{ provider: "scope", value: "browser-locate" }],
  },
  {
    // The models tool's recommend action asks a chat model under routingScope
    // "model-recommend" (runtime: MODEL_RECOMMEND_ROUTING_SCOPE) when no
    // decision model answers. A rule here picks that chat model.
    id: "model-recommend",
    label: "Model recommendations",
    description: "The chat model that recommends a model for some work when no decision model is connected (a fast model)",
    when: [{ provider: "scope", value: "model-recommend" }],
  },
  {
    id: "telegram",
    label: "Telegram",
    description: "Messages arriving on the Telegram channel",
    when: [{ provider: "channel", value: "telegram" }],
    role: "chat",
  },
  {
    id: "whatsapp",
    label: "WhatsApp",
    description: "Messages arriving on the WhatsApp channel",
    when: [{ provider: "channel", value: "whatsapp" }],
    role: "chat",
  },
  {
    id: "email",
    label: "Email",
    description: "Messages arriving on the email channel",
    when: [{ provider: "channel", value: "email" }],
    role: "chat",
  },
  {
    id: "slack",
    label: "Slack",
    description: "Messages arriving on the Slack channel",
    when: [{ provider: "channel", value: "slack" }],
    role: "chat",
  },
  {
    id: "api",
    label: "API clients",
    description: "Direct OpenAI-compatible API callers",
    when: [{ provider: "surface", value: "api" }],
  },
  {
    id: "extension",
    label: "Browser extension",
    description: "Sidekick side-panel chats",
    when: [{ provider: "surface", value: "extension" }],
    role: "chat",
  },
];

export const FLOWDOWN_PREVIEW_SCENARIOS = RULE_SCENARIOS.filter(
  (scenario): scenario is RuleScenario & { previewContext: RoutingTestContext } =>
    scenario.id === "flowdown-planner" ||
    scenario.id === "flowdown-compiler" ||
    scenario.id === "flowdown-coordinator",
);

// Friendly names for raw predicate values, used wherever a rule is described
// in a sentence (rule rows, simulator). The engine keys stay what they are.
export const SURFACE_LABELS: Record<string, string> = {
  ui: "Web",
  fold: "Fold",
  cli: "CLI",
  voice: "Voice",
  extension: "Browser extension",
  messaging: "Messaging",
  api: "API",
};

export const TASK_LABELS: Record<string, string> = {
  job: "Job worker",
  flow: "Flow",
  run: "Subagent run",
};

export const CHANNEL_LABELS: Record<string, string> = {
  webchat: "Web",
  telegram: "Telegram",
  whatsapp: "WhatsApp",
  email: "Email",
  slack: "Slack",
  discord: "Discord",
  signal: "Signal",
};

export const SCOPE_LABELS: Record<string, string> = {
  "auto-title": "Chat titles",
  "search-ranking": "Search ranking",
  "browser-locate": "Browser locate",
  "model-recommend": "Model recommendations",
  "summarise-file": "File summaries",
  test: "Provider tests",
  aa: "Web chat",
  subagent: "Subagent",
  "flow-runtime": "Flow runtime",
  voice: "Voice",
  coding: "Coding",
  reasoning: "Research",
  "flowdown-lint": "Flowdown lint",
  cron: "Scheduled jobs",
};

/** Friendly display for one predicate value (falls back to the raw value). */
export function predicateValueLabel(provider: string, value: string): string {
  if (provider === "surface") return SURFACE_LABELS[value] ?? value;
  if (provider === "task") return TASK_LABELS[value] ?? value;
  if (provider === "channel") return CHANNEL_LABELS[value] ?? value;
  if (provider === "scope") return SCOPE_LABELS[value] ?? value;
  if (provider === "agent") return value.charAt(0).toUpperCase() + value.slice(1);
  return value;
}

function predicateEquals(a: RoutingPredicate, b: RoutingPredicate): boolean {
  const op = (p: RoutingPredicate) => p.op ?? "eq";
  return (
    a.provider === b.provider &&
    op(a) === op(b) &&
    JSON.stringify(a.value) === JSON.stringify(b.value)
  );
}

/** The scenario a rule's conditions exactly correspond to, if any. */
export function matchScenario(when: RoutingPredicate[]): RuleScenario | undefined {
  return RULE_SCENARIOS.find(
    (s) =>
      s.when.length === when.length &&
      s.when.every((pred, i) => predicateEquals(pred, when[i])),
  );
}

/** A specific-agent rule ("Agent is <name>") that isn't one of the presets. */
export function matchAgentScenario(when: RoutingPredicate[]): string | undefined {
  if (when.length !== 1) return undefined;
  const pred = when[0];
  if (pred.provider !== "agent" || (pred.op ?? "eq") !== "eq") return undefined;
  return typeof pred.value === "string" ? pred.value : undefined;
}
