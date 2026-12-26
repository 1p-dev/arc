import { resolveSandboxRuntimeStatus } from "../../agents/sandbox/runtime-status.js";
import { appCannotApproveLimitReset, appResolverName } from "../../apps/permissions/index.js";
import { loadConfig } from "../../config/config.js";
import { presentExecApprovalInChat, settleExecApprovalInChat } from "../../infra/exec-approval-chat.js";
import { renderExecApprovalRequestForClients } from "../../infra/exec-approval-client-payload.js";
import {
  renderExecApprovalCommandText,
  sanitizeExecApprovalDisplayText,
} from "../../infra/exec-approval-command-display.js";
import type { ExecApprovalForwarder } from "../../infra/exec-approval-forwarder.js";
import {
  EXEC_APPROVAL_ALWAYS_NOT_KEPT_MESSAGE,
  EXEC_APPROVAL_APP_CANNOT_APPROVE_MESSAGE,
  execApprovalDeleteTargets,
} from "../../infra/exec-approval-reply.js";
import {
  DEFAULT_EXEC_APPROVAL_TIMEOUT_MS,
  loadExecApprovals,
  resolveExecPermissionMode,
  type ExecApprovalDecision,
  type ExecApprovalRequestPayload,
} from "../../infra/exec-approvals.js";
import { allowAlwaysPersistsFor } from "../../infra/exec-inline-eval.js";
import {
  buildSystemRunApprovalBinding,
  buildSystemRunApprovalEnvBinding,
} from "../../infra/system-run-approval-binding.js";
import { resolveSystemRunApprovalRequestContext } from "../../infra/system-run-approval-context.js";
import type { ExecApprovalManager } from "../exec-approval-manager.js";
import { DISCORD_EXEC_APPROVALS_CLIENT_DISPLAY_NAME } from "../operator-approvals-client.js";
import { GATEWAY_CLIENT_IDS, normalizeGatewayClientId } from "../protocol/client-info.js";
import {
  ErrorCodes,
  errorShape,
  formatValidationErrors,
  validateExecApprovalRequestParams,
  validateExecApprovalResolveParams,
} from "../protocol/index.js";
import { appendSystemEntryInSessionLane } from "../system-entry.js";
import { isDirectOwnerOperatorCaller } from "./agent-config-writer.js";
import { consumeDirectOperatorApproval } from "./operator-exec-approval.js";
import type { GatewayRequestHandlers, RespondFn } from "./types.js";

/**
 * What a resolve says about an id the pending map does not hold.
 *
 * There are two of those and they are not the same event. An id that expired is
 * a request the operator was too late for: the command was not run, and saying
 * so is the whole answer. An id nobody ever raised is a client bug or a stale
 * link, and it keeps the protocol-level refusal it always had.
 *
 * The expired case answers on the payload carrier -- `{ error, message, ... }`
 * -- because it is a deliberate refusal with a field beside it (`expiredAtMs`,
 * which the operator's clock turns into "expired at 14:32"), and that is the
 * shape a deliberate refusal takes here. See the reading rule in
 * `gateway/protocol/schema/error-codes.ts`.
 */
export const EXEC_APPROVAL_EXPIRED_ERROR = "approval_expired";
const EXEC_APPROVAL_EXPIRED_MESSAGE =
  "This approval expired and the command was not run. Ask the agent to run it again.";
const EXEC_APPROVAL_UNKNOWN_MESSAGE = "unknown or expired approval id";
const TAKE_ON_CARD_RESTARTED_MESSAGE = "This card expired: Arc restarted. Nothing was changed. Ask the agent again.";

/**
 * Under a permission mode the request and resolution entries are the card's
 * alone (private-repo/1p/plans/exec-approvals/sections/01-the-modes.md, decision 9): the
 * agent already has its one-line pending result and gets the outcome in the
 * follow-up, and a third telling is the approval chatter the operator asked to
 * be rid of. A paired computer keeps its own rules, so its entries stay.
 */
