/**
 * The gateway's side of permission requests (private-repo/1p/plans/exec-approvals/
 * agent-permission-modes.md, section 9): who an agent is, what can be asked
 * for, how an approved change is applied, where the card and the answer go,
 * and the bell. Installed at boot with `configurePermissionRequests`; the
 * lifecycle itself is in `./registry.ts`.
 *
 * Each change is applied by the owner of what it changes, through the same
 * path the operator's own controls use: a mode is the agent's entry in the
 * approvals file (the Permissions tab), tools are the stored override and its
 * reconcile (the Tools tab), shares are the sandbox share rows, and admin
 * rights are the sandbox-agent tool's sudoers rule. A model default is
 * written as its admin model page writes it, config.get then config.patch
 * over the loopback (agents/tools/model-defaults.ts). A model pin stores one
 * grant that the pin writer spends (agents/model-pin-approval.ts). A memory
 * account's place is written as the last step of adding it writes it
 * (memory-providers/accounts/requests.ts). An account in a harness's list
 * is added as the Admin Harnesses page adds it (gateway/harness-pool/edits.ts).
 * Chats in the Trash are deleted as the agents' permanent delete removes them,
 * after the scope is read again (agents/tools/sessions/trash-purge.ts).
 * A share is the sharing
 * service's own act under the decision's authority
 * (`sharing/files/share-request-apply.ts`). A harness agent's own MCP server
 * goes to its own list (`agents/harness-mcp-own.ts`). A harness agent let
 * change anything on its paired computer is written as the operator's own
 * change to its settings (`agents/agent-harness/reach-request.ts`). An
 * instruction file's new text is written through the instruction store, as
 * its page writes it, once the file is read again (`instructions/edit-request.ts`).
 */

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { agentNameFrom } from "../agents/agent-name.js";
import {
  AllowedModelCardStaleError,
  allowModelOnAccounts,
  ModelBillingChangedError,
  NamedAccountsChangedError,
  placeAccountForAllowedModel,
} from "../agents/auth-profiles/account-place.js";
import { allowedModelOfRow } from "../agents/auth-profiles/allowed-model-account.js";
import { AccountsNotSavedError } from "../agents/auth-profiles/save-accounts.js";
import { modelKey } from "../agents/model-key.js";
import { MODEL_PIN_GRANT_TTL_MS } from "../agents/model-pin-approval.js";
import { oneCallGrantKey } from "../agents/one-call-grant.js";
import { emitCatalogChanged } from "../agents/providers/events.js";
import { readChatRowJudge } from "../agents/routing/chat-row-routability.js";
import { isListedKind, turnedOffRefusal } from "../agents/routing/kind-resolver.js";
import { isTurnedOffForKind } from "../agents/routing/kind-sources.js";
import { grantModelPin, readAgentsMayAskOutsideRouting, setModelSwitch } from "../agents/routing/store.js";
import { setSandboxAdminRights } from "../agents/sandbox/admin-rights.js";
import { getAgentOwner } from "../agents/sandbox/ownership.js";
import { isEffectiveSandboxActive } from "../agents/sandbox/sandboxed-agents.js";
import { applyWorkspaceShares } from "../agents/sandbox/workspace-shares.js";
import { applyModelDefaultChange, resolveModelDefaultChange } from "../agents/tools/model-defaults.js";
import { readToolGroup } from "../agents/tools/policy/agent-groups.js";
import { AGENTS_MAY_ASK_SWITCH_NAME } from "../agents/tools/routing-row-words.js";
import {
  agentTypeRequestRefusal,
  applyAgentToolRequest,
  applyAgentTypeRequest,
  isKnownToolName,
  readAgentEntryWithDefaults,
} from "../agents/tools/rpc.js";
import { narrowNoticeOriginForSession, runtimeNoticeOriginForSession } from "../agents/turn-origin.js";
import {
  CHAT_ROUTE_SETTING,
  type ModelAllowAccount,
  type PermissionRequestChange,
} from "../canon/permission-requests.js";
import { isRoutingKind } from "../canon/routing-kinds.js";
import { WITHDRAWN_BY_ASKING_CHAT_REASON } from "../channels/operator/question.js";
import { askOperator, cancelOperatorRequestByDedupeKey } from "../channels/operator/registry.js";
import { resolveStateDir } from "../config/paths.js";
import { readAgentCardName } from "../flowdown/runtime/agent-card-names.js";
import { forgetProviderOrders } from "../gateway/server-methods/kind-positions.js";
import { loadExecApprovals, saveExecApprovals } from "../infra/exec-approvals.js";
import { applyShareRequest, checkShareRequestChange } from "../sharing/files/share-request-apply.js";
import { workspaceGet } from "../workspaces/manager.js";
import {
  PERMISSION_REQUEST_ENTRY_TYPE,
  type PermissionRequestAgent,
  type PermissionRequestCheckContext,
  type PermissionRequestHost,
  type PermissionRequestPendingStore,
  type PermissionRequestRecord,
  PermissionRequestStaleError,
} from "./registry.js";

