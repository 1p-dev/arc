/**
 * The sign-up welcome: what the person who set this instance up told the
 * platform while it was being built, put on the operator's card so every agent
 * knows who it works with from the first chat.
 *
 * WHERE IT COMES FROM. A hosted instance on a free trial is built the moment
 * its owner signs up, and while it comes up the dashboard asks them a few light
 * questions: what to call them, what they want a hand with, and who it is for
 * (1p-platform, `GET /api/sidecar/sign-up-welcome`, read with the instance
 * credential). The answers often land after this process has booted, so the
 * gateway asks a few times (`startSignUpWelcome`), and the onboarding kick-off
 * asks once more right before the first greeting (`syncSignUpWelcome`).
 *
 * WHAT IT WRITES, ONCE. The name goes on the card only while the card still has
 * the placeholder; the rest becomes one section of the notes for agents,
 * `SIGN_UP_WELCOME_SECTION`, added only when the notes do not have it. Both go
 * through the card's own writers, so the UI and the prompt's
 * `About the operator` see them at once. After one application a marker in the
 * state directory stops it for good: from then on the card is the operator's,
 * and what they or their agents change there is never overwritten.
 *
 * SILENT WITHOUT A CONTROL PLANE. A self-hosted install has no platform
 * credential, so nothing starts and nothing is logged. A platform from before
 * the welcome answers 404: the poller stops for this process and tries again on
 * the next boot, when the platform may know it.
 */

import fs from "node:fs";
import path from "node:path";
import { appendToNotes } from "../agents/tools/operator-notes.js";
import { resolveStateDir } from "../canon/config-path.js";
import { readOperatorCardNotes, updateContact } from "../flowdown/runtime/contacts.js";
import {
  ensureOperatorCard,
  operatorCardName,
  operatorNameFromText,
  setOperatorName,
} from "../flowdown/runtime/operator-card.js";
import { writeJsonAtomic } from "../infra/json-files.js";
import { runPeriodicTask } from "../infra/periodic-tasks.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import {
  createPlayerOneAdminClientFromEnv,
  PlayerOneAdminApiError,
  type PlayerOneAdminClient,
  type SignUpWelcomeResponse,
} from "./player-one-admin/client.js";

import { hasSignUpWelcomeSection, SIGN_UP_WELCOME_SECTION } from "./sign-up-welcome-section.js";

export { SIGN_UP_WELCOME_SECTION };
/** Soon after boot: the owner is often answering while the instance comes up. */
export const SIGN_UP_WELCOME_FIRST_DELAY_MS = 5_000;
export const SIGN_UP_WELCOME_INTERVAL_MS = 30_000;
/** The welcome is only shown at sign-up: an owner who has not answered by then never will. */
export const SIGN_UP_WELCOME_WINDOW_MS = 2 * 60 * 60_000;
/** How long the kick-off waits for the platform before greeting without the answers. */
export const SIGN_UP_WELCOME_KICKOFF_TIMEOUT_MS = 3_000;

const INTERESTS: Record<string, string> = {
  coding: "coding",
  writing: "writing",
  research: "research",
  business: "running a business",
  automation: "automating work",
  support: "customer support",
  data: "data and reports",
};

/** The one choice that is not something to help with. */
const JUST_EXPLORING = "exploring";

const TEAM_SIZES: Record<string, string> = {
  solo: "on their own",
  small: "with a small team (2 to 10 people)",
  medium: "in a company (11 to 50 people)",
  large: "in a large organization (more than 50 people)",
};