function approvalEntriesAreCardOnly(
  request: {
    host?: string | null;
    agentId?: string | null;
    sessionKey?: string | null;
    askSessionKey?: string | null;
  },
  sessionSandboxed: (sessionKey: string) => boolean,
): boolean {
  // Raised in the operator's chat for a teammate: that chat's agent did not
  // ask, so nothing about it is that agent's to read.
  if (request.askSessionKey) {
    return true;
  }
  // A sandboxed session's card quotes what the operator is asked, which may
  // name an account by its owner: the agent reads its own answer and the note
  // after the card instead, never the card's line.
  const sessionKey = request.sessionKey?.trim();
  if (sessionKey) {
    try {
      if (sessionSandboxed(sessionKey)) {
        return true;
      }
    } catch {
      // Unknown reads as sandboxed. The asking agent still gets its answer: the tool's own result, or the note sent
      // after the card, neither of which is one of these entries.
      return true;
    }
  }
  if (request.host === "node") {
    return false;
  }
  try {
    return resolveExecPermissionMode(loadExecApprovals(), request.agentId ?? undefined) !== null;
  } catch {
    return false;
  }
}

/**
 * What the approval card asks, as the exec host described it: the programs
 * not allowed yet ("Can Nova use Python and rsync?"), a recursive forced delete
 * and what it would remove ("Can Nova delete build/?"), and the agent's
 * permission mode for the card's link. The delete targets are read off the
 * rendered command, never the raw one, because they are shown and stored.
 */
function approvalCardFacts(
  params: {
    programs?: unknown;
    recursiveForceDelete?: unknown;
    permissionMode?: unknown;
    openCommand?: unknown;
    limitReset?: ExecApprovalRequestPayload["limitReset"];
    operatorOnly?: unknown;
    turnOn?: ExecApprovalRequestPayload["turnOn"];
  },
  renderedCommand: string,
): Pick<
  ExecApprovalRequestPayload,
  | "programs"
  | "recursiveForceDelete"
  | "deleteTargets"
  | "permissionMode"
  | "openCommand"
  | "limitReset"
  | "operatorOnly"
  | "turnOn"
> {
  const programs = Array.isArray(params.programs)
    ? params.programs.filter((program): program is string => typeof program === "string" && program.trim() !== "")
    : [];
  const recursiveForceDelete = params.recursiveForceDelete === true;
  // The rendered command ends with the hash that names it (`[#caabe5a0]`),
  // which is no part of the line and no target.
  const deleteTargets = recursiveForceDelete ? execApprovalDeleteTargets(renderedCommand) : [];
  const permissionMode = typeof params.permissionMode === "string" ? params.permissionMode.trim() : "";
  return {
    ...(programs.length > 0 ? { programs } : {}),
    ...(recursiveForceDelete ? { recursiveForceDelete: true } : {}),
    ...(deleteTargets.length > 0 ? { deleteTargets } : {}),
    ...(permissionMode ? { permissionMode } : {}),
    // Only from the request, and only when it said true: a take-on card.
    ...(params.openCommand === true ? { openCommand: true } : {}),
    // Checked against its schema with the request, and only ever on a take-on card.
    ...(params.openCommand === true && params.limitReset ? { limitReset: params.limitReset } : {}),
    ...(params.openCommand === true && params.operatorOnly === true ? { operatorOnly: true } : {}),
    ...(params.openCommand === true && params.turnOn ? { turnOn: params.turnOn } : {}),
  };
}

/** The same facts on a transcript entry, for the card to read after a reload. */
function cardFactsData(request: ExecApprovalRequestPayload): Record<string, unknown> {
  return {
    ...(request.programs && request.programs.length > 0 ? { programs: request.programs } : {}),
    ...(request.recursiveForceDelete ? { recursiveForceDelete: true } : {}),
    ...(request.deleteTargets && request.deleteTargets.length > 0 ? { deleteTargets: request.deleteTargets } : {}),
    ...(request.permissionMode ? { permissionMode: request.permissionMode } : {}),
    ...(request.openCommand === true ? { openCommand: true } : {}),
    ...(request.limitReset ? { limitReset: request.limitReset } : {}),
    ...(request.operatorOnly === true ? { operatorOnly: true } : {}),
    ...(request.turnOn ? { turnOn: request.turnOn } : {}),
  };
}

