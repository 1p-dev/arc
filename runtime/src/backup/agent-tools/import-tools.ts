// The import half of the `import-export` toolset: the Backups page's import,
// for an agent (plan: private-repo/1p/plans/backup-restore/sections/04-agent-import-export.md).
//
//   import_conversations  conversation files from another assistant -> a staged, previewed import
//   import_archive        archive parts (paths or folder) in a workspace -> a staged, previewed import
//   import_pull           pulls a backup from another Arc by move code or Vault ref -> staged import
//   import_plan           the plan an apply would carry out, with its counts and warnings
//   import_apply          the operator's confirm card, then the apply
//   import_cancel         discards a staged import: its parts and extracted copy go, its record stays
//   import_unlock         unlocks an encrypted import (or confirms a waiting pull) with code or Vault ref
//
// An agent's import always merges: this instance's own settings (the
// `instance` part) are never applied (import-plan-run.ts), so a full backup
// merges into an instance in use.
//
// Owner-only: only a turn the operator drives may import. Every write after
// staging waits for the operator's press on the card `import_apply` hands out;
// a discard needs no card (D-1207: one yes, at the apply).
// The `import-export` skill teaches the whole road; every description links it.

import type { AnyAgentTool } from "../../agents/tools/common.js";
import { errorResult, jsonResult } from "../../agents/tools/common.js";
import type { OperatorDeviceTurn } from "../../agents/tools/policy/operator-devices.js";
import { createLazyRuntimeModule } from "../../shared/lazy-runtime.js";
import type { VaultToolContext } from "../../vault/access.js";
import type { WorkspaceCallerContext } from "../../workspaces/access.js";
import type { FreshCheckSources } from "../fresh-check.js";
import type { FreshCheckFinding, ImportChatKind } from "../full-contracts.js";
import type { StartApplyOptions } from "../import-background.js";
import { restoreImportLink } from "../status-tool.js";
import { pullTurnRefusal, type BackupTurnGateDeps } from "./backup-turn-gate.js";
import {
  IMPORT_CONFIRM_ACTION,
  checkImportConfirmation,
  formatLeftOutItems,
  importConfirmCard,
  planWarningLines,
} from "./import-confirm-card.js";
import type { AgentPlanOptions, AgentResolutionInput } from "./import-plan-run.js";
import type { AgentPullDeps } from "./import-pull-run.js";
import type { StageArchiveDeps, StagedImport, UnlockStagedDeps } from "./import-stage-run.js";
import { parseAgentUnlock, type AgentUnlockInput } from "./import-unlock-input.js";
import type { AgentUnlockOutcome } from "./import-unlock-run.js";

const loadRuntime = createLazyRuntimeModule(() => import("./import-tools.runtime.js"));

const SKILL_HINT = "Load the import-export skill before the first call.";

export type ImportToolContext = {
  sessionKey?: string;
  agentId?: string;
  senderIsOwner?: boolean;
  operatorDeviceTurn?: OperatorDeviceTurn;
  runId?: string;
  platformVersion: string;
  /** The calling agent as the Vault knows it, for codes given as Vault items. Built from the tool context, never from params. */
  vault?: VaultToolContext;
  /** Caller identity for workspace read access checks in `import_archive`. Built from the tool context, never from params. */
  workspaceCaller?: WorkspaceCallerContext;
  /** Test seams. */
  turnGateDeps?: BackupTurnGateDeps;
  pullDeps?: AgentPullDeps;
  stageArchiveDeps?: StageArchiveDeps;
  unlockStagedDeps?: UnlockStagedDeps;
};

/** Test-only seams kept off the production ImportToolContext. */
export type ImportToolTestDeps = {
  freshSources?: Partial<FreshCheckSources>;
  applyOptions?: StartApplyOptions;
  configuredChannels?: AgentPlanOptions["configuredChannels"];
};

function actorOf(ctx: ImportToolContext): string {
  return `agent:${ctx.agentId ?? "main"}`;
}

function text(params: Record<string, unknown>, key: string): string {
  const value = params[key];
  return typeof value === "string" ? value.trim() : "";
}

function texts(params: Record<string, unknown>, key: string): string[] | undefined {
  const value = params[key];
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : undefined;
}

function idMap(params: Record<string, unknown>, key: string): Record<string, string> | undefined {
  const value = params[key];
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  return Object.fromEntries(
    Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
  );
}

function resolutionInput(params: Record<string, unknown>): AgentResolutionInput {
  return {
    collisions: params.collisions === "overwrite" ? "overwrite" : "skip",
    select: texts(params, "select"),
    except: texts(params, "except"),
    exceptKinds: params.exceptKinds !== undefined ? (params.exceptKinds as ImportChatKind[]) : undefined,
    projectIdMap: idMap(params, "projectIdMap"),
    entityIdMap: idMap(params, "entityIdMap"),
    projectNames: idMap(params, "projectNames"),
    collisionsByType: idMap(params, "collisionsByType"),
  };
}

/**
 * A refusal's words for the agent: the runtime's own, except that a chat it
 * names stays unnamed, since an untitled chat's name in a backup is its first
 * message. The remedy gives the chat's key instead.
 */
function messageFor(cause: unknown): string {
  if (cause instanceof Error && (cause as { code?: unknown }).code === "chat_project_unknown") {
    return "Arc can't tell which project some chats in this backup belong to.";
  }
  return cause instanceof Error ? cause.message : String(cause);
}

