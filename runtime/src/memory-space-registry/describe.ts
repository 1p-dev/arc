/**
 * What a memory space is called and what it holds, for everything that shows
 * one: `save_memory`, search, the MCP server and the pages (Frank,
 * 2026-11-20: descriptions decide where memories are filed, so every space has
 * a real one). Pure: the provider's words, the space's guide and the facts are
 * handed in, and nothing is read or written here.
 *
 * The fallback chain, first found wins:
 *   1. the provider's description (Fold's space `summary`, a Fold Community
 *      project's `description`);
 *   2. the opening of the space's own guide, read through its provider;
 *   3. a line built from what is known: title, kind, provider and, for a
 *      repository space, its repository.
 * The instance's own spaces keep their SUMMARY.md and purpose, as before.
 */

import { withoutControlOrInvisibleCharacters } from "../shared/text/control-characters.js";
import type { DescriptionSource } from "./store.js";

/** The most characters a description keeps: a sentence or two, enough to choose by. */
export const DESCRIPTION_MAX_CHARS = 300;

/** A repository a space indexes, as the repository kind records it. */
export type SpaceRepository = { owner: string; repo: string; branch?: string };

export type Described = { description: string; from: DescriptionSource };

/** The most characters a title keeps. */
export const TITLE_MAX_CHARS = 120;

/**
 * One line, clipped to `max` at a word where it can be. A provider's words are
 * another system's, shown to agents as this instance's: every character that
 * hides or reorders text goes first (`shared/text/control-characters.ts`).
 */
export function clipDescription(text: string, max = DESCRIPTION_MAX_CHARS): string {
  // Whitespace first, so a line break between two words stays a space.
  const line = withoutControlOrInvisibleCharacters(text.replace(/\s+/g, " ")).trim();
  if (line.length <= max) {
    return line;
  }
  const cut = line.slice(0, max - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > max / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

const FRONT_MATTER = /^﻿?---\r?\n[\s\S]*?\r?\n---\r?\n/;

/** A line that is markup rather than prose: a heading, a rule, a badge, a table, a fence, an HTML tag, a link list. */
function isMarkupLine(line: string): boolean {
  return (
    /^(#{1,6}\s|[-*_]{3,}\s*$|!\[|\||```|~~~|<[a-z!/])/i.test(line) || /^\s*[-*+]\s+\[[^\]]*\]\([^)]*\)\s*$/.test(line)
  );
}

/**
 * The opening of a guide: its first paragraph of prose, after any front matter,
 * headings, badges and fences, as one clipped line. Empty when it has none.
 */
export function guideOpening(text: string | null | undefined): string {
  if (!text) {
    return "";
  }
  const body = text.replace(FRONT_MATTER, "");
  const lines: string[] = [];
  let fenced = false;
  for (const raw of body.split(/\r?\n/)) {
    const line = raw.trim();
    if (/^(```|~~~)/.test(line)) {
      fenced = !fenced;
      continue;
    }
    if (fenced) {
      continue;
    }
    if (!line) {
      if (lines.length > 0) {
        break;
      }
      continue;
    }
    if (isMarkupLine(line)) {
      if (lines.length > 0) {
        break;
      }
      continue;
    }
    lines.push(line.replace(/^>\s?/, ""));
  }
  return clipDescription(lines.join(" "));
}

/** The kind of space as a reader names it, with its provider. */
export function kindLabel(facts: {
  kind: "instance" | "connected" | "repository";
  providerName: string;
  noun?: string;
  repository?: SpaceRepository;
}): string {
  if (facts.repository) {
    return `a repository space at ${facts.providerName}`;
  }
  if (facts.kind === "instance") {
    return "one of this instance's own memory spaces";
  }
  return `a ${facts.noun ?? "space"} at ${facts.providerName}`;
}

/** The line built from what is known, when neither the provider nor the guide says what a space holds. */
export function builtDescription(facts: {
  title: string;
  kind: "instance" | "connected" | "repository";
  providerName: string;
  noun?: string;
  repository?: SpaceRepository;
}): string {
  const where = facts.repository
    ? ` It indexes the repository ${facts.repository.owner}/${facts.repository.repo}${facts.repository.branch ? ` (branch ${facts.repository.branch})` : ""}.`
    : "";
  return clipDescription(`${facts.title}: ${kindLabel(facts)}.${where} It has no description of its own yet.`);
}

/** The fallback chain: the provider's words, then the guide's opening, then the built line. */
export function describeFrom(input: {
  providerDescription?: string | null;
  guide?: string | null;
  built: string;
}): Described {
  const provider = clipDescription(input.providerDescription ?? "");
  if (provider) {
    return { description: provider, from: "provider" };
  }
  const guide = guideOpening(input.guide);
  if (guide) {
    return { description: guide, from: "guide" };
  }
  return { description: clipDescription(input.built), from: "built" };
}

/**
 * The title to show: the provider's, or a local override, but never a raw id.
 * A title that is empty or is the space's own id reads as the kind of space
 * with its server instead.
 */
export function displayTitle(input: {
  title: string | null | undefined;
  spaceId: string;
  providerName: string;
  noun?: string;
  host?: string;
}): string {
  const title = clipDescription(input.title ?? "", TITLE_MAX_CHARS);
  if (title && title.toLowerCase() !== input.spaceId.toLowerCase()) {
    return title;
  }
  const noun = input.noun ?? "space";
  return `Untitled ${noun} at ${input.providerName}${input.host ? ` (${input.host})` : ""}`;
}

/**
 * Whether a space's description is its provider's words, or its guide's read
 * through the provider: another server's text. The instance's own spaces and
 * a line built here are this instance's. An unknown source reads as the
 * provider's, so a caller that does not say is quoted rather than trusted.
 */
export function isProviderDescription(space: { kind: string; descriptionFrom?: string }): boolean {
  return space.kind !== "instance" && space.descriptionFrom !== "built";
}

/**
 * A description where it sits beside instructions (`save_memory`'s answers,
 * the MCP `memory_spaces` list). A provider's is quoted and said to be its
 * provider's, so another server's text never reads as part of the steps
 * around it (the adversarial review of 2026-11-20: a Fold space's description
 * was the heading right above how to save). Any other is shown as it is; an
 * empty one is empty.
 */
export function descriptionBesideSteps(description: string, byProvider: boolean): string {
  if (!byProvider || !description) {
    return description;
  }
  return `Its provider describes it as: ${JSON.stringify(description)}`;
}
