/**
 * harness_setup -- generic, harness-agnostic "make this coding harness ready" tool, for any harness Arc defines
 * (`canon/harnesses/`). Arc's own ACP client runs every harness and is part of the gateway, so nothing is restarted:
 * the tool turns on the `acp` block through the sanctioned config writer (schema-validate, lock, dated backup, atomic
 * write; a hand-rolled write crash-loops the tenant), installs the harness's CLI where its sessions run it
 * (`harnesses/cli-install.ts`), and answers whether a harness agent on it works now: each check, who sets what is
 * missing, the ways the harness can run, and the one next step (`harnesses/setup-report.ts`). Idempotent.
 *
 * It replaces oc_acpx_setup, which enabled and configured the acpx plugin. Every harness runs only through Arc's
 * endpoint, on an account of its own list (Frank, 22 Nov 2026: no harness keeps its own keys), so its readiness is that
 * list's and its routing profile's; nothing is projected into a harness's own login any more.
 */

import { getAcpRuntimeBackend } from "../../acp/runtime/registry.js";
import { HARNESS_IDS, harnessDefinitionOf, harnessRunsOnOwnSignIn } from "../../canon/harnesses/index.js";
import { isMachineSignInStatus, MACHINE_SIGN_IN_STATUSES } from "../../canon/machine-sign-in.js";
import { probeSignInHome } from "../../gateway/harness-pool/machine-sign-in-probe.js";
import { DEFAULT_HARNESS_COMPUTER_CHECK_DEPS } from "../harnesses/setup-computer-check.js";
import { DEFAULT_OWN_SIGN_IN_SETUP_DEPS, type OwnSignInSetupDeps } from "../harnesses/setup-own-sign-in.js";
import { DEFAULT_HARNESS_CLI_INSTALLER, DEFAULT_HARNESS_READINESS_DEPS } from "../harnesses/setup-readiness-deps.js";
import { type HarnessSetupReport, type HarnessSetupReportDeps, reportHarnessSetup } from "../harnesses/setup-report.js";
import { mutateConfigSafely } from "./site-admin.js";

/**
 * The own-sign-in check's live deps, with the gateway's probe of a sign-in home: given here, not in
 * `setup-own-sign-in.ts`, which is in the plugin SDK's type graph and must not reach the gateway's computer transport.
 */
export const HARNESS_SETUP_OWN_SIGN_IN_DEPS: OwnSignInSetupDeps = {
  ...DEFAULT_OWN_SIGN_IN_SETUP_DEPS,
  probeHome: async (probe) => await probeSignInHome(probe),
};

function ok(data: Record<string, unknown>) {
  return { status: "ok", ...data };
}
function err(code: string, message: string) {
  return { status: "error", error: code, message };
}

/** A harness's own sign-in as the tool answers it: the computer, what its read found, and the account after it. */
function signInAnswer(found: NonNullable<HarnessSetupReport["ownSignIn"]>): Record<string, unknown> {
  const account = found.account;
  return {
    computer: found.computer,
    ...(found.noComputer ? { pairedComputer: false } : {}),
    ...(found.profileId ? { accountId: found.profileId } : {}),
    ...(account
      ? {
          status: account.status,
          ...(account.metadata?.plan ? { plan: account.metadata.plan } : {}),
          ...(account.email ? { email: account.email, emailChecked: false } : {}),
        }
      : {}),
    ...(found.emailRefused ? { emailKept: false } : {}),
  };
}

/** What the tool knows of the turn it runs in: whether the operator is driving it. */
export type HarnessSetupToolContext = {
  senderIsOwner?: boolean;
  /** The CLI's installer and the readiness reads; the live ones unless a test hands in its own. */
  reportDeps?: HarnessSetupReportDeps;
};