type Log = { info: (message: string) => void; warn: (message: string) => void; error?: (message: string) => void };

export type PermissionRequestHostDeps = {
  /** `appendSystemEntryInSessionLane`: a passive transcript entry. */
  appendSystemEntry: (params: Parameters<PermissionRequestHost["appendPassive"]>[0]) => Promise<unknown>;
  /** `deliverSystemSessionInput`: a system turn into the chat. */
  deliverSystemSessionInput: (params: Parameters<PermissionRequestHost["deliverTurn"]>[0]) => Promise<unknown>;
  /** Durable store for pending requests across gateway restarts (omitted in hermetic unit tests). */
  store?: PermissionRequestPendingStore;
  log: Log;
};

const PENDING_STORE_VERSION = 1;
const PENDING_STORE_FILENAME = "permission-requests-pending.json";

export function resolvePermissionRequestsPendingPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(resolveStateDir(env), PENDING_STORE_FILENAME);
}

/**
 * File-backed store for pending permission requests. Uses atomic temp-file
 * rename with 0600 permissions so a gateway restart never drops a live card or
 * silences an expiry turn, and a corrupt file fails closed to empty.
 */
export function createFilePermissionRequestPendingStore(params?: {
  filePath?: string;
  log?: Pick<Log, "warn" | "error">;
}): PermissionRequestPendingStore {
  const filePath = params?.filePath ?? resolvePermissionRequestsPendingPath();
  return {
    load: () => {
      try {
        const raw = fs.readFileSync(filePath, "utf8");
        const parsed = JSON.parse(raw) as { version?: unknown; pending?: unknown };
        if (parsed?.version !== PENDING_STORE_VERSION || !Array.isArray(parsed.pending)) {
          params?.log?.warn(`ignoring malformed pending permission-request store at ${path.basename(filePath)}`);
          return [];
        }
        return parsed.pending as PermissionRequestRecord[];
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
          return [];
        }
        params?.log?.warn(`failed reading pending permission-request store: ${String(err)}`);
        return [];
      }
    },
    save: (pending) => {
      const dir = path.dirname(filePath);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const tmp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
      const payload = `${JSON.stringify({ version: PENDING_STORE_VERSION, pending }, null, 2)}\n`;
      try {
        fs.writeFileSync(tmp, payload, { encoding: "utf8", mode: 0o600 });
        fs.renameSync(tmp, filePath);
      } catch (err) {
        try {
          fs.unlinkSync(tmp);
        } catch {
          // Best-effort cleanup of the failed temp file.
        }
        throw err;
      }
    },
    clear: () => {
      try {
        fs.unlinkSync(filePath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
          throw err;
        }
      }
    },
  };
}

function bellKey(record: PermissionRequestRecord): string {
  return `${PERMISSION_REQUEST_ENTRY_TYPE}:${record.id}`;
}

