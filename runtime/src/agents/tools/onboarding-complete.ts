/**
 * Tool: onboarding_complete
 *
 * The single "finish onboarding" tool for the calling agent. In one atomic
 * step (with rollback on any failure) it:
 *   1. records completion -- writes `setupCompletedAt` into the workspace's
 *      `.1p/workspace-state.json` (the marker the runtime + UI read to
 *      decide onboarding is done and to stop re-seeding the bootstrap doc),
 *   2. removes the bootstrap doc the agent was following -- `BOOTSTRAP.md`
 *      (main first-run) and/or `ONBOARDING.md` (an older support agent's),
 *   3. fills the operator's contact card from what the first-run chat learned
 *      (`operator`: their name, language, time zone and notes for agents), and
 *   4. (optionally) sets the agent's display identity (name/emoji) via the same
 *      validated config-write path `site_admin` uses -- the displayed name/emoji
 *      come from config, so this is what actually renames the agent in the UI.
 *
 * THE CARD, NOT A FILE. What a new operator tells the first-run chat about
 * themselves used to be written to `USER.md`; the operator card replaced it
 * (operator ruling, 2026-09-23), and the card's language is what their voice
 * notes are transcribed in (#752). So the facts go through the card's own
 * store write (`updateContact`, the same checks the Contacts page and
 * `operator_notes` meet), never a workspace file.
 *
 * FILL, NEVER OVERWRITE. Only a card field that is still empty is written: the
 * placeholder name, no language, no time zone, no notes. A field the card
 * already has is kept and reported, so an instance whose card is already
 * filled (restored, migrated or set by hand) keeps it.
 *
 * THE NAME IS USUALLY THERE ALREADY. The first-run chat puts the operator's
 * name on the card the moment they give it (`operator_notes` `set_name`), so
 * the app shows it at once rather than when the site opens; here it is kept,
 * and filled only when that write never happened.
 *
 * THE LANGUAGE IS REQUIRED to finish the first-run chat (`BOOTSTRAP.md`): the
 * chat is held in some language, and a card without one leaves every short
 * voice note to the transcriber's guess. Refused as `language_required`
 * before anything changes when neither the card nor `operator` has one.
 *
 * A wrong language code or time zone is refused with the expected form and the
 * nearest valid values before anything changes (`infra/speech-language.ts`,
 * `infra/iana-time-zone.ts`), so the agent can correct it and call again.
 *
 * THE GUIDE IS PINNED HERE, not by a call the agent has to remember. Removing
 * BOOTSTRAP.md takes `first-run-setup` out of the prompt from the next turn, so
 * a turn that stopped after this save and before a pin of its own would leave
 * the welcome with neither skill. The pin goes on first and comes off again
 * with the rest on a failure. A pin that cannot be written does not hold up the
 * save, which is what gets the operator off the setup screen: it is reported as
 * `guidePinned: false` for the agent to load the guide itself.
 *
 * NEVER A SANDBOXED AGENT. A jailed agent does not have this tool (operator
 * ruling, 2026-10-20): every turn it has is a stranger's, so a stranger would
 * be the one naming it and finishing its setup. Its owner names it and sets it
 * up from the operator side. The floor, the ceiling and every turn's allow
 * list leave the tool out, and the handler refuses a jailed caller before it
 * reads or writes anything. In a chat another instance started, `operator` is
 * refused, as `operator_notes` is.
 *
 * On success it returns the caller's session identifiers so the agent can form
 * the chat URL (via the `web-ui-pages` skill) and navigate the operator into the
 * full app. On any failure it rolls back every change it made and returns a
 * reason, so the agent never ends up half-finished (marker set but doc still
 * present, identity changed but completion not recorded, etc.) -- which would
 * loop or strand onboarding.
 */

