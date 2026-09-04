import { randomBytes } from "node:crypto";
import { Type } from "@sinclair/typebox";
import { loadConfig } from "../../config/config.js";
import {
  armVoiceSessionPreparationLease,
  getVoiceSession,
  hasActiveVoiceCall,
  startVoiceSession,
} from "../../voice/sessions.js";
import {
  isPhoneLineControlAction,
  listRecipeActions,
  PHONE_LINE_CONTROL_ACTIONS,
  runPhoneLineControl,
} from "../../voice/telephony/control.js";
import { readTelephonyCallMetadata, TELEPHONY_TRANSPORT } from "../../voice/telephony/entries.js";
import {
  DEFAULT_PHONE_LINE_CALLER_CHATS,
  getPhoneLine,
  insertCall,
  listPhoneLines,
  needsReregistration,
  PHONE_LINE_CALLER_CHATS,
  PHONE_LINE_MODES,
  type PhoneLineRecord,
  REREGISTER_MESSAGE,
} from "../../voice/telephony/line-store.js";
import {
  CALL_TOKEN_METADATA_KEY,
  checkPhoneLine,
  noPhoneLineMessage,
  PHONE_CALL_IDLE_LEASE_MS,
  PHONE_LINE_FIXED_FIELDS,
  PHONE_LINE_UPDATABLE_FIELDS,
  phoneLineUrls,
  registerPhoneLine,
  removePhoneLine,
  updatePhoneLine,
  type UpdatePhoneLineInput,
} from "../../voice/telephony/lines.js";
import { resolveVaultRefsInHeaders } from "../../voice/telephony/secrets.js";
import { optionalStringEnum, stringEnum } from "../schema/typebox.js";
import { resolveActiveProjectId } from "../skills/resolution.js";
import { type AnyAgentTool, jsonResult, readStringParam, ToolAuthorizationError, ToolInputError } from "./common.js";
import { resolveInternalSessionKey, resolveMainSessionAlias } from "./sessions-helpers.js";

const PHONE_LINE_ACTIONS = ["list", "register", "update", "remove", "test", "prepare", "control"] as const;

const PhoneLineToolSchema = Type.Object({
  action: stringEnum([...PHONE_LINE_ACTIONS], {
    description:
      "list the registered lines; register a line for this agent (mints its key, its webhook and its receipt, shown once); update a line's settings in place (name, mode, numbers, operatorNumbers, control, flushToken, callerChats, bindings; the key, the webhook secret and the provider stay); remove a line (revokes the key and the webhook); test a line's plumbing on this instance; prepare this chat for an outbound call and get the call token to put in the provider's call metadata; control the live call on this chat through the line's recipe.",
  }),
  line: Type.Optional(
    Type.String({
      description: "Line id (line_...). Optional when this agent has exactly one line.",
    }),
  ),
  provider: Type.Optional(
    Type.String({
      description:
        "register: the telephony platform, for example vapi. Any platform that takes a custom-LLM URL, posts webhook events and exposes say and end controls.",
    }),
  ),
  mode: optionalStringEnum([...PHONE_LINE_MODES], {
    description:
      "register: brain (the provider calls this agent's /v1 every turn; the default and the only mode implemented) or consult (reserved for a later route).",
  }),
  name: Type.Optional(
    Type.String({ description: "register, update: a label for the line. update: an empty string clears it." }),
  ),
  numbers: Type.Optional(
    Type.Array(Type.String(), {
      description: "register, update: the line's own number(s) in E.164 form, for example +442079460000.",
    }),
  ),
  operatorNumbers: Type.Optional(
    Type.Array(Type.String(), {
      description:
        "register, update: numbers that belong to the operator. A call from one of them joins this agent's main chat and runs with the operator's authority, owner-only tools included, trusted by caller ID alone, so list them with care; any other caller gets a chat of their own and stays non-owner.",
    }),
  ),
  control: Type.Optional(
    Type.Record(Type.String({ minLength: 1, maxLength: 64 }), Type.Unknown(), {
      description:
        'register, update: the control recipe: { "url": "{{controlUrl}}", "headers": {...}, "actions": { "say": {...}, "add-message": {...}, "end": {...} } }. Strings may carry {{controlUrl}}, {{callId}}, {{message}} and {{role}}, filled from the live call.',
    }),
  ),
  flushToken: Type.Optional(
    Type.String({
      description:
        'register, update: the provider\'s token for "speak the buffered text now", written after each spoken block so a short filler is heard before the tool call that follows it. Vapi\'s is "<flush />". Leave unset for a provider without one; update: an empty string clears it.',
    }),
  ),
  callerChats: optionalStringEnum([...PHONE_LINE_CALLER_CHATS], {
    description:
      "register, update: where an unbound caller's words go. per-caller (the default) gives each number one chat that every call from it continues; per-call gives every call a chat of its own.",
  }),
  bindings: Type.Optional(
    Type.Array(Type.Object({ number: Type.String(), chat: Type.String() }), {
      description:
        'register, update: number-to-chat rules checked before the policy, { "number": "+442079460123", "chat": "main" | "per-call" | "<one of this agent\'s session keys>" }; a number bound to per-call opts out of the per-caller chat. update replaces the whole list; an empty list clears it.',
    }),
  ),
  controlAction: optionalStringEnum([...PHONE_LINE_CONTROL_ACTIONS], {
    description: "control: which recipe action to run on the live call in this chat.",
  }),
  message: Type.Optional(Type.String({ description: "control: the text for say or add-message." })),
  role: Type.Optional(Type.String({ description: "control: the role for add-message; defaults to system." })),
  confirm: Type.Optional(
    Type.Boolean({
      description: "remove: must be true. Revokes the line key at once; the provider's calls on it stop.",
    }),
  ),
});

