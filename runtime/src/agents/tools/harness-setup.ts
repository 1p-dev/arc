/**
 * harness_setup -- generic, harness-agnostic "make this coding harness ready" tool, for any harness Arc defines
 * (`canon/harnesses/`). Arc's own ACP client runs every harness and is part of the gateway, so nothing is installed or
 * restarted: the tool turns on the `acp` block through the sanctioned config writer (schema-validate, lock, dated
 * backup, atomic write; a hand-rolled write crash-loops the tenant), clears what the retired acpx plugin left in the
 * config, readies the harness's sign-in where Arc can, and says the next step. Idempotent.
 *
 * It replaces oc_acpx_setup, which enabled and configured the acpx plugin. A canonical OAuth harness gets its exact
 * CLI credential file projected; a native-login harness keeps its own login in its own home, which this tool cannot
 * see, so oc_acp_test is the authoritative check for it. A harness whose only sign-in is a Vault binding (Gemini CLI)
 * does not run until Arc's endpoint serves its wire, and is refused with a sentence.
 */

import fs from "node:fs";
import path from "node:path";
import { getAcpRuntimeBackend } from "../../acp/runtime/registry.js";
import { HARNESS_IDS, harnessDefinitionOf } from "../../canon/harnesses/index.js";
import { playerOneStatePath } from "../../canon/paths.js";
import {
  hasCanonicalCliCredentialFile,
  provisionCliFromCanonical,
  resolveCanonicalCliHarness,
} from "../claude-cli-provision.js";
import type { CliProvisionResult } from "../cli-credentials.js";
import { mutateConfigSafely } from "./site-admin.js";

/** The backend the acpx plugin registered under, which old configs still name; read as Arc's client. */
const RETIRED_ACPX_PLUGIN_ID = "acpx";

function ok(data: Record<string, unknown>) {
  return { status: "ok", ...data };
}
function err(code: string, message: string) {
  return { status: "error", error: code, message };
}

/** The harness's CLI, where an image bakes it, on-demand installs land, or the runtime's PATH finds it. */
function findCli(binary: string, baked: readonly string[]): string | null {
  const dirs = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  const candidates = [
    ...baked,
    playerOneStatePath("tools", "npm", "bin", binary),
    ...dirs.map((dir) => path.join(dir, binary)),
  ];
  return candidates.find((candidate) => fs.existsSync(candidate)) ?? null;
}

export function createHarnessSetupTool() {
  return {
    name: "harness_setup",
    label: "Ready a coding harness",
    description: `Ready a coding harness (${HARNESS_IDS.join(" | ")}) to run on Arc's own ACP client the safe way: idempotently turn on the acp config block through the sanctioned config writer, clear the retired acpx plugin's entries, prepare the harness's sign-in where Arc can, then report status and the next step. Installs nothing and needs no restart. Run before oc_acp_test.`,
    parameters: {
      type: "object",
      properties: {
        agent: { type: "string", description: "The harness, by its routing name. Default 'claude'." },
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
      if (harness.login.kind === "vault-binding") {
        return err(
          "harness_not_runnable",
          `${harness.displayName} signs in only through a Vault binding, and it runs on Arc only once Arc's model endpoint serves its wire. Nothing was changed.`,
        );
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
      const cliPath = findCli(harness.install.binary, harness.install.binaryPaths);
      const backendRegistered = Boolean(getAcpRuntimeBackend("arc"));
      // null = unknown: a native login lives inside the harness's own home, invisible from here.
      const authConnected = canonical ? projection?.provisioned === true || canonicalCredentialPresent : null;
      const nextStep =
        authConnected === false
          ? `Connect the ${harness.provider} OAuth account in Arc, then re-run setup. The canonical login could not be projected (${projection?.provisioned === false ? projection.reason : "unavailable"}).`
          : canonical
            ? `Ready: the canonical ${harness.provider} OAuth login is available to ${agent}. Run oc_acp_test({agent:"${agent}"}) to verify.`
            : `Ready: a ${agent} session runs through Arc's endpoint when Arc holds an account in its list (Admin, Harnesses), and otherwise on its own native login, kept in its harness home. Run oc_acp_test({agent:"${agent}"}) to verify its own login; the ${harness.setupSkill} skill says how to check the route through Arc.`;
      return ok({
        agent,
        enabled: true,
        configChanged: (writeResult.diff?.changes?.length ?? 0) > 0,
        backup: writeResult.backup,
        adapter: harness.acp.command,
        cliInstalled: cliPath !== null,
        authKind: harness.login.kind,
        authConnected,
        canonicalCredentialPresent,
        provisioned: projection,
        backendRegistered,
        nextStep,
        message: `${harness.displayName} is set up to run on Arc's ACP client. ${nextStep}`,
      });
    },
  };
}
