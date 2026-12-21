/**
 * `app.json`, an Arc app's manifest: read and checked here and nowhere else. A manifest that fails gives every
 * problem at once, each as `/<field>: <why>`, so the agent writing it fixes them in one pass.
 *
 * Checked by hand, as bundled recipes are (`ui-cards/recipes/index.ts`), because the answer is a list of readable
 * problems with a nearest-key hint rather than a schema error. Unknown keys are refused: agents write these files,
 * and a typo like `place` must not pass silently. A newer field ships in the same deploy as the parser that reads it.
 *
 * There is no `methods` field: an app reaches the gateway as the person who opens it, through its own credential, with
 * no list of methods (decision 1 of 21 Nov 2026). A manifest that still names one is told so, once, by name.
 */

import { ICONS } from "../canon/a2ui-chat-catalogue.mjs";
import { boundedLevenshteinDistance } from "../utils/bounded-levenshtein.js";
import {
  APP_PAGE_ID_PATTERN,
  APP_PAGE_ITEMS_MAX,
  APP_PAGE_TITLE_MAX_CHARS,
  APP_PLACES,
  type AppManifest,
  type AppManifestView,
  type AppPlace,
} from "./types.js";

/** The same slug as a recipe name (`RECIPE_NAME_PATTERN`): it is a folder name and a URL segment. */
export const APP_NAME_PATTERN = /^[a-z][a-z0-9-]{0,39}$/;
export const APP_TITLE_MAX_CHARS = 80;
/** One line, as a recipe's (`RECIPE_LINE_MAX_CHARS`). */
export const APP_DESCRIPTION_MAX_CHARS = 280;
export const APP_VERSION_MAX_CHARS = 32;
export const APP_MANIFEST_VIEWS_MAX = APP_PAGE_ITEMS_MAX;
export const APP_MANIFEST_VIEW_TITLE_MAX_CHARS = APP_PAGE_TITLE_MAX_CHARS;
export const APP_MANIFEST_FILE = "app.json";
export const APP_ENTRY_FILE = "index.html";
/** The most bytes of an `app.json` the registry reads. */
export const APP_MANIFEST_MAX_BYTES = 16 * 1024;

const KEYS = ["name", "title", "description", "places", "version", "icon", "views"] as const;
const REQUIRED = ["name", "title", "description", "places"] as const;
const VIEW_KEYS = ["id", "title"] as const;
/** Fields an earlier draft of the manifest had, each with why it went, so an agent's old app.json says what to do. */
const RETIRED_KEYS: Readonly<Record<string, string>> = {
  methods: "an app reaches every method the person who opens it can, through its own credential; remove this field",
};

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

function viewsProblems(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return ["/views: must be a list of { id, title } entries"];
  }
  const problems: string[] = [];
  if (value.length > APP_MANIFEST_VIEWS_MAX) {
    problems.push(`/views: at most ${APP_MANIFEST_VIEWS_MAX} views are allowed`);
  }
  const seen = new Set<string>();
  for (let i = 0; i < value.length; i += 1) {
    const entry = value[i];
    if (!isPlainObject(entry)) {
      problems.push(`/views/${i}: must be an object with id and title`);
      continue;
    }
    for (const key of Object.keys(entry)) {
      if (!(VIEW_KEYS as readonly string[]).includes(key)) {
        problems.push(
          `/views/${i}/${key}: is not a view field${hint(key, VIEW_KEYS)}; the fields are ${VIEW_KEYS.join(", ")}`,
        );
      }
    }
    if (entry.id === undefined) {
      problems.push(`/views/${i}/id: is required`);
    } else if (typeof entry.id !== "string" || !APP_PAGE_ID_PATTERN.test(entry.id)) {
      problems.push(`/views/${i}/id: must match ${APP_PAGE_ID_PATTERN.source}`);
    } else if (seen.has(entry.id)) {
      problems.push(`/views/${i}/id: "${entry.id}" is listed twice`);
    } else {
      seen.add(entry.id);
    }
    if (entry.title === undefined) {
      problems.push(`/views/${i}/title: is required`);
    } else if (!oneLine(entry.title, APP_MANIFEST_VIEW_TITLE_MAX_CHARS)) {
      problems.push(`/views/${i}/title: must be one line of at most ${APP_MANIFEST_VIEW_TITLE_MAX_CHARS} characters`);
    }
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
  problems.push(...placesProblems(raw.places));
  if (raw.version !== undefined && !oneLine(raw.version, APP_VERSION_MAX_CHARS)) {
    problems.push(`/version: must be one line of at most ${APP_VERSION_MAX_CHARS} characters`);
  }
  const icon = raw.icon;
  if (icon !== undefined && (typeof icon !== "string" || !ICONS.includes(icon))) {
    const text = typeof icon === "string" ? icon : JSON.stringify(icon);
    problems.push(
      `/icon: "${text}" is not an icon name${typeof icon === "string" ? hint(icon, ICONS) : ""}; it names one of the chat catalogue's icons, never a file`,
    );
  }
  if (raw.views !== undefined) {
    problems.push(...viewsProblems(raw.views));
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
    const retired = Object.hasOwn(RETIRED_KEYS, key) ? RETIRED_KEYS[key] : undefined;
    if (retired) {
      problems.push(`/${key}: is no longer a manifest field: ${retired}`);
    } else if (!(KEYS as readonly string[]).includes(key)) {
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
    ...(raw.version !== undefined ? { version: raw.version as string } : {}),
    ...(raw.icon !== undefined ? { icon: raw.icon as string } : {}),
    ...(raw.views !== undefined
      ? {
          views: (raw.views as AppManifestView[]).map((view) => ({
            id: view.id,
            title: view.title.trim(),
          })),
        }
      : {}),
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
