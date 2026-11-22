import { useCallback, useEffect, useState } from "react";
import { useGateway } from "@/gateway/hooks";
import { subscribeModelCatalogRevision } from "@/gateway/modelCatalogRevision";
import { isAcpHarnessSession } from "@/lib/agent-detail-policy";

/**
 * The models a chat with a coding harness may use, as `agent.harness.models`
 * answers for it (runtime `agents/harness-chat-model/chat-models.ts`): the
 * agent's own list, else on Arc's own provider what Arc's endpoint serves its
 * harness, else on its own login what the harness reports for the open
 * session or the catalogue's rows of its provider. Every model is a
 * `provider/model` ref, as the picker and `sessions.patch` spell them.
 *
 * The composer's model picker offers these in a harness chat, new or open,
 * marks the one its session runs, and hides the effort control, which the
 * harness keeps for itself (`harness-agent-features.ts`). A pick goes through
 * the chat's model context as any chat's does: a live chat's `sessions.patch`
 * reaches the running session at its next turn, and a new chat's first
 * message carries it, so its first session starts on it.
 */
export interface HarnessChatModels {
  agentId: string;
  harness: string;
  models: string[];
  source: "agent" | "arc" | "harness" | "catalogue" | "none" | "unreadable";
  /** What the session runs now. */
  running?: string;
  /** What the chat runs with no model of its own. */
  agentDefault?: string;
}

/** The runtime's answer, or null for a shape this build cannot read. */
export function readHarnessChatModels(payload: unknown): HarnessChatModels | null {
  if (!payload || typeof payload !== "object") return null;
  const raw = payload as Record<string, unknown>;
  if (typeof raw.agentId !== "string" || typeof raw.harness !== "string" || !Array.isArray(raw.models)) return null;
  const refs = raw.models.filter((ref): ref is string => typeof ref === "string" && ref.includes("/"));
  const source = ["agent", "arc", "harness", "catalogue", "none", "unreadable"].includes(String(raw.source))
    ? (raw.source as HarnessChatModels["source"])
    : "none";
  return {
    agentId: raw.agentId,
    harness: raw.harness,
    models: refs,
    source,
    ...(typeof raw.running === "string" && raw.running ? { running: raw.running } : {}),
    ...(typeof raw.agentDefault === "string" && raw.agentDefault ? { agentDefault: raw.agentDefault } : {}),
  };
}

/** What the chat runs while it has no model of its own: what its session runs, else the agent's default. */
export function harnessFallbackModel(models: HarnessChatModels | null | undefined): string | null {
  return models?.running ?? models?.agentDefault ?? null;
}

/**
 * The picker's list: the chat's models, with the one it runs kept in it so the
 * picker can mark it even when it is outside the list (a harness that ran
 * another model than the one asked).
 */
export function harnessPickerRefs(models: HarnessChatModels, current: string | null): string[] {
  return current && !models.models.includes(current) ? [...models.models, current] : models.models;
}

/**
 * The open or new harness chat's models, read when the chat opens and again
 * whenever the model choice may have moved (gateway/modelCatalogRevision.ts,
 * a reconnect included), or when `refresh` is called (the picker opening).
 * Null for any other chat, and until the first answer.
 */
export function useHarnessChatModels(sessionKey: string | null | undefined): {
  models: HarnessChatModels | null;
  refresh: () => void;
} {
  const gw = useGateway();
  const key = sessionKey && isAcpHarnessSession(sessionKey) ? sessionKey : null;
  const [state, setState] = useState<{ key: string; models: HarnessChatModels | null } | null>(null);
  const [tick, setTick] = useState(0);
  const refresh = useCallback(() => setTick((t) => t + 1), []);
  useEffect(() => subscribeModelCatalogRevision(refresh), [refresh]);
  useEffect(() => {
    if (!key || gw.status !== "connected") return;
    let live = true;
    void gw
      .request("agent.harness.models", { sessionKey: key })
      .then((res) => {
        if (live) setState({ key, models: res.ok ? readHarnessChatModels(res.payload) : null });
      })
      .catch(() => {
        if (live) setState({ key, models: null });
      });
    return () => {
      live = false;
    };
  }, [gw, key, tick]);
  return { models: key && state?.key === key ? state.models : null, refresh };
}
