import { useEffect, useState } from "react";
import { useAccountPools } from "@/gateway/accountPools";
import type { GatewayClient } from "@/gateway/client";
import { useHarnessManagerSource, type MachineSignInRecord } from "@/gateway/harnessManager";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import {
  readProviderAccountsNow,
  subscribeProviderAccountsRefresh,
  type ProviderAccountsMap,
} from "@/gateway/providerAccounts";
import type { ProviderAccountCooldown, ProviderAccountIssue } from "@/gateway/providerUsage";
import { useChatModelOptional } from "@/contexts/ChatModelContext";
import { useHarnessChatModels, type HarnessChatModels } from "@/lib/harness-chat-models";
import { useAgentList } from "@/monitors/hooks";
import { useCoderSessionWhy, type CoderSessionRowMeta } from "@/pages/admin/harnesses/coder-session-why";
import { harnessTransportMode } from "@/pages/admin/harnesses/model";
import {
  chatPayer,
  type ChatPayer,
  type ChatPayerFacts,
  type HarnessTargetView,
  type RestingAccounts,
} from "./chatPayer";

/** The computers' sign-ins for a harness that runs on them; null until read, and empty when they can't be. */
function useMachineSignIns(harness: string | null): MachineSignInRecord[] | null {
  const source = useHarnessManagerSource();
  const [state, setState] = useState<{ harness: string; signIns: MachineSignInRecord[] } | null>(null);
  useEffect(() => {
    if (!harness) return;
    let live = true;
    void source
      .listSignIns({ harness })
      .then((res) => {
        if (live) setState({ harness, signIns: res.supported ? (res.data.signIns ?? []) : [] });
      })
      .catch(() => {
        if (live) setState({ harness, signIns: [] });
      });
    return () => {
      live = false;
    };
  }, [harness, source]);
  return harness && state?.harness === harness ? state.signIns : null;
}

/** One read the payer depends on, repeated when `subscribe` says it changed. A failed read is null, never an old answer. */
type LiveRead<T> = {
  read: (gw: GatewayClient) => Promise<T | null>;
  subscribe: (gw: GatewayClient, again: () => void) => () => void;
};

const ACCOUNTS: LiveRead<ProviderAccountsMap> = {
  read: readProviderAccountsNow,
  subscribe: (_gw, again) => subscribeProviderAccountsRefresh(again),
};

/**
 * The accounts that can't serve now: those resting at a limit, and those with an open issue, which alone says that a
 * sign-in is dead. Asked for directly: the header's reads answer a failure with an empty list or an older copy.
 */
const RESTING: LiveRead<RestingAccounts> = {
  read: async (gw) => {
    const [resting, health] = await Promise.all([gw.request("cooldowns.list", {}), gw.request("providers.health", {})]);
    const rows = (resting?.payload as { cooldowns?: ProviderAccountCooldown[] } | undefined)?.cooldowns;
    const issues = (health?.payload as { issues?: ProviderAccountIssue[] } | undefined)?.issues;
    if (!resting?.ok || !health?.ok || !Array.isArray(rows) || !Array.isArray(issues)) return null;
    const now = Date.now();
    const active = rows.filter((row) => row.until > now);
    const any = new Set([...active, ...issues].map((row) => row.profileId));
    const wholeAccount = new Set(
      [...active.filter((row) => row.scope !== "model"), ...issues].map((row) => row.profileId),
    );
    const byModel = new Map<string, ReadonlySet<string>>();
    for (const row of active) {
      if (row.scope === "model" && Array.isArray(row.models) && row.models.length > 0) {
        const next = new Set(byModel.get(row.profileId));
        for (const model of row.models) next.add(model);
        byModel.set(row.profileId, next);
      }
    }
    return { any, wholeAccount, byModel };
  },
  subscribe: (gw, again) => gw.on("cooldowns.changed", again),
};

function useLiveRead<T>(source: LiveRead<T>): { settled: boolean; value: T | null } {
  const gw = useGateway();
  const { status } = useGatewayStatus();
  const [state, setState] = useState<{ settled: boolean; value: T | null }>({ settled: false, value: null });
  useEffect(() => {
    if (status !== "connected") return;
    let latest = 0;
    let live = true;
    const run = () => {
      const id = ++latest;
      const settle = (value: T | null) => {
        if (live && id === latest) setState({ settled: true, value });
      };
      source.read(gw).then(settle, () => settle(null));
    };
    run();
    const stop = source.subscribe(gw, run);
    return () => {
      live = false;
      stop();
    };
  }, [gw, source, status]);
  return state;
}