export function createHarnessSetupTool(context: HarnessSetupToolContext = {}) {
  return {
    name: "harness_setup",
    label: "Ready a coding harness",
    // The operator's own setup (security review of lane R, M3): it installs a CLI for good, writes the acp config and
    // reads every connected account's name and billing for a harness's list, which owner-only harness_pools guards.
    ownerOnly: true,
    description: `Ready a coding harness (${HARNESS_IDS.join(" | ")}) to run on Arc's own ACP client the safe way: idempotently turn on the acp config block through the sanctioned config writer, install its CLI where its sessions run it, then answer whether a harness agent on it works now: \`ready\`, \`checks\` (each with who fixes it and how), \`options\` (the ways it can run, to tell the person) and \`nextStep\`. Needs no restart. Run again after each fix until ready. Main and owner only.`,
    parameters: {
      type: "object",
      properties: {
        agent: { type: "string", description: "The harness, by its routing name. Default 'claude'." },
        agentId: {
          type: "string",
          description:
            "The harness agent to check, by id. Default: the one with the harness's own id (claude, codex), else the first made on the harness.",
        },
        email: {
          type: "string",
          description:
            "Antigravity CLI only: the Google account's email, as the person told it. Kept on its account in Accounts, shown as told and never checked.",
        },
        status: {
          type: "string",
          enum: [...MACHINE_SIGN_IN_STATUSES],
          description:
            "Antigravity CLI only: what the setup saw of its sign-in, kept on its account: needs-verifying when Google said the account is not eligible until verified, expired when agy is signed out, signed-in once it works again. Leave it out to keep what its chats found.",
        },
        confirmedDangerouslySkipValidation: {
          type: "boolean",
          description:
            "Only if the schema validator is unavailable AND the operator explicitly approved this turn. Never set otherwise.",
        },
      },
    },
    async execute(_id: string, params: Record<string, unknown>) {
      if (context.senderIsOwner !== true) {
        return err(
          "operator_only",
          "Setting up a coding harness is the operator's: it installs software and reads their accounts. Ask them to say so in a chat of their own. Nothing was changed.",
        );
      }
      const named = (typeof params.agent === "string" && params.agent.trim()) || "claude";
      const harness = harnessDefinitionOf(named);
      if (!harness) {
        return err("unknown_harness", `No harness named '${named}'. Known: ${HARNESS_IDS.join(", ")}.`);
      }
      const agent = harness.id;
      const status = params.status === undefined || params.status === "" ? undefined : params.status;
      if (status !== undefined && !isMachineSignInStatus(status)) {
        return err("invalid_status", `status is one of ${MACHINE_SIGN_IN_STATUSES.join(", ")}. Nothing was changed.`);
      }
      const writeResult = await mutateConfigSafely(
        (config) => {
          // What the retired acpx plugin left under `plugins` is the boot's legacy migration's to remove
          // (`config/retired-acpx-plugin.ts`), not this tool's.
          // Who may drive ACP (allowedAgents, defaultAgent) is a separate, explicit decision: kept as it is.
          // A backend named in config (the retired `acpx`) is dropped: the gateway's one backend is Arc's client.
          const acp: Record<string, unknown> = typeof config.acp === "object" && config.acp !== null ? config.acp : {};
          const dispatch = typeof acp.dispatch === "object" && acp.dispatch !== null ? acp.dispatch : {};
          const next: Record<string, unknown> = { ...acp, enabled: true, dispatch: { ...dispatch, enabled: true } };
          delete next.backend;
          config.acp = next;
        },
        { confirmedDangerouslySkipValidation: params.confirmedDangerouslySkipValidation === true },
      );
      if (!writeResult.ok) {
        return err(writeResult.error, writeResult.message);
      }
      const backendRegistered = Boolean(getAcpRuntimeBackend("arc"));
      const askedAgent = typeof params.agentId === "string" ? params.agentId.trim() : "";
      const ownSignIn = harnessRunsOnOwnSignIn(harness.id);
      const email = typeof params.email === "string" && params.email.trim() ? params.email : undefined;
      const report = await reportHarnessSetup({
        harness,
        ...(askedAgent ? { agentId: askedAgent } : {}),
        ...(ownSignIn && (email || status)
          ? { told: { ...(email ? { email } : {}), ...(status ? { status } : {}) } }
          : {}),
        deps: context.reportDeps ?? {
          cli: DEFAULT_HARNESS_CLI_INSTALLER,
          readiness: DEFAULT_HARNESS_READINESS_DEPS,
          ownSignIn: HARNESS_SETUP_OWN_SIGN_IN_DEPS,
          computer: DEFAULT_HARNESS_COMPUTER_CHECK_DEPS,
        },
      });
      const { nextStep, nextStepBy } = report;
      return ok({
        agent,
        enabled: true,
        configChanged: (writeResult.diff?.changes?.length ?? 0) > 0,
        backup: writeResult.backup,
        adapter: harness.acp.command,
        cli: report.cli,
        cliInstalled: report.cli.path !== null,
        backendRegistered,
        ...(report.agentId ? { agentId: report.agentId } : {}),
        ...(report.ownSignIn ? { signIn: signInAnswer(report.ownSignIn) } : {}),
        ready: report.ready,
        checks: report.checks,
        options: report.options,
        nextStep,
        nextStepBy,
        message: `${harness.displayName} is set up to run on Arc's ACP client. ${nextStep}`,
      });
    },
  };
}
