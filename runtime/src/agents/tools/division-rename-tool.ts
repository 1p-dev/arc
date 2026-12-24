import { Type } from "@sinclair/typebox";
import { humaniseDivisionId } from "../../arc-live/divisions.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { normalizeDivisionDisplayName, setArcDivisionName } from "../../sessions/arc-division-names.js";
import { findArcTeamLeadInTree, readArcTeamEntryFromStore } from "../../sessions/arc-team-store.js";
import { leadKeyOf, lineageFromEntry } from "../../sessions/session-lineage.js";
import { isManagerRole } from "../../sessions/session-role.js";
import { isSessionAncestor, listEverySessionBelow, MAX_SUBTREE_DEPTH } from "../../sessions/session-subtree.js";
import { toolCallConfirmOf } from "../confirm/call.js";
import { factsConfirm } from "../confirm/facts-confirm.js";
import { resolveSubagentReach } from "../subagent-reach.js";
import { readRunTurnOrigin } from "../turn-origin.js";
import { jsonResult, type AnyAgentTool } from "./common.js";
import { readOldParameterNames } from "./old-parameter-names.js";
import { insideTurnDrives } from "./policy/operator-devices.js";

const log = createSubsystemLogger("agents/division-rename");

export const DIVISION_RENAME_TOOL_NAME = "division_rename";

/** Same division slug pattern as `sessions/arc-team.ts`. */
const DIVISION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

const OLD_NAMES = { arcTeam: "arcDivision" } as const;

const DivisionRenameToolSchema = Type.Object({
  arcDivision: Type.String({
    minLength: 1,
    maxLength: 64,
    description:
      'The division id to rename (for example "example-division-0a1b2c3d4e5f"). The id itself does not change.',
  }),
  name: Type.String({
    description:
      'Display name shown on the arc map (1 to 64 characters, for example "Platform"). Pass an empty string to clear the stored name back to the id-derived one.',
  }),
  confirm: Type.Optional(Type.String({ maxLength: 200, description: "Token from a confirm-required reply." })),
  reason: Type.Optional(Type.String({ maxLength: 500, description: "Why, in one line." })),
});

export type DivisionRenameToolContext = {
  sessionKey?: string;
  sandboxed?: boolean;
  runId?: string;
  senderIsOwner?: boolean;
};

/** Whether any live session in `rootKey`'s tree leads or sits in `division`. */
function divisionExistsInArc(rootKey: string, division: string): boolean {
  const rootRow = readArcTeamEntryFromStore(rootKey);
  if (rootRow?.arcTeam === division || rootRow?.arcTeamsLed?.includes(division)) {
    return true;
  }
  for (const page of listEverySessionBelow({ sessionKey: rootKey, maxDepth: MAX_SUBTREE_DEPTH })) {
    if (page.some((node) => node.division === division || node.divisionsLed?.includes(division))) {
      return true;
    }
  }
  return false;
}

