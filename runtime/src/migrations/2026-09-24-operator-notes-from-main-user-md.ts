/**
 * Copy MAIN's USER.md into the operator card's notes for agents, once
 * (operator ruling, 2026-09-23: USER.md is retired, and the card's notes are
 * what every non-sandboxed agent is given about the operator).
 *
 * VERBATIM, AND NOTHING PARSED. The file is the main agent's own record of the
 * operator, written in its own words over time; the migration moves the text
 * as it is, and leaves sorting it to the agents (the one-time platform-update
 * note `version-updates/2026/0.3.257.md` merges what other agents knew, with
 * the operator's yes). Only MAIN's copy is taken here.
 *
 * ONLY INTO EMPTY NOTES. A card that already has notes (the operator wrote
 * some, or an earlier pass landed) is left alone, and an untouched template (a
 * copy of one the platform shipped, byte for byte apart from line endings and
 * surrounding blank lines) is not the operator's notes, so it is not copied.
 * Notes past the cap are refused by the store as on every other write path;
 * the migration then leaves them for the platform-update note and says so once.
 *
 * WHY THIS RUNNER. It is the one mechanism that runs identically on every
 * install: in the runtime process at startup, so on the container images and
 * on bare metal alike, with its marker in `player_one_meta`. The file read is
 * asynchronous, so it is `prepare`'s; `run` makes the one write. The file
 * itself stays where it is (the platform-update note moves it to a dated
 * backup once every agent's copy has been merged).
 */

import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { resolveDefaultAgentWorkspaceDirSync } from "../agents/registry/agent-workspace.js";
import {
  getPrimaryContact,
  MAIN_LIST_ID,
  OperatorCardFieldRefusal,
  readOperatorCardNotes,
  updateContact,
} from "../flowdown/runtime/contacts.js";
import { ensureOperatorCard } from "../flowdown/runtime/operator-card.js";
import type { PlayerOneMigration, PlayerOneMigrationContext } from "./types.js";

export const OPERATOR_NOTES_FROM_MAIN_USER_MD_ID = "2026-09-24-operator-notes-from-main-user-md";

/**
 * The USER.md templates the platform shipped, as sha256 of their text with
 * line endings normalised and surrounding whitespace trimmed. The texts live in
 * `assets/version-updates/2026/0.3.257/user-md-templates/`; the test beside
 * this file pins these digests to them.
 */
export const SHIPPED_USER_MD_TEMPLATE_DIGESTS: ReadonlySet<string> = new Set([
  "3892d9c279f4b5320659ac5ba9ee3136015cd18c0d05976543c6b1c01141f25b", // main
  "97f0ce8c1b0cfad2194a93fb9ba948f411851bcb874ea5b2519c2a005a30e9bb", // worker
  "d314faff6fbe5450e46709ed1ef0a6f12860be61d643d80dd9ad6d0596147e3d", // coordinator
  "58d185049507ffd8cd65c937162338070da1d6b3e851e33fa6a3011fe2c042a7", // runtime default
]);

export function userMdTemplateDigest(text: string): string {
  return createHash("sha256").update(text.replace(/\r\n/g, "\n").trim()).digest("hex");
}

/** What `prepare` read: MAIN's USER.md, or null when there is none. */
export type OperatorNotesFromMainPrepared = { text: string | null };

function readPrepared(context: PlayerOneMigrationContext): OperatorNotesFromMainPrepared | undefined {
  const value = context.prepared as OperatorNotesFromMainPrepared | undefined;
  return value && typeof value === "object" && (typeof value.text === "string" || value.text === null)
    ? value
    : undefined;
}

/** The text worth copying, or null for none, a blank file, or an untouched template. */
function copyableText(prepared: OperatorNotesFromMainPrepared): string | null {
  const text = prepared.text;
  if (text === null || !text.trim() || SHIPPED_USER_MD_TEMPLATE_DIGESTS.has(userMdTemplateDigest(text))) {
    return null;
  }
  return text;
}

export function createOperatorNotesFromMainUserMdMigration(
  deps: { mainWorkspace?: () => string } = {},
): PlayerOneMigration {
  return {
    id: OPERATOR_NOTES_FROM_MAIN_USER_MD_ID,
    introducedIn: "0.3.257",
    kind: "boot-once",
    prepare: async (): Promise<OperatorNotesFromMainPrepared> => {
      const workspace = (deps.mainWorkspace ?? (() => resolveDefaultAgentWorkspaceDirSync()))();
      try {
        return { text: await fs.readFile(path.join(workspace, "USER.md"), "utf8") };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          return { text: null };
        }
        // Unreadable for another reason: no answer, so the next boot retries.
        throw error;
      }
    },
    run: (context) => {
      const prepared = readPrepared(context);
      if (!prepared) {
        throw new Error("not prepared: main's USER.md was not read on this boot");
      }
      const text = copyableText(prepared);
      if (text === null) {
        return;
      }
      const card = ensureOperatorCard();
      if (readOperatorCardNotes(card.id)?.agentNotes) {
        context.log.info(
          `${OPERATOR_NOTES_FROM_MAIN_USER_MD_ID}: the operator card already has notes for agents; main's USER.md is left for the platform update`,
        );
        return;
      }
      try {
        updateContact(card.id, { agentNotes: text });
      } catch (error) {
        if (error instanceof OperatorCardFieldRefusal) {
          context.log.warn(
            `${OPERATOR_NOTES_FROM_MAIN_USER_MD_ID}: main's USER.md was not copied (${error.code}); it is left for the platform update`,
          );
          return;
        }
        throw error;
      }
      context.log.info(
        `${OPERATOR_NOTES_FROM_MAIN_USER_MD_ID}: main's USER.md (${Buffer.byteLength(text, "utf8")} bytes) copied verbatim into the operator card's notes for agents; the file is kept`,
      );
    },
    verify: (context) => {
      const prepared = readPrepared(context);
      if (!prepared) {
        return false;
      }
      if (copyableText(prepared) === null) {
        return true;
      }
      const card = getPrimaryContact({ listId: MAIN_LIST_ID }, "operator");
      return Boolean(card && readOperatorCardNotes(card.id)?.agentNotes);
    },
  };
}

export const migration: PlayerOneMigration = createOperatorNotesFromMainUserMdMigration();
