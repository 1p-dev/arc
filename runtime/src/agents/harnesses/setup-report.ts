/**
 * What `harness_setup` does after its config write and answers with: the CLI installed where the harness's sessions
 * need it, whether the harness agent works now (`setup-readiness.ts`), the ways the harness can run
 * (`setup-options.ts`), and the one next step, said for whoever takes it. Kept beside the tool so the tool's own file
 * holds only its parameters, the config write and the sign-in card.
 */

import type { HarnessDefinition } from "../../canon/harnesses/index.js";
import { type HarnessCliInstaller, type HarnessCliState, harnessSessionsRunCli } from "./cli-install.js";
import { harnessSetupOptions, type HarnessSetupOption } from "./setup-options.js";
import {
  type OwnSignInSetup,
  type OwnSignInSetupDeps,
  type OwnSignInTold,
  runOwnSignInSetup,
} from "./setup-own-sign-in.js";
import { type HarnessReadinessDeps, pickHarnessAgent, readArcAccountFacts } from "./setup-readiness-read.js";
import { decideHarnessReadiness, type HarnessSetupCheck } from "./setup-readiness.js";

export type HarnessSetupReportDeps = {
  cli: HarnessCliInstaller;
  readiness: HarnessReadinessDeps;
  /** A harness's own sign-in on its agent's computer and its account there (`setup-own-sign-in.ts`); none looks at none. */
  ownSignIn?: OwnSignInSetupDeps;
};

export type HarnessSetupReport = {
  cli: HarnessCliState;
  /** The harness agent checked, when there is one. */
  agentId?: string;
  /** For a harness on its own sign-in: the agent's computer and its account there, after what was told. */
  ownSignIn?: OwnSignInSetup;
  ready: boolean;
  checks: HarnessSetupCheck[];
  options: HarnessSetupOption[];
  nextStep: string;
  /** Who takes the next step: an agent with the tool it names, or the operator. */
  nextStepBy: "agent" | "operator";
};

/** The CLI: installed where needed for a harness this installation allows; for any other, only looked for. */
async function cliFor(
  harness: HarnessDefinition,
  allowed: boolean,
  installer: HarnessCliInstaller,
): Promise<HarnessCliState> {
  if (allowed) {
    return await installer.ensure(harness);
  }
  const path = installer.find(harness);
  if (!harnessSessionsRunCli(harness)) {
    return { needed: false, path };
  }
  return path ? { needed: true, path, installed: "already" } : { needed: true, path: null, held: "not-allowed" };
}

export async function reportHarnessSetup(params: {
  harness: HarnessDefinition;
  /** The harness agent asked about; the harness's seeded or first agent when none. */
  agentId?: string;
  /** What the person told the setup about a harness's own sign-in: its email, a status the setup saw. */
  told?: { email?: unknown; status?: OwnSignInTold["status"] };
  deps: HarnessSetupReportDeps;
}): Promise<HarnessSetupReport> {
  const { harness, deps } = params;
  // Allowed before anything is installed: a harness the operator has not allowed here is never put on the disk.
  const cfg = deps.readiness.config();
  const allowed = deps.readiness.allowed(cfg, harness.id);
  const cli = await cliFor(harness, allowed, deps.cli);
  const agent = pickHarnessAgent(harness, params.agentId, deps.readiness);
  const row = "row" in agent ? agent.row : undefined;
  // Every harness runs through Arc's endpoint (Frank, 22 Nov 2026).
  const arc = harness.endpoint ? await readArcAccountFacts(harness, row, deps.readiness) : undefined;
  // On its own sign-in: the agent's computer and the account Arc keeps for it there; nothing runs on the computer.
  const ownSignIn =
    allowed && deps.ownSignIn
      ? await runOwnSignInSetup({
          harness,
          row,
          ...(params.told ? { told: params.told } : {}),
          deps: deps.ownSignIn,
        })
      : undefined;
  const readiness = decideHarnessReadiness({
    harness,
    cli,
    allowed,
    agent,
    ...(arc ? { arc } : {}),
    ...(ownSignIn ? { ownSignIn } : {}),
  });
  const next = readiness.nextStep;
  return {
    cli,
    ...(row ? { agentId: row.agentId } : {}),
    ...(ownSignIn ? { ownSignIn } : {}),
    ready: readiness.ready,
    checks: readiness.checks,
    options: harnessSetupOptions(harness),
    nextStep: readiness.ready
      ? `Ready. Start a one-line session of ${row?.agentId ?? "its harness agent"} with teammate to confirm it answers.`
      : (next?.step ?? readiness.checks.find((check) => !check.ok)?.says ?? ""),
    nextStepBy: next?.by ?? "agent",
  };
}
