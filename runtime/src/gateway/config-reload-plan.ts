import { type ChannelId, listChannelPlugins } from "../channels/plugins/index.js";
import { getActivePluginRegistry } from "../plugins/runtime.js";

export type ChannelKind = ChannelId;

export type GatewayReloadPlan = {
  changedPaths: string[];
  restartGateway: boolean;
  restartReasons: string[];
  hotReasons: string[];
  reloadHooks: boolean;
  restartGmailWatcher: boolean;
  restartBrowserControl: boolean;
  restartCron: boolean;
  restartSentry: boolean;
  restartResourceMonitor: boolean;
  restartHealthMonitor: boolean;
  resetModelCatalog: boolean;
  flushModelProviderCaches: boolean;
  restartChannels: Set<ChannelKind>;
  noopPaths: string[];
};

type ReloadRule = {
  prefix: string;
  kind: "restart" | "hot" | "none";
  actions?: ReloadAction[];
};

type ReloadAction =
  | "reload-hooks"
  | "restart-gmail-watcher"
  | "restart-browser-control"
  | "restart-cron"
  | "restart-sentry"
  | "restart-resource-monitor"
  | "restart-health-monitor"
  | "reset-model-catalog"
  | "flush-model-provider-caches"
  | `restart-channel:${ChannelId}`;

const BASE_RELOAD_RULES: ReloadRule[] = [
  { prefix: "gateway.remote", kind: "none" },
  { prefix: "gateway.reload", kind: "none" },
  // Read by nothing now (`types.gateway.ts`, `seatKeys`): a change needs no restart.
  { prefix: "gateway.apiKeys", kind: "none" },
  {
    prefix: "gateway.channelHealthCheckMinutes",
    kind: "hot",
    actions: ["restart-health-monitor"],
  },
  {
    prefix: "gateway.channelStaleEventThresholdMinutes",
    kind: "hot",
    actions: ["restart-health-monitor"],
  },
  {
    prefix: "gateway.channelMaxRestartsPerHour",
    kind: "hot",
    actions: ["restart-health-monitor"],
  },
  // Stuck-session warning threshold is read by the diagnostics heartbeat loop.
  { prefix: "diagnostics.stuckSessionWarnMs", kind: "none" },
  // The prompt-capture debug switch (#730). Nothing caches it: the gateway
  // graph reads `diagnostics.promptCapture` off the runtime snapshot on every
  // call, and the write that changed it has already replaced that snapshot in
  // process; the plugin loader's graph, where the `llm_input` hook runs, takes
  // the shared cell or re-reads the config file within fifteen seconds
  // (`agents/prompt-config/capture.ts`). So an operator flipping it from the
  // Settings toggle needs no restart -- and without this rule the path matches
  // nothing, which defaults to one.
  { prefix: "diagnostics.promptCapture", kind: "none" },
  // Fallback owner for unsubscribed steady-block diagnostic reports: read at
  // report-write time (`gateway/steady-block-report-notify.ts`), so changing it
  // needs no restart.
  { prefix: "diagnostics.reportOwner", kind: "none" },
  { prefix: "hooks.gmail", kind: "hot", actions: ["restart-gmail-watcher"] },
  { prefix: "hooks", kind: "hot", actions: ["reload-hooks"] },
  {
    prefix: "agents.defaults.sentry",
    kind: "hot",
    actions: ["restart-sentry"],
  },
  {
    prefix: "agents.defaults.models",
    kind: "hot",
    actions: ["restart-sentry"],
  },
  {
    prefix: "agents.defaults.model",
    kind: "hot",
    actions: ["restart-sentry"],
  },
  {
    prefix: "models",
    kind: "hot",
    actions: ["restart-sentry", "reset-model-catalog"],
  },
  // Auth profile / failover config (e.g. connecting or removing a provider
  // writes auth.profiles.<id>). Hot: flush the model/provider caches so the
  // new/removed credential is picked up on the next request. Without this rule
  // an auth.profiles change has no match and forces a full runtime restart.
  {
    prefix: "auth",
    kind: "hot",
    actions: ["flush-model-provider-caches"],
  },
  { prefix: "agent.sentry", kind: "hot", actions: ["restart-sentry"] },
  { prefix: "cron", kind: "hot", actions: ["restart-cron"] },
  { prefix: "resources", kind: "hot", actions: ["restart-resource-monitor"] },
  {
    prefix: "browser",
    kind: "hot",
    actions: ["restart-browser-control"],
  },
];