/**
 * What the agent does next about a refused plan or apply, from the refusal's
 * code: the tool to call, never a page. The message itself stays the
 * runtime's own.
 */
export function remedyFor(cause: unknown): string {
  const code =
    cause && typeof cause === "object" && typeof (cause as { code?: unknown }).code === "string"
      ? (cause as { code: string }).code
      : cause instanceof Error && cause.message === "import_not_previewed"
        ? "not_previewed"
        : "";
  switch (code) {
    case "invalid_choice":
      return "Fix the choice the message names (an except key, projectNames, collisionsByType or a map) and call import_plan again.";
    case "instance_not_applied":
      return "Call import_plan again without naming the instance part in select or the id maps; everything else in the backup merges.";
    case "not_previewed": {
      // "import not previewed: <status>": a discarded, applied or failed import is past planning.
      const status = cause instanceof Error ? /not previewed: (\w+)/.exec(cause.message)?.[1] : undefined;
      if (status === "needs_attention") {
        return "The restore finished with items needing attention and still holds automations off: inspect its error and checklist with backup_status and report them to the operator.";
      }
      if (status === "failed") {
        // These words change back when a new Arc takes a full backup again.
        return "The import is failed, not previewed, so it cannot be planned: read it with backup_status first. If stoppedRestoreLeft is set, this Arc refuses the whole backup, and a new Arc may refuse it too in this version. If the old Arc still exists, tell the user to stop this one and go on with the old one, without deleting this one. If only the backup file is left, tell them to keep the file and its passphrase outside this Arc, not to delete this Arc, and to contact support. If stoppedRestoreLeft is not set, stage the backup again with import_archive if it is still wanted.";
      }
      return status && status !== "staged" && status !== "uploading" && status !== "previewing"
        ? `The import is ${status}, not previewed, so it cannot be planned: stage the backup again with import_archive if it is still wanted.`
        : "The preview has not finished: follow the import with backup_status, then call import_plan again.";
    }
    case "not_found":
      return "No import has this id: find the importId with backup_status.";
    case "busy":
      return "The import is being checked or applied: follow it with backup_status and call again once it settles.";
    case "plan_changed":
      return "This instance changed since the plan: call import_plan again, then import_apply with the same choices.";
    case "invalid_resolution":
      return "Fix the choice the message names (select, except, exceptKinds, collisions or an id map) and call import_plan again.";
    case "chat_project_unknown": {
      const keys = (cause as { chatKeys?: readonly string[] }).chatKeys ?? [];
      const named = keys.slice(0, 5).map((key) => JSON.stringify(key));
      const more = keys.length - named.length;
      const which = named.length > 0 ? `${named.join(", ")}${more > 0 ? ` and ${more} more` : ""}` : "those chats";
      return `Call import_plan again with ${which} left out (named in except, or not in select), or stage the backup again with import_archive.`;
    }
    case "whole_backup_only":
      return "No tool imports this backup: tell the operator what the message says, and discard the staged import with import_cancel if they don't want it.";
    case "passphrase_required":
    case "wrong_passphrase":
      return "The backup is encrypted and not unlocked: ask the user for its unlock code, ideally saved as a Vault item, then call import_unlock.";
    case "not_fresh":
      return "This Arc is no longer fresh, so a full restore cannot run: read what was found with backup_status, or call import_plan again to merge instead.";
    case "missing_parts":
    case "foreign_part":
      return "The staged parts are not one whole backup: stage every part of the same backup again with import_archive.";
    case "":
      return "Read the import's state with backup_status.";
    default:
      return `The backup itself is blocked (${code}), whatever the choices: read why with backup_status.`;
  }
}

const RESOLUTION_PROPERTIES = {
  importId: { type: "string", description: "The import, from import_conversations or import_archive." },
  collisions: {
    type: "string",
    enum: ["skip", "overwrite"],
    description: "What to do with an item already here. Defaults to skip. A chat is never overwritten.",
  },
  collisionsByType: {
    type: "object",
    additionalProperties: { type: "string", enum: ["skip", "overwrite"] },
    description:
      "A kind of item (memorySystem, workspace, agent, skill, ...) to its own rule for one already here, over collisions. Chats are always kept.",
  },
  projectNames: {
    type: "object",
    additionalProperties: { type: "string" },
    description:
      "A source project id to the name of the new project it becomes here. Not for one put into an existing project with projectIdMap.",
  },
  select: { type: "array", items: { type: "string" }, description: "Only these items, as <type>:<id>." },
  except: {
    type: "array",
    items: { type: "string" },
    description:
      "Everything but these items, each as the exact <type>:<id> the plan lists. A key that is not an item in the backup is refused.",
  },
  exceptKinds: {
    type: "array",
    items: { type: "string", enum: ["cron", "helper", "user"] },
    description: "Chat kinds to leave out (cron, helper, user); a left-out chat's child chats go with it.",
  },
  projectIdMap: {
    type: "object",
    additionalProperties: { type: "string" },
    description: "A source project id to a project here, for an archive the page exported.",
  },
  entityIdMap: {
    type: "object",
    additionalProperties: { type: "string" },
    description:
      "A missing dependency (<type>:<id>) to a live item here. A missing agent live here under the same id is mapped for you.",
  },
} as const;

