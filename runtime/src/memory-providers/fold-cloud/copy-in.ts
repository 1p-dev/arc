/**
 * Copying files into a fold space (section 07, "Migrating a space to Fold"),
 * by Fold's own rules for a Player One memory space (fold-enterprise
 * skills/migrate-to-fold): Fold's three folders sit at the space's root, the
 * notes of the curated folders go to `inbox/` for Fold's sleep to file, and
 * everything else to `reference/` with its folders and names. The guidance
 * files become the new space's own: READ.md and SUMMARY.md its overview,
 * WRITE.md its saving guide, the README its title and purpose. What Fold has
 * no place for (RECALL.md, NOTES.md, `system/`, a curator's bookkeeping) is
 * listed as left. Copying is all this does: indexing, filing and sleep
 * afterwards are Fold's (decision 13).
 */

import { createFoldSpacesClient, encodeFoldSpacesPath, FoldSpacesError } from "../../knowledge/fold-spaces/client.js";
import type { CopyFile, CopyInPart } from "../types.js";
import { foldControl, spacePath } from "./control.js";

/** Folders whose notes Engram curates: they go through Fold's inbox, since only Fold's sleep writes `managed/`. */
const CURATED = new Set(["inbox", "concepts", "events", "unclassified", "engram"]);
/** Names a note may not take: Fold's guidance files. */
const RESERVED = new Set(["overview", "saving", "purpose", "sleep", "dreams"]);
const LEFT_AT_ROOT: Readonly<Record<string, string>> = {
  "README.md": "its title and purpose make the new space's PURPOSE.md",
  "RECALL.md": "Fold has no recall tiers; its search ranks by age",
  "NOTES.md": "Fold's sleep keeps its own notes; carry its filing strategy into SLEEP.md by hand",
};

/** How long listing a space's files may take: every file, with no paging. */
const PRESENT_TIMEOUT_MS = 60_000;

/** Fold's refusals of one file, which the copy lists and goes on past, each as a sentence the operator reads. */
const FILE_REFUSALS: Readonly<Record<string, string>> = {
  "unsupported-type": "Fold does not take a file of this type.",
  "too-large": "The file is larger than Fold takes.",
  "line-too-long": "A line in the file is longer than Fold takes.",
  "holds-credential": "Fold found what looks like a credential in the file and did not keep it.",
  "name-taken": "Another file in the space already has this name.",
  "bad-request": "Fold could not take the file as it was sent.",
};

/** The most of Fold's own detail a refusal carries after its sentence. */
const DETAIL_MAX = 200;

/** Why a file was refused, in a sentence, with the detail after it when there is one (Fold's own, said to be
 *  Fold's); null for an error that stops the copy. */
export function fileRefusalSentence(error: unknown): string | null {
  if (!(error instanceof FoldSpacesError)) {
    return null;
  }
  const sentence = FILE_REFUSALS[error.code];
  if (!sentence) {
    return null;
  }
  const detail = error.detail
    .trim()
    .replace(/\s+/gu, " ")
    .slice(0, DETAIL_MAX)
    .replace(/[.\s]+$/u, "");
  if (!detail) {
    return sentence;
  }
  // A refusal the client made itself (a path that is no path) is not put in Fold's mouth.
  return error.foldAnswered ? `${sentence} Fold said: ${detail}.` : `${sentence.slice(0, -1)}: ${detail}.`;
}

function isMarkdown(name: string): boolean {
  return name.toLowerCase().endsWith(".md");
}