/** The agent's own mode in the approvals file; everything else in the file is kept. */
function setAgentMode(agentId: string, mode: string): void {
  const file = loadExecApprovals();
  const agents = { ...file.agents };
  agents[agentId] = { ...agents[agentId], mode: mode as never };
  saveExecApprovals({ ...file, agents });
}

async function checkChange(
  target: PermissionRequestAgent,
  change: PermissionRequestChange,
  context?: PermissionRequestCheckContext,
): Promise<string | null> {
  if (change.kind === "tools") {
    if (change.profile) {
      return await agentTypeRequestRefusal(target.id, change.profile);
    }
    const unknown = [...change.allow, ...change.deny].find((tool) => !isKnownToolName(tool));
    if (unknown) {
      return `there is no tool "${unknown}"; find the right one with context_search (attach: ["tools"])`;
    }
    if (change.group !== undefined && !readToolGroup(change.group)) {
      return `there is no tool group "${change.group}"`;
    }
  }
  if (change.kind === "workspaces") {
    for (const workspaceId of change.share) {
      const workspace = await workspaceGet(workspaceId);
      if (!workspace?.localPath) {
        return `there is no workspace "${workspaceId}"`;
      }
    }
  }
  if (change.kind === "model-default") {
    // No card asks for a chain outside routing while the operator has not allowed agents to ask (canon/agent-model-choice.ts).
    if (change.setting === CHAT_ROUTE_SETTING && change.outsideRouting && !readAgentsMayAskOutsideRouting()) {
      return outsideRoutingClosed();
    }
    // The models tool resolved it a moment ago; asked again, so the card never names a model that cannot be set.
    const resolved = await resolveModelDefaultChange(change);
    return resolved.ok ? null : resolved.reason;
  }
  if (change.kind === "account-place") {
    // The card is the operator's own yes on the terms, as the last step of adding the account is: it is not behind
    // the switch for models outside routing.
    const unknown = (change.routingKinds ?? [change.routingKind]).find((kind) => !isRoutingKind(kind));
    return unknown ? `there is no routing kind "${unknown}"` : null;
  }
  if (change.kind === "model-allow") {
    if (!isRoutingKind(change.routingKind)) {
      return `there is no routing kind "${change.routingKind}"`;
    }
    const off = turnedOffRow(change.routingKind, change.rowKey);
    if (off) {
      return off;
    }
    // The operator's yes to a model that bills, asked by the runtime, as the account-place card is.
    if (change.accounts && !change.modelSwitch) {
      return null;
    }
    return readAgentsMayAskOutsideRouting() ? null : outsideRoutingClosed();
  }
  if (change.kind === "mcp-server") {
    // The whole check, with the agent's home and the registry, so the card never carries a server the apply would
    // refuse (agents/harness-mcp-own.ts). The registry has already held it to the asking agent itself.
    const { checkOwnMcpServer } = await import("../agents/harness-mcp-own.js");
    const checked = checkOwnMcpServer({ agentId: target.id, name: change.name, server: change.server });
    return checked.ok ? null : checked.reason;
  }
  if (change.kind === "harness-reach") {
    // The agent as it is now: still on the computer the card names and still changing only its folder there
    // (or, for an ordinary trusted agent, still eligible and not yet approved on that paired computer).
    const [{ checkHarnessReachRequest }, { getAgentHarness }, { readMachine }, { loadConfig }] = await Promise.all([
      import("../agents/agent-harness/reach-request.js"),
      import("../agents/agent-harness/store.js"),
      import("../machines/store.js"),
      import("../config/config.js"),
    ]);
    return checkHarnessReachRequest(target.id, change, {
      getHarness: getAgentHarness,
      readMachine,
      config: loadConfig,
    });
  }
  if (change.kind === "instructions-edit") {
    // Read again, so the card never asks for an edit already stale, and names the project as the runtime does.
    const { checkInstructionsEditChange } = await import("../instructions/edit-request.js");
    return await checkInstructionsEditChange(change);
  }
  if (change.kind === "account-billing") {
    // The account as it is now: a router or custom connection, billing as the card shows it
    // (gateway/owner-billing/request.ts). The card is the operator's yes on money, as account-place is.
    const { checkAccountBillingChange } = await import("../gateway/owner-billing/request.js");
    return checkAccountBillingChange(change);
  }
  if (change.kind === "trash-purge") {
    // The runtime's own reading of the scope, so the card names the project and counts the chats as the Trash
    // holds them, whatever raised it (agents/tools/sessions/trash-purge.ts).
    const { checkTrashPurgeChange } = await import("../agents/tools/sessions/trash-purge.js");
    return checkTrashPurgeChange(change);
  }
  if (change.kind === "share") {
    // A share card naming another chat's share, a nonexistent share, or a mismatched share name is refused before
    // any card is shown, not only when approved (sharing review note 20, T-60f4bbd30976).
    return checkShareRequestChange(change, context?.sessionKey);
  }
  if (change.kind === "model-pin" && change.routingKind && change.rowKey) {
    // One call of another kind (the one-call gate): a row turned off since stays refused, and no card asks while
    // the operator has not let agents ask. Whether it is used only when picked was read when the card was raised.
    const off = turnedOffRow(change.routingKind, change.rowKey);
    if (off) {
      return off;
    }
    return readAgentsMayAskOutsideRouting() ? null : outsideRoutingClosed();
  }
  if (change.kind === "model-pin") {
    // Asked again of the pin gate's own rule (the model's switch and its account's place for chat), so the card
    // never offers a pin nobody needs, and never turns one away that the gate would refuse: a model on an account
    // kept out of chat needs the card as much as a blocked one does. And no card asks while the operator has not
    // allowed agents to ask for models outside routing (canon/agent-model-choice.ts): the switch is theirs, and a
    // card is no way round it.
    if (readChatRowJudge()({ provider: change.provider, model: change.model }).routable) {
      return `${modelKey(change.provider, change.model)} is used automatically for chat, so it needs no approval to pin`;
    }
    return readAgentsMayAskOutsideRouting() ? null : outsideRoutingClosed();
  }
  if (change.kind === "outside-relay-targets") {
    const { checkOutsideRelayTargetsRequest } = await import("../agents/outside-relay-targets.js");
    return checkOutsideRelayTargetsRequest(target.id, change);
  }
  if (change.kind === "trusted-relay-hooks") {
    const { checkTrustedRelayHooksRequest } = await import("../agents/outside-relay-targets.js");
    return checkTrustedRelayHooksRequest(target.id, change);
  }
  return null;
}