import * as fs from "fs/promises";
import * as path from "path";
import { resolveA2aHostedTurn } from "../../a2a/conversation/hosted-turn.js";
import {
  resolvePlayerOneWorkspacesDir as getWorkspacesDir,
  playerOneWorkspaceStatePath as workspaceStatePath,
} from "../../canon/paths.js";
import { curatedCatalogueRevision } from "../../catalog/curated-models.js";
import {
  OPERATOR_AGENT_NOTES_MAX_BYTES,
  readOperatorCardNotes,
  type UpdateContactInput,
  updateContact,
} from "../../flowdown/runtime/contacts.js";
import { ensureOperatorCard, operatorCardName, operatorNameFromText } from "../../flowdown/runtime/operator-card.js";
import { checkIanaTimeZone } from "../../infra/iana-time-zone.js";
import { readOperatorLanguageHint } from "../../infra/operator-language.js";
import { readOperatorTimeZoneHint } from "../../infra/operator-time-zone.js";
import { checkSpeechLanguage } from "../../infra/speech-language.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { FIRST_RUN_GUIDE_SKILL } from "../../platform/onboarding-constants.js";
import { isOnlySignUpWelcomeNotes } from "../../platform/sign-up-welcome-section.js";
import { DEFAULT_AGENT_ID } from "../../routing/session-key.js";
import { loadSkill, unloadSkill } from "../../sessions/session-skill-state.js";
import { INITIAL_STARTER_CHATS_PREF, STARTER_CHATS_PREFS_KEY } from "../../ui-prefs/starter-chats.js";
import { updateUiPref, updateUiPrefs } from "../../ui-prefs/store.js";
import { isAgentJailed } from "../policy/local-resource-principal.js";
import { isOnFreeTrialOnly } from "../providers/player-one-plan-news.js";
import { WORKSPACE_BOOTSTRAP_FILENAME, removeWorkspaceBootstrapFile } from "../workspace-bootstrap-file.js";
import { appendToNotes } from "./operator-notes.js";
import { updateAgentFieldsSafely } from "./site-admin.js";

const log = createSubsystemLogger("agents/onboarding-complete");

const WORKSPACE_STATE_VERSION = 1;
const BOOTSTRAP_FILENAME = WORKSPACE_BOOTSTRAP_FILENAME;
const ONBOARDING_FILENAME = "ONBOARDING.md";
const MODEL_NEWS_SEEN_REVISION_PREFS_KEY = "modelNews.seenRevision";

function jsonText(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
}