export type PhoneLineToolOptions = {
  agentId?: string;
  sessionKey?: string;
  senderIsOwner?: boolean;
};

export type PhoneLineToolDependencies = {
  loadConfig: typeof loadConfig;
  listPhoneLines: typeof listPhoneLines;
  getPhoneLine: typeof getPhoneLine;
  registerPhoneLine: typeof registerPhoneLine;
  updatePhoneLine: typeof updatePhoneLine;
  removePhoneLine: typeof removePhoneLine;
  checkPhoneLine: typeof checkPhoneLine;
  phoneLineUrls: typeof phoneLineUrls;
  hasActiveVoiceCall: typeof hasActiveVoiceCall;
  getVoiceSession: typeof getVoiceSession;
  startVoiceSession: typeof startVoiceSession;
  armVoiceSessionPreparationLease: typeof armVoiceSessionPreparationLease;
  runPhoneLineControl: typeof runPhoneLineControl;
  insertCall: typeof insertCall;
  resolveVaultRefsInHeaders: typeof resolveVaultRefsInHeaders;
  resolveActiveProjectId: typeof resolveActiveProjectId;
};

const DEFAULT_DEPENDENCIES: PhoneLineToolDependencies = {
  loadConfig,
  listPhoneLines,
  getPhoneLine,
  registerPhoneLine,
  updatePhoneLine,
  removePhoneLine,
  checkPhoneLine,
  phoneLineUrls,
  hasActiveVoiceCall,
  getVoiceSession,
  startVoiceSession,
  armVoiceSessionPreparationLease,
  runPhoneLineControl,
  insertCall,
  resolveVaultRefsInHeaders,
  resolveActiveProjectId,
};

/** What the tool shows about a line: references and a masked prefix, never a value. */
function describeLine(line: PhoneLineRecord, dependencies: PhoneLineToolDependencies): Record<string, unknown> {
  const urls = dependencies.phoneLineUrls(line.lineId);
  return {
    lineId: line.lineId,
    agentId: line.agentId,
    ...(line.name ? { name: line.name } : {}),
    provider: line.provider,
    mode: line.mode,
    numbers: line.numbers,
    operatorNumbers: line.operatorNumbers,
    keyPrefix: `${line.keyPrefix}…`,
    ...(needsReregistration(line)
      ? { status: "re-register", reason: REREGISTER_MESSAGE }
      : {
          status: "ready",
          keyRef: `vault:{${line.keyVaultItemId}}`,
          webhookSecretRef: `vault:{${line.webhookSecretVaultItemId}}`,
        }),
    controlActions: listRecipeActions(line.control),
    ...(line.flushToken ? { flushToken: line.flushToken } : {}),
    callerChats: line.callerChats ?? DEFAULT_PHONE_LINE_CALLER_CHATS,
    bindings: line.bindings ?? [],
    ...(urls ? { modelUrl: urls.modelUrl, webhookUrl: urls.webhookUrl } : {}),
    createdAt: new Date(line.createdAt).toISOString(),
  };
}

