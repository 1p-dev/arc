/**
 * Operator approval card for an owner agent asking to confirm whole-site access for an Arc app.
 *
 * An agent can never confirm whole-site access for the operator (neither by writing `apps.siteWide` directly nor by
 * calling `apps.siteWide.confirm`). When an owner agent asks on an inside turn, this helper raises the operator's
 * take-on approval card (`raiseTakeOnApprovalCard`) and records the one-time confirmation in `apps.siteWide` ONLY
 * when the operator explicitly answers "yes". Sandboxed, outside, remote, and non-owner turns are refused outright
 * without raising a card.
 */

import type { DatabaseSync } from "node:sqlite";
import type { AppsLog } from "../../apps/apps-log.js";
import {
  recordAppSiteWideConfirm,
  type AppSiteWideConfirm,
  type AppSiteWideConfirmReason,
} from "../../apps/site-wide-confirm.js";
import { appRefKey, type AppRef } from "../../apps/types.js";
import type { SessionOwnerAuthoritySource } from "../session-owner-authority.js";
import { INSIDE_TURN_WHO, OUTSIDE_TURN_WHO, readInsideTurnRefusal } from "./inside-turn.js";
import { visibleOnCard } from "./policy/card-text.js";
import type { OperatorDeviceTurn } from "./policy/operator-devices.js";
import { raiseTakeOnApprovalCard, TAKE_ON_CARD_BUSY, type TakeOnCardDeps } from "./policy/take-on-card.js";

export type AppSiteWideCardAsk = {
  ref: AppRef;
  reason: AppSiteWideConfirmReason;
  appTitle?: string;
  projectName?: string;
  sessionKey: string;
  sandboxed?: boolean;
  agentId?: string;
  runId?: string;
  senderIsOwner?: boolean;
  ownerAuthoritySource?: SessionOwnerAuthoritySource;
  operatorDeviceTurn?: OperatorDeviceTurn;
};

export type AppSiteWideCardResult =
  | { ok: true; confirm: AppSiteWideConfirm }
  | { ok: false; code: "no_chat" | "owner_only" | "denied" | "expired" | "busy"; message: string };

export type AppSiteWideCardDeps = {
  takeOnCard?: TakeOnCardDeps;
  db?: DatabaseSync;
  log?: AppsLog;
  emit?: () => void;
  now?: () => string;
};

const OWNER_ONLY_REACH =
  "This session cannot request whole-site app confirmation: a sandboxed session, a turn a remote peer started, and a chat another instance opened cannot ask for whole-site access.";
const OWNER_ONLY_OUTSIDE = `${OUTSIDE_TURN_WHO}, so it cannot request whole-site app confirmation. ${INSIDE_TURN_WHO}`;

/** Builds the approval-card sentence shown to the operator, quoting untrusted values via `visibleOnCard`. */
export function appSiteWideCardLine(ask: {
  ref: AppRef;
  reason: AppSiteWideConfirmReason;
  appTitle?: string;
  projectName?: string;
}): string {
  const key = appRefKey(ask.ref);
  const label = ask.appTitle?.trim() ? `${visibleOnCard(ask.appTitle.trim())} (${key})` : key;
  if (ask.reason === "pretend_project") {
    const projectLabel = ask.projectName?.trim() ? visibleOnCard(ask.projectName.trim()) : "This pretend project";
    return `Allow ${label} to run whole-site? ${projectLabel} keeps tests away from your real arc. Set to whole site, this app can read every project's records. Continue?`;
  }
  return `Allow ${label} to run whole-site? This app is not from this installation and will see every project. Allow?`;
}

/**
 * Raises the operator's approval card for an owner agent and records `apps.siteWide` ONLY on an explicit `"yes"`.
 * Never confirms on the agent's behalf.
 */
export async function askOperatorForAppSiteWide(
  ask: AppSiteWideCardAsk,
  deps: AppSiteWideCardDeps = {},
): Promise<AppSiteWideCardResult> {
  const sessionKey = ask.sessionKey.trim();
  if (!sessionKey) {
    return {
      ok: false,
      code: "no_chat",
      message: "This run has no chat to ask the operator for whole-site confirmation.",
    };
  }
  const refusal = readInsideTurnRefusal({
    sessionKey,
    sandboxed: ask.sandboxed,
    runId: ask.runId,
    senderIsOwner: ask.senderIsOwner,
    ownerAuthoritySource: ask.ownerAuthoritySource,
  });
  if (refusal) {
    return {
      ok: false,
      code: "owner_only",
      message: refusal === "reach" ? OWNER_ONLY_REACH : OWNER_ONLY_OUTSIDE,
    };
  }
  const turn: OperatorDeviceTurn = ask.operatorDeviceTurn ?? {
    sessionKey,
    ...(ask.agentId ? { agentId: ask.agentId } : {}),
    ...(ask.runId ? { runId: ask.runId } : {}),
  };
  const answer = await raiseTakeOnApprovalCard(
    {
      line: appSiteWideCardLine(ask),
      turn,
      ...(ask.agentId ? { agentId: ask.agentId } : {}),
      operatorOnly: true,
    },
    deps.takeOnCard,
  );
  if (answer === "yes") {
    const confirm = recordAppSiteWideConfirm(
      {
        ref: ask.ref,
        deviceId: `approval-card:${sessionKey}`,
        ...(deps.now ? { confirmedAt: deps.now() } : {}),
      },
      {
        ...(deps.db ? { db: deps.db } : {}),
        ...(deps.log ? { log: deps.log } : {}),
        ...(deps.emit ? { emit: deps.emit } : {}),
      },
    );
    return { ok: true, confirm };
  }
  if (answer === "busy") {
    return { ok: false, code: "busy", message: TAKE_ON_CARD_BUSY };
  }
  if (answer === "expired") {
    return {
      ok: false,
      code: "expired",
      message: "The operator did not answer the whole-site confirmation card in time. Nothing was confirmed.",
    };
  }
  return {
    ok: false,
    code: "denied",
    message: "The operator declined whole-site confirmation for this app. Nothing was confirmed.",
  };
}
