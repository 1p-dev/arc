import { useContext, useEffect, useState } from "react";
import { GatewayContext } from "@/gateway/store";
import type { HarnessSettingChoices } from "@/lib/harness-agent-features";
import type { AgentHarness } from "@/lib/harness-agents";

/**
 * What a harness agent's page may offer, as `agent.harness.get` says it: the
 * computers it could move to, the MCP servers it could use, whether its
 * harness has a read-only mode, and the models each account offers it. Asked
 * again whenever the agent's harness block changes, since a saved change moves
 * what is offered (another account offers other models). `null` until the
 * first answer, and after a refusal, which the sections word as nothing offered.
 */
export function useHarnessChoices(
  agentId: string,
  harness: AgentHarness,
  enabled = true,
): { choices: HarnessSettingChoices | null; loading: boolean } {
  const gw = useContext(GatewayContext);
  const [answer, setAnswer] = useState<{ key: string; choices: HarnessSettingChoices | null } | null>(null);
  const key = `${agentId}:${JSON.stringify(harness)}`;

  useEffect(() => {
    if (!enabled || !gw) return;
    let cancelled = false;
    void Promise.resolve(gw.request("agent.harness.get", { agentId }))
      .then((res) => (res.ok ? ((res.payload as { choices?: HarnessSettingChoices }).choices ?? null) : null))
      .catch(() => null)
      .then((choices) => {
        if (!cancelled) setAnswer({ key, choices });
      });
    return () => {
      cancelled = true;
    };
  }, [enabled, gw, agentId, key]);

  return { choices: answer?.choices ?? null, loading: enabled && answer?.key !== key };
}