/**
 * The refusal for allowing a model turned off for the kind, or undefined. Allowing it would turn it back on, which is
 * the operator's own act under Turned off on the kind's page: no card raises it, and approving a card raised before
 * the model was turned off keeps it off and says so on the card.
 */
function turnedOffRow(routingKind: string, rowKey: string): string | undefined {
  return isListedKind(routingKind) && isTurnedOffForKind(routingKind, rowKey)
    ? turnedOffRefusal(routingKind, rowKey)
    : undefined;
}

/** The yes to one Pay per use model on the accounts its card named that still hold, or nothing when none does. */
async function allowModelOnCardAccounts(
  change: Extract<PermissionRequestChange, { kind: "model-allow" }>,
  accounts: readonly ModelAllowAccount[],
): Promise<void> {
  const { routingKind, rowKey, provider, label } = change;
  if (!isRoutingKind(routingKind)) {
    throw new Error(`Nothing was changed: there is no routing kind "${routingKind}".`);
  }
  const written = await allowModelOnAccounts({
    accounts,
    provider,
    modelId: rowKey.slice(rowKey.indexOf("/") + 1),
    kind: routingKind,
    via: "model-allow",
  });
  if (written === "gone") {
    throw new PermissionRequestStaleError(
      `Nothing was changed. This model would no longer run on the ${accounts.length > 1 ? "accounts" : "account"} this card names. Try again in the chat: a new card will ask if it still needs your OK.`,
      "uses",
    );
  }
  if (written === "billing") {
    throw new PermissionRequestStaleError(
      `Nothing was changed: ${label}'s billing changed since this was asked. Try again in the chat: a new card will ask if it still needs your OK.`,
      "billing",
    );
  }
}

