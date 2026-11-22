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
import { HARNESS_IDS, harnessDefinitionOf } from "../../canon/harnesses/index.js";
import { DEFAULT_HARNESS_CLI_INSTALLER, DEFAULT_HARNESS_READINESS_DEPS } from "../harnesses/setup-readiness-deps.js";
import { type HarnessSetupReportDeps, reportHarnessSetup } from "../harnesses/setup-report.js";
import { mutateConfigSafely } from "./site-admin.js";

function ok(data: Record<string, unknown>) {
  return { status: "ok", ...data };
}
function err(code: string, message: string) {
  return { status: "error", error: code, message };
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
      const report = await reportHarnessSetup({
        harness,
        ...(askedAgent ? { agentId: askedAgent } : {}),
        deps: context.reportDeps ?? { cli: DEFAULT_HARNESS_CLI_INSTALLER, readiness: DEFAULT_HARNESS_READINESS_DEPS },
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
