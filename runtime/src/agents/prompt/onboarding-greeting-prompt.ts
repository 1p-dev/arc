/**
 * Slim system prompt for the fresh-install onboarding greeting turn only
 * (`agent:main:aa:onboarding`, `onboarding-kickoff`, while `onboarded === false`).
 *
 * Cuts the ~98.5 KB full `main` prompt down to host guard rules, the shipped
 * `first-run-greeting` skill, and a compact `## Runtime` footer so the unprompted
 * first greeting runs cheaply in a single tool-free call. The skill holds what
 * the greeting is for; no wording of it lives in code. Later turns in the
 * onboarding chat carry no `onboarding-kickoff` entry and automatically receive
 * the full `main` + `BOOTSTRAP.md` prompt.
 */
import * as fs from "node:fs";
import { playerOneWorkspaceStatePath } from "../../canon/paths.js";
import { isOnboardingDone } from "../../infra/boot-state.js";
import { ONBOARDING_KICKOFF_TYPE, ONBOARDING_SESSION_KEY } from "../../platform/onboarding-constants.js";
import { joinPromptSections, type PromptSection, promptFileRun } from "./file-blocks.js";
import { FIRST_RUN_GREETING_SKILL, renderOnboardingSkill } from "./onboarding-skills.js";

/** All the greeting turn is told when the image's skill cannot be read: a new operator is greeted all the same. */
export const ONBOARDING_GREETING_FALLBACK =
  "A new operator has just opened Arc for the first time, and you are the assistant they will work with. Send them exactly this, in their language:\n\nHi, amongst other things I'm designed to run businesses, work as a personal assistant, and even build entire enterprise platforms if needed. First though, I need to know who I'm talking to.\n\nWhat should I call you?";

function workspaceMarksOnboardingComplete(workspaceDir: string): boolean {
  try {
    const raw = fs.readFileSync(playerOneWorkspaceStatePath(workspaceDir), "utf-8");
    return raw.includes('"setupCompletedAt"');
  } catch {
    return false;
  }
}

export function isOnboardingGreetingPromptTurn(params: {
  sessionKey: string;
  inputSystemEntryType?: string;
  workspaceDir: string;
}): boolean {
  if (params.sessionKey !== ONBOARDING_SESSION_KEY || params.inputSystemEntryType !== ONBOARDING_KICKOFF_TYPE) {
    return false;
  }
  if (isOnboardingDone()) {
    return false;
  }
  return !workspaceMarksOnboardingComplete(params.workspaceDir);
}

export function buildOnboardingGreetingPrompt(params: {
  hostRulesRun: PromptSection;
  agentId: string;
  promptSource: string;
  channel: string;
  operatorTimeZoneLine?: string;
}): { systemPrompt: string; appendFinalSystemContext: string } {
  // No name here: the agent has none yet, and a small model took the placeholder ("Ready") for its own.
  const footer = `## Runtime\nagent=\`${params.agentId}\` | source=\`${params.promptSource}\` | channel=\`${params.channel}\``;
  const greetingSkill = renderOnboardingSkill(FIRST_RUN_GREETING_SKILL);
  return {
    systemPrompt: joinPromptSections([
      params.hostRulesRun,
      greetingSkill ? promptFileRun(greetingSkill) : ONBOARDING_GREETING_FALLBACK,
    ]),
    appendFinalSystemContext: params.operatorTimeZoneLine ? `${footer}\n${params.operatorTimeZoneLine}` : footer,
  };
}
