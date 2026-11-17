/**
 * Fold's member operations for one space, on its control part, as Fold's
 * agents call them (fold-enterprise docs/agents-and-mcp.md: list_members,
 * set_member, remove_member). A person is given a level by their 1p id
 * (`PUT /members/{person}`) or by the email the organisation lists (`POST
 * /members`); a team and the whole organisation through the space's sharing
 * (`PUT /sharing/teams/{team}`, `PUT /sharing/organisation`), which Fold
 * answers `not-available-yet` until 1p can hold those grants. Fold checks the
 * caller is an Admin of the space; Player One keeps no list of members.
 */

import { FoldSourcesError } from "../../knowledge/fold-sources/types.js";
import { FoldSpacesError } from "../../knowledge/fold-spaces/client.js";
import type { MemberTarget, SpaceMember } from "../member-facts.js";
import { isSpaceLevel, SPACE_LEVEL_LABELS, type SpaceLevel } from "../space-facts.js";
import type { AccountAccess, MembersPart } from "../types.js";
import { foldControl, spacePath } from "./control.js";

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function entries(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.map(record) : [];
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

/** `GET /v1/spaces/{space}/members`, read: people, Owners, teams; memes are not members here. */
export function readFoldMembers(body: unknown): SpaceMember[] {
  const answer = record(body);
  const person = (kind: "person" | "owner") => (entry: Record<string, unknown>) => ({
    kind,
    ...(text(entry.id) ? { id: text(entry.id) } : {}),
    ...(text(entry.name) ? { name: text(entry.name) } : {}),
    ...(text(entry.email) ? { email: text(entry.email) } : {}),
    // An Owner administers every space of the organisation.
    ...(kind === "owner" ? { level: "admin" as const } : isSpaceLevel(entry.level) ? { level: entry.level } : {}),
    ...(typeof entry.inOrganisation === "boolean" ? { inOrganisation: entry.inOrganisation } : {}),
  });
  return [
    ...entries(answer.people).map(person("person")),
    ...entries(answer.owners).map(person("owner")),
    ...entries(answer.teams).map((entry) => ({
      kind: "team" as const,
      ...(text(entry.id) ? { id: text(entry.id) } : {}),
      ...(isSpaceLevel(entry.level) ? { level: entry.level } : {}),
    })),
  ];
}

/** What a refusal from Fold's member operations means, in words a person can act on. */
function memberRefusal(error: unknown, target: MemberTarget): unknown {
  if (!(error instanceof FoldSpacesError)) {
    return error;
  }
  const details = { foldCode: error.code, ...(error.detail ? { foldDetail: error.detail } : {}) };
  switch (error.code) {
    case "not-a-member":
      return new FoldSourcesError(
        "member_not_in_organisation",
        `${"email" in target ? target.email : "That person"} is not in the space's organisation yet. Invite them to the organisation in 1p's console first, then give them the level here.`,
        details,
      );
    case "not-permitted":
      return new FoldSourcesError(
        "member_needs_admin",
        "Fold refused: sharing a space needs Admin on it, and this account's holder is not an Admin of this space. The space's Admin gives the level, on its Members tab in Fold.",
        details,
      );
    case "not-available-yet":
      return new FoldSourcesError(
        "member_kind_not_available",
        "Fold cannot give a whole team or the whole organisation a space yet. Give the people their levels one by one.",
        details,
      );
    case "not-set-up":
      return new FoldSourcesError(
        "member_list_not_set_up",
        "Fold does not read this organisation's member list yet, so a person is given a level by their 1p id rather than their email.",
        details,
      );
    default:
      return new FoldSourcesError("member_change_failed", `Fold answered ${error.code} for the change.`, details);
  }
}

async function guarded<T>(target: MemberTarget, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw memberRefusal(error, target);
  }
}

function levelBody(level: SpaceLevel | null) {
  return { level: level === null ? null : SPACE_LEVEL_LABELS[level] };
}

async function setLevel(account: AccountAccess, space: string, target: MemberTarget, level: SpaceLevel | null) {
  const control = foldControl(account);
  const base = spacePath(space);
  if ("organisation" in target) {
    await control.call("PUT", `${base}/sharing/organisation`, levelBody(level));
  } else if ("team" in target) {
    await control.call("PUT", `${base}/sharing/teams/${encodeURIComponent(target.team)}`, levelBody(level));
  } else if ("email" in target) {
    if (level === null) {
      throw new FoldSourcesError(
        "member_remove_needs_id",
        "Fold removes a person by their 1p id: list the members to find it, then remove that id.",
      );
    }
    await control.call("POST", `${base}/members`, { email: target.email, level: SPACE_LEVEL_LABELS[level] });
  } else if (level === null) {
    await control.call("DELETE", `${base}/members/${encodeURIComponent(target.person)}`);
  } else {
    await control.call("PUT", `${base}/members/${encodeURIComponent(target.person)}`, levelBody(level));
  }
}

export const foldCloudMembers: MembersPart = {
  async list(account, space) {
    const body = await guarded({ organisation: true }, () =>
      foldControl(account).call("GET", `${spacePath(space)}/members`),
    );
    return readFoldMembers(body);
  },
  set: (account, space, target, level) => guarded(target, () => setLevel(account, space, target, level)),
  remove: (account, space, target) => guarded(target, () => setLevel(account, space, target, null)),
};
