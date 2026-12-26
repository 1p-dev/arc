import {
  OWN_SIGN_IN_CODE,
  refusedOverOwnSignIn,
  type EligibleHarnessesResponse,
} from "@/components/chat/model-picker/useEligibleHarnesses";
import { signInHomeOf } from "@/components/settings/machine-sign-in/sign-in-helpers";
import type { HarnessCoderOverviewRow } from "@/gateway/harnessManager";
import { acpHarnessDisplayName } from "@/lib/acp-harness";
import { localizeInstantsInText } from "@/lib/modelAvailability";
import { DEFAULT_PROJECT_ID } from "@/monitors/projects";

/** Whether a new chat with one coder would start on its own harness, as the runtime answers it. */
export type CoderStart = {
  /** `depends-on-model`: only the quota of the coder's own model is held, which another model may not share. */
  state: "starts" | "refused" | "unknown" | "depends-on-project" | "depends-on-model";
  /** The runtime's own sentence for a refusal, or what couldn't be checked. */
  reason?: string;
  code?: string;
  /** What holds for a new chat for which nobody picks a harness, when a rule or a profile sends it elsewhere. */
  plain?: Pick<CoderStart, "state" | "reason">;
};

/** Answers by `coderStartKey`; one that isn't there yet is still being checked. */
export type CoderStarts = ReadonlyMap<string, CoderStart>;

/** `place` is the computer and sign-in the answer is about: an answer about another one is no answer (`useCoderStarts`). */
export type CoderStartAsk = { key: string; place: string; agentId: string; harnessId: string; projectId?: string };

const UNCHECKED = "Arc couldn't check this coder's own sign-in, so a new chat may still be refused.";
const PROJECTS_UNREAD =
  "Arc couldn't read which projects this coder is in, so a new chat may be refused, or start on another harness, which the sign-in shown here doesn't pay for.";
const LOOK_ON_ACCOUNTS = "See its sign-in on Accounts.";

export function coderStartKey(agentId: string, projectId?: string): string {
  return `${agentId}\n${projectId ?? ""}`;
}

/** Whether the page asks about this coder: one on a computer's own sign-in, unless that computer is offline anyway. */
export function asksAboutStart(coder: HarnessCoderOverviewRow): boolean {
  return coder.transportMode === "machine-signed-in" && coder.machineOnline;
}

/** The coders a project has; one linked to no project works in the Default Project, as a start reads it. */
export function codersInProject(
  coders: readonly HarnessCoderOverviewRow[],
  projectId: string,
): HarnessCoderOverviewRow[] {
  return coders.filter((coder) =>
    coder.projects.length === 0
      ? projectId === DEFAULT_PROJECT_ID
      : coder.projects.some((project) => project.id === projectId),
  );
}

/**
 * The projects to ask a coder's start in: the one picked, else each of its own. None stands for another, not even with
 * the same pools: a routing rule can be for one project alone.
 */
function projectsToAsk(coder: HarnessCoderOverviewRow, picked: string | undefined): Array<string | undefined> {
  if (picked) return [picked];
  if (coder.projects.length === 0) return [undefined];
  return coder.projects.map((project) => project.id);
}

/** Every question the Coders page has for the runtime, with a project picked or without. */
export function coderStartAsks(
  coders: readonly HarnessCoderOverviewRow[],
  picked: string | undefined,
): CoderStartAsk[] {
  const shown = picked ? codersInProject(coders, picked) : coders;
  return shown.filter(asksAboutStart).flatMap((coder) =>
    projectsToAsk(coder, picked).map((projectId) => ({
      key: coderStartKey(coder.agentId, projectId),
      place: JSON.stringify([coder.machine, coder.machineSignIn ? signInHomeOf(coder.machineSignIn) : undefined]),
      agentId: coder.agentId,
      harnessId: coder.harnessId,
      ...(projectId ? { projectId } : {}),
    })),
  );
}

/** A new chat for which nobody picks a harness, when a routing rule or the coder's profile sends it elsewhere. */
function plainStartOf(start: NonNullable<EligibleHarnessesResponse["start"]>, own: CoderStart): CoderStart["plain"] {
  if ("unread" in start) {
    return { state: "unknown", reason: "Arc couldn't work out where its new chats start. Press Refresh to try again." };
  }
  if ("refused" in start) {
    // With the coder's own harness picked under Run on the rule doesn't count, so that start may still work.
    return own.state === "refused"
      ? { state: "refused", reason: start.refused }
      : { state: "unknown", reason: `${start.refused} With its own harness picked under Run on, one may still start.` };
  }
  // Such a chat is refused on the coder's usual chat key, and starts once Arc is picked for it.
  if (start.harness === "arc") {
    return {
      state: "unknown",
      reason: "A routing rule or profile sends its new chats to Arc, not to its own sign-in. Pick Arc under Run on to start one.",
    };
  }
  // The row's "Pays with" still shows the coder's own sign-in, which no other harness can run on. It says the sign-in and
  // not the account: the same account can also be in Arc through a router, and pay from there.
  const name = acpHarnessDisplayName(start.harness);
  return {
    state: "starts",
    reason: `A routing rule or profile starts its new chats on ${name}, so the sign-in shown here doesn't pay for them.`,
  };
}

