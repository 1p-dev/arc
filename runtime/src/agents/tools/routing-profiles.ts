/**
 * The routing tool's profile actions (`routing.ts`): the agent equivalent of the Profiles tab on Admin › Harnesses and
 * of the routing profile choice on an agent's page. Each goes through the calls those pages use
 * (`gateway/server-methods/routing-profiles.ts`), so a profile is written one way:
 *
 * - `profiles`: every profile, its models, its option at a limit and who uses it.
 * - `set_profile`: one profile's models (and name, and option at a limit). A built-in one is its harness's rule.
 * - `remove_profile`: a custom profile no one uses; a built-in one goes back to Arc's own models for its harness.
 * - `assign_profile`: an agent's profile. A harness agent's goes through the check its settings pass, as the agent
 *   doing it (`harness_agent_update`); any other agent's own route is pointed at a custom profile.
 *
 * A profile names models and an option at a limit, never an account: a harness reaches only its own list's accounts,
 * where a key that bills is only with the operator's yes. An agent's own route on Arc's runner is spent like any
 * route, so a profile that puts a model that bills per use ahead of the plan's models is the operator's to give to an
 * agent there, or to change while such an agent uses it.
 */

import { withLoopbackGateway } from "../../gateway/loopback/client.js";
import { rosterHarnessOf } from "../agent-harness/execution-kind.js";
import { getAgentHarness } from "../agent-harness/store.js";
import { defaultHarnessUpdateDeps } from "../agent-harness/update-deps.js";
import { updateHarnessAgent } from "../agent-harness/update.js";
import { agentNamedAccountRefusal } from "../auth-profiles/agent-named-account.js";
import { harnessPinRefusal, type HarnessPinGate, spendHarnessPin } from "../harness-chat-model/pin-gate.js";
import { newAccountNameRefusal } from "../routing/agent-named-entries.js";
import type { OperatorDeviceTurn } from "./policy/operator-devices.js";
import { normalizeChainEntries } from "./routing-chain-entries.js";

export const ROUTING_PROFILE_ACTIONS = ["profiles", "set_profile", "remove_profile", "assign_profile"] as const;
export type RoutingProfileAction = (typeof ROUTING_PROFILE_ACTIONS)[number];

export function isRoutingProfileAction(value: unknown): value is RoutingProfileAction {
  return typeof value === "string" && (ROUTING_PROFILE_ACTIONS as readonly string[]).includes(value);
}

type ProfileView = {
  id: string;
  label: string;
  models: string[];
  onLimit: string;
  harness?: string;
  followsCatalogue?: boolean;
  usedBy?: { harnessAgents: string[]; agents: string[]; rules: string[]; default: boolean };
};

export type RoutingProfileToolDeps = {
  /**
   * The rows that bill per use a chain would put ahead of the plan's models (`routing-billing-ahead.ts`): against a
   * route of the table (`agent:<id>`), or against the chain it replaces (a profile's models), as `provider/model`.
   */
  billingAhead: (models: string[], against: { target: string } | { replaces: readonly string[] }) => Promise<string[]>;
  /** The positions of the entries the operator keeps out of automatic use for chat, with their keys. */
  outsideRouting: (models: readonly string[]) => Array<{ index: number; key: string }>;
  /**
   * The operator's rules on a model an agent names on purpose (`pin-gate.ts`, the pin writer's own check): their yes
   * from the models tool's ask_pin card, only while their "agents may ask" switch is on, and spent once.
   */
  pinGate: HarnessPinGate;
  /** One table write at a time, with the routing tool's own writes, so a check and its write are never raced. */
  withLock: <T>(fn: () => Promise<T>) => Promise<T>;
  sessionKey?: string;
  runId?: string;
  operatorDeviceTurn?: OperatorDeviceTurn;
};

function ok(data: Record<string, unknown>) {
  return { status: "ok", ...data };
}