export function createExecApprovalHandlers(
  manager: ExecApprovalManager,
  opts?: {
    forwarder?: ExecApprovalForwarder;
    appendSystemEntry?: typeof appendSystemEntryInSessionLane;
    /** Whether a session's runs are sandboxed. From the live configuration by default. */
    sessionSandboxed?: (sessionKey: string) => boolean;
  },
): GatewayRequestHandlers {
  const appendSystemEntry = opts?.appendSystemEntry ?? appendSystemEntryInSessionLane;
  const sessionSandboxed =
    opts?.sessionSandboxed ??
    ((sessionKey: string) => resolveSandboxRuntimeStatus({ cfg: loadConfig(), sessionKey }).sandboxed);
  const refuseUnresolvableId = (respond: RespondFn, id: string): void => {
    const expired = manager.lookupExpiredId(id);
    if (expired) {
      respond(false, {
        error: EXEC_APPROVAL_EXPIRED_ERROR,
        message: expired.restarted ? TAKE_ON_CARD_RESTARTED_MESSAGE : EXEC_APPROVAL_EXPIRED_MESSAGE,
        expiredAtMs: expired.expiredAtMs,
      });
      return;
    }
    respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, EXEC_APPROVAL_UNKNOWN_MESSAGE));
  };
  const queueSystemEntry = (
    context: {
      logGateway?: {
        warn?: (message: string) => void;
      };
    },
    params: Parameters<typeof appendSystemEntry>[0],
  ): void => {
    void appendSystemEntry(params)
      .then((result) => {
        if (!result.ok) {
          context.logGateway?.warn?.(`exec approvals: system entry skipped: ${result.error ?? "unknown error"}`);
        }
      })
      .catch((error) => {
        context.logGateway?.warn?.(`exec approvals: system entry failed: ${String(error)}`);
      });
  };

  return {
    "exec.approval.list": ({ params, respond }) => {
      if (!params || typeof params !== "object" || Array.isArray(params) || Object.keys(params).length > 0) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "exec.approval.list takes no parameters"));
        return;
      }
      // Pending AND expired, in one list. An expired entry stays for the hour
      // the gateway keeps its name, marked, because the operator arriving after
      // the fact is exactly the person asking "the agent says it asked me and I
      // never saw a prompt" (finding 3 of the 0.3.206 probe: two minutes after
      // a card expired this answered `[]`). The mark is what keeps the pending
      // count honest on the client.
      const listed = [
        ...manager.listPending().map((record) => ({
          id: record.id,
          request: renderExecApprovalRequestForClients(record.request),
          createdAtMs: record.createdAtMs,
          expiresAtMs: record.expiresAtMs,
        })),
        ...manager.listExpired().map((record) => ({
          id: record.id,
          // Already the publishable copy: the ledger renders on the way in.
          request: record.request,
          createdAtMs: record.createdAtMs,
          expiresAtMs: record.expiresAtMs,
          expired: true as const,
          expiredAtMs: record.expiredAtMs,
        })),
      ].toSorted((left, right) => left.createdAtMs - right.createdAtMs);
      respond(true, { approvals: listed }, undefined);
    },
    "exec.approval.request": async ({ params, respond, context, client }) => {
      if (!validateExecApprovalRequestParams(params)) {
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.INVALID_REQUEST,
            `invalid exec.approval.request params: ${formatValidationErrors(validateExecApprovalRequestParams.errors)}`,
          ),
        );
        return;
      }
      const p = params as {
        id?: string;
        command: string;
        commandArgv?: string[];
        env?: Record<string, string>;
        cwd?: string;
        systemRunPlan?: unknown;
        nodeId?: string;
        host?: string;
        security?: string;
        ask?: string;
        agentId?: string;
        resolvedPath?: string;
        alwaysAllowPersists?: boolean;
        programs?: string[];
        recursiveForceDelete?: boolean;
        permissionMode?: string;
        openCommand?: boolean;
        limitReset?: ExecApprovalRequestPayload["limitReset"];
        operatorOnly?: boolean;
        turnOn?: ExecApprovalRequestPayload["turnOn"];
        sessionKey?: string;
        turnSourceChannel?: string;
        turnSourceTo?: string;
        turnSourceAccountId?: string;
        turnSourceThreadId?: string | number;
        turnSourceOwner?: boolean;
        askSessionKey?: string;
        timeoutMs?: number;
        twoPhase?: boolean;
      };
      const twoPhase = p.twoPhase === true;
      const timeoutMs = typeof p.timeoutMs === "number" ? p.timeoutMs : DEFAULT_EXEC_APPROVAL_TIMEOUT_MS;
      const explicitId = typeof p.id === "string" && p.id.trim().length > 0 ? p.id.trim() : null;
      const host = typeof p.host === "string" ? p.host.trim() : "";
      const nodeId = typeof p.nodeId === "string" ? p.nodeId.trim() : "";
      const approvalContext = resolveSystemRunApprovalRequestContext({
        host,
        command: p.command,
        commandArgv: p.commandArgv,
        systemRunPlan: p.systemRunPlan,
        cwd: p.cwd,
        agentId: p.agentId,
        sessionKey: p.sessionKey,
      });
      const effectiveCommandArgv = approvalContext.commandArgv;
      const effectiveCwd = approvalContext.cwd;
      const effectiveAgentId = approvalContext.agentId;
      const effectiveSessionKey = approvalContext.sessionKey;
      const effectiveCommandText = approvalContext.commandText;
      if (host === "node" && !nodeId) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "nodeId is required for host=node"));
        return;
      }
      if (host === "node" && !approvalContext.plan) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "systemRunPlan is required for host=node"));
        return;
      }
      if (!effectiveCommandText) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "command is required"));
        return;
      }
      if (host === "node" && (!Array.isArray(effectiveCommandArgv) || effectiveCommandArgv.length === 0)) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "commandArgv is required for host=node"));
        return;
      }
      // The chat the card goes into when it is not the run's own: the
      // operator's chat that started a teammate. The run's own key stays
      // `sessionKey`, which the binding, the forwarders and the audit read.
      const askSessionKey = typeof p.askSessionKey === "string" ? p.askSessionKey.trim() : "";
      const envBinding = buildSystemRunApprovalEnvBinding(p.env);
      const systemRunBinding =
        host === "node"
          ? buildSystemRunApprovalBinding({
              argv: effectiveCommandArgv,
              cwd: effectiveCwd,
              agentId: effectiveAgentId,
              sessionKey: effectiveSessionKey,
              env: p.env,
            })
          : null;
      if (explicitId && manager.getSnapshot(explicitId)) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "approval id already pending"));
        return;
      }
      const baseRequest = {
        // Rendered once, here, where the raw command enters the record (#682).
        // Everything downstream -- the transcript entries below, the broadcast,
        // the operator inbox, the channel forwarders -- reads these two fields,
        // so this is the only place the redaction has to hold.
        //
        // A take-on card (`openCommand`, `agents/tools/policy/take-on-card.ts`) is not a command but the runtime's own
        // sentence with the work it would send, already escaped (`card-text.ts`): it is shown as written, nothing in it
        // masked, since the operator must see every word the harness would get (the Arc lead, 27 Nov 2026 13:55).
        command:
          p.openCommand === true
            ? sanitizeExecApprovalDisplayText(effectiveCommandText)
            : renderExecApprovalCommandText(effectiveCommandText),
        commandPreview:
          host === "node" || p.openCommand === true || !approvalContext.commandPreview
            ? undefined
            : renderExecApprovalCommandText(approvalContext.commandPreview),
        commandArgv: host === "node" ? undefined : effectiveCommandArgv,
        envKeys: envBinding.envKeys.length > 0 ? envBinding.envKeys : undefined,
        systemRunBinding: systemRunBinding?.binding ?? null,
        systemRunPlan: approvalContext.plan,
        cwd: effectiveCwd ?? null,
        nodeId: host === "node" ? nodeId : null,
        host: host || null,
        security: p.security ?? null,
        ask: p.ask ?? null,
        agentId: effectiveAgentId ?? null,
        resolvedPath: p.resolvedPath ?? null,
        // The exec host's own answer when it gave one: it parsed the whole
        // command and knows what the write would keep. The first program alone
        // cannot say, and an unparsed command has none, which read as "will
        // persist" (#792).
        alwaysAllowPersists:
          typeof p.alwaysAllowPersists === "boolean"
            ? p.alwaysAllowPersists
            : allowAlwaysPersistsFor({ security: p.security, resolvedPath: p.resolvedPath }),
        sessionKey: effectiveSessionKey ?? null,
        turnSourceChannel: typeof p.turnSourceChannel === "string" ? p.turnSourceChannel.trim() || null : null,
        turnSourceTo: typeof p.turnSourceTo === "string" ? p.turnSourceTo.trim() || null : null,
        turnSourceAccountId: typeof p.turnSourceAccountId === "string" ? p.turnSourceAccountId.trim() || null : null,
        turnSourceThreadId: p.turnSourceThreadId ?? null,
        ...(p.turnSourceOwner === true ? { turnSourceOwner: true } : {}),
        ...(askSessionKey ? { askSessionKey } : {}),
      };
      const request = {
        ...baseRequest,
        ...approvalCardFacts(p, baseRequest.commandPreview || baseRequest.command),
      };
      const record = manager.create(request, timeoutMs, explicitId);
      record.requestedByConnId = client?.connId ?? null;
      record.requestedByDeviceId = client?.connect?.device?.id ?? null;
      record.requestedByClientId = client?.connect?.client?.id ?? null;
      // Use register() to synchronously add to pending map before sending any response.
      // This ensures the approval ID is valid immediately after the "accepted" response.
      let decisionPromise: Promise<import("../../infra/exec-approvals.js").ExecApprovalDecision | null>;
      try {
        decisionPromise = manager.register(record, timeoutMs);
      } catch (err) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, `registration failed: ${String(err)}`));
        return;
      }
      // The record keeps the raw plan, because the node.invoke guard reads it
      // back to re-bind the approved run; everything that PUBLISHES gets this
      // rendered copy instead (#687).
      const clientRequest = renderExecApprovalRequestForClients(record.request);
      context.broadcast(
        "exec.approval.requested",
        {
          id: record.id,
          request: clientRequest,
          createdAtMs: record.createdAtMs,
          expiresAtMs: record.expiresAtMs,
        },
        { dropIfSlow: true },
      );
      const cardSessionKey = askSessionKey || effectiveSessionKey;
      if (cardSessionKey) {
        const command = request.commandPreview || request.command;
        const cardOnly = approvalEntriesAreCardOnly(request, sessionSandboxed);
        queueSystemEntry(context, {
          sessionKey: cardSessionKey,
          type: "exec-approval",
          text: `Command approval requested: ${command}`,
          severity: "warn",
          rollupKey: `exec-approval:${record.id}`,
          modelContextLimit: 1,
          data: {
            source: "exec-approval",
            event: "requested",
            approvalId: record.id,
            command,
            cwd: request.cwd,
            agentId: request.agentId,
            host: request.host,
            // What an "Always allow" answer needs to be honest on the card: the
            // policy (only `allowlist` has anything durable to write) and the
            // program the allow-always would add to the agent's allowed list.
            security: request.security,
            resolvedPath: request.resolvedPath,
            // ...and whether that write would happen at all, as the record
            // holds it: the exec host's own answer when it gave one, so the
            // button can never promise a standing answer the approval path
            // then declines to keep (#792).
            alwaysAllowPersists: request.alwaysAllowPersists,
            expiresAtMs: record.expiresAtMs,
            ...cardFactsData(request),
            ...(cardOnly ? { cardOnly: true } : {}),
          },
          idempotencyKey: `exec-approval:${record.id}:requested`,
        });
      }
      const hasExecApprovalClients = context.hasExecApprovalClients?.() ?? false;
      // The operator's own turn on a channel with buttons: the question goes
      // into that chat (infra/exec-approval-chat.ts), which is a route to an
      // answer even when no approval client is connected.
      let forwarded = presentExecApprovalInChat({
        id: record.id,
        request: clientRequest,
        createdAtMs: record.createdAtMs,
        expiresAtMs: record.expiresAtMs,
      });
      if (opts?.forwarder) {
        try {
          forwarded =
            (await opts.forwarder.handleRequested({
              id: record.id,
              request: clientRequest,
              createdAtMs: record.createdAtMs,
              expiresAtMs: record.expiresAtMs,
            })) || forwarded;
        } catch (err) {
          context.logGateway?.error?.(`exec approvals: forward request failed: ${String(err)}`);
        }
      }

      if (!hasExecApprovalClients && !forwarded) {
        manager.expire(record.id, "no-approval-route");
        respond(
          true,
          {
            id: record.id,
            decision: null,
            createdAtMs: record.createdAtMs,
            expiresAtMs: record.expiresAtMs,
          },
          undefined,
        );
        return;
      }

      // Only send immediate "accepted" response when twoPhase is requested.
      // This preserves single-response semantics for existing callers.
      if (twoPhase) {
        respond(
          true,
          {
            status: "accepted",
            id: record.id,
            createdAtMs: record.createdAtMs,
            expiresAtMs: record.expiresAtMs,
          },
          undefined,
        );
      }

      const decision = await decisionPromise;
      // Send final response with decision for callers using expectFinal:true.
      respond(
        true,
        {
          id: record.id,
          decision,
          createdAtMs: record.createdAtMs,
          expiresAtMs: record.expiresAtMs,
        },
        undefined,
      );
    },
    "exec.approval.waitDecision": async ({ params, respond }) => {
      const p = params as { id?: string };
      const id = typeof p.id === "string" ? p.id.trim() : "";
      if (!id) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "id is required"));
        return;
      }
      const decisionPromise = manager.awaitDecision(id);
      if (!decisionPromise) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "approval expired or not found"));
        return;
      }
      // Capture snapshot before await (entry may be deleted after grace period)
      const snapshot = manager.getSnapshot(id);
      const decision = await decisionPromise;
      // Return decision (can be null on timeout) - let clients handle via askFallback
      respond(
        true,
        {
          id,
          decision,
          createdAtMs: snapshot?.createdAtMs,
          expiresAtMs: snapshot?.expiresAtMs,
        },
        undefined,
      );
    },
    "exec.approval.resolve": async ({ params, respond, client, context }) => {
      if (!validateExecApprovalResolveParams(params)) {
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.INVALID_REQUEST,
            `invalid exec.approval.resolve params: ${formatValidationErrors(validateExecApprovalResolveParams.errors)}`,
          ),
        );
        return;
      }
      const p = params as { id: string; decision: string; viaApp?: boolean };
      const decision = p.decision as ExecApprovalDecision;
      if (decision !== "allow-once" && decision !== "allow-always" && decision !== "deny") {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "invalid decision"));
        return;
      }
      const resolvedId = manager.lookupPendingId(p.id);
      if (resolvedId.kind === "none") {
        refuseUnresolvableId(respond, p.id);
        return;
      }
      if (resolvedId.kind === "ambiguous") {
        const candidates = resolvedId.ids.slice(0, 3).join(", ");
        const remainder = resolvedId.ids.length > 3 ? ` (+${resolvedId.ids.length - 3} more)` : "";
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.INVALID_REQUEST,
            `ambiguous approval id prefix; matches: ${candidates}${remainder}. Use the full id.`,
          ),
        );
        return;
      }
      const approvalId = resolvedId.id;
      const snapshot = manager.getSnapshot(approvalId);
      // Always where it would not be kept is refused, and the approval stays
      // open for Once or No: taking it as Once would run the command while the
      // answer said something else.
      if (decision === "allow-always" && snapshot?.request.alwaysAllowPersists === false) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, EXEC_APPROVAL_ALWAYS_NOT_KEPT_MESSAGE));
        return;
      }
      // Using a limit reset can't be undone and needs the operator's own yes: an app could start the turn that asks and
      // then answer it. Its no is taken, and the card stays open for the operator.
      if (snapshot?.request.limitReset && decision !== "deny" && appCannotApproveLimitReset(client, p.viaApp)) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, EXEC_APPROVAL_APP_CANNOT_APPROVE_MESSAGE));
        return;
      }
      if (snapshot?.request.operatorOnly && decision !== "deny") {
        if (appCannotApproveLimitReset(client, p.viaApp)) {
          respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, EXEC_APPROVAL_APP_CANNOT_APPROVE_MESSAGE));
          return;
        }
        const isLoopbackOperatorApproval =
          Boolean(client?.connect?.client) &&
          !client?.internal?.localRuntimeCapability &&
          !client?.internal?.apiKeyCaller &&
          !client?.internal?.platformCaller &&
          normalizeGatewayClientId(client?.connect?.client?.id) === GATEWAY_CLIENT_IDS.GATEWAY_CLIENT &&
          typeof client?.connect?.client?.displayName === "string" &&
          (client.connect.client.displayName.startsWith("Chat approval (") ||
            client.connect.client.displayName === DISCORD_EXEC_APPROVALS_CLIENT_DISPLAY_NAME);
        const directOperatorApproved =
          isDirectOwnerOperatorCaller(client) ||
          client?.internal?.operatorDirectApproval === true ||
          (isLoopbackOperatorApproval &&
            consumeDirectOperatorApproval({
              id: p.id,
              decision,
              displayName: client.connect.client.displayName!,
            }));
        if (!directOperatorApproved) {
          respond(
            false,
            undefined,
            errorShape(ErrorCodes.INVALID_REQUEST, "only the operator can approve this card in Arc"),
          );
          return;
        }
      }
      // An app's approval is marked with the app it came from (`appResolverName`).
      const resolvedBy = appResolverName(client) ?? client?.connect?.client?.displayName ?? client?.connect?.client?.id;
      const ok = manager.resolve(approvalId, decision, resolvedBy ?? null);
      if (!ok) {
        // The timeout can fire between the lookup and the resolve, so this is
        // the same two-way answer as above, not a second kind of failure.
        refuseUnresolvableId(respond, approvalId);
        return;
      }
      // Same rule on the way out as on the way in (#687): the resolved event
      // repeats the request, so it repeats the rendered copy, not the record.
      const clientRequest = snapshot?.request ? renderExecApprovalRequestForClients(snapshot.request) : undefined;
      context.broadcast(
        "exec.approval.resolved",
        { id: approvalId, decision, resolvedBy, ts: Date.now(), request: clientRequest },
        { dropIfSlow: true },
      );
      const requestSnapshot = snapshot?.request;
      // Into the chat the card was raised in, which is the run's own unless
      // the operator's chat was asked for a teammate.
      const sessionKey = (requestSnapshot?.askSessionKey || requestSnapshot?.sessionKey)?.trim();
      if (requestSnapshot && sessionKey) {
        const command = requestSnapshot.commandPreview || requestSnapshot.command;
        const approved = decision === "allow-once" || decision === "allow-always";
        queueSystemEntry(context, {
          sessionKey,
          type: "exec-approval",
          // Which answer it was, in the words the model reads: `data.decision`
          // reaches only the card, and "Command approved" left an agent on mai
          // asking the operator which button they had pressed (#793).
          text:
            decision === "allow-always"
              ? `Command approved with Always allow: ${command}`
              : approved
                ? `Command approved once: ${command}`
                : `Command denied: ${command}`,
          severity: approved ? "info" : "warn",
          rollupKey: `exec-approval:${approvalId}`,
          modelContextLimit: 1,
          data: {
            source: "exec-approval",
            event: "resolved",
            approvalId,
            decision,
            command,
            cwd: requestSnapshot.cwd,
            agentId: requestSnapshot.agentId,
            host: requestSnapshot.host,
            ...cardFactsData(requestSnapshot),
            ...(approvalEntriesAreCardOnly(requestSnapshot, sessionSandboxed) ? { cardOnly: true } : {}),
          },
          idempotencyKey: `exec-approval:${approvalId}:resolved`,
        });
      }
      settleExecApprovalInChat(approvalId, decision);
      void opts?.forwarder
        ?.handleResolved({
          id: approvalId,
          decision,
          resolvedBy,
          ts: Date.now(),
          request: clientRequest,
        })
        .catch((err) => {
          context.logGateway?.error?.(`exec approvals: forward resolve failed: ${String(err)}`);
        });
      respond(true, { ok: true }, undefined);
    },
  };
}