/** The file's bytes, not its text: a rollback puts back exactly what was there, in any encoding. */
async function readFileOrNull(filePath: string): Promise<Buffer | null> {
  try {
    return await fs.readFile(filePath);
  } catch (err: any) {
    if (err?.code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

/** Atomic write via temp + rename so a crash can't leave a half-written file. */
async function atomicWrite(filePath: string, content: string | Buffer): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now().toString(36)}`;
  await fs.writeFile(tmp, content, "utf-8");
  await fs.rename(tmp, filePath);
}

/** Merge `setupCompletedAt` into the existing state, preserving other fields. */
function buildState(prior: string | null, nowIso: string): string {
  let parsed: Record<string, unknown> = {};
  if (prior) {
    try {
      const p = JSON.parse(prior);
      if (p && typeof p === "object") {
        parsed = p as Record<string, unknown>;
      }
    } catch {
      /* unparseable -- start fresh, we still preserve nothing we can't read */
    }
  }
  const next = {
    ...parsed,
    version: typeof parsed.version === "number" ? parsed.version : WORKSPACE_STATE_VERSION,
    setupCompletedAt: nowIso,
  };
  return `${JSON.stringify(next, null, 2)}\n`;
}

/** Trailing segment of an `agent:<id>:...:<uuid>` session key. */
function sessionIdFromKey(sessionKey: string): string | null {
  const parts = sessionKey.split(":");
  const last = parts[parts.length - 1]?.trim();
  return last ? last : null;
}

// ---------------------------------------------------------------------------
// The operator's card.
// ---------------------------------------------------------------------------

/** What the first-run chat learned about the operator, checked. */
export type OnboardingOperatorFacts = {
  name?: string;
  language?: string;
  timezone?: string;
  notes?: string;
};

/** A refusal, returned as the tool's `{ ok: false, ... }` before anything changes. */
type Refusal = { ok: false; reason: string; message: string } & Record<string, unknown>;

function refusal(reason: string, message: string, details: Record<string, unknown> = {}): Refusal {
  return { ok: false, reason, message, ...details };
}

/** A string field of `operator`: absent or blank is "not given"; any other type is refused. */
function optionalText(value: unknown, field: string): { ok: true; text?: string } | Refusal {
  if (value === undefined || value === null) {
    return { ok: true };
  }
  if (typeof value !== "string") {
    return refusal("invalid_operator", `operator.${field} must be a string.`);
  }
  return value.trim() ? { ok: true, text: value } : { ok: true };
}

/**
 * Check `operator` before anything changes. The language and the time zone
 * take the same rules as every other write to the card, so a code or a zone
 * the card would refuse is refused here, with its suggestions, instead of
 * after the marker and the docs have moved.
 */
export function checkOnboardingOperator(value: unknown): { ok: true; facts: OnboardingOperatorFacts | null } | Refusal {
  if (value === undefined || value === null) {
    return { ok: true, facts: null };
  }
  if (typeof value !== "object" || Array.isArray(value)) {
    return refusal("invalid_operator", "operator must be an object: { name, language, timezone, notes }.");
  }
  const input = value as Record<string, unknown>;
  const facts: OnboardingOperatorFacts = {};

  const name = optionalText(input.name, "name");
  if (!name.ok) {
    return name;
  }
  const operatorName = name.text ? operatorNameFromText(name.text) : undefined;
  if (operatorName) {
    facts.name = operatorName;
  }

  const language = optionalText(input.language, "language");
  if (!language.ok) {
    return language;
  }
  if (language.text !== undefined) {
    const check = checkSpeechLanguage(language.text);
    if (!check.ok) {
      return refusal(check.code, check.message, { expected: check.expected, suggestions: check.suggestions });
    }
    facts.language = check.language;
  }

  const timezone = optionalText(input.timezone, "timezone");
  if (!timezone.ok) {
    return timezone;
  }
  if (timezone.text !== undefined) {
    const hint = readOperatorTimeZoneHint();
    const check = checkIanaTimeZone(timezone.text, hint ? { hint } : {});
    if (!check.ok) {
      return refusal(check.code, check.message, { expected: check.expected, suggestions: check.suggestions });
    }
    facts.timezone = check.timeZone;
  }

  const notes = optionalText(input.notes, "notes");
  if (!notes.ok) {
    return notes;
  }
  if (notes.text !== undefined) {
    const bytes = Buffer.byteLength(notes.text, "utf8");
    if (bytes > OPERATOR_AGENT_NOTES_MAX_BYTES) {
      return refusal(
        "notes_too_long",
        `operator.notes is ${bytes} bytes; the most the card's notes may hold is ${OPERATOR_AGENT_NOTES_MAX_BYTES}. Shorten them and try again.`,
        { bytes, maxBytes: OPERATOR_AGENT_NOTES_MAX_BYTES },
      );
    }
    facts.notes = notes.text;
  }
  return { ok: true, facts };
}

/** The card fields this call may fill, as reported back to the agent. */
type CardField = "name" | "language" | "timezone" | "notes";

/** What to write to the card, and how to take it back. */
export type OperatorCardFill = {
  cardId: string;
  /** Only the fields the card does not have yet. Empty when there is nothing to write. */
  patch: UpdateContactInput;
  /** The values the filled fields had before, for a rollback. */
  undo: UpdateContactInput;
  /** Fields written. */
  set: CardField[];
  /** Fields given but kept, because the card already had one. */
  kept: CardField[];
  /** The card's language once the fill is applied, or undefined when it will have none. */
  language?: string;
};

/**
 * Read the card and plan the fill: each given fact lands only where the card
 * is still empty. Creates the card if there is none (`ensureOperatorCard`),
 * which is the store's own "at least one" rule.
 */