function stagedResult(staged: StagedImport) {
  const missing = staged.missingParts ?? [];
  const hasMissing = missing.length > 0 || staged.partCountUnknown === true;
  let next: string;
  if (staged.status === "previewed") {
    next = "Read the preview with backup_status, then call import_plan.";
  } else if (hasMissing && staged.status === "uploading") {
    next =
      missing.length > 0
        ? `Backup is incomplete (missing part(s): ${missing.join(", ")}); add the remaining parts or check refusals, then follow it with backup_status.`
        : "Backup is incomplete (last part with master manifest not yet staged, or encrypted parts still locked); add the remaining parts or call import_unlock, then follow it with backup_status.";
  } else if (staged.status === "uploading" || staged.status === "staged") {
    next =
      "If the backup is encrypted, ask the user for its unlock code (best saved as a Vault item) and call import_unlock; otherwise follow it with backup_status.";
  } else {
    next = "Follow it with backup_status.";
  }
  return {
    importId: staged.importId,
    status: staged.status,
    previewSettled: staged.previewSettled,
    refusals: staged.refusals,
    ...(staged.stagedParts ? { stagedParts: staged.stagedParts } : {}),
    ...(missing.length > 0 ? { missingParts: missing } : {}),
    ...(staged.partCountUnknown ? { partCountUnknown: true } : {}),
    link: restoreImportLink(staged.importId),
    next,
  };
}

/** The unlock argument both import_archive and import_unlock take. */
const UNLOCK_PROPERTY = {
  type: "object",
  additionalProperties: false,
  description:
    'The backup\'s unlock code, as the user gave it: { vaultRef: "vault:{id}" } for a Vault item (preferred; oc_vault gives it as commandRef), or { code } for a code typed in chat, used exactly as given. Never echoed back.',
  properties: {
    vaultRef: { type: "string", description: "A Vault item's reference, vault:{id}." },
    code: { type: "string", description: "The unlock code itself, as the user typed it." },
  },
} as const;

/** What the agent is told about an unlock: never the code, only how it went and what to do next. */
function unlockReport(outcome: AgentUnlockOutcome) {
  if (outcome.ok) {
    return { unlocked: true, with: outcome.source === "vault" ? "the Vault item" : "the code given" };
  }
  return { unlocked: false, refusal: outcome.refusal, message: outcome.message, remedy: unlockRemedy(outcome.refusal) };
}

function unlockRemedy(refusal: string): string {
  switch (refusal) {
    case "wrong_passphrase":
      return "That code does not open this backup: ask the user for the right one, then call import_unlock again.";
    case "too_many_attempts":
      return "Too many wrong codes for this backup: wait 15 minutes, then call import_unlock with the right one.";
    case "vault_ref_refused":
      return "Ask the user to grant this agent use of the item, or to give the code another way, then call import_unlock again.";
    case "vault_ref_invalid":
    case "unlock_invalid":
      return 'Give unlock as { vaultRef: "vault:{id}" } or { code }, exactly one, and call import_unlock again.';
    case "not_encrypted":
      return "Nothing to unlock: follow the import with backup_status, then call import_plan.";
    case "not_found":
      return "No import has this id: find the importId with backup_status.";
    case "no_part":
      return "Stage the backup's parts with import_archive first, then call import_unlock.";
    default:
      return "Read the import's state with backup_status, and call import_unlock again.";
  }
}

/** Reads `unlock` from params; an error result when it is malformed. The code is never in the refusal. */
function unlockFrom(
  params: Record<string, unknown>,
  tool: string,
): AgentUnlockInput | undefined | { error: ReturnType<typeof errorResult> } {
  const parsed = parseAgentUnlock(params.unlock);
  if (parsed && "refusal" in parsed) {
    return {
      error: errorResult({
        tool,
        kind: "unsupported",
        message: parsed.message,
        remedy: unlockRemedy(parsed.refusal),
      }),
    };
  }
  return parsed;
}

export function createImportConversationsTool(ctx: ImportToolContext): AnyAgentTool {
  return {
    name: "import_conversations",
    label: "Import conversations",
    ownerOnly: true,
    description:
      "Turns conversation files from another assistant (ChatGPT, Claude, any other), written by you in Arc's conversation format into one workspace folder, into a staged and previewed import. Reports each file packed, refused (with what is wrong) or with files left out. " +
      SKILL_HINT,
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["workspaceId", "folder"],
      properties: {
        workspaceId: { type: "string", description: "The workspace holding the folder (its UUID)." },
        folder: {
          type: "string",
          description: "The folder of conversation files, relative to the workspace; '' for its root.",
        },
      },
    },
    async execute(_toolCallId, rawParams) {
      const params = (rawParams ?? {}) as Record<string, unknown>;
      const runtime = await loadRuntime();
      const result = await runtime.stageConversations({
        workspaceId: text(params, "workspaceId"),
        folder: text(params, "folder"),
        actor: actorOf(ctx),
        ...(ctx.sessionKey ? { sessionKey: ctx.sessionKey } : {}),
        platformVersion: ctx.platformVersion,
        ...(ctx.sessionKey ? { sessionKey: ctx.sessionKey } : {}),
      });
      if (!result.ok) {
        return errorResult({
          tool: "import_conversations",
          kind: "unsupported",
          message: result.message,
          details: { code: result.code },
        });
      }
      return jsonResult({
        packed: result.pack.packed,
        refused: result.pack.refused,
        leftOut: result.pack.leftOut,
        truncated: result.pack.truncated,
        ...(result.staged
          ? stagedResult(result.staged)
          : { next: "Nothing was packed: fix the refused files and call again." }),
      });
    },
  };
}

