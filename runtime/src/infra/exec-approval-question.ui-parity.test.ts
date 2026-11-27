// The approval question ("Can Nova use Python?") and the wording of its Always
// answer have two implementations in packages with no import path between
// them: this runtime owner, which Telegram and the other chat channels ask, and
// the UI copy in ui/src/lib/execApprovalQuestion.ts, which the web card and the
// notifications panel ask. If the two drift, the phone and the card ask
// different questions about one command, so this pin runs both over the same
// corpus. The UI module is loaded by a computed path so the runtime's
// type-check never follows it out of the package (TS6059).

import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import {
  describeAlwaysChoice,
  describeExecApprovalQuestion,
  type ExecApprovalQuestionFacts,
} from "./exec-approval-reply.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const uiModule = path.resolve(here, "..", "..", "..", "ui", "src", "lib", "execApprovalQuestion.ts");

type UiModule = {
  describeExecApprovalQuestion: (facts: ExecApprovalQuestionFacts) => string;
  describeAlwaysChoice: (facts: ExecApprovalQuestionFacts) => ReturnType<typeof describeAlwaysChoice>;
};

let ui: UiModule;

const CORPUS: ExecApprovalQuestionFacts[] = [
  { agentName: "Nova", programs: ["python3"] },
  { agentName: "Nova", programs: ["/usr/bin/python3", "python"] },
  { agentName: "Nova", programs: ["python3", "rsync"] },
  { agentName: "Nova", programs: ["git", "rsync", "ffmpeg"] },
  { agentName: "Nova", programs: ["git", "rsync", "ffmpeg", "docker", "node"] },
  { agentName: "Nova", programs: ["Python3.EXE"] },
  { agentName: "Nova", programs: [] },
  { agentName: "  ", programs: ["curl"] },
  { programs: ["magick"] },
  { agentName: "Nova", recursiveForceDelete: true, deleteTargets: ["build/"] },
  { agentName: "Nova", recursiveForceDelete: true, deleteTargets: ["build/", "dist/"] },
  { agentName: "Nova", recursiveForceDelete: true, deleteTargets: ["a", "b", "c", "d", "e"] },
  { agentName: "Nova", recursiveForceDelete: true, programs: ["rm"] },
  { agentName: "Nova", recursiveForceDelete: false, programs: ["rm"] },
  { agentName: "Mai", openCommand: true },
  { openCommand: true },
  { agentName: "  ", openCommand: true },
  { agentName: "Mai", openCommand: true, programs: ["python3"] },
  { agentName: "Mai", openCommand: true, recursiveForceDelete: true, deleteTargets: ["build/"] },
  { agentName: "Mai", openCommand: false, programs: ["python3"] },
];

beforeAll(async () => {
  ui = (await import(/* @vite-ignore */ uiModule)) as UiModule;
});

describe("the runtime's approval question and the UI copy agree", () => {
  it("loads the UI copy (control: the parity check has something to compare)", () => {
    expect(ui.describeExecApprovalQuestion({ agentName: "Nova", programs: ["python3"] })).toBe("Can Nova use Python?");
    expect(ui.describeExecApprovalQuestion({ agentName: "Mai", openCommand: true })).toBe("Can Mai take on this work?");
  });

  it.each(CORPUS.map((facts) => [JSON.stringify(facts), facts] as const))("asks the same of %s", (_label, facts) => {
    expect(ui.describeExecApprovalQuestion(facts)).toBe(describeExecApprovalQuestion(facts));
  });

  // The Always wording is the same on the card and every chat surface: on a
  // delete it says what it keeps (security review, 2026-10-20).
  it.each(CORPUS.map((facts) => [JSON.stringify(facts), facts] as const))(
    "words Always the same for %s",
    (_label, facts) => {
      expect(ui.describeAlwaysChoice(facts)).toEqual(describeAlwaysChoice(facts));
    },
  );
});
