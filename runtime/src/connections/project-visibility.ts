import { DEFAULT_PROJECT_ID } from "../projects/types.js";

/**
 * Can a caller in `callerProjectId` see a connection owned by `ownerProjectId`?
 *
 * Connections created outside a project -- during onboarding, from the CLI, or
 * before the project graph existed -- land in the Default project. Those are the
 * operator's instance-wide accounts: the one Google Workspace, the one mailbox,
 * set up once and expected to work everywhere. Scoping them to the Default
 * project alone meant a flow in any real project could not bind them, and the
 * refusal was an indistinguishable `not_found` (#605).
 *
 * So the Default project is treated as instance-wide. A connection owned by a
 * *named* project stays private to it: that is the half with no live evidence
 * behind it, and it is the half that matters for isolation.
 */
export function connectionVisibleToProject(
  ownerProjectId: string | undefined | null,
  callerProjectId: string | undefined | null,
): boolean {
  if (!callerProjectId) {
    return true;
  }
  if (!ownerProjectId) {
    return true;
  }
  if (ownerProjectId === callerProjectId) {
    return true;
  }
  return ownerProjectId === DEFAULT_PROJECT_ID;
}