export function createImportArchiveTool(ctx: ImportToolContext): AnyAgentTool {
  return {
    name: "import_archive",
    label: "Import a backup archive",
    ownerOnly: true,
    description:
      "Stages a backup archive the Backups page exported (its export-...-part-NNN.zip or .zip.age parts, and the manifest if given) from explicit workspace paths or a workspace folder, ordered and checked by each part.json, reporting any missing, duplicate or foreign parts, and previews it. " +
      SKILL_HINT,
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["workspaceId"],
      properties: {
        workspaceId: { type: "string", description: "The workspace holding the parts (its UUID)." },
        paths: {
          type: "array",
          minItems: 1,
          items: { type: "string" },
          description: "Each part's path, relative to the workspace. Pass either paths or folder, not both.",
        },
        folder: {
          type: "string",
          description:
            "A workspace folder holding *.zip or *.zip.age parts (non-recursive; '' or '/' for the workspace root), ordered and checked by each part.json. Pass either folder or paths, not both.",
        },
        unlock: UNLOCK_PROPERTY,
      },
    },
    async execute(_toolCallId, rawParams) {
      const params = (rawParams ?? {}) as Record<string, unknown>;
      const unlock = unlockFrom(params, "import_archive");
      if (unlock && "error" in unlock) {
        return unlock.error;
      }
      const hasPaths = params.paths !== undefined;
      const hasFolder = params.folder !== undefined;
      if (hasPaths === hasFolder) {
        return errorResult({
          tool: "import_archive",
          kind: "unsupported",
          message: "Provide either paths or folder, not both.",
          remedy:
            "Call import_archive with workspaceId and either paths (a list of part paths) or folder (a workspace folder).",
        });
      }
      if (hasFolder && typeof params.folder !== "string") {
        return errorResult({
          tool: "import_archive",
          kind: "unsupported",
          message: "folder must be a relative workspace path string.",
          remedy: "Call import_archive with folder set to a relative path inside the workspace.",
        });
      }
      const runtime = await loadRuntime();
      const result = await runtime.stageArchive(
        {
          workspaceId: text(params, "workspaceId"),
          ...(hasPaths ? { paths: texts(params, "paths") ?? [] } : {}),
          ...(hasFolder ? { folder: params.folder as string } : {}),
          actor: actorOf(ctx),
          ...(ctx.sessionKey ? { sessionKey: ctx.sessionKey } : {}),
          ...(ctx.workspaceCaller ? { workspaceCaller: ctx.workspaceCaller } : {}),
          ...(unlock
            ? {
                unlock: (importId: string) =>
                  runtime.unlockForAgent({ importId, unlock, vault: ctx.vault ?? {}, actor: actorOf(ctx) }),
              }
            : {}),
        },
        ctx.stageArchiveDeps,
      );
      if (!result.ok) {
        return errorResult({
          tool: "import_archive",
          kind: result.code === "workspace_inaccessible" ? "policy" : "unsupported",
          message: result.message,
          details: { code: result.code, ...(result.refusals ? { refusals: result.refusals } : {}) },
        });
      }
      return jsonResult({
        ...stagedResult(result.staged),
        ...(result.unlock ? { unlock: unlockReport(result.unlock) } : {}),
      });
    },
  };
}

export function createImportPullTool(ctx: ImportToolContext): AnyAgentTool {
  return {
    name: "import_pull",
    label: "Pull a backup from another Arc",
    ownerOnly: true,
    description:
      "Pulls a backup from another Arc using a single-claim move code (pasted as code, or better as a Vault ref codeRef) and stages its parts here with no confirm card (staging changes nothing until import_apply). For encrypted backups, pass unlock (Vault ref or code) to unlock before parts move. Neither code nor unlock is ever echoed, logged or stored. Operator's own chat turn only. " +
      SKILL_HINT,
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        code: {
          type: "string",
          description:
            "The move code pasted by the user (player-one-move-1...). Pass either code or codeRef, not both. Never echoed.",
        },
        codeRef: {
          type: "string",
          description:
            'A Vault item reference holding the move code, as "vault:{id}" (preferred; oc_vault gives it as commandRef). Pass either codeRef or code, not both. Never echoed.',
        },
        unlock: UNLOCK_PROPERTY,
      },
    },
    async execute(_toolCallId, rawParams) {
      const gateRefusal = pullTurnRefusal(
        {
          agentId: ctx.agentId,
          sessionKey: ctx.sessionKey,
          senderIsOwner: ctx.senderIsOwner,
          operatorDeviceTurn: ctx.operatorDeviceTurn,
          vault: ctx.vault,
        },
        ctx.turnGateDeps,
      );
      if (gateRefusal) {
        return errorResult({
          tool: "import_pull",
          kind: "policy",
          message: gateRefusal.message,
          details: { code: gateRefusal.code },
          remedy: "Ask the operator to run the backup pull from their own chat on this Arc.",
        });
      }
      const params = (rawParams ?? {}) as Record<string, unknown>;
      const unlock = unlockFrom(params, "import_pull");
      if (unlock && "error" in unlock) {
        return unlock.error;
      }
      const runtime = await loadRuntime();
      const parsedCode = runtime.parseAgentMoveCode(params);
      if ("refusal" in parsedCode) {
        return errorResult({
          tool: "import_pull",
          kind: "unsupported",
          message: parsedCode.message,
          details: { code: parsedCode.refusal },
          remedy: runtime.pullRemedy(parsedCode.refusal),
        });
      }
      const result = await runtime.runAgentPull(
        {
          codeInput: parsedCode,
          ...(unlock ? { unlock } : {}),
          actor: actorOf(ctx),
          ...(ctx.sessionKey ? { sessionKey: ctx.sessionKey } : {}),
          vault: ctx.vault ?? {},
        },
        ctx.pullDeps,
      );
      if (!result.ok) {
        return errorResult({
          tool: "import_pull",
          kind: result.kind,
          message: result.message,
          remedy: result.remedy,
          details: {
            code: result.code,
            ...(result.detail ? { refusalDetail: result.detail } : {}),
            ...(result.blockers && result.blockers.length > 0 ? { blockers: result.blockers } : {}),
            ...(result.discarded ? { discarded: true } : {}),
          },
        });
      }
      if (result.awaitingUnlock) {
        return jsonResult({
          importId: result.importId,
          status: "passphrase_required",
          pullState: "awaitingConfirmation",
          sourceHost: result.sourceHost,
          encrypted: true,
          summary: result.summary,
          codeWith: result.codeSource === "vault" ? "the Vault item" : "the code given",
          ...(result.unlock ? { unlock: unlockReport(result.unlock) } : {}),
          link: restoreImportLink(result.importId),
          next: "The move code is claimed and no parts have moved yet, because this backup is encrypted. Ask the user for its unlock code (best saved as a Vault item) and call import_unlock with this importId to unlock and start pulling. If the user gives up, call import_cancel — note that the old Arc will need a new move code because this code's single claim stays spent there.",
        });
      }
      return jsonResult({
        importId: result.importId,
        status: "uploading",
        pullState: result.pullState,
        sourceHost: result.sourceHost,
        encrypted: result.encrypted,
        summary: result.summary,
        codeWith: result.codeSource === "vault" ? "the Vault item" : "the code given",
        ...(result.unlock ? { unlock: unlockReport(result.unlock) } : {}),
        link: restoreImportLink(result.importId),
        next: "Pull confirmed and parts are arriving. Follow progress with backup_status until previewed, then call import_plan.",
      });
    },
  };
}

