/**
 * `app.json`, an Arc app's manifest: read and checked here and nowhere else. A manifest that fails gives every
 * problem at once, each as `/<field>: <why>`, so the agent writing it fixes them in one pass.
 *
 * Checked by hand, as bundled recipes are (`ui-cards/recipes/index.ts`), because the answer is a list of readable
 * problems with a nearest-key hint rather than a schema error. Unknown keys are refused: agents write these files,
 * and a typo like `method` must not pass silently. A newer field ships in the same deploy as the parser that reads it.
 */

import { ICONS } from "../canon/a2ui-chat-catalogue.mjs";
import { boundedLevenshteinDistance } from "../utils/bounded-levenshtein.js";
import { appMethodNames, isAppMethod } from "./app-methods.js";
import { APP_PLACES, type AppManifest, type AppPlace } from "./types.js";

/** The same slug as a recipe name (`RECIPE_NAME_PATTERN`): it is a folder name and a URL segment. */
export const APP_NAME_PATTERN = /^[a-z][a-z0-9-]{0,39}$/;
export const APP_TITLE_MAX_CHARS = 80;
/** One line, as a recipe's (`RECIPE_LINE_MAX_CHARS`). */
export const APP_DESCRIPTION_MAX_CHARS = 280;
export const APP_VERSION_MAX_CHARS = 32;
export const APP_MANIFEST_FILE = "app.json";
export const APP_ENTRY_FILE = "index.html";
/** The most bytes of an `app.json` the registry reads. */
export const APP_MANIFEST_MAX_BYTES = 16 * 1024;

const KEYS = ["name", "title", "description", "places", "methods", "version", "icon"] as const;
const REQUIRED = ["name", "title", "description", "places", "methods"] as const;

export type AppManifestParse = { ok: true; manifest: AppManifest } | { ok: false; problems: string[] };

export function isAppName(value: unknown): value is string {
  return typeof value === "string" && APP_NAME_PATTERN.test(value);
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

const oneLine = (value: unknown, max: number): value is string =>
  typeof value === "string" && value.trim().length > 0 && !/[\r\n]/.test(value) && value.length <= max;

/** The candidate nearest to `value` (case and separators aside, at most two edits), for a refusal's hint. */
export function nearestOf(value: string, candidates: readonly string[]): string | undefined {
  const fold = (text: string) => text.toLowerCase().replace(/[^a-z0-9]/g, "");
  const folded = fold(value);
  if (!folded) {
    return undefined;
  }
  let best: { name: string; distance: number } | undefined;
  for (const candidate of candidates) {
    const distance = boundedLevenshteinDistance(folded, fold(candidate), folded.length >= 5 ? 2 : 1);
    if (distance !== null && (!best || distance < best.distance)) {
      best = { name: candidate, distance };
    }
  }
  return best?.name;
}

const hint = (value: string, candidates: readonly string[]): string => {
  const near = nearestOf(value, candidates);
  return near ? ` (did you mean "${near}"?)` : "";
};

function placesProblems(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0) {
    return [`/places: must be a non-empty list drawn from ${APP_PLACES.join(", ")}`];
  }
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const place of value) {
    if (typeof place !== "string" || !(APP_PLACES as readonly string[]).includes(place)) {
      problems.push(`/places: ${JSON.stringify(place)} is not one of ${APP_PLACES.join(", ")}`);
    } else if (seen.has(place)) {
      problems.push(`/places: "${place}" is listed twice`);
    }
    seen.add(String(place));
  }
  return problems;
}

function methodsProblems(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return ["/methods: must be a list (empty for an app that only shows things)"];
  }
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const method of value) {
    if (!isAppMethod(method)) {
      const text = typeof method === "string" ? method : JSON.stringify(method);
      problems.push(
        `/methods: "${text}" is not a method an app may call${typeof method === "string" ? hint(method, appMethodNames()) : ""}; the list is ${appMethodNames().join(", ")}`,
      );
    } else if (seen.has(method)) {
      problems.push(`/methods: "${method}" is listed twice`);
    }
    seen.add(String(method));
  }
  return problems;
}

function fieldProblems(raw: Record<string, unknown>, folderName: string): string[] {
  const problems: string[] = [];
  if (!isAppName(raw.name)) {
    problems.push(`/name: must match ${APP_NAME_PATTERN.source}`);
  } else if (raw.name !== folderName) {
    problems.push(`/name: "${raw.name}" must equal its folder's name "${folderName}"`);
  }
  if (!oneLine(raw.title, APP_TITLE_MAX_CHARS)) {
    problems.push(`/title: must be one line of at most ${APP_TITLE_MAX_CHARS} characters`);
  }
  if (!oneLine(raw.description, APP_DESCRIPTION_MAX_CHARS)) {
    problems.push(`/description: must be one line of at most ${APP_DESCRIPTION_MAX_CHARS} characters`);
  }
  problems.push(...placesProblems(raw.places), ...methodsProblems(raw.methods));
  if (raw.version !== undefined && !oneLine(raw.version, APP_VERSION_MAX_CHARS)) {
    problems.push(`/version: must be one line of at most ${APP_VERSION_MAX_CHARS} characters`);
  }
  if (raw.icon !== undefined && (typeof raw.icon !== "string" || !ICONS.includes(raw.icon))) {
    const text = typeof raw.icon === "string" ? raw.icon : JSON.stringify(raw.icon);
    problems.push(
      `/icon: "${text}" is not an icon name${typeof raw.icon === "string" ? hint(raw.icon, ICONS) : ""}; it names one of the chat catalogue's icons, never a file`,
    );
  }
  return problems;
}

/** Checks a parsed `app.json` against its folder's name. */
export function parseAppManifest(raw: unknown, folderName: string): AppManifestParse {
  if (!isPlainObject(raw)) {
    return { ok: false, problems: ["/: app.json must hold one JSON object"] };
  }
  const problems: string[] = [];
  for (const key of Object.keys(raw)) {
    if (!(KEYS as readonly string[]).includes(key)) {
      problems.push(`/${key}: is not a manifest field${hint(key, KEYS)}; the fields are ${KEYS.join(", ")}`);
    }
  }
  for (const key of REQUIRED) {
    if (raw[key] === undefined) {
      problems.push(`/${key}: is required`);
    }
  }
  const missing = new Set(REQUIRED.filter((key) => raw[key] === undefined).map((key) => `/${key}:`));
  problems.push(...fieldProblems(raw, folderName).filter((problem) => !missing.has(problem.split(" ")[0] ?? "")));
  if (problems.length > 0) {
    return { ok: false, problems };
  }
  const manifest: AppManifest = {
    name: raw.name as string,
    title: (raw.title as string).trim(),
    description: (raw.description as string).trim(),
    places: [...(raw.places as AppPlace[])],
    methods: [...(raw.methods as string[])],
    ...(raw.version !== undefined ? { version: raw.version as string } : {}),
    ...(raw.icon !== undefined ? { icon: raw.icon as string } : {}),
  };
  return { ok: true, manifest };
}

/** Parses an `app.json`'s text; a file that is not JSON is one problem, not an exception. */
export function parseAppManifestText(text: string, folderName: string): AppManifestParse {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, problems: ["/: app.json is not valid JSON"] };
  }
  return parseAppManifest(raw, folderName);
}