/** Why no card asks while the switch is off: it is the operator's, and a card is no way round it. */
function outsideRoutingClosed(): string {
  return `the operator has not allowed agents to ask to use models outside routing (${AGENTS_MAY_ASK_SWITCH_NAME} is off)`;
}

export function createPermissionRequestHost(deps: PermissionRequestHostDeps): PermissionRequestHost {
  return {
    describeAgent: async (agentId) => {
      const loaded = await readAgentEntryWithDefaults(agentId);
      if (!loaded) {
        return null;
      }
      return {
        id: agentId,
        // Its contact card's name (`agents/agent-name.ts`).
        name: agentNameFrom({ agentId, card: readAgentCardName(agentId) }),
        sandboxed: isEffectiveSandboxActive(loaded.entry, loaded.defaultSandbox),
        // An agent nobody was named for is main's to configure, by convention.
        ownerId: getAgentOwner(agentId) ?? "main",
      };
    },
    checkChange,
    apply: async (record, approval) => {
      const change = record.change;
      switch (change.kind) {
        case "mode":
          setAgentMode(record.targetId, change.mode);
          return;
        case "tools":
          if (change.profile) {
            await applyAgentTypeRequest(record.targetId, change.profile, deps.log);
            return;
          }
          await applyAgentToolRequest(
            record.targetId,
            { ...(change.group ? { group: change.group } : {}), allow: change.allow, deny: change.deny },
            deps.log,
          );
          return;
        case "workspaces":
          await applyWorkspaceShares({
            agentId: record.targetId,
            share: change.share,
            unshare: change.unshare,
            sharedBy: record.requesterId,
          });
          return;
        case "sandbox-admin":
          await setSandboxAdminRights(record.targetId, change.enabled);
          return;
        case "model-default":
          await applyModelDefaultChange(change);
          return;
        case "model-pin":
          // One pin of this model may use the yes, soon: the pin writer spends it (agents/model-pin-approval.ts).
          // A one-call card's yes is that call's, under its own key, held by the chat that asked, or by its agent
          // when the card names no chat, so no other agent can spend it (agents/one-call-grant.ts).
          grantModelPin(
            change.routingKind && change.rowKey
              ? oneCallGrantKey(change.routingKind, change.rowKey, record.sessionKey ?? `agent:${record.requesterId}`)
              : modelKey(change.provider, change.model),
            Date.now() + MODEL_PIN_GRANT_TTL_MS,
          );
          return;
        case "model-allow": {
          // A model turned off since the card was raised stays off: the answer fails with the refusal, which the
          // card shows, and nothing is written.
          const off = turnedOffRow(change.routingKind, change.rowKey);
          if (off) {
            throw new Error(`Nothing was changed. ${off}`);
          }
          const routingKind = change.routingKind;
          if (change.accounts && !change.modelSwitch) {
            await allowModelOnCardAccounts(change, change.accounts);
            return;
          }
          // Place the matching account before writing the allow switch so a refusal leaves both unchanged.
          if (isRoutingKind(routingKind)) {
            // The account's window and card read their places again, as after the page's own allow.
            const readPlacesAgain = () => {
              forgetProviderOrders();
              emitCatalogChanged("permission.model-allow");
            };
            const placedAccount = await placeAccountForAllowedModel({
              ...allowedModelOfRow(change.provider, routingKind, change.rowKey),
              via: "model-allow",
              card: { accountGoesOn: change.accountGoesOn },
              ...(change.accounts ? { named: change.accounts } : {}),
              commit: () => {
                setModelSwitch(routingKind, change.rowKey, "always");
              },
            }).catch((error: unknown) => {
              if (error instanceof AccountsNotSavedError) {
                // The account may have stayed on: an open page has to show that, since the message sends the person there.
                readPlacesAgain();
              }
              if (error instanceof AllowedModelCardStaleError) {
                throw new PermissionRequestStaleError(error.message, "uses");
              }
              if (error instanceof NamedAccountsChangedError) {
                throw new PermissionRequestStaleError(
                  `Nothing was changed. This model would no longer run on the ${error.several ? "accounts" : "account"} this card names. Tell the agent to ask again.`,
                  "uses",
                );
              }
              throw error instanceof ModelBillingChangedError
                ? new PermissionRequestStaleError(
                    `Nothing was changed: ${change.label}'s billing changed since this was asked. Tell the agent to ask again.`,
                    "billing",
                  )
                : error;
            });
            if (placedAccount) {
              readPlacesAgain();
            }
          }
          return;
        }
        case "account-place": {
          // As the last step of adding the account writes it, or its Used for switches once that step is closed.
          const kinds = (change.routingKinds ?? [change.routingKind]).filter(isRoutingKind);
          const accountPlan = change.planQuestion ? approval?.accountPlan : undefined;
          if (change.planQuestion && accountPlan === undefined) {
            throw new Error(
              `Nothing was changed: first say whether this account ${change.planQuestion.words?.asks ?? "is on a plan"}. If the card doesn't ask, reload the page.`,
            );
          }
          // Only the uses the card names for the answer given go on, which can be none.
          const answered = accountPlan ? change.planQuestion?.onKinds : change.planQuestion?.offKinds;
          const switching = answered ? kinds.filter((kind) => answered.includes(kind)) : kinds;
          const { switchOnAccountUses } = await import("../gateway/server-methods/providers-places.js");
          const written = await switchOnAccountUses(change.profileId, switching, {
            phrase: change.phrase,
            ...(accountPlan !== undefined ? { accountPlan } : {}),
            ...(change.endsTrial ? { endsTrial: true } : {}),
          });
          if (written === "gone") {
            throw new Error(`Nothing was changed: the account ${change.label} is no longer connected.`);
          }
          if (written === "billing") {
            throw new PermissionRequestStaleError(
              `Nothing was changed: ${change.label}'s billing changed since this was asked. Tell the agent to ask again.`,
              "billing",
            );
          }
          if (written === "uses") {
            throw new PermissionRequestStaleError(
              `Nothing was changed: what ${change.label} can be used for changed since this was asked. Tell the agent to ask again.`,
              "uses",
            );
          }
          if (written === "trial") {
            throw new PermissionRequestStaleError(
              `Nothing was changed: using ${change.label} for chat would now end your Player One free trial, which this card didn't say. Tell the agent to ask again.`,
              "uses",
            );
          }
          // The settled card says what was answered.
          return accountPlan !== undefined ? { outcomeData: { accountPlan } } : undefined;
        }
        case "account-billing": {
          // Through the one shared path, as the agent's change the operator allowed; a setting that changed since the
          // card was raised writes nothing and the card says so.
          const { applyAccountBillingRequest } = await import("../gateway/owner-billing/request.js");
          await applyAccountBillingRequest(change, record);
          return;
        }
        case "memory": {
          // The memory providers write it as the page would (memory-providers/accounts/requests.ts); a copy
          // reports its end into the chat that asked.
          const { applyMemoryRequest } = await import("../memory-providers/accounts/requests.js");
          await applyMemoryRequest(change, record.sessionKey ? { sessionKey: record.sessionKey } : {});
          return;
        }
        case "harness-pool": {
          // Added as the page adds it, with the card as the operator's yes; one that is gone or bills another way
          // than the card said changes nothing (gateway/harness-pool/edits.ts).
          const { applyHarnessPoolRequest } = await import("../gateway/harness-pool/request.js");
          applyHarnessPoolRequest(change);
          return;
        }
        case "harness-binding": {
          // Global Mode 1 (poolId, routingProfile) or Mode 2 (quotaHoldPercent) binding approved on a card.
          const { applyHarnessBindingRequest } = await import("../gateway/harness-pool/request.js");
          return applyHarnessBindingRequest(change);
        }
        case "trash-purge": {
          // Exactly what the card counted, or nothing when the Trash changed since; how it ended rides the answer.
          const { applyTrashPurgeRequest } = await import("../agents/tools/sessions/trash-purge.js");
          return await applyTrashPurgeRequest(change);
        }
        case "share":
          // The sharing service applies it under this decision's authority (D7, D8).
          return await applyShareRequest(record, change, approval);
        case "mcp-server": {
          // Into the agent's own list, checked again as it is now, with the card beside it; never mcp.servers.
          const { applyMcpServerRequest } = await import("../agents/harness-mcp-own.js");
          await applyMcpServerRequest({ agentId: record.targetId, requestId: record.id, change });
          return;
        }
        case "harness-reach": {
          // Checked again as the agent is now and written as the operator's own change; a stale card changes nothing.
          const [{ applyHarnessReachRequest }, { defaultHarnessUpdateDeps }] = await Promise.all([
            import("../agents/agent-harness/reach-request.js"),
            import("../agents/agent-harness/update-deps.js"),
          ]);
          await applyHarnessReachRequest(
            {
              agentId: record.targetId,
              change,
              ...(record.resolvedBy ? { resolvedBy: record.resolvedBy } : {}),
              requestId: record.id,
            },
            defaultHarnessUpdateDeps(),
          );
          return;
        }
        case "instructions-edit": {
          // Exactly the card's text, through the instruction store, or nothing when the file changed since.
          const { applyInstructionsEditRequest } = await import("../instructions/edit-request.js");
          await applyInstructionsEditRequest(change);
          return;
        }
        case "pool-assign": {
          // Cross-payer pool assignment approved by the operator on the card (D-1203).
          const { applyPoolAssignRequest } = await import("../agents/routing/pool-assign-request.js");
          await applyPoolAssignRequest(change, {
            actor: { sessionKey: record.sessionKey, requesterId: record.requesterId },
          });
          return;
        }
        case "outside-relay-targets": {
          // Per-agent outside relay targets approved by the operator on the card (T-1210).
          const { applyOutsideRelayTargetsRequest } = await import("../agents/outside-relay-targets.js");
          await applyOutsideRelayTargetsRequest({ agentId: record.targetId, change });
          return;
        }
        case "trusted-relay-hooks": {
          // Per-agent trusted relay hooks approved by the operator on the card (T-1210).
          const { applyTrustedRelayHooksRequest } = await import("../agents/outside-relay-targets.js");
          await applyTrustedRelayHooksRequest({ agentId: record.targetId, change });
          return;
        }
        default: {
          // Every kind the canon knows has its apply here; a new kind without one fails to compile.
          const unhandled: never = change;
          throw new Error(`This kind of request cannot be applied here: ${JSON.stringify(unhandled)}`);
        }
      }
    },
    appendPassive: async (params) => await deps.appendSystemEntry(params),
    deliverTurn: async (params) => await deps.deliverSystemSessionInput(params),
    ringBell: async (record) =>
      await askOperator({
        question: record.question,
        context: [record.reason, "Answer it on the card in the chat that asked."].filter(Boolean).join("\n\n"),
        source: { kind: "agent", agentId: record.requesterId, sessionKey: record.sessionKey },
        urgency: "normal",
        expectReply: false,
        dedupeKey: bellKey(record),
      }),
    clearBell: async (record, status) =>
      await cancelOperatorRequestByDedupeKey({
        dedupeKey: bellKey(record),
        reason:
          status === "expired"
            ? "expired"
            : status === "denied"
              ? "declined on the card"
              : status === "withdrawn"
                ? WITHDRAWN_BY_ASKING_CHAT_REASON
                : "answered on the card",
        notifyReplyTarget: false,
      }),
    resolveNoticeOrigin: ({ sessionKey, callerOrigin }) =>
      callerOrigin !== undefined
        ? narrowNoticeOriginForSession({ sessionKey, origin: callerOrigin })
        : runtimeNoticeOriginForSession({ sessionKey }),
    ...(deps.store ? { store: deps.store } : {}),
    log: deps.log,
  };
}