export function createImportUnlockTool(ctx: ImportToolContext): AnyAgentTool {
  return {
    name: "import_unlock",
    label: "Unlock an encrypted import",
    ownerOnly: true,
    description:
      "Unlocks a staged encrypted backup with the unlock code the user gave, best as a Vault item the agent may use, then previews it. The code is checked against the backup's own parts, never echoed, logged or stored; ten wrong codes pause it for 15 minutes. " +
      SKILL_HINT,
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["importId", "unlock"],
      properties: {
        importId: { type: "string", description: "The import, from import_archive or backup_status." },
        unlock: UNLOCK_PROPERTY,
      },
    },
    async execute(_toolCallId, rawParams) {
      const params = (rawParams ?? {}) as Record<string, unknown>;
      const unlock = unlockFrom(params, "import_unlock");
      if (unlock && "error" in unlock) {
        return unlock.error;
      }
      if (!unlock) {
        return errorResult({
          tool: "import_unlock",
          kind: "unsupported",
          message: "unlock is required.",
          remedy: unlockRemedy("unlock_invalid"),
        });
      }
      const importId = text(params, "importId");
      const runtime = await loadRuntime();
      const awaitingPull = (ctx.unlockStagedDeps?.isPullWaiting ?? runtime.isPullAwaitingConfirmation)(importId);
      if (awaitingPull) {
        const gateRefusal = pullTurnRefusal(
          {
            agentId: ctx.agentId,
            sessionKey: ctx.sessionKey,
            senderIsOwner: ctx.senderIsOwner,
            operatorDeviceTurn: ctx.operatorDeviceTurn,
            vault: ctx.vault,
          },
          ctx.turnGateDeps,
        );
        if (gateRefusal) {
          return errorResult({
            tool: "import_unlock",
            kind: "policy",
            message: gateRefusal.message,
            details: { code: gateRefusal.code },
            remedy: "Ask the operator to unlock and confirm the backup pull from their own chat on this Arc.",
          });
        }
      }
      const result = await runtime.unlockStaged(
        importId,
        (id) => runtime.unlockForAgent({ importId: id, unlock, vault: ctx.vault ?? {}, actor: actorOf(ctx) }),
        { actor: actorOf(ctx), ...(ctx.sessionKey ? { sessionKey: ctx.sessionKey } : {}) },
        ctx.unlockStagedDeps,
      );
      if (!result.unlock.ok) {
        return errorResult({
          tool: "import_unlock",
          kind: result.unlock.refusal === "vault_ref_refused" ? "policy" : "unsupported",
          message: result.unlock.message,
          remedy: unlockRemedy(result.unlock.refusal),
        });
      }
      if (result.pullConfirmFailure) {
        return errorResult({
          tool: "import_unlock",
          kind: "unsupported",
          message: result.pullConfirmFailure.message,
          remedy: runtime.pullRemedy(result.pullConfirmFailure.code, {
            discarded: result.pullConfirmFailure.discarded,
          }),
          details: {
            code: result.pullConfirmFailure.code,
            ...(result.pullConfirmFailure.blockers ? { blockers: result.pullConfirmFailure.blockers } : {}),
            discarded: result.pullConfirmFailure.discarded,
          },
        });
      }
      if (result.pullConfirmed) {
        return jsonResult({
          importId: result.pullConfirmed.importId,
          status: "uploading",
          pullState: result.pullConfirmed.pullState,
          unlock: unlockReport(result.unlock),
          link: restoreImportLink(result.pullConfirmed.importId),
          next: "Unlocked and pull confirmed. Follow progress with backup_status until previewed, then call import_plan.",
        });
      }
      return jsonResult({
        ...(result.staged ? stagedResult(result.staged) : { importId }),
        unlock: unlockReport(result.unlock),
      });
    },
  };
}

