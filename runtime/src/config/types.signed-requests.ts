import type { SignedRequestProfileId } from "../signed-requests/profiles.js";

/**
 * A service the operator approved for requests signed with this instance's
 * identity. Only the operator writes one: an agent's config write that adds or
 * changes a destination is refused (`signed-requests/agent-write-guard.ts`).
 */
export type SignedRequestDestinationConfig = {
  /** `https://host[:port]`, compared whole against every request. */
  origin: string;
  /** The paths a request may reach, each `/` or `/segment/.../`. */
  pathPrefixes: string[];
  /** The signature profile, a wire contract with the service. */
  profile: SignedRequestProfileId;
  /** What the operator calls it. */
  label: string;
  /** Nothing is signed for a destination that is not enabled. */
  enabled: boolean;
};

export type SignedRequestsConfig = {
  /** Approved destinations by id (lowercase letters, digits and hyphens). */
  destinations?: Record<string, SignedRequestDestinationConfig>;
};
