import { useCallback, useEffect, useState } from "react";
import { useGateway } from "@/gateway/hooks";
import { subscribeModelCatalogRevision } from "@/gateway/modelCatalogRevision";
import { isAcpHarnessSession } from "@/lib/agent-detail-policy";
import type { AccountKind } from "@/lib/accountKind";
import { billingPhraseFromWire, type BillingPhrase } from "@/lib/billingPhrase";
import type { ModelEffortSpec } from "@/monitors/hooks";

/**
 * The models a chat with a coding harness may use, as `agent.harness.models`
 * answers for it (runtime `agents/harness-chat-model/chat-models.ts`): the
 * agent's own list, else what Arc's endpoint serves its harness through its
 * routing profile. Every model is a `provider/model` ref, as the picker and
 * `sessions.patch` spell them.
 *
 * The composer's model picker offers these in a harness chat, new or open,
 * marks the one its session runs, and offers the effort levels the chosen
 * model takes there (`efforts`, in the harness's own words: the catalogue's
 * levels the harness takes); a harness that takes no effort shows no effort
 * control. A pick goes through the chat's model context as any chat's does: a
 * live chat's `sessions.patch` reaches the running session at its next turn,
 * and a new chat's first message carries it, so its first session starts on it.
 */
export interface HarnessChatModels {
  agentId: string;
  harness: string;
  models: string[];
  /** `harness`: a harness on its own sign-in (Antigravity CLI), whose models are its own session's. */
  source: "agent" | "arc" | "harness" | "none" | "unreadable";
  /** What the session runs now. */
  running?: string;
  /** What the chat runs with no model of its own. */
  agentDefault?: string;
  /** Its harness keeps the model a session starts on, so an open chat lists that model alone. */
  modelFixed?: boolean;
  /** The effort levels each model takes in this chat; absent when the harness takes no effort. */
  efforts?: Record<string, string[]>;
  /** The levels the chat's model takes now. */
  effortLevels?: string[];
  /** The effort the chat runs at from its next turn. */
  effort?: string;
  /** What a chat with no effort of its own starts on, where its model takes it. */
  agentDefaultEffort?: string;
  /**
   * The level each model starts on where neither the chat nor the agent names one: a harness on its own sign-in
   * (Antigravity CLI), each model's catalogue default, else its harness's own. Its session runs the model at it too.
   */
  defaultEfforts?: Record<string, string>;
  /** One plain line the picker shows for a model in place of its tagline, where the harness says one. */
  notes?: Record<string, string>;
  /** The harness's own name for a model, shown where the catalogue has no row for it. */
  names?: Record<string, string>;
  /** The catalogue row a model is shown as (name, grades, badges), where its harness matches it to one: display only. */
  catalogue?: Record<string, string>;
  /** How every model bills, where the harness says it for all: its own sign-in's plan. */
  billing?: BillingPhrase;
  /** The routing entry's leading named account (`model@account`) per `provider/model`, when any entry names one. */
  entryAccounts?: Record<string, string>;
  /** True when the chat follows routing and the runtime couldn't read the endpoint/route, so route effort and entry accounts are unknown. */
  routeUnreadable?: true;
  /** Set by the page, not the runtime (`hooks/useStartedHarnessChat.ts`): the chat's stored pick isn't what it runs. */
  pickSetAside?: true;
  /** Set by the page for a started chat: called with the model picked in it, null for the agent's default. */
  onPick?: (ref: string | null) => void;
  /** Set by the page for a started chat: the runtime's answer this was made from. */
  readAs?: HarnessChatModels;
}

function levelList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((level): level is string => typeof level === "string" && !!level) : [];
}

function readNames(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const names = Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string" && !!entry[1]);
  return names.length > 0 ? Object.fromEntries(names) : undefined;
}

function readEfforts(value: unknown): Record<string, string[]> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return Object.fromEntries(Object.entries(value).map(([ref, levels]) => [ref, levelList(levels)]));
}

/** The runtime's answer, or null for a shape this build cannot read. */
export function readHarnessChatModels(payload: unknown): HarnessChatModels | null {
  if (!payload || typeof payload !== "object") return null;
  const raw = payload as Record<string, unknown>;
  if (typeof raw.agentId !== "string" || typeof raw.harness !== "string" || !Array.isArray(raw.models)) return null;
  const refs = raw.models.filter((ref): ref is string => typeof ref === "string" && ref.includes("/"));
  const efforts = readEfforts(raw.efforts);
  const names = readNames(raw.names);
  const catalogue = readNames(raw.catalogue);
  const defaultEfforts = readNames(raw.defaultEfforts);
  const notes = readNames(raw.notes);
  const entryAccounts = readNames(raw.entryAccounts);
  const billing = billingPhraseFromWire(raw.billing);
  const source = ["agent", "arc", "harness", "none", "unreadable"].includes(String(raw.source))
    ? (raw.source as HarnessChatModels["source"])
    : "none";
  return {
    agentId: raw.agentId,
    harness: raw.harness,
    models: refs,
    source,
    ...(typeof raw.running === "string" && raw.running ? { running: raw.running } : {}),
    ...(typeof raw.agentDefault === "string" && raw.agentDefault ? { agentDefault: raw.agentDefault } : {}),
    ...(raw.modelFixed === true ? { modelFixed: true } : {}),
    ...(efforts ? { efforts, effortLevels: levelList(raw.effortLevels) } : {}),
    ...(efforts && typeof raw.effort === "string" && raw.effort ? { effort: raw.effort } : {}),
    ...(efforts && typeof raw.agentDefaultEffort === "string" && raw.agentDefaultEffort
      ? { agentDefaultEffort: raw.agentDefaultEffort }
      : {}),
    ...(efforts && defaultEfforts ? { defaultEfforts } : {}),
    ...(names ? { names } : {}),
    ...(catalogue ? { catalogue } : {}),
    ...(notes ? { notes } : {}),
    ...(billing ? { billing } : {}),
    ...(entryAccounts ? { entryAccounts } : {}),
    ...(raw.routeUnreadable === true ? { routeUnreadable: true as const } : {}),
  };
}