function describeFreshFindings(findings: readonly FreshCheckFinding[]): string {
  return findings
    .slice(0, 5)
    .map((item) => {
      const area = item.area.kind === "entity" ? item.area.entityType : item.area.store;
      const examples = item.examples.length > 0 ? `: ${item.examples.join(", ")}` : "";
      return `${area} (${item.count}${examples})`;
    })
    .join("; ");
}

export function createImportPlanTool(
  ctx: Pick<ImportToolContext, "sessionKey"> = {},
  testDeps?: Pick<ImportToolTestDeps, "freshSources" | "configuredChannels">,
): AnyAgentTool {
  return {
    name: "import_plan",
    label: "Plan an import",
    ownerOnly: true,
    description:
      "Builds the plan an import's apply would carry out: counts of items added, replaced, kept and skipped, the projects it creates, and its warnings (a blocking one stops the apply). Changes nothing. " +
      SKILL_HINT,
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["importId"],
      properties: RESOLUTION_PROPERTIES,
    },
    async execute(_toolCallId, rawParams) {
      const params = (rawParams ?? {}) as Record<string, unknown>;
      const runtime = await loadRuntime();
      try {
        const input = resolutionInput(params);
        const planned = await runtime.planWithLiveDependencies(text(params, "importId"), input, {
          ...(ctx.sessionKey ? { sessionKey: ctx.sessionKey } : {}),
          ...(testDeps?.freshSources ? { freshSources: testDeps.freshSources } : {}),
          ...(testDeps?.configuredChannels ? { configuredChannels: testDeps.configuredChannels } : {}),
        });
        const leftOut = formatLeftOutItems(planned.plan.excludedChatKinds, planned.leftOutByKind);
        const explicitMerge = input.except?.includes("instance:instance") === true;
        const notFresh =
          !planned.fullRestore && !explicitMerge && planned.fresh !== null && !planned.fresh.fresh
            ? planned.fresh
            : null;
        const notFreshSummary = notFresh ? describeFreshFindings(notFresh.findings) : undefined;
        return jsonResult({
          ...planned.plan,
          fullRestore: planned.fullRestore,
          ...(notFresh
            ? {
                fullRestoreBlockedReason: "not_fresh" as const,
                notFreshFindings: notFresh.findings,
                notFreshSummary,
              }
            : {}),
          byKind: planned.kinds,
          ...(Object.keys(planned.leftOutByKind).length > 0 ? { leftOutByKind: planned.leftOutByKind } : {}),
          ...(leftOut ? { leftOutSummary: `Leaves out ${leftOut}.` } : {}),
          ...(planned.skippedCollidingChats.length > 0 ? { skippedCollidingChats: planned.skippedCollidingChats } : {}),
          ...(planned.missingDeliveryChannelTasks > 0
            ? { missingDeliveryChannelTasks: planned.missingDeliveryChannelTasks }
            : {}),
          includesSecrets: planned.includesSecrets, // secret-scan-ok: a flag name, not a credential
          mappedToLiveAgents: planned.autoMapped,
          organisation: planned.organisation,
          next: planned.fullRestore
            ? "This is a full restore into a fresh Arc: call import_apply with no choices to show the confirm card."
            : notFresh
              ? `This Arc is not fresh (not_fresh: ${notFreshSummary}), so this plan merges instead of a full restore. Report these live findings to the operator, agree where things go, then call import_apply with the same choices; its card shows them.`
              : "Agree where things go with the operator, then call import_apply with the same choices; its card shows them.",
        });
      } catch (cause) {
        return errorResult({
          tool: "import_plan",
          kind: "unsupported",
          message: messageFor(cause),
          remedy: remedyFor(cause),
        });
      }
    },
  };
}