function err(code: string, message: string) {
  return { status: "error", error: code, message };
}

/** The gateway's refusal as the tool answers it: its code and its sentence. */
function refusal(error: unknown) {
  const record = error && typeof error === "object" ? (error as Record<string, unknown>) : {};
  const details =
    record.details && typeof record.details === "object" ? (record.details as Record<string, unknown>) : {};
  const code = typeof details.error === "string" ? details.error : "routing_profile_refused";
  return err(code, error instanceof Error ? error.message : String(error));
}

async function listProfiles(): Promise<ProfileView[]> {
  const payload = await withLoopbackGateway(
    async (client) => await client.request<{ profiles?: ProfileView[] }>("routing.profiles.list", {}),
  );
  return Array.isArray(payload?.profiles) ? payload.profiles : [];
}

const asString = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

export async function runRoutingProfileAction(
  action: RoutingProfileAction,
  params: Record<string, unknown>,
  deps: RoutingProfileToolDeps,
) {
  try {
    switch (action) {
      case "profiles":
        return ok({ profiles: await listProfiles() });
      case "set_profile":
        return await setProfile(params, deps);
      case "remove_profile": {
        const id = asString(params.profile);
        if (!id) {
          return err("invalid_params", "remove_profile needs profile: the profile's id.");
        }
        const answer = await withLoopbackGateway(
          async (client) => await client.request<Record<string, unknown>>("routing.profiles.remove", { id }),
        );
        return ok({ ...answer });
      }
      case "assign_profile":
        return await assignProfile(params, deps);
    }
  } catch (error) {
    return refusal(error);
  }
}

/**
 * The operator's rules on a profile's models, for an agent writing or giving one (review of lane W, finding 1): its
 * later models run by themselves, so none may be one the operator keeps out of automatic use; its first is chosen on
 * purpose, so such a model needs their yes as an agent's pin of it does (the models tool's ask_pin card, and their
 * "agents may ask" switch on), spent just before the write, after every check that can refuse; and it may not put a
 * model that bills per use ahead of the plan's models where it replaces a chain. Answers the refusal, or the model whose
 * yes to spend.
 */
async function modelGates(
  models: string[],
  against: { target: string } | { replaces: readonly string[] },
  deps: RoutingProfileToolDeps,
  what: string,
): Promise<{ refused: ReturnType<typeof err> } | { grant?: string }> {
  const outside = deps.outsideRouting(models);
  const later = outside.filter((entry) => entry.index > 0).map((entry) => entry.key);
  if (later.length > 0) {
    return {
      refused: err(
        "model_not_routable",
        `${later.join(", ")} ${later.length === 1 ? "is" : "are"} kept out of automatic use, and a routing profile's later models run by themselves. Leave ${later.length === 1 ? "it" : "them"} out, or the operator switches ${later.length === 1 ? "it" : "them"} on for chat. Nothing was written.`,
      ),
    };
  }
  const first = outside.find((entry) => entry.index === 0)?.key;
  const firstRefused = first ? harnessPinRefusal(first, deps.pinGate) : undefined;
  if (firstRefused) {
    return {
      refused: err(
        "operator_only",
        `${first} is kept out of automatic use, so leading ${what} with it is the operator's choice. ${firstRefused.message} Nothing was written.`,
      ),
    };
  }
  const ahead = await deps.billingAhead(models, against);
  if (ahead.length > 0) {
    return {
      refused: err(
        "operator_only",
        `This puts ${ahead.join(", ")}, which bills per use, ahead of the models in the operator's plan for ${what}. The operator does that on Admin, Routing & Models, Profiles, or on the agent's page. Nothing was written.`,
      ),
    };
  }
  return first ? { grant: first } : {};
}