/** The answer with the times in its sentences as the reader's own. */
export function withLocalTimes(answer: EligibleHarnessesResponse): EligibleHarnessesResponse {
  const { start } = answer;
  return {
    ...answer,
    ...(start && "refused" in start ? { start: { refused: localizeInstantsInText(start.refused) } } : {}),
    harnesses: answer.harnesses.map((row) => ({
      ...row,
      ...(row.reason ? { reason: localizeInstantsInText(row.reason) } : {}),
      ...(row.warning ? { warning: localizeInstantsInText(row.warning) } : {}),
    })),
  };
}

/** One answer read for the coder. */
export function readCoderStart(sent: EligibleHarnessesResponse, harnessId: string): CoderStart {
  const answer = withLocalTimes(sent);
  const own = readOwnStart(answer, harnessId);
  return answer.start ? { ...own, plain: plainStartOf(answer.start, own) } : own;
}

/** The answer for the coder's own harness. Anything short of a passed check is not "starts". */
function readOwnStart(answer: EligibleHarnessesResponse, harnessId: string): CoderStart {
  const row = answer.harnesses.find((entry) => entry.harness === harnessId);
  if (!row) return { state: "unknown", reason: `${UNCHECKED} ${LOOK_ON_ACCOUNTS}` };
  if (!row.eligible && row.code === OWN_SIGN_IN_CODE.held) {
    const reason = [row.reason?.trim(), "A chat on another model may still start."].filter(Boolean).join(" ");
    return { state: "depends-on-model", reason, code: row.code };
  }
  if (!row.eligible) {
    return { state: "refused", reason: row.reason?.trim() || "Arc gave no reason.", ...(row.code ? { code: row.code } : {}) };
  }
  if (row.code === OWN_SIGN_IN_CODE.checked) return { state: "starts" };
  return { state: "unknown", reason: row.warning ?? `${UNCHECKED} ${LOOK_ON_ACCOUNTS}` };
}

export function failedCoderStart(error: string): CoderStart {
  const said = /[.!?]$/.test(error) ? error : `${error}.`;
  return { state: "unknown", reason: `Couldn't check whether a new chat can start. ${said} Press Refresh to try again.` };
}

/**
 * What the row says while the coder's projects can't be read. Its `projects` is empty then without meaning it has none,
 * so the question went out with no project and was answered for the Default Project. That answer's pool and routing rule
 * say nothing about the coder's own projects. Its sign-in is the same in all of them, but what is known of it doesn't
 * settle the status either: a rule for one project can start its new chats on another harness, and then the sign-in that
 * "Pays with" shows doesn't pay for them.
 */
function startWithProjectsUnread(start: CoderStart): CoderStart {
  const ofItsSignIn = start.state === "unknown" || refusedOverOwnSignIn({ eligible: false, code: start.code });
  return { state: "unknown", reason: ofItsSignIn ? `${start.reason} ${PROJECTS_UNREAD}` : PROJECTS_UNREAD };
}

/** What a coder's own row says; undefined while an answer it needs is still to come. */
export function coderRowStart(
  coder: HarnessCoderOverviewRow,
  picked: string | undefined,
  starts: CoderStarts,
  projectsUnreadable = false,
): CoderStart | undefined {
  if (projectsUnreadable) {
    const start = starts.get(coderStartKey(coder.agentId));
    return start && startWithProjectsUnread(start);
  }
  const answers = projectsToAsk(coder, picked).map((projectId): CoderStart | undefined => {
    const start = starts.get(coderStartKey(coder.agentId, projectId));
    return start?.plain ?? start;
  });
  if (answers.some((answer) => !answer)) return undefined;
  const open = answers.find((answer) => answer.state === "unknown");
  if (open) return open;
  const stopped =
    answers.find((answer) => answer.state === "refused") ?? answers.find((answer) => answer.state === "depends-on-model");
  if (!stopped) {
    // Where a rule sends its chats is said only when that holds in every project.
    return answers.every((answer) => answer.reason === answers[0].reason) ? answers[0] : { state: "starts" };
  }
  return answers.every((answer) => answer.state === stopped.state)
    ? stopped
    : { state: "depends-on-project", reason: stopped.reason };
}
