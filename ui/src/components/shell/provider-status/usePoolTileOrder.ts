/**
 * The accounts the provider panel's tiles start with: those of the pool in force, in the pool's own order. That is the
 * pool of the chat on screen; without a chat the project's; else the Default Pool. Empty while the pool isn't known or
 * can't be read, which leaves the tiles as they were.
 */
import { useState } from "react";
import type { AccountPool } from "@/gateway/accountPools";
import type { ChatPoolOnScreen } from "@/lib/chat-pool-on-screen";
import type { Project } from "@/monitors/projects";

export type PoolTileOrder = {
  /** The chat or the project the order was taken for. */
  place: string;
  /** False while nobody can say which pool is in force there. */
  known: boolean;
  profileIds: readonly string[];
};

type ProjectPools = Pick<Project, "id" | "defaultPoolId" | "allowedPools" | "allowedPoolsUnreadable">;

export function poolTileOrder(params: {
  pools: readonly AccountPool[];
  defaultPoolId: string;
  chat: ChatPoolOnScreen | null;
  projectId: string | undefined;
  projects: readonly ProjectPools[];
}): PoolTileOrder {
  const { pools, defaultPoolId, chat, projectId, projects } = params;
  const place = chat ? `chat:${chat.chat}` : `project:${projectId ?? ""}`;
  const project = projects.find((entry) => entry.id === projectId);
  let poolId: string | null;
  if (chat) poolId = chat.poolId;
  else if (!projectId) poolId = defaultPoolId;
  else if (!project || project.allowedPoolsUnreadable) poolId = null;
  // The runtime's rule for a project (`Project.allowedPools`): its default, else the first pool it allows.
  else poolId = project.defaultPoolId ?? project.allowedPools?.[0] ?? defaultPoolId;
  const pool = pools.find((entry) => entry.id === poolId);
  if (!pool) return { place, known: false, profileIds: [] };
  const signIns = (pool.harnessSignIns ?? []).map((entry) => entry.profileId);
  return { place, known: true, profileIds: [...pool.accountOrder, ...signIns] };
}

/**
 * Held still while the panel is open, and taken again there only once the pool of another chat or project is known. An
 * answer that comes late, for the pool or for the list of pools, shows on the next opening.
 */
export function useHeldPoolTileOrder(live: PoolTileOrder, open: boolean): readonly string[] {
  const [held, setHeld] = useState<PoolTileOrder | null>(null);
  // At render time, so the panel's first frame has its order.
  if (!open && held) setHeld(null);
  if (open && (!held || (held.place !== live.place && live.known))) setHeld(live);
  return (open ? (held ?? live) : live).profileIds;
}
