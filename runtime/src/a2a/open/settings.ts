/**
 * What an agent may propose and what a person may set, checked before anything
 * is written.
 *
 * Pure: no store, no config, no clock. A validator that reaches for the world is
 * one that cannot be exercised without one, and these are the numbers that
 * decide an operator's bill, so they are the ones most worth testing exhaustively
 * and cheaply.
 *
 * EVERY GUARD IS A POSITIVE INTEGER WITH A CEILING, and every BUSINESS LIMIT is
 * that or `null`. Null means unlimited and is the answer an operator gives when
 * they are asked whether they want the limit and say no; it is a first-class
 * value here rather than an absence, because "leave it alone" and "turn it off"
 * are two different edits and a page needs to express both. The ceilings are a
 * guard against a number with too many zeroes in it and nothing more.
 *
 * A GUARD CANNOT BE SET TO NULL. The ruling makes the flood, concurrency and
 * runaway guards adjustable, not removable: they are abuse protection rather
 * than a business limit, and an endpoint anybody can reach with no flood guard
 * at all is not a choice an operator should be able to make by passing a null.
 *
 * THE ALLOWLIST GOES THROUGH THE INSTANCE'S OWN ORIGIN SPELLING. An entry that
 * is not an absolute http(s) origin is refused rather than stored and quietly
 * never matched, which is the failure mode of every allowlist that normalises on
 * write and compares on read with two different rules.
 */

import { normalizeA2aOrigin } from "../origin.js";
import { a2aOpenCapMayBeUnlimited } from "./limits.js";
import {
  A2A_OPEN_CAP_KEYS,
  A2A_OPEN_CAP_MAXIMA,
  A2A_OPEN_DEFAULT_CAPS,
  type A2aOpenCaps,
  type A2aOpenProposal,
  type A2aOpenSettingsPatch,
} from "./types.js";

/** The floors worth stating. Everything else is one. */
const CAP_MINIMA: Partial<Record<keyof A2aOpenCaps, number>> = {
  /** A stream nobody can finish a sentence in is a broken link, not a cap. */
  streamDeadlineMs: 1_000,
};

/** How many origins one publication may list, and how long the notice may be. */
export const A2A_OPEN_MAX_ALLOWED_ORIGINS = 32;
export const A2A_OPEN_MAX_VISITOR_NOTICE_LENGTH = 280;

/** A stranger reads the notice in a refusal body, so it carries no control bytes. */
const CONTROL_CHARACTERS = /[\p{Cc}]/u;

export type A2aOpenSettingsRejection = {
  /** Which setting, by the name an operator sees, so the page can point at it. */
  field: string;
  detail: string;
};

export type A2aOpenSettingsValidation =
  | { ok: true; patch: A2aOpenSettingsPatch }
  | { ok: false; rejection: A2aOpenSettingsRejection };

function capFloor(key: keyof A2aOpenCaps): number {
  return CAP_MINIMA[key] ?? 1;
}

function validateCap(key: keyof A2aOpenCaps, value: unknown): A2aOpenSettingsRejection | null {
  if (value === null) {
    return a2aOpenCapMayBeUnlimited(key)
      ? null
      : {
          field: key,
          detail:
            "this one is flood protection rather than a limit you chose, so it can be adjusted but not turned off",
        };
  }
  if (typeof value !== "number" || !Number.isInteger(value)) {
    return {
      field: key,
      detail: a2aOpenCapMayBeUnlimited(key) ? "must be a whole number, or null for no limit" : "must be a whole number",
    };
  }
  const floor = capFloor(key);
  const ceiling = A2A_OPEN_CAP_MAXIMA[key];
  if (value < floor || value > ceiling) {
    return { field: key, detail: `must be between ${floor} and ${ceiling}` };
  }
  return null;
}

/**
 * Check a patch and return the normalised form of it.
 *
 * Returns what to WRITE rather than a boolean, so a caller cannot validate one
 * shape and store another: the allowlist that comes back is the normalised one
 * and the notice that comes back is the trimmed one.
 */
