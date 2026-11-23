import { useCallback, useEffect, useRef, useState } from "react";
import type { GatewayClient } from "./client";
import { useGateway, useGatewayStatus } from "./hooks";

/**
 * Routing profiles as the runtime answers them (`routing.profiles.*`, runtime/src/gateway/server-methods/routing-profiles.ts):
 * named, ordered lists of models with an option at a limit, which a harness agent (and an agent's own route) points
 * at. A built-in one is its harness's own rule, which its harness's tab edits; a custom one is a routing list. The page
 * writes through these calls only, so a profile is written one way, as the routing tool writes it.
 */

export type RoutingProfileOnLimit = "fallover" | "wait";

export type RoutingProfileUses = { harnessAgents: string[]; agents: string[]; rules: string[]; default: boolean };

export type RoutingProfile = {
  id: string;
  label: string;
  models: string[];
  onLimit: RoutingProfileOnLimit;
  /** A built-in profile: the harness whose rule it is. */
  harness?: string;
  /** A built-in profile whose harness has no rule: Arc's own models for it, following the catalogue. */
  followsCatalogue?: boolean;
  /** A built-in profile whose rule picks its models some other way (a role, a need, Auto). */
  ruleUse?: unknown;
  usedBy: RoutingProfileUses;
};

/** A profile's id as the runtime takes it: lower case letters, digits and dashes, at most 48 long. */
export const ROUTING_PROFILE_ID = /^[a-z0-9][a-z0-9-]{0,47}$/;

export class RoutingProfileError extends Error {}

async function call<T>(gw: GatewayClient, method: string, params: Record<string, unknown>): Promise<T> {
  const res = await gw.request(method, params);
  if (!res.ok) {
    const refusal = (res.payload as { message?: string } | undefined)?.message;
    throw new RoutingProfileError(refusal ?? (res.error as { message?: string } | undefined)?.message ?? `${method} failed`);
  }
  return res.payload as T;
}

/** Write one profile; `models` left out keeps its chain (a change of name or option at a limit alone). */
export function saveRoutingProfile(
  gw: GatewayClient,
  profile: { id: string; models?: string[]; label?: string; onLimit?: RoutingProfileOnLimit },
): Promise<unknown> {
  return call(gw, "routing.profiles.set", profile);
}

/** Remove a custom profile no one uses, or reset a built-in one to Arc's own models. */
export function removeRoutingProfile(gw: GatewayClient, id: string): Promise<unknown> {
  return call(gw, "routing.profiles.remove", { id });
}

/** A profile id made from a name: its words in lower case, joined by dashes, cut to the runtime's length. */
export function profileIdFromName(name: string): string {
  return name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "");
}

type ProfilesRead = { profiles: RoutingProfile[] | null; error: string | null };

/** Every profile, read on arrival and again on `reload` (after a write). A failed read keeps the last answer. */
export function useRoutingProfiles(): ProfilesRead & { reload: () => Promise<void> } {
  const gw = useGateway();
  const { status } = useGatewayStatus();
  const connected = status === "connected";
  const [read, setRead] = useState<ProfilesRead>({ profiles: null, error: null });
  const latest = useRef(0);
  const reload = useCallback(async () => {
    if (!connected) return;
    const id = ++latest.current;
    try {
      const answer = await call<{ profiles?: RoutingProfile[] }>(gw, "routing.profiles.list", {});
      if (id === latest.current) setRead({ profiles: answer.profiles ?? [], error: null });
    } catch (error) {
      if (id === latest.current) setRead((before) => ({ ...before, error: error instanceof Error ? error.message : String(error) }));
    }
  }, [gw, connected]);
  useEffect(() => {
    void reload();
  }, [reload]);
  return { ...read, reload };
}
