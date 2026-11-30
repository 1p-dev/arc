// providers.retarget tests: a sample install. The routing store is the real one on
// a scratch file, so its SQL is what is tested; the other stores are in memory. Every kind of reference a retarget
// moves is present: common ones, and rarer ones (a list, a chat route, an activation, a kind's order, a
// model switch, a config fallback and tool policy, an auto choice, a harness account, a harness agent), since another
// install may.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SessionEntry } from "../../../config/sessions/types.js";
import {
  activateRoute,
  grantModelPin,
  retargetRoutingReferences,
  setModelIgnored,
  setModelSwitch,
  setRoutingDbPathForTests,
  setSessionRoute,
  writeHarnessPoolValue,
  writeKindOrder,
  writeKindSeed,
  writeRoutingTable,
} from "../../routing/store.js";
import type { RetargetCronJob, RetargetHarnessAgent, RetargetStores } from "./retarget.js";
import type { RetargetTargetAccount } from "./types.js";

export const MANAGERS = [
  "arc-manager",
  "platform-manager",
  "company-manager",
  "fold-manager",
  "meme-manager",
  "vouch-manager",
];
export const PINNED = "agent:main:aa:0000aaaa";
export const PINNED_OPENAI = "agent:main:aa:0000bbbb";
export const LAST_RUN = "agent:arc-manager:subagent:0000cccc";
export const AUTO_CHOICE = "agent:main:aa:0000dddd";
export const HARNESS_CHAT = "agent:arc-coder:acp:0000eeee";
export const CHAT_ROUTE = "agent:main:aa:0000ffff";
export const UNRELATED = "agent:main:aa:00001111";

export type Fixture = {
  stores: RetargetStores;
  config: () => Record<string, unknown>;
  session: (key: string) => SessionEntry;
  harnessAgent: (id: string) => RetargetHarnessAgent;
  writes: { config: number; sessions: number; harnessAgents: number };
  /** Make `mutate` change the config once, between a dry run and an apply. */
  changeConfig: (mutate: (config: Record<string, unknown>) => void) => void;
};