/** The level a model starts on where the runtime names one for it (`defaultEfforts`), else null. */
function startingEffort(models: HarnessChatModels | null | undefined, ref: string | null): string | null {
  const model = ref ?? harnessFallbackModel(models);
  return (model ? models?.defaultEfforts?.[model] : undefined) ?? null;
}

/**
 * The effort control's spec for a model of a harness chat (the chat's own model when `ref` is null): its levels in
 * the harness's words, the level it starts on recommended where the runtime names one, else none, since the harness's
 * own default is its own. Undefined when the harness takes no effort, or the model takes no level there, so the
 * control is hidden.
 */
export function harnessEffortSpec(models: HarnessChatModels | null | undefined, ref: string | null): ModelEffortSpec | undefined {
  if (!models?.efforts) return undefined;
  const levels = (ref ? models.efforts[ref] : undefined) ?? models.effortLevels ?? [];
  const start = startingEffort(models, ref);
  return levels.length > 0
    ? { levels, native: "default", default: start && levels.includes(start) ? start : "" }
    : undefined;
}

/**
 * The level a harness chat shows for a model: the chat's own when that model takes it, else the agent's default when
 * it does, else the level the model starts on (`defaultEfforts`), else none.
 */
export function harnessEffortOn(models: HarnessChatModels | null | undefined, ref: string | null, own: string | null): string | null {
  const levels = harnessEffortSpec(models, ref)?.levels ?? [];
  if (own && levels.includes(own)) return own;
  const fallback = models?.agentDefaultEffort;
  if (fallback && levels.includes(fallback)) return fallback;
  const start = startingEffort(models, ref);
  return start && levels.includes(start) ? start : null;
}

/**
 * The account kind every model of a harness chat shows, where its harness bills them all one way: a harness on its own
 * sign-in bills its own plan ("In your plan"), whatever accounts Arc holds for a model's maker. Undefined: each model
 * shows its own provider's.
 */
export function harnessAccountKind(models: HarnessChatModels | null | undefined): AccountKind | undefined {
  return models?.billing === "in_your_plan" ? "subscription" : undefined;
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

/** Where a harness agent's new chat runs: its usual place, natively on Arc, or on another harness. */
export type HarnessChatPlace = "usual" | "arc" | "other";

/** The place a Run on pick names. A chat that has started, or an ordinary agent's (`models` null), is always "usual". */
export function harnessChatPlace(
  models: HarnessChatModels | null | undefined,
  runOn: string | null | undefined,
  isNewChat: boolean,
): HarnessChatPlace {
  if (!models || !isNewChat || !runOn || runOn === "auto" || runOn === models.harness) return "usual";
  return runOn === "arc" ? "arc" : "other";
}

/**
 * The open or new harness chat's models, read when the chat opens and again
 * whenever the model choice may have moved (gateway/modelCatalogRevision.ts,
 * a reconnect included), or when `refresh` is called (the picker opening).
 * Null for any other chat, and until the first answer.
 *
 * `anyKey`: ask for a chat whose key doesn't say it is on a harness, as an ordinary agent's chat on one doesn't.
 */
export function useHarnessChatModels(
  sessionKey: string | null | undefined,
  options: { anyKey?: boolean } = {},
): {
  models: HarnessChatModels | null;
  /** The runtime has answered for this chat, or failed to. */
  settled: boolean;
  refresh: () => void;
} {
  const gw = useGateway();
  const key = sessionKey && (options.anyKey || isAcpHarnessSession(sessionKey)) ? sessionKey : null;
  const [state, setState] = useState<{ key: string; models: HarnessChatModels | null } | null>(null);
  const [tick, setTick] = useState(0);
  const refresh = useCallback(() => setTick((t) => t + 1), []);
  useEffect(() => subscribeModelCatalogRevision(refresh), [refresh]);
  useEffect(() => {
    if (!key || gw.status !== "connected") return;
    let live = true;
    // A read again that fails leaves the last answer: the message box keeps its model control.
    const keepLast = (last: typeof state) => (last?.key === key ? last : { key, models: null });
    void gw
      .request("agent.harness.models", { sessionKey: key })
      .then((res) => {
        if (res.ok && live) setState({ key, models: readHarnessChatModels(res.payload) });
        else if (live) setState(keepLast);
      })
      .catch(() => {
        if (live) setState(keepLast);
      });
    return () => {
      live = false;
    };
  }, [gw, key, tick]);
  const settled = key !== null && state?.key === key;
  return { models: settled ? state.models : null, settled, refresh };
}