export function createImportApplyTool(ctx: ImportToolContext, testDeps?: ImportToolTestDeps): AnyAgentTool {
  return {
    name: "import_apply",
    label: "Apply an import",
    ownerOnly: true,
    description:
      "Applies an import, only after the operator confirms. Called without confirmation it returns a card: show it with ui_show exactly as given, word for word, end your turn, and when the operator presses Import call import_apply again with the same choices and confirmation set to the card's uiId. " +
      SKILL_HINT,
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["importId"],
      properties: {
        ...RESOLUTION_PROPERTIES,
        confirmation: { type: "string", description: "The uiId of the answered confirm card." },
      },
    },
    async execute(_toolCallId, rawParams) {
      const params = (rawParams ?? {}) as Record<string, unknown>;
      const importId = text(params, "importId");
      const runtime = await loadRuntime();
      let planned: Awaited<ReturnType<typeof runtime.planWithLiveDependencies>>;
      try {
        planned = await runtime.planWithLiveDependencies(importId, resolutionInput(params), {
          ...(ctx.sessionKey ? { sessionKey: ctx.sessionKey } : {}),
          ...(testDeps?.freshSources ? { freshSources: testDeps.freshSources } : {}),
          ...(testDeps?.configuredChannels ? { configuredChannels: testDeps.configuredChannels } : {}),
        });
      } catch (cause) {
        return errorResult({
          tool: "import_apply",
          kind: "unsupported",
          message: messageFor(cause),
          remedy: remedyFor(cause),
        });
      }
      const { plan, resolution } = planned;
      const refusal = runtime.secretsRefusal({
        includesSecrets: planned.includesSecrets, // secret-scan-ok: a flag name, not a credential
        encrypted: runtime.isImportEncrypted(importId),
      });
      if (refusal) {
        return errorResult({ tool: "import_apply", kind: "policy", message: refusal });
      }
      if (plan.warnings.some((warning) => warning.blocking)) {
        return errorResult({
          tool: "import_apply",
          kind: "unsupported",
          message: [
            "The plan has a blocking warning; nothing can be applied.",
            ...planWarningLines(plan.warnings.filter((warning) => warning.blocking)),
          ].join(" "),
          remedy: "Read the warnings with import_plan and resolve them, or ask the operator.",
          details: { warnings: plan.warnings },
        });
      }
      const card = importConfirmCard({
        importId,
        planDigest: plan.planDigest,
        kinds: planned.kinds,
        untouched: plan.counts.keep + plan.counts.skip,
        ...(planned.notRestored ? { notRestored: planned.notRestored } : {}),
        warnings: plan.warnings,
        leftOutChatKinds: plan.excludedChatKinds,
        ...(Object.keys(planned.leftOutByKind).length > 0 ? { leftOutByKind: planned.leftOutByKind } : {}),
        ...(Object.keys(planned.orphanAgentByKind).length > 0 ? { orphanAgentByKind: planned.orphanAgentByKind } : {}),
        fullRestore: planned.fullRestore,
        source: planned.source.label,
        sourceKind: planned.source.kind,
        replacesBuiltIns: planned.replacesBuiltIns,
        hasUnlockVaultItem: planned.hasUnlockVaultItem,
        hasMoveCodeVaultItem: planned.hasMoveCodeVaultItem,
        hasProviderKeys: planned.hasProviderKeys,
        skippedCollidingChats: planned.skippedCollidingChats,
        switchedOff: {
          flowSchedules: planned.flowScheduleCount,
          activeJobs: planned.activeJobCount,
        },
        ...(planned.missingDeliveryChannelTasks > 0
          ? { missingDeliveryChannelTasks: planned.missingDeliveryChannelTasks }
          : {}),
        includesSecrets: planned.includesSecrets, // secret-scan-ok: a flag name, not a credential
        organisation: planned.organisation,
        ...(plan.accountPools ? { accountPools: plan.accountPools } : {}),
      });
      const confirmation = text(params, "confirmation");
      if (!confirmation) {
        return jsonResult({
          status: "needs_confirmation",
          fullRestore: planned.fullRestore,
          card,
          next: "Show the card with ui_show exactly as given, then end your turn.",
        });
      }
      if (!ctx.sessionKey) {
        return errorResult({ tool: "import_apply", kind: "policy", message: "This run has no chat to confirm in." });
      }
      const uiCards = runtime.getUiCardsRuntime();
      // Read before the card is, so nothing awaits between the card's checks and what they decide.
      const transcriptPath =
        uiCards?.store.lockInfo(confirmation)?.transcriptPath ?? runtime.locateSessionTranscript(ctx.sessionKey);
      const transcriptEntries = transcriptPath ? await runtime.readTranscriptEntries(transcriptPath) : null;
      const storedCard = uiCards?.store.get(confirmation) ?? null;
      const sameSession = (a: string, b: string) => runtime.canonicalSessionKey(a) === runtime.canonicalSessionKey(b);
      if (!storedCard) {
        return errorResult({
          tool: "import_apply",
          kind: "policy",
          message: "Not confirmed: unknown_card.",
          remedy:
            "Call import_apply without confirmation for a fresh card, show it as given, and wait for the operator.",
        });
      }
      if (!sameSession(storedCard.sessionKey, ctx.sessionKey)) {
        return errorResult({
          tool: "import_apply",
          kind: "policy",
          message: "Not confirmed: other_chat.",
          remedy:
            "Call import_apply without confirmation for a fresh card, show it as given, and wait for the operator.",
        });
      }
      if (storedCard.state !== "answered") {
        return errorResult({
          tool: "import_apply",
          kind: "policy",
          message: "Not confirmed: not_answered.",
          remedy: "Wait for the operator to confirm the card.",
        });
      }
      const approvingTurn = runtime.resolveCardApprovingTurn({
        card: storedCard,
        transcriptPath,
        callingRun: runtime.readRunTurnOrigin(ctx.runId),
        readEntries: () => transcriptEntries,
      });
      const cardWasFullRestore = storedCard.data.fullRestore === true;
      if ((cardWasFullRestore || planned.fullRestore) && !runtime.importApprovingOrigin(approvingTurn)) {
        return errorResult({
          tool: "import_apply",
          kind: "policy",
          message: "Not confirmed: a full restore requires the operator's own confirmation.",
          remedy: "Ask the operator to confirm the card in their own chat, then call import_apply again.",
        });
      }
      // If the answered card was raised for a full restore on this import, and
      // the Arc is no longer fresh now, refuse with the true `not_fresh` reason
      // rather than masking it as a card mismatch or falling through to a merge.
      if (
        cardWasFullRestore &&
        storedCard.data.importId === importId &&
        storedCard.title === "Full restore this Arc?" &&
        storedCard.finalActions.length === 1 &&
        storedCard.finalActions[0] === IMPORT_CONFIRM_ACTION &&
        !planned.fullRestore &&
        planned.fresh &&
        !planned.fresh.fresh
      ) {
        return errorResult({
          tool: "import_apply",
          kind: "unsupported",
          message: `The full restore is blocked (not_fresh): this Arc is no longer fresh (${describeFreshFindings(planned.fresh.findings)}).`,
          remedy: remedyFor({ code: "not_fresh" }),
          details: { code: "not_fresh", findings: planned.fresh.findings },
        });
      }
      const check = checkImportConfirmation({
        card: storedCard,
        sessionKey: ctx.sessionKey,
        expected: card,
        sameSession,
        normalize: (components) => {
          const result = runtime.validateCardStructure({ components });
          return result.ok ? result.card.components : null;
        },
      });
      if (!check.ok) {
        return errorResult({
          tool: "import_apply",
          kind: "policy",
          message: `Not confirmed: ${check.reason}.`,
          remedy:
            check.reason === "not_answered"
              ? "Wait for the operator to confirm the card."
              : "Call import_apply without confirmation for a fresh card, show it as given, and wait for the operator.",
        });
      }
      const applyChecks =
        testDeps?.freshSources || testDeps?.applyOptions?.checks
          ? {
              ...testDeps.applyOptions?.checks,
              ...(testDeps.freshSources ? { freshSources: testDeps.freshSources } : {}),
            }
          : undefined;
      try {
        await runtime.applyPlanned({
          importId,
          resolution,
          planDigest: plan.planDigest,
          includesSecrets: planned.includesSecrets, // secret-scan-ok: a flag name, not a credential
          actor: actorOf(ctx),
          sessionKey: ctx.sessionKey,
          ...(approvingTurn ? { approvingTurn } : {}),
          ...(planned.ownTraces ? { ownTraces: planned.ownTraces } : {}),
          ...(planned.fullRestore ? { autoGoLive: true } : {}),
          ...(testDeps?.applyOptions || applyChecks
            ? {
                applyOptions: {
                  ...testDeps?.applyOptions,
                  ...(applyChecks ? { checks: applyChecks } : {}),
                },
              }
            : {}),
        });
      } catch (cause) {
        const code =
          cause && typeof cause === "object" && typeof (cause as { code?: unknown }).code === "string"
            ? (cause as { code: string }).code
            : undefined;
        return errorResult({
          tool: "import_apply",
          kind: "unsupported",
          message: messageFor(cause),
          remedy: remedyFor(cause),
          ...(code ? { details: { code } } : {}),
        });
      }
      return jsonResult({
        status: "applying",
        importId,
        fullRestore: planned.fullRestore,
        ...(planned.skippedCollidingChats.length > 0 ? { skippedCollidingChats: planned.skippedCollidingChats } : {}),
        link: restoreImportLink(importId),
        next: planned.fullRestore
          ? "The full restore is applying and will restart and go live automatically; follow it with backup_status."
          : "Follow it with backup_status.",
      });
    },
  };
}