export async function maiShapedInstall(): Promise<Fixture> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "providers-retarget-"));
  setRoutingDbPathForTests(path.join(dir, "routing.db"));

  writeRoutingTable({
    lists: {
      "cheap-claude": { label: "Cheap Claude", models: ["1p-provider/claude-haiku-5-5", "anthropic/claude-haiku-5-5"] },
    },
    rules: MANAGERS.map((agent) => ({
      id: `agent-${agent}`,
      enabled: true,
      when: [{ provider: "agent", value: agent }],
      use: {
        models: [
          "anthropic/claude-opus-5-5[high]",
          "anthropic/claude-fable-5-2[high]",
          "1p-provider/claude-opus-5-5[high]",
        ],
      },
    })),
    default: {
      auto: true,
      models: ["anthropic/claude-sonnet-5-5[xhigh]", "1p-provider/claude-sonnet-5-5[high]", "openai-codex/gpt-6.2-sol"],
    },
    providerOrder: ["anthropic", "1p-provider", "openai-codex", "xai", "openai", "google-antigravity"],
  } as never);
  writeHarnessPoolValue("claude", {
    accounts: [{ profileId: "anthropic:acct-a" }, { profileId: "anthropic:default" }],
    out: ["1p-provider:default"],
  });
  await setSessionRoute(
    CHAT_ROUTE,
    { models: ["1p-provider/claude-opus-5-5", "anthropic/claude-opus-5-5"] },
    "operator",
  );
  activateRoute({ sessionKey: PINNED, use: { models: ["1p-provider/claude-sonnet-5-5[high]"] }, owner: "test" });
  await writeKindOrder("chat", ["anthropic/claude-opus-5-5", "1p-provider/claude-opus-5-5"]);
  setModelSwitch("chat", "1p-provider/claude-sonnet-5-5", "never");
  // An "always" switch and a pin grant are the operator's own yes for one model: listed as kept, never moved.
  setModelSwitch("image-description", "1p-provider/claude-opus-5-5", "always");
  grantModelPin("1p-provider/claude-haiku-5-5", Date.now() + 60_000);
  setModelIgnored("1p-provider/claude-haiku-5-5", true);
  writeKindSeed("image-description", "1p-provider/claude-opus-5-5");

  let config: Record<string, unknown> = {
    models: {
      providers: {
        "1p-provider": {
          baseUrl: "https://example.invalid",
          api: "anthropic-messages",
          models: [{ id: "claude-opus-5-5" }],
        },
      },
    },
    auth: { profiles: { "1p-provider:default": { provider: "1p-provider", mode: "api_key" } } },
    agents: {
      defaults: {
        model: {
          primary: "anthropic/claude-opus-5-5",
          fallbacks: ["1p-provider/claude-opus-5-5", "openai-codex/gpt-6.2-sol"],
        },
        models: {
          "1p-provider/claude-opus-5-5": { params: { effort: "high" } },
          "1p-provider/claude-sonnet-5-5": { params: { effort: "high" } },
          "anthropic/claude-opus-5-5": { params: {} },
        },
      },
    },
    tools: {
      byProvider: { "1p-provider": { deny: ["browser"] } },
      media: { image: { models: [{ provider: "1p-provider", model: "claude-opus-5-5" }] } },
      web: { search: { provider: "1p-provider" } },
    },
    talk: { provider: "1p-provider" },
  };
  let pendingConfigChange: ((config: Record<string, unknown>) => void) | undefined;

  const sessions = new Map<string, SessionEntry>([
    [
      PINNED,
      {
        sessionId: "s1",
        updatedAt: 1,
        providerOverride: "1p-provider",
        modelOverride: "claude-opus-5-5",
        authProfileOverride: "1p-provider:default",
        authProfileOverrideSource: "user",
        modelProvider: "1p-provider",
        model: "claude-opus-5-5",
      },
    ],
    [
      PINNED_OPENAI,
      {
        sessionId: "s2",
        updatedAt: 2,
        providerOverride: "1p-provider-openai",
        modelOverride: "gemini-4-neon-xhigh",
        authProfileOverride: "1p-provider-openai:default",
        authProfileOverrideSource: "user",
        modelProvider: "1p-provider-openai",
      },
    ],
    [
      LAST_RUN,
      {
        sessionId: "s3",
        updatedAt: 3,
        providerOverride: "anthropic",
        modelOverride: "claude-opus-5-5",
        modelProvider: "1p-provider",
        usageModelProvider: "1p-provider",
      },
    ],
    [
      AUTO_CHOICE,
      { sessionId: "s4", updatedAt: 4, autoModelChoice: { via: "auto", model: "1p-provider/claude-sonnet-5-5" } },
    ],
    [
      HARNESS_CHAT,
      {
        sessionId: "s5",
        updatedAt: 5,
        harnessAccounts: { "1p-provider": { profileId: "1p-provider:default", at: 1 } },
      } as never,
    ],
    [UNRELATED, { sessionId: "s6", updatedAt: 6, providerOverride: "anthropic", modelOverride: "claude-opus-5-5" }],
  ]);

  const harnessAgents = new Map<string, RetargetHarnessAgent>([
    [
      "coder",
      {
        agentId: "coder",
        model: "1p-provider/claude-opus-5-5",
        models: ["1p-provider/claude-opus-5-5", "anthropic/claude-opus-5-5"],
      },
    ],
    ["other", { agentId: "other", model: "anthropic/claude-opus-5-5", models: [] }],
  ]);
  const cron: RetargetCronJob[] = [{ id: "job-1", name: "Morning summary", model: "1p-provider/claude-sonnet-5-5" }];

  const account = (profileId: string, chatPlace: RetargetTargetAccount["chatPlace"]): RetargetTargetAccount => ({
    profileId,
    billing: "Included",
    chatPlace,
    held: false,
  });
  const accounts: Record<string, RetargetTargetAccount[]> = {
    "1p-provider": [account("1p-provider:default", "routable")],
    "player-one-provider": [account("player-one-provider:default", "routable")],
    cliproxy: [account("cliproxy:default", "not_routable")],
  };
  // A target connected with no account yet (Player One Provider between adding its row and its key).
  const connected = new Set(["1p-provider", "player-one-provider", "cliproxy", "anthropic", "no-account-yet"]);
  const models: Record<string, string[]> = {
    "player-one-provider": ["claude-opus-5-5", "claude-sonnet-5-5", "gemini-4-neon"],
    cliproxy: ["gemini-4-neon-xhigh", "claude-opus-5-5"],
  };
  const writes = { config: 0, sessions: 0, harnessAgents: 0 };

  const stores: RetargetStores = {
    targetAccounts: (to) => accounts[to] ?? [],
    hasConnection: (id) => connected.has(id),
    targetModels: async (to) => models[to],
    routing: (rewrite, opts) => retargetRoutingReferences(rewrite, opts),
    readConfig: async () => {
      if (pendingConfigChange) {
        pendingConfigChange(config);
        pendingConfigChange = undefined;
      }
      return structuredClone(config);
    },
    writeConfig: async (mutate) => {
      const next = mutate(structuredClone(config));
      if (next) {
        config = next;
        writes.config += 1;
      }
    },
    sessions: function* () {
      for (const [sessionKey, entry] of sessions) {
        yield { storePath: "/store/main", sessionKey, entry: structuredClone(entry) };
      }
    },
    writeSession: async (_storePath, sessionKey, mutate) => {
      const current = sessions.get(sessionKey);
      const next = current ? mutate(structuredClone(current)) : undefined;
      if (next) {
        sessions.set(sessionKey, next);
        writes.sessions += 1;
      }
    },
    harnessAgents: () => [...harnessAgents.values()].map((row) => structuredClone(row)),
    writeHarnessAgent: async (agentId, change) => {
      const row = harnessAgents.get(agentId);
      if (row) {
        harnessAgents.set(agentId, { ...row, ...change });
        writes.harnessAgents += 1;
      }
    },
    cronJobs: async () => cron,
  };

  return {
    stores,
    config: () => config,
    session: (key) => sessions.get(key)!,
    harnessAgent: (id) => harnessAgents.get(id)!,
    writes,
    changeConfig: (mutate) => {
      pendingConfigChange = mutate;
    },
  };
}