export function planOperatorCardFill(facts: OnboardingOperatorFacts | null): OperatorCardFill {
  const card = ensureOperatorCard();
  const patch: UpdateContactInput = {};
  const undo: UpdateContactInput = {};
  const set: CardField[] = [];
  const kept: CardField[] = [];
  if (facts?.name) {
    if (operatorCardName(card) === undefined) {
      patch.displayName = facts.name;
      undo.displayName = card.displayName;
      set.push("name");
    } else {
      kept.push("name");
    }
  }
  if (facts?.language) {
    if (card.language) {
      kept.push("language");
    } else {
      patch.language = facts.language;
      undo.language = null;
      set.push("language");
    }
  }
  if (facts?.timezone) {
    if (card.timezone) {
      kept.push("timezone");
    } else {
      patch.timezone = facts.timezone;
      undo.timezone = null;
      set.push("timezone");
    }
  }
  if (facts?.notes) {
    const stored = readOperatorCardNotes(card.id);
    // Notes holding only what the sign-up told us (`platform/sign-up-welcome.ts`)
    // were written by nobody here yet: the first chat's notes go first, the
    // sign-up section stays after them.
    const signUpOnly = stored?.agentNotes ? isOnlySignUpWelcomeNotes(stored.agentNotes) : false;
    if (stored?.agentNotes && !signUpOnly) {
      kept.push("notes");
    } else {
      patch.agentNotes = signUpOnly && stored?.agentNotes ? appendToNotes(facts.notes, stored.agentNotes) : facts.notes;
      // Refused as a conflict if an agent writes the notes before this lands.
      patch.agentNotesRevision = stored?.agentNotesRevision;
      undo.agentNotes = stored?.agentNotes ?? null;
      set.push("notes");
    }
  }
  const language = card.language ?? patch.language ?? undefined;
  return { cardId: card.id, patch, undo, set, kept, ...(language ? { language } : {}) };
}

/** Pin the guide to the chat that is finishing setup: `added` is what a rollback takes off again. */
async function pinFirstRunGuide(
  agentId: string,
  sessionKey: string | undefined,
): Promise<"added" | "present" | "failed"> {
  try {
    const loaded = await loadSkill(agentId, sessionKey ?? "", FIRST_RUN_GUIDE_SKILL);
    if (loaded !== "no-entry") {
      return loaded;
    }
    log.warn("the first-run guide was not pinned: the chat has no stored record", {
      evt: "first-run-guide-not-pinned",
    });
  } catch (err) {
    log.warn("the first-run guide was not pinned", {
      evt: "first-run-guide-not-pinned",
      error: err instanceof Error ? err.message : String(err),
    });
  }
  return "failed";
}

