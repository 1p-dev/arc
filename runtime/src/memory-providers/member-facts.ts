/**
 * A space's members, for a provider that shares its spaces itself (section
 * 07, "What Player One does"). Player One keeps no list of members: an
 * agent's list, give and remove go through the provider's own member
 * operations with the account's key, so the provider checks that the
 * account's holder may share the space. Giving or raising access is the
 * operator's yes on a card; lowering or removing it is the agent's to do.
 */

import { isSpaceLevel, levelAtLeast, type SpaceLevel } from "./space-facts.js";

/** Who a level is given to: a person by their 1p id or the email the organisation lists, a team, or the whole organisation. */
export type MemberTarget = { person: string } | { email: string } | { team: string } | { organisation: true };

/** One holder of a space, as the provider lists it. */
export type SpaceMember = {
  kind: "person" | "owner" | "team" | "organisation";
  id?: string;
  name?: string;
  /** Shown only to the space's admins. */
  email?: string;
  level?: SpaceLevel;
  /** Whether the organisation's member list names them, where the provider reads it. */
  inOrganisation?: boolean;
};

/** A target from a tool's input: exactly one of person, email, team or organisation. */
export function readMemberTarget(input: Record<string, unknown>): MemberTarget | string {
  const given = (["person", "email", "team", "organisation"] as const).filter(
    (key) => input[key] !== undefined && input[key] !== false && input[key] !== "",
  );
  if (given.length !== 1) {
    return "name exactly one of person (a 1p id), email, team (its id) or organisation: true";
  }
  const key = given[0];
  if (key === "organisation") {
    return input.organisation === true ? { organisation: true } : "organisation is true";
  }
  const raw = input[key];
  const value = typeof raw === "string" ? raw.trim() : "";
  if (!value || value.length > 320 || value === "." || value === ".." || /[\s/\\]/u.test(value)) {
    return `${key} is one id or address, with no spaces or slashes`;
  }
  if (key === "email" && !/^[^@]+@[^@]+\.[^@]+$/u.test(value)) {
    return "email is an email address";
  }
  return key === "person" ? { person: value } : key === "email" ? { email: value } : { team: value };
}

/** The target in words, for a card and an answer. */
export function describeMemberTarget(target: MemberTarget): string {
  if ("organisation" in target) {
    return "everyone in the organisation";
  }
  if ("team" in target) {
    return `the team ${target.team}`;
  }
  return "email" in target ? target.email : `the person ${target.person}`;
}

/** The level the target holds now, by the provider's list, or undefined when it holds none. */
export function currentLevel(members: readonly SpaceMember[], target: MemberTarget): SpaceLevel | undefined {
  const found = members.find((member) => {
    if ("organisation" in target) {
      return member.kind === "organisation";
    }
    if ("team" in target) {
      return member.kind === "team" && member.id === target.team;
    }
    if ("email" in target) {
      return member.kind === "person" && member.email?.toLowerCase() === target.email.toLowerCase();
    }
    return member.kind === "person" && member.id === target.person;
  });
  return found?.level && isSpaceLevel(found.level) ? found.level : undefined;
}

/** Giving a level the target does not hold yet, or more than it holds: the operator's yes on a card. */
export function givesOrRaises(held: SpaceLevel | undefined, level: SpaceLevel): boolean {
  return held === undefined || (levelAtLeast(level, held) && level !== held);
}
