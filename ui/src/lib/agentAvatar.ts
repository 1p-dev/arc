import type React from "react";
import { acpHarnessAvatarUrl } from "@/lib/acp-harness";
import { harnessOfAgent } from "@/lib/harness-agents";
import { PLAYER_ONE_MARK_DATA_URI } from "@/lib/player-one-mark";
import { generatedFacePath } from "@/lib/generated-face";
import { PERSON_AVATAR_DATA_URI } from "@/lib/person-avatar";

type AgentLike = {
  id?: string;
  name?: string;
  /** A harness agent's harness (`lib/harness-agents.ts`): its picture falls back to the harness's logo. */
  harness?: { id: string } | null;
  identity?: { avatarUrl?: string; emoji?: string } | null;
  /**
   * A person from outside rather than an agent: a contact filed as a person,
   * or a remote author who is a human or a visitor. Without a picture they are
   * drawn as the anonymous person (`PERSON_AVATAR_URL`), never a generated
   * face, which would pass for somebody in particular. Never set for this
   * instance's own operator, whose identity is drawn elsewhere.
   */
  person?: boolean;
};

/**
 * The anonymous person, for common use: the face of a person nobody has a
 * picture of. The one fallback for a person, wherever one is drawn.
 */
export const PERSON_AVATAR_URL = PERSON_AVATAR_DATA_URI;

// The lead "Player One" agent (id "main") shows the brand mark rather than a
// generated avatar. It's a transparent square SVG (src/lib/player-one-mark.ts)
// so it sits in the round avatar container and picks up whatever surface is
// behind it. Identified by stable agent id, so a rename never loses it.
const PLAYER_ONE_AGENT_ID = "main";
const PLAYER_ONE_MARK_AVATAR = PLAYER_ONE_MARK_DATA_URI;

// Module-level cache: the GatewayProvider calls `setGatewayBaseUrl(client.httpBaseUrl)`
// once it knows where the runtime HTTP endpoint lives. Without this, relative URLs
// like `/__avatars__/<id>` (stored in agent identity) resolve against the dev-server
// origin and 404 — the runtime and dev server run on different ports.
let gatewayBaseUrl = "";

export function setGatewayBaseUrl(url: string): void {
  gatewayBaseUrl = url ? url.replace(/\/+$/, "") : "";
}

/**
 * The fallback face, deterministic per agent id/name: the brand mark for the
 * lead agent, a harness's mark for a harness, the anonymous person for a
 * person, and otherwise the face this instance generates for the seed
 * (`lib/generated-face.ts`, never a third party). Also the `onError` swap
 * when an uploaded avatar 404s (which happens for agents whose
 * gateway-returned /__avatars__/<id> path resolves to a missing file).
 */
export function getAgentAvatarFallback(agent: AgentLike): string {
  if (agent.person) return PERSON_AVATAR_URL;
  // The lead agent gets the Player One brand mark, not a generated face. Putting it
  // here (rather than only in getAgentAvatarUrl) means the onError swap lands
  // on the mark too, so a transient load hiccup never reveals a generated face.
  if (agent.id === PLAYER_ONE_AGENT_ID) return PLAYER_ONE_MARK_AVATAR;
  // ACP coding-harness identities (message avatars carry the harness id from
  // the session key, e.g. "claude"/"codex") show the provider's bundled brand
  // mark. Static local map, zero RPC; an uploaded custom avatar on a real
  // embedded agent that happens to share the id still wins in
  // getAgentAvatarUrl -- only the fallback changes.
  // A harness agent falls back to its harness's logo by its harness, never by
  // its id, so a Claude Code agent of any name has the Claude mark.
  const harnessAvatar = acpHarnessAvatarUrl(agent.harness?.id ?? harnessOfAgent(agent.id) ?? agent.id);
  if (harnessAvatar) return harnessAvatar;
  // A path of ours, made a URL here for the same reason an uploaded one is.
  return resolveAvatarRef(generatedFacePath(agent.id || agent.name || "agent")) ?? "";
}

/**
 * THE ONE PLACE A PICTURE REFERENCE BECOMES A URL. Data carries a bare
 * `/__avatars__/...` path (agents, imported agents, a peer's author, projects);
 * this adds the gateway's address when the page is not on the runtime's origin
 * (the dev server, the Sidekick panel). Nothing upstream should do it earlier: a
 * URL made at load time fails every check that expects a path.
 */
export function resolveAvatarRef(ref: string | undefined | null): string | undefined {
  if (!ref) return undefined;
  if (/^https?:\/\//i.test(ref) || ref.startsWith("data:") || ref.startsWith("blob:")) {
    return ref;
  }
  if (ref.startsWith("/") && gatewayBaseUrl) {
    return `${gatewayBaseUrl}${ref}`;
  }
  return ref;
}

export function getAgentAvatarUrl(agent: AgentLike): string {
  const uploaded = resolveAvatarRef(agent.identity?.avatarUrl);
  if (uploaded) {
    return uploaded;
  }

  return getAgentAvatarFallback(agent);
}

/**
 * React-friendly onError handler: swap to the fallback face on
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
  const name = agent.name || agent.id || "?";
  return name.trim()[0]?.toUpperCase() || "?";
}
