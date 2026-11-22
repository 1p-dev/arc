/**
 * harness_setup -- generic, harness-agnostic "make this coding harness ready" tool, for any harness Arc defines
 * (`canon/harnesses/`). Arc's own ACP client runs every harness and is part of the gateway, so nothing is restarted:
 * the tool turns on the `acp` block through the sanctioned config writer (schema-validate, lock, dated backup, atomic
 * write; a hand-rolled write crash-loops the tenant), clears what the retired acpx plugin left in the config, readies
 * the harness's sign-in where Arc can, installs the harness's CLI where its sessions run it
 * (`harnesses/cli-install.ts`), and answers whether a harness agent on it works now: each check, who sets what is
 * missing, the ways the harness can run, and the one next step (`harnesses/setup-report.ts`). Idempotent.
 *
 * It replaces oc_acpx_setup, which enabled and configured the acpx plugin. A canonical OAuth harness gets its exact
 * CLI credential file projected; a native-login harness keeps its own login in its own home, which this tool cannot
 * see, so oc_acp_test is the authoritative check for it. A harness with no sign-in of its own in Arc (GitHub Copilot
 * CLI, Gemini CLI) runs only through Arc's endpoint, on an account of its list: its readiness is that list's (lane O,
 * 22 Nov 2026, replacing the Vault-token sign-in and its `loginToken`).
 */

import { getAcpRuntimeBackend } from "../../acp/runtime/registry.js";
import { HARNESS_IDS, harnessDefinitionOf } from "../../canon/harnesses/index.js";
import {
  hasCanonicalCliCredentialFile,
  provisionCliFromCanonical,
  resolveCanonicalCliHarness,
} from "../claude-cli-provision.js";
import type { CliProvisionResult } from "../cli-credentials.js";
import { DEFAULT_HARNESS_CLI_DEPS, DEFAULT_HARNESS_READINESS_DEPS } from "../harnesses/setup-readiness-deps.js";
import { type HarnessSetupReportDeps, reportHarnessSetup } from "../harnesses/setup-report.js";
import { mutateConfigSafely } from "./site-admin.js";

/** The backend the acpx plugin registered under, which old configs still name; read as Arc's client. */
const RETIRED_ACPX_PLUGIN_ID = "acpx";

function ok(data: Record<string, unknown>) {
  return { status: "ok", ...data };
}
function err(code: string, message: string) {
  return { status: "error", error: code, message };
}

/** What the tool is given: the CLI's installer and the readiness reads, the live ones unless a test hands in its own. */
export type HarnessSetupToolContext = {
  reportDeps?: HarnessSetupReportDeps;
};

export function createHarnessSetupTool(context: HarnessSetupToolContext = {}) {
  return {
    name: "harness_setup",
    label: "Ready a coding harness",
    description: `Ready a coding harness (${HARNESS_IDS.join(" | ")}) to run on Arc's own ACP client the safe way: idempotently turn on the acp config block through the sanctioned config writer, clear the retired acpx plugin's entries, prepare the harness's sign-in where Arc can, install its CLI where its sessions run it, then answer whether a harness agent on it works now: \`ready\`, \`checks\` (each with who fixes it and how), \`options\` (the ways it can run, to tell the person) and \`nextStep\`. Needs no restart. Run again after each fix until ready.`,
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
      const named = (typeof params.agent === "string" && params.agent.trim()) || "claude";
      const harness = harnessDefinitionOf(named);
      if (!harness) {
        return err("unknown_harness", `No harness named '${named}'. Known: ${HARNESS_IDS.join(", ")}.`);
      }
      const agent = harness.id;
      const canonical = resolveCanonicalCliHarness(agent);
      let projection: CliProvisionResult | null = null;
      let canonicalCredentialPresent = false;
      if (canonical) {
        projection = await provisionCliFromCanonical(canonical);
        canonicalCredentialPresent = hasCanonicalCliCredentialFile(canonical);
      }
      const writeResult = await mutateConfigSafely(
        (config) => {
          // What the acpx plugin left: its allow entry and its config. Arc's client reads none of it.
          if (config.plugins && typeof config.plugins === "object") {
            if (Array.isArray(config.plugins.allow)) {
              config.plugins.allow = config.plugins.allow.filter((id: unknown) => id !== RETIRED_ACPX_PLUGIN_ID);
            }
            if (config.plugins.entries && typeof config.plugins.entries === "object") {
              delete config.plugins.entries[RETIRED_ACPX_PLUGIN_ID];
            }
          }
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
      // null = unknown: a native login lives inside the harness's own home, invisible from here; and a harness with no
      // sign-in of its own has none to connect.
      const authConnected = canonical ? projection?.provisioned === true || canonicalCredentialPresent : null;
      const askedAgent = typeof params.agentId === "string" ? params.agentId.trim() : "";
      const report = await reportHarnessSetup({
        harness,
        ...(askedAgent ? { agentId: askedAgent } : {}),
        own: { connected: authConnected },
        deps: context.reportDeps ?? { cli: DEFAULT_HARNESS_CLI_DEPS, readiness: DEFAULT_HARNESS_READINESS_DEPS },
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
        authKind: harness.login.kind,
        authConnected,
        canonicalCredentialPresent,
        provisioned: projection,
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
