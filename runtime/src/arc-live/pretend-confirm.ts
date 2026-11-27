/**
 * The confirm step for a change to the pretend projects (D-1127), in the words and shape every tool's confirm takes
 * (`agents/confirm/call.ts`), as the harness settings have it (`agents/harness-permissions/confirm.ts`).
 *
 * Which projects are pretend is the operator's, and an agent that must set it (the Ops lead after a roll) does it
 * through `site_admin` `update_config`, once, in two calls: the first is answered `confirm_required` with a token and
 * what the call would change, and the same call sent again with the token and a reason goes ahead and is recorded (a
 * Confirmed notice in the chat and a log line). A plain config write by an agent is refused (`pretend-guard.ts`).
 *
 * The token is bound to this call's own arguments, to the chat and run it was shown to, and to the change it would
 * make, so a token for one change never makes another.
 */

import { isDeepStrictEqual } from "node:util";
import { confirmReasonRequiredMessage, confirmRequiredMessage, type ToolCallConfirm } from "../agents/confirm/call.js";
import { cleanConfirmReason } from "../agents/confirm/reason.js";
import { recordConfirmedCall } from "../agents/confirm/record.js";
import {
  type ConfirmBinding,
  type ConfirmRefusal,
  consumeConfirmToken,
  issueConfirmToken,
} from "../agents/confirm/tokens.js";
import { pretendProjectIdsOf } from "./pretend.js";

export const ARC_PRETEND_CONFIRM_KIND = "arc:pretend-projects";

export type ArcConfirmRefusal = { error: string; message: string };

/** What the call would change, in a few words: the projects made pretend, and the ones no longer. */
export function pretendChangeText(before: unknown, after: unknown): string {
  const was = pretendProjectIdsOf(before as never);
  const will = pretendProjectIdsOf(after as never);
  const made = [...will].filter((id) => !was.has(id)).toSorted();
  const unmade = [...was].filter((id) => !will.has(id)).toSorted();
  const parts = [
    ...(made.length > 0 ? [`make ${made.join(", ")} pretend (an app opened there is held inside it)`] : []),
    ...(unmade.length > 0
      ? [`stop treating ${unmade.join(", ")} as pretend (an app opened there is no longer held inside it)`]
      : []),
  ];
  return parts.length > 0 ? parts.join(", and ") : "change the arc settings";
}

function answer(error: string, text: string): ArcConfirmRefusal {
  return { error, message: text.slice(error.length + 2) };
}

/**
 * Whether a write that takes the config from `before` to `after` goes ahead (null), or the refusal to answer:
 * `confirm_required` with a token, or `confirm_reason_required` for a token sent without a reason (not spent). A write
 * that changes nothing in the `arc` section needs no confirm. `now` is for tests.
 */
export function arcChangeRefusal(params: {
  before: unknown;
  after: unknown;
  call: ToolCallConfirm;
  sessionKey: string;
  runId: string;
  now?: number;
}): ArcConfirmRefusal | null {
  const { before, after, call } = params;
  const arcOf = (config: unknown) => (config as { arc?: unknown } | null)?.arc ?? null;
  if (isDeepStrictEqual(arcOf(before), arcOf(after))) {
    return null;
  }
  const now = params.now ?? Date.now();
  const change = pretendChangeText(before, after);
  const binding: ConfirmBinding = {
    kind: ARC_PRETEND_CONFIRM_KIND,
    sessionKey: params.sessionKey,
    runId: params.runId,
    parts: { tool: call.tool, call: call.call },
    fingerprint: JSON.stringify([change]),
  };
  let refused: ConfirmRefusal | undefined;
  if (call.presented) {
    const reason = cleanConfirmReason(call.presented.reason);
    if (!reason) {
      return answer(
        "confirm_reason_required",
        confirmReasonRequiredMessage({ tool: call.tool, why: "you are changing which projects are pretend" }),
      );
    }
    const spent = consumeConfirmToken(call.presented.token, binding, now);
    if (spent.ok) {
      void recordConfirmedCall({
        kind: ARC_PRETEND_CONFIRM_KIND,
        tool: call.tool,
        summary: `the change to the pretend projects (${change})`,
        reason,
        sessionKey: params.sessionKey,
        runId: params.runId,
        data: { change },
      });
      return null;
    }
    const { ok: _ok, ...why } = spent;
    refused = why;
  }
  const { token } = issueConfirmToken(binding, now);
  return answer(
    "confirm_required",
    confirmRequiredMessage({
      facts: `this ${call.tool} call would ${change}`,
      tool: call.tool,
      token,
      intent: "make this change",
      factsChanged: "what the call would change is not what it was when that token was issued",
      ...(refused ? { refused } : {}),
    }),
  );
}
