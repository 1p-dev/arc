/**
 * The terms of a public link, as a share of kind `agent` takes them
 * (private-repo/1p/plans/shared-documents/ D29, lanes/fold.md F5, U11): the shape is read
 * once here, from whatever crossed a boundary (an RPC frame, a tool call, an
 * approved card), and the values are checked by the link's own validator, so
 * the share RPCs, the share tool's canon arms and the page refuse the same
 * things with the same field name.
 *
 * PURE: no store, no clock, no writes, so the share tool may import it under
 * the static guard that keeps widening exports out of the tool (A44).
 */

import { a2aOpenCapsFromProposal, validateA2aOpenSettings } from "./settings.js";
import { A2A_OPEN_CAP_KEYS, type A2aOpenCaps, type A2aOpenProposal, type A2aOpenSettingsPatch } from "./types.js";

/** What opening a public link may say about it: the three business limits and the two browser-facing settings. */
export type AgentShareTerms = A2aOpenProposal;

/** A change to a live public link: any cap, the allowlist, the notice, the tool switch, and suspend or resume. */
export type AgentShareUpdate = A2aOpenSettingsPatch & { suspended?: boolean };

/** A refusal with the field it is about, so a page can point at it. */
export type AgentShareTermsRefusal = { ok: false; code: "invalid_settings"; message: string; field: string };

const TERM_LIMITS = ["dailyAllowance", "turnsPerConversation", "retentionDays"] as const;
const TERM_KEYS: ReadonlySet<string> = new Set([...TERM_LIMITS, "originAllowlist", "visitorNotice"]);
const UPDATE_KEYS: ReadonlySet<string> = new Set([
  ...A2A_OPEN_CAP_KEYS,
  "originAllowlist",
  "visitorNotice",
  "restoreWithheldTools",
  "suspended",
]);

function refuse(field: string, message: string): AgentShareTermsRefusal {
  return { ok: false, code: "invalid_settings", message, field };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function unknownKey(raw: Record<string, unknown>, allowed: ReadonlySet<string>): string | undefined {
  return Object.keys(raw).find((key) => !allowed.has(key));
}

function readOrigins(value: unknown): string[] | null {
  return Array.isArray(value) && value.every((entry): entry is string => typeof entry === "string") ? value : null;
}

/** A limit is a whole number or null (no limit); the validator checks its range. */
function readLimit(value: unknown): number | null | undefined {
  return typeof value === "number" || value === null ? value : undefined;
}

/** A public link's opening terms, or the field that is wrong. Absent terms are the defaults. */
export function normalizeAgentShareTerms(raw: unknown): { ok: true; terms: AgentShareTerms } | AgentShareTermsRefusal {
  if (raw === undefined || raw === null) {
    return { ok: true, terms: {} };
  }
  if (!isRecord(raw)) {
    return refuse("terms", "the terms are an object of named settings");
  }
  const stray = unknownKey(raw, TERM_KEYS);
  if (stray) {
    return refuse(stray, "is not a term a public link takes");
  }
  const terms: AgentShareTerms = {};
  for (const key of TERM_LIMITS) {
    if (raw[key] === undefined) {
      continue;
    }
    const limit = readLimit(raw[key]);
    if (limit === undefined) {
      return refuse(key, "must be a whole number, or null for no limit");
    }
    terms[key] = limit;
  }
  if (raw.originAllowlist !== undefined) {
    const origins = readOrigins(raw.originAllowlist);
    if (!origins) {
      return refuse("originAllowlist", "must be a list of origins");
    }
    terms.originAllowlist = origins;
  }
  if (raw.visitorNotice !== undefined) {
    if (typeof raw.visitorNotice !== "string") {
      return refuse("visitorNotice", "must be text");
    }
    terms.visitorNotice = raw.visitorNotice;
  }
  const checked = a2aOpenCapsFromProposal(terms);
  if (!checked.ok) {
    return refuse(checked.rejection.field, checked.rejection.detail);
  }
  return {
    ok: true,
    terms: {
      ...terms,
      ...(checked.patch.originAllowlist ? { originAllowlist: checked.patch.originAllowlist } : {}),
      ...(typeof checked.patch.visitorNotice === "string" ? { visitorNotice: checked.patch.visitorNotice } : {}),
    },
  };
}

/** A change to a live public link, or the field that is wrong. An empty change is refused. */
export function normalizeAgentShareUpdate(
  raw: unknown,
): { ok: true; update: AgentShareUpdate } | AgentShareTermsRefusal {
  if (!isRecord(raw)) {
    return refuse("agent", "the change is an object of named settings");
  }
  const stray = unknownKey(raw, UPDATE_KEYS);
  if (stray) {
    return refuse(stray, "is not a setting of a public link");
  }
  if (Object.keys(raw).length === 0) {
    return refuse("agent", "names nothing to change");
  }
  const patch: A2aOpenSettingsPatch = {};
  const capWrites = patch as Record<string, number | null>;
  for (const key of A2A_OPEN_CAP_KEYS) {
    if (raw[key] === undefined) {
      continue;
    }
    const limit = readLimit(raw[key]);
    if (limit === undefined) {
      return refuse(key, "must be a whole number");
    }
    capWrites[key] = limit;
  }
  if (raw.originAllowlist !== undefined) {
    const origins = readOrigins(raw.originAllowlist);
    if (!origins) {
      return refuse("originAllowlist", "must be a list of origins");
    }
    patch.originAllowlist = origins;
  }
  if (raw.visitorNotice !== undefined) {
    if (raw.visitorNotice !== null && typeof raw.visitorNotice !== "string") {
      return refuse("visitorNotice", "must be text, or null to clear it");
    }
    patch.visitorNotice = raw.visitorNotice;
  }
  if (raw.restoreWithheldTools !== undefined) {
    if (typeof raw.restoreWithheldTools !== "boolean") {
      return refuse("restoreWithheldTools", "must be true or false");
    }
    patch.restoreWithheldTools = raw.restoreWithheldTools;
  }
  if (raw.suspended !== undefined && typeof raw.suspended !== "boolean") {
    return refuse("suspended", "must be true or false");
  }
  const checked = validateA2aOpenSettings(patch);
  if (!checked.ok) {
    return refuse(checked.rejection.field, checked.rejection.detail);
  }
  return {
    ok: true,
    update: { ...checked.patch, ...(typeof raw.suspended === "boolean" ? { suspended: raw.suspended } : {}) },
  };
}

/** The settings half of an update, without the suspend switch: what the link store writes. */
export function agentShareSettingsPatch(update: AgentShareUpdate): A2aOpenSettingsPatch | null {
  const { suspended: _suspended, ...settings } = update;
  return Object.keys(settings).length > 0 ? settings : null;
}

/** The caps an update names, for the classifier. */
export function agentShareUpdateCaps(update: AgentShareUpdate): Array<[keyof A2aOpenCaps, number | null]> {
  return A2A_OPEN_CAP_KEYS.flatMap((key) => {
    const value = update[key];
    return value === undefined ? [] : [[key, value] as [keyof A2aOpenCaps, number | null]];
  });
}