const BASE_RELOAD_RULES_TAIL: ReloadRule[] = [
  { prefix: "meta", kind: "none" },
  { prefix: "identity", kind: "none" },
  { prefix: "wizard", kind: "none" },
  { prefix: "logging", kind: "none" },
  { prefix: "agents", kind: "none" },
  { prefix: "tools", kind: "none" },
  { prefix: "bindings", kind: "none" },
  { prefix: "audio", kind: "none" },
  { prefix: "agent", kind: "none" },
  { prefix: "routing", kind: "none" },
  { prefix: "messages", kind: "none" },
  { prefix: "session", kind: "none" },
  { prefix: "talk", kind: "none" },
  { prefix: "skills", kind: "none" },
  { prefix: "secrets", kind: "none" },
  // Read from the live snapshot where they are used, so a new value applies
  // without a restart: MCP servers when an agent turn starts
  // (agents/embedded-pi-mcp.ts), signed-request destinations on every request
  // (signed-requests/destinations.ts). Left to the default, an operator
  // switching a destination off restarted the gateway (mai, 2026-11-01).
  { prefix: "mcp", kind: "none" },
  { prefix: "signedRequests", kind: "none" },
  // The pretend projects are read from the live snapshot on every app call (`arc-live/pretend.ts`).
  { prefix: "arc", kind: "none" },
  // Update choices are reloaded live by the updates coordinator without restarting the gateway.
  { prefix: "update", kind: "none" },
  { prefix: "plugins", kind: "restart" },
  { prefix: "ui", kind: "none" },
  { prefix: "gateway", kind: "restart" },
  { prefix: "discovery", kind: "restart" },
  { prefix: "canvasHost", kind: "restart" },
];

let cachedReloadRules: ReloadRule[] | null = null;
let cachedRegistry: ReturnType<typeof getActivePluginRegistry> | null = null;

function listReloadRules(): ReloadRule[] {
  const registry = getActivePluginRegistry();
  if (registry !== cachedRegistry) {
    cachedReloadRules = null;
    cachedRegistry = registry;
  }
  if (cachedReloadRules) {
    return cachedReloadRules;
  }
  // Channel docking: plugins contribute hot reload/no-op prefixes here.
  const channelReloadRules: ReloadRule[] = listChannelPlugins().flatMap((plugin) => [
    ...(plugin.reload?.configPrefixes ?? []).map(
      (prefix): ReloadRule => ({
        prefix,
        kind: "hot",
        actions: [`restart-channel:${plugin.id}` as ReloadAction],
      }),
    ),
    ...(plugin.reload?.noopPrefixes ?? []).map(
      (prefix): ReloadRule => ({
        prefix,
        kind: "none",
      }),
    ),
  ]);
  const rules = [...BASE_RELOAD_RULES, ...channelReloadRules, ...BASE_RELOAD_RULES_TAIL];
  cachedReloadRules = rules;
  return rules;
}

function matchRule(path: string): ReloadRule | null {
  for (const rule of listReloadRules()) {
    if (path === rule.prefix || path.startsWith(`${rule.prefix}.`)) {
      return rule;
    }
  }
  return null;
}

export function buildGatewayReloadPlan(changedPaths: string[]): GatewayReloadPlan {
  const plan: GatewayReloadPlan = {
    changedPaths,
    restartGateway: false,
    restartReasons: [],
    hotReasons: [],
    reloadHooks: false,
    restartGmailWatcher: false,
    restartBrowserControl: false,
    restartCron: false,
    restartSentry: false,
    restartResourceMonitor: false,
    restartHealthMonitor: false,
    resetModelCatalog: false,
    flushModelProviderCaches: false,
    restartChannels: new Set(),
    noopPaths: [],
  };

  const applyAction = (action: ReloadAction) => {
    if (action.startsWith("restart-channel:")) {
      const channel = action.slice("restart-channel:".length) as ChannelId;
      plan.restartChannels.add(channel);
      return;
    }
    switch (action) {
      case "reload-hooks":
        plan.reloadHooks = true;
        break;
      case "restart-gmail-watcher":
        plan.restartGmailWatcher = true;
        break;
      case "restart-browser-control":
        plan.restartBrowserControl = true;
        break;
      case "restart-cron":
        plan.restartCron = true;
        break;
      case "restart-sentry":
        plan.restartSentry = true;
        break;
      case "restart-resource-monitor":
        plan.restartResourceMonitor = true;
        break;
      case "restart-health-monitor":
        plan.restartHealthMonitor = true;
        break;
      case "reset-model-catalog":
        plan.resetModelCatalog = true;
        break;
      case "flush-model-provider-caches":
        plan.flushModelProviderCaches = true;
        break;
      default:
        break;
    }
  };

  for (const path of changedPaths) {
    const rule = matchRule(path);
    if (!rule) {
      plan.restartGateway = true;
      plan.restartReasons.push(path);
      continue;
    }
    if (rule.kind === "restart") {
      plan.restartGateway = true;
      plan.restartReasons.push(path);
      continue;
    }
    if (rule.kind === "none") {
      plan.noopPaths.push(path);
      continue;
    }
    plan.hotReasons.push(path);
    for (const action of rule.actions ?? []) {
      applyAction(action);
    }
  }

  if (plan.restartGmailWatcher) {
    plan.reloadHooks = true;
  }

  return plan;
}
