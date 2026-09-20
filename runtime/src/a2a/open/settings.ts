/**
 * What an agent may propose and what a person may set, checked before anything
 * is written.
 *
 * Pure: no store, no config, no clock. A validator that reaches for the world is
 * one that cannot be exercised without one, and these are the numbers that
 * decide an operator's bill, so they are the ones most worth testing exhaustively
 * and cheaply.
 *
 * EVERY CAP IS A POSITIVE INTEGER WITH A CEILING. Three of the ceilings mean
 * something and the rest are a guard against a number with too many zeroes in
 * it. The one that is derived rather than chosen is the per-conversation turn
 * cap: an open conversation has no local human in it, so nothing ever resets its
 * causal chain, and a cap at or above `TEAM_CHAT_MAX_CAUSAL_HOPS` buys an
 * operator a chat that silently stops answering for ever. Refusing it here is
 * better than a test, because a test says the default is safe and this says no
 * setting can be unsafe.
 *
 * THE ALLOWLIST GOES THROUGH THE INSTANCE'S OWN ORIGIN SPELLING. An entry that
 * is not an absolute http(s) origin is refused rather than stored and quietly
 * never matched, which is the failure mode of every allowlist that normalises on
 * write and compares on read with two different rules.
 */

import { normalizeA2aOrigin } from "../origin.js";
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
  if (typeof value !== "number" || !Number.isInteger(value)) {
    return { field: key, detail: "must be a whole number" };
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
  for (const key of A2A_OPEN_CAP_KEYS) {
    const value = patch[key];
    if (value === undefined) {
      continue;
    }
    const rejection = validateCap(key, value);
    if (rejection) {
      return { ok: false, rejection };
    }
    checked[key] = value;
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
 * The caps a publication is created with, given what an agent proposed.
 *
 * An agent proposes four of the thirteen, which is what the design says an
 * operator sets when they open the link; the rest take their defaults and are
 * the operator's to edit afterwards. A proposal is validated by the same
 * function a person's edit is, so an agent cannot reach a value a person could
 * not have typed.
 */
export function a2aOpenCapsFromProposal(proposal: A2aOpenProposal | undefined): A2aOpenProposedCaps {
  const patch: A2aOpenSettingsPatch = {};
  if (proposal?.dailyAllowance !== undefined) {
    patch.dailyAllowance = proposal.dailyAllowance;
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
  for (const key of A2A_OPEN_CAP_KEYS) {
    const value = validated.patch[key];
    if (typeof value === "number") {
      caps[key] = value;
    }
  }
  return { ok: true, caps, patch: validated.patch };
}
