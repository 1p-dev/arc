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

import { getAgentHarness } from "../agent-harness/store.js";
import { defaultHarnessUpdateDeps } from "../agent-harness/update-deps.js";
import { updateHarnessAgent } from "../agent-harness/update.js";
import { rosterHarnessOf } from "../agent-harness/execution-kind.js";
import { withLoopbackGateway } from "../../gateway/loopback/client.js";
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
  /** The rows that bill per use a chain would put ahead of the plan's models on that route (`routing.ts`). */
  billingAhead: (target: string, models: string[]) => Promise<string[]>;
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
  const details = record.details && typeof record.details === "object" ? (record.details as Record<string, unknown>) : {};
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

async function setProfile(params: Record<string, unknown>, deps: RoutingProfileToolDeps) {
  const id = asString(params.profile);
  const models = Array.isArray(params.models) ? normalizeChainEntries(params.models) : undefined;
  if (!id || (models !== undefined && models.length === 0)) {
    return err(
      "invalid_params",
      "set_profile needs profile (its id: lower case letters, digits and dashes) and, for a new one, models (provider/model, first first); leave models out to change only its label or onLimit.",
    );
  }
  // A profile an agent's own route or another rule uses is spent like a route: putting a model that bills per use ahead
  // of the plan's models there is the operator's (a harness agent's use is held by its own list's yes instead).
  const current = (await listProfiles()).find((profile) => profile.id === id);
  const routes = [
    ...(current?.usedBy?.agents ?? []).map((agent) => `agent:${agent}`),
    ...(current?.usedBy?.rules ?? []).map((rule) => `rule:${rule}`),
    ...(current?.usedBy?.default ? ["default"] : []),
  ];
  for (const target of models ? routes : []) {
    const ahead = await deps.billingAhead(target, models ?? []);
    if (ahead.length > 0) {
      return err(
        "operator_only",
        `This puts ${ahead.join(", ")}, which bills per use, ahead of the models in the operator's plan for ${target}, which uses the profile ${id}. The operator changes it on Admin, Harnesses, Profiles. Nothing was written.`,
      );
    }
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
}

async function assignProfile(params: Record<string, unknown>, deps: RoutingProfileToolDeps) {
  const agentId = asString(params.agentId);
  const profile = params.profile === null ? null : asString(params.profile) || null;
  if (!agentId) {
    return err("invalid_params", "assign_profile needs agentId, and profile: a profile's id, or null for none.");
  }
  if (getAgentHarness(agentId)) {
    // The check a harness agent's settings pass, as the agent asking: the same one harness_agent_update makes.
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
  if (profile) {
    const chosen = (await listProfiles()).find((candidate) => candidate.id === profile);
    const ahead = chosen ? await deps.billingAhead(`agent:${agentId}`, chosen.models) : [];
    if (ahead.length > 0) {
      return err(
        "operator_only",
        `The profile ${profile} puts ${ahead.join(", ")}, which bills per use, ahead of the models in the operator's plan for ${agentId}. The operator gives it to that agent on its page. Nothing was written.`,
      );
    }
  }
  const answer = await withLoopbackGateway(
    async (client) => await client.request<Record<string, unknown>>("routing.profiles.assign", { agentId, profile }),
  );
  return ok({ ...answer });
}
