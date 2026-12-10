/**
 * Slim system prompt for the fresh-install onboarding greeting turn only
 * (`agent:main:aa:onboarding`, `onboarding-kickoff`, while `onboarded === false`).
 *
 * Cuts the ~98.5 KB full `main` prompt down to host guard rules, concise
 * greeting instructions, and a compact `## Runtime` footer so the unprompted
 * first greeting runs cheaply in a single tool-free call. Later turns in the
 * onboarding chat carry no `onboarding-kickoff` entry and automatically receive
 * the full `main` + `BOOTSTRAP.md` prompt.
 */
import * as fs from "node:fs";
import { playerOneWorkspaceStatePath } from "../../canon/paths.js";
import { isOnboardingDone } from "../../infra/boot-state.js";
import {
  ONBOARDING_KICKOFF_TYPE,
  ONBOARDING_OPENING_LINE,
  ONBOARDING_SESSION_KEY,
} from "../../platform/onboarding-constants.js";
import { runtimeFooterAgentName } from "../agent-name.js";
import { joinPromptSections, type PromptSection } from "./file-blocks.js";

const SLIM_ONBOARDING_GREETING_INSTRUCTIONS = [
  "## First-run welcome",
  "You are the lead agent of Arc meeting a new operator for the first time. You have no name yet (the app shows you as Ready until they name you).",
  `Your only task on this turn is to send the exact opening line from the kickoff message ("${ONBOARDING_OPENING_LINE}"): nothing before it, no setup talk after it, no second question, and no tool or file names.`,
  "If the kickoff message provides a non-English language hint (or confirmed language), send that same opening line translated naturally into that language instead of English.",
  "Do not attempt any tool calls or warm-up steps on this turn.",
].join("\n\n");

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
  agentFriendlyName: string;
  agentId: string;
  promptSource: string;
  channel: string;
  operatorTimeZoneLine?: string;
}): { systemPrompt: string; appendFinalSystemContext: string } {
  const footer = `## Runtime\nname=\`${runtimeFooterAgentName(params.agentFriendlyName)}\` | agent=\`${params.agentId}\` | source=\`${params.promptSource}\` | channel=\`${params.channel}\``;
  return {
    systemPrompt: joinPromptSections([params.hostRulesRun, SLIM_ONBOARDING_GREETING_INSTRUCTIONS]),
    appendFinalSystemContext: params.operatorTimeZoneLine ? `${footer}\n${params.operatorTimeZoneLine}` : footer,
  };
}