function requireAgentId(options: PhoneLineToolOptions): string {
  const agentId = options.agentId?.trim();
  if (!agentId) {
    throw new ToolInputError("phone_line needs the calling agent's id; this turn has none.");
  }
  return agentId;
}

function requireSessionKey(options: PhoneLineToolOptions, dependencies: PhoneLineToolDependencies): string {
  if (!options.sessionKey?.trim()) {
    throw new ToolInputError("phone_line prepare and control need a current chat; this turn has none.");
  }
  const { mainKey, alias } = resolveMainSessionAlias(dependencies.loadConfig());
  return resolveInternalSessionKey({ key: options.sessionKey, alias, mainKey });
}

function requireOwner(options: PhoneLineToolOptions, action: string, why: string): void {
  if (options.senderIsOwner !== true) {
    throw new ToolAuthorizationError(`phone_line ${action} is restricted to the operator: ${why}`);
  }
}

/** The line an action means: the named one, or this agent's only one. */
function resolveLine(
  params: Record<string, unknown>,
  agentId: string,
  dependencies: PhoneLineToolDependencies,
): PhoneLineRecord {
  const requested = readStringParam(params, "line");
  if (requested) {
    const line = dependencies.getPhoneLine(requested);
    if (!line) {
      throw new ToolInputError(`No phone line "${requested}" is registered.`);
    }
    if (line.agentId !== agentId) {
      throw new ToolInputError(`Line ${requested} belongs to agent "${line.agentId}", not "${agentId}".`);
    }
    return line;
  }
  const lines = dependencies.listPhoneLines({ agentId });
  if (lines.length === 0) {
    throw new ToolInputError(noPhoneLineMessage(agentId));
  }
  if (lines.length > 1) {
    throw new ToolInputError(
      `Agent "${agentId}" has ${lines.length} lines (${lines.map((line) => line.lineId).join(", ")}); say which with line.`,
    );
  }
  return lines[0];
}