export function createDivisionRenameTool(ctx: DivisionRenameToolContext): AnyAgentTool {
  return {
    label: "Division Rename",
    name: DIVISION_RENAME_TOOL_NAME,
    description:
      "Set or clear a division's display name on the arc map without changing its id. Usable by the arc's top chat, a manager above the division's lead, or the division's own lead or co-manager on an inside turn. Pass an empty name to clear the stored name back to the id-derived one.",
    parameters: DivisionRenameToolSchema,
    prepareArguments: (args: unknown) => readOldParameterNames(args, OLD_NAMES),
    execute: async (_toolCallId, args) => {
      const input = (args && typeof args === "object" ? args : {}) as Record<string, unknown>;
      const callerKey = typeof ctx.sessionKey === "string" && ctx.sessionKey.trim() ? ctx.sessionKey.trim() : undefined;
      if (!callerKey) {
        return jsonResult({
          status: "forbidden",
          error: "division_rename is called from a session, and this call has none.",
        });
      }
      if (
        resolveSubagentReach({
          sessionKey: callerKey,
          sandboxed: ctx.sandboxed,
          runId: ctx.runId,
          senderIsOwner: ctx.senderIsOwner,
        }) !== "descendants"
      ) {
        return jsonResult({
          status: "forbidden",
          error:
            "This turn cannot rename a division: it runs sandboxed, for another instance, or without its run's facts.",
        });
      }
      const turn = readRunTurnOrigin(ctx.runId);
      if (!insideTurnDrives({ sessionKey: callerKey, turn })) {
        return jsonResult({
          status: "forbidden",
          error:
            "This turn cannot rename a division under the inside rule: only an inside turn in a local, non-shared, non-hosted session may rename divisions.",
        });
      }

      const rawDivision = typeof input.arcDivision === "string" ? input.arcDivision.trim() : "";
      if (!DIVISION_ID.test(rawDivision)) {
        return jsonResult({
          status: "error",
          error:
            'arcDivision must be a division id such as "example-division-0a1b2c3d4e5f": 1 to 64 letters, digits, ".", "_" or "-", starting with a letter or a digit.',
        });
      }
      const parsedName = normalizeDivisionDisplayName(input.name);
      if (!parsedName.ok) {
        return jsonResult({ status: "error", error: parsedName.error });
      }

      const caller = readArcTeamEntryFromStore(callerKey);
      const rootKey = lineageFromEntry(callerKey, caller, readArcTeamEntryFromStore).rootKey;
      const isTopChat = leadKeyOf(caller) === null;
      const leadsDivision = caller?.arcTeamsLed?.includes(rawDivision) === true;
      const coManagesDivision = caller?.arcTeam === rawDivision && isManagerRole(caller?.role);

      if (!isTopChat && !isManagerRole(caller?.role) && !leadsDivision) {
        return jsonResult({
          status: "not_manager",
          error:
            "Only the arc's top chat, a manager above the division, or the division's own lead or co-manager can rename a division.",
        });
      }

      const divisionLead = findArcTeamLeadInTree({ sessionKey: callerKey, team: rawDivision });
      const managesFromAbove =
        divisionLead !== null && isSessionAncestor({ ancestorKey: callerKey, sessionKey: divisionLead });
      if (!isTopChat && !leadsDivision && !coManagesDivision && !managesFromAbove) {
        return jsonResult({
          status: "not_below",
          error: `${rawDivision} is not below you, so you cannot rename it.`,
        });
      }

      const knownInArc =
        divisionLead !== null || leadsDivision || coManagesDivision || divisionExistsInArc(rootKey, rawDivision);
      let recordConfirmed: (() => void) | undefined;
      if (!knownInArc) {
        const actionText =
          parsedName.name === null
            ? `clear the stored display name for ${rawDivision}`
            : `set the display name of ${rawDivision} to "${parsedName.name}"`;
        const factsText = `${actionText} in arc ${rootKey}, where no live session currently leads or belongs to ${rawDivision}`;
        const verdict = factsConfirm({
          kind: "division_rename:unplaced-division",
          confirm: toolCallConfirmOf(DIVISION_RENAME_TOOL_NAME, input),
          sessionKey: callerKey,
          runId: ctx.runId ?? "",
          fingerprint: JSON.stringify({ rootKey, divisionId: rawDivision, name: parsedName.name }),
          facts: factsText,
          summary: factsText,
          intent: parsedName.name === null ? "clear its stored display name" : "name it anyway",
          why: "no live session in this arc currently leads or belongs to that division id",
          factsChanged: "the arc's divisions or target name changed since that token was issued",
          data: { rootKey, divisionId: rawDivision, name: parsedName.name },
        });
        if (!verdict.ok) {
          return jsonResult({ status: verdict.error, error: verdict.error, message: verdict.message });
        }
        recordConfirmed = verdict.recordConfirmed;
      }

      const write = setArcDivisionName({
        rootKey,
        divisionId: rawDivision,
        name: parsedName.name,
        updatedBy: callerKey,
      });
      if (write.changed) {
        recordConfirmed?.();
      }
      log.info("division display name updated", {
        evt: "division-renamed",
        rootKey,
        divisionId: rawDivision,
        by: callerKey,
        changed: write.changed,
        cleared: write.current === null,
      });

      const effectiveName = write.current ?? humaniseDivisionId(rawDivision);
      return jsonResult({
        status: !write.changed ? "unchanged" : write.current === null ? "cleared" : "renamed",
        divisionId: rawDivision,
        rootKey,
        displayName: write.current,
        effectiveName,
        previousDisplayName: write.previous,
      });
    },
  };
}