function agentOf(
  agents: ReturnType<typeof useAgentList>,
  agentId: string,
): ChatPayerFacts["agent"] {
  const agent = agents.find((entry) => entry.id === agentId);
  if (agent?.harness) return { harnessId: agent.harness.id };
  return agent?.executionKind === "embedded" ? { harnessId: null } : null;
}

/**
 * The models the chat's next message may go to; none when nothing says what the chat runs. The picker shows the model
 * that answered last (`useStartedHarnessChat`), which can be another than the runtime's own answer (`readAs`) and than
 * the stored pick. The next message still asks for that pick, also while the picker sets it aside. With no pick it may
 * ask for the agent's default: clearing one puts the chat there, while the session still runs the model it leaves.
 *
 * While the runtime's answer isn't read, the picker has a stand-in for it that names no running model. The model that
 * answered last is then all there is, and it doesn't say what the next message asks for. Conversely, when the runtime
 * has answered `running` and `useStartedHarnessChat` cleared the display `running` because no model-named reply has
 * landed in the thread yet, the runtime's own `running` still stands for direct accounts; router accounts additionally
 * require a model-named reply (`models.readAs` + `models.running`, `useStartedHarnessChat.ts:192`) because raw
 * `models.running` without `readAs` is only what the runtime expects, not proof the router lists it.
 */
function nextModels(models: HarnessChatModels | null | undefined, storedPick: string | null): string[] {
  const answer = models?.readAs ?? models;
  if (!answer?.running) return [];
  const refs = [models?.running, answer.running, storedPick ?? answer.agentDefault];
  return refs.filter((ref): ref is string => Boolean(ref));
}

/** Who pays for a chat that runs on a harness (`chatPayer`), from what the page can read; null while it is read. */
export function useChatPayer(params: {
  sessionKey: string;
  agentId: string;
  target: HarnessTargetView;
  meta: CoderSessionRowMeta;
  /** The picker's own list for this chat; it has none for an ordinary agent's chat, which is then asked for. */
  harness?: HarnessChatModels;
}): ChatPayer | null {
  const { sessionKey, agentId, target, meta, harness } = params;
  const storedPick = useChatModelOptional()?.activeModel ?? null;
  const ownSignIn = harnessTransportMode(target.harness) === "machine-signed-in";
  const pools = useAccountPools();
  const accounts = useLiveRead(ACCOUNTS);
  const resting = useLiveRead(RESTING);
  const signIns = useMachineSignIns(ownSignIn ? target.harness : null);
  const asked = useHarnessChatModels(harness || ownSignIn ? null : sessionKey, { anyKey: true });
  const agent = agentOf(useAgentList(), agentId);
  const why = useCoderSessionWhy({
    open: true,
    sessionKey,
    agentId,
    harnessId: target.harness,
    // Asks for the pool on every harness: a chat on a computer's sign-in has one too.
    transportMode: "endpoint-routed",
    projectId: meta.projectId,
  });

  const waiting =
    pools.loading ||
    !accounts.settled ||
    !resting.settled ||
    (ownSignIn ? signIns === null : !harness && !asked.settled) ||
    (!why.data && !why.error);
  if (waiting) return null;

  const models = harness ?? asked.models;
  const answer = models?.readAs ?? models;
  return chatPayer({
    target,
    meta,
    agent,
    why: why.data,
    whyFailed: why.error !== null,
    pools: pools.supported && !pools.error ? pools.pools : null,
    accounts: accounts.value,
    resting: resting.value,
    signIns: signIns ?? [],
    nextModels: nextModels(models, storedPick),
    // `useStartedHarnessChat.ts:192` wraps with `readAs` when a model-named reply has arrived (or the chat moved off
    // its usual harness). Without `readAs`, `models.running` is only what the runtime expects, not an answered model.
    answeredModel: models?.readAs ? (models.running ?? null) : null,
    entryAccounts: answer?.entryAccounts,
    routeUnreadable: Boolean(answer && (answer.source === "unreadable" || answer.routeUnreadable === true)),
    now: Date.now(),
  });
}