async function setProfile(params: Record<string, unknown>, deps: RoutingProfileToolDeps) {
  const id = asString(params.profile);
  const models = Array.isArray(params.models) ? normalizeChainEntries(params.models) : undefined;
  if (!id || (models !== undefined && models.length === 0)) {
    return err(
      "invalid_params",
      "set_profile needs profile (its id: lower case letters, digits and dashes) and, for a new one, models (provider/model, first first); leave models out to change only its label or onLimit.",
    );
  }
  // The check and the write under one lock, so no other write of the table lands between them.
  return await deps.withLock(async () => {
    let grant: string | undefined;
    if (models) {
      const current = (await listProfiles()).find((profile) => profile.id === id);
      const named = newAccountNameRefusal(models, current?.models ?? [], agentNamedAccountRefusal);
      if (named) {
        return err("operator_only", `${named} Nothing was written.`);
      }
      const gated = await modelGates(models, { replaces: current?.models ?? [] }, deps, `the profile ${id}`);
      if ("refused" in gated) {
        return gated.refused;
      }
      grant = gated.grant;
    }
    const spent = grant ? spendHarnessPin(grant, deps.pinGate) : undefined;
    if (spent) {
      return err("operator_only", `${spent.message} Nothing was written.`);
    }
    const answer = await withLoopbackGateway(
      async (client) =>
        await client.request<Record<string, unknown>>("routing.profiles.set", {
          id,
          ...(models ? { models } : {}),
          ...(typeof params.label === "string" ? { label: params.label } : {}),
          ...(typeof params.onLimit === "string" ? { onLimit: params.onLimit } : {}),
        }),
    );
    return ok({
      ...answer,
      note: "A harness session takes a profile's models when it next starts; its option at a limit applies from its next request.",
    });
  });
}

async function assignProfile(params: Record<string, unknown>, deps: RoutingProfileToolDeps) {
  const agentId = asString(params.agentId);
  const profile = params.profile === null ? null : asString(params.profile) || null;
  if (!agentId) {
    return err("invalid_params", "assign_profile needs agentId, and profile: a profile's id, or null for none.");
  }
  if (getAgentHarness(agentId)) {
    // The check a harness agent's settings pass, as the agent asking: the same one harness_agent_update makes, which
    // holds the profile's models to the operator's rules (`agent-harness/profile-gate.ts`).
    const result = await updateHarnessAgent(
      {
        agentId,
        patch: { routingProfile: profile },
        editor: { kind: "agent", sessionKey: deps.sessionKey, runId: deps.runId },
        ...(deps.operatorDeviceTurn ? { operatorDeviceTurn: deps.operatorDeviceTurn } : {}),
      },
      defaultHarnessUpdateDeps(),
    );
    if (!result.ok) {
      return err(result.error, result.message);
    }
    return ok({
      agentId,
      harness: rosterHarnessOf(result.harness),
      changed: result.changed,
      note: "Its sessions take the profile when they next start.",
    });
  }
  return await deps.withLock(async () => {
    let grant: string | undefined;
    if (profile) {
      const profiles = await listProfiles();
      const chosen = profiles.find((candidate) => candidate.id === profile);
      if (chosen) {
        const current = profiles.find((candidate) => candidate.usedBy?.agents?.includes(agentId));
        const named = newAccountNameRefusal(chosen.models, current?.models ?? [], agentNamedAccountRefusal);
        if (named) {
          return err("operator_only", `${named} Nothing was written.`);
        }
        const gated = await modelGates(chosen.models, { target: `agent:${agentId}` }, deps, agentId);
        if ("refused" in gated) {
          return gated.refused;
        }
        grant = gated.grant;
      }
    }
    const spent = grant ? spendHarnessPin(grant, deps.pinGate) : undefined;
    if (spent) {
      return err("operator_only", `${spent.message} Nothing was written.`);
    }
    const answer = await withLoopbackGateway(
      async (client) => await client.request<Record<string, unknown>>("routing.profiles.assign", { agentId, profile }),
    );
    return ok({ ...answer });
  });
}
