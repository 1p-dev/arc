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
 * see, so oc_acp_test is the authoritative check for it. A harness that signs in on its own with a Vault token (GitHub
 * Copilot CLI, Gemini CLI) is told which Vault item through the operator's card: `loginToken` raises a `harness-login`
 * card naming the harness and the item's title and kind, and only its Allow writes `acp.logins.<harness>` and the
 * item's purpose grant (`agents/harnesses/own-login-request.ts`; security review of lane M, M2). An empty `loginToken`,
 * which only narrows, removes both, from a turn the operator drives.
 */

import { getAcpRuntimeBackend } from "../../acp/runtime/registry.js";
import { HARNESS_IDS, harnessDefinitionOf } from "../../canon/harnesses/index.js";
import {
  hasCanonicalCliCredentialFile,
  provisionCliFromCanonical,
  resolveCanonicalCliHarness,
} from "../claude-cli-provision.js";
import type { CliProvisionResult } from "../cli-credentials.js";
import { HARNESS_LOGINS_CONFIG_KEY, harnessLoginTokenEnv, parseHarnessLoginRef } from "../harnesses/own-login-ref.js";
import { clearHarnessLogin, readHarnessLoginItem } from "../harnesses/own-login-request.js";
import { DEFAULT_HARNESS_CLI_DEPS, DEFAULT_HARNESS_READINESS_DEPS } from "../harnesses/setup-readiness-deps.js";
import { type HarnessSetupReportDeps, reportHarnessSetup } from "../harnesses/setup-report.js";
import { askForAccess } from "./permission-request-tool.js";
import type { OperatorDeviceTurn } from "./policy/operator-devices.js";
import { mutateConfigSafely } from "./site-admin.js";

/** The backend the acpx plugin registered under, which old configs still name; read as Arc's client. */
const RETIRED_ACPX_PLUGIN_ID = "acpx";

function ok(data: Record<string, unknown>) {
  return { status: "ok", ...data };
}
function err(code: string, message: string) {
  return { status: "error", error: code, message };
}

/** What the tool knows of the turn it runs in: who asks, in which chat, and whether the operator is driving it. */
export type HarnessSetupToolContext = {
  senderIsOwner?: boolean;
  agentId?: string;
  sessionKey?: string;
  operatorDeviceTurn?: OperatorDeviceTurn;
  /** The CLI's installer and the readiness reads; the live ones unless a test hands in its own. */
  reportDeps?: HarnessSetupReportDeps;
};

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
        loginToken: {
          type: "string",
          description:
            "Only for a harness that signs in on its own with a token from the Vault (copilot, gemini): the Vault reference of that token, written vault:{id}. Nothing is written until the operator approves it on a card in this chat, naming the harness and the item. An empty string removes it, in a turn the operator drives.",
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
        if (loginAsk.kind === "invalid") {
          return err(
            "invalid_login_token",
            "loginToken is one Vault reference written vault:{id}, as the Vault gave it, and nothing else. Nothing was changed.",
          );
        }
        if (loginAsk.kind === "clear" && context.senderIsOwner !== true) {
          return err(
            "operator_only",
            `Only the operator takes away the Vault item ${harness.displayName} signs in with. Ask them to say so in a chat with you. Nothing was changed.`,
          );
        }
      }
      // A named item is the operator's to approve, on a card: nothing is written now (security review of lane M, M2).
      let loginCard: Record<string, unknown> | undefined;
      if (loginAsk.kind === "set") {
        const item = await readHarnessLoginItem(loginAsk.itemId);
        if (!item.ok) {
          return err("login_item_refused", `Refused: ${item.reason}. Nothing was asked.`);
        }
        const requesterId = context.agentId?.trim();
        if (!requesterId) {
          return err(
            "caller_identity_required",
            "A caller agent identity is required to ask the operator. Nothing was asked.",
          );
        }
        const asking = await askForAccess({
          requesterId,
          change: {
            kind: "harness-login",
            harness: agent,
            itemId: loginAsk.itemId,
            itemTitle: item.title,
            itemKind: item.kind,
          },
          reason: `${harness.displayName} signs in on its own with a token from the Vault.`,
          ...(context.sessionKey ? { sessionKey: context.sessionKey } : {}),
          operatorDeviceTurn: context.operatorDeviceTurn ?? { sessionKey: context.sessionKey, agentId: requesterId },
        });
        if (!asking.ok) {
          return err(asking.denial ? "operator_only" : "ask_refused", asking.message);
        }
        loginCard = {
          asked: true,
          pending: true,
          requestId: asking.requestId,
          question: asking.question,
          ...(asking.alreadyAsked ? { alreadyAsked: true } : {}),
        };
      }
      if (loginAsk.kind === "clear") {
        await clearHarnessLogin(agent);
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
      const backendRegistered = Boolean(getAcpRuntimeBackend("arc"));
      // null = unknown: a native login lives inside the harness's own home, invisible from here.
      const loginNamed = tokenEnv ? loginRefAfter !== undefined : undefined;
      const authConnected = canonical
        ? projection?.provisioned === true || canonicalCredentialPresent
        : (loginNamed ?? null);
      // A Vault-token harness's own sign-in: the card waiting for the operator, or the ask that raises one.
      const loginCardStep = loginCard
        ? `The operator decides on the card in this chat whether ${harness.displayName} signs in with that Vault item; nothing is written until they approve. Then start a one-line session of a harness agent on ${harness.displayName} to verify; the ${harness.setupSkill} skill says how.`
        : undefined;
      const ownLoginStep =
        tokenEnv && !loginNamed
          ? `${harness.displayName} signs in on its own with a token from the Vault, and none is approved for it. Ask: harness_setup({ agent: "${agent}", loginToken: "vault:{id}" }) raises a card the operator approves.${harness.endpoint ? ` Meanwhile its agents can run on Arc's account.` : ""} The ${harness.setupSkill} skill says which token.`
          : undefined;
      const askedAgent = typeof params.agentId === "string" ? params.agentId.trim() : "";
      const report = await reportHarnessSetup({
        harness,
        ...(askedAgent ? { agentId: askedAgent } : {}),
        own: { connected: authConnected, ...(ownLoginStep ? { step: ownLoginStep } : {}) },
        deps: context.reportDeps ?? { cli: DEFAULT_HARNESS_CLI_DEPS, readiness: DEFAULT_HARNESS_READINESS_DEPS },
      });
      const nextStep = loginCardStep ?? report.nextStep;
      const nextStepBy = loginCardStep ? "operator" : report.nextStepBy;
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
        ...(tokenEnv ? { loginToken: loginCard ? "asked" : loginNamed ? "named" : "missing" } : {}),
        ...(loginCard ? { loginCard } : {}),
        canonicalCredentialPresent,
        provisioned: projection,
        backendRegistered,
        ...(report.agentId ? { agentId: report.agentId } : {}),
        ready: report.ready && !loginCardStep,
        checks: report.checks,
        options: report.options,
        nextStep,
        nextStepBy,
        message: `${harness.displayName} is set up to run on Arc's ACP client. ${nextStep}`,
      });
    },
  };
}