export function createPhoneLineTool(
  options: PhoneLineToolOptions = {},
  dependencyOverrides: Partial<PhoneLineToolDependencies> = {},
): AnyAgentTool {
  const dependencies = { ...DEFAULT_DEPENDENCIES, ...dependencyOverrides };
  return {
    label: "Phone line",
    name: "phone_line",
    description:
      "Give this agent a telephone number and drive its calls. A line is a key: register mints an ek_ key scoped to this agent plus a webhook endpoint, and returns the model URL, the key and the webhook URL to paste into a telephony provider such as Vapi (the key and the webhook secret are shown once). list, test, update and remove manage lines (update changes a line's settings in place and keeps its key); callerChats says where an unbound caller's words go (per-caller: one chat per number, continued on every call; per-call: a new chat each call) and bindings pin a number to main, to one of this agent's chats, or to per-call; prepare registers this chat for an outbound call and returns the call token to carry in the provider's call metadata; control makes the live call on this chat speak, take an appended message, or end, through the line's stored recipe. Setup and the provider recipe are in the phone-lines skill. When no line is registered the tool says so and points there; never ask the operator for a port, a tunnel or DNS.",
    parameters: PhoneLineToolSchema,
    execute: async (_toolCallId, rawArgs) => {
      const params = rawArgs as Record<string, unknown>;
      const action = readStringParam(params, "action", { required: true });

      switch (action) {
        case "list": {
          const lines = dependencies.listPhoneLines();
          const agentId = options.agentId?.trim();
          const mine = agentId ? lines.filter((line) => line.agentId === agentId) : lines;
          return jsonResult({
            lines: lines.map((line) => describeLine(line, dependencies)),
            ...(agentId && mine.length === 0 ? { note: noPhoneLineMessage(agentId) } : {}),
          });
        }

        case "register": {
          requireOwner(options, "register", "it mints a key that runs turns as this agent and spends money.");
          const agentId = requireAgentId(options);
          const provider = readStringParam(params, "provider");
          if (!provider) {
            throw new ToolInputError(
              "register needs provider: the telephony platform the line lives on, for example vapi.",
            );
          }
          const projectId = dependencies.resolveActiveProjectId({ agentId, sessionKey: options.sessionKey });
          if (!projectId) {
            throw new ToolInputError(
              "register needs an active project: the line's key and webhook secret become vault items owned by this agent in the chat's project.",
            );
          }
          const receipt = await dependencies.registerPhoneLine({
            agentId,
            projectId,
            provider,
            mode: params.mode,
            name: readStringParam(params, "name"),
            numbers: params.numbers,
            operatorNumbers: params.operatorNumbers,
            control: params.control,
            flushToken: readStringParam(params, "flushToken"),
            callerChats: params.callerChats,
            bindings: params.bindings,
          });
          return jsonResult({
            line: describeLine(receipt.line, dependencies),
            modelUrl: receipt.modelUrl,
            webhookUrl: receipt.webhookUrl,
            key: { ref: receipt.key.ref, commandRef: receipt.key.commandRef, prefix: receipt.key.prefix },
            webhookSecret: { ref: receipt.webhookSecret.ref, commandRef: receipt.webhookSecret.commandRef },
            next: `Both secrets are vault items owned by you in this project; no value is shown here or anywhere. Give the provider modelUrl as its custom-LLM base URL (providers append /chat/completions) and the line key as its bearer through easy-vault, for example easy-vault env LINE_KEY='${receipt.key.commandRef}' sh -c 'curl ... -d "{\\"apiKey\\": \\"$LINE_KEY\\"}"'. Point its end-of-call events at webhookUrl and give it the webhook secret the same way ('${receipt.webhookSecret.commandRef}'). Never printf, echo or paste a secret; references only. The phone-lines skill has the full recipe.`,
          });
        }

        case "update": {
          requireOwner(options, "update", "it changes how this agent's line answers and is driven.");
          const agentId = requireAgentId(options);
          const line = resolveLine(params, agentId, dependencies);
          const patch: UpdatePhoneLineInput = { lineId: line.lineId };
          const name = readStringParam(params, "name", { allowEmpty: true });
          if (name !== undefined) {
            patch.name = name || null;
          }
          if (params.mode !== undefined) {
            patch.mode = params.mode;
          }
          if (params.numbers !== undefined) {
            patch.numbers = params.numbers;
          }
          if (params.operatorNumbers !== undefined) {
            patch.operatorNumbers = params.operatorNumbers;
          }
          if (params.control !== undefined) {
            patch.control = params.control;
          }
          const flushToken = readStringParam(params, "flushToken", { allowEmpty: true });
          if (flushToken !== undefined) {
            patch.flushToken = flushToken || null;
          }
          if (params.callerChats !== undefined) {
            patch.callerChats = params.callerChats;
          }
          if (params.bindings !== undefined) {
            patch.bindings = params.bindings;
          }
          if (Object.keys(patch).length === 1) {
            throw new ToolInputError(
              `update needs at least one of ${PHONE_LINE_UPDATABLE_FIELDS.join(", ")}. ${PHONE_LINE_FIXED_FIELDS.join(", ")} cannot change: remove the line and register it again for those.`,
            );
          }
          const result = dependencies.updatePhoneLine(patch);
          const urls = dependencies.phoneLineUrls(result.line.lineId);
          return jsonResult({
            line: describeLine(result.line, dependencies),
            ...(urls ? { modelUrl: urls.modelUrl, webhookUrl: urls.webhookUrl } : {}),
            changed: result.changed,
            fixed: `${PHONE_LINE_FIXED_FIELDS.join(", ")} cannot be updated: the provider keeps the key and the webhook secret it was given. To change those, remove the line and register it again.`,
          });
        }

        case "remove": {
          requireOwner(options, "remove", "it revokes the line's key.");
          const agentId = requireAgentId(options);
          const line = resolveLine(params, agentId, dependencies);
          if (params.confirm !== true) {
            throw new ToolInputError(
              `remove revokes the key for line ${line.lineId} at once and drops its webhook; call again with confirm=true.`,
            );
          }
          const result = await dependencies.removePhoneLine(line.lineId);
          return jsonResult({ removed: result.removed, lineId: line.lineId });
        }

        case "test": {
          const agentId = requireAgentId(options);
          const line = resolveLine(params, agentId, dependencies);
          const result = dependencies.checkPhoneLine(line);
          return jsonResult({
            lineId: line.lineId,
            ok: result.ok,
            checks: result.checks,
            ...(result.ok
              ? { note: "The plumbing on this instance is complete. The provider side is proved by placing one call." }
              : {}),
          });
        }

        case "prepare": {
          const agentId = requireAgentId(options);
          const sessionKey = requireSessionKey(options, dependencies);
          const line = resolveLine(params, agentId, dependencies);
          if (dependencies.hasActiveVoiceCall(sessionKey)) {
            const live = dependencies.getVoiceSession({ sessionKey });
            throw new ToolInputError(
              `A live call is already registered on this chat (transport ${live?.transport ?? "unknown"}). One call per chat: end it first.`,
            );
          }
          const callToken = `ct_${randomBytes(18).toString("base64url")}`;
          const session = dependencies.startVoiceSession({
            agentId,
            sessionKey,
            callId: callToken,
            transport: TELEPHONY_TRANSPORT,
            metadata: {
              lineId: line.lineId,
              direction: "outbound",
              ...(line.numbers[0] ? { from: line.numbers[0] } : {}),
              provider: line.provider,
              // A call prepared from the owner's chat keeps that chat's authority when it connects.
              ...(options.senderIsOwner === true ? { ownerAuthority: true } : {}),
            },
          });
          dependencies.armVoiceSessionPreparationLease(session, PHONE_CALL_IDLE_LEASE_MS);
          try {
            const now = Date.now();
            dependencies.insertCall({
              id: `call_${randomBytes(8).toString("hex")}`,
              callToken,
              lineId: line.lineId,
              sessionKey,
              transport: TELEPHONY_TRANSPORT,
              direction: "outbound",
              ...(line.numbers[0] ? { from: line.numbers[0] } : {}),
              startedAt: now,
              lastTurnAt: now,
            });
          } catch {
            // The durable copy is best effort; the registry holds the call.
          }
          return jsonResult({
            callToken,
            lineId: line.lineId,
            metadataKey: CALL_TOKEN_METADATA_KEY,
            expiresInSeconds: Math.round(PHONE_CALL_IDLE_LEASE_MS / 1000),
            note: `Place the call through the provider now and carry callToken in the call's metadata under "${CALL_TOKEN_METADATA_KEY}"; the first turn of that call lands in this chat. Never put a session key or chat identifier in provider metadata. If the call has not connected within ${Math.round(PHONE_CALL_IDLE_LEASE_MS / 60_000)} minutes the preparation lapses.`,
          });
        }

        case "control": {
          const sessionKey = requireSessionKey(options, dependencies);
          const session = dependencies.getVoiceSession({ sessionKey });
          const telephony = session ? readTelephonyCallMetadata(session) : undefined;
          if (!session || !telephony) {
            throw new ToolInputError("No live telephone call on this chat; control drives the call registered here.");
          }
          const line = dependencies.getPhoneLine(telephony.lineId);
          if (!line) {
            throw new ToolInputError(`The live call's line ${telephony.lineId} is no longer registered.`);
          }
          if (!line.control) {
            throw new ToolInputError(
              `Line ${line.lineId} has no control recipe, so its calls cannot be driven; register the line with one.`,
            );
          }
          const controlAction = readStringParam(params, "controlAction");
          if (!isPhoneLineControlAction(controlAction)) {
            throw new ToolInputError(`control needs controlAction: one of ${PHONE_LINE_CONTROL_ACTIONS.join(", ")}.`);
          }
          const controlUrl = typeof session.metadata?.controlUrl === "string" ? session.metadata.controlUrl : undefined;
          const outcome = await dependencies.runPhoneLineControl({
            recipe: {
              ...line.control,
              headers: await dependencies.resolveVaultRefsInHeaders(line.lineId, line.control.headers),
            },
            action: controlAction,
            vars: {
              callId: session.callId,
              ...(controlUrl ? { controlUrl } : {}),
              message: readStringParam(params, "message"),
              role: readStringParam(params, "role") ?? "system",
            },
          });
          return jsonResult({ lineId: line.lineId, callId: session.callId, action: controlAction, ...outcome });
        }

        default:
          throw new ToolInputError(`Unknown phone_line action: ${action}`);
      }
    },
  };
}