export function validateA2aOpenSettings(patch: A2aOpenSettingsPatch): A2aOpenSettingsValidation {
  const checked: A2aOpenSettingsPatch = {};
  // One cast, here, because the key is a union and the value type differs per
  // member: a business limit takes null and a guard does not. `validateCap` has
  // already refused a null for anything that may not have one, so the write is
  // safe and the type system cannot see why.
  const capWrites = checked as Record<string, number | null>;
  for (const key of A2A_OPEN_CAP_KEYS) {
    const value = patch[key];
    if (value === undefined) {
      continue;
    }
    const rejection = validateCap(key, value);
    if (rejection) {
      return { ok: false, rejection };
    }
    capWrites[key] = value;
  }

  if (patch.originAllowlist !== undefined) {
    if (patch.originAllowlist.length > A2A_OPEN_MAX_ALLOWED_ORIGINS) {
      return {
        ok: false,
        rejection: { field: "originAllowlist", detail: `at most ${A2A_OPEN_MAX_ALLOWED_ORIGINS} origins` },
      };
    }
    const normalized: string[] = [];
    for (const entry of patch.originAllowlist) {
      const origin = normalizeA2aOrigin(entry);
      if (!origin) {
        return {
          ok: false,
          rejection: { field: "originAllowlist", detail: `"${String(entry)}" is not an http or https origin` },
        };
      }
      if (!normalized.includes(origin)) {
        normalized.push(origin);
      }
    }
    checked.originAllowlist = normalized;
  }

  if (patch.visitorNotice !== undefined) {
    if (patch.visitorNotice === null) {
      checked.visitorNotice = null;
    } else {
      const notice = patch.visitorNotice.trim();
      if (notice.length > A2A_OPEN_MAX_VISITOR_NOTICE_LENGTH) {
        return {
          ok: false,
          rejection: {
            field: "visitorNotice",
            detail: `at most ${A2A_OPEN_MAX_VISITOR_NOTICE_LENGTH} characters`,
          },
        };
      }
      if (CONTROL_CHARACTERS.test(notice)) {
        return { ok: false, rejection: { field: "visitorNotice", detail: "cannot contain control characters" } };
      }
      checked.visitorNotice = notice.length > 0 ? notice : null;
    }
  }

  if (patch.restoreWithheldTools !== undefined) {
    checked.restoreWithheldTools = patch.restoreWithheldTools === true;
  }

  return { ok: true, patch: checked };
}

export type A2aOpenProposedCaps =
  | { ok: true; caps: A2aOpenCaps; patch: A2aOpenSettingsPatch }
  | { ok: false; rejection: A2aOpenSettingsRejection };

/**
 * The caps a publication is created with, given what the opener asked for.
 *
 * The opener answers the three business limits and the two browser-facing
 * settings; the guards take their defaults and are adjustable afterwards. A
 * proposal is validated by the same function a person's later edit is, so
 * nothing can reach a value a person could not have typed.
 *
 * An OMITTED limit takes its default, which is none. An EXPLICIT null is the
 * same value arrived at deliberately, and the two are kept apart here only so
 * the caller can tell whether it was asked.
 */
export function a2aOpenCapsFromProposal(proposal: A2aOpenProposal | undefined): A2aOpenProposedCaps {
  const patch: A2aOpenSettingsPatch = {};
  if (proposal?.dailyAllowance !== undefined) {
    patch.dailyAllowance = proposal.dailyAllowance;
  }
  if (proposal?.turnsPerConversation !== undefined) {
    patch.turnsPerConversation = proposal.turnsPerConversation;
  }
  if (proposal?.retentionDays !== undefined) {
    patch.retentionDays = proposal.retentionDays;
  }
  if (proposal?.originAllowlist !== undefined) {
    patch.originAllowlist = proposal.originAllowlist;
  }
  if (proposal?.visitorNotice !== undefined) {
    patch.visitorNotice = proposal.visitorNotice;
  }
  const validated = validateA2aOpenSettings(patch);
  if (!validated.ok) {
    return { ok: false, rejection: validated.rejection };
  }
  const caps: A2aOpenCaps = { ...A2A_OPEN_DEFAULT_CAPS };
  const capWrites = caps as Record<string, number | null>;
  for (const key of A2A_OPEN_CAP_KEYS) {
    const value = validated.patch[key];
    if (value !== undefined) {
      capWrites[key] = value;
    }
  }
  return { ok: true, caps, patch: validated.patch };
}
