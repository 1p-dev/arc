import { isMachineSignInProvider, isMachineSignInStatus, machineSignInProfileId } from "../../canon/machine-sign-in.js";
import type { AuthProfileCredential, MachineSignInCredential } from "./types.js";

/** True for a sign-in held on a computer (canon `machine-sign-in.ts`): an account that holds no secret. */
export function isMachineSignInCredential(entry: AuthProfileCredential | undefined): entry is MachineSignInCredential {
  return entry?.type === "machine";
}

/**
 * A stored `machine` entry as the account it records, or undefined when it is not one. Only the record's own fields
 * are kept, so nothing else written beside them (a stray secret included) is carried into the store or saved again.
 * The provider must be a provider of sign-ins held on a computer, so a `machine` entry can never name a provider that
 * routes.
 */
export function parseMachineSignInCredential(
  raw: Record<string, unknown>,
  fallbackProvider?: string,
): MachineSignInCredential | undefined {
  const provider = raw.provider ?? fallbackProvider;
  const { nodeId, status, statusAt, email, metadata } = raw;
  if (
    typeof provider !== "string" ||
    !isMachineSignInProvider(provider) ||
    typeof nodeId !== "string" ||
    !nodeId.trim() ||
    !isMachineSignInStatus(status) ||
    typeof statusAt !== "number" ||
    !Number.isFinite(statusAt)
  ) {
    return undefined;
  }
  const facts =
    metadata && typeof metadata === "object"
      ? Object.fromEntries(
          Object.entries(metadata).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
        )
      : {};
  return {
    type: "machine",
    provider,
    nodeId,
    status,
    statusAt,
    ...(typeof email === "string" && email.trim() ? { email: email.trim() } : {}),
    ...(Object.keys(facts).length > 0 ? { metadata: facts } : {}),
  };
}

/** True when `profileId` is the id a sign-in held on a computer must have: `<provider>:<nodeId>`. */
export function machineSignInIdMatches(profileId: string, account: MachineSignInCredential): boolean {
  return profileId === machineSignInProfileId(account.nodeId, account.provider);
}