/** The refusal in the tool's own words: the gateway's names a page button for some. */
function cancelMessage(outcome: { refusal: string; message: string }): string {
  return outcome.refusal === "hold_unreleased"
    ? "This restore is not finished: it still holds items switched off, so it cannot be discarded."
    : outcome.message;
}

/** What the agent does about a discard that was refused, by its refusal. */
function cancelRemedy(refusal: string): string {
  switch (refusal) {
    case "not_found":
      return "No import has this id: find the importId with backup_status.";
    case "pull_running":
    case "import_busy":
      return "Work on this import is under way: follow it with backup_status and discard it once it settles.";
    case "hold_unreleased":
      return "This restore is finishing and holds items switched off: it is not a leftover to discard.";
    default:
      return "This import is applied: its record stays, and there is nothing left to discard.";
  }
}

export function createImportCancelTool(ctx: ImportToolContext): AnyAgentTool {
  return {
    name: "import_cancel",
    label: "Discard an import",
    ownerOnly: true,
    description:
      "Discards a staged import that will not be applied: deletes its uploaded parts and extracted copy and keeps its record as cancelled. Refused while a pull still feeds it, while it is checked or applied, and once applied. Never call it while your own import_archive for the import is still running. " +
      SKILL_HINT,
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["importId"],
      properties: {
        importId: { type: "string", description: "The import to discard, from backup_status." },
      },
    },
    async execute(_toolCallId, rawParams) {
      const params = (rawParams ?? {}) as Record<string, unknown>;
      const importId = text(params, "importId");
      const runtime = await loadRuntime();
      const outcome = await runtime.discardImport({
        importId,
        actor: actorOf(ctx),
        ...(ctx.sessionKey ? { sessionKey: ctx.sessionKey } : {}),
        onlyWhenIdle: true,
      });
      if (!outcome.ok) {
        return errorResult({
          tool: "import_cancel",
          kind: "unsupported",
          message: cancelMessage(outcome),
          remedy: cancelRemedy(outcome.refusal),
        });
      }
      return jsonResult({
        status: "cancelled",
        importId,
        next: "Its parts are deleted; backup_status lists it as cancelled.",
      });
    },
  };
}

export function createImportTools(ctx: ImportToolContext): AnyAgentTool[] {
  return [
    createImportConversationsTool(ctx),
    createImportArchiveTool(ctx),
    createImportPullTool(ctx),
    createImportPlanTool(ctx),
    createImportApplyTool(ctx),
    createImportCancelTool(ctx),
    createImportUnlockTool(ctx),
  ];
}