/** Where every file goes, the guidance a new space starts with, and what stays behind. */
export function planFoldCopy(files: readonly CopyFile[]): ReturnType<CopyInPart["plan"]> {
  const writes: CopyFile[] = [];
  const left: Array<{ path: string; why: string }> = [];
  const noteNames = new Set<string>();
  let summary = "";
  let read = "";
  let saving: string | undefined;
  for (const file of files) {
    const rel = file.path.replace(/^memory\//u, "");
    const segments = rel.split("/");
    const name = segments.at(-1) ?? rel;
    if (segments.length === 1) {
      if (rel === "SUMMARY.md") {
        summary = file.text.trim();
      } else if (rel === "READ.md") {
        read = file.text.trim();
      } else if (rel === "WRITE.md") {
        saving = file.text
          .split("\n")
          .filter((line) => !line.includes("new engram space, not slept yet"))
          .join("\n")
          .trim();
      } else if (LEFT_AT_ROOT[rel]) {
        left.push({ path: file.path, why: LEFT_AT_ROOT[rel] });
      } else {
        writes.push({ path: `reference/${rel}`, text: file.text });
      }
      continue;
    }
    if (segments[0] === "system" || name === ".organized.json") {
      left.push({ path: file.path, why: "Fold keeps a space's access and settings outside it" });
      continue;
    }
    if (CURATED.has(segments[0] ?? "") && isMarkdown(name)) {
      // A note's name is unique among the space's notes and never a guidance file's: on a clash it takes its folders' names in front.
      const taken = (candidate: string) =>
        noteNames.has(candidate.slice(0, -3).toLowerCase()) || RESERVED.has(candidate.slice(0, -3).toLowerCase());
      let unique = taken(name) ? `${segments.slice(0, -1).join("-")}-${name}` : name;
      for (let n = 2; taken(unique); n++) {
        unique = `${segments.slice(0, -1).join("-")}-${name.slice(0, -3)}-${n}.md`;
      }
      noteNames.add(unique.slice(0, -3).toLowerCase());
      writes.push({ path: `inbox/${unique}`, text: file.text });
      continue;
    }
    writes.push({ path: `reference/${rel}`, text: file.text });
  }
  const overview = [summary, read].filter(Boolean).join("\n\n");
  return { writes, guidance: { ...(overview ? { overview } : {}), ...(saving ? { saving } : {}) }, left };
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

export const foldCloudCopyIn: CopyInPart = {
  plan: planFoldCopy,

  async make(account, space) {
    // In the operator's own organisation: the one a space listed through its Owners is in.
    const listed = await account.key((token) =>
      createFoldSpacesClient({ queryUrl: account.url, token: async () => token }).listSpaces(),
    );
    const own = listed.find((entry) => entry.via === "owner" && entry.organizationId)?.organizationId;
    const made = record(
      await foldControl(account).call("POST", "/v1/spaces", {
        ...(own ? { organization: own } : {}),
        title: space.title,
        purpose: space.purpose,
        ...(space.overview ? { overview: space.overview } : {}),
        ...(space.saving ? { saving: space.saving } : {}),
      }),
    );
    if (typeof made.id !== "string" || !made.id) {
      throw new Error("Fold made the space but did not say its id");
    }
    return made.id;
  },

  async present(account, space) {
    const body = record(
      await account.key(async (token) => {
        const response = await fetch(`${account.url.replace(/\/+$/u, "")}${spacePath(space)}/files`, {
          headers: { authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(PRESENT_TIMEOUT_MS),
        });
        if (!response.ok) {
          throw new FoldSpacesError({ status: response.status, code: "internal", detail: "listing the space's files" });
        }
        return response.json();
      }),
    );
    const present = new Map<string, string>();
    for (const entry of Array.isArray(body.files) ? body.files.map(record) : []) {
      if (typeof entry.path === "string" && typeof entry.hash === "string") {
        present.set(entry.path, entry.hash);
      }
    }
    return present;
  },

  async write(account, space, file) {
    try {
      // Refuses `.` and `..` segments, which a URL would collapse into another route: that file is refused, not the copy.
      const encoded = encodeFoldSpacesPath(file.path);
      await foldControl(account).call("PUT", `${spacePath(space)}/files/${encoded}`, { text: file.text });
      return { written: true };
    } catch (error) {
      // A file Fold will not take is listed with Fold's reason as a sentence, and the copy goes on.
      const refused = fileRefusalSentence(error);
      if (refused) {
        return { refused };
      }
      throw error;
    }
  },
};
