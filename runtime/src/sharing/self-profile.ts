/**
 * What this instance says about itself on a share: the operator's card name
 * and picture path (as an A2A connection sends them), the instance's public
 * host as its installation, and the sharing agent's own name, never its id.
 * Read once per ask, approval or create; nothing here is a secret.
 */

import { resolveA2aExpectedOrigin } from "../a2a/http/request-url.js";
import { a2aOperatorPicture } from "../a2a/profile/own-picture.js";
import { getAgentProfile } from "../agents/registry/profiles.js";
import { loadConfig } from "../config/config.js";
import { getOperatorIdentity } from "../flowdown/runtime/operator-card.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import type { ShareProfile } from "./types.js";

const log = createSubsystemLogger("sharing");

function hostOf(origin: string | null): string {
  if (!origin) {
    return "";
  }
  try {
    return new URL(origin).host;
  } catch {
    return "";
  }
}

/** The operator as members see them. */
export function shareSelfProfile(): ShareProfile {
  const installation = hostOf(resolveA2aExpectedOrigin());
  try {
    const identity = getOperatorIdentity();
    const picture = a2aOperatorPicture(identity.avatarRef);
    return {
      displayName: identity.name ?? identity.displayName,
      installation,
      ...(picture ? { avatarPath: picture.path, ...(picture.version ? { avatarVersion: picture.version } : {}) } : {}),
    };
  } catch (error) {
    log.warn(`evt=share-self-profile-unreadable: ${String(error)}`);
    return { displayName: "Player One", installation };
  }
}

/** The agent's name as members see it: configured, else its profile's, never its id. */
export function shareAgentName(agentId: string): string {
  try {
    const configured = loadConfig()
      .agents?.list?.find((entry) => entry.id === agentId)
      ?.name?.trim();
    if (configured) {
      return configured;
    }
    const profiled = getAgentProfile(agentId)?.name?.trim();
    if (profiled && profiled !== agentId) {
      return profiled;
    }
  } catch {
    // The fallback below.
  }
  return "Agent";
}