/** "a, b and c". */
function spokenList(items: string[]): string {
  return items.length <= 1 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

/**
 * The notes section's body, or undefined when the answers say nothing beyond a
 * name. Plain sentences an agent reads as context, with the one instruction
 * that keeps it honest: these are first answers, not a profile.
 */
export function signUpWelcomeNotes(welcome: SignUpWelcomeResponse): string | undefined {
  const lines: string[] = [];
  const interests = welcome.interests.map((id) => INTERESTS[id]).filter((label): label is string => Boolean(label));
  if (interests.length > 0) {
    lines.push(`- Wants a hand with ${spokenList(interests)}.`);
  }
  if (welcome.interests.includes(JUST_EXPLORING)) {
    lines.push(interests.length > 0 ? "- Is also just exploring for now." : "- Is just exploring for now.");
  }
  const team = welcome.teamSize ? TEAM_SIZES[welcome.teamSize] : undefined;
  if (team) {
    const teamName = welcome.teamName?.trim();
    lines.push(`- Uses Player One ${team}${teamName ? `, called ${teamName}` : ""}.`);
  }
  if (lines.length === 0) {
    return undefined;
  }
  lines.push(
    "",
    "They picked these from a short list while this instance was being built. Use them to suggest where to start, and ask before assuming more.",
  );
  return lines.join("\n");
}

/** The operator's card as this module needs it; the store's by default, a fake in tests. */
export type SignUpWelcomeCard = {
  read(): { name?: string; notes: string; revision: string };
  setName(name: string): void;
  writeNotes(notes: string, revision: string): void;
};

const storeCard: SignUpWelcomeCard = {
  read() {
    const card = ensureOperatorCard();
    const stored = readOperatorCardNotes(card.id);
    return {
      name: operatorCardName(card),
      notes: stored?.agentNotes ?? "",
      revision: stored?.agentNotesRevision ?? "",
    };
  },
  setName(name) {
    setOperatorName(name);
  },
  writeNotes(notes, revision) {
    updateContact(ensureOperatorCard().id, { agentNotes: notes, agentNotesRevision: revision });
  },
};

/**
 * Put the answers on the card: the name while the card has none, and the
 * section while the notes have none. Answers what it wrote.
 */
export function applySignUpWelcome(
  welcome: SignUpWelcomeResponse,
  card: SignUpWelcomeCard = storeCard,
): { named: boolean; noted: boolean } {
  const current = card.read();
  let named = false;
  const name = welcome.callMe ? operatorNameFromText(welcome.callMe) : undefined;
  if (name && !current.name) {
    card.setName(name);
    named = true;
  }
  let noted = false;
  const body = signUpWelcomeNotes(welcome);
  if (body && !hasSignUpWelcomeSection(current.notes)) {
    // Read again: setting the name does not touch the notes, but the revision
    // must be the one the write is checked against.
    const fresh = card.read();
    card.writeNotes(appendToNotes(fresh.notes, `## ${SIGN_UP_WELCOME_SECTION}\n\n${body}`), fresh.revision);
    noted = true;
  }
  return { named, noted };
}

// ---------------------------------------------------------------------------
// Once per instance.
// ---------------------------------------------------------------------------

type Marker = { appliedAt?: string; answeredAt?: string; gaveUpAt?: string };

export function signUpWelcomeMarkerPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(resolveStateDir(env), "platform", "sign-up-welcome.json");
}

function markerExists(markerPath: string): boolean {
  try {
    return fs.existsSync(markerPath);
  } catch {
    return false;
  }
}

export type SignUpWelcomeOutcome = "applied" | "done" | "waiting" | "unsupported" | "unconfigured";

export type SignUpWelcomeLogger = { info: (message: string) => void; warn: (message: string) => void };

export type SignUpWelcomeDeps = {
  client?: PlayerOneAdminClient;
  env?: NodeJS.ProcessEnv;
  card?: SignUpWelcomeCard;
  markerPath?: string;
  logger?: SignUpWelcomeLogger;
  timeoutMs?: number;
};

type SyncState = { inFlight: Promise<SignUpWelcomeOutcome> | null; timer: ReturnType<typeof setTimeout> | null };

const syncState = resolveGlobalSingleton<SyncState>(Symbol.for("player-one.signUpWelcome"), () => ({
  inFlight: null,
  timer: null,
}));

