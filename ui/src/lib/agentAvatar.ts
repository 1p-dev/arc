import type React from "react";

type AgentLike = {
  id?: string;
  name?: string;
  identity?: { avatarUrl?: string; emoji?: string; name?: string } | null;
};

const BG_POOL = ["232351", "4338ca", "5b21b6", "1e3a8a", "0c4a6e", "3730a3"];

// Module-level cache: the GatewayProvider calls `setGatewayBaseUrl(client.httpBaseUrl)`
// once it knows where the gateway HTTP endpoint lives. Without this, relative URLs
// like `/__avatars__/<id>` (stored in agent identity) resolve against the dev-server
// origin and 404 — the gateway and dev server run on different ports.
let gatewayBaseUrl = "";

export function setGatewayBaseUrl(url: string): void {
  gatewayBaseUrl = url ? url.replace(/\/+$/, "") : "";
}

function hashSeed(seed: string): number {
  let h = 0;
  for (let i = 0; i < seed.length; i++) {
    h = (h * 31 + seed.charCodeAt(i)) >>> 0;
  }
  return h;
}

/**
 * DiceBear fallback URL for an agent — deterministic per agent id/name.
 * Use as the `onError` swap when an uploaded avatar 404s (which happens
 * for agents whose gateway-returned /__avatars__/<id> path resolves to a
 * missing file).
 */
export function getAgentAvatarFallback(agent: AgentLike): string {
  const seed = encodeURIComponent(agent.id || agent.identity?.name || agent.name || "agent");
  const bg = BG_POOL[hashSeed(seed) % BG_POOL.length];
  return `https://api.dicebear.com/9.x/personas/svg?seed=${seed}&radius=50&scale=110&backgroundColor=${bg}`;
}

export function getAgentAvatarUrl(agent: AgentLike): string {
  const uploaded = agent.identity?.avatarUrl;
  if (uploaded && uploaded.length > 0) {
    if (/^https?:\/\//i.test(uploaded) || uploaded.startsWith("data:") || uploaded.startsWith("blob:")) {
      return uploaded;
    }
    if (uploaded.startsWith("/") && gatewayBaseUrl) {
      return `${gatewayBaseUrl}${uploaded}`;
    }
    return uploaded;
  }

  return getAgentAvatarFallback(agent);
}

/**
 * React-friendly onError handler: swap to the DiceBear fallback on
 * image load failure. Idempotent (clears the handler after the swap so
 * a second failure doesn't loop).
 */
export function handleAvatarError(agent: AgentLike) {
  const fallback = getAgentAvatarFallback(agent);
  return (e: React.SyntheticEvent<HTMLImageElement>) => {
    const img = e.currentTarget;
    if (img.src !== fallback) {
      img.onerror = null;
      img.src = fallback;
    }
  };
}

export function getAgentInitial(agent: AgentLike): string {
  const name = agent.identity?.name || agent.name || agent.id || "?";
  return name.trim()[0]?.toUpperCase() || "?";
}