export function createOnboardingCompleteTool(agentId: string, sessionKey?: string, workspaceDir?: string) {
  return {
    name: "onboarding_complete",
    label: "Complete Onboarding",
    description:
      "Finish onboarding for yourself in one atomic step: records completion (so the app knows setup is done and won't show onboarding again), removes the bootstrap doc you were following (BOOTSTRAP.md / ONBOARDING.md), sets your display identity if you pass name/emoji, pins first-run-guide to a first-run chat (guidePinned in the answer), and at the end of the first-run BOOTSTRAP.md chat fills the operator's contact card from `operator` (their name, the language you speak together, their confirmed time zone and the notes for agents). Only card fields that are still empty are written; one the card already has is kept and reported under operatorCard.kept. Finishing BOOTSTRAP.md needs the operator's language: refused as language_required when neither the card nor operator.language has one. A language code or time zone the card would refuse is refused with suggestions before anything changes: correct it and call again. On success returns your session key and id so you can form the chat URL with the web-ui-pages skill; on any other failure it rolls back every change and returns a reason. Call this once, after you've saved everything.",
    parameters: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "Display name to set for yourself (optional -- omit to keep the current name).",
        },
        emoji: {
          type: "string",
          description: "Emoji to show next to your name (optional).",
        },
        operator: {
          type: "object",
          description:
            "First-run BOOTSTRAP.md only: what you learned about the operator, for their contact card, which every agent here is given. Written only where the card is still empty.",
          properties: {
            name: { type: "string", description: "Their name, as their card should show it." },
            language: {
              type: "string",
              description:
                "The two-letter ISO 639-1 code, in lower case, of the language you and the operator speak together (en for any English, it, mt, de). Not a name (English) or a regional tag (en-GB). Their voice notes are transcribed in it.",
            },
            timezone: {
              type: "string",
              description:
                "Their time zone as a canonical IANA name such as Europe/Paris, once they have confirmed it. Omit it when you do not know.",
            },
            notes: {
              type: "string",
              description:
                "Markdown notes about them for every agent: how to address them, pronouns if mentioned, anything lasting they volunteered, and how they want you to communicate (language variety, technical fluency, tone, reply length, check first or get on with it).",
            },
          },
        },
      },
    } as const,
    async execute(_id: string, params: Record<string, unknown> = {}) {
      if (!agentId) {
        return jsonText({ ok: false, reason: "no_agent_id" });
      }
      if (isAgentJailed(agentId, { sessionKey })) {
        return jsonText(
          refusal(
            "access_denied",
            "onboarding_complete is not available to a sandboxed agent. Its owner names it and sets it up; nothing was changed.",
          ),
        );
      }

      const name = typeof params.name === "string" ? params.name.trim() : "";
      const emoji = typeof params.emoji === "string" ? params.emoji.trim() : "";
      const identityUpdates: Record<string, any> = {};
      if (name) {
        // The rename lands on the agent's contact card (`updateAgentFieldsSafely`).
        identityUpdates.name = name;
      }
      if (emoji) {
        identityUpdates["identity.emoji"] = emoji;
      }

      const operatorInput = checkOnboardingOperator(params.operator);
      if (!operatorInput.ok) {
        return jsonText(operatorInput);
      }
      const operatorFacts = operatorInput.facts;

      const dir = workspaceDir || path.join(getWorkspacesDir(), agentId);
      const stateFile = workspaceStatePath(dir);
      const bootstrapFile = path.join(dir, BOOTSTRAP_FILENAME);
      const onboardingFile = path.join(dir, ONBOARDING_FILENAME);

      // Snapshot everything we may touch, so we can roll back on any failure.
      let priorState: Buffer | null;
      let priorBootstrap: Buffer | null;
      let priorOnboarding: Buffer | null;
      try {
        priorState = await readFileOrNull(stateFile);
        priorBootstrap = await readFileOrNull(bootstrapFile);
        priorOnboarding = await readFileOrNull(onboardingFile);
      } catch (err: any) {
        return jsonText({ ok: false, reason: `snapshot_failed: ${err?.message ?? err}` });
      }

      // The operator's card: read and planned before anything changes. Only a
      // turn the operator is driving may write it (the `operator_notes` rule):
      // a chat somebody on another instance started is talking to somebody
      // else. (A sandboxed agent was refused above.) Asked only when the card
      // is in play, so an agent finishing its own ONBOARDING.md touches
      // nothing here.
      const cardInPlay = operatorFacts !== null || priorBootstrap !== null;
      const withheld = cardInPlay && Boolean(sessionKey && resolveA2aHostedTurn(sessionKey));
      if (operatorFacts && withheld) {
        return jsonText(
          refusal(
            "access_denied",
            "The operator's card is not written from a chat somebody on another instance started. Call onboarding_complete without operator.",
          ),
        );
      }
      // The first-run chat (BOOTSTRAP.md) must leave the card with a language.
      const finishingFirstRun = priorBootstrap !== null && !withheld;
      let cardFill: OperatorCardFill | null = null;
      if (operatorFacts || finishingFirstRun) {
        try {
          cardFill = planOperatorCardFill(operatorFacts);
        } catch (err) {
          return jsonText({
            ok: false,
            reason: `operator_card_unavailable: ${err instanceof Error ? err.message : String(err)}`,
          });
        }
        if (finishingFirstRun && !cardFill.language) {
          const languageHint = readOperatorLanguageHint();
          return jsonText(
            refusal(
              "language_required",
              "Finishing onboarding records the operator's language on their card, and neither the card nor operator.language has one. Call again with operator.language: the two-letter ISO 639-1 code of the language you and the operator speak together (en for any English). Do not ask them for it: when they have only given a name, use their browser's language, or the one you greeted them in.",
              languageHint ? { languageHint } : {},
            ),
          );
        }
      }

      // LIFO stack of undo actions for whatever we successfully applied.
      const undo: Array<() => Promise<void>> = [];
      try {
        // Pin the guide before the playbook goes, so no saved setup is without
        // the skill that carries the welcome on.
        const guidePin = finishingFirstRun ? await pinFirstRunGuide(agentId, sessionKey) : null;
        if (guidePin === "added" && sessionKey) {
          undo.push(async () => {
            await unloadSkill(agentId, sessionKey, FIRST_RUN_GUIDE_SKILL);
          });
        }

        // Seed modelNews.seenRevision at the catalog revision in hand before
        // setupCompletedAt lands on disk, so a fresh main install never lets a
        // racing onboarding.status check open past model news over the first
        // chat. Already-running installs never finish BOOTSTRAP.md again, so a
        // missing mark there stays untouched.
        if (finishingFirstRun && agentId === DEFAULT_AGENT_ID) {
          const currentRevision = curatedCatalogueRevision();
          const seeded = updateUiPrefs((prefs) =>
            prefs[MODEL_NEWS_SEEN_REVISION_PREFS_KEY] === undefined
              ? { [MODEL_NEWS_SEEN_REVISION_PREFS_KEY]: currentRevision }
              : {},
          );
          if (Object.hasOwn(seeded, MODEL_NEWS_SEEN_REVISION_PREFS_KEY)) {
            undo.push(async () => {
              updateUiPrefs(() => ({ [MODEL_NEWS_SEEN_REVISION_PREFS_KEY]: null }));
            });
          }
        }

        // 1. Record completion (the critical marker).
        await atomicWrite(stateFile, buildState(priorState?.toString("utf8") ?? null, new Date().toISOString()));
        undo.push(async () => {
          if (priorState === null) {
            await fs.unlink(stateFile).catch(() => {});
          } else {
            await atomicWrite(stateFile, priorState);
          }
        });

        // 2. Remove the bootstrap doc(s) the agent was following.
        const deleted: string[] = [];
        const removedBootstrap = await removeWorkspaceBootstrapFile(dir, priorBootstrap);
        if (removedBootstrap.removed) {
          if (removedBootstrap.undo) {
            undo.push(removedBootstrap.undo);
          }
          deleted.push(BOOTSTRAP_FILENAME);
        }
        if (priorOnboarding !== null) {
          await fs.unlink(onboardingFile);
          undo.push(async () => {
            await fs.writeFile(onboardingFile, priorOnboarding);
          });
          deleted.push(ONBOARDING_FILENAME);
        }

        // 3. Fill the operator's card: one store write, checked by the store
        //    like any other (a refusal throws before anything is stored), and
        //    taken back field by field if the identity write below fails.
        if (cardFill && cardFill.set.length > 0) {
          const fill = cardFill;
          updateContact(fill.cardId, fill.patch);
          undo.push(async () => {
            updateContact(fill.cardId, fill.undo);
          });
        }

        // 3b. Enable sidebar starter chats on a fresh main install only.
        //     Already-running installs never finish BOOTSTRAP.md again, so the
        //     key stays absent there. Rolled back if the identity write fails.
        if (finishingFirstRun && agentId === DEFAULT_AGENT_ID) {
          let priorStarterChats: unknown = undefined;
          updateUiPref(STARTER_CHATS_PREFS_KEY, (current) => {
            priorStarterChats = current;
            return current === undefined ? { ...INITIAL_STARTER_CHATS_PREF, used: [] } : current;
          });
          if (priorStarterChats === undefined) {
            undo.push(async () => {
              updateUiPref(STARTER_CHATS_PREFS_KEY, () => null);
            });
          }
        }

        // 4. Apply display identity LAST -- it's the only cross-store write
        //    to 1p.json and the hardest to undo, so a failure here rolls
        //    back the changes above and reports, leaving nothing applied.
        let identityChanged: string[] = [];
        if (Object.keys(identityUpdates).length > 0) {
          const res = await updateAgentFieldsSafely(agentId, identityUpdates);
          identityChanged = res.changed;
        }

        const sessionId = sessionKey ? sessionIdFromKey(sessionKey) : null;
        return jsonText({
          ok: true,
          agentId,
          sessionKey: sessionKey ?? null,
          sessionId,
          deleted,
          identityChanged,
          ...(guidePin ? { guidePinned: guidePin !== "failed" } : {}),
          ...(finishingFirstRun ? { freeTrial: isOnFreeTrialOnly() } : {}),
          ...(operatorFacts && cardFill ? { operatorCard: { set: cardFill.set, kept: cardFill.kept } } : {}),
        });
      } catch (err: any) {
        // Roll back in reverse order; swallow rollback errors but surface the
        // original failure so the agent knows nothing was left half-applied.
        for (const step of undo.toReversed()) {
          try {
            await step();
          } catch {
            /* best-effort rollback */
          }
        }
        return jsonText({ ok: false, reason: `finalize_failed: ${err?.message ?? err}` });
      }
    },
  };
}