async function syncOnce(deps: SignUpWelcomeDeps): Promise<SignUpWelcomeOutcome> {
  const env = deps.env ?? process.env;
  const client = deps.client ?? createPlayerOneAdminClientFromEnv(env);
  if (!client) {
    return "unconfigured";
  }
  const markerPath = deps.markerPath ?? signUpWelcomeMarkerPath(env);
  if (markerExists(markerPath)) {
    return "done";
  }
  let welcome: SignUpWelcomeResponse | null;
  try {
    welcome = await client.getSignUpWelcome({ timeoutMs: deps.timeoutMs });
  } catch (error) {
    if (error instanceof PlayerOneAdminApiError && error.status === 404) {
      return "unsupported";
    }
    throw error;
  }
  if (!welcome) {
    return "waiting";
  }
  const { named, noted } = applySignUpWelcome(welcome, deps.card ?? storeCard);
  await writeJsonAtomic(markerPath, {
    appliedAt: new Date().toISOString(),
    answeredAt: welcome.answeredAt,
  } satisfies Marker);
  deps.logger?.info(
    `sign-up welcome applied to the operator card (${[named && "name", noted && "notes"].filter(Boolean).join(" and ") || "nothing new"})`,
  );
  return "applied";
}

/**
 * Ask the platform once and apply what it gives. Concurrent callers (the
 * poller and the kick-off) share one request. Throws what the request throws,
 * a 404 aside.
 */
export function syncSignUpWelcome(deps: SignUpWelcomeDeps = {}): Promise<SignUpWelcomeOutcome> {
  if (!syncState.inFlight) {
    syncState.inFlight = syncOnce(deps).finally(() => {
      syncState.inFlight = null;
    });
  }
  return syncState.inFlight;
}

/**
 * For the onboarding kick-off: one quick ask, so the first greeting already
 * knows the operator. Never throws and never holds the kick-off longer than
 * `SIGN_UP_WELCOME_KICKOFF_TIMEOUT_MS`.
 */
export async function syncSignUpWelcomeBeforeKickoff(deps: SignUpWelcomeDeps = {}): Promise<void> {
  try {
    await syncSignUpWelcome({ timeoutMs: SIGN_UP_WELCOME_KICKOFF_TIMEOUT_MS, ...deps });
  } catch {
    // The poller keeps asking; the greeting goes ahead without the answers.
  }
}

/**
 * Start asking after boot. Returns the stop function, or null when there is
 * nothing to ask (self-hosted, or already applied on an earlier boot).
 */
export function startSignUpWelcome(
  deps: SignUpWelcomeDeps & { logger: SignUpWelcomeLogger; now?: () => number },
): (() => void) | null {
  const env = deps.env ?? process.env;
  const client = deps.client ?? createPlayerOneAdminClientFromEnv(env);
  const markerPath = deps.markerPath ?? signUpWelcomeMarkerPath(env);
  if (!client || markerExists(markerPath)) {
    return null;
  }
  const now = deps.now ?? Date.now;
  const startedAt = now();
  let stopped = false;
  let warned = false;

  const schedule = (delayMs: number) => {
    if (stopped) {
      return;
    }
    syncState.timer = setTimeout(() => {
      syncState.timer = null;
      void runPeriodicTask(
        "sign-up-welcome",
        async () => {
          try {
            const outcome = await syncSignUpWelcome({ ...deps, client, markerPath });
            if (outcome === "waiting") {
              if (now() - startedAt >= SIGN_UP_WELCOME_WINDOW_MS) {
                await writeJsonAtomic(markerPath, { gaveUpAt: new Date(now()).toISOString() } satisfies Marker);
                return;
              }
              schedule(SIGN_UP_WELCOME_INTERVAL_MS);
            }
          } catch (error) {
            if (!warned) {
              warned = true;
              deps.logger.warn(
                `sign-up welcome: could not ask the platform yet: ${error instanceof Error ? error.message : String(error)}`,
              );
            }
            schedule(SIGN_UP_WELCOME_INTERVAL_MS);
          }
        },
        () => schedule(SIGN_UP_WELCOME_INTERVAL_MS),
      );
    }, delayMs);
    syncState.timer.unref?.();
  };

  schedule(SIGN_UP_WELCOME_FIRST_DELAY_MS);
  return () => {
    stopped = true;
    if (syncState.timer) {
      clearTimeout(syncState.timer);
      syncState.timer = null;
    }
  };
}

export function resetSignUpWelcomeForTests(): void {
  if (syncState.timer) {
    clearTimeout(syncState.timer);
  }
  syncState.timer = null;
  syncState.inFlight = null;
}
