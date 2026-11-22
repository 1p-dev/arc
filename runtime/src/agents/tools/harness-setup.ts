/**
 * harness_setup -- generic, harness-agnostic "make this coding harness ready" tool, for any harness Arc defines
 * (`canon/harnesses/`). Arc's own ACP client runs every harness and is part of the gateway, so nothing is installed or
 * restarted: the tool turns on the `acp` block through the sanctioned config writer (schema-validate, lock, dated
 * backup, atomic write; a hand-rolled write crash-loops the tenant), clears what the retired acpx plugin left in the
 * config, readies the harness's sign-in where Arc can, and says the next step. Idempotent.
 *
 * It replaces oc_acpx_setup, which enabled and configured the acpx plugin. A canonical OAuth harness gets its exact
 * CLI credential file projected; a native-login harness keeps its own login in its own home, which this tool cannot
 * see, so oc_acp_test is the authoritative check for it. A harness that signs in on its own with a Vault token (GitHub
 * Copilot CLI, Gemini CLI) is told which Vault item: `loginToken` names it in `acp.logins.<harness>`
 * (`agents/harnesses/own-login-ref.ts`), and only from a turn the operator drives, since the operator naming the item
 * is the yes for that harness's sessions to use it (orchestrator ruling, 22 Nov 2026).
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
import { HARNESS_LOGINS_CONFIG_KEY, harnessLoginTokenEnv, parseHarnessLoginRef } from "../harnesses/own-login-ref.js";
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

/** What the tool knows of the turn it runs in: whether the operator is driving it. */
export type HarnessSetupToolContext = { senderIsOwner?: boolean };

/** What `loginToken` asks for: nothing, to clear the reference, or to name an item. */
type LoginTokenAsk = { kind: "none" } | { kind: "clear" } | { kind: "set"; itemId: string } | { kind: "invalid" };

function readLoginTokenAsk(value: unknown): LoginTokenAsk {
  if (value === undefined || value === null) {
    return { kind: "none" };
  }
  if (typeof value === "string" && value.trim() === "") {
    return { kind: "clear" };
  }
  const itemId = parseHarnessLoginRef(value);
  return itemId ? { kind: "set", itemId } : { kind: "invalid" };
}

export function createHarnessSetupTool(context: HarnessSetupToolContext = {}) {
  return {
    name: "harness_setup",
    label: "Ready a coding harness",
    description: `Ready a coding harness (${HARNESS_IDS.join(" | ")}) to run on Arc's own ACP client the safe way: idempotently turn on the acp config block through the sanctioned config writer, clear the retired acpx plugin's entries, prepare the harness's sign-in where Arc can, then report status and the next step. Installs nothing and needs no restart. Run before oc_acp_test.`,
    parameters: {
      type: "object",
      properties: {
        agent: { type: "string", description: "The harness, by its routing name. Default 'claude'." },
        loginToken: {
          type: "string",
          description:
            "Only for a harness that signs in on its own with a token from the Vault (copilot, gemini), and only in a turn the operator is driving: the Vault reference of that token, written vault:{id}. An empty string removes it.",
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
      const loginAsk = readLoginTokenAsk(params.loginToken);
      const tokenEnv = harnessLoginTokenEnv(harness);
      if (loginAsk.kind !== "none") {
        if (!tokenEnv) {
          return err(
            "no_login_token",
            `${harness.displayName} does not sign in with a token from the Vault, so loginToken does not apply to it. Nothing was changed.`,
          );
        }
        if (context.senderIsOwner !== true) {
          return err(
            "operator_only",
            `Only the operator names the Vault item ${harness.displayName} signs in with: it is their yes for every session of it to use that item. Ask them to say so in a chat with you, or to run this themselves. Nothing was changed.`,
          );
        }
        if (loginAsk.kind === "invalid") {
          return err(
            "invalid_login_token",
            "loginToken is one Vault reference written vault:{id}, as the Vault gave it, and nothing else. Nothing was changed.",
          );
        }
      }
      const canonical = resolveCanonicalCliHarness(agent);
      let projection: CliProvisionResult | null = null;
      let canonicalCredentialPresent = false;
      if (canonical) {
        projection = await provisionCliFromCanonical(canonical);
        canonicalCredentialPresent = hasCanonicalCliCredentialFile(canonical);
      }
      // Whether a reference stands for the harness once the write is done, read inside the write.
      let loginRefAfter: string | undefined;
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
          if (loginAsk.kind === "set" || loginAsk.kind === "clear") {
            const logins: Record<string, unknown> =
              typeof acp[HARNESS_LOGINS_CONFIG_KEY] === "object" && acp[HARNESS_LOGINS_CONFIG_KEY] !== null
                ? { ...(acp[HARNESS_LOGINS_CONFIG_KEY] as Record<string, unknown>) }
                : {};
            if (loginAsk.kind === "set") {
              logins[agent] = `vault:{${loginAsk.itemId}}`;
            } else {
              delete logins[agent];
            }
            if (Object.keys(logins).length > 0) {
              next[HARNESS_LOGINS_CONFIG_KEY] = logins;
            } else {
              delete next[HARNESS_LOGINS_CONFIG_KEY];
            }
          }
          config.acp = next;
          const loginsAfter = next[HARNESS_LOGINS_CONFIG_KEY];
          loginRefAfter =
            typeof loginsAfter === "object" && loginsAfter !== null
              ? parseHarnessLoginRef((loginsAfter as Record<string, unknown>)[agent])
              : undefined;
        },
        { confirmedDangerouslySkipValidation: params.confirmedDangerouslySkipValidation === true },
      );
      if (!writeResult.ok) {
        return err(writeResult.error, writeResult.message);
      }
      const cliPath = findCli(harness.install.binary, harness.install.binaryPaths);
      const backendRegistered = Boolean(getAcpRuntimeBackend("arc"));
      // null = unknown: a native login lives inside the harness's own home, invisible from here.
      const loginNamed = tokenEnv ? loginRefAfter !== undefined : undefined;
      const authConnected = canonical
        ? projection?.provisioned === true || canonicalCredentialPresent
        : (loginNamed ?? null);
      const nextStep = tokenEnv
        ? loginNamed
          ? `Ready: a ${agent} session on its own sign-in is given the Vault item named for it, in ${tokenEnv}.${harness.endpoint ? ` One on Arc's account runs through Arc's endpoint instead.` : ""} Start a one-line session of a harness agent on ${harness.displayName} to verify; the ${harness.setupSkill} skill says how.`
          : `${harness.displayName} signs in on its own with a token from the Vault, and none is named for it. The operator names it: harness_setup({ agent: "${agent}", loginToken: "vault:{id}" }) in a turn they drive.${harness.endpoint ? ` Meanwhile its agents can run on Arc's account.` : ""} The ${harness.setupSkill} skill says which token.`
        : authConnected === false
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
        ...(tokenEnv ? { loginToken: loginNamed ? "named" : "missing" } : {}),
        canonicalCredentialPresent,
        provisioned: projection,
        backendRegistered,
        nextStep,
        message: `${harness.displayName} is set up to run on Arc's ACP client. ${nextStep}`,
      });
    },
  };
}
